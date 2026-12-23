// Package airesearchservice 为开发聚合入口 research-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package airesearchservice

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"echelonfi/services/ai-research-service/internal/ai_research"
)

// MountForBundle 在给定 mux 上装配 ai-research-service 内部 RPC 并返回后台运行与关闭闭包。
func MountForBundle(
	initCtx context.Context,
	mux *http.ServeMux,
	isProduction bool,
	copySecretFn func(existing []byte, envName string, logger *slog.Logger) ([]byte, error),
	logger *slog.Logger,
) (runFn func(context.Context, *slog.Logger) error, closeFn func(), err error) {
	resRT, resErr := ai_research.BuildRuntimeFromEnv(initCtx, logger)
	if resErr != nil {
		if errors.Is(resErr, ai_research.ErrUnsafeClickHouseUser) || isProduction {
			return nil, nil, fmt.Errorf("init ai-research runtime failed: %w", resErr)
		}
		logger.Warn("ai-research runtime unavailable in dev mode, running degraded", slog.String("error", resErr.Error()))
	}
	closeFn = func() {}
	if resRT != nil {
		resSecret, sErr := copySecretFn(resRT.HMACSecret(), "RESEARCH_INTERNAL_HMAC_SECRET", logger)
		if sErr != nil {
			resRT.Close()
			return nil, nil, fmt.Errorf("ai-research hmac secret error: %w", sErr)
		}
		resPath, mErr := ai_research.RegisterInternalRPC(mux, resRT.Service, resSecret, time.Now)
		if mErr != nil {
			clear(resSecret)
			resRT.Close()
			return nil, nil, fmt.Errorf("mount ai-research internal rpc failed: %w", mErr)
		}
		logger.Info("mounted ai-research internal rpc handler", slog.String("path", resPath))
		closeFn = func() {
			clear(resSecret)
			resRT.Close()
		}
	}
	return ai_research.Run, closeFn, nil
}
