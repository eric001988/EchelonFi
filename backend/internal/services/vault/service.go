// Package vault 是 L4 account-vault 独立服务实现，仅对 L2 暴露 HMAC 内部 ConnectRPC。
package vault

import (
	"context"
	"crypto/rand"
	"encoding/base64"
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
	"github.com/shopspring/decimal"
	"google.golang.org/protobuf/proto"

	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/platform/hmacauth"
	"echelonfi/internal/services/vault/internal/vaultcore"
)

const (
	defaultSiweNonceTTL = 5 * time.Minute
	defaultAccessTTL    = 15 * time.Minute
	maxAccessTTL        = 24 * time.Hour
	defaultAgentTTL     = 30 * 24 * time.Hour
)

var _ internalpbconnect.VaultInternalServiceHandler = (*Service)(nil)

// Run 启动 account-vault 后台巡检循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("service worker started", slog.String("service", "account-vault"))
	<-ctx.Done()
	logger.Info("service worker drained", slog.String("service", "account-vault"))
	return nil
}

// ServiceConfig 描述 Vault ConnectRPC 服务配置。
type ServiceConfig struct {
	SiweNonceTTL time.Duration
	AccessTTL    time.Duration
	AgentTTL     time.Duration
	NowFn        func() time.Time
	Logger       *slog.Logger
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

// HasChainDependencies 报告金库是否已接线 PrivyBridge 与 ChainAgentReader。
func (s *Service) HasChainDependencies() bool {
	return s != nil && s.core != nil && s.core.Privy() != nil && s.core.Chain() != nil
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

// IssueSessionToken 签发 RS256 Access JWT（私钥永不出金库）。
func (s *Service) IssueSessionToken(_ context.Context, req *connect.Request[internalpb.IssueSessionTokenRequest]) (*connect.Response[internalpb.IssueSessionTokenResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	ttl := time.Duration(req.Msg.GetTtlSeconds()) * time.Second
	if ttl <= 0 || ttl > maxAccessTTL {
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("ttl_seconds must be between 1 and %d", int64(maxAccessTTL/time.Second)))
	}
	token, kid, expiresAt, err := s.core.JWTSigner().SignAccessToken(vaultcore.AccessClaims{
		SubjectID:     req.Msg.GetSubjectId(),
		WalletAddress: req.Msg.GetWalletAddress(),
		Roles:         req.Msg.GetRoles(),
	}, ttl, s.now().UTC())
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to sign session token"))
	}
	return connect.NewResponse(&internalpb.IssueSessionTokenResponse{
		AccessToken: token,
		ExpiresAtMs: expiresAt.UnixMilli(),
		KeyId:       kid,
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
	role := strings.TrimSpace(user.Role)
	if role == "" {
		role = "user"
	}

	refreshRaw := make([]byte, 32)
	if _, err = rand.Read(refreshRaw); err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to generate refresh token"))
	}
	refreshToken := base64.RawURLEncoding.EncodeToString(refreshRaw)
	clear(refreshRaw)

	accessToken, kid, expiresAt, err := s.core.JWTSigner().SignAccessToken(vaultcore.AccessClaims{
		SubjectID:     user.ID,
		WalletAddress: user.LoginAddress,
		Roles:         []string{role},
		SessionID:     uuid.NewString(),
	}, s.cfg.AccessTTL, now)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to sign access token"))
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

// EnsureTradingAccounts 幂等创建 Privy 托管钱包与初始 30d Agent。
func (s *Service) EnsureTradingAccounts(ctx context.Context, req *connect.Request[internalpb.EnsureTradingAccountsRequest]) (*connect.Response[internalpb.EnsureTradingAccountsResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}
	if s.core.Privy() == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("privy bridge is not configured"))
	}

	network, err := networkModeToString(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	now := s.now().UTC()
	existing, err := s.repo.GetAccountsByUserAndNetwork(ctx, req.Msg.GetSubjectId(), network)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to query trading accounts"))
	}

	var fundingAcc *Account
	for i := range existing {
		if existing[i].AccountType == AccountTypeFunding && existing[i].DerivationIndex == 0 {
			fundingAcc = &existing[i]
			break
		}
	}

	created := false
	if fundingAcc == nil {
		wallet, wErr := s.core.Privy().EnsureUserAndWallet(
			ctx,
			req.Msg.GetIdempotencyKey(),
			strings.ToLower(req.Msg.GetWalletAddress()),
			network,
			s.core.Policy(),
		)
		if wErr != nil {
			return nil, rpcError(connect.CodeUnavailable, errors.New("failed to provision privy wallet"))
		}
		acc, isNew, uErr := s.repo.UpsertAccount(ctx, Account{
			ID:              uuid.NewString(),
			UserID:          req.Msg.GetSubjectId(),
			AccountType:     AccountTypeFunding,
			Address:         strings.ToLower(wallet.Address),
			PrivyWalletID:   wallet.WalletID,
			DerivationIndex: 0,
			Network:         network,
			Status:          AccountStatusActive,
			CreatedAt:       now,
			UpdatedAt:       now,
		})
		if uErr != nil {
			return nil, rpcError(connect.CodeInternal, errors.New("failed to persist funding account"))
		}
		fundingAcc = &acc
		created = isNew
	}

	agent, err := s.ensureInitialAgent(ctx, *fundingAcc, req.Msg.GetIdempotencyKey(), now)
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

// ProvisionIsolatedAccount 在同币冲突时按需派生 copy_isolated 隔离子账户与初始 30d Agent。
func (s *Service) ProvisionIsolatedAccount(ctx context.Context, req *connect.Request[internalpb.ProvisionIsolatedAccountRequest]) (*connect.Response[internalpb.ProvisionIsolatedAccountResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}
	if s.core.Privy() == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("privy bridge is not configured"))
	}

	network, err := networkModeToString(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	user, err := s.repo.GetUserByID(ctx, req.Msg.GetSubjectId())
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil, rpcError(connect.CodeNotFound, ErrNotFound)
		}
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load user"))
	}
	unlock := s.lockIsolatedUser(user.ID, network)
	defer unlock()

	derivIdx, err := s.repo.NextIsolatedDerivationIndex(ctx, user.ID, network)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to allocate derivation index"))
	}

	wallet, err := s.core.Privy().ProvisionIsolatedWallet(
		ctx,
		req.Msg.GetIdempotencyKey(),
		user.PrivyUserID,
		network,
		derivIdx,
		s.core.Policy(),
	)
	if err != nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("failed to provision isolated wallet"))
	}

	now := s.now().UTC()
	acc, _, err := s.repo.UpsertAccount(ctx, Account{
		ID:              uuid.NewString(),
		UserID:          user.ID,
		AccountType:     AccountTypeCopyIsolated,
		Address:         strings.ToLower(wallet.Address),
		PrivyWalletID:   wallet.WalletID,
		DerivationIndex: derivIdx,
		Network:         network,
		Status:          AccountStatusActive,
		CreatedAt:       now,
		UpdatedAt:       now,
	})
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to persist isolated account"))
	}
	if acc.UserID != user.ID || acc.AccountType != AccountTypeCopyIsolated {
		return nil, rpcError(connect.CodeAlreadyExists, errors.New("isolated wallet address already bound to another account"))
	}

	agent, err := s.ensureInitialAgent(ctx, acc, req.Msg.GetIdempotencyKey(), now)
	if err != nil {
		return nil, err
	}

	return connect.NewResponse(&internalpb.ProvisionIsolatedAccountResponse{
		IsolatedAccountId: acc.ID,
		IsolatedAddress:   acc.Address,
		AgentAddress:      agent.AgentAddress,
		AgentValidUntilMs: agent.ValidUntil.UnixMilli(),
	}), nil
}

// ReclaimIsolatedAccount 回收隔离子账户资金回主资金账户。
func (s *Service) ReclaimIsolatedAccount(ctx context.Context, req *connect.Request[internalpb.ReclaimIsolatedAccountRequest]) (*connect.Response[internalpb.ReclaimIsolatedAccountResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}
	if s.core.Privy() == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("privy bridge is not configured"))
	}

	network, err := networkModeToString(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	srcAcc, err := s.repo.GetAccountByID(ctx, req.Msg.GetSourceAccountId())
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil, rpcError(connect.CodeNotFound, ErrNotFound)
		}
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load source account"))
	}
	if srcAcc.UserID != req.Msg.GetSubjectId() {
		return nil, rpcError(connect.CodePermissionDenied, errors.New("account does not belong to subject"))
	}
	if srcAcc.AccountType != AccountTypeCopyIsolated {
		return nil, rpcError(connect.CodeFailedPrecondition, errors.New("source account is not a copy_isolated account"))
	}
	if !strings.EqualFold(srcAcc.Network, network) {
		return nil, rpcError(connect.CodeFailedPrecondition, errors.New("source account network mismatch"))
	}

	accounts, err := s.repo.GetAccountsByUserAndNetwork(ctx, req.Msg.GetSubjectId(), network)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load user accounts"))
	}
	var fundingAcc *Account
	for i := range accounts {
		if accounts[i].AccountType == AccountTypeFunding {
			fundingAcc = &accounts[i]
			break
		}
	}
	if fundingAcc == nil {
		return nil, rpcError(connect.CodeNotFound, errors.New("funding account not found"))
	}
	targetAddr := strings.ToLower(strings.TrimSpace(req.Msg.GetTargetFundingAddress()))
	if !strings.EqualFold(targetAddr, fundingAcc.Address) {
		return nil, rpcError(connect.CodePermissionDenied, errors.New("target_funding_address must match subject funding account on same network"))
	}

	now := s.now().UTC()
	tr, isNew, err := s.repo.CreateOrGetTransfer(ctx, Transfer{
		ID:             uuid.NewString(),
		UserID:         req.Msg.GetSubjectId(),
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		TransferType:   TransferTypeInternal,
		FromAddress:    srcAcc.Address,
		ToAddress:      fundingAcc.Address,
		AmountUSDC:     decimal.NewFromFloat(0.000001), // 占位正数满足 DB amount_usdc > 0，成功后回填实际回收额
		Network:        network,
		Status:         TransferStatusPend,
		CreatedAt:      now,
		UpdatedAt:      now,
	})
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to record reclaim transfer"))
	}
	if !isNew {
		return connect.NewResponse(&internalpb.ReclaimIsolatedAccountResponse{
			Status:              tr.Status,
			ReclaimedAmountUsdc: tr.AmountUSDC.String(),
			TransferTxHash:      tr.TxHash,
		}), nil
	}

	result, err := s.core.Privy().ReclaimFunds(ctx, vaultcore.ReclaimFundsRequest{
		IdempotencyKey:       req.Msg.GetIdempotencyKey(),
		SourceWalletID:       srcAcc.PrivyWalletID,
		SourceAccountAddress: srcAcc.Address,
		TargetFundingAddress: fundingAcc.Address,
		Network:              network,
	})
	if err != nil {
		_ = s.repo.UpdateTransferResult(ctx, tr.ID, TransferStatusFail, "", err.Error(), s.now().UTC()) //nolint:errcheck // 保留上游错误返回
		return nil, rpcError(connect.CodeUnavailable, errors.New("failed to reclaim isolated account funds"))
	}
	if err = s.repo.UpdateTransferResult(ctx, tr.ID, TransferStatusSubmit, result.TxHash, "", s.now().UTC()); err != nil {
		s.log.Error("failed to persist submitted reclaim tx", slog.String("transfer_id", tr.ID), slog.String("error", err.Error()))
	}

	return connect.NewResponse(&internalpb.ReclaimIsolatedAccountResponse{
		Status:              TransferStatusSubmit,
		ReclaimedAmountUsdc: result.AmountUSDC,
		TransferTxHash:      result.TxHash,
	}), nil
}

// ExecuteWithdraw 强制校验 Withdraw Deny Policy 边界与主钱包显式签名后执行提现。
func (s *Service) ExecuteWithdraw(ctx context.Context, req *connect.Request[internalpb.ExecuteWithdrawRequest]) (*connect.Response[internalpb.ExecuteWithdrawResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, ErrRepositoryUnavailable)
	}
	if s.core.Privy() == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("privy bridge is not configured"))
	}
	if err := s.core.Policy().Validate(); err != nil {
		return nil, rpcError(connect.CodeFailedPrecondition, err)
	}

	network, err := networkModeToString(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	amount, err := decimal.NewFromString(strings.TrimSpace(req.Msg.GetAmountUsdc()))
	if err != nil || !amount.IsPositive() {
		return nil, rpcError(connect.CodeInvalidArgument, errors.New("amount_usdc must be a positive decimal string"))
	}

	user, err := s.repo.GetUserByID(ctx, req.Msg.GetSubjectId())
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil, rpcError(connect.CodeNotFound, ErrNotFound)
		}
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load user"))
	}

	// 强制要求用户显式主钱包签名授权，防止 API/Agent 绕过提现边界。
	// 兼容规范化 amount.String() 与与数值严格相等的原始字符串（如 "100.00"）。
	rawAmount := strings.TrimSpace(req.Msg.GetAmountUsdc())
	withdrawMsg := BuildWithdrawMessage(
		user.ID,
		req.Msg.GetDestinationAddress(),
		amount.String(),
		network,
		req.Msg.GetIdempotencyKey(),
	)
	sigErr := vaultcore.VerifyPersonalSign(withdrawMsg, req.Msg.GetOwnerSignature(), user.LoginAddress)
	if sigErr != nil && rawAmount != amount.String() {
		rawWithdrawMsg := BuildWithdrawMessage(
			user.ID,
			req.Msg.GetDestinationAddress(),
			rawAmount,
			network,
			req.Msg.GetIdempotencyKey(),
		)
		sigErr = vaultcore.VerifyPersonalSign(rawWithdrawMsg, req.Msg.GetOwnerSignature(), user.LoginAddress)
	}
	if sigErr != nil {
		return nil, rpcError(connect.CodePermissionDenied, fmt.Errorf("owner withdraw signature rejected: %w", sigErr))
	}

	accounts, err := s.repo.GetAccountsByUserAndNetwork(ctx, user.ID, network)
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to load funding account"))
	}
	var fundingAcc *Account
	for i := range accounts {
		if accounts[i].AccountType == AccountTypeFunding {
			fundingAcc = &accounts[i]
			break
		}
	}
	if fundingAcc == nil {
		return nil, rpcError(connect.CodeNotFound, errors.New("funding account not found"))
	}

	now := s.now().UTC()
	tr, isNew, err := s.repo.CreateOrGetTransfer(ctx, Transfer{
		ID:             uuid.NewString(),
		UserID:         user.ID,
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		TransferType:   TransferTypeWithdraw,
		FromAddress:    fundingAcc.Address,
		ToAddress:      strings.ToLower(req.Msg.GetDestinationAddress()),
		AmountUSDC:     amount,
		Network:        network,
		Status:         TransferStatusPend,
		CreatedAt:      now,
		UpdatedAt:      now,
	})
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to record withdraw transfer"))
	}
	if !isNew {
		return connect.NewResponse(&internalpb.ExecuteWithdrawResponse{
			TransferId:    tr.ID,
			Status:        tr.Status,
			TxHash:        tr.TxHash,
			SubmittedAtMs: tr.UpdatedAt.UnixMilli(),
		}), nil
	}

	policyDigest, err := s.core.Policy().Digest()
	if err != nil {
		return nil, rpcError(connect.CodeInternal, errors.New("failed to compute policy digest"))
	}
	txHash, err := s.core.Privy().ExecuteWithdraw(ctx, vaultcore.WithdrawRequest{
		IdempotencyKey:     req.Msg.GetIdempotencyKey(),
		SubjectID:          user.ID,
		WalletID:           fundingAcc.PrivyWalletID,
		SourceAddress:      fundingAcc.Address,
		DestinationAddress: strings.ToLower(req.Msg.GetDestinationAddress()),
		AmountUSDC:         amount.String(),
		Network:            network,
		OwnerSignature:     req.Msg.GetOwnerSignature(),
		PolicyDigest:       policyDigest,
	})
	if err != nil {
		_ = s.repo.UpdateTransferResult(ctx, tr.ID, TransferStatusFail, "", err.Error(), s.now().UTC()) //nolint:errcheck // 保留原始上游错误返回
		return nil, rpcError(connect.CodeUnavailable, errors.New("withdraw submission failed"))
	}
	submittedAt := s.now().UTC()
	if err = s.repo.UpdateTransferResult(ctx, tr.ID, TransferStatusSubmit, txHash, "", submittedAt); err != nil {
		s.log.Error("failed to persist submitted withdraw tx", slog.String("transfer_id", tr.ID), slog.String("error", err.Error()))
	}

	return connect.NewResponse(&internalpb.ExecuteWithdrawResponse{
		TransferId:    tr.ID,
		Status:        TransferStatusSubmit,
		TxHash:        txHash,
		SubmittedAtMs: submittedAt.UnixMilli(),
	}), nil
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
		resp.Status = agent.Status
		resp.ValidUntilMs = agent.ValidUntil.UnixMilli()
	}
	if lease != nil {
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

func (s *Service) ensureInitialAgent(ctx context.Context, acc Account, idempotencyKey string, now time.Time) (AgentKey, error) {
	existing, err := s.repo.GetActiveAgentKey(ctx, acc.ID, acc.Network)
	if err == nil && existing != nil {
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
	agentName := fmt.Sprintf("echelon-%s-init", acc.Network)
	if err = s.core.Privy().ApproveAgent(ctx, vaultcore.ApproveAgentRequest{
		IdempotencyKey: idempotencyKey + ":agent",
		WalletID:       acc.PrivyWalletID,
		AccountAddress: acc.Address,
		AgentAddress:   agentAddr,
		AgentName:      agentName,
		Network:        acc.Network,
		ValidUntil:     validUntil,
	}); err != nil {
		return AgentKey{}, rpcError(connect.CodeUnavailable, errors.New("failed to approve initial agent"))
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
