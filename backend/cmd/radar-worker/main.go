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
	"echelonfi/internal/workers/radar_worker"
)

func main() {
	const service = "radar-worker"
	cfg, err := config.LoadServiceConfig(service, config.DefaultRadarWorkerPort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	rescoreInterval, err := config.Duration("RADAR_RESCORE_INTERVAL", radar_worker.DefaultRescoreInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s rescore interval error: %v\n", service, err)
		os.Exit(1)
	}
	reloadInterval, err := config.Duration("RADAR_CONFIG_RELOAD_INTERVAL", radar_worker.DefaultConfigReloadInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s reload interval error: %v\n", service, err)
		os.Exit(1)
	}
	lookbackDays, err := config.Int("RADAR_LOOKBACK_DAYS", radar_worker.DefaultLookbackDays)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s lookback days error: %v\n", service, err)
		os.Exit(1)
	}
	maxCandidates, err := config.Int("RADAR_MAX_CANDIDATES_PER_RUN", radar_worker.DefaultMaxCandidatesPerRun)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s max candidates error: %v\n", service, err)
		os.Exit(1)
	}

	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	workerCfg := radar_worker.Config{
		Network:              config.String("ECHELON_NETWORK", radar_worker.DefaultNetwork),
		LookbackDays:         lookbackDays,
		RescoreInterval:      rescoreInterval,
		ConfigReloadInterval: reloadInterval,
		MaxCandidatesPerRun:  maxCandidates,
		DrainTimeout:         cfg.DrainTimeout,
		ContractDigest:       config.String("CONTRACT_DIGEST", ""),
		ProducerBuildSHA:     config.String("BUILD_SHA", ""),
	}
	deps := radar_worker.Deps{
		Metrics: reg,
	}
	logger.Warn("radar-worker running with unbound L5 storage adapters (pending worker-bundle wiring)")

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
			wg.Add(1)
			go func() {
				defer wg.Done()
				if wErr := radar_worker.Run(ctx, workerCfg, deps, logger); wErr != nil {
					logger.Error("worker stopped with error", slog.String("error", wErr.Error()))
				}
			}()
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
				return fmt.Errorf("wait worker drain: %w", ctx.Err())
			}
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}
