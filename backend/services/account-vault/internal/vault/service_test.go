package vault

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/decred/dcrd/dcrec/secp256k1/v4"

	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/platform/hmacauth"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/services/account-vault/internal/vault/internal/vaultcore"
)

type hmacRoundTripper struct {
	base   http.RoundTripper
	secret []byte
	nowFn  func() time.Time
}

func (rt *hmacRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		buf := &bytes.Buffer{}
		_, _ = buf.ReadFrom(req.Body)
		body = buf.Bytes()
		req.Body = http.NoBody
		if len(body) > 0 {
			req.Body = nopCloseBytes(body)
		}
	}
	hmacauth.SignRequest(req, rt.secret, body, rt.nowFn())
	return rt.base.RoundTrip(req)
}

type bytesReadCloser struct{ *bytes.Reader }

func (bytesReadCloser) Close() error { return nil }

func nopCloseBytes(b []byte) *bytesReadCloser { return &bytesReadCloser{bytes.NewReader(b)} }

func TestServiceHMACAndProbesAndAllRPCs(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	hmacSecret := []byte("super-secret-internal-hmac-key-for-tests")
	repo := newMemoryRepo()
	chain := &fakeChainReader{agents: map[string]bool{}}
	privy := &fakePrivyBridge{
		reclaimRes: vaultcore.ReclaimFundsResult{AmountUSDC: "125.50", TxHash: "0xreclaim"},
		withdrawHash: "0xwithdraw",
		onApprove: func(req vaultcore.ApproveAgentRequest) {
			chain.mu.Lock()
			chain.agents[strings.ToLower(req.AgentAddress)] = true
			chain.mu.Unlock()
		},
	}
	core := newTestVaultCore(t, privy, chain)
	renewer := NewRenewer(core, repo, RenewerConfig{
		OwnerID: "svc-test",
		NowFn:   func() time.Time { return now },
	})
	svc, err := NewService(core, repo, renewer, ServiceConfig{
		NowFn: func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("new service: %v", err)
	}

	mux := http.NewServeMux()
	ctrl := lifecycle.NewController("account-vault")
	ctrl.RegisterProbes(mux)
	_ = ctrl.Transition(lifecycle.StateReady)
	if _, mountErr := MountRoutes(mux, svc, hmacSecret, func() time.Time { return now }); mountErr != nil {
		t.Fatalf("mount routes: %v", mountErr)
	}
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// 1. 探针必须免 HMAC 可直接访问。
	for _, probe := range []string{"/livez", "/readyz", "/health"} {
		resp, reqErr := http.Get(srv.URL + probe)
		if reqErr != nil {
			t.Fatalf("probe %s failed: %v", probe, reqErr)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("probe %s expected 200, got %d", probe, resp.StatusCode)
		}
	}

	// 2. HMAC 缺失必须返回 HTTP 401。
	rawResp, err := http.Post(
		srv.URL+internalpbconnect.VaultInternalServiceGetJwksProcedure,
		"application/json",
		strings.NewReader("{}"),
	)
	if err != nil {
		t.Fatalf("unsigned rpc failed: %v", err)
	}
	_ = rawResp.Body.Close()
	if rawResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for missing HMAC, got %d", rawResp.StatusCode)
	}

	// 构造带 HMAC 自动签名的客户端。
	httpClient := &http.Client{
		Transport: &hmacRoundTripper{
			base:   http.DefaultTransport,
			secret: hmacSecret,
			nowFn:  func() time.Time { return now },
		},
	}
	client := internalpbconnect.NewVaultInternalServiceClient(httpClient, srv.URL)
	ctx := context.Background()

	// RPC 1: GetJwks（双 kid）。
	jwksResp, err := client.GetJwks(ctx, connect.NewRequest(&internalpb.GetJwksRequest{}))
	if err != nil {
		t.Fatalf("GetJwks failed: %v", err)
	}
	var doc struct {
		Keys []struct {
			Kid string `json:"kid"`
		} `json:"keys"`
	}
	if err = json.Unmarshal([]byte(jwksResp.Msg.GetJwksJson()), &doc); err != nil || len(doc.Keys) != 2 {
		t.Fatalf("expected 2 jwks keys, got %s err=%v", jwksResp.Msg.GetJwksJson(), err)
	}

	// RPC 2: IssueSessionToken。
	issResp, err := client.IssueSessionToken(ctx, connect.NewRequest(&internalpb.IssueSessionTokenRequest{
		SubjectId:  "sub-direct",
		Roles:      []string{"admin"},
		TtlSeconds: 900,
	}))
	if err != nil || issResp.Msg.GetAccessToken() == "" || issResp.Msg.GetKeyId() != "kid-active" {
		t.Fatalf("IssueSessionToken failed: resp=%v err=%v", issResp, err)
	}

	// RPC 3 & 4: VaultIssueSiweNonce + VerifySiweAndIssueToken + nonce 防重放。
	walletPriv, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		t.Fatalf("generate wallet key: %v", err)
	}
	walletAddr := vaultcore.DeriveEthereumAddress(walletPriv.PubKey())
	nonceResp, err := client.VaultIssueSiweNonce(ctx, connect.NewRequest(&internalpb.VaultIssueSiweNonceRequest{
		WalletAddress: walletAddr,
		Domain:        "app.echelonfi.test",
		ChainId:       421614,
	}))
	if err != nil {
		t.Fatalf("VaultIssueSiweNonce failed: %v", err)
	}
	sigHex, err := vaultcore.SignPersonalMessage(walletPriv, nonceResp.Msg.GetMessage())
	if err != nil {
		t.Fatalf("sign siwe: %v", err)
	}
	verifyResp, err := client.VerifySiweAndIssueToken(ctx, connect.NewRequest(&internalpb.VerifySiweAndIssueTokenRequest{
		Message:   nonceResp.Msg.GetMessage(),
		Signature: sigHex,
	}))
	if err != nil || verifyResp.Msg.GetAccessToken() == "" || verifyResp.Msg.GetRefreshToken() == "" {
		t.Fatalf("VerifySiweAndIssueToken failed: resp=%v err=%v", verifyResp, err)
	}
	userID := verifyResp.Msg.GetSubjectId()

	// 重放同一 nonce 必须返回 Unauthenticated。
	if _, replayErr := client.VerifySiweAndIssueToken(ctx, connect.NewRequest(&internalpb.VerifySiweAndIssueTokenRequest{
		Message:   nonceResp.Msg.GetMessage(),
		Signature: sigHex,
	})); connect.CodeOf(replayErr) != connect.CodeUnauthenticated {
		t.Fatalf("expected CodeUnauthenticated on nonce replay, got %v", replayErr)
	}

	// protovalidate 校验：非法钱包地址必须返回 InvalidArgument。
	if _, valErr := client.VaultIssueSiweNonce(ctx, connect.NewRequest(&internalpb.VaultIssueSiweNonceRequest{
		WalletAddress: "not-an-address",
		Domain:        "app.echelonfi.test",
		ChainId:       421614,
	})); connect.CodeOf(valErr) != connect.CodeInvalidArgument {
		t.Fatalf("expected CodeInvalidArgument, got %v", valErr)
	}

	// RPC 5: EnsureTradingAccounts（纯非托管：绑定用户自有钱包地址 + 生成 180d 待授权无提币权 Agent + 幂等）。
	ens1, err := client.EnsureTradingAccounts(ctx, connect.NewRequest(&internalpb.EnsureTradingAccountsRequest{
		SubjectId:        userID,
		WalletAddress:    walletAddr,
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
		IdempotencyKey:   "ensure-1",
	}))
	if err != nil || !ens1.Msg.GetCreated() || ens1.Msg.GetAgentAddress() == "" {
		t.Fatalf("EnsureTradingAccounts #1 failed: resp=%v err=%v", ens1, err)
	}
	if !strings.EqualFold(ens1.Msg.GetFundingAddress(), walletAddr) || !strings.EqualFold(ens1.Msg.GetPrimaryCopyAddress(), walletAddr) {
		t.Fatalf("non-custodial funding address must equal user wallet, got funding=%s copy=%s want=%s", ens1.Msg.GetFundingAddress(), ens1.Msg.GetPrimaryCopyAddress(), walletAddr)
	}
	ens2, err := client.EnsureTradingAccounts(ctx, connect.NewRequest(&internalpb.EnsureTradingAccountsRequest{
		SubjectId:        userID,
		WalletAddress:    walletAddr,
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
		IdempotencyKey:   "ensure-1",
	}))
	if err != nil || ens2.Msg.GetCreated() || ens2.Msg.GetFundingAccountId() != ens1.Msg.GetFundingAccountId() {
		t.Fatalf("EnsureTradingAccounts #2 idempotency failed: resp=%v err=%v", ens2, err)
	}

	// RPC 6/7/8: 纯非托管模式必须硬性拒绝托管子账户创建、归集与后端代发提现。
	if _, isoErr := client.ProvisionIsolatedAccount(ctx, connect.NewRequest(&internalpb.ProvisionIsolatedAccountRequest{
		SubjectId:        userID,
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
		Coin:             "ETH",
		SubscriptionId:   "sub-eth-1",
		IdempotencyKey:   "iso-1",
	})); connect.CodeOf(isoErr) != connect.CodeFailedPrecondition {
		t.Fatalf("expected CodeFailedPrecondition for ProvisionIsolatedAccount, got %v", isoErr)
	}
	if _, recErr := client.ReclaimIsolatedAccount(ctx, connect.NewRequest(&internalpb.ReclaimIsolatedAccountRequest{
		SubjectId:            userID,
		ExecutionNetwork:     common.NetworkMode_NETWORK_MODE_TESTNET,
		SourceAccountId:      ens1.Msg.GetFundingAccountId(),
		TargetFundingAddress: ens1.Msg.GetFundingAddress(),
		IdempotencyKey:       "reclaim-1",
	})); connect.CodeOf(recErr) != connect.CodeFailedPrecondition {
		t.Fatalf("expected CodeFailedPrecondition for ReclaimIsolatedAccount, got %v", recErr)
	}
	dest := "0x9999999999999999999999999999999999999999"
	if _, wdErr := client.ExecuteWithdraw(ctx, connect.NewRequest(&internalpb.ExecuteWithdrawRequest{
		SubjectId:          userID,
		ExecutionNetwork:   common.NetworkMode_NETWORK_MODE_TESTNET,
		AmountUsdc:         "50.25",
		DestinationAddress: dest,
		OwnerSignature:     sigHex,
		IdempotencyKey:     "wd-1",
	})); connect.CodeOf(wdErr) != connect.CodeFailedPrecondition {
		t.Fatalf("expected CodeFailedPrecondition for ExecuteWithdraw in non-custodial mode, got %v", wdErr)
	}

	// RPC 9: VaultGetAgentHealth（物理无密钥；未上链时返回 pending_user_signature，上链后返回 authorized）。
	healthPending, err := client.VaultGetAgentHealth(ctx, connect.NewRequest(&internalpb.VaultGetAgentHealthRequest{
		SubjectId:        userID,
		AccountId:        ens1.Msg.GetFundingAccountId(),
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
	}))
	if err != nil || healthPending.Msg.GetRenewState() != "pending_user_signature" || healthPending.Msg.GetStatus() != "pending_approval" {
		t.Fatalf("expected pending_user_signature before on-chain approval, got resp=%+v err=%v", healthPending, err)
	}
	chain.mu.Lock()
	chain.agents[strings.ToLower(ens1.Msg.GetAgentAddress())] = true
	chain.mu.Unlock()
	healthAuth, err := client.VaultGetAgentHealth(ctx, connect.NewRequest(&internalpb.VaultGetAgentHealthRequest{
		SubjectId:        userID,
		AccountId:        ens1.Msg.GetFundingAccountId(),
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
	}))
	if err != nil || healthAuth.Msg.GetRenewState() != "authorized" || healthAuth.Msg.GetStatus() != AgentStatusActive {
		t.Fatalf("expected authorized after on-chain extraAgents match, got resp=%+v err=%v", healthAuth, err)
	}

	// RPC 10: VaultForceRotateAgent（越权拦截 + 管理员/本人轮换）。
	otherUser, err := repo.GetOrCreateUserByAddress(ctx, "0x7777777777777777777777777777777777777777", "privy-other", now)
	if err != nil {
		t.Fatalf("create other user: %v", err)
	}
	if _, permErr := client.VaultForceRotateAgent(ctx, connect.NewRequest(&internalpb.VaultForceRotateAgentRequest{
		AccountId:        ens1.Msg.GetFundingAccountId(),
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
		Actor:            otherUser.ID,
		Reason:           "unauthorized rotation attempt",
		IdempotencyKey:   "rot-unauth",
	})); connect.CodeOf(permErr) != connect.CodePermissionDenied {
		t.Fatalf("expected CodePermissionDenied for cross-user rotate, got %v", permErr)
	}
	adminUser, err := repo.GetOrCreateUserByAddress(ctx, "0x8888888888888888888888888888888888888888", "privy-admin", now)
	if err != nil {
		t.Fatalf("create admin user: %v", err)
	}
	adminUser.Role = "admin"
	repo.users[adminUser.ID] = adminUser

	rotResp, err := client.VaultForceRotateAgent(ctx, connect.NewRequest(&internalpb.VaultForceRotateAgentRequest{
		AccountId:        ens1.Msg.GetFundingAccountId(),
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
		Actor:            adminUser.ID,
		Reason:           "manual rotation test",
		IdempotencyKey:   "rot-1",
	}))
	if err != nil || rotResp.Msg.GetFenceToken() != 2 || rotResp.Msg.GetRenewState() != string(RenewPhaseSucceeded) {
		t.Fatalf("VaultForceRotateAgent failed: resp=%v err=%v", rotResp, err)
	}

	// 安全回归：IssueSessionToken 超大 TTL 拒绝。
	if _, ttlErr := client.IssueSessionToken(ctx, connect.NewRequest(&internalpb.IssueSessionTokenRequest{
		SubjectId:  "sub-direct",
		Roles:      []string{"user"},
		TtlSeconds: 999999,
	})); connect.CodeOf(ttlErr) != connect.CodeInvalidArgument {
		t.Fatalf("expected CodeInvalidArgument for excessive TTL, got %v", ttlErr)
	}

	// 非托管模式（Privy == nil）：VaultForceRotateAgent 生成全新待签 Agent，且不触发 Privy。
	ncCore := newTestVaultCore(t, nil, chain)
	ncSvc, err := NewService(ncCore, repo, nil, ServiceConfig{
		NowFn: func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("new non-custodial service: %v", err)
	}
	if !ncSvc.HasChainDependencies() {
		t.Fatal("expected HasChainDependencies=true with chain reader only")
	}
	ncRot, err := ncSvc.VaultForceRotateAgent(ctx, connect.NewRequest(&internalpb.VaultForceRotateAgentRequest{
		AccountId:        ens1.Msg.GetFundingAccountId(),
		ExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
		Actor:            userID,
		Reason:           "user rotate",
		IdempotencyKey:   "rot-nc-1",
	}))
	if err != nil || ncRot.Msg.GetRenewState() != "active_agent_preserved_pending_signature" {
		t.Fatalf("non-custodial rotate should preserve active on-chain agent: resp=%v err=%v", ncRot, err)
	}
}
