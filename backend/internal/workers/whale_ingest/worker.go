// Package whale_ingest 实现巨鲸成交监听与幂等落 Outbox 的 L3 worker 骨架。
package whale_ingest

import (
	"context"
	"log/slog"
)

// Run 启动 whale-ingest 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "whale-ingest"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "whale-ingest"))
	return nil
}
