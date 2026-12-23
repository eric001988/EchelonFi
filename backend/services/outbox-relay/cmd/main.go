package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/outbox-relay/internal/adapter"
	"echelonfi/services/outbox-relay/internal/outbox_relay"
)

func main() {
	const service = "outbox-relay"
	cfg, err := config.LoadServiceConfig(service, config.DefaultOutboxRelayPort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	workerCfg, err := outbox_relay.LoadConfigFromEnv()
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s worker config error: %v\n", service, err)
		os.Exit(1)
	}
	info := buildinfo.Snapshot(service)
	logger := logging.NewLogger(service, cfg.LogLevel).With(
		slog.String("version", info.Version),
		slog.String("git_sha", info.GitSHA),
	)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)
	hbCtx, hbCancel := context.WithCancel(context.Background())
	defer hbCancel()
	valkey.StartHeartbeatLoop(hbCtx, service, "relay_loop", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "Outbox 抢占投递 JetStream"}
	})

	initCtx, cancelInit := context.WithTimeout(context.Background(), 20*time.Second)
	pgStore, err := pg.Open(initCtx, pg.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect postgres failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer pgStore.Close()

	mqClient, err := mq.Open(initCtx, mq.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect nats jetstream failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer mqClient.Close()

	if err = mqClient.EnsureStreams(initCtx); err != nil {
		cancelInit()
		logger.Error("ensure jetstream streams failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	cancelInit()

	deps := outbox_relay.Deps{
		Store:     &adapter.OutboxStoreAdapter{Store: pgStore},
		Publisher: mqClient,
		Metrics:   reg,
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
			wg.Add(1)
			go func() {
				defer wg.Done()
				if wErr := outbox_relay.RunWorker(ctx, workerCfg, deps, logger); wErr != nil {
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
