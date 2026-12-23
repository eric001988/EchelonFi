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
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/radar-worker/internal/adapter"
	"echelonfi/services/radar-worker/internal/radar_worker"
)

func main() {
	const service = "radar-worker"
	cfg, err := config.LoadServiceConfig(service, config.DefaultRadarWorkerPort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	rescoreInterval, err := config.Duration("RADAR_RESCORE_INTERVAL", radar_worker.DefaultRescoreInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s rescore interval error: %v\n", service, err)
		os.Exit(1)
	}
	reloadInterval, err := config.Duration("RADAR_CONFIG_RELOAD_INTERVAL", radar_worker.DefaultConfigReloadInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s reload interval error: %v\n", service, err)
		os.Exit(1)
	}
	lookbackDays, err := config.Int("RADAR_LOOKBACK_DAYS", radar_worker.DefaultLookbackDays)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s lookback days error: %v\n", service, err)
		os.Exit(1)
	}
	maxCandidates, err := config.Int("RADAR_MAX_CANDIDATES_PER_RUN", radar_worker.DefaultMaxCandidatesPerRun)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s max candidates error: %v\n", service, err)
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
	valkey.StartHeartbeatLoop(hbCtx, service, "rescore_loop", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "锦鲤/明灯漏斗评分与盲跟仿真"}
	})

	buildSHA := config.String("BUILD_SHA", info.GitSHA)
	workerCfg := radar_worker.Config{
		Network:              config.String("SIGNAL_NETWORK", config.String("ECHELON_NETWORK", radar_worker.DefaultNetwork)),
		LookbackDays:         lookbackDays,
		RescoreInterval:      rescoreInterval,
		ConfigReloadInterval: reloadInterval,
		MaxCandidatesPerRun:  maxCandidates,
		DrainTimeout:         cfg.DrainTimeout,
		ContractDigest:       config.String("CONTRACT_DIGEST", ""),
		ProducerBuildSHA:     buildSHA,
	}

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
		Stream:        radar_worker.StreamCmdWork,
		Durable:       config.String("RADAR_CMD_DURABLE", "radar-worker-cmd"),
		FilterSubject: radar_worker.SubjectCmdRadarRescore,
	})
	if err != nil {
		cancelInit()
		logger.Error("create radar cmd consumer failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	cfgConsumer, err := mqClient.NewPullConsumer(initCtx, mq.ConsumerConfig{
		Stream:        radar_worker.StreamEvtDomain,
		Durable:       config.String("RADAR_CONFIG_DURABLE", "radar-worker-cfg"),
		FilterSubject: radar_worker.SubjectEvtConfigUpdated,
	})
	cancelInit()
	if err != nil {
		logger.Error("create radar config consumer failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	deps := radar_worker.Deps{
		CHReader:       &adapter.RadarCHAdapter{Client: chClient},
		Store:          &adapter.RadarPGAdapter{Store: pgStore},
		UnitOfWork:     pgStore,
		Publisher:      mqClient,
		CmdConsumer:    cmdConsumer,
		ConfigConsumer: cfgConsumer,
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
				if wErr := radar_worker.Run(ctx, workerCfg, deps, logger); wErr != nil {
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
