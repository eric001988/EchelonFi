// worker-bundle 为本机开发聚合启动器（禁入生产单服务镜像），以 Goroutine 舱壁合跑 7 个 L3 worker 并接通真实 PG/CH/Valkey/NATS 门面。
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
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/internal/workers/adapters"
	"echelonfi/internal/workers/audit_logger"
	"echelonfi/internal/workers/decision_worker"
	"echelonfi/internal/workers/intel_scraper"
	"echelonfi/internal/workers/outbox_relay"
	"echelonfi/internal/workers/radar_worker"
	"echelonfi/internal/workers/trade_collector"
	"echelonfi/internal/workers/whale_ingest"
)

type bundleTask struct {
	name string
	run  func(ctx context.Context, logger *slog.Logger) error
}

func main() {
	const service = "worker-bundle"
	cfg, err := config.LoadServiceConfig(service, config.DefaultWorkerBundlePort, 60*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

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

	tasks, err := buildBundleTasks(initCtx, pgStore, chClient, vkClient, mqClient, reg, logger)
	cancelInit()
	if err != nil {
		logger.Error("build worker-bundle tasks failed", slog.String("error", err.Error()))
		os.Exit(1)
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
			for _, task := range tasks {
				t := task
				wg.Add(1)
				go func() {
					defer wg.Done()
					defer func() {
						if r := recover(); r != nil {
							logger.Error("bundle worker panicked", slog.String("worker", t.name), slog.Any("panic", r))
						}
					}()
					if wErr := t.run(ctx, logger); wErr != nil {
						logger.Error("bundle worker stopped with error", slog.String("worker", t.name), slog.String("error", wErr.Error()))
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
				return fmt.Errorf("wait worker-bundle drain: %w", ctx.Err())
			}
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}

func buildBundleTasks(
	ctx context.Context,
	pgStore *pg.Store,
	chClient *ch.Client,
	vkClient *valkey.Client,
	mqClient *mq.Client,
	reg *metrics.Registry,
	logger *slog.Logger,
) ([]bundleTask, error) {
	auditConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        mq.StreamAuditLog,
		Durable:       config.String("AUDIT_DURABLE", "audit-logger"),
		FilterSubject: "audit.>",
	})
	if err != nil {
		return nil, fmt.Errorf("create audit consumer: %w", err)
	}
	intelCmdConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        intel_scraper.StreamCmdWork,
		Durable:       config.String("INTEL_CMD_DURABLE", "intel-scraper-cmd"),
		FilterSubject: intel_scraper.SubjectCmdIntelScrape,
	})
	if err != nil {
		return nil, fmt.Errorf("create intel cmd consumer: %w", err)
	}
	decisionCmdConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        decision_worker.StreamCmdWork,
		Durable:       decision_worker.DurableDecisionConsumer,
		FilterSubject: decision_worker.SubjectDecisionEvaluate,
	})
	if err != nil {
		return nil, fmt.Errorf("create decision cmd consumer: %w", err)
	}
	radarCmdConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        radar_worker.StreamCmdWork,
		Durable:       config.String("RADAR_CMD_DURABLE", "radar-worker-cmd"),
		FilterSubject: radar_worker.SubjectCmdRadarRescore,
	})
	if err != nil {
		return nil, fmt.Errorf("create radar cmd consumer: %w", err)
	}

	tcCfg, tcErr := trade_collector.LoadConfigFromEnv()
	if tcErr != nil {
		logger.Warn("trade-collector env config invalid, using defaults", slog.String("error", tcErr.Error()))
		tcCfg = trade_collector.DefaultConfig()
	}
	wiCfg, wiErr := whale_ingest.LoadConfigFromEnv()
	if wiErr != nil {
		logger.Warn("whale-ingest env config invalid, using defaults", slog.String("error", wiErr.Error()))
		wiCfg = whale_ingest.DefaultConfig()
	}
	orCfg := outbox_relay.DefaultConfig()
	alCfg := audit_logger.DefaultConfig()
	decCfg, decErr := decision_worker.LoadConfigFromEnv()
	if decErr != nil {
		logger.Warn("decision-worker env config invalid, using degraded defaults", slog.String("error", decErr.Error()))
		decCfg = decision_worker.Config{}
	}
	if decCfg.GeminiAPIKey.Len() == 0 {
		logger.Warn("GEMINI_API_KEY not configured; decision-worker running in degraded rule-only mode")
	}

	intelPG := &adapters.IntelPGAdapter{Store: pgStore}
	decPG := &adapters.DecisionPGAdapter{Store: pgStore}
	radarPG := &adapters.RadarPGAdapter{Store: pgStore}

	tasks := []bundleTask{
		{
			name: "trade-collector",
			run: func(wCtx context.Context, l *slog.Logger) error {
				return trade_collector.RunWorker(wCtx, tcCfg, trade_collector.Deps{
					LeaseStore:   &adapters.TradeCollectorPGAdapter{Store: pgStore},
					CHWriter:     &adapters.TradeCollectorCHAdapter{Client: chClient},
					MarketSource: trade_collector.NewHLMarketSource(config.String("HL_MAINNET_API_URL", ""), config.String("HL_MAINNET_WS_URL", "")),
					Metrics:      reg,
				}, l)
			},
		},
		{
			name: "whale-ingest",
			run: func(wCtx context.Context, l *slog.Logger) error {
				return whale_ingest.RunWorker(wCtx, wiCfg, whale_ingest.Deps{
					Store:           &adapters.WhaleIngestPGAdapter{Store: pgStore},
					WSFactory:       whale_ingest.NewHLWSConnFactory(config.String("HL_MAINNET_WS_URL", "")),
					BackfillFetcher: whale_ingest.NewHLBackfillFetcher(config.String("HL_MAINNET_API_URL", "")),
					Metrics:         reg,
				}, l)
			},
		},
		{
			name: "intel-scraper",
			run: func(wCtx context.Context, l *slog.Logger) error {
				return intel_scraper.Run(wCtx, intel_scraper.Config{}, intel_scraper.Deps{
					ConfigLoader: intelPG,
					MediaWriter:  &adapters.IntelCHAdapter{Client: chClient},
					OutboxWriter: intelPG,
					UnitOfWork:   pgStore,
					Publisher:    mqClient,
					CmdConsumer:  intelCmdConsumer,
					Metrics:      reg,
				}, l)
			},
		},
		{
			name: "decision-worker",
			run: func(wCtx context.Context, l *slog.Logger) error {
				return decision_worker.Run(wCtx, decCfg, decision_worker.Deps{
					Consumer:     decisionCmdConsumer,
					Skills:       decPG,
					Cache:        decPG,
					Quota:        vkClient,
					Features:     decision_worker.NewCHFeatureReader(chClient),
					DecisionLogs: decision_worker.NewCHDecisionLogWriter(chClient),
					Outbox:       decPG,
					UoW:          pgStore,
					Metrics:      decision_worker.NewMetrics(reg),
				}, l)
			},
		},
		{
			name: "radar-worker",
			run: func(wCtx context.Context, l *slog.Logger) error {
				return radar_worker.Run(wCtx, radar_worker.Config{
					Network: config.String("SIGNAL_NETWORK", config.String("ECHELON_NETWORK", radar_worker.DefaultNetwork)),
				}, radar_worker.Deps{
					CHReader:    &adapters.RadarCHAdapter{Client: chClient},
					Store:       radarPG,
					UnitOfWork:  pgStore,
					Publisher:   mqClient,
					CmdConsumer: radarCmdConsumer,
					Metrics:     reg,
				}, l)
			},
		},
		{
			name: "audit-logger",
			run: func(wCtx context.Context, l *slog.Logger) error {
				return audit_logger.RunWorker(wCtx, alCfg, audit_logger.Deps{
					Consumer: auditConsumer,
					CHWriter: &adapters.AuditCHAdapter{Client: chClient},
					Metrics:  reg,
				}, l)
			},
		},
		{
			name: "outbox-relay",
			run: func(wCtx context.Context, l *slog.Logger) error {
				return outbox_relay.RunWorker(wCtx, orCfg, outbox_relay.Deps{
					Store:     &adapters.OutboxStoreAdapter{Store: pgStore},
					Publisher: mqClient,
					Metrics:   reg,
				}, l)
			},
		},
	}
	return tasks, nil
}
