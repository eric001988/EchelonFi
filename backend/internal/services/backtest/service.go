// Package backtest 是 L4 历史回测服务骨架，仅对 L2 暴露内部 RPC，禁连 L3。
package backtest

import (
	"context"
	"log/slog"
)

// Run 启动 backtest-service 调度循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("service worker started", slog.String("service", "backtest-service"))
	<-ctx.Done()
	logger.Info("service worker drained", slog.String("service", "backtest-service"))
	return nil
}
