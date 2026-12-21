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
	"echelonfi/internal/services/vault"
)

func main() {
	const service = "account-vault"
	cfg, err := config.LoadServiceConfig(service, config.DefaultAccountVaultPort, 40*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)

	rt, err := vault.BuildRuntimeFromEnv(logger, nil)
	if err != nil {
		logger.Error("account-vault startup security check failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer rt.Clear()

	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	mux := http.NewServeMux()
	// /metrics 与 /livez /readyz /health 探针保留免 HMAC；仅 ConnectRPC 路由套用 HMAC 鉴权。
	mux.Handle("GET /metrics", reg.Handler())
	rpcPath, err := vault.MountRoutes(mux, rt.Service, rt.HMACSecret(), time.Now)
	if err != nil {
		logger.Error("failed to mount vault internal rpc routes", slog.String("error", err.Error()))
		os.Exit(1)
	}
	logger.Info("mounted vault internal rpc handler", slog.String("path", rpcPath))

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
				if sErr := rt.Renewer.Run(ctx); sErr != nil {
					logger.Error("agent renewer stopped with error", slog.String("error", sErr.Error()))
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
				rt.Clear()
				return nil
			case <-ctx.Done():
				rt.Clear()
				return fmt.Errorf("wait service drain: %w", ctx.Err())
			}
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}
