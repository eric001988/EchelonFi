// Package backtestservice 为开发聚合入口 research-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package backtestservice

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"echelonfi/services/backtest-service/internal/backtest"
)

// MountForBundle 在给定 mux 上装配 backtest-service 内部 RPC 并返回后台运行与关闭闭包。
func MountForBundle(
	initCtx context.Context,
	mux *http.ServeMux,
	isProduction bool,
	copySecretFn func(existing []byte, envName string, logger *slog.Logger) ([]byte, error),
	logger *slog.Logger,
) (runFn func(context.Context, *slog.Logger) error, closeFn func(), err error) {
	btRT, btErr := backtest.BuildRuntimeFromEnv(initCtx, logger)
	if btErr != nil {
		if isProduction {
			return nil, nil, fmt.Errorf("init backtest runtime failed: %w", btErr)
		}
		logger.Warn("backtest runtime unavailable in dev mode, running degraded", slog.String("error", btErr.Error()))
	}
	closeFn = func() {}
	var btRunner *backtest.Runner
	if btRT != nil {
		btRunner = btRT.Runner
		btSecret, sErr := copySecretFn(btRT.Cfg.HMACSecret.Bytes(), "BACKTEST_INTERNAL_HMAC_SECRET", logger)
		if sErr != nil {
			btRT.Close()
			return nil, nil, fmt.Errorf("backtest hmac secret error: %w", sErr)
		}
		btPath, mErr := backtest.RegisterInternalRPC(mux, btRT.Service, btSecret, time.Now)
		if mErr != nil {
			clear(btSecret)
			btRT.Close()
			return nil, nil, fmt.Errorf("mount backtest internal rpc failed: %w", mErr)
		}
		logger.Info("mounted backtest internal rpc handler", slog.String("path", btPath))
		closeFn = func() {
			clear(btSecret)
			btRT.Close()
		}
	}
	runFn = func(ctx context.Context, l *slog.Logger) error {
		return backtest.RunService(ctx, btRunner, l)
	}
	return runFn, closeFn, nil
}
