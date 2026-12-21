// worker-bundle 为本机开发聚合启动器（禁入生产单服务镜像），以 Goroutine 舱壁合跑 L3 worker。
package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"time"

	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/internal/workers/audit_logger"
	"echelonfi/internal/workers/decision_worker"
	"echelonfi/internal/workers/intel_scraper"
	"echelonfi/internal/workers/outbox_relay"
	"echelonfi/internal/workers/radar_worker"
	"echelonfi/internal/workers/trade_collector"
	"echelonfi/internal/workers/whale_ingest"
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

	tasks := []bundleTask{
		{name: "trade-collector", run: trade_collector.Run},
		{name: "whale-ingest", run: whale_ingest.Run},
		{name: "intel-scraper", run: func(ctx context.Context, l *slog.Logger) error {
			return intel_scraper.Run(ctx, intel_scraper.Config{}, intel_scraper.Deps{Metrics: reg}, l)
		}},
		{name: "decision-worker", run: func(ctx context.Context, l *slog.Logger) error {
			return decision_worker.Run(ctx, decision_worker.Config{}, decision_worker.Deps{Metrics: decision_worker.NewMetrics(reg)}, l)
		}},
		{name: "radar-worker", run: func(ctx context.Context, l *slog.Logger) error {
			return radar_worker.Run(ctx, radar_worker.Config{}, radar_worker.Deps{Metrics: reg}, l)
		}},
		{name: "audit-logger", run: audit_logger.Run},
		{name: "outbox-relay", run: outbox_relay.Run},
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
