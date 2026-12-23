package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/trade-collector/internal/adapter"
	"echelonfi/services/trade-collector/internal/trade_collector"
)

func main() {
	const service = "trade-collector"
	cfg, err := config.LoadServiceConfig(service, config.DefaultTradeCollectorPort, 35*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	workerCfg, err := trade_collector.LoadConfigFromEnv()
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
	valkey.StartHeartbeatLoop(hbCtx, service, "sync_loop", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "全量行情、资金费率、L2预筛与交易者同步"}
	})

	initCtx, cancelInit := context.WithTimeout(context.Background(), 20*time.Second)
	pgStore, err := pg.Open(initCtx, pg.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect postgres failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer pgStore.Close()

	chClient, err := ch.Open(initCtx, ch.LoadConfigFromEnv())
	cancelInit()
	if err != nil {
		logger.Error("connect clickhouse failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer func() {
		if cErr := chClient.Close(); cErr != nil {
			logger.Warn("close clickhouse client failed", slog.String("error", cErr.Error()))
		}
	}()

	tradePG := &adapter.TradeCollectorPGAdapter{Store: pgStore}
	tradeCH := &adapter.TradeCollectorCHAdapter{Client: chClient}
	hlSource := trade_collector.NewHLMarketSourceWithOptions(workerCfg.APIURL, workerCfg.WSURL, workerCfg.FallbackCandles, workerCfg.ProxyPool, logger)
	hlSource.SetNetwork(workerCfg.Network)
	deps := trade_collector.Deps{
		LeaseStore:     tradePG,
		RuntimeConfigs: tradePG,
		TraderRegistry: tradePG,
		CHWriter:       tradeCH,
		ExtendedCH:     tradeCH,
		MarketSource:   hlSource,
		ExtendedSource: hlSource,
		Metrics:        reg,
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
				if wErr := trade_collector.RunWorker(ctx, workerCfg, deps, logger); wErr != nil {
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
