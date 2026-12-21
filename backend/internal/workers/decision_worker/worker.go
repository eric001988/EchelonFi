// Package decision_worker 实现异步决策评估与 prompt_cache 复用的 L3 worker 骨架。
package decision_worker

import (
	"context"
	"log/slog"
)

// Run 启动 decision-worker 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "decision-worker"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "decision-worker"))
	return nil
}
