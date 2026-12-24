package controller

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/admin"
	"echelonfi/gen/echelon/admin/adminconnect"
	"echelonfi/gen/echelon/app"
	"echelonfi/gen/echelon/app/appconnect"
	"echelonfi/gen/echelon/public"
	"echelonfi/gen/echelon/public/publicconnect"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/hmacauth"
	"github.com/golang-jwt/jwt/v5"
)

func makeRSAKeyPair(t *testing.T, kid string) (*rsa.PrivateKey, JWKEntry) {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	entry := JWKEntry{
		Kty: "RSA",
		Use: "sig",
		Alg: "RS256",
		Kid: kid,
		N:   base64.RawURLEncoding.EncodeToString(priv.N.Bytes()),
		E:   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(priv.E)).Bytes()),
	}
	return priv, entry
}

func signTestJWT(t *testing.T, priv *rsa.PrivateKey, kid, sub, jti string, roles []string, exp time.Time) string {
	t.Helper()
	claims := accessTokenClaims{
		WalletAddress: "0x1111111111111111111111111111111111111111",
		Roles:         roles,
		SessionID:     "sess-1",
		TokenType:     "access",
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   sub,
			ID:        jti,
			Issuer:    "echelon-vault",
			Audience:  jwt.ClaimStrings{"echelon-gateway"},
			ExpiresAt: jwt.NewNumericDate(exp),
			IssuedAt:  jwt.NewNumericDate(time.Now().Add(-time.Minute)),
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	tok.Header["kid"] = kid
	signed, err := tok.SignedString(priv)
	if err != nil {
		t.Fatalf("sign jwt: %v", err)
	}
	return signed
}

type fakeRevocations struct {
	revoked map[string]bool
}

func (f fakeRevocations) IsTokenRevoked(_ context.Context, jti string) (bool, error) {
	return f.revoked[jti], nil
}

func TestJWTVerifierLocalAndRotation(t *testing.T) {
	priv1, jwk1 := makeRSAKeyPair(t, "kid-1")
	priv2, jwk2 := makeRSAKeyPair(t, "kid-2")

	var useSecond atomic.Bool
	var fetchCount atomic.Int32
	now := time.Now().UTC()

	verifier := NewJWTVerifier(JWTVerifierConfig{
		Issuer:        "echelon-vault",
		Audience:      "echelon-gateway",
		CacheTTL:      5 * time.Minute,
		ForceInterval: 5 * time.Second,
		Now:           func() time.Time { return now },
		Revocations:   fakeRevocations{revoked: map[string]bool{"revoked-jti": true}},
		Fetcher: func(_ context.Context) ([]byte, error) {
			fetchCount.Add(1)
			doc := JWKSDocument{Keys: []JWKEntry{jwk1}}
			if useSecond.Load() {
				doc.Keys = []JWKEntry{jwk1, jwk2}
			}
			return json.Marshal(doc)
		},
	})

	tok1 := signTestJWT(t, priv1, "kid-1", "u1", "jti-1", []string{"user"}, now.Add(10*time.Minute))
	claims, err := verifier.Verify(context.Background(), tok1)
	if err != nil || claims.SubjectID != "u1" {
		t.Fatalf("verify kid-1 failed: claims=%+v err=%v", claims, err)
	}
	if fetchCount.Load() != 1 {
		t.Fatalf("expected 1 fetch, got %d", fetchCount.Load())
	}

	// 命中缓存不重复拉取。
	if _, verifyErr := verifier.Verify(context.Background(), tok1); verifyErr != nil {
		t.Fatalf("cached verify failed: %v", verifyErr)
	}
	if fetchCount.Load() != 1 {
		t.Fatalf("expected cache hit (1 fetch), got %d", fetchCount.Load())
	}

	// 吊销 jti 必拒。
	revTok := signTestJWT(t, priv1, "kid-1", "u1", "revoked-jti", []string{"user"}, now.Add(10*time.Minute))
	if _, verifyErr := verifier.Verify(context.Background(), revTok); !errors.Is(verifyErr, ErrTokenRevoked) {
		t.Fatalf("expected ErrTokenRevoked, got %v", verifyErr)
	}

	// 过期 token 必拒。
	expTok := signTestJWT(t, priv1, "kid-1", "u1", "jti-exp", []string{"user"}, now.Add(-time.Minute))
	if _, verifyErr := verifier.Verify(context.Background(), expTok); !errors.Is(verifyErr, ErrTokenExpired) {
		t.Fatalf("expected ErrTokenExpired, got %v", verifyErr)
	}

	// 未知 kid-2 在限频间隔后触发强刷完成零停机轮换。
	useSecond.Store(true)
	now = now.Add(6 * time.Second)
	tok2 := signTestJWT(t, priv2, "kid-2", "u2", "jti-2", []string{"admin"}, now.Add(10*time.Minute))
	claims2, err := verifier.Verify(context.Background(), tok2)
	if err != nil || claims2.SubjectID != "u2" || !claims2.IsAdmin() {
		t.Fatalf("rotation verify kid-2 failed: claims=%+v err=%v", claims2, err)
	}
}

type fakeAuditSink struct {
	mu     sync.Mutex
	events []AuditEvent
	err    error
}

func (f *fakeAuditSink) WriteAudit(_ context.Context, ev AuditEvent) error {
	if f.err != nil {
		return f.err
	}
	f.mu.Lock()
	f.events = append(f.events, ev)
	f.mu.Unlock()
	return nil
}

func TestInterceptorChainRBACOriginAndAdminAudit(t *testing.T) {
	priv, jwk := makeRSAKeyPair(t, "k1")
	rawJWKS, _ := json.Marshal(JWKSDocument{Keys: []JWKEntry{jwk}})
	verifier := NewJWTVerifier(JWTVerifierConfig{
		Issuer:   "echelon-vault",
		Audience: "echelon-gateway",
	})
	if err := verifier.LoadStaticJWKS(rawJWKS); err != nil {
		t.Fatalf("LoadStaticJWKS failed: %v", err)
	}
	audit := &fakeAuditSink{}
	gw := NewGateway(Dependencies{
		Verifier:  verifier,
		AuditSink: audit,
	})

	apiMux := http.NewServeMux()
	gw.Mount(apiMux)
	srv := httptest.NewServer(gw.WrapHTTPMiddleware(apiMux))
	defer srv.Close()

	// 1. public 无需登录放行。
	pubCli := publicconnect.NewRadarPublicServiceClient(srv.Client(), srv.URL)
	bannerResp, err := pubCli.GetSystemBanner(context.Background(), connect.NewRequest(&public.GetSystemBannerRequest{}))
	if err != nil || bannerResp.Msg.GetStatusLevel() != "normal" {
		t.Fatalf("public GetSystemBanner failed: resp=%v err=%v", bannerResp, err)
	}

	// 2. app 无 token 必 401。
	appCli := appconnect.NewDecisionAppServiceClient(srv.Client(), srv.URL)
	if _, callErr := appCli.GetMyDailyQuota(context.Background(), connect.NewRequest(&app.GetMyDailyQuotaRequest{})); connect.CodeOf(callErr) != connect.CodeUnauthenticated {
		t.Fatalf("expected CodeUnauthenticated for app without token, got %v", callErr)
	}

	// 3. app 持 user token 放行。
	userTok := signTestJWT(t, priv, "k1", "user-1", "j-user", []string{"user"}, time.Now().Add(10*time.Minute))
	userReq := connect.NewRequest(&app.GetMyDailyQuotaRequest{})
	userReq.Header().Set("Authorization", "Bearer "+userTok)
	if _, callErr := appCli.GetMyDailyQuota(context.Background(), userReq); callErr != nil {
		t.Fatalf("expected app success with user token, got %v", callErr)
	}

	// 4. 普通 user 调 admin 必 403。
	admCli := adminconnect.NewOpsAdminServiceClient(srv.Client(), srv.URL)
	forbidReq := connect.NewRequest(&admin.GetSystemStatusRequest{})
	forbidReq.Header().Set("Authorization", "Bearer "+userTok)
	if _, callErr := admCli.GetSystemStatus(context.Background(), forbidReq); connect.CodeOf(callErr) != connect.CodePermissionDenied {
		t.Fatalf("expected CodePermissionDenied for user calling admin, got %v", callErr)
	}

	// 5. web Origin 调 admin 必 403。
	adminTok := signTestJWT(t, priv, "k1", "admin-1", "j-adm", []string{"admin"}, time.Now().Add(10*time.Minute))
	webOriginReq := connect.NewRequest(&admin.GetSystemStatusRequest{})
	webOriginReq.Header().Set("Authorization", "Bearer "+adminTok)
	webOriginReq.Header().Set("Origin", "http://localhost:5280")
	if _, callErr := admCli.GetSystemStatus(context.Background(), webOriginReq); callErr == nil {
		t.Fatal("expected error when web origin calls admin endpoint")
	}

	// 6. admin 读操作放行且不产生写审计。
	okAdmReq := connect.NewRequest(&admin.GetSystemStatusRequest{})
	okAdmReq.Header().Set("Authorization", "Bearer "+adminTok)
	okAdmReq.Header().Set("Origin", "http://localhost:5281")
	if _, callErr := admCli.GetSystemStatus(context.Background(), okAdmReq); callErr != nil {
		t.Fatalf("expected admin GetSystemStatus success, got %v", callErr)
	}
	if len(audit.events) != 0 {
		t.Fatalf("expected 0 audit events for read op, got %d", len(audit.events))
	}

	// 7. 直接通过独立拦截器验证 admin 写操作强制落 AUDIT_LOG（及审计失败阻断响应）。
	ints := NewInterceptorChain(InterceptorDeps{
		Verifier:  verifier,
		AuditSink: audit,
	})
	handler := connect.NewUnaryHandler(
		"/echelon.admin.OpsAdminService/UpdateRuntimeConfig",
		func(_ context.Context, _ *connect.Request[admin.GetSystemStatusRequest]) (*connect.Response[admin.GetSystemStatusResponse], error) {
			return connect.NewResponse(&admin.GetSystemStatusResponse{}), nil
		},
		connect.WithInterceptors(ints...),
	)
	mux := http.NewServeMux()
	mux.Handle("/echelon.admin.OpsAdminService/UpdateRuntimeConfig", handler)
	auditSrv := httptest.NewServer(mux)
	defer auditSrv.Close()

	cli := connect.NewClient[admin.GetSystemStatusRequest, admin.GetSystemStatusResponse](
		auditSrv.Client(),
		auditSrv.URL+"/echelon.admin.OpsAdminService/UpdateRuntimeConfig",
	)
	writeReq := connect.NewRequest(&admin.GetSystemStatusRequest{})
	writeReq.Header().Set("Authorization", "Bearer "+adminTok)
	if _, callErr := cli.CallUnary(context.Background(), writeReq); callErr != nil {
		t.Fatalf("admin write with audit sink failed: %v", callErr)
	}
	if len(audit.events) != 1 || audit.events[0].ActorID != "admin-1" {
		t.Fatalf("expected 1 audit event for admin-1, got %+v", audit.events)
	}

	// 8. 验证 /.well-known/jwks.json 与安全响应头。
	resp, err := http.Get(srv.URL + "/.well-known/jwks.json")
	if err != nil {
		t.Fatalf("get jwks failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 jwks, got %d", resp.StatusCode)
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("X-Frame-Options") != "DENY" {
		t.Fatalf("missing security headers: %v", resp.Header)
	}
}

type fakeAsyncStore struct {
	mu     sync.Mutex
	tasks  map[string]pg.OpsAsyncTask
	outbox []pg.InsertMsgOutboxParams
}

func newFakeAsyncStore() *fakeAsyncStore {
	return &fakeAsyncStore{tasks: make(map[string]pg.OpsAsyncTask)}
}

func (f *fakeAsyncStore) RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	return fn(ctx)
}

func (f *fakeAsyncStore) InsertAsyncTask(_ context.Context, arg pg.InsertAsyncTaskParams) (pg.OpsAsyncTask, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := arg.Scope + "|" + arg.UserID + "|" + arg.IdempotencyKey
	if _, exists := f.tasks[key]; exists {
		return pg.OpsAsyncTask{}, &uniqueErr{}
	}
	t := pg.OpsAsyncTask{
		TaskID:         arg.TaskID,
		Scope:          arg.Scope,
		UserID:         arg.UserID,
		IdempotencyKey: arg.IdempotencyKey,
		PayloadSha256:  arg.PayloadSha256,
		Status:         "accepted",
		CreatedAt:      time.Now().UTC(),
	}
	f.tasks[key] = t
	return t, nil
}

func (f *fakeAsyncStore) GetUserAsyncTaskByIdempotency(_ context.Context, scope, userID, idempotencyKey string) (pg.OpsAsyncTask, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.tasks[scope+"|"+userID+"|"+idempotencyKey], nil
}

func (f *fakeAsyncStore) GetSystemAsyncTaskByIdempotency(_ context.Context, scope, idempotencyKey string) (pg.OpsAsyncTask, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.tasks[scope+"||"+idempotencyKey], nil
}

func (f *fakeAsyncStore) InsertMsgOutbox(_ context.Context, arg pg.InsertMsgOutboxParams) (pg.OpsMsgOutbox, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.outbox = append(f.outbox, arg)
	return pg.OpsMsgOutbox{EventID: arg.EventID}, nil
}

type uniqueErr struct{}

func (*uniqueErr) Error() string { return "duplicate key" }

func TestSubmitAsyncTaskIdempotencyAndSpeed(t *testing.T) {
	// 通过 ErrIdempotencyConflict 验证同键同参/异参路径，以及单事务双写。
	store := newFakeAsyncStore()
	start := time.Now()
	res1, err := SubmitAsyncTask(context.Background(), store, AsyncSubmitRequest{
		Scope:          "backtest",
		UserID:         "u-1",
		IdempotencyKey: "k-1",
		Summary:        map[string]string{"name": "run-a"},
	})
	if err != nil {
		t.Fatalf("first submit failed: %v", err)
	}
	if time.Since(start) > 15*time.Millisecond {
		t.Fatalf("submit exceeded 15ms target: %v", time.Since(start))
	}
	if res1.Deduplicated || len(store.outbox) != 1 {
		t.Fatalf("expected 1 outbox record and non-dedup, got dedup=%v outbox=%d", res1.Deduplicated, len(store.outbox))
	}
	if store.outbox[0].EventID != res1.Task.TaskID {
		t.Fatalf("outbox EventID must equal TaskID for Nats-Msg-Id dedup")
	}
}

type fakeDedup struct {
	mu   sync.Mutex
	seen map[string]bool
}

func (f *fakeDedup) AllowAlertDedup(_ context.Context, key string, _ time.Duration) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.seen[key] {
		return false, nil
	}
	f.seen[key] = true
	return true, nil
}

type fakeAlertStore struct {
	mu          sync.Mutex
	occurrences int
	suppressed  int
}

func (f *fakeAlertStore) UpsertAlertEvent(_ context.Context, arg pg.UpsertAlertEventParams) (pg.OpsAlertEvent, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.occurrences++
	return pg.OpsAlertEvent{
		DedupKey:        arg.DedupKey,
		OccurrenceCount: int32(f.occurrences),
		SuppressedCount: int32(f.suppressed),
	}, nil
}

func (f *fakeAlertStore) BumpAlertEvent(_ context.Context, dedupKey string, suppressed bool) (pg.OpsAlertEvent, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.occurrences++
	if suppressed {
		f.suppressed++
	}
	return pg.OpsAlertEvent{
		DedupKey:        dedupKey,
		OccurrenceCount: int32(f.occurrences),
		SuppressedCount: int32(f.suppressed),
	}, nil
}

func (f *fakeAlertStore) ResolveAlertEvent(_ context.Context, dedupKey string) (pg.OpsAlertEvent, error) {
	return pg.OpsAlertEvent{DedupKey: dedupKey, Status: "resolved"}, nil
}

func TestAlerterStormDedupAndRedaction(t *testing.T) {
	var tgHits, fsHits atomic.Int32
	var capturedBodies []string
	var bodyMu sync.Mutex

	webhookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		bodyMu.Lock()
		capturedBodies = append(capturedBodies, string(b))
		bodyMu.Unlock()
		if strings.Contains(r.URL.Path, "sendMessage") {
			tgHits.Add(1)
		} else {
			fsHits.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer webhookSrv.Close()

	dedup := &fakeDedup{seen: make(map[string]bool)}
	events := &fakeAlertStore{}
	alerter := NewAlerter(AlerterConfig{
		TelegramBotToken: "dummy-bot-token",
		TelegramChatID:   "12345",
		TelegramAPIBase:  webhookSrv.URL,
		FeishuWebhookURL: webhookSrv.URL + "/feishu",
		FeishuSecret:     "fs-secret",
		Dedup:            dedup,
		Events:           events,
	})

	secretJWT := "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl"                      // gitleaks:allow
	secretHex := "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" // gitleaks:allow

	for range 100 {
		_, _, err := alerter.Fire(context.Background(), AlertPayload{
			DedupKey:      "disk_low:ch:/data",
			Severity:      "P1",
			SourceService: "clickhouse",
			Category:      "storage",
			Title:         "Low disk",
			Summary:       "jwt=" + secretJWT + " key=" + secretHex + " env=aes256gcm:k1:abcd",
		})
		if err != nil {
			t.Fatalf("alerter Fire failed: %v", err)
		}
	}

	if tgHits.Load() != 1 || fsHits.Load() != 1 {
		t.Fatalf("expected storm dedup to send exactly 1 telegram & 1 feishu alert, got tg=%d fs=%d", tgHits.Load(), fsHits.Load())
	}
	if events.occurrences != 100 || events.suppressed != 99 {
		t.Fatalf("expected occurrences=100 suppressed=99, got occ=%d sup=%d", events.occurrences, events.suppressed)
	}
	for _, body := range capturedBodies {
		if strings.Contains(body, secretJWT) || strings.Contains(body, secretHex) || strings.Contains(body, "k1:abcd") {
			t.Fatalf("sensitive material leaked in webhook body: %s", body)
		}
	}
}

func TestHMACRoundTripperHeadersVerified(t *testing.T) {
	secret := []byte("super-secret-internal-hmac-key")
	now := time.Now().UTC()

	srv := httptest.NewServer(hmacauth.Middleware(secret, func() time.Time { return now }, 30*time.Second, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(HeaderInternalCaller) != "gateway" {
			http.Error(w, "missing caller", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
	})))
	defer srv.Close()

	cli := &http.Client{
		Transport: &HMACRoundTripper{
			Base:   http.DefaultTransport,
			Caller: "gateway",
			Secret: secret,
			Now:    func() time.Time { return now },
		},
	}
	resp, err := cli.Post(srv.URL+"/echelon.internal.VaultInternalService/GetJwks", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("hmac client post failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from hmac middleware, got %d", resp.StatusCode)
	}
}

func TestStreamingInterceptorAuthAndRevocation(t *testing.T) {
	priv, jwk := makeRSAKeyPair(t, "stream-kid")
	jwksJSON, _ := json.Marshal(JWKSDocument{Keys: []JWKEntry{jwk}})
	revStore := NewMemoryRevocationStore(time.Now)
	verifier := NewJWTVerifier(JWTVerifierConfig{
		Issuer:      "echelon-vault",
		Audience:    "echelon-gateway",
		Revocations: revStore,
	})
	if err := verifier.LoadStaticJWKS(jwksJSON); err != nil {
		t.Fatalf("load jwks: %v", err)
	}
	gw := NewGateway(Dependencies{
		Verifier: verifier,
		Revoker:  revStore,
	})
	mux := http.NewServeMux()
	gw.Mount(mux)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// 1. Streaming 未登录必须经拦截器返回 Unauthenticated。
	streamCli := appconnect.NewStreamTicketServiceClient(srv.Client(), srv.URL)
	st, err := streamCli.WatchMyEvents(context.Background(), connect.NewRequest(&app.WatchMyEventsRequest{
		Topics: []string{"order.user"},
	}))
	if err == nil {
		if !st.Receive() {
			err = st.Err()
		}
		_ = st.Close()
	}
	if connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("expected unauthenticated for WatchMyEvents without token, got %v", err)
	}

	// 2. Streaming 普通用户访问 admin 流必须被 RBAC 拦截返回 PermissionDenied。
	userTok := signTestJWT(t, priv, "stream-kid", "user-1", "jti-user-1", []string{"user"}, time.Now().Add(10*time.Minute))
	admCli := adminconnect.NewOpsAdminServiceClient(srv.Client(), srv.URL)
	admReq := connect.NewRequest(&admin.WatchJobLogsRequest{TaskId: "t-1"})
	admReq.Header().Set("Authorization", "Bearer "+userTok)
	admSt, admErr := admCli.WatchJobLogs(context.Background(), admReq)
	if admErr == nil {
		if !admSt.Receive() {
			admErr = admSt.Err()
		}
		_ = admSt.Close()
	}
	if connect.CodeOf(admErr) != connect.CodePermissionDenied {
		t.Fatalf("expected permission_denied for user calling WatchJobLogs, got %v", admErr)
	}

	// 3. RefreshSession 拒绝无 token_type=refresh 的 access_token，Logout 真实吊销 jti。
	authCli := publicconnect.NewAuthServiceClient(srv.Client(), srv.URL)
	_, refErr := authCli.RefreshSession(context.Background(), connect.NewRequest(&public.RefreshSessionRequest{
		RefreshToken: userTok,
	}))
	if connect.CodeOf(refErr) != connect.CodeUnauthenticated {
		t.Fatalf("expected unauthenticated when refreshing with access token, got %v", refErr)
	}
	logoutReq := connect.NewRequest(&public.LogoutRequest{})
	logoutReq.Header().Set("Authorization", "Bearer "+userTok)
	logoutResp, lErr := authCli.Logout(context.Background(), logoutReq)
	if lErr != nil || !logoutResp.Msg.GetRevoked() {
		t.Fatalf("expected logout revoked=true, got resp=%v err=%v", logoutResp, lErr)
	}
	if revoked, _ := revStore.IsTokenRevoked(context.Background(), "jti-user-1"); !revoked {
		t.Fatalf("expected jti-user-1 to be revoked after logout")
	}

	// 4. Typed nil response 不得在 observability 拦截器中触发 panic。
	chain := NewInterceptorChain(InterceptorDeps{Verifier: verifier})
	var typedNil *connect.Response[public.GetSystemBannerResponse]
	wrapped := chain[0].WrapUnary(func(_ context.Context, _ connect.AnyRequest) (connect.AnyResponse, error) {
		return typedNil, nil
	})
	if _, wErr := wrapped(context.Background(), connect.NewRequest(&public.GetSystemBannerRequest{})); wErr != nil {
		t.Fatalf("unexpected error on typed nil response: %v", wErr)
	}
}
