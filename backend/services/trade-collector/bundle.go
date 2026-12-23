// Package tradecollector 为开发聚合入口 worker-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package tradecollector

import (
	"context"
	"log/slog"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/trade-collector/internal/adapter"
	"echelonfi/services/trade-collector/internal/trade_collector"
)

// BuildBundleRunner 构造 trade-collector 在开发聚合容器内的运行闭包。
func BuildBundleRunner(
	pgStore *pg.Store,
	chClient *ch.Client,
	reg *metrics.Registry,
	logger *slog.Logger,
) func(ctx context.Context, logger *slog.Logger) error {
	tcCfg, tcErr := trade_collector.LoadConfigFromEnv()
	if tcErr != nil {
		logger.Warn("trade-collector env config invalid, using defaults", slog.String("error", tcErr.Error()))
		tcCfg = trade_collector.DefaultConfig()
	}
	return func(wCtx context.Context, l *slog.Logger) error {
		return trade_collector.RunWorker(wCtx, tcCfg, trade_collector.Deps{
			LeaseStore:   &adapter.TradeCollectorPGAdapter{Store: pgStore},
			CHWriter:     &adapter.TradeCollectorCHAdapter{Client: chClient},
			MarketSource: trade_collector.NewHLMarketSource(config.String("HL_MAINNET_API_URL", ""), config.String("HL_MAINNET_WS_URL", "")),
			Metrics:      reg,
		}, l)
	}
}
