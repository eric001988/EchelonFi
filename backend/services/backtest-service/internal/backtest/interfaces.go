// Package backtest 实现 L4 独立有状态历史回测服务。
// 仅对 L2 暴露 HMAC 认证的内部 ConnectRPC，严禁直连 L3，严禁直接导入底层存储驱动。
package backtest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/logging"
	"echelonfi/pkg/hlsdk"
)

const (
	// DefaultModelName 默认快速决策模型名称。
	DefaultModelName = "gemini-decision-2"
	// DefaultGeminiBaseURL 默认 Gemini REST API 根地址。
	DefaultGeminiBaseURL = "https://generativelanguage.googleapis.com"
	// DefaultLeaseSeconds 默认 PG 任务租约时长（15s）。
	DefaultLeaseSeconds int32 = 15
	// DefaultRenewInterval 默认 PG 租约续期周期（3s）。
	DefaultRenewInterval = 3 * time.Second
	// DefaultClaimInterval 默认 PG 可认领任务轮询周期（5s）。
	DefaultClaimInterval = 5 * time.Second
	// DefaultCheckpointEveryEvents 默认每处理 50 个事件刷盘一次 checkpoint。
	DefaultCheckpointEveryEvents int64 = 50
	// DefaultCheckpointInterval 默认每 2s 刷盘一次 checkpoint。
	DefaultCheckpointInterval = 2 * time.Second
	// DefaultModelConcurrency 默认受控并发调用决策模型上限。
	DefaultModelConcurrency = 10
	// DefaultDailyQuotaLimit 默认用户 Gemini UTC 自然日配额上限。
	DefaultDailyQuotaLimit int64 = 1000
	// DefaultCandleInterval 默认回测参考 K 线周期。
	DefaultCandleInterval = "15m"
	// DefaultBacktestProgressSubject 默认向 EVT_DOMAIN 发布的回测进度主题。
	DefaultBacktestProgressSubject = "evt.backtest.progress"
	// DefaultMaxClaimBatch 单轮认领最大任务数。
	DefaultMaxClaimBatch int32 = 2
	// DefaultArtifactDir 默认回测产物落盘目录。
	DefaultArtifactDir = "./artifacts/backtest"
	// DefaultRequestTimeout 默认 Gemini / HL REST 单次请求超时。
	DefaultRequestTimeout = 30 * time.Second
	// DefaultMaxRetries 默认 Gemini 可重试错误重试次数（兼容免费层 RPM/TPM 退避等待）。
	DefaultMaxRetries = 4
	// DefaultRetryBaseDelay 默认 Gemini 重试基础退避间隔。
	DefaultRetryBaseDelay = 300 * time.Millisecond
	// DefaultCandleLookbackMs 默认读取历史 K 线的回看窗口（24h）。
	DefaultCandleLookbackMs int64 = 24 * 60 * 60 * 1000
	// DefaultIntelLookbackMs 默认读取历史脱敏情报的回看窗口（24h）。
	DefaultIntelLookbackMs int64 = 24 * 60 * 60 * 1000
)

var (
	// ErrInvalidConfig 表示回测任务或服务配置非法。
	ErrInvalidConfig = errors.New("backtest: invalid config")
	// ErrJobNotFound 表示回测任务不存在。
	ErrJobNotFound = errors.New("backtest: job not found")
	// ErrCheckpointNotFound 表示回测断点不存在。
	ErrCheckpointNotFound = errors.New("backtest: checkpoint not found")
	// ErrPromptCacheNotFound 表示决策缓存未命中。
	ErrPromptCacheNotFound = errors.New("backtest: prompt cache not found")
	// ErrInvalidStateTransition 表示非法状态转换。
	ErrInvalidStateTransition = errors.New("backtest: invalid job state transition")
	// ErrPermissionDenied 表示调用方无权操作该回测任务。
	ErrPermissionDenied = errors.New("backtest: subject does not own job")
	// ErrStaleEpoch 表示 PG state_epoch 栅栏校验失败（租约已丢失或被接管）。
	ErrStaleEpoch = errors.New("backtest: stale state_epoch fence")
	// ErrEmptyAPIKey 表示未配置 Gemini API Key。
	ErrEmptyAPIKey = errors.New("backtest: gemini api key is empty")
	// ErrRetryableGemini 表示 Gemini 临时限流或服务端错误，可退避重试。
	ErrRetryableGemini = errors.New("backtest: retryable gemini error")
	// ErrQuotaExceeded 表示用户当日 Gemini 调用配额已耗尽。
	ErrQuotaExceeded = errors.New("backtest: daily gemini quota exceeded")
)

// JobRepository 抽象 backtest.jobs / job_checkpoints / job_events 的持久化操作。
type JobRepository interface {
	InsertBacktestJobOrGet(ctx context.Context, arg pg.InsertBacktestJobParams) (pg.BacktestJob, error)
	GetBacktestJob(ctx context.Context, id string) (pg.BacktestJob, error)
	GetBacktestJobByUserAndIdempotencyKey(ctx context.Context, userID, idempotencyKey string) (pg.BacktestJob, error)
	ListBacktestJobsByUser(ctx context.Context, userID string, limit, offset int32) ([]pg.BacktestJob, error)
	ClaimBacktestJobs(ctx context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]pg.BacktestJob, error)
	RenewBacktestJobLease(ctx context.Context, id, ownerInstanceID string, stateEpoch int64, leaseSecs int32) (pg.BacktestJob, error)
	ReleaseBacktestJobOnDrain(ctx context.Context, id, ownerInstanceID string, stateEpoch int64) error
	UpdateBacktestJobProgress(ctx context.Context, arg pg.UpdateBacktestJobProgressParams) (pg.BacktestJob, error)
	UpdateBacktestJobTerminal(ctx context.Context, arg pg.UpdateBacktestJobTerminalParams) (pg.BacktestJob, error)
	UpsertBacktestCheckpoint(ctx context.Context, arg pg.UpsertBacktestCheckpointParams) (pg.BacktestJobCheckpoint, error)
	GetBacktestCheckpoint(ctx context.Context, jobID string) (pg.BacktestJobCheckpoint, error)
	InsertBacktestJobEvent(ctx context.Context, jobID, eventType string, payloadJSON []byte) (pg.BacktestJobEvent, error)
	ListBacktestJobEventsAfter(ctx context.Context, jobID string, afterSeq int64, limit int32) ([]pg.BacktestJobEvent, error)
}

// TxRunner 抽象可选的受控事务执行能力（pg.Store 实现）。
type TxRunner interface {
	RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error
}

// PromptCacheStore 抽象 decision.prompt_cache 公开门面操作。
type PromptCacheStore interface {
	GetPromptCache(ctx context.Context, promptHash, modelName, questionsHash string) (pg.DecisionPromptCache, error)
	InsertPromptCacheDoNothing(ctx context.Context, arg pg.InsertPromptCacheParams) (int64, error)
	RecordPromptCacheHit(ctx context.Context, promptHash, modelName, questionsHash string) error
}

// MarketStore 抽象 ClickHouse 去重 PIT 视图读取与切片/K线回写门面（严禁裸 FINAL）。
type MarketStore interface {
	ReadWhaleFillsPIT(ctx context.Context, q ch.WhaleFillsPITQuery) ([]ch.TraderFillRow, error)
	ReadMarketCandlesPIT(ctx context.Context, q ch.MarketCandlesPITQuery) ([]ch.MarketCandleRow, error)
	ReadAnonymizedIntelPIT(ctx context.Context, q ch.AnonymizedIntelPITQuery) ([]ch.AnonymizedIntelRow, error)
	WriteMarketTradesSlice(ctx context.Context, rows []ch.MarketTradeSliceRow) error
}

// CandleWriter 为可选的 K 线回写能力。
type CandleWriter interface {
	WriteMarketCandles(ctx context.Context, rows []ch.MarketCandleRow) error
}

// QuotaManager 抽象 Valkey UTC 自然日配额扣减与退还能力。
type QuotaManager interface {
	ConsumeQuota(ctx context.Context, userID string, utcNow time.Time, limit int64, cacheHit bool) (valkey.QuotaResult, error)
	RefundQuota(ctx context.Context, userID string, utcNow time.Time) (int64, error)
}

// EventPublisher 抽象向 EVT_DOMAIN 发布幂等进度事件的能力。
type EventPublisher interface {
	Publish(ctx context.Context, subject, msgID string, payload []byte) error
}

// HistoryBackfiller 定义当本地 CH 缺少锦鲤历史成交/K线时的在线只读补拉接口。
type HistoryBackfiller interface {
	BackfillWhaleFills(ctx context.Context, network, traderAddress string, fromMs, toMs int64) ([]ch.TraderFillRow, []ch.MarketTradeSliceRow, error)
	BackfillCandles(ctx context.Context, network, coin, interval string, fromMs, toMs int64) ([]ch.MarketCandleRow, error)
}

// DecisionRequest 表示发往决策模型的单次评估请求。
type DecisionRequest struct {
	Prompt        string
	PromptHash    string
	QuestionsHash string
	QuestionsJSON string
	ModelName     string
}

// DecisionResponse 表示决策模型的精简原始响应。
type DecisionResponse struct {
	RawText      string
	ResponseJSON []byte
	LatencyMs    float64
}

// DecisionModel 抽象真实 Gemini 决策模型或测试替身。
type DecisionModel interface {
	Evaluate(ctx context.Context, req DecisionRequest) (DecisionResponse, error)
}

// Config 描述 backtest-service 调度、引擎与外部依赖参数。
type Config struct {
	OwnerInstanceID       string
	HMACSecret            logging.SecretBytes
	ModelName             string
	GeminiBaseURL         string
	GeminiAPIKey          logging.SecretBytes
	RequestTimeout        time.Duration
	MaxRetries            int
	RetryBaseDelay        time.Duration
	LeaseSeconds          int32
	RenewInterval         time.Duration
	ClaimInterval         time.Duration
	CheckpointEveryEvents int64
	CheckpointInterval    time.Duration
	MaxClaimBatch         int32
	ModelConcurrency      int
	DailyQuotaLimit       int64
	ArtifactDir           string
	ProgressSubject       string
	NowFn                 func() time.Time
	Logger                *slog.Logger
}

func (c Config) withDefaults() Config {
	if strings.TrimSpace(c.OwnerInstanceID) == "" {
		c.OwnerInstanceID = defaultInstanceID()
	}
	if strings.TrimSpace(c.ModelName) == "" {
		c.ModelName = DefaultModelName
	}
	if strings.TrimSpace(c.GeminiBaseURL) == "" {
		c.GeminiBaseURL = DefaultGeminiBaseURL
	}
	if c.RequestTimeout <= 0 {
		c.RequestTimeout = DefaultRequestTimeout
	}
	if c.MaxRetries < 0 {
		c.MaxRetries = DefaultMaxRetries
	}
	if c.RetryBaseDelay <= 0 {
		c.RetryBaseDelay = DefaultRetryBaseDelay
	}
	if c.LeaseSeconds <= 0 {
		c.LeaseSeconds = DefaultLeaseSeconds
	}
	if c.RenewInterval <= 0 {
		c.RenewInterval = DefaultRenewInterval
	}
	if c.ClaimInterval <= 0 {
		c.ClaimInterval = DefaultClaimInterval
	}
	if c.CheckpointEveryEvents <= 0 {
		c.CheckpointEveryEvents = DefaultCheckpointEveryEvents
	}
	if c.CheckpointInterval <= 0 {
		c.CheckpointInterval = DefaultCheckpointInterval
	}
	if c.MaxClaimBatch <= 0 {
		c.MaxClaimBatch = DefaultMaxClaimBatch
	}
	if c.ModelConcurrency <= 0 {
		c.ModelConcurrency = DefaultModelConcurrency
	}
	if c.DailyQuotaLimit <= 0 {
		c.DailyQuotaLimit = DefaultDailyQuotaLimit
	}
	if strings.TrimSpace(c.ArtifactDir) == "" {
		c.ArtifactDir = DefaultArtifactDir
	}
	if strings.TrimSpace(c.ProgressSubject) == "" {
		c.ProgressSubject = DefaultBacktestProgressSubject
	}
	if c.NowFn == nil {
		c.NowFn = time.Now
	}
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
	return c
}

// LoadConfigFromEnv 从环境变量加载 backtest-service 配置。
// 读取 Gemini API Key 兼容 GEMINI_API_KEY 与 gemini_api_key 两种大小写，使用 SecretBytes 封装严禁打印。
func LoadConfigFromEnv(logger *slog.Logger) Config {
	var apiKeyRaw string
	for _, key := range []string{"GEMINI_API_KEY", "gemini_api_key"} {
		if val := strings.TrimSpace(os.Getenv(key)); val != "" {
			apiKeyRaw = val
			break
		}
	}
	hmacRaw := config.String("INTERNAL_HMAC_SECRET", config.String("BACKTEST_INTERNAL_HMAC_SECRET", ""))
	if hmacRaw == "" {
		hmacRaw = config.String("VAULT_INTERNAL_HMAC_SECRET", "")
	}
	modelName := config.String("BACKTEST_MODEL_NAME", config.String("GEMINI_DECISION_MODEL", DefaultModelName))
	baseURL := config.String("GEMINI_BASE_URL", DefaultGeminiBaseURL)
	artifactDir := config.String("BACKTEST_ARTIFACT_DIR", DefaultArtifactDir)
	if absDir, absErr := filepath.Abs(artifactDir); absErr == nil {
		artifactDir = absDir
	}
	ownerID := config.String("BACKTEST_INSTANCE_ID", defaultInstanceID())

	concurrency, err := config.Int("BACKTEST_MODEL_CONCURRENCY", DefaultModelConcurrency)
	if err != nil || concurrency <= 0 {
		concurrency = DefaultModelConcurrency
	}
	dailyQuota, err := config.Int("BACKTEST_DAILY_QUOTA_LIMIT", int(DefaultDailyQuotaLimit))
	if err != nil || dailyQuota <= 0 {
		dailyQuota = int(DefaultDailyQuotaLimit)
	}

	return Config{
		OwnerInstanceID:  ownerID,
		HMACSecret:       logging.NewSecretBytes([]byte(hmacRaw)),
		ModelName:        modelName,
		GeminiBaseURL:    baseURL,
		GeminiAPIKey:     logging.NewSecretBytes([]byte(apiKeyRaw)),
		MaxRetries:       DefaultMaxRetries,
		ModelConcurrency: concurrency,
		DailyQuotaLimit:  int64(dailyQuota),
		ArtifactDir:      artifactDir,
		Logger:           logger,
	}.withDefaults()
}

func defaultInstanceID() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "local"
	}
	buf := make([]byte, 4)
	if _, rErr := rand.Read(buf); rErr != nil {
		return fmt.Sprintf("backtest-%s-%d", host, os.Getpid())
	}
	return fmt.Sprintf("backtest-%s-%d-%s", host, os.Getpid(), hex.EncodeToString(buf))
}

func isNotFound(err error) bool {
	return pg.IsNotFound(err) ||
		errors.Is(err, ErrJobNotFound) ||
		errors.Is(err, ErrCheckpointNotFound) ||
		errors.Is(err, ErrPromptCacheNotFound) ||
		errors.Is(err, ErrStaleEpoch)
}

var (
	_ JobRepository    = (*pg.Store)(nil)
	_ TxRunner         = (*pg.Store)(nil)
	_ PromptCacheStore = (*pg.Store)(nil)
	_ MarketStore      = (*ch.Client)(nil)
	_ CandleWriter     = (*ch.Client)(nil)
	_ QuotaManager     = (*valkey.Client)(nil)
	_ EventPublisher   = (*mq.Client)(nil)
)

// Dependencies 汇总回测服务运行时依赖。
type Dependencies struct {
	Jobs        JobRepository
	Tx          TxRunner
	PromptCache PromptCacheStore
	Market      MarketStore
	Quota       QuotaManager
	Events      EventPublisher
	Backfiller  HistoryBackfiller
	Model       DecisionModel
}

// Runtime 聚合独立进程或 bundle 挂载所需的 Service、Runner 与资源关闭句柄。
type Runtime struct {
	Service *Service
	Runner  *Runner
	Cfg     Config
	closers []func()
}

// Close 释放运行时持有的底层资源与敏感内存字节。
func (r *Runtime) Close() {
	if r == nil {
		return
	}
	for i := len(r.closers) - 1; i >= 0; i-- {
		r.closers[i]()
	}
	r.Cfg.GeminiAPIKey.Clear()
	r.Cfg.HMACSecret.Clear()
}

// BuildRuntimeFromEnv 连接真实 PG/CH/Valkey/NATS 门面并装配回测运行时。
// 未配置可选外部依赖（Valkey、NATS、GEMINI_API_KEY）时降级运行并输出警告，不暴露任何密钥。
func BuildRuntimeFromEnv(ctx context.Context, logger *slog.Logger) (*Runtime, error) {
	if logger == nil {
		logger = slog.Default()
	}
	cfg := LoadConfigFromEnv(logger)

	pgCfg := pg.LoadConfigFromEnv()
	pgStore, err := pg.Open(ctx, pgCfg)
	if err != nil {
		return nil, fmt.Errorf("open postgres store for backtest: %w", err)
	}
	closers := []func(){pgStore.Close}

	chCfg := ch.LoadConfigFromEnv()
	chClient, err := ch.Open(ctx, chCfg)
	if err != nil {
		pgStore.Close()
		return nil, fmt.Errorf("open clickhouse client for backtest: %w", err)
	}
	closers = append(closers, func() {
		if closeErr := chClient.Close(); closeErr != nil {
			logger.Warn("close clickhouse client failed", slog.String("error", closeErr.Error()))
		}
	})

	var quotaMgr QuotaManager
	vkClient, vkErr := valkey.Open(ctx, valkey.LoadConfigFromEnv())
	if vkErr != nil {
		logger.Warn("valkey unavailable, backtest quota check degraded", slog.String("error", vkErr.Error()))
	} else {
		quotaMgr = vkClient
		closers = append(closers, vkClient.Close)
	}

	var eventPub EventPublisher
	mqClient, mqErr := mq.Open(ctx, mq.LoadConfigFromEnv())
	if mqErr != nil {
		logger.Warn("nats unavailable, backtest progress event publish degraded", slog.String("error", mqErr.Error()))
	} else {
		if ensureErr := mqClient.EnsureStreams(ctx); ensureErr != nil {
			logger.Warn("ensure jetstream streams failed, continuing with best-effort publish", slog.String("error", ensureErr.Error()))
		}
		eventPub = mqClient
		closers = append(closers, mqClient.Close)
	}

	var model DecisionModel
	if cfg.GeminiAPIKey.Len() > 0 {
		model = NewGeminiHTTPClient(cfg, nil)
	} else {
		logger.Warn("gemini api key not set, uncached backtest signals will degrade to rule layer",
			slog.String("model_name", cfg.ModelName),
		)
	}

	var mainnetCli, testnetCli *hlsdk.InfoClient
	if u := strings.TrimSpace(config.String("HL_MAINNET_API_URL", "")); u != "" {
		mainnetCli = hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: u})
	}
	if u := strings.TrimSpace(config.String("HL_TESTNET_API_URL", "")); u != "" {
		testnetCli = hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: u})
	}
	backfiller := NewHLHistoryBackfiller(mainnetCli, testnetCli, logger)
	backfiller.SetRuntimeConfigLoader(func(loadCtx context.Context, namespace string) ([]byte, error) {
		row, cfgErr := pgStore.GetActiveRuntimeConfig(loadCtx, namespace)
		if cfgErr != nil {
			if pg.IsNotFound(cfgErr) {
				return nil, nil
			}
			return nil, cfgErr
		}
		return row.ValueJSON, nil
	})

	deps := Dependencies{
		Jobs:        pgStore,
		Tx:          pgStore,
		PromptCache: pgStore,
		Market:      chClient,
		Quota:       quotaMgr,
		Events:      eventPub,
		Backfiller:  backfiller,
		Model:       model,
	}

	runner := NewRunner(deps, cfg)
	svc, err := NewService(ServiceOptions{
		Jobs:   pgStore,
		Runner: runner,
		NowFn:  cfg.NowFn,
		Logger: logger,
	})
	if err != nil {
		for i := len(closers) - 1; i >= 0; i-- {
			closers[i]()
		}
		return nil, err
	}

	return &Runtime{
		Service: svc,
		Runner:  runner,
		Cfg:     cfg,
		closers: closers,
	}, nil
}
