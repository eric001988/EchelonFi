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
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/backtest-service/internal/backtest"
)

func buildMux(reg *metrics.Registry, svc *backtest.Service, hmacSecret []byte, nowFn func() time.Time) (*http.ServeMux, error) {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", reg.Handler())
	if svc != nil && len(hmacSecret) > 0 {
		if _, err := backtest.RegisterInternalRPC(mux, svc, hmacSecret, nowFn); err != nil {
			return nil, fmt.Errorf("register backtest internal rpc: %w", err)
		}
	}
	return mux, nil
}

func loadHMACSecret(rt *backtest.Runtime, logger *slog.Logger) ([]byte, error) {
	if rt != nil && rt.Cfg.HMACSecret.Len() > 0 {
		out := make([]byte, rt.Cfg.HMACSecret.Len())
		copy(out, rt.Cfg.HMACSecret.Bytes())
		return out, nil
	}
	if strings.EqualFold(config.String("APP_ENV", "development"), "production") {
		return nil, fmt.Errorf("INTERNAL_HMAC_SECRET (or BACKTEST_INTERNAL_HMAC_SECRET) is required in production")
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, fmt.Errorf("generate ephemeral dev hmac secret: %w", err)
	}
	logger.Warn("INTERNAL_HMAC_SECRET and BACKTEST_INTERNAL_HMAC_SECRET not set, using ephemeral development secret (may mismatch gateway)")
	return []byte(hex.EncodeToString(buf)), nil
}

func main() {
	const service = "backtest-service"
	cfg, err := config.LoadServiceConfig(service, config.DefaultBacktestServicePort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)
	reg.Gauge("backtest_service_jobs_active", "当前活跃回测任务槽位").Set(0)
	hbCtx, hbCancel := context.WithCancel(context.Background())
	defer hbCancel()
	valkey.StartHeartbeatLoop(hbCtx, service, "job_runner", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "回测任务租约认领与事件回放"}
	})

	initCtx, cancelInit := context.WithTimeout(context.Background(), 10*time.Second)
	rt, rtErr := backtest.BuildRuntimeFromEnv(initCtx, logger)
	cancelInit()
	if rtErr != nil {
		if strings.EqualFold(config.String("APP_ENV", "development"), "production") {
			logger.Error("failed to initialize backtest runtime", slog.String("error", rtErr.Error()))
			os.Exit(1)
		}
		logger.Warn("backtest dependencies unavailable in dev mode, starting probe-only mode",
			slog.String("error", rtErr.Error()),
		)
	}
	if rt != nil {
		defer rt.Close()
	}

	hmacSecret, secErr := loadHMACSecret(rt, logger)
	if secErr != nil {
		logger.Error("hmac secret configuration error", slog.String("error", secErr.Error()))
		os.Exit(1)
	}
	defer clear(hmacSecret)

	var svc *backtest.Service
	var runner *backtest.Runner
	if rt != nil {
		svc = rt.Service
		runner = rt.Runner
	}
	mux, muxErr := buildMux(reg, svc, hmacSecret, time.Now)
	if muxErr != nil {
		logger.Error("failed to build http mux", slog.String("error", muxErr.Error()))
		os.Exit(1)
	}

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
				if sErr := backtest.RunService(ctx, runner, logger); sErr != nil {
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
