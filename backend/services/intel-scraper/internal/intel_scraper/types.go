// Package intel_scraper 实现多源情报（RSS/Atom/JSON/宏观指数）并发抓取、
// 规则分类、资产别名提取、热点配置热更新与脱敏事件发布的 L3 Worker。
package intel_scraper

import (
	"context"
	"net/http"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/metrics"
)

const (
	// DefaultNetwork 为情报别名提取默认网络标识。
	DefaultNetwork = "mainnet"
	// DefaultPollInterval 为默认定时抓取周期。
	DefaultPollInterval = 60 * time.Second
	// DefaultConfigReloadInterval 为热更新兜底轮询周期（配合 evt.config.updated 即时刷新）。
	DefaultConfigReloadInterval = 30 * time.Second
	// DefaultConcurrency 为受控并发抓取 worker pool 大小。
	DefaultConcurrency = 4
	// DefaultHTTPTimeout 为单源 HTTP 请求超时。
	DefaultHTTPTimeout = 15 * time.Second
	// DefaultMaxRetries 为单源抓取失败最大重试次数。
	DefaultMaxRetries = 2
	// DefaultRetryBaseDelay 为重试退避初始间隔。
	DefaultRetryBaseDelay = 300 * time.Millisecond
	// DefaultBatchSize 为 CH 批写默认批次阈值。
	DefaultBatchSize = 100
	// DefaultMaxDedupEntries 为内存去重集合容量上限。
	DefaultMaxDedupEntries = 10000
	// DefaultMaxBodyBytes 为单次 HTTP 响应体读取上限（8 MiB）。
	DefaultMaxBodyBytes int64 = 8 * 1024 * 1024

	// StreamCmdWork 与 StreamEvtDomain 对应 JetStream 流名。
	StreamCmdWork   = mq.StreamCmdWork
	StreamEvtDomain = mq.StreamEvtDomain

	// SubjectCmdIntelScrape 为按需触发情报抓取的命令主题。
	SubjectCmdIntelScrape = "cmd.intel.scrape"
	// SubjectEvtConfigUpdated 为配置热更新广播事件主题。
	SubjectEvtConfigUpdated = "evt.config.updated"
	// SubjectEvtIntelIngestedPrefix 为情报入库领域事件主题前缀（evt.intel.ingested.<category>）。
	SubjectEvtIntelIngestedPrefix = "evt.intel.ingested."

	// TableIntelMediaItems 为原文隔离表。
	TableIntelMediaItems = "echelonfi_raw.intel_media_items"
	// TableIntelAssetCategoryEvents 为脱敏展开表。
	TableIntelAssetCategoryEvents = "echelonfi.intel_asset_category_events"
	// TableIntelMacroIndices 为宏观定点指数表。
	TableIntelMacroIndices = "echelonfi.intel_macro_indices"
)

// IntelMediaItemColumns 严格对齐 backend/migrations/clickhouse/20261221100001_init_databases_and_tables.sql。
var IntelMediaItemColumns = []string{
	"item_id",
	"source",
	"source_category",
	"source_item_id",
	"lang",
	"published_at_ms",
	"ingested_at_ms",
	"effective_available_at_ms",
	"pub_lag_ms",
	"is_backfilled",
	"canonical_url",
	"raw_title",
	"raw_summary",
	"title_hash",
	"event_dedup_bucket",
	"event_category",
	"impact_scope",
	"primary_asset",
	"asset_class",
	"severity_level",
	"sentiment_score",
	"asset_tags",
	"classifier_hash",
}

// IntelAssetCategoryEventColumns 严格对齐 CH 脱敏展开表列顺序。
var IntelAssetCategoryEventColumns = []string{
	"item_id",
	"source",
	"asset_symbol",
	"event_category",
	"source_category",
	"asset_class",
	"impact_scope",
	"severity_level",
	"sentiment_score",
	"event_dedup_bucket",
	"published_at_ms",
	"ingested_at_ms",
	"effective_available_at_ms",
	"is_backfilled",
	"classifier_hash",
}

// IntelMacroIndexColumns 严格对齐 CH 宏观指数表列顺序。
var IntelMacroIndexColumns = []string{
	"index_name",
	"value_num",
	"classification",
	"published_at_ms",
	"ingested_at_ms",
	"effective_available_at_ms",
	"is_backfilled",
	"source",
}

// SourceConfig 描述单个情报源注册配置（映射 collector.intel_source_registry）。
type SourceConfig struct {
	SourceKey       string
	Name            string
	SourceCategory  string // global_media | zh_flash | exchange_announcement | macro_index
	Lang            string // en | zh | multi
	SourceURL       string
	PollIntervalSec int
	PubLagMs        int64
	Enabled         bool
	MetaJSON        map[string]any
}

// CategoryTaxonomy 描述风险分类字典配置（映射 collector.intel_category_taxonomy）。
type CategoryTaxonomy struct {
	EventCategory      string
	NameZh             string
	NameEn             string
	DefaultImpactScope string
	DefaultPubLagMs    int64
	RiskWeight         float64
	DefaultSeverity    uint8
	IsActive           bool
}

// AssetAlias 描述资产别名词典项（映射 collector.intel_asset_aliases）。
type AssetAlias struct {
	Network         string
	AliasNormalized string
	AliasRaw        string
	AssetSymbol     string
	AssetClass      string // major | altcoin | HIP-3 | market_wide
	Lang            string // en | zh | ticker
	MatchMode       string // word_boundary | substring | exact
	Priority        int
	IsActive        bool
}

// RuntimeConfig 为原子切换的不可变运行时配置快照。
// 进程内通过 atomic.Pointer[RuntimeConfig] 零锁读取，确保在途请求无撕裂。
type RuntimeConfig struct {
	Network        string
	ConfigDigest   string
	ClassifierHash string
	Sources        []SourceConfig
	Categories     map[string]CategoryTaxonomy
	Aliases        []AssetAlias
	LoadedAt       time.Time
}

// RawEntry 表示从 RSS/Atom/JSON 源解析出的原始条目。
type RawEntry struct {
	SourceItemID   string
	Title          string
	Summary        string
	URL            string
	PublishedAtMs  int64
	IsMacroIndex   bool
	IndexName      string
	IndexValue     float64
	Classification string
}

// MediaItem 对应 echelonfi_raw.intel_media_items 完整行模型。
type MediaItem struct {
	ItemID                 string
	Source                 string
	SourceCategory         string
	SourceItemID           string
	Lang                   string
	PublishedAtMs          int64
	IngestedAtMs           int64
	EffectiveAvailableAtMs int64
	PubLagMs               int64
	IsBackfilled           uint8
	CanonicalURL           string
	RawTitle               string
	RawSummary             string
	TitleHash              string
	EventDedupBucket       string
	EventCategory          string
	ImpactScope            string
	PrimaryAsset           string
	AssetClass             string
	SeverityLevel          uint8
	SentimentScore         float32
	AssetTags              []string
	ClassifierHash         string
}

// AssetCategoryEvent 对应 echelonfi.intel_asset_category_events 脱敏展开行模型（零原文/标题/URL）。
type AssetCategoryEvent struct {
	ItemID                 string
	Source                 string
	AssetSymbol            string
	EventCategory          string
	SourceCategory         string
	AssetClass             string
	ImpactScope            string
	SeverityLevel          uint8
	SentimentScore         float32
	EventDedupBucket       string
	PublishedAtMs          int64
	IngestedAtMs           int64
	EffectiveAvailableAtMs int64
	IsBackfilled           uint8
	ClassifierHash         string
}

// MacroIndexItem 对应 echelonfi.intel_macro_indices 行模型。
type MacroIndexItem struct {
	IndexName              string
	ValueNum               float64
	Classification         string
	PublishedAtMs          int64
	IngestedAtMs           int64
	EffectiveAvailableAtMs int64
	IsBackfilled           uint8
	Source                 string
}

// OutboxEvent 表示待写入 ops.msg_outbox 的领域事件记录。
type OutboxEvent struct {
	EventID           string
	StreamName        string
	Subject           string
	ContractDigest    string
	SchemaFingerprint string
	ContentType       string
	Headers           map[string]string
	PayloadPB         []byte
}

// ScrapeCommand 为 cmd.intel.scrape 命令载荷（可选字段支持全量或指定源触发）。
type ScrapeCommand struct {
	TaskID     string   `json:"task_id,omitempty"`
	SourceKeys []string `json:"source_keys,omitempty"`
	Backfill   bool     `json:"backfill,omitempty"`
}

// ScrapeReport 汇总单轮抓取执行统计。
type ScrapeReport struct {
	SourcesAttempted int
	SourcesSucceeded int
	SourcesFailed    int
	RawFetched       int
	MediaWritten     int
	EventsWritten    int
	MacroWritten     int
	DedupSkipped     int
	OutboxPublished  int
}

// IntelIngestedEvent 为 evt.intel.ingested.<category> 的脱敏事件载荷（不含原文/标题/URL）。
type IntelIngestedEvent struct {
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
	IngestedAtMs           int64    `json:"ingested_at_ms"`
	EffectiveAvailableAtMs int64    `json:"effective_available_at_ms"`
	ClassifierHash         string   `json:"classifier_hash"`
}

// ConfigLoader 定义从 PG 读取情报注册表、分类字典与别名表以及回写健康度的最小契约。
type ConfigLoader interface {
	ListSources(ctx context.Context) ([]SourceConfig, error)
	ListActiveCategories(ctx context.Context) ([]CategoryTaxonomy, error)
	ListActiveAssetAliases(ctx context.Context, network string) ([]AssetAlias, error)
	UpdateSourceHealth(ctx context.Context, sourceKey string, succeeded bool, itemsSynced int64, lastError string) error
}

// MediaWriter 定义向 ClickHouse 显式列名批写情报数据的最小契约。
type MediaWriter interface {
	WriteMediaItems(ctx context.Context, items []MediaItem) error
	WriteAssetCategoryEvents(ctx context.Context, events []AssetCategoryEvent) error
	WriteMacroIndices(ctx context.Context, items []MacroIndexItem) error
}

// OutboxWriter 定义写入 ops.msg_outbox 的可选事务内发布契约。
type OutboxWriter interface {
	InsertOutboxEvent(ctx context.Context, evt OutboxEvent) error
}

// Config 定义 intel-scraper 运行参数。
type Config struct {
	Network              string
	PollInterval         time.Duration
	ConfigReloadInterval time.Duration
	Concurrency          int
	HTTPTimeout          time.Duration
	MaxRetries           int
	RetryBaseDelay       time.Duration
	BatchSize            int
	MaxDedupEntries      int
	MaxBodyBytes         int64
	DrainTimeout         time.Duration
	ContractDigest       string
	ProducerBuildSHA     string
	AllowPrivateHosts    bool
}

func (c Config) withDefaults() Config {
	if c.Network == "" {
		c.Network = DefaultNetwork
	}
	if c.PollInterval <= 0 {
		c.PollInterval = DefaultPollInterval
	}
	if c.ConfigReloadInterval <= 0 {
		c.ConfigReloadInterval = DefaultConfigReloadInterval
	}
	if c.Concurrency <= 0 {
		c.Concurrency = DefaultConcurrency
	}
	if c.HTTPTimeout <= 0 {
		c.HTTPTimeout = DefaultHTTPTimeout
	}
	if c.MaxRetries < 0 {
		c.MaxRetries = DefaultMaxRetries
	}
	if c.RetryBaseDelay <= 0 {
		c.RetryBaseDelay = DefaultRetryBaseDelay
	}
	if c.BatchSize <= 0 {
		c.BatchSize = DefaultBatchSize
	}
	if c.MaxDedupEntries <= 0 {
		c.MaxDedupEntries = DefaultMaxDedupEntries
	}
	if c.MaxBodyBytes <= 0 {
		c.MaxBodyBytes = DefaultMaxBodyBytes
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = 30 * time.Second
	}
	if len(c.ContractDigest) != 16 {
		c.ContractDigest = "0000000000000000"
	}
	return c
}

// Deps 汇总 intel-scraper 外部依赖（零 L6 驱动直引）。
type Deps struct {
	ConfigLoader   ConfigLoader
	MediaWriter    MediaWriter
	OutboxWriter   OutboxWriter
	UnitOfWork     pg.UnitOfWork
	Publisher      mq.Publisher
	CmdConsumer    mq.PullConsumer
	ConfigConsumer mq.PullConsumer
	HTTPClient     *http.Client
	Metrics        *metrics.Registry
	Now            func() time.Time
}
