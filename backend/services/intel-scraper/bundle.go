// Package intelscraper 为开发聚合入口 worker-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package intelscraper

import (
	"context"
	"fmt"
	"log/slog"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/intel-scraper/internal/adapter"
	"echelonfi/services/intel-scraper/internal/intel_scraper"
)

// BuildBundleRunner 构造 intel-scraper 在开发聚合容器内的运行闭包。
func BuildBundleRunner(
	ctx context.Context,
	pgStore *pg.Store,
	chClient *ch.Client,
	mqClient *mq.Client,
	reg *metrics.Registry,
) (func(ctx context.Context, logger *slog.Logger) error, error) {
	intelCmdConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        intel_scraper.StreamCmdWork,
		Durable:       config.String("INTEL_CMD_DURABLE", "intel-scraper-cmd"),
		FilterSubject: intel_scraper.SubjectCmdIntelScrape,
	})
	if err != nil {
		return nil, fmt.Errorf("create intel cmd consumer: %w", err)
	}
	intelPG := &adapter.IntelPGAdapter{Store: pgStore}
	return func(wCtx context.Context, l *slog.Logger) error {
		return intel_scraper.Run(wCtx, intel_scraper.Config{}, intel_scraper.Deps{
			ConfigLoader: intelPG,
			MediaWriter:  &adapter.IntelCHAdapter{Client: chClient},
			OutboxWriter: intelPG,
			UnitOfWork:   pgStore,
			Publisher:    mqClient,
			CmdConsumer:  intelCmdConsumer,
			Metrics:      reg,
		}, l)
	}, nil
}
