package controller

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/admin/adminconnect"
	"echelonfi/gen/echelon/app/appconnect"
	"echelonfi/gen/echelon/public/publicconnect"
	"echelonfi/services/gateway/internal/controller/streamcore"
	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
)

// DefaultAllowedOrigins 返回 0.0.2 开发环境默认 CORS 白名单。
func DefaultAllowedOrigins() []string {
	return []string{
		"http://localhost:5280",
		"http://127.0.0.1:5280",
		"http://localhost:5281",
		"http://127.0.0.1:5281",
	}
}

// Dependencies 聚合 L2 网关所需的全部 L5 门面、HMAC 内部客户端与共享流核心。
type Dependencies struct {
	PG             *pg.Store
	CH             *ch.Client
	Valkey         *valkey.Client
	MQ             *mq.Client
	Clients        InternalClients
	Verifier       *JWTVerifier
	Revocations    TokenRevocationChecker
	Revoker        TokenRevoker
	JWTIssuer      string
	JWTAudience    string
	StreamHub      *streamcore.Hub
	Alerter        *Alerter
	AuditSink      AuditSink
	Logger         *slog.Logger
	Metrics        *metrics.Registry
	AllowedOrigins          []string
	WebOrigins              []string
	WikiDir                 string
	DailyQuota              int64
	DefaultSignalNetwork    string
	DefaultExecutionNetwork string
}

// Gateway 持有全量 14 个外部 ConnectRPC Service 与共享 /ws/stream 处理器。
type Gateway struct {
	deps           Dependencies
	allowedOrigins map[string]struct{}
	webOrigins     map[string]struct{}
	hub            *streamcore.Hub
	verifier       *JWTVerifier
	revoker        TokenRevoker
	interceptors   []connect.Interceptor
}

// NewGateway 创建统一 L2 网关实例。
func NewGateway(deps Dependencies) *Gateway {
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	if deps.Metrics == nil {
		deps.Metrics = metrics.NewRegistry("gateway")
	}
	if deps.WikiDir == "" {
		deps.WikiDir = "../docs/llm-wiki"
	}
	if deps.DailyQuota <= 0 {
		deps.DailyQuota = 100
	}

	allowedOrigins := make(map[string]struct{})
	origins := deps.AllowedOrigins
	if len(origins) == 0 {
		origins = DefaultAllowedOrigins()
	}
	for _, o := range origins {
		allowedOrigins[strings.ToLower(strings.TrimSpace(o))] = struct{}{}
	}
	webOrigins := make(map[string]struct{})
	wOrigins := deps.WebOrigins
	if len(wOrigins) == 0 {
		wOrigins = []string{"http://localhost:5280", "http://127.0.0.1:5280"}
	}
	for _, o := range wOrigins {
		webOrigins[strings.ToLower(strings.TrimSpace(o))] = struct{}{}
	}

	revocations := deps.Revocations
	revoker := deps.Revoker
	if revocations == nil || revoker == nil {
		mem := NewMemoryRevocationStore(time.Now)
		if revocations == nil {
			revocations = mem
		}
		if revoker == nil {
			revoker = mem
		}
	}

	verifier := deps.Verifier
	if verifier == nil {
		var fetcher JWKSFetcher
		if deps.Clients.Vault != nil {
			fetcher = VaultRPCJWKSFetcher(deps.Clients.Vault)
		}
		issuer := strings.TrimSpace(deps.JWTIssuer)
		if issuer == "" {
			issuer = "echelonfi-account-vault"
		}
		audience := strings.TrimSpace(deps.JWTAudience)
		if audience == "" {
			audience = "echelonfi-gateway"
		}
		verifier = NewJWTVerifier(JWTVerifierConfig{
			Issuer:      issuer,
			Audience:    audience,
			Fetcher:     fetcher,
			Revocations: revocations,
		})
	}

	hub := deps.StreamHub
	if hub == nil {
		var tickets streamcore.TicketStore
		if deps.Valkey != nil {
			tickets = deps.Valkey
		}
		hub = streamcore.NewHub(streamcore.Config{
			Tickets:     tickets,
			VerifyToken: verifier.Verify,
			Metrics:     deps.Metrics,
			Logger:      deps.Logger,
		})
	}

	auditSink := deps.AuditSink
	if auditSink == nil && deps.MQ != nil {
		auditSink = MQAuditSink{Publisher: deps.MQ}
	}

	var rl RateLimiter
	if deps.Valkey != nil {
		rl = deps.Valkey
	}

	gw := &Gateway{
		deps:           deps,
		allowedOrigins: allowedOrigins,
		webOrigins:     webOrigins,
		hub:            hub,
		verifier:       verifier,
		revoker:        revoker,
	}
	gw.interceptors = NewInterceptorChain(InterceptorDeps{
		Verifier:        verifier,
		RateLimiter:     rl,
		AuditSink:       auditSink,
		Logger:          deps.Logger,
		Metrics:         deps.Metrics,
		IsWebOrigin:     gw.isWebOrigin,
		IsAllowedOrigin: gw.isAllowedOrigin,
	})
	return gw
}

// Hub 返回共享实时流核心（供 main 启动 EVT_DOMAIN 订阅桥接与测试）。
func (g *Gateway) Hub() *streamcore.Hub {
	return g.hub
}

// Mount 在传入 ServeMux 上挂载全部 14 个外部 ConnectRPC Service、/.well-known/jwks.json 与 /ws/stream。
func (g *Gateway) Mount(mux *http.ServeMux) {
	opts := []connect.HandlerOption{connect.WithInterceptors(g.interceptors...)}

	// 4 个 public 服务
	mux.Handle(publicconnect.NewAuthServiceHandler(&authPublicHandler{gw: g}, opts...))
	mux.Handle(publicconnect.NewRadarPublicServiceHandler(&radarPublicHandler{gw: g}, opts...))
	mux.Handle(publicconnect.NewIntelPublicServiceHandler(&intelPublicHandler{gw: g}, opts...))
	mux.Handle(publicconnect.NewWikiPublicServiceHandler(&wikiPublicHandler{gw: g}, opts...))

	// 6 个 app 服务
	mux.Handle(appconnect.NewAccountServiceHandler(&accountAppHandler{gw: g}, opts...))
	mux.Handle(appconnect.NewRadarAppServiceHandler(&radarAppHandler{gw: g}, opts...))
	mux.Handle(appconnect.NewCopyServiceHandler(&copyAppHandler{gw: g}, opts...))
	mux.Handle(appconnect.NewDecisionAppServiceHandler(&decisionAppHandler{gw: g}, opts...))
	mux.Handle(appconnect.NewBacktestServiceHandler(&backtestAppHandler{gw: g}, opts...))
	mux.Handle(appconnect.NewStreamTicketServiceHandler(&streamTicketAppHandler{gw: g}, opts...))

	// 4 个 admin 服务
	mux.Handle(adminconnect.NewRadarAdminServiceHandler(&radarAdminHandler{gw: g}, opts...))
	mux.Handle(adminconnect.NewIntelAdminServiceHandler(&intelAdminHandler{gw: g}, opts...))
	mux.Handle(adminconnect.NewDecisionAdminServiceHandler(&decisionAdminHandler{gw: g}, opts...))
	mux.Handle(adminconnect.NewOpsAdminServiceHandler(&opsAdminHandler{gw: g}, opts...))

	// 保留 HTTP 端点
	mux.HandleFunc("GET /.well-known/jwks.json", g.handleJWKS)
	mux.HandleFunc("GET /ws/stream", g.handleWebSocket)
}

// WrapHTTPMiddleware 施加强制安全响应头与严格 CORS 白名单（admin 路径拒 web Origin）。
func (g *Gateway) WrapHTTPMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")

		origin := strings.TrimSpace(r.Header.Get(HeaderOrigin))
		if origin != "" {
			if !g.isAllowedOrigin(origin) {
				http.Error(w, "origin forbidden", http.StatusForbidden)
				return
			}
			if strings.HasPrefix(r.URL.Path, "/echelon.admin.") && g.isWebOrigin(origin) {
				http.Error(w, "web origin forbidden for admin endpoint", http.StatusForbidden)
				return
			}
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Vary", "Origin")
			h.Set("Access-Control-Allow-Credentials", "true")
			h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Connect-Protocol-Version, Connect-Timeout-Ms, X-Request-Id, Traceparent")
			h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		}

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Body != nil {
			r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
		}
		next.ServeHTTP(w, r)
	})
}

// Drain 通知所有活跃实时流发送 ReconnectSoon 并在给定上下文内平滑迁流。
func (g *Gateway) Drain(_ context.Context) error {
	g.hub.NotifyDraining(2 * time.Second)
	return nil
}

func (g *Gateway) handleJWKS(w http.ResponseWriter, r *http.Request) {
	raw, err := g.verifier.GetJWKSJSON(r.Context())
	if err != nil {
		g.deps.Logger.Warn("serve jwks failed", slog.String("error", err.Error()))
		http.Error(w, "jwks unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.WriteHeader(http.StatusOK)
	if _, writeErr := w.Write(raw); writeErr != nil {
		g.deps.Logger.Warn("write jwks response failed", slog.String("error", writeErr.Error()))
	}
}

func (g *Gateway) handleWebSocket(w http.ResponseWriter, r *http.Request) {
	g.hub.ServeWebSocket(w, r)
}

func (g *Gateway) isAllowedOrigin(origin string) bool {
	_, ok := g.allowedOrigins[strings.ToLower(strings.TrimSpace(origin))]
	return ok
}

func (g *Gateway) isWebOrigin(origin string) bool {
	_, ok := g.webOrigins[strings.ToLower(strings.TrimSpace(origin))]
	return ok
}
