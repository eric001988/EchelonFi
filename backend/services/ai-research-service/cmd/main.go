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
	"echelonfi/services/ai-research-service/internal/ai_research"
)

func main() {
	const service = ai_research.ServiceName
	cfg, err := config.LoadServiceConfig(service, config.DefaultAIResearchServicePort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)

	bootCtx, cancelBoot := context.WithTimeout(context.Background(), 15*time.Second)
	rt, err := ai_research.BuildRuntimeFromEnv(bootCtx, logger)
	cancelBoot()
	if err != nil {
		logger.Error("ai-research-service startup check failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer rt.Close()

	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	mux := http.NewServeMux()
	// /metrics 与 /livez /readyz /health 探针保留免 HMAC；仅 ConnectRPC 路由套用 HMAC 鉴权。
	mux.Handle("GET /metrics", reg.Handler())
	rpcPath, err := ai_research.RegisterInternalRPC(mux, rt.Service, rt.HMACSecret(), time.Now)
	if err != nil {
		logger.Error("failed to mount research internal rpc routes", slog.String("error", err.Error()))
		os.Exit(1)
	}
	logger.Info("mounted research internal rpc handler",
		slog.String("path", rpcPath),
		slog.String("ch_user", rt.Config.CHUser),
	)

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
				if sErr := ai_research.RunService(ctx, rt.Config, rt.Service, logger); sErr != nil {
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
		OnAfterHTTPShutdown: func(_ context.Context) error {
			rt.Close()
			return nil
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}
