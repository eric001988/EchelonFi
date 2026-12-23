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
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/decision-worker/internal/adapter"
	"echelonfi/services/decision-worker/internal/decision_worker"
)

func main() {
	const service = decision_worker.WorkerName
	cfg, err := config.LoadServiceConfig(service, config.DefaultDecisionWorkerPort, 60*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	workerCfg, err := decision_worker.LoadConfigFromEnv()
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
	valkey.StartHeartbeatLoop(hbCtx, service, "eval_loop", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "PIT 特征组装与快速决策评估"}
	})
	workerMetrics := decision_worker.NewMetrics(reg)

	initCtx, cancelInit := context.WithTimeout(context.Background(), 20*time.Second)
	pgStore, err := pg.Open(initCtx, pg.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect postgres failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer pgStore.Close()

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

	vkClient, err := valkey.Open(initCtx, valkey.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect valkey failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer vkClient.Close()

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
	cmdConsumer, err := mqClient.NewPullConsumer(initCtx, mq.ConsumerConfig{
		Stream:        decision_worker.StreamCmdWork,
		Durable:       config.String("DECISION_CMD_DURABLE", decision_worker.DurableDecisionConsumer),
		FilterSubject: decision_worker.SubjectDecisionEvaluate,
	})
	if err != nil {
		cancelInit()
		logger.Error("create decision cmd consumer failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	cfgConsumer, cfgConsErr := mqClient.NewPullConsumer(initCtx, mq.ConsumerConfig{
		Stream:        decision_worker.StreamEvtDomain,
		Durable:       config.String("DECISION_CONFIG_DURABLE", decision_worker.DurableConfigConsumer),
		FilterSubject: decision_worker.SubjectConfigUpdated,
		BatchSize:     4,
		FetchTimeout:  500 * time.Millisecond,
	})
	cancelInit()
	if cfgConsErr != nil {
		logger.Warn("create decision config consumer failed, skill hot reload disabled", slog.String("error", cfgConsErr.Error()))
	}

	decPG := &adapter.DecisionPGAdapter{Store: pgStore}
	deps := decision_worker.Deps{
		Consumer:       cmdConsumer,
		ConfigConsumer: cfgConsumer,
		Skills:         decPG,
		Cache:          decPG,
		Quota:          vkClient,
		Features:       decision_worker.NewCHFeatureReader(chClient),
		DecisionLogs:   decision_worker.NewCHDecisionLogWriter(chClient),
		Outbox:         decPG,
		UoW:            pgStore,
		Metrics:        workerMetrics,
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
				if wErr := decision_worker.Run(ctx, workerCfg, deps, logger); wErr != nil {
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
