// research-bundle 为本机开发聚合启动器（禁入生产单服务镜像），以 Goroutine 舱壁在同一监听 :4207
// 挂载 BacktestInternalService 与 ResearchInternalService HMAC RPC 及后台调度器。
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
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

	initCtx, cancelInit := context.WithTimeout(context.Background(), 15*time.Second)
	btRT, btErr := backtest.BuildRuntimeFromEnv(initCtx, logger)
	if btErr != nil {
		if isProduction() {
			cancelInit()
			logger.Error("init backtest runtime failed", slog.String("error", btErr.Error()))
			os.Exit(1)
		}
		logger.Warn("backtest runtime unavailable in dev mode, running degraded", slog.String("error", btErr.Error()))
	}
	if btRT != nil {
		defer btRT.Close()
	}

	resRT, resErr := ai_research.BuildRuntimeFromEnv(initCtx, logger)
	cancelInit()
	if resErr != nil {
		if errors.Is(resErr, ai_research.ErrUnsafeClickHouseUser) || isProduction() {
			logger.Error("init ai-research runtime failed", slog.String("error", resErr.Error()))
			os.Exit(1)
		}
		logger.Warn("ai-research runtime unavailable in dev mode, running degraded", slog.String("error", resErr.Error()))
	}
	if resRT != nil {
		defer resRT.Close()
	}

	mux := http.NewServeMux()
	mux.Handle("GET /metrics", reg.Handler())

	if btRT != nil {
		btSecret, sErr := copyOrDevHMACSecret(btRT.Cfg.HMACSecret.Bytes(), "BACKTEST_INTERNAL_HMAC_SECRET", logger)
		if sErr != nil {
			logger.Error("backtest hmac secret error", slog.String("error", sErr.Error()))
			os.Exit(1)
		}
		defer clear(btSecret)
		btPath, mErr := backtest.RegisterInternalRPC(mux, btRT.Service, btSecret, time.Now)
		if mErr != nil {
			logger.Error("mount backtest internal rpc failed", slog.String("error", mErr.Error()))
			os.Exit(1)
		}
		logger.Info("mounted backtest internal rpc handler", slog.String("path", btPath))
	}

	if resRT != nil {
		resSecret, sErr := copyOrDevHMACSecret(resRT.HMACSecret(), "RESEARCH_INTERNAL_HMAC_SECRET", logger)
		if sErr != nil {
			logger.Error("ai-research hmac secret error", slog.String("error", sErr.Error()))
			os.Exit(1)
		}
		defer clear(resSecret)
		resPath, mErr := ai_research.RegisterInternalRPC(mux, resRT.Service, resSecret, time.Now)
		if mErr != nil {
			logger.Error("mount ai-research internal rpc failed", slog.String("error", mErr.Error()))
			os.Exit(1)
		}
		logger.Info("mounted ai-research internal rpc handler", slog.String("path", resPath))
	}

	var btRunner *backtest.Runner
	if btRT != nil {
		btRunner = btRT.Runner
	}
	tasks := []bundleTask{
		{
			name: "backtest-service",
			run: func(ctx context.Context, l *slog.Logger) error {
				return backtest.RunService(ctx, btRunner, l)
			},
		},
		{
			name: "ai-research-service",
			run:  ai_research.Run,
		},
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
