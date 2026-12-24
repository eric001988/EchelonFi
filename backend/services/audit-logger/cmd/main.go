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
	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/audit-logger/internal/adapter"
	"echelonfi/services/audit-logger/internal/audit_logger"
)

func main() {
	const service = "audit-logger"
	cfg, err := config.LoadServiceConfig(service, config.DefaultAuditLoggerPort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	workerCfg, err := audit_logger.LoadConfigFromEnv()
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
	valkey.StartHeartbeatLoop(hbCtx, service, "flush_loop", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "审计日志批缓冲直刷入库"}
	})

	initCtx, cancelInit := context.WithTimeout(context.Background(), 20*time.Second)
	chClient, err := ch.Open(initCtx, ch.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect clickhouse failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer func() {
		if cErr := chClient.Close(); cErr != nil {
			logger.Warn("close clickhouse client failed", slog.String("error", cErr.Error()))
		}
	}()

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

	// 共享 Durable 消费者组：双版本并行热切换时由 JetStream 自动均衡分配，旧进程 SIGTERM 后停拉排空。
	consumer, err := mqClient.NewPullConsumer(initCtx, mq.ConsumerConfig{
		Stream:        workerCfg.Stream,
		Durable:       workerCfg.Durable,
		FilterSubject: workerCfg.FilterSubject,
		BatchSize:     workerCfg.BatchSize,
		MaxAckPending: max(workerCfg.BufferCap, workerCfg.BatchSize*2),
		FetchTimeout:  200 * time.Millisecond,
		AckWait:       60 * time.Second,
	})
	cancelInit()
	if err != nil {
		logger.Error("create audit consumer failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	deps := audit_logger.Deps{
		Consumer: consumer,
		CHWriter: &adapter.AuditCHAdapter{Client: chClient},
		Metrics:  reg,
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
				if wErr := audit_logger.RunWorker(ctx, workerCfg, deps, logger); wErr != nil {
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
