package controller

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"reflect"
	"runtime/debug"
	"strings"
	"time"

	"buf.build/go/protovalidate"
	"connectrpc.com/connect"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/metrics"
	"google.golang.org/protobuf/proto"
)

const (
	// HeaderRequestID 请求追踪头。
	HeaderRequestID = "X-Request-Id"
	// HeaderTraceParent W3C 分布式追踪头。
	HeaderTraceParent = "Traceparent"
	// HeaderOrigin CORS Origin 头。
	HeaderOrigin = "Origin"

	defaultUnaryDeadline = 10 * time.Second
	defaultRateLimitMax  = int64(120)
	defaultRateLimitWin  = time.Minute
	defaultAdminMaxBytes = 4 * 1024 * 1024
	defaultMaxBytes      = 1024 * 1024
)

type idempotencyContextKey struct{}

// IdempotencyKeyFromContext 返回入口拦截器提取的幂等键。
func IdempotencyKeyFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(idempotencyContextKey{}).(string); ok {
		return v
	}
	return ""
}

// RateLimiter 定义 Valkey 原子限流接口（由 internal/model/valkey.Client 直接实现）。
type RateLimiter interface {
	AllowRateLimit(ctx context.Context, bucket string, limit int64, window time.Duration) (allowed bool, count int64, err error)
}

// AuditEvent 表示 Admin 写操作必须落盘的审计记录。
type AuditEvent struct {
	EventID       string   `json:"event_id"`
	Procedure     string   `json:"procedure"`
	ActorID       string   `json:"actor_id"`
	WalletAddress string   `json:"wallet_address,omitempty"`
	Roles         []string `json:"roles"`
	RequestID     string   `json:"request_id"`
	Timestamp     int64    `json:"timestamp_ms"`
}

// AuditSink 定义审计日志落库/发布契约（可对接 mq.Publisher 或 ops.msg_outbox）。
type AuditSink interface {
	WriteAudit(ctx context.Context, ev AuditEvent) error
}

// MQAuditSink 通过 NATS JetStream AUDIT_LOG 流强落审计事件。
type MQAuditSink struct {
	Publisher mq.Publisher
}

// WriteAudit 发布审计事件至 audit.admin.* 主题，字段精确对齐 audit_logger.UserOperationLog。
// 失败直接返回错误阻止静默丢审计。
func (s MQAuditSink) WriteAudit(ctx context.Context, ev AuditEvent) error {
	if s.Publisher == nil {
		return ErrDependencyUnavailable
	}
	ctxJSON, _ := json.Marshal(map[string]any{
		"request_id":     ev.RequestID,
		"procedure":      ev.Procedure,
		"roles":          ev.Roles,
		"wallet_address": ev.WalletAddress,
	})
	wire := map[string]any{
		"event_id":           ev.EventID,
		"user_id":            ev.ActorID,
		"network":            "mainnet",
		"operation_type":     "admin_" + sanitizeSubjectToken(ev.Procedure),
		"target_entity_type": "admin_rpc",
		"target_entity_id":   ev.Procedure,
		"before_state_json":  "{}",
		"after_state_json":   "{}",
		"context_json":       string(ctxJSON),
		"actor_source":       "admin_gateway",
		"event_time_ms":      ev.Timestamp,
	}
	payload, err := json.Marshal(wire)
	if err != nil {
		return fmt.Errorf("marshal audit event: %w", err)
	}
	subject := "audit.admin." + sanitizeSubjectToken(ev.Procedure)
	if err = s.Publisher.Publish(ctx, subject, ev.EventID, payload); err != nil {
		return fmt.Errorf("publish audit event %s: %w", ev.EventID, err)
	}
	return nil
}

// InterceptorDeps 定义 8 层 ConnectRPC 拦截器链所需全部依赖。
type InterceptorDeps struct {
	Verifier         *JWTVerifier
	RateLimiter      RateLimiter
	RateLimitMax     int64
	RateLimitWindow  time.Duration
	AuditSink        AuditSink
	Validator        protovalidate.Validator
	Logger           *slog.Logger
	Metrics          *metrics.Registry
	DefaultDeadline  time.Duration
	IsWebOrigin      func(origin string) bool
	IsAllowedOrigin  func(origin string) bool
}

// NewInterceptorChain 按不可颠倒的精确 8 层顺序构建 ConnectRPC 拦截器链：
// 1. Observability -> 2. Recover -> 3. DeadlineAndBodyLimit -> 4. Auth ->
// 5. RBACAndOwnership (+ Admin 写操作强落 AUDIT_LOG) -> 6. Validate ->
// 7. RateLimitAndLockQuota -> 8. IdempotencyHint。
// dualInterceptor 同时包装 Unary 与 Streaming Handler，避免 Server Streaming RPC 绕过 8 层拦截器。
type dualInterceptor struct {
	unary  func(connect.UnaryFunc) connect.UnaryFunc
	stream func(connect.StreamingHandlerFunc) connect.StreamingHandlerFunc
}

func (d dualInterceptor) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc {
	if d.unary == nil {
		return next
	}
	return d.unary(next)
}

func (d dualInterceptor) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return next
}

func (d dualInterceptor) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	if d.stream == nil {
		return next
	}
	return d.stream(next)
}

func isNilAnyResponse(resp connect.AnyResponse) bool {
	if resp == nil {
		return true
	}
	rv := reflect.ValueOf(resp)
	switch rv.Kind() {
	case reflect.Pointer, reflect.Interface, reflect.Map, reflect.Slice, reflect.Func, reflect.Chan:
		return rv.IsNil()
	default:
		return false
	}
}

func authenticateProcedure(ctx context.Context, proc string, headers http.Header, deps InterceptorDeps) (context.Context, error) {
	reqID := RequestIDFromContext(ctx)
	if strings.HasPrefix(proc, "/echelon.public.") {
		return ctx, nil
	}
	if strings.HasPrefix(proc, "/echelon.internal.") {
		return ctx, NewConnectError(connect.CodePermissionDenied, "internal_route_forbidden", "internal procedures are not exposed via gateway", false, reqID)
	}
	if strings.HasPrefix(proc, "/echelon.admin.") {
		origin := strings.TrimSpace(headers.Get(HeaderOrigin))
		if origin != "" {
			if deps.IsWebOrigin != nil && deps.IsWebOrigin(origin) {
				return ctx, NewConnectError(connect.CodePermissionDenied, "origin_denied", "web origin is forbidden for admin endpoints", false, reqID)
			}
			if deps.IsAllowedOrigin != nil && !deps.IsAllowedOrigin(origin) {
				return ctx, NewConnectError(connect.CodePermissionDenied, "origin_denied", "origin not allowed for admin endpoints", false, reqID)
			}
		}
	}
	rawAuth := strings.TrimSpace(headers.Get("Authorization"))
	if rawAuth == "" || !strings.HasPrefix(strings.ToLower(rawAuth), "bearer ") {
		return ctx, NewConnectError(connect.CodeUnauthenticated, "token_missing", "missing bearer token", false, reqID)
	}
	token := strings.TrimSpace(rawAuth[len("bearer "):])
	if deps.Verifier == nil {
		return ctx, NewConnectError(connect.CodeUnavailable, "dependency_unavailable", "jwt verifier unavailable", true, reqID)
	}
	claims, err := deps.Verifier.Verify(ctx, token)
	if err != nil {
		reason := "token_invalid"
		switch {
		case errors.Is(err, ErrTokenMissing):
			reason = "token_missing"
		case errors.Is(err, ErrTokenExpired):
			reason = "token_expired"
		case errors.Is(err, ErrTokenRevoked):
			reason = "token_revoked"
		}
		return ctx, NewConnectError(connect.CodeUnauthenticated, reason, reason, false, reqID)
	}
	return WithClaims(ctx, claims), nil
}

func checkRBAC(ctx context.Context, proc string) error {
	reqID := RequestIDFromContext(ctx)
	if strings.HasPrefix(proc, "/echelon.public.") {
		return nil
	}
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, reqID)
	}
	if strings.HasPrefix(proc, "/echelon.admin.") {
		if !claims.IsAdmin() {
			return NewConnectError(connect.CodePermissionDenied, "forbidden_role", "admin role required", false, reqID)
		}
		return nil
	}
	if strings.HasPrefix(proc, "/echelon.app.") {
		if !claims.HasRole("user") && !claims.IsAdmin() {
			return NewConnectError(connect.CodePermissionDenied, "forbidden_role", "user or admin role required", false, reqID)
		}
		return nil
	}
	return NewConnectError(connect.CodePermissionDenied, "forbidden_role", "unknown procedure namespace", false, reqID)
}

func NewInterceptorChain(deps InterceptorDeps) []connect.Interceptor {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	deadline := deps.DefaultDeadline
	if deadline <= 0 {
		deadline = defaultUnaryDeadline
	}
	rateMax := deps.RateLimitMax
	if rateMax <= 0 {
		rateMax = defaultRateLimitMax
	}
	rateWin := deps.RateLimitWindow
	if rateWin <= 0 {
		rateWin = defaultRateLimitWin
	}
	validator := deps.Validator
	if validator == nil {
		v, err := protovalidate.New()
		if err == nil {
			validator = v
		}
	}

	var (
		rpcTotal   *metrics.Counter
		rpcErrors  *metrics.Counter
		panicTotal *metrics.Counter
	)
	if deps.Metrics != nil {
		rpcTotal = deps.Metrics.Counter("echelon_gateway_rpc_requests_total", "网关 RPC 请求总数")
		rpcErrors = deps.Metrics.Counter("echelon_gateway_rpc_errors_total", "网关 RPC 错误总数")
		panicTotal = deps.Metrics.Counter("echelon_gateway_panics_total", "网关捕获 panic 总数")
	}

	observability := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				reqID := strings.TrimSpace(req.Header().Get(HeaderRequestID))
				if reqID == "" {
					reqID = newRequestID()
				}
				ctx = WithRequestID(ctx, reqID)
				start := time.Now()
				if rpcTotal != nil {
					rpcTotal.Inc()
				}
				resp, err := next(ctx, req)
				if err == nil && !isNilAnyResponse(resp) {
					resp.Header().Set(HeaderRequestID, reqID)
				}
				durMs := time.Since(start).Milliseconds()
				if err != nil {
					if rpcErrors != nil {
						rpcErrors.Inc()
					}
					logger.Warn("rpc failed",
						slog.String("request_id", reqID),
						slog.String("procedure", req.Spec().Procedure),
						slog.String("code", connect.CodeOf(err).String()),
						slog.Int64("duration_ms", durMs),
					)
					return nil, MapError(ctx, err)
				}
				logger.Info("rpc completed",
					slog.String("request_id", reqID),
					slog.String("procedure", req.Spec().Procedure),
					slog.Int64("duration_ms", durMs),
				)
				return resp, nil
			}
		},
		stream: func(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
			return func(ctx context.Context, conn connect.StreamingHandlerConn) error {
				reqID := strings.TrimSpace(conn.RequestHeader().Get(HeaderRequestID))
				if reqID == "" {
					reqID = newRequestID()
				}
				ctx = WithRequestID(ctx, reqID)
				conn.ResponseHeader().Set(HeaderRequestID, reqID)
				start := time.Now()
				if rpcTotal != nil {
					rpcTotal.Inc()
				}
				err := next(ctx, conn)
				durMs := time.Since(start).Milliseconds()
				if err != nil {
					if rpcErrors != nil {
						rpcErrors.Inc()
					}
					logger.Warn("stream rpc failed",
						slog.String("request_id", reqID),
						slog.String("procedure", conn.Spec().Procedure),
						slog.String("code", connect.CodeOf(err).String()),
						slog.Int64("duration_ms", durMs),
					)
					return MapError(ctx, err)
				}
				logger.Info("stream rpc completed",
					slog.String("request_id", reqID),
					slog.String("procedure", conn.Spec().Procedure),
					slog.Int64("duration_ms", durMs),
				)
				return nil
			}
		},
	}

	recoverInt := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (resp connect.AnyResponse, err error) {
				defer func() {
					if r := recover(); r != nil {
						if panicTotal != nil {
							panicTotal.Inc()
						}
						logger.Error("rpc panic recovered",
							slog.String("request_id", RequestIDFromContext(ctx)),
							slog.String("procedure", req.Spec().Procedure),
							slog.String("panic", fmt.Sprint(r)),
							slog.String("stack", string(debug.Stack())),
						)
						err = NewConnectError(connect.CodeInternal, "internal_error", "internal server error", false, RequestIDFromContext(ctx))
					}
				}()
				return next(ctx, req)
			}
		},
		stream: func(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
			return func(ctx context.Context, conn connect.StreamingHandlerConn) (err error) {
				defer func() {
					if r := recover(); r != nil {
						if panicTotal != nil {
							panicTotal.Inc()
						}
						logger.Error("stream rpc panic recovered",
							slog.String("request_id", RequestIDFromContext(ctx)),
							slog.String("procedure", conn.Spec().Procedure),
							slog.String("panic", fmt.Sprint(r)),
							slog.String("stack", string(debug.Stack())),
						)
						err = NewConnectError(connect.CodeInternal, "internal_error", "internal server error", false, RequestIDFromContext(ctx))
					}
				}()
				return next(ctx, conn)
			}
		},
	}

	deadlineLimit := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				if _, hasDeadline := ctx.Deadline(); !hasDeadline {
					var cancel context.CancelFunc
					ctx, cancel = context.WithTimeout(ctx, deadline)
					defer cancel()
				}
				maxSize := defaultMaxBytes
				if strings.HasPrefix(req.Spec().Procedure, "/echelon.admin.") {
					maxSize = defaultAdminMaxBytes
				}
				if pm, ok := req.Any().(proto.Message); ok && proto.Size(pm) > maxSize {
					return nil, NewConnectError(connect.CodeResourceExhausted, "payload_too_large", "request payload exceeds limit", false, RequestIDFromContext(ctx))
				}
				return next(ctx, req)
			}
		},
	}

	authInt := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				ctx, err := authenticateProcedure(ctx, req.Spec().Procedure, req.Header(), deps)
				if err != nil {
					return nil, err
				}
				return next(ctx, req)
			}
		},
		stream: func(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
			return func(ctx context.Context, conn connect.StreamingHandlerConn) error {
				ctx, err := authenticateProcedure(ctx, conn.Spec().Procedure, conn.RequestHeader(), deps)
				if err != nil {
					return err
				}
				return next(ctx, conn)
			}
		},
	}

	rbacAndAudit := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				proc := req.Spec().Procedure
				reqID := RequestIDFromContext(ctx)
				if err := checkRBAC(ctx, proc); err != nil {
					return nil, err
				}
				// 软下线封口：ADMIN_RESEARCH_ENABLED!=true 时硬拦截 AI 研究中心与提案审批写操作。
				if isDisabledResearchProcedure(proc) && !isResearchFeatureEnabled() {
					return nil, NewConnectError(connect.CodeFailedPrecondition, "feature_disabled", "AI 研究中心与提案审批功能当前已暂停维护", false, reqID)
				}

				resp, err := next(ctx, req)
				if err != nil {
					return nil, err
				}

				// Admin 写操作强落 AUDIT_LOG，失败则阻断返回避免静默漏审。
				if strings.HasPrefix(proc, "/echelon.admin.") && isAdminWriteProcedure(proc) {
					claims, _ := ClaimsFromContext(ctx)
					if deps.AuditSink == nil {
						return nil, NewConnectError(connect.CodeUnavailable, "audit_unavailable", "audit sink not configured", true, reqID)
					}
					ev := AuditEvent{
						EventID:       newRequestID(),
						Procedure:     proc,
						ActorID:       claims.SubjectID,
						WalletAddress: claims.WalletAddress,
						Roles:         append([]string(nil), claims.Roles...),
						RequestID:     reqID,
						Timestamp:     time.Now().UTC().UnixMilli(),
					}
					if auditErr := deps.AuditSink.WriteAudit(ctx, ev); auditErr != nil {
						logger.Error("admin audit write failed",
							slog.String("request_id", reqID),
							slog.String("procedure", proc),
							slog.String("actor_id", claims.SubjectID),
							slog.String("error", auditErr.Error()),
						)
						return nil, NewConnectError(connect.CodeUnavailable, "audit_write_failed", "failed to persist audit record", true, reqID)
					}
				}
				return resp, nil
			}
		},
		stream: func(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
			return func(ctx context.Context, conn connect.StreamingHandlerConn) error {
				if err := checkRBAC(ctx, conn.Spec().Procedure); err != nil {
					return err
				}
				return next(ctx, conn)
			}
		},
	}

	validateInt := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				if validator != nil {
					if pm, ok := req.Any().(proto.Message); ok {
						if err := validator.Validate(pm); err != nil {
							return nil, NewConnectError(connect.CodeInvalidArgument, "validation_failed", err.Error(), false, RequestIDFromContext(ctx))
						}
					}
				}
				return next(ctx, req)
			}
		},
	}

	rateLimit := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				if deps.RateLimiter == nil {
					return next(ctx, req)
				}
				subject := clientIPFromPeer(req.Peer().Addr)
				if claims, ok := ClaimsFromContext(ctx); ok {
					subject = "u:" + claims.SubjectID
				}
				bucket := "rl:" + sanitizeSubjectToken(req.Spec().Procedure) + ":" + subject
				allowed, _, err := deps.RateLimiter.AllowRateLimit(ctx, bucket, rateMax, rateWin)
				if err != nil {
					logger.Warn("rate limiter error, failing open with alert",
						slog.String("request_id", RequestIDFromContext(ctx)),
						slog.String("error", err.Error()),
					)
					return next(ctx, req)
				}
				if !allowed {
					return nil, NewConnectError(connect.CodeResourceExhausted, "rate_limited", "rate limit exceeded", true, RequestIDFromContext(ctx))
				}
				return next(ctx, req)
			}
		},
		stream: func(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
			return func(ctx context.Context, conn connect.StreamingHandlerConn) error {
				if deps.RateLimiter == nil {
					return next(ctx, conn)
				}
				subject := clientIPFromPeer(conn.Peer().Addr)
				if claims, ok := ClaimsFromContext(ctx); ok {
					subject = "u:" + claims.SubjectID
				}
				bucket := "rl:" + sanitizeSubjectToken(conn.Spec().Procedure) + ":" + subject
				allowed, _, err := deps.RateLimiter.AllowRateLimit(ctx, bucket, rateMax, rateWin)
				if err != nil {
					logger.Warn("stream rate limiter error, failing open with alert",
						slog.String("request_id", RequestIDFromContext(ctx)),
						slog.String("error", err.Error()),
					)
					return next(ctx, conn)
				}
				if !allowed {
					return NewConnectError(connect.CodeResourceExhausted, "rate_limited", "rate limit exceeded", true, RequestIDFromContext(ctx))
				}
				return next(ctx, conn)
			}
		},
	}

	idemHint := dualInterceptor{
		unary: func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				if getter, ok := req.Any().(interface{ GetIdempotencyKey() string }); ok {
					key := strings.TrimSpace(getter.GetIdempotencyKey())
					if key != "" {
						ctx = context.WithValue(ctx, idempotencyContextKey{}, key)
					}
				}
				return next(ctx, req)
			}
		},
	}

	return []connect.Interceptor{
		observability,
		recoverInt,
		deadlineLimit,
		authInt,
		rbacAndAudit,
		validateInt,
		rateLimit,
		idemHint,
	}
}

func isAdminWriteProcedure(proc string) bool {
	idx := strings.LastIndexByte(proc, '/')
	if idx < 0 || idx+1 >= len(proc) {
		return true
	}
	method := proc[idx+1:]
	if strings.HasPrefix(method, "List") ||
		strings.HasPrefix(method, "Get") ||
		strings.HasPrefix(method, "Watch") {
		return false
	}
	return true
}

func sanitizeSubjectToken(proc string) string {
	cleaned := strings.TrimPrefix(proc, "/")
	cleaned = strings.ReplaceAll(cleaned, "/", ".")
	cleaned = strings.ReplaceAll(cleaned, " ", "_")
	return cleaned
}

func isDisabledResearchProcedure(proc string) bool {
	switch proc {
	case "/echelon.admin.OpsAdminService/SubmitReleaseProposal",
		"/echelon.admin.OpsAdminService/ApproveProposal",
		"/echelon.admin.OpsAdminService/RejectProposal",
		"/echelon.admin.OpsAdminService/RollbackModel",
		"/echelon.admin.DecisionAdminService/TriggerDecisionEval":
		return true
	default:
		return false
	}
}

func isResearchFeatureEnabled() bool {
	return strings.EqualFold(strings.TrimSpace(os.Getenv("ADMIN_RESEARCH_ENABLED")), "true")
}

func clientIPFromPeer(peerAddr string) string {
	trimmed := strings.TrimSpace(peerAddr)
	if trimmed == "" {
		return "unknown"
	}
	if host, _, err := net.SplitHostPort(trimmed); err == nil && strings.TrimSpace(host) != "" {
		return strings.TrimSpace(host)
	}
	return trimmed
}

func newRequestID() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("req-%d", time.Now().UTC().UnixNano())
	}
	return hex.EncodeToString(buf[:])
}
