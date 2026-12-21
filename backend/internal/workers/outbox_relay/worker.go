// Package outbox_relay 实现全系统唯一的 ops.msg_outbox 中继投递器骨架。
// 严禁其他业务进程自轮询 Outbox 表。
package outbox_relay

import (
	"context"
	"log/slog"
)

// Run 启动 outbox-relay 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "outbox-relay"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "outbox-relay"))
	return nil
}
