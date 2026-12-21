// Package streamcore 承载 L2 网关共享的鉴权、限流、指标与补帧引擎。
// ConnectRPC 拦截器与 /ws/stream 适配器均为薄壳，严禁维护双套中间件。
package streamcore

import "context"

// ResumeCursor 描述客户端重连时的事件补帧游标。
type ResumeCursor struct {
	LastEventID string
}

// Engine 定义实时流核心协调契约占位。
type Engine interface {
	ValidateStreamAccess(ctx context.Context, ticket string) (string, error)
}
