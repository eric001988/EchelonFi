// research-bundle 为本机开发聚合启动器（禁入生产单服务镜像），以 Goroutine 舱壁合跑回测与 AI 研究服务。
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
	"echelonfi/internal/services/backtest"
)

type bundleTask struct {
	name string
	run  func(ctx context.Context, logger *slog.Logger) error
}

func main() {
	const service = "research-bundle"
	cfg, err := config.LoadServiceConfig(service, config.DefaultResearchBundlePort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	tasks := []bundleTask{
		{name: "backtest-service", run: backtest.Run},
		{name: "ai-research-service", run: ai_research.Run},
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
							logger.Error("bundle service panicked", slog.String("component", t.name), slog.Any("panic", r))
						}
					}()
					if sErr := t.run(ctx, logger); sErr != nil {
						logger.Error("bundle service stopped with error", slog.String("component", t.name), slog.String("error", sErr.Error()))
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
				return fmt.Errorf("wait research-bundle drain: %w", ctx.Err())
			}
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}
