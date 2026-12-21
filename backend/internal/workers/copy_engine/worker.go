// Package copy_engine 实现无锁进程、基于 PG position_epochs 协调的实盘跟单执行器骨架。
// 严禁直连 L4 account-vault，严禁保留进程内资金锁。
package copy_engine

import (
	"context"
	"log/slog"
)

// Run 启动 copy-engine 工作循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	logger.Info("worker started", slog.String("worker", "copy-engine"))
	<-ctx.Done()
	logger.Info("worker drained", slog.String("worker", "copy-engine"))
	return nil
}
