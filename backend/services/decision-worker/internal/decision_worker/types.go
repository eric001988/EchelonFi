// Package decision_worker 实现异步决策评估、PIT 特征组装、动态 Skill 热更新、prompt_cache 复用与 Gemini 推理的 L3 worker。
package decision_worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/pkg/copymath"
	"github.com/shopspring/decimal"
)

const (
	// WorkerName 为 worker 标识名（零业务版本号）。
	WorkerName = "decision-worker"
	// DefaultModelName 为默认决策推理模型名。
	DefaultModelName = "gemini-decision-2"
	// DefaultGeminiBaseURL 为默认 Gemini REST API 根地址。
	DefaultGeminiBaseURL = "https://generativelanguage.googleapis.com"
	// DefaultRequestTimeout 为单次 Gemini HTTP 请求超时（无毫秒级硬延迟限制）。
	DefaultRequestTimeout = 30 * time.Second
	// DefaultMaxRetries 为 Gemini 临时故障最大重试次数。
	DefaultMaxRetries = 2
	// DefaultRetryBaseDelay 为 Gemini 重试基础退避间隔。
	DefaultRetryBaseDelay = 500 * time.Millisecond
	// DefaultDailyQuotaLimit 为单用户 UTC 自然日默认 Gemini 配额上限。
	DefaultDailyQuotaLimit int64 = 100
	// DefaultConcurrency 为并发评估工作协程上限。
	DefaultConcurrency = 4
	// DefaultConsumerBatchSize 为单次 Pull Fetch 批量大小。
	DefaultConsumerBatchSize = 8
	// DefaultFetchTimeout 为单次 Pull Fetch 等待超时。
	DefaultFetchTimeout = 1 * time.Second
	// DefaultDrainTimeout 为停机优雅排水等待上限。
	DefaultDrainTimeout = 30 * time.Second
	// DefaultFeatureLookbackMs 为锦鲤历史成交特征回看窗口（7 天）。
	DefaultFeatureLookbackMs int64 = 7 * 24 * 60 * 60 * 1000
	// DefaultCandleInterval 为默认主已收盘 K 线周期（与回测 1h 指标口径严格一致）。
	DefaultCandleInterval = "1h"
	// DefaultCandleLimit 为注入提示词的近期已收盘 1h K 线最大根数。
	DefaultCandleLimit = 80
	// DefaultCandle15mLimit 为注入提示词的近期已收盘 15m K 线最大根数。
	DefaultCandle15mLimit = 32
	// DefaultIntelLookbackMs 为脱敏情报回看窗口（24 小时）。
	DefaultIntelLookbackMs int64 = 24 * 60 * 60 * 1000
	// DefaultMaxOpenSlippageBps 为缺失用户配置时的报错边界，禁止静默退化。
	// 本常数仅用于校验上限引用，实际必须由请求携带或用户配置提供。
	DefaultAntiKnifeFloorBps = copymath.DefaultAntiKnifeFloorBps

	// StreamCmdWork 为命令队列流名。
	StreamCmdWork = mq.StreamCmdWork
	// SubjectDecisionEvaluate 为决策评估消费主题。
	SubjectDecisionEvaluate = "cmd.decision.evaluate"
	// StreamEvtDomain 为领域事件流名。
	StreamEvtDomain = mq.StreamEvtDomain
	// SubjectConfigUpdated 为配置/Skill 热更新通知主题。
	SubjectConfigUpdated = "evt.config.updated"
	// SubjectDecisionRecorded 为决策留痕完成事件主题。
	SubjectDecisionRecorded = "evt.decision.recorded"
	// StreamExecFast 为快轨执行流名。
	StreamExecFast = mq.StreamExecFast
	// SubjectFastCopyOpen 为开/加仓放行回流主题。
	SubjectFastCopyOpen = "fast.copy.open"

	// DurableDecisionConsumer 为决策评估 Pull 消费者名。
	DurableDecisionConsumer = "decision-worker-eval"
	// DurableConfigConsumer 为配置热更新 Pull 消费者名。
	DurableConfigConsumer = "decision-worker-config"

	// FallbackPolicyReject 表示模型异常/超时时保守拒单（默认）。
	FallbackPolicyReject = "reject"
	// FallbackPolicyUserCap 表示模型异常/超时时显式降级为规则层并使用用户已校验否决上限。
	FallbackPolicyUserCap = "user_cap_rule_fallback"

	// DecisionModeLive 表示实盘决策模式。
	DecisionModeLive = "live"

	// SlippageOptionA 对应 <0.5% (strict_50bps)。
	SlippageOptionA = "A"
	// SlippageOptionB 对应 <1.0% (normal_100bps)。
	SlippageOptionB = "B"
	// SlippageOptionC 对应 <1.5% (loose_150bps)。
	SlippageOptionC = "C"
	// SlippageOptionD 对应 任何情况都不跟进 (reject)。
	SlippageOptionD = "D"

	// SlippageBandStrict50 对应 50 bps。
	SlippageBandStrict50 = "strict_50bps"
	// SlippageBandNormal100 对应 100 bps。
	SlippageBandNormal100 = "normal_100bps"
	// SlippageBandLoose150 对应 150 bps。
	SlippageBandLoose150 = "loose_150bps"
	// SlippageBandReject 对应拒单。
	SlippageBandReject = "reject"

	// ActionFollow 表示按目标/放大系数跟随。
	ActionFollow = "follow"
	// ActionReduce 表示缩减仓位跟随。
	ActionReduce = "reduce"
	// ActionSkip 表示跳过不开仓。
	ActionSkip = "skip"

	// ModelStatusOK 表示真实模型返回并解析成功。
	ModelStatusOK = "ok"
	// ModelStatusNoAPIKey 表示未配置 Gemini API Key。
	ModelStatusNoAPIKey = "no_api_key"
	// ModelStatusError 表示外部模型调用失败。
	ModelStatusError = "error"
	// ModelStatusParseError 表示模型返回无法解析为合法 4 档结构化结果。
	ModelStatusParseError = "parse_error"
	// ModelStatusHangGuard 表示触发上下文取消或超时保护。
	ModelStatusHangGuard = "hang_guard"
	// ModelStatusQuotaExceeded 表示用户 UTC 日配额已耗尽。
	ModelStatusQuotaExceeded = "quota_exceeded"
	// ModelStatusRateLimited 表示上游返回 429 且重试等待超出剩余超时预算。
	ModelStatusRateLimited = "rate_limited"
)

var (
	// ErrInvalidEvalRequest 表示评估请求缺失必填字段或违反约束。
	ErrInvalidEvalRequest = errors.New("decision_worker: invalid evaluate request")
	// ErrInvalidOption 表示模型返回了非法追价容忍档位选项。
	ErrInvalidOption = errors.New("decision_worker: invalid slippage option")
	// ErrEmptyAPIKey 表示未配置 Gemini API Key。
	ErrEmptyAPIKey = errors.New("decision_worker: gemini api key is empty")
	// ErrNilDependency 表示缺失必需依赖。
	ErrNilDependency = errors.New("decision_worker: required dependency is nil")
	// ErrRetryableGemini 表示可重试的 Gemini 临时故障。
	ErrRetryableGemini = errors.New("decision_worker: retryable gemini error")
	// ErrRateLimitedGemini 表示上游限流且 retryHint 超出剩余期限，需快速失败避免占满并发槽。
	ErrRateLimitedGemini = errors.New("decision_worker: gemini rate limited")
)

// Config 定义 decision-worker 运行配置。
type Config struct {
	ModelName         string
	GeminiBaseURL     string
	GeminiAPIKey      logging.SecretBytes
	RequestTimeout    time.Duration
	MaxRetries        int
	RetryBaseDelay    time.Duration
	DailyQuotaLimit   int64
	FallbackPolicy    string
	Concurrency       int
	ConsumerBatchSize int
	FetchTimeout      time.Duration
	DrainTimeout      time.Duration
	FeatureLookbackMs int64
	CandleInterval    string
	CandleLimit       int
	IntelLookbackMs   int64
	ContractDigest    string
	PublishRecorded   bool
}

// LoadConfigFromEnv 从环境变量加载 decision-worker 配置。
// 读取 Gemini API Key 时兼容 GEMINI_API_KEY 与 gemini_api_key 两种大小写，并用 SecretBytes 封装严禁打印。
func LoadConfigFromEnv() (Config, error) {
	cfg := Config{
		ModelName:         envOrDefault("DECISION_MODEL_NAME", DefaultModelName),
		GeminiBaseURL:     envOrDefault("GEMINI_BASE_URL", DefaultGeminiBaseURL),
		GeminiAPIKey:      loadGeminiAPIKeyFromEnv(),
		RequestTimeout:    DefaultRequestTimeout,
		MaxRetries:        DefaultMaxRetries,
		RetryBaseDelay:    DefaultRetryBaseDelay,
		DailyQuotaLimit:   DefaultDailyQuotaLimit,
		FallbackPolicy:    envOrDefault("DECISION_FALLBACK_POLICY", FallbackPolicyReject),
		Concurrency:       DefaultConcurrency,
		ConsumerBatchSize: DefaultConsumerBatchSize,
		FetchTimeout:      DefaultFetchTimeout,
		DrainTimeout:      DefaultDrainTimeout,
		FeatureLookbackMs: DefaultFeatureLookbackMs,
		CandleInterval:    envOrDefault("DECISION_CANDLE_INTERVAL", DefaultCandleInterval),
		CandleLimit:       DefaultCandleLimit,
		IntelLookbackMs:   DefaultIntelLookbackMs,
		ContractDigest:    envOrDefault("DECISION_CONTRACT_DIGEST", defaultContractDigest()),
		PublishRecorded:   true,
	}

	if raw := strings.TrimSpace(os.Getenv("DECISION_REQUEST_TIMEOUT")); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil || d <= 0 {
			return Config{}, fmt.Errorf("parse DECISION_REQUEST_TIMEOUT %q: invalid duration", raw)
		}
		cfg.RequestTimeout = d
	}
	if raw := strings.TrimSpace(os.Getenv("DECISION_DAILY_QUOTA_LIMIT")); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || v <= 0 {
			return Config{}, fmt.Errorf("parse DECISION_DAILY_QUOTA_LIMIT %q: must be positive int64", raw)
		}
		cfg.DailyQuotaLimit = v
	}
	if raw := strings.TrimSpace(os.Getenv("DECISION_CONCURRENCY")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v <= 0 {
			return Config{}, fmt.Errorf("parse DECISION_CONCURRENCY %q: must be positive int", raw)
		}
		cfg.Concurrency = v
	}
	if raw := strings.TrimSpace(os.Getenv("DECISION_MAX_RETRIES")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 0 {
			return Config{}, fmt.Errorf("parse DECISION_MAX_RETRIES %q: must be non-negative int", raw)
		}
		cfg.MaxRetries = v
	}
	if raw := strings.TrimSpace(os.Getenv("DECISION_DRAIN_TIMEOUT")); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil || d <= 0 {
			return Config{}, fmt.Errorf("parse DECISION_DRAIN_TIMEOUT %q: invalid duration", raw)
		}
		cfg.DrainTimeout = d
	}
	if cfg.FallbackPolicy != FallbackPolicyReject && cfg.FallbackPolicy != FallbackPolicyUserCap {
		return Config{}, fmt.Errorf("invalid DECISION_FALLBACK_POLICY %q: allowed %q or %q", cfg.FallbackPolicy, FallbackPolicyReject, FallbackPolicyUserCap)
	}
	return cfg, nil
}

func loadGeminiAPIKeyFromEnv() logging.SecretBytes {
	for _, key := range []string{"GEMINI_API_KEY", "gemini_api_key"} {
		if val := strings.TrimSpace(os.Getenv(key)); val != "" {
			return logging.NewSecretBytes([]byte(val))
		}
	}
	return logging.SecretBytes{}
}

func envOrDefault(key, fallback string) string {
	if val := strings.TrimSpace(os.Getenv(key)); val != "" {
		return val
	}
	return fallback
}

func defaultContractDigest() string {
	sum := sha256.Sum256([]byte(SubjectDecisionEvaluate + "|" + SubjectFastCopyOpen + "|" + SubjectDecisionRecorded))
	return hex.EncodeToString(sum[:8])
}

func (c Config) withDefaults() Config {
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
	if c.DailyQuotaLimit <= 0 {
		c.DailyQuotaLimit = DefaultDailyQuotaLimit
	}
	if c.FallbackPolicy == "" {
		c.FallbackPolicy = FallbackPolicyReject
	}
	if c.Concurrency <= 0 {
		c.Concurrency = DefaultConcurrency
	}
	if c.ConsumerBatchSize <= 0 {
		c.ConsumerBatchSize = DefaultConsumerBatchSize
	}
	if c.FetchTimeout <= 0 {
		c.FetchTimeout = DefaultFetchTimeout
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = DefaultDrainTimeout
	}
	if c.FeatureLookbackMs <= 0 {
		c.FeatureLookbackMs = DefaultFeatureLookbackMs
	}
	if strings.TrimSpace(c.CandleInterval) == "" {
		c.CandleInterval = DefaultCandleInterval
	}
	if c.CandleLimit <= 0 {
		c.CandleLimit = DefaultCandleLimit
	}
	if c.IntelLookbackMs <= 0 {
		c.IntelLookbackMs = DefaultIntelLookbackMs
	}
	if strings.TrimSpace(c.ContractDigest) == "" {
		c.ContractDigest = defaultContractDigest()
	}
	return c
}

// EvalRequest 为 cmd.decision.evaluate 消息载荷。
type EvalRequest struct {
	DecisionID             string          `json:"decision_id,omitempty"`
	SignalID               string          `json:"signal_id"`
	SourceTID              int64           `json:"source_tid,omitempty"`
	LegSeq                 uint32          `json:"leg_seq,omitempty"`
	UserID                 string          `json:"user_id"`
	SubscriptionID         string          `json:"subscription_id"`
	SignalNetwork          string          `json:"signal_network"`
	ExecutionNetwork       string          `json:"execution_network"`
	WhaleAddress           string          `json:"whale_address"`
	Coin                   string          `json:"coin"`
	AssetClass             string          `json:"asset_class,omitempty"`
	Side                   string          `json:"side"`
	SignalAction           string          `json:"signal_action"`
	Crossed                bool            `json:"crossed,omitempty"`
	CurrentPx              decimal.Decimal `json:"current_px"`
	WhalePx                decimal.Decimal `json:"whale_px"`
	WhaleSz                decimal.Decimal `json:"whale_sz"`
	SignalTimeMs           int64           `json:"signal_time_ms"`
	RiskPreference         string          `json:"risk_preference"`
	MaxLeverage            int32           `json:"max_leverage"`
	UserMaxOpenSlippageBps uint32          `json:"user_max_open_slippage_bps"`
	AntiKnifeFloorBps      uint32          `json:"anti_knife_floor_bps,omitempty"`
	Mode                   string          `json:"mode,omitempty"`
	ExperimentRoundID      string          `json:"experiment_round_id,omitempty"`
	DailyQuotaLimit        int64           `json:"daily_quota_limit,omitempty"`
	ConfigDigest           string          `json:"config_digest,omitempty"`
	ObservedOpenEpoch      int64           `json:"observed_open_epoch,omitempty"`
}

// Validate 入口一次性校验评估请求合法性并返回已校验的用户滑点否决上限。
func (r EvalRequest) Validate() (copymath.ValidatedSlippageBps, error) {
	if strings.TrimSpace(r.SignalID) == "" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: empty signal_id", ErrInvalidEvalRequest)
	}
	if strings.TrimSpace(r.UserID) == "" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: empty user_id", ErrInvalidEvalRequest)
	}
	if strings.TrimSpace(r.WhaleAddress) == "" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: empty whale_address", ErrInvalidEvalRequest)
	}
	if strings.TrimSpace(r.Coin) == "" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: empty coin", ErrInvalidEvalRequest)
	}
	if r.SignalTimeMs <= 0 {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: signal_time_ms must be positive", ErrInvalidEvalRequest)
	}
	if r.SignalNetwork != "mainnet" && r.SignalNetwork != "testnet" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: invalid signal_network %q", ErrInvalidEvalRequest, r.SignalNetwork)
	}
	if r.ExecutionNetwork != "" && r.ExecutionNetwork != "mainnet" && r.ExecutionNetwork != "testnet" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: invalid execution_network %q", ErrInvalidEvalRequest, r.ExecutionNetwork)
	}
	if r.Side != "buy" && r.Side != "sell" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: invalid side %q", ErrInvalidEvalRequest, r.Side)
	}
	if r.SignalAction != "open" && r.SignalAction != "add" && r.SignalAction != "flip_open" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: invalid signal_action %q", ErrInvalidEvalRequest, r.SignalAction)
	}
	if r.CurrentPx.LessThanOrEqual(decimal.Zero) {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: current_px must be positive", ErrInvalidEvalRequest)
	}
	if r.RiskPreference != "conservative" && r.RiskPreference != "balanced" && r.RiskPreference != "aggressive" {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: invalid risk_preference %q", ErrInvalidEvalRequest, r.RiskPreference)
	}
	if r.MaxLeverage <= 0 {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: max_leverage must be positive", ErrInvalidEvalRequest)
	}
	userCap, err := copymath.NewValidatedSlippageBps(r.UserMaxOpenSlippageBps)
	if err != nil {
		return copymath.ValidatedSlippageBps{}, fmt.Errorf("%w: %w", ErrInvalidEvalRequest, err)
	}
	return userCap, nil
}

// PromptSkill 表示 decision.prompt_skills 中一条活跃模板。
type PromptSkill struct {
	SkillID            string   `json:"skill_id"`
	SkillDigest        string   `json:"skill_digest"`
	Name               string   `json:"name"`
	Category           string   `json:"category"`
	Priority           int32    `json:"priority"`
	TriggerDSL         []byte   `json:"trigger_dsl"`
	PromptBlockEn      string   `json:"prompt_block_en"`
	CounterExamplesEn  string   `json:"counter_examples_en"`
	IncompatibleSkills []string `json:"incompatible_skills"`
	MaxTokens          int32    `json:"max_tokens"`
}

// PromptCacheEntry 表示 decision.prompt_cache 的一条缓存记录。
type PromptCacheEntry struct {
	PromptHash    string
	ModelName     string
	QuestionsHash string
	ResponseJSON  []byte
	LatencyMs     float64
	CachedAt      time.Time
}

// PromptCacheStore 定义 decision.prompt_cache 访问接口（解耦 sqlcdb）。
type PromptCacheStore interface {
	Get(ctx context.Context, promptHash, modelName, questionsHash string) (PromptCacheEntry, bool, error)
	RecordHit(ctx context.Context, promptHash, modelName, questionsHash string) error
	InsertDoNothing(ctx context.Context, entry PromptCacheEntry) (int64, error)
}

// SkillStore 定义活跃 Prompt Skill 读取接口（解耦 sqlcdb）。
type SkillStore interface {
	ListActiveSkills(ctx context.Context) ([]PromptSkill, error)
}

// QuotaManager 定义 Valkey UTC 日配额操作接口（与 *valkey.Client 签名一致）。
type QuotaManager interface {
	ConsumeQuota(ctx context.Context, userID string, utcNow time.Time, limit int64, cacheHit bool) (valkey.QuotaResult, error)
	RefundQuota(ctx context.Context, userID string, utcNow time.Time) (int64, error)
}

// TradeFeature 表示 PIT 约束下的单条历史成交特征。
type TradeFeature struct {
	Tid           uint64          `json:"tid,omitempty"`
	Coin          string          `json:"coin"`
	Side          string          `json:"side"`
	Dir           string          `json:"dir"`
	Px            decimal.Decimal `json:"px"`
	Sz            decimal.Decimal `json:"sz"`
	NotionalUSD   decimal.Decimal `json:"notional_usd"`
	StartPosition decimal.Decimal `json:"start_position,omitempty"`
	ClosedPnl     decimal.Decimal `json:"closed_pnl"`
	Fee           decimal.Decimal `json:"fee"`
	Crossed       bool            `json:"crossed"`
	FillTimeMs    int64           `json:"fill_time_ms"`
	IngestedAtMs  int64           `json:"ingested_at_ms"`
}

// CandleFeature 表示 PIT 约束下的单根已收盘 K 线特征。
type CandleFeature struct {
	Coin        string          `json:"coin"`
	Interval    string          `json:"interval"`
	OpenTimeMs  int64           `json:"open_time_ms"`
	CloseTimeMs int64           `json:"close_time_ms"`
	Open        decimal.Decimal `json:"open"`
	High        decimal.Decimal `json:"high"`
	Low         decimal.Decimal `json:"low"`
	Close       decimal.Decimal `json:"close"`
	Volume      decimal.Decimal `json:"volume"`
	IsClosed    bool            `json:"is_closed"`
}

// IntelFeature 表示来自 echelonfi.v_intel_media_anonymized 的脱敏情报特征（绝不含原文/标题/URL）。
type IntelFeature struct {
	ItemID                 string   `json:"item_id"`
	Source                 string   `json:"source"`
	SourceCategory         string   `json:"source_category"`
	EventCategory          string   `json:"event_category"`
	ImpactScope            string   `json:"impact_scope"`
	PrimaryAsset           string   `json:"primary_asset"`
	AssetClass             string   `json:"asset_class"`
	SeverityLevel          uint8    `json:"severity_level"`
	SentimentScore         float32  `json:"sentiment_score"`
	AssetTags              []string `json:"asset_tags"`
	PublishedAtMs          int64    `json:"published_at_ms"`
	EffectiveAvailableAtMs int64    `json:"effective_available_at_ms"`
}

// MacroIndexFeature 表示来自 echelonfi.v_intel_macro_indices_pit 的宏观情绪指数。
type MacroIndexFeature struct {
	IndexName              string  `json:"index_name"`
	ValueNum               float64 `json:"value_num"`
	Classification         string  `json:"classification"`
	PublishedAtMs          int64   `json:"published_at_ms"`
	EffectiveAvailableAtMs int64   `json:"effective_available_at_ms"`
}

// FeatureQuery 定义严格带时间上界的 PIT 特征查询参数。
type FeatureQuery struct {
	Network        string
	WhaleAddress   string
	Coin           string
	FromMs         int64
	CutoffMs       int64
	CandleInterval string
	CandleLimit    int
	IntelFromMs    int64
}

// FeatureReader 定义 CH PIT 特征读取接口（零裸 FINAL）。
type FeatureReader interface {
	ReadTraderFills(ctx context.Context, q FeatureQuery) ([]TradeFeature, error)
	ReadClosedCandles(ctx context.Context, q FeatureQuery) ([]CandleFeature, error)
	ReadAnonymizedIntel(ctx context.Context, q FeatureQuery) ([]IntelFeature, error)
	ReadMacroIndices(ctx context.Context, q FeatureQuery) ([]MacroIndexFeature, error)
}

// DecisionLogRecord 精确映射 ClickHouse echelonfi.model_decisions 全部 33 列。
type DecisionLogRecord struct {
	DecisionID            string
	SignalID              string
	UserID                string
	SubscriptionID        string
	Network               string
	Mode                  string
	ExperimentRoundID     string
	AsOfMs                int64
	TraderAddress         string
	Coin                  string
	AssetClass            string
	Side                  string
	SignalAction          string
	RiskPreference        string
	ModelName             string
	AssemblerHash         string
	QuestionsHash         string
	MatchedSkillIDs       []string
	SkillDigests          []string
	PromptHash            string
	FeaturesJSON          string
	AssembledPromptInput  string
	QuestionsJSON         string
	ModelStatus           string
	LatencyMs             float64
	ResponseJSON          string
	ErrorMessage          string
	FollowProbability     *float64
	RiskScore1To5         *uint8
	RawExpectedMultiplier *float64
	MaxOpenSlippageBps    *uint16
	FinalAction           string
	FinalSizeMultiplier   float64
	IsBoosted             uint8
	DecisionBasis         string
	HardVetoReasons       []string
	CreatedAtMs           int64
}

// DecisionLogWriter 定义 CH 决策留痕写入接口。
type DecisionLogWriter interface {
	WriteDecisionLog(ctx context.Context, rec DecisionLogRecord) error
}

// OutboxRecord 描述待写入 ops.msg_outbox 的原子消息记录。
type OutboxRecord struct {
	EventID           string
	StreamName        string
	Subject           string
	ContractDigest    string
	SchemaFingerprint string
	ContentType       string
	HeadersJSON       []byte
	PayloadPB         []byte
}

// OutboxWriter 定义 ops.msg_outbox 写入接口（在 UnitOfWork 事务 ctx 内调用）。
type OutboxWriter interface {
	InsertOutbox(ctx context.Context, rec OutboxRecord) error
}

// GeminiRequest 表示发往 Gemini REST API 的评估请求。
type GeminiRequest struct {
	Prompt        string
	QuestionsJSON string
}

// GeminiResponse 表示 Gemini REST API 的原始及精简返回。
type GeminiResponse struct {
	RawText      string
	ResponseJSON []byte
	LatencyMs    float64
}

// GeminiCaller 定义大模型推理调用接口（便于 HTTP mock 与单测注入）。
type GeminiCaller interface {
	Evaluate(ctx context.Context, req GeminiRequest) (GeminiResponse, error)
}

// OpenDecisionWire 与 copy_engine wireDecisionPayload 契约逐字段对齐。
type OpenDecisionWire struct {
	DecisionID          string `json:"decision_id"`
	Action              string `json:"action"`
	SlippageBand        string `json:"slippage_band"`
	MaxOpenSlippageBps  uint32 `json:"max_open_slippage_bps"`
	PositionSizeFactor  string `json:"position_size_factor,omitempty"`
	DegradedToRuleLayer bool   `json:"degraded_to_rule_layer,omitempty"`
	Reason              string `json:"reason,omitempty"`
}

// OpenCopyOrderEvent 为放行开/加仓后回流 fast.copy.open 的载荷。
type OpenCopyOrderEvent struct {
	DecisionID           string                        `json:"decision_id"`
	SignalID             string                        `json:"signal_id"`
	SourceTID            int64                         `json:"source_tid,omitempty"`
	LegSeq               uint32                        `json:"leg_seq,omitempty"`
	UserID               string                        `json:"user_id"`
	SubscriptionID       string                        `json:"subscription_id"`
	SignalNetwork        string                        `json:"signal_network"`
	ExecutionNetwork     string                        `json:"execution_network"`
	WhaleAddress         string                        `json:"whale_address"`
	Coin                 string                        `json:"coin"`
	Side                 string                        `json:"side"`
	SignalKind           string                        `json:"signal_kind"`
	SignalAction         string                        `json:"signal_action"`
	SignalTimeMs         int64                         `json:"signal_time_ms"`
	WhalePx              decimal.Decimal               `json:"whale_px"`
	WhaleSz              decimal.Decimal               `json:"whale_sz"`
	ObservedOpenEpoch    int64                         `json:"observed_open_epoch"`
	FinalAction          string                        `json:"final_action"`
	SlippageOption       string                        `json:"slippage_option"`
	SlippageBand         string                        `json:"slippage_band"`
	ValidatedSlippageBps copymath.ValidatedSlippageBps `json:"-"`
	MaxOpenSlippageBps   uint32                        `json:"max_open_slippage_bps"`
	SlippageSource       string                        `json:"slippage_source"`
	SizeMultiplier       float64                       `json:"size_multiplier"`
	DegradedToRuleLayer  bool                          `json:"degraded_to_rule_layer"`
	CacheHit             bool                          `json:"cache_hit"`
	ConfigDigest         string                        `json:"config_digest"`
	ContractDigest       string                        `json:"contract_digest,omitempty"`
	DecidedAtMs          int64                         `json:"decided_at_ms"`
	Decision             *OpenDecisionWire             `json:"decision,omitempty"`
}

// DecisionRecordedEvent 为回流 evt.decision.recorded 的精简事件载荷。
type DecisionRecordedEvent struct {
	DecisionID         string  `json:"decision_id"`
	SignalID           string  `json:"signal_id"`
	UserID             string  `json:"user_id"`
	SubscriptionID     string  `json:"subscription_id"`
	Coin               string  `json:"coin"`
	FinalAction        string  `json:"final_action"`
	ModelStatus        string  `json:"model_status"`
	DecisionBasis      string  `json:"decision_basis"`
	CacheHit           bool    `json:"cache_hit"`
	LatencyMs          float64 `json:"latency_ms"`
	SlippageOption     string  `json:"slippage_option"`
	SlippageBand       string  `json:"slippage_band"`
	MaxOpenSlippageBps *uint16 `json:"max_open_slippage_bps,omitempty"`
	SizeMultiplier     float64 `json:"size_multiplier"`
	DecidedAtMs        int64   `json:"decided_at_ms"`
}

// EvalResult 描述单条决策评估的完整结果。
type EvalResult struct {
	DecisionID          string
	SignalID            string
	FinalAction         string
	ModelStatus         string
	DecisionBasis       string
	CacheHit            bool
	QuotaConsumed       bool
	QuotaRefunded       bool
	DegradedToRuleLayer bool
	SlippageOption      string
	SlippageBand        string
	ValidatedSlippage   copymath.ValidatedSlippageBps
	HasSlippage         bool
	SlippageSource      string
	SizeMultiplier      float64
	LatencyMs           float64
	PITFilteredCount    int
	HardVetoReasons     []string
	OutboxPublished     bool
}

// Metrics 定义 decision-worker 暴露的 Prometheus 指标集合。
type Metrics struct {
	EvaluatedTotal   *metrics.Counter
	CacheHitTotal    *metrics.Counter
	CacheMissTotal   *metrics.Counter
	QuotaDeniedTotal *metrics.Counter
	QuotaRefundTotal *metrics.Counter
	GeminiErrorTotal *metrics.Counter
	PITFilteredTotal *metrics.Counter
	ApprovedTotal    *metrics.Counter
	RejectedTotal    *metrics.Counter
	SkillReloadTotal *metrics.Counter
	InFlight         *metrics.Gauge
}

// NewMetrics 在给定注册表上注册 decision-worker 全部指标。
func NewMetrics(reg *metrics.Registry) *Metrics {
	if reg == nil {
		return nil
	}
	return &Metrics{
		EvaluatedTotal:   reg.Counter("echelon_decision_evaluated_total", "决策评估总次数"),
		CacheHitTotal:    reg.Counter("echelon_decision_cache_hit_total", "prompt_cache 命中次数"),
		CacheMissTotal:   reg.Counter("echelon_decision_cache_miss_total", "prompt_cache 未命中次数"),
		QuotaDeniedTotal: reg.Counter("echelon_decision_quota_denied_total", "UTC 日配额耗尽拒单次数"),
		QuotaRefundTotal: reg.Counter("echelon_decision_quota_refund_total", "失败退还配额次数"),
		GeminiErrorTotal: reg.Counter("echelon_decision_gemini_error_total", "Gemini 调用异常次数"),
		PITFilteredTotal: reg.Counter("echelon_decision_pit_filtered_total", "代码层拦截未来时间戳记录次数"),
		ApprovedTotal:    reg.Counter("echelon_decision_approved_total", "放行开/加仓次数"),
		RejectedTotal:    reg.Counter("echelon_decision_rejected_total", "拒单次数"),
		SkillReloadTotal: reg.Counter("echelon_decision_skill_reload_total", "活跃 Skill 热更新成功次数"),
		InFlight:         reg.Gauge("echelon_decision_inflight", "当前在途评估任务数"),
	}
}

// Deps 封装 decision-worker 运行时可装配依赖。
type Deps struct {
	Consumer          mq.PullConsumer
	ConfigConsumer    mq.PullConsumer
	Skills            SkillStore
	Cache             PromptCacheStore
	Quota             QuotaManager
	Features          FeatureReader
	DecisionLogs      DecisionLogWriter
	Outbox            OutboxWriter
	UoW               pg.UnitOfWork
	Gemini            GeminiCaller
	Now               func() time.Time
	Metrics           *Metrics
	SchemaFingerprint string
}
