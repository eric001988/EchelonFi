// Package radar_worker 实现锦鲤筛选与算法重算的 L3 worker 骨架。
package radar_worker

import (
	"context"
	"log/slog"
)

// Run 启动 radar-worker 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "radar-worker"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "radar-worker"))
	return nil
}
