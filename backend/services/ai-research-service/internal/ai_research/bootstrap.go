package ai_research

import (
	"context"
	"fmt"
	"log/slog"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
)

// Runtime 聚合 ai-research-service 启动所需配置、连接与服务实例。
type Runtime struct {
	Config   Config
	Service  *Service
	pgStore  *pg.Store
	chClient *ch.Client
	mqClient *mq.Client
}

// HMACSecret 返回内部 RPC 共享 HMAC 密钥。
func (r *Runtime) HMACSecret() []byte {
	return r.Config.HMACSecret
}

// Close 优雅释放运行时持有的 PG/CH/MQ 连接资源。
func (r *Runtime) Close() {
	if r == nil {
		return
	}
	clear(r.Config.HMACSecret)
	clear(r.Config.CIWebhookSecret)
	if r.mqClient != nil {
		r.mqClient.Close()
	}
	if r.chClient != nil {
		if err := r.chClient.Close(); err != nil {
			slog.Default().Warn("close research clickhouse client failed", slog.String("error", err.Error()))
		}
	}
	if r.pgStore != nil {
		r.pgStore.Close()
	}
}

// BuildRuntimeFromEnv 从环境变量加载配置并建立真实 PG/CH（强制 echelon_research_ro）与可选 MQ 连接。
func BuildRuntimeFromEnv(ctx context.Context, logger *slog.Logger) (*Runtime, error) {
	if logger == nil {
		logger = slog.Default()
	}
	cfg, err := LoadConfigFromEnv()
	if err != nil {
		return nil, err
	}
	if len(cfg.HMACSecret) == 0 {
		return nil, ErrMissingHMACSecret
	}

	var (
		pgStore  *pg.Store
		repo     Repository
		chClient *ch.Client
		reader   ResearchDataReader
		mqClient *mq.Client
		pub      mq.Publisher
	)

	pgCfg := pg.LoadConfigFromEnv()
	if cfg.PGDSN != "" {
		pgCfg.DSN = cfg.PGDSN
	}
	pgCfg.MaxConns = cfg.PGMaxConns
	pgStore, err = pg.Open(ctx, pgCfg)
	if err != nil {
		return nil, fmt.Errorf("open research postgres store: %w", err)
	}
	repo = NewPGStoreAdapter(pgStore)

	chCfg := ch.LoadConfigFromEnv()
	if cfg.CHNativeAddr != "" {
		chCfg.NativeAddr = cfg.CHNativeAddr
	}
	chCfg.Database = cfg.CHDatabase
	// 强制注入校验通过后的只读账号，绝不使用 default。
	chCfg.User = cfg.CHUser
	chCfg.Password = cfg.CHPassword
	chCfg.MaxOpenConns = cfg.CHMaxOpenConns
	chCfg.MaxIdleConns = cfg.CHMaxIdleConns
	chClient, err = ch.Open(ctx, chCfg)
	if err != nil {
		pgStore.Close()
		return nil, fmt.Errorf("open research clickhouse readonly client: %w", err)
	}
	reader = NewCHReaderAdapter(chClient)

	if cfg.NATSURL != "" {
		mqCfg := mq.LoadConfigFromEnv()
		mqCfg.URL = cfg.NATSURL
		mqCfg.Name = ServiceName
		mqClient, err = mq.Open(ctx, mqCfg)
		if err != nil {
			if closeErr := chClient.Close(); closeErr != nil {
				logger.Warn("close clickhouse client after nats error failed", slog.String("error", closeErr.Error()))
			}
			pgStore.Close()
			return nil, fmt.Errorf("open research nats client: %w", err)
		}
		pub = mqClient
	}

	orch := NewOrchestrator(OrchestratorConfig{
		Config: cfg,
		Repo:   repo,
		Reader: reader,
		Logger: logger,
	})
	if windows, wErr := repo.ListExperimentRoundWindows(ctx); wErr != nil {
		logger.Warn("restore blind lock windows from postgres failed", slog.String("error", wErr.Error()))
	} else {
		orch.BlindLock().RestoreWindows(windows)
		logger.Info("restored blind lock windows", slog.Int("count", len(windows)))
	}
	dispatcher := NewWebhookDispatcher(cfg, pub, nil, nil)
	svc, err := NewService(cfg, repo, orch, logger, WithReleaseDispatcher(dispatcher))
	if err != nil {
		if mqClient != nil {
			mqClient.Close()
		}
		if closeErr := chClient.Close(); closeErr != nil {
			logger.Warn("close clickhouse client after service init error failed", slog.String("error", closeErr.Error()))
		}
		pgStore.Close()
		return nil, err
	}

	return &Runtime{
		Config:   cfg,
		Service:  svc,
		pgStore:  pgStore,
		chClient: chClient,
		mqClient: mqClient,
	}, nil
}
