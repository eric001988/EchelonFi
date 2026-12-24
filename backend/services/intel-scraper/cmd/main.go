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
	"echelonfi/services/intel-scraper/internal/adapter"
	"echelonfi/services/intel-scraper/internal/intel_scraper"
)

func main() {
	const service = "intel-scraper"
	cfg, err := config.LoadServiceConfig(service, config.DefaultIntelScraperPort, 60*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	pollInterval, err := config.Duration("INTEL_POLL_INTERVAL", intel_scraper.DefaultPollInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s poll interval error: %v\n", service, err)
		os.Exit(1)
	}
	concurrency, err := config.Int("INTEL_CONCURRENCY", intel_scraper.DefaultConcurrency)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s concurrency error: %v\n", service, err)
		os.Exit(1)
	}
	reloadInterval, err := config.Duration("INTEL_CONFIG_RELOAD_INTERVAL", intel_scraper.DefaultConfigReloadInterval)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s reload interval error: %v\n", service, err)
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
	valkey.StartHeartbeatLoop(hbCtx, service, "scrape_loop", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "多源市场情报抓取与分类"}
	})

	workerCfg := intel_scraper.Config{
		Network:              config.String("ECHELON_NETWORK", intel_scraper.DefaultNetwork),
		PollInterval:         pollInterval,
		ConfigReloadInterval: reloadInterval,
		Concurrency:          concurrency,
		HTTPTimeout:          20 * time.Second,
		MaxRetries:           intel_scraper.DefaultMaxRetries,
		RetryBaseDelay:       500 * time.Millisecond,
		DrainTimeout:         cfg.DrainTimeout,
		ContractDigest:       config.String("CONTRACT_DIGEST", ""),
		ProducerBuildSHA:     config.String("BUILD_SHA", info.GitSHA),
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
		Stream:        intel_scraper.StreamCmdWork,
		Durable:       config.String("INTEL_CMD_DURABLE", "intel-scraper-cmd"),
		FilterSubject: intel_scraper.SubjectCmdIntelScrape,
	})
	cancelInit()
	if err != nil {
		logger.Error("create intel cmd consumer failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	intelPG := &adapter.IntelPGAdapter{Store: pgStore}
	deps := intel_scraper.Deps{
		ConfigLoader: intelPG,
		MediaWriter:  &adapter.IntelCHAdapter{Client: chClient},
		OutboxWriter: intelPG,
		UnitOfWork:   pgStore,
		Publisher:    mqClient,
		CmdConsumer:  cmdConsumer,
		Metrics:      reg,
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
				if wErr := intel_scraper.Run(ctx, workerCfg, deps, logger); wErr != nil {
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
