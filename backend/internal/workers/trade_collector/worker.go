// Package trade_collector 实现行情切片分片采集与直刷 ClickHouse 的 L3 worker 骨架。
package trade_collector

import (
	"context"
	"log/slog"
)

// Run 启动 trade-collector 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "trade-collector"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "trade-collector"))
	return nil
}
