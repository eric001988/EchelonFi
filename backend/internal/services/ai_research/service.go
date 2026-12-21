// Package ai_research 是 L4 AI 研究中心服务骨架，仅对 L2 暴露内部 RPC，禁连 L3。
package ai_research

import (
	"context"
	"log/slog"
)

// Run 启动 ai-research-service 调度循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("service worker started", slog.String("service", "ai-research-service"))
	<-ctx.Done()
	logger.Info("service worker drained", slog.String("service", "ai-research-service"))
	return nil
}
