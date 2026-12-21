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
	"echelonfi/internal/workers/intel_scraper"
)

func main() {
	const service = "intel-scraper"
	cfg, err := config.LoadServiceConfig(service, config.DefaultIntelScraperPort, 60*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	pollInterval, err := config.Duration("INTEL_POLL_INTERVAL", intel_scraper.DefaultPollInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s poll interval error: %v\n", service, err)
		os.Exit(1)
	}
	concurrency, err := config.Int("INTEL_CONCURRENCY", intel_scraper.DefaultConcurrency)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s concurrency error: %v\n", service, err)
		os.Exit(1)
	}
	reloadInterval, err := config.Duration("INTEL_CONFIG_RELOAD_INTERVAL", intel_scraper.DefaultConfigReloadInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s reload interval error: %v\n", service, err)
		os.Exit(1)
	}

	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	workerCfg := intel_scraper.Config{
		Network:              config.String("ECHELON_NETWORK", intel_scraper.DefaultNetwork),
		PollInterval:         pollInterval,
		ConfigReloadInterval: reloadInterval,
		Concurrency:          concurrency,
		DrainTimeout:         cfg.DrainTimeout,
		ContractDigest:       config.String("CONTRACT_DIGEST", ""),
		ProducerBuildSHA:     config.String("BUILD_SHA", ""),
	}
	deps := intel_scraper.Deps{
		Metrics: reg,
	}
	logger.Warn("intel-scraper running with unbound L5 storage adapters (pending worker-bundle wiring)")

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
				if wErr := intel_scraper.Run(ctx, workerCfg, deps, logger); wErr != nil {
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
