// Package intel_scraper 实现 RSS/宏观讯息 Pull 抓取的 L3 worker 骨架。
package intel_scraper

import (
	"context"
	"log/slog"
)

// Run 启动 intel-scraper 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "intel-scraper"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "intel-scraper"))
	return nil
}
