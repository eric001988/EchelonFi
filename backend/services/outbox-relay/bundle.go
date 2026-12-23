// Package outboxrelay 为开发聚合入口 worker-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package outboxrelay

import (
	"context"
	"log/slog"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/outbox-relay/internal/adapter"
	"echelonfi/services/outbox-relay/internal/outbox_relay"
)

// BuildBundleRunner 构造 outbox-relay 在开发聚合容器内的运行闭包。
func BuildBundleRunner(
	pgStore *pg.Store,
	mqClient *mq.Client,
	reg *metrics.Registry,
) func(ctx context.Context, logger *slog.Logger) error {
	orCfg := outbox_relay.DefaultConfig()
	return func(wCtx context.Context, l *slog.Logger) error {
		return outbox_relay.RunWorker(wCtx, orCfg, outbox_relay.Deps{
			Store:     &adapter.OutboxStoreAdapter{Store: pgStore},
			Publisher: mqClient,
			Metrics:   reg,
		}, l)
	}
}
