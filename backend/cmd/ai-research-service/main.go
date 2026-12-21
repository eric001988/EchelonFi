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
	"echelonfi/internal/services/ai_research"
)

func main() {
	const service = "ai-research-service"
	cfg, err := config.LoadServiceConfig(service, config.DefaultAIResearchServicePort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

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
				if sErr := ai_research.Run(ctx, logger); sErr != nil {
					logger.Error("service worker stopped with error", slog.String("error", sErr.Error()))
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
				return fmt.Errorf("wait service drain: %w", ctx.Err())
			}
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}
