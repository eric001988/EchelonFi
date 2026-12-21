// Package audit_logger 实现 AUDIT_LOG 消费与批量落 ClickHouse 的 L3 worker 骨架。
package audit_logger

import (
	"context"
	"log/slog"
)

// Run 启动 audit-logger 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "audit-logger"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "audit-logger"))
	return nil
}
