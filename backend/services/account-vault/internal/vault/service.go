// Package vault 是 L4 account-vault 独立服务实现，仅对 L2 暴露 HMAC 内部 ConnectRPC。
package vault

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"buf.build/go/protovalidate"
	"connectrpc.com/connect"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/platform/hmacauth"
	"echelonfi/services/account-vault/internal/vault/internal/vaultcore"
)

const (
	defaultSiweNonceTTL = 5 * time.Minute
	defaultAccessTTL    = 15 * time.Minute
	defaultRefreshTTL   = 7 * 24 * time.Hour
	maxAccessTTL        = 24 * time.Hour
	defaultAgentTTL     = 180 * 24 * time.Hour
)

var _ internalpbconnect.VaultInternalServiceHandler = (*Service)(nil)

// Run 启动 account-vault 后台巡检循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("service worker started", slog.String("service", "account-vault"))
	<-ctx.Done()
	logger.Info("service worker drained", slog.String("service", "account-vault"))
	return nil
}

// AdminRoleRepository 为声明式管理员钱包同步的可选扩展接口。
type AdminRoleRepository interface {
	UpdateUserRole(ctx context.Context, userID, role string) (User, error)
	SyncAdminWallets(ctx context.Context, lowerAddresses []string) error
}

// ServiceConfig 描述 Vault ConnectRPC 服务配置。
type ServiceConfig struct {
	SiweNonceTTL    time.Duration
	AccessTTL       time.Duration
	RefreshTTL      time.Duration
	AgentTTL        time.Duration
	AdminWalletsSet bool
	AdminWallets    map[string]struct{}
	NowFn           func() time.Time
	Logger          *slog.Logger
}

// Service 实现 VaultInternalService 全部 10 个内部 ConnectRPC 方法。
type Service struct {
	core               *vaultcore.VaultCore
	repo               VaultRepository
	renewer            *Renewer
	validator          protovalidate.Validator
	cfg                ServiceConfig
	now                func() time.Time
	log                *slog.Logger
	allowedSiweDomains map[string]struct{}
	isolatedLocks      sync.Map // key: userID|network -> *sync.Mutex
}

// HasChainDependencies 报告金库是否已接线 Hyperliquid 链上 extraAgents 只读校验器（纯非托管模式不依赖 PrivyBridge）。
func (s *Service) HasChainDependencies() bool {
	return s != nil && s.core != nil && s.core.Chain() != nil
}

func (s *Service) lockIsolatedUser(userID, network string) func() {
	key := strings.TrimSpace(userID) + "|" + strings.ToLower(strings.TrimSpace(network))
	v, _ := s.isolatedLocks.LoadOrStore(key, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func parseAllowedSiweDomains(raw string) map[string]struct{} {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	out := make(map[string]struct{})
	for _, part := range strings.Split(raw, ",") {
		d := strings.ToLower(strings.TrimSpace(part))
		if d != "" {
			out[d] = struct{}{}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *Service) validateSiweDomainAndURI(domain, rawURI string) error {
	d := strings.ToLower(strings.TrimSpace(domain))
	if d == "" || strings.ContainsAny(d, "/\\ \t\r\n") {
		return errors.New("invalid siwe domain")
	}
	u, err := url.Parse(strings.TrimSpace(rawURI))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("invalid siwe uri")
	}
	if !strings.EqualFold(u.Host, d) && !strings.EqualFold(u.Hostname(), d) {
		return errors.New("siwe uri host does not match domain")
	}
	if len(s.allowedSiweDomains) > 0 {
		if _, ok := s.allowedSiweDomains[d]; !ok {
			return fmt.Errorf("siwe domain %q is not allowed", d)
		}
	}
	return nil
}

// NewService 构造 Vault ConnectRPC 服务实例。
func NewService(core *vaultcore.VaultCore, repo VaultRepository, renewer *Renewer, cfg ServiceConfig) (*Service, error) {
	if core == nil {
		return nil, errors.New("vaultcore is required")
	}
	validator, err := protovalidate.New()
	if err != nil {
		return nil, fmt.Errorf("init protovalidate validator: %w", err)
	}
	if cfg.SiweNonceTTL <= 0 {
		cfg.SiweNonceTTL = defaultSiweNonceTTL
	}
	if cfg.AccessTTL <= 0 {
		cfg.AccessTTL = defaultAccessTTL
	}
	if cfg.RefreshTTL <= 0 {
		cfg.RefreshTTL = defaultRefreshTTL
	}
	if cfg.AgentTTL <= 0 {
		cfg.AgentTTL = defaultAgentTTL
	}
	nowFn := cfg.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	if renewer == nil && repo != nil {
		renewer = NewRenewer(core, repo, RenewerConfig{
			AgentTTL: cfg.AgentTTL,
			NowFn:    nowFn,
			Logger:   logger,
		})
	}
	return &Service{
		core:               core,
		repo:               repo,
		renewer:            renewer,
		validator:          validator,
		cfg:                cfg,
		now:                nowFn,
		log:                logger,
		allowedSiweDomains: parseAllowedSiweDomains(os.Getenv("VAULT_ALLOWED_SIWE_DOMAINS")),
	}, nil
}

// MountRoutes 将 VaultInternalService ConnectRPC Handler 挂载到 mux 并强制套用 HMAC 中间件。
// 健康探针 (/livez /readyz /health) 与 /metrics 由外部直接注册，不被 HMAC 拦截。
func MountRoutes(mux *http.ServeMux, svc *Service, hmacSecret []byte, nowFn func() time.Time) (string, error) {
	if len(hmacSecret) == 0 {
		return "", errors.New("vault internal hmac secret is required")
	}
	path, handler := internalpbconnect.NewVaultInternalServiceHandler(svc)
	protected := hmacauth.Middleware(hmacSecret, nowFn, hmacauth.DefaultMaxSkew, handler)
	mux.Handle(path, protected)
	return path, nil
}

// BuildWithdrawMessage 构造强绑定提现参数的规范化个人签名消息。
func BuildWithdrawMessage(subjectID, destination, amountUSDC, network, idempotencyKey string) string {
	return strings.Join([]string{
		"EchelonFi Withdraw Authorization",
		"subject_id:" + strings.TrimSpace(subjectID),
		"destination:" + strings.ToLower(strings.TrimSpace(destination)),
		"amount_usdc:" + strings.TrimSpace(amountUSDC),
		"network:" + strings.ToLower(strings.TrimSpace(network)),
		"idempotency_key:" + strings.TrimSpace(idempotencyKey),
	}, "\n")
}

func rpcError(code connect.Code, err error) error {
	return connect.NewError(code, err) //nolint:wrapcheck // ConnectRPC Handler 需直接返回 *connect.Error 保留状态码
}

func (s *Service) validate(msg proto.Message) error {
	if err := s.validator.Validate(msg); err != nil {
		return rpcError(connect.CodeInvalidArgument, fmt.Errorf("validation failed: %w", err))
	}
	return nil
}

// SyncAdminWallets 将声明式 ADMIN_WALLETS 白名单同步到 vault.users（名单内为 admin，移出则自动降为 user）。
func (s *Service) SyncAdminWallets(ctx context.Context) error {
	if !s.cfg.AdminWalletsSet || s.repo == nil {
		return nil
	}
	roleRepo, ok := s.repo.(AdminRoleRepository)
	if !ok {
		return nil
	}
	addrs := make([]string, 0, len(s.cfg.AdminWallets))
	for a := range s.cfg.AdminWallets {
		addrs = append(addrs, a)
	}
	return roleRepo.SyncAdminWallets(ctx, addrs)
}

func (s *Service) resolveAndSyncRole(ctx context.Context, user User) (string, error) {
	role := strings.TrimSpace(user.Role)
	if role == "" {
		role = "user"
	}
	if !s.cfg.AdminWalletsSet {
		return role, nil
	}
	target := "user"
	if _, ok := s.cfg.AdminWallets[strings.ToLower(strings.TrimSpace(user.LoginAddress))]; ok {
		target = "admin"
	}
	if role == target {
		return role, nil
	}
	if roleRepo, ok := s.repo.(AdminRoleRepository); ok {
		if _, err := roleRepo.UpdateUserRole(ctx, user.ID, target); err != nil {
			return "", err
		}
	}
	return target, nil
}

// IssueSessionToken 签发 RS256 Access JWT（私钥永不出金库）；如连接真实仓库则重查最新角色与状态。
func (s *Service) IssueSessionToken(ctx context.Context, req *connect.Request[internalpb.IssueSessionTokenRequest]) (*connect.Response[internalpb.IssueSessionTokenResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	ttl := time.Duration(req.Msg.GetTtlSeconds()) * time.Second
	if ttl <= 0 || ttl > maxAccessTTL {
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("ttl_seconds must be between 1 and %d", int64(maxAccessTTL/time.Second)))
	}
	walletAddr := req.Msg.GetWalletAddress()
	roles := req.Msg.GetRoles()
	if s.repo != nil {
		if user, err := s.repo.GetUserByID(ctx, req.Msg.GetSubjectId()); err == nil {
			if !strings.EqualFold(strings.TrimSpace(user.Status), "active") {
				return nil, rpcError(connect.CodePermissionDenied, errors.New("user account is disabled"))
			}
			walletAddr = user.LoginAddress
			if synced, sErr := s.resolveAndSyncRole(ctx, user); sErr == nil {
				roles = []string{synced}
			}
		} else if !errors.Is(err, ErrNotFound) {
			return nil, rpcError(connect.CodeInternal, errors.New("failed to verify user status"))
		}
	}
	token, kid, expiresAt, err := s.core.JWTSigner().SignAccessToken(vaultcore.AccessClaims{
		SubjectID:     req.Msg.GetSubjectId(),
		WalletAddress: walletAddr,
		Roles:         roles,
	}, ttl, s.now().UTC())
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to sign session token"))
	}
	return connect.NewResponse(&internalpb.IssueSessionTokenResponse{
		AccessToken: token,
		ExpiresAtMs: expiresAt.UnixMilli(),
		KeyId:       kid,
		Roles:       roles,
	}), nil
}

// GetJwks 暴露包含双 kid 的 RS256 公钥集合 JSON 供网关本地验签。
func (s *Service) GetJwks(_ context.Context, req *connect.Request[internalpb.GetJwksRequest]) (*connect.Response[internalpb.GetJwksResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	jwks, err := s.core.JWTSigner().JWKSJSON()
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to export jwks"))
	}
	return connect.NewResponse(&internalpb.GetJwksResponse{
		JwksJson:    jwks,
		FetchedAtMs: s.now().UTC().UnixMilli(),
	}), nil
}

// VaultIssueSiweNonce 签发并落库一次性 SIWE nonce。
func (s *Service) VaultIssueSiweNonce(ctx context.Context, req *connect.Request[internalpb.VaultIssueSiweNonceRequest]) (*connect.Response[internalpb.VaultIssueSiweNonceResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}

	nonceBytes := make([]byte, 16)
	if _, err := rand.Read(nonceBytes); err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to generate siwe nonce"))
	}
	nonce := hex.EncodeToString(nonceBytes)
	now := s.now().UTC()
	expiresAt := now.Add(s.cfg.SiweNonceTTL)
	addrLower := strings.ToLower(req.Msg.GetWalletAddress())

	message, err := vaultcore.FormatSiweMessage(vaultcore.SiweMessage{
		Domain:         req.Msg.GetDomain(),
		Address:        req.Msg.GetWalletAddress(),
		URI:            "https://" + req.Msg.GetDomain(),
		Version:        vaultcore.DefaultSiweVersion,
		ChainID:        req.Msg.GetChainId(),
		Nonce:          nonce,
		IssuedAt:       now,
		ExpirationTime: expiresAt,
	})
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("build siwe message: %w", err))
	}

	if err = s.repo.CreateSiweNonce(ctx, SiweNonce{
		Nonce:     nonce,
		Address:   addrLower,
		ChainID:   req.Msg.GetChainId(),
		ExpiresAt: expiresAt,
		CreatedAt: now,
	}); err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to persist siwe nonce"))
	}

	return connect.NewResponse(&internalpb.VaultIssueSiweNonceResponse{
		Nonce:       nonce,
		Message:     message,
		ExpiresAtMs: expiresAt.UnixMilli(),
	}), nil
}

// VerifySiweAndIssueToken 核销 nonce、验签 EIP-4361 并签发 RS256 JWT。
func (s *Service) VerifySiweAndIssueToken(ctx context.Context, req *connect.Request[internalpb.VerifySiweAndIssueTokenRequest]) (*connect.Response[internalpb.VerifySiweAndIssueTokenResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}

	parsed, err := vaultcore.ParseSiweMessage(req.Msg.GetMessage())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("parse siwe message: %w", err))
	}
	if err = s.validateSiweDomainAndURI(parsed.Domain, parsed.URI); err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	now := s.now().UTC()
	if !parsed.ExpirationTime.IsZero() && now.After(parsed.ExpirationTime) {
		return nil, rpcError(connect.CodeUnauthenticated, errors.New("siwe message expired"))
	}
	if err = vaultcore.VerifyPersonalSign(req.Msg.GetMessage(), req.Msg.GetSignature(), parsed.Address); err != nil {
		return nil, rpcError(connect.CodeUnauthenticated, fmt.Errorf("siwe signature verification failed: %w", err))
	}

	if _, err = s.repo.ConsumeSiweNonce(ctx, parsed.Nonce, parsed.Address, now); err != nil {
		if errors.Is(err, ErrNonceInvalid) {
			return nil, rpcError(connect.CodeUnauthenticated, ErrNonceInvalid)
		}
		return nil, rpcError(connect.CodeInternal, errors.New("failed to consume siwe nonce"))
	}

	user, err := s.repo.GetOrCreateUserByAddress(ctx, parsed.Address, "", now)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to resolve vault user"))
	}
	if !strings.EqualFold(strings.TrimSpace(user.Status), "active") {
		return nil, rpcError(connect.CodePermissionDenied, errors.New("user account is disabled"))
	}
	role, err := s.resolveAndSyncRole(ctx, user)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to sync user role"))
	}

	sid := uuid.NewString()
	claims := vaultcore.AccessClaims{
		SubjectID:     user.ID,
		WalletAddress: user.LoginAddress,
		Roles:         []string{role},
		SessionID:     sid,
	}
	accessToken, kid, expiresAt, err := s.core.JWTSigner().SignAccessToken(claims, s.cfg.AccessTTL, now)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to sign access token"))
	}
	refreshToken, _, _, err := s.core.JWTSigner().SignRefreshToken(claims, s.cfg.RefreshTTL, now)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to sign refresh token"))
	}

	return connect.NewResponse(&internalpb.VerifySiweAndIssueTokenResponse{
		AccessToken:   accessToken,
		RefreshToken:  refreshToken,
		ExpiresAtMs:   expiresAt.UnixMilli(),
		SubjectId:     user.ID,
		WalletAddress: user.LoginAddress,
		Roles:         []string{role},
		KeyId:         kid,
	}), nil
}

// EnsureTradingAccounts 纯非托管模式幂等登记用户自有钱包地址并准备无提币权 180d 交易 Agent。
// 资金全程留在用户自己钱包的 Hyperliquid 账户中，绝不创建 Privy 托管钱包、绝不代签授权。
func (s *Service) EnsureTradingAccounts(ctx context.Context, req *connect.Request[internalpb.EnsureTradingAccountsRequest]) (*connect.Response[internalpb.EnsureTradingAccountsResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}

	network, err := networkModeToString(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	walletAddr := strings.ToLower(strings.TrimSpace(req.Msg.GetWalletAddress()))
	if walletAddr == "" {
		return nil, rpcError(connect.CodeInvalidArgument, errors.New("wallet_address is required"))
	}

	now := s.now().UTC()
	existing, err := s.repo.GetAccountsByUserAndNetwork(ctx, req.Msg.GetSubjectId(), network)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to query trading accounts"))
	}

	var fundingAcc *Account
	for i := range existing {
		if existing[i].AccountType == AccountTypeFunding && existing[i].DerivationIndex == 0 && strings.EqualFold(existing[i].Address, walletAddr) {
			fundingAcc = &existing[i]
			break
		}
	}

	created := false
	if fundingAcc == nil {
		acc, isNew, uErr := s.repo.UpsertAccount(ctx, Account{
			ID:              uuid.NewString(),
			UserID:          req.Msg.GetSubjectId(),
			AccountType:     AccountTypeFunding,
			Address:         walletAddr,
			PrivyWalletID:   "",
			DerivationIndex: 0,
			Network:         network,
			Status:          AccountStatusActive,
			CreatedAt:       now,
			UpdatedAt:       now,
		})
		if uErr != nil {
			return nil, rpcError(connect.CodeInternal, errors.New("failed to persist non-custodial user account"))
		}
		if acc.UserID != req.Msg.GetSubjectId() {
			return nil, rpcError(connect.CodeAlreadyExists, errors.New("wallet address already bound to another user"))
		}
		fundingAcc = &acc
		created = isNew
	}

	agent, err := s.ensureInitialNonCustodialAgent(ctx, *fundingAcc, now)
	if err != nil {
		return nil, err
	}

	return connect.NewResponse(&internalpb.EnsureTradingAccountsResponse{
		FundingAccountId:     fundingAcc.ID,
		FundingAddress:       fundingAcc.Address,
		PrimaryCopyAccountId: fundingAcc.ID,
		PrimaryCopyAddress:   fundingAcc.Address,
		AgentAddress:         agent.AgentAddress,
		AgentValidUntilMs:    agent.ValidUntil.UnixMilli(),
		Created:              created,
	}), nil
}

// ProvisionIsolatedAccount 纯非托管模式禁止服务端创建托管隔离子账户。
func (s *Service) ProvisionIsolatedAccount(_ context.Context, _ *connect.Request[internalpb.ProvisionIsolatedAccountRequest]) (*connect.Response[internalpb.ProvisionIsolatedAccountResponse], error) {
	return nil, rpcError(connect.CodeFailedPrecondition, errors.New("non-custodial mode: custodial isolated subaccounts are disabled"))
}

// ReclaimIsolatedAccount 纯非托管模式禁止服务端托管资金归集。
func (s *Service) ReclaimIsolatedAccount(_ context.Context, _ *connect.Request[internalpb.ReclaimIsolatedAccountRequest]) (*connect.Response[internalpb.ReclaimIsolatedAccountResponse], error) {
	return nil, rpcError(connect.CodeFailedPrecondition, errors.New("non-custodial mode: custodial reclaim is disabled"))
}

// ExecuteWithdraw 纯非托管模式拒绝后端代发提现，提币须由前端唤起用户自有钱包直连 Hyperliquid 提交 withdraw3。
func (s *Service) ExecuteWithdraw(_ context.Context, _ *connect.Request[internalpb.ExecuteWithdrawRequest]) (*connect.Response[internalpb.ExecuteWithdrawResponse], error) {
	return nil, rpcError(connect.CodeFailedPrecondition, errors.New("non-custodial mode: backend withdraw is disabled; submit withdraw3 directly from user wallet to Hyperliquid"))
}

// VaultGetAgentHealth 返回指定账户 Agent 健康元数据（响应契约物理无私钥或密文）。
func (s *Service) VaultGetAgentHealth(ctx context.Context, req *connect.Request[internalpb.VaultGetAgentHealthRequest]) (*connect.Response[internalpb.VaultGetAgentHealthResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}

	network, err := networkModeToString(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	acc, err := s.repo.GetAccountByID(ctx, req.Msg.GetAccountId())
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil, rpcError(connect.CodeNotFound, ErrNotFound)
		}
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load account"))
	}
	if acc.UserID != req.Msg.GetSubjectId() {
		return nil, rpcError(connect.CodePermissionDenied, errors.New("account does not belong to subject"))
	}

	agent, err := s.repo.GetActiveAgentKey(ctx, acc.ID, network)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load agent health"))
	}
	lease, err := s.repo.GetRenewLease(ctx, acc.ID)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load renew lease"))
	}

	resp := &internalpb.VaultGetAgentHealthResponse{
		AccountId:  acc.ID,
		Status:     "missing",
		RenewState: string(RenewPhaseIdle),
	}
	if agent != nil {
		resp.AgentAddress = agent.AgentAddress
		resp.ValidUntilMs = agent.ValidUntil.UnixMilli()
		now := s.now().UTC()
		if !agent.ValidUntil.After(now) {
			resp.Status = "expired"
			resp.RenewState = "expired"
		} else if s.core.Chain() != nil {
			authorized, chainErr := s.core.Chain().HasExtraAgent(ctx, acc.Address, agent.AgentAddress, network)
			if chainErr != nil {
				resp.Status = "degraded"
				resp.RenewState = "chain_check_failed"
				resp.LastRenewError = sanitizeHealthError(chainErr.Error())
			} else if authorized {
				resp.Status = AgentStatusActive
				resp.RenewState = "authorized"
			} else {
				resp.Status = "pending_approval"
				resp.RenewState = "pending_user_signature"
			}
		} else {
			resp.Status = agent.Status
			if lease != nil {
				resp.RenewState = string(lease.Phase)
				resp.LastRenewError = sanitizeHealthError(lease.LastError)
			}
		}
	}
	if agent == nil && lease != nil {
		resp.RenewState = string(lease.Phase)
		resp.LastRenewError = sanitizeHealthError(lease.LastError)
	}
	return connect.NewResponse(resp), nil
}

// VaultForceRotateAgent 经标准租约与栅栏协议强制续签指定账户 Agent。
func (s *Service) VaultForceRotateAgent(ctx context.Context, req *connect.Request[internalpb.VaultForceRotateAgentRequest]) (*connect.Response[internalpb.VaultForceRotateAgentResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil || s.renewer == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}

	network, err := networkModeToString(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	acc, err := s.repo.GetAccountByID(ctx, req.Msg.GetAccountId())
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil, rpcError(connect.CodeNotFound, ErrNotFound)
		}
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load account"))
	}
	if !strings.EqualFold(acc.Network, network) {
		return nil, rpcError(connect.CodeFailedPrecondition, errors.New("account network mismatch"))
	}
	actor := strings.TrimSpace(req.Msg.GetActor())
	if actor == "" {
		return nil, rpcError(connect.CodePermissionDenied, errors.New("actor is required for force rotate"))
	}
	if actor != acc.UserID {
		actorUser, uErr := s.repo.GetUserByID(ctx, actor)
		if uErr != nil {
			if errors.Is(uErr, ErrNotFound) {
				return nil, rpcError(connect.CodePermissionDenied, errors.New("actor is not authorized to rotate this account"))
			}
			return nil, rpcError(connect.CodeInternal, errors.New("failed to verify actor permission"))
		}
		if !strings.EqualFold(actorUser.Role, "admin") {
			return nil, rpcError(connect.CodePermissionDenied, errors.New("actor is not authorized to rotate this account"))
		}
	}
	// 纯非托管模式：生成一对全新的 180d 待签名无提币权交易 Agent，由前端唤起用户主钱包亲签 ApproveAgent。
	if s.core.Privy() == nil {
		now := s.now().UTC()
		// 若当前已有链上生效的 Agent，先检查避免用户取消签名导致可用 Agent 被误置 superseded。
		if current, cErr := s.repo.GetActiveAgentKey(ctx, acc.ID, network); cErr == nil && current != nil && current.ValidUntil.After(now) && s.core.Chain() != nil {
			if onChain, _ := s.core.Chain().HasExtraAgent(ctx, acc.Address, current.AgentAddress, network); onChain {
				lease, acquired, lErr := s.repo.AcquireRenewLease(ctx, acc.ID, network, actor, now, now.Add(DefaultLeaseTTL))
				if lErr != nil {
					return nil, rpcError(connect.CodeInternal, errors.New("failed to acquire agent rotate lease"))
				}
				if !acquired {
					return nil, rpcError(connect.CodeAlreadyExists, ErrLeaseBusy)
				}
				var fence uint64
				if lease.FenceToken > 0 {
					fence = uint64(lease.FenceToken)
				}
				return connect.NewResponse(&internalpb.VaultForceRotateAgentResponse{
					AccountId:  acc.ID,
					RenewState: "active_agent_preserved_pending_signature",
					FenceToken: fence,
					Receipt: &common.AsyncTaskReceipt{
						TaskId:        req.Msg.GetIdempotencyKey(),
						Scope:         "agent_rotate",
						Status:        common.AsyncTaskStatus_ASYNC_TASK_STATUS_PENDING,
						AcceptedAtMs:  now.UnixMilli(),
						CorrelationId: req.Msg.GetActor(),
					},
				}), nil
			}
		}
		lease, acquired, lErr := s.repo.AcquireRenewLease(ctx, acc.ID, network, actor, now, now.Add(DefaultLeaseTTL))
		if lErr != nil {
			return nil, rpcError(connect.CodeInternal, errors.New("failed to acquire agent rotate lease"))
		}
		if !acquired {
			return nil, rpcError(connect.CodeAlreadyExists, ErrLeaseBusy)
		}
		released := false
		defer func() {
			if !released {
				_ = s.repo.MarkRenewFailed(context.WithoutCancel(ctx), acc.ID, actor, lease.FenceToken, lease.Attempts+1, now, "rotate_aborted", false, now)
			}
		}()
		agentAddr, privKeyHex, genErr := vaultcore.GenerateAgentKeyPair()
		if genErr != nil {
			return nil, rpcError(connect.CodeInternal, errors.New("failed to generate replacement agent key"))
		}
		defer clear(privKeyHex)
		keyID, ciphertext, encErr := s.core.Keyring().EncryptAgentKey(acc.ID, agentAddr, network, privKeyHex)
		if encErr != nil {
			return nil, rpcError(connect.CodeInternal, errors.New("failed to encrypt replacement agent key"))
		}
		validUntil := now.Add(s.cfg.AgentTTL)
		agentName := buildShortAgentName(network, agentAddr)
		if _, repErr := s.repo.ReplaceActiveAgent(ctx, ReplaceActiveAgentParams{
			AccountID:           acc.ID,
			AccountAddress:      acc.Address,
			Network:             network,
			LeaseOwner:          actor,
			FenceToken:          lease.FenceToken,
			NewAgentAddress:     agentAddr,
			NewAgentName:        agentName,
			NewKeyID:            keyID,
			NewEncryptedPrivKey: ciphertext,
			NewValidUntil:       validUntil,
			Now:                 now,
		}); repErr != nil {
			if errors.Is(repErr, ErrStaleFence) {
				return nil, rpcError(connect.CodeAlreadyExists, repErr)
			}
			return nil, rpcError(connect.CodeInternal, errors.New("failed to persist replacement agent key"))
		}
		released = true
		var fence uint64
		if lease.FenceToken > 0 {
			fence = uint64(lease.FenceToken)
		}
		return connect.NewResponse(&internalpb.VaultForceRotateAgentResponse{
			AccountId:  acc.ID,
			RenewState: "pending_user_signature",
			FenceToken: fence,
			Receipt: &common.AsyncTaskReceipt{
				TaskId:        req.Msg.GetIdempotencyKey(),
				Scope:         "agent_rotate",
				Status:        common.AsyncTaskStatus_ASYNC_TASK_STATUS_SUCCEEDED,
				AcceptedAtMs:  now.UnixMilli(),
				CorrelationId: req.Msg.GetActor(),
			},
		}), nil
	}

	result, err := s.renewer.ForceRotate(ctx, req.Msg.GetAccountId(), network)
	if err != nil {
		if errors.Is(err, ErrLeaseBusy) || errors.Is(err, ErrStaleFence) {
			return nil, rpcError(connect.CodeAlreadyExists, err)
		}
		return nil, rpcError(connect.CodeInternal, errors.New("force rotate agent failed"))
	}

	// VaultForceRotateAgentRequest.FenceToken 在 proto 中为 uint64。
	var fence uint64
	if result.FenceToken > 0 {
		fence = uint64(result.FenceToken)
	}

	return connect.NewResponse(&internalpb.VaultForceRotateAgentResponse{
		AccountId:  result.AccountID,
		RenewState: string(result.Phase),
		FenceToken: fence,
		Receipt: &common.AsyncTaskReceipt{
			TaskId:        req.Msg.GetIdempotencyKey(),
			Scope:         "agent_rotate",
			Status:        common.AsyncTaskStatus_ASYNC_TASK_STATUS_SUCCEEDED,
			AcceptedAtMs:  s.now().UTC().UnixMilli(),
			CorrelationId: req.Msg.GetActor(),
		},
	}), nil
}

func (s *Service) ensureInitialNonCustodialAgent(ctx context.Context, acc Account, now time.Time) (AgentKey, error) {
	existing, err := s.repo.GetActiveAgentKey(ctx, acc.ID, acc.Network)
	if err == nil && existing != nil && existing.ValidUntil.After(now) {
		return *existing, nil
	}
	if err != nil && !errors.Is(err, ErrNotFound) {
		return AgentKey{}, rpcError(connect.CodeInternal, errors.New("failed to query active agent"))
	}

	agentAddr, privKeyHex, err := vaultcore.GenerateAgentKeyPair()
	if err != nil {
		return AgentKey{}, rpcError(connect.CodeInternal, errors.New("failed to generate initial agent key"))
	}
	defer clear(privKeyHex)

	keyID, ciphertext, err := s.core.Keyring().EncryptAgentKey(acc.ID, agentAddr, acc.Network, privKeyHex)
	if err != nil {
		return AgentKey{}, rpcError(connect.CodeInternal, errors.New("failed to encrypt initial agent key"))
	}

	validUntil := now.Add(s.cfg.AgentTTL)
	agentName := buildShortAgentName(acc.Network, agentAddr)
	if existing != nil {
		lease, acquired, lErr := s.repo.AcquireRenewLease(ctx, acc.ID, acc.Network, "vault-init", now, now.Add(DefaultLeaseTTL))
		if lErr != nil || !acquired {
			return AgentKey{}, rpcError(connect.CodeAlreadyExists, ErrLeaseBusy)
		}
		replaced, repErr := s.repo.ReplaceActiveAgent(ctx, ReplaceActiveAgentParams{
			AccountID:           acc.ID,
			AccountAddress:      acc.Address,
			Network:             acc.Network,
			LeaseOwner:          "vault-init",
			FenceToken:          lease.FenceToken,
			NewAgentAddress:     agentAddr,
			NewAgentName:        agentName,
			NewKeyID:            keyID,
			NewEncryptedPrivKey: ciphertext,
			NewValidUntil:       validUntil,
			Now:                 now,
		})
		if repErr != nil {
			return AgentKey{}, rpcError(connect.CodeInternal, errors.New("failed to replace expired agent key"))
		}
		return replaced, nil
	}

	saved, err := s.repo.InsertInitialAgentKey(ctx, AgentKey{
		ID:                  uuid.NewString(),
		AccountID:           acc.ID,
		AccountAddress:      acc.Address,
		Network:             acc.Network,
		AgentAddress:        agentAddr,
		AgentName:           agentName,
		KeyID:               keyID,
		EncryptedPrivateKey: ciphertext,
		ValidUntil:          validUntil,
		Status:              AgentStatusActive,
		FenceToken:          1,
		CreatedAt:           now,
		UpdatedAt:           now,
	})
	if err != nil {
		return AgentKey{}, rpcError(connect.CodeInternal, errors.New("failed to persist initial agent key"))
	}
	return saved, nil
}

func buildShortAgentName(network, agentAddr string) string {
	netTag := "tn"
	if strings.EqualFold(strings.TrimSpace(network), NetworkMainnet) {
		netTag = "mn"
	}
	suffix := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(agentAddr)), "0x")
	if len(suffix) > 6 {
		suffix = suffix[:6]
	}
	return fmt.Sprintf("ech-%s-%s", netTag, suffix)
}

func networkModeToString(mode common.NetworkMode) (string, error) {
	switch mode {
	case common.NetworkMode_NETWORK_MODE_MAINNET:
		return NetworkMainnet, nil
	case common.NetworkMode_NETWORK_MODE_TESTNET:
		return NetworkTestnet, nil
	default:
		return "", errors.New("unsupported execution network mode")
	}
}

func sanitizeHealthError(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.Contains(trimmed, vaultcore.EnvelopePrefix+":") || strings.Contains(strings.ToLower(trimmed), "private_key") {
		return "renew failed (redacted)"
	}
	return trimmed
}
