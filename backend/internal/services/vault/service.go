// Package vault 是 L4 account-vault 独立服务骨架，仅对 L2 暴露 HMAC 内部 RPC。
package vault

import (
	"context"
	"log/slog"
)

// Run 启动 account-vault 后台巡检循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("service worker started", slog.String("service", "account-vault"))
	<-ctx.Done()
	logger.Info("service worker drained", slog.String("service", "account-vault"))
	return nil
}
