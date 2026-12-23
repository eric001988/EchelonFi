// Package radarworker 为开发聚合入口 worker-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package radarworker

import (
	"context"
	"fmt"
	"log/slog"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/radar-worker/internal/adapter"
	"echelonfi/services/radar-worker/internal/radar_worker"
)

// BuildBundleRunner 构造 radar-worker 在开发聚合容器内的运行闭包。
func BuildBundleRunner(
	ctx context.Context,
	pgStore *pg.Store,
	chClient *ch.Client,
	mqClient *mq.Client,
	reg *metrics.Registry,
) (func(ctx context.Context, logger *slog.Logger) error, error) {
	radarCmdConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        radar_worker.StreamCmdWork,
		Durable:       config.String("RADAR_CMD_DURABLE", "radar-worker-cmd"),
		FilterSubject: radar_worker.SubjectCmdRadarRescore,
	})
	if err != nil {
		return nil, fmt.Errorf("create radar cmd consumer: %w", err)
	}
	radarPG := &adapter.RadarPGAdapter{Store: pgStore}
	return func(wCtx context.Context, l *slog.Logger) error {
		return radar_worker.Run(wCtx, radar_worker.Config{
			Network: config.String("SIGNAL_NETWORK", config.String("ECHELON_NETWORK", radar_worker.DefaultNetwork)),
		}, radar_worker.Deps{
			CHReader:    &adapter.RadarCHAdapter{Client: chClient},
			Store:       radarPG,
			UnitOfWork:  pgStore,
			Publisher:   mqClient,
			CmdConsumer: radarCmdConsumer,
			Metrics:     reg,
		}, l)
	}, nil
}
