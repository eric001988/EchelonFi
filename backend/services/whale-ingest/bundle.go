// Package whaleingest 为开发聚合入口 worker-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package whaleingest

import (
	"context"
	"log/slog"

	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/whale-ingest/internal/adapter"
	"echelonfi/services/whale-ingest/internal/whale_ingest"
)

// BuildBundleRunner 构造 whale-ingest 在开发聚合容器内的运行闭包。
func BuildBundleRunner(
	pgStore *pg.Store,
	reg *metrics.Registry,
	logger *slog.Logger,
) func(ctx context.Context, logger *slog.Logger) error {
	wiCfg, wiErr := whale_ingest.LoadConfigFromEnv()
	if wiErr != nil {
		logger.Warn("whale-ingest env config invalid, using defaults", slog.String("error", wiErr.Error()))
		wiCfg = whale_ingest.DefaultConfig()
	}
	return func(wCtx context.Context, l *slog.Logger) error {
		return whale_ingest.RunWorker(wCtx, wiCfg, whale_ingest.Deps{
			Store:           &adapter.WhaleIngestPGAdapter{Store: pgStore},
			WSFactory:       whale_ingest.NewHLWSConnFactory(config.String("HL_MAINNET_WS_URL", "")),
			BackfillFetcher: whale_ingest.NewHLBackfillFetcher(config.String("HL_MAINNET_API_URL", "")),
			Metrics:         reg,
		}, l)
	}
}
