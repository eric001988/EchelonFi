// Package controller 实现 EchelonFi L2 统一网关：
// 精确 8 层拦截器、14 个外部 ConnectRPC Service、动态配置热更新、异步任务同事务落库与防风暴告警。
package controller

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/common"
	"echelonfi/internal/model/pg"
)

type requestIDContextKey struct{}

// RequestIDFromContext 提取当前请求关联的 request_id。
func RequestIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(requestIDContextKey{}).(string); ok {
		return v
	}
	return ""
}

// WithRequestID 将 request_id 写入上下文。
func WithRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, requestIDContextKey{}, id)
}

// NewConnectError 构造携带 echelon.common.ErrorDetail 的统一 Connect 错误。
func NewConnectError(code connect.Code, reason, message string, retryable bool, reqID string) *connect.Error {
	safeMsg := strings.TrimSpace(message)
	if safeMsg == "" {
		safeMsg = reason
	}
	connErr := connect.NewError(code, errors.New(safeMsg))
	detailMsg := &common.ErrorDetail{
		Code:      reason,
		Message:   safeMsg,
		TraceId:   reqID,
		Retryable: retryable,
	}
	if detail, err := connect.NewErrorDetail(detailMsg); err == nil {
		connErr.AddDetail(detail)
	}
	return connErr
}

// MapError 将底层标准错误统一映射为 ConnectRPC 错误码并隐藏内部实现细节。
func MapError(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	var existing *connect.Error
	if errors.As(err, &existing) {
		return existing
	}
	reqID := RequestIDFromContext(ctx)
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return NewConnectError(connect.CodeDeadlineExceeded, "upstream_timeout", "request deadline exceeded", true, reqID)
	case errors.Is(err, context.Canceled):
		return NewConnectError(connect.CodeCanceled, "request_canceled", "request canceled", false, reqID)
	case pg.IsNotFound(err):
		return NewConnectError(connect.CodeNotFound, "resource_not_found", "resource not found", false, reqID)
	case pg.IsUniqueViolation(err):
		return NewConnectError(connect.CodeAlreadyExists, "conflict", "resource already exists", false, reqID)
	case errors.Is(err, ErrIdempotencyConflict):
		return NewConnectError(connect.CodeAlreadyExists, "idempotency_payload_mismatch", "idempotency key reused with different payload", false, reqID)
	case errors.Is(err, ErrBacktestLockBusy):
		return NewConnectError(connect.CodeAlreadyExists, "backtest_already_running", "another backtest job is already running for this user", false, reqID)
	case errors.Is(err, ErrDailyQuotaExceeded):
		return NewConnectError(connect.CodeResourceExhausted, "daily_quota_exceeded", "daily quota exceeded", true, reqID)
	case errors.Is(err, ErrDependencyUnavailable):
		return NewConnectError(connect.CodeUnavailable, "dependency_unavailable", "required dependency unavailable", true, reqID)
	case errors.Is(err, ErrForbidden):
		return NewConnectError(connect.CodePermissionDenied, "resource_not_owned", "access denied", false, reqID)
	case errors.Is(err, ErrInvalidArgument):
		return NewConnectError(connect.CodeInvalidArgument, "invalid_argument", err.Error(), false, reqID)
	default:
		return NewConnectError(connect.CodeInternal, "internal_error", fmt.Sprintf("internal error (request_id=%s)", reqID), false, reqID)
	}
}

var (
	// ErrIdempotencyConflict 表示同幂等键不同参数哈希。
	ErrIdempotencyConflict = errors.New("idempotency payload mismatch")
	// ErrBacktestLockBusy 表示单用户回测并发锁被占用。
	ErrBacktestLockBusy = errors.New("backtest lock already held")
	// ErrDailyQuotaExceeded 表示当日 Gemini UTC 自然日配额耗尽。
	ErrDailyQuotaExceeded = errors.New("daily quota exceeded")
	// ErrDependencyUnavailable 表示必需下游依赖未配置或不可达。
	ErrDependencyUnavailable = errors.New("dependency unavailable")
	// ErrForbidden 表示资源归属或权限校验未通过。
	ErrForbidden = errors.New("forbidden")
	// ErrInvalidArgument 表示业务参数校验失败。
	ErrInvalidArgument = errors.New("invalid argument")
)
