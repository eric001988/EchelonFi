// research-bundle 为本机开发聚合启动器（禁入生产单服务镜像），以 Goroutine 舱壁在同一监听 :4207
// 挂载 BacktestInternalService 与 ResearchInternalService HMAC RPC 及后台调度器。
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	airesearchservice "echelonfi/services/ai-research-service"
	backtestservice "echelonfi/services/backtest-service"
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

	mux := http.NewServeMux()
	mux.Handle("GET /metrics", reg.Handler())

	initCtx, cancelInit := context.WithTimeout(context.Background(), 15*time.Second)
	btRun, btClose, btErr := backtestservice.MountForBundle(initCtx, mux, isProduction(), copyOrDevHMACSecret, logger)
	if btErr != nil {
		cancelInit()
		logger.Error("mount backtest service failed", slog.String("error", btErr.Error()))
		os.Exit(1)
	}
	defer btClose()

	resRun, resClose, resErr := airesearchservice.MountForBundle(initCtx, mux, isProduction(), copyOrDevHMACSecret, logger)
	cancelInit()
	if resErr != nil {
		logger.Error("mount ai-research service failed", slog.String("error", resErr.Error()))
		os.Exit(1)
	}
	defer resClose()

	tasks := []bundleTask{
		{name: "backtest-service", run: btRun},
		{name: "ai-research-service", run: resRun},
	}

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

func isProduction() bool {
	return strings.EqualFold(config.String("APP_ENV", "development"), "production")
}

func copyOrDevHMACSecret(existing []byte, envName string, logger *slog.Logger) ([]byte, error) {
	if len(existing) > 0 {
		cp := make([]byte, len(existing))
		copy(cp, existing)
		return cp, nil
	}
	if isProduction() {
		return nil, fmt.Errorf("%s is required in production", envName)
	}
	buf := make([]byte, 32)
	defer clear(buf)
	if _, err := rand.Read(buf); err != nil {
		return nil, fmt.Errorf("generate ephemeral hmac secret: %w", err)
	}
	logger.Warn("hmac secret not set, using ephemeral development secret", slog.String("env", envName))
	return []byte(hex.EncodeToString(buf)), nil
}
