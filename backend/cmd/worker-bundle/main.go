// worker-bundle 为本机开发聚合启动器（禁入生产单服务镜像），以 Goroutine 舱壁合跑 7 个 L3 worker 并接通真实 PG/CH/Valkey/NATS 门面。
package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	auditlogger "echelonfi/services/audit-logger"
	decisionworker "echelonfi/services/decision-worker"
	intelscraper "echelonfi/services/intel-scraper"
	outboxrelay "echelonfi/services/outbox-relay"
	radarworker "echelonfi/services/radar-worker"
	tradecollector "echelonfi/services/trade-collector"
	whaleingest "echelonfi/services/whale-ingest"
)

type bundleTask struct {
	name string
	run  func(ctx context.Context, logger *slog.Logger) error
}

func main() {
	const service = "worker-bundle"
	cfg, err := config.LoadServiceConfig(service, config.DefaultWorkerBundlePort, 60*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	initCtx, cancelInit := context.WithTimeout(context.Background(), 20*time.Second)
	pgStore, err := pg.Open(initCtx, pg.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect postgres failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer pgStore.Close()

	chClient, err := ch.Open(initCtx, ch.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect clickhouse failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer func() {
		if cErr := chClient.Close(); cErr != nil {
			logger.Warn("close clickhouse client failed", slog.String("error", cErr.Error()))
		}
	}()

	vkClient, err := valkey.Open(initCtx, valkey.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect valkey failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer vkClient.Close()

	mqClient, err := mq.Open(initCtx, mq.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect nats jetstream failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer mqClient.Close()

	if err = mqClient.EnsureStreams(initCtx); err != nil {
		cancelInit()
		logger.Error("ensure jetstream streams failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	tasks, err := buildBundleTasks(initCtx, pgStore, chClient, vkClient, mqClient, reg, logger)
	cancelInit()
	if err != nil {
		logger.Error("build worker-bundle tasks failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	mux := http.NewServeMux()
	mux.Handle("GET /metrics", reg.Handler())

	var wg sync.WaitGroup
	runErr := lifecycle.Run(lifecycle.Options{
		Service:      service,
		Addr:         cfg.Addr,
		DrainTimeout: cfg.DrainTimeout,
		Logger:       logger,
		Mux:          mux,
		OnStart: func(ctx context.Context) error {
			for _, task := range tasks {
				t := task
				wg.Add(1)
				go func() {
					defer wg.Done()
					defer func() {
						if r := recover(); r != nil {
							logger.Error("bundle worker panicked", slog.String("worker", t.name), slog.Any("panic", r))
						}
					}()
					if wErr := t.run(ctx, logger); wErr != nil {
						logger.Error("bundle worker stopped with error", slog.String("worker", t.name), slog.String("error", wErr.Error()))
					}
				}()
			}
			return nil
		},
		OnDrain: func(ctx context.Context) error {
			done := make(chan struct{})
			go func() {
				wg.Wait()
				close(done)
			}()
			select {
			case <-done:
				return nil
			case <-ctx.Done():
				return fmt.Errorf("wait worker-bundle drain: %w", ctx.Err())
			}
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}

func buildBundleTasks(
	ctx context.Context,
	pgStore *pg.Store,
	chClient *ch.Client,
	vkClient *valkey.Client,
	mqClient *mq.Client,
	reg *metrics.Registry,
	logger *slog.Logger,
) ([]bundleTask, error) {
	auditRun, err := auditlogger.BuildBundleRunner(ctx, chClient, mqClient, reg)
	if err != nil {
		return nil, err
	}
	intelRun, err := intelscraper.BuildBundleRunner(ctx, pgStore, chClient, mqClient, reg)
	if err != nil {
		return nil, err
	}
	decisionRun, err := decisionworker.BuildBundleRunner(ctx, pgStore, chClient, vkClient, mqClient, reg, logger)
	if err != nil {
		return nil, err
	}
	radarRun, err := radarworker.BuildBundleRunner(ctx, pgStore, chClient, mqClient, reg)
	if err != nil {
		return nil, err
	}

	return []bundleTask{
		{name: "trade-collector", run: tradecollector.BuildBundleRunner(pgStore, chClient, reg, logger)},
		{name: "whale-ingest", run: whaleingest.BuildBundleRunner(pgStore, reg, logger)},
		{name: "intel-scraper", run: intelRun},
		{name: "decision-worker", run: decisionRun},
		{name: "radar-worker", run: radarRun},
		{name: "audit-logger", run: auditRun},
		{name: "outbox-relay", run: outboxrelay.BuildBundleRunner(pgStore, mqClient, reg)},
	}, nil
}
