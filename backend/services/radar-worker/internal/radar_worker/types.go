// Package radar_worker 实现锦鲤筛选、硬性活跃度过滤、反作弊淘汰、
// 有限盈亏比计算、交易风格打标、规则集热更新与结果持久化的 L3 Worker。
package radar_worker

import (
	"context"
	"encoding/json"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/metrics"
	"github.com/shopspring/decimal"
)

const (
	// DefaultNetwork 为默认评估网络标识。
	DefaultNetwork = "mainnet"
	// DefaultLookbackDays 为历史指标计算回溯天数。
	DefaultLookbackDays = 90
	// DefaultRescoreInterval 为定时复算检查周期（仅拉取到期候选，无到期时不触发 CH 查询）。
	DefaultRescoreInterval = 2 * time.Minute
	// DefaultConfigReloadInterval 为配置与规则集热更新兜底轮询周期。
	DefaultConfigReloadInterval = 30 * time.Second
	// DefaultMaxCandidatesPerRun 为单轮最大复算候选数量。
	DefaultMaxCandidatesPerRun = 200
	// DefaultBlindSimConcurrency 为 L4 并发真实盲跟验证默认协程数（匹配 ClickHouse 6GB 配额）。
	DefaultBlindSimConcurrency = 4
	// MaxBlindSimConcurrency 为 L4 并发真实盲跟验证协程数上限。
	MaxBlindSimConcurrency = 16
	// HardMinTrades7d 为不可降级的用户业务红线：近 7 天交易笔数硬下限 20 笔。
	HardMinTrades7d = 20
	// DefaultMaxProfitFactorCap 为有限盈亏比上限，严禁产出 Inf/NaN。
	DefaultMaxProfitFactorCap = 10.0

	// StreamCmdWork 与 StreamEvtDomain 对应 JetStream 流名。
	StreamCmdWork   = mq.StreamCmdWork
	StreamEvtDomain = mq.StreamEvtDomain

	// SubjectCmdRadarRescore 为按需触发锦鲤复算的命令主题。
	SubjectCmdRadarRescore = "cmd.radar.rescore"
	// SubjectEvtConfigUpdated 为配置热更新广播事件主题。
	SubjectEvtConfigUpdated = "evt.config.updated"
	// SubjectEvtRadarScored 为锦鲤复算完成领域事件主题。
	SubjectEvtRadarScored = "evt.radar.scored"

	// RuntimeConfigNamespace 为 ops.runtime_configs 中的命名空间。
	RuntimeConfigNamespace = "radar.runtime"

	// WhaleStatus* 对齐 radar.whales.status CHECK 约束。
	WhaleStatusCandidate   = "candidate"
	WhaleStatusWhitelisted = "whitelisted"
	WhaleStatusDemoted     = "demoted"
	WhaleStatusEliminated  = "eliminated"

	// WhaleTier* 对齐 radar.whales.tier CHECK 约束。
	WhaleTierS          = "S"
	WhaleTierA          = "A"
	WhaleTierB          = "B"
	WhaleTierEliminated = "eliminated"

	// Style* 为 radar.whales.style_tag 业务三分类标签（无 CHECK 约束）。
	StyleAggressive   = "aggressive"
	StyleBalanced     = "balanced"
	StyleConservative = "conservative"

	// CandidateStyle* 严格对齐 PG radar.trader_candidates.style_tag CHECK 约束。
	CandidateStyleTrendSwing        = "trend_swing"
	CandidateStyleBreakoutMomentum  = "breakout_momentum"
	CandidateStyleMeanReversion     = "mean_reversion_swing"
	CandidateStyleMultiAssetRotator = "multi_asset_rotator"
	CandidateStyleSingleSpecialist  = "single_asset_specialist"
	CandidateStyleUnknown           = "unknown"

	// AntiCheat* 严格对齐 PG radar.trader_candidates.anti_cheat_status CHECK 约束。
	AntiCheatPending              = "pending"
	AntiCheatPassed               = "passed"
	AntiCheatRejectedMM           = "rejected_mm"
	AntiCheatRejectedArbHedge     = "rejected_arb_hedge"
	AntiCheatRejectedFloatingLoss = "rejected_floating_loss"
	AntiCheatRejectedLuckySparse  = "rejected_lucky_sparse"
	AntiCheatRejectedInactive     = "rejected_inactive"
	AntiCheatRejectedPriceCov     = "rejected_price_coverage"
	AntiCheatRejectedMediocre     = "rejected_mediocre_noise"

	// FollowDirection* 对齐 radar.whales.follow_direction CHECK 约束。
	FollowDirectionForward = "forward"
	FollowDirectionReverse = "reverse"
	FollowDirectionNone    = "none"

	// QueryTraderFillsDedupSQL 为只读 ClickHouse 参数化去重视图查询（LIMIT 1 BY，零 FINAL）。
	QueryTraderFillsDedupSQL = `SELECT network, trader_address, tid, coin, market_type, side, dir, px, sz, notional_usd, start_position, closed_pnl, fee, crossed, fill_time_ms
FROM echelonfi.v_trader_fills_dedup(network = @network, trader = @trader, from_ms = @from_ms, to_ms = @to_ms)`

	// QueryTraderFundingDedupSQL 为只读 ClickHouse 资金费去重视图查询（LIMIT 1 BY，零 FINAL）。
	QueryTraderFundingDedupSQL = `SELECT network, trader_address, coin, funding_time_ms, usdc_amount, szi, funding_rate
FROM echelonfi.v_trader_funding_payments_dedup(network = @network, trader = @trader, from_ms = @from_ms, to_ms = @to_ms)`

	// QueryTraderSnapshotsDedupSQL 为只读 ClickHouse 持仓快照去重视图查询（LIMIT 1 BY，零 FINAL）。
	QueryTraderSnapshotsDedupSQL = `SELECT network, trader_address, snapshot_time_ms, account_value, effective_account_value, total_ntl_pos, total_margin_used, total_unrealized_pnl, unrealized_pnl_ratio, perp_unrealized_pnl_ratio, perp_net_delta_ratio, spot_perp_hedge_ratio, open_positions_count, max_position_leverage
FROM echelonfi.v_trader_position_snapshots_dedup(network = @network, trader = @trader, from_ms = @from_ms, to_ms = @to_ms)`
)

// PreFilterConfig 定义预筛与活跃度硬门槛参数。
type PreFilterConfig struct {
	MinTrades7d         int     `json:"min_trades_7d"`
	MinClosedTrades     int     `json:"min_closed_trades"`
	MinNotionalUSD90d   float64 `json:"min_notional_usd_90d"`
	MinAccountValueUSDC float64 `json:"min_account_value_usdc"`
}

// AntiCheatThresholds 定义反作弊淘汰阈值。
type AntiCheatThresholds struct {
	MaxSpotPerpHedgeRatio    float64 `json:"max_spot_perp_hedge_ratio"`
	MinAbsNetDeltaForHedge   float64 `json:"min_abs_net_delta_for_hedge"`
	MaxWashFlipRatio         float64 `json:"max_wash_flip_ratio"`
	MaxFundingDominance      float64 `json:"max_funding_dominance"`
	MaxMakerRatioForMM       float64 `json:"max_maker_ratio_for_mm"`
	MaxMartingaleAddRatio    float64 `json:"max_martingale_add_ratio"`
	MaxUnrealizedLossRatio   float64 `json:"max_unrealized_loss_ratio"`
	MinWinRateFloor          float64 `json:"min_win_rate_floor"`
	MaxProfitFactorCap       float64 `json:"max_profit_factor_cap"`
	PriorLossTradesSmoothing float64 `json:"prior_loss_trades_smoothing"`
	MaxOpenToCloseRatio      float64 `json:"max_open_to_close_ratio,omitempty"`
	MaxLossAsymmetryRatio    float64 `json:"max_loss_asymmetry_ratio,omitempty"`
	MinLossesForReliableEdge int     `json:"min_losses_for_reliable_edge,omitempty"`
	RequirePositiveTakerEdge bool    `json:"require_positive_taker_edge,omitempty"`
}

// CopyabilityWeights 定义可跟单综合评分权重。
type CopyabilityWeights struct {
	WinRate      float64 `json:"win_rate"`
	ProfitFactor float64 `json:"profit_factor"`
	Drawdown     float64 `json:"drawdown"`
	Retention    float64 `json:"retention"`
	Expectancy   float64 `json:"expectancy"`
}

// StyleClassifierConfig 定义交易风格（aggressive / balanced / conservative）分类阈值。
type StyleClassifierConfig struct {
	AggressiveLeverageThreshold   float64 `json:"aggressive_leverage_threshold"`
	ConservativeLeverageThreshold float64 `json:"conservative_leverage_threshold"`
	AggressiveDrawdownThreshold   float64 `json:"aggressive_drawdown_threshold"`
	ConservativeDrawdownThreshold float64 `json:"conservative_drawdown_threshold"`
	AggressiveTakerRatioThreshold float64 `json:"aggressive_taker_ratio_threshold"`
}

// FilterRuleset 描述从 radar.filter_rulesets 加载的活跃规则集。
type FilterRuleset struct {
	RulesetHash           string
	Name                  string
	PreFilterConfig       PreFilterConfig
	AntiCheatThresholds   AntiCheatThresholds
	CopyabilityWeights    CopyabilityWeights
	StyleClassifierConfig StyleClassifierConfig
}

// RuntimeConfigOverrides 映射 ops.runtime_configs 中的热更新覆盖参数。
type RuntimeConfigOverrides struct {
	LookbackDays        int `json:"lookback_days,omitempty"`
	RescoreIntervalSec  int `json:"rescore_interval_sec,omitempty"`
	MaxCandidatesPerRun int `json:"max_candidates_per_run,omitempty"`
	Concurrency         int `json:"concurrency,omitempty"`
}

// RuntimeConfig 为原子切换的不可变运行时快照（通过 atomic.Pointer 读写）。
type RuntimeConfig struct {
	Network             string
	ConfigDigest        string
	LookbackDays        int
	RescoreInterval     time.Duration
	MaxCandidatesPerRun int
	Concurrency         int
	Ruleset             FilterRuleset
	LoadedAt            time.Time
}

// TraderFill 描述来自 v_trader_fills_dedup 的单笔成交记录。
type TraderFill struct {
	Network       string
	TraderAddress string
	TID           uint64
	Coin          string
	MarketType    string
	Side          string // B | A
	Dir           string
	Px            float64
	Sz            float64
	NotionalUSD   float64
	StartPosition float64
	ClosedPnL     float64
	Fee           float64
	Crossed       bool // true=Taker, false=Maker
	FillTimeMs    int64
}

// FundingPayment 描述来自 v_trader_funding_payments_dedup 的资金费记录。
type FundingPayment struct {
	Network       string
	TraderAddress string
	Coin          string
	FundingTimeMs int64
	USDCAmount    float64
	Szi           float64
	FundingRate   float64
}

// PositionSnapshot 描述来自 v_trader_position_snapshots_dedup 的持仓快照记录。
type PositionSnapshot struct {
	Network                string
	TraderAddress          string
	SnapshotTimeMs         int64
	AccountValue           float64
	EffectiveAccountValue  float64
	TotalNtlPos            float64
	TotalMarginUsed        float64
	TotalUnrealizedPnL     float64
	UnrealizedPnLRatio     float64
	PerpUnrealizedPnLRatio float64
	PerpNetDeltaRatio      *float64
	SpotPerpHedgeRatio     *float64
	OpenPositionsCount     uint16
	MaxPositionLeverage    uint16
}

// TraderCandidate 描述待复算与待回写的 radar.trader_candidates 记录。
type TraderCandidate struct {
	Network                    string
	Address                    string
	DiscoverySource            string
	FirstSeenMs                int64
	LastSeenMs                 int64
	StreamFillCount24h         int
	StreamActiveMinutes24h     int
	StreamDistinctCoins24h     int
	StreamNotionalUSD24h       decimal.Decimal
	StreamMaxSingleNtlUSD      decimal.Decimal
	StreamTakerRatio           *float64
	PriorityScore              float64
	BackfillStatus             string
	FillsEarliestMs            *int64
	FillsLatestMs              *int64
	FillsCount90d              int
	FillsTruncated             bool
	AntiCheatStatus            string
	AntiCheatReasons           []string
	CopyabilityScore           float64
	NetCopyExpectancy15sRawBps float64
	NetCopyExpectancy15sAllBps float64
	NetCopyExpectancy30sRawBps float64
	NetCopyExpectancy30sAllBps float64
	StyleTag                   string // 仅允许 radar.trader_candidates CHECK 合法值
	RulesetHash                string
	MetricsSnapshot            []byte
}

// WhaleRecord 描述待持久化至 radar.whales 的锦鲤主表记录。
type WhaleRecord struct {
	Network          string
	Address          string
	Source           string
	Status           string // candidate | whitelisted | demoted | eliminated
	Tier             string // S | A | B | eliminated
	FollowDirection  string // forward | reverse | none
	StyleTag         string // aggressive | balanced | conservative
	Score            float64
	CopyabilityScore float64
	AntiCheatStatus  string
	PnL90dUSDC       decimal.Decimal
	WinRate          float64
	RetentionRate60s float64
	MaxDrawdown      float64
	AvgLeverage      float64
	RulesetHash      string
	DemotionReason   string
	MetricsSnapshot  []byte
}

// DailySnapshotRecord 描述 radar.candidate_pool_daily_snapshots 记录。
type DailySnapshotRecord struct {
	SnapshotDate   time.Time
	Network        string
	Address        string
	FirstSeenMs    int64
	BackfillStatus string
	RulesetHash    string
}

// EvaluationResult 汇总单只锦鲤的评估输出（含完整有限数值指标快照）。
type EvaluationResult struct {
	Address               string
	Status                string
	Tier                  string
	FollowDirection       string // forward | reverse | none
	StyleTag              string // aggressive | balanced | conservative
	CandidateStyleTag     string // 映射至 trader_candidates CHECK 枚举
	AntiCheatStatus        string
	AntiCheatReasons       []string
	PrimaryAntiCheatReason string
	DemotionReason         string
	AccountValueUSDC       float64
	ROIPct                 *float64
	FillsTruncated         bool
	Trades7d               int
	Trades90d             int
	ClosedTrades          int
	WinCount              int
	LossCount             int
	RealizedPnL           float64
	FundingNetUSDC        float64
	NetPnL                float64
	TotalFees             float64
	WinRate               float64
	SmoothedWinRate       float64
	ProfitFactor          float64
	ProfitFactorSmoothed  bool
	HasZeroLossSamples    bool
	AvgWinLossRatio       float64
	MaxDrawdown           float64
	AvgLeverage           float64
	TakerRatio            float64
	RetentionRate60s      float64
	WashFlipRatio         float64
	FundingDominanceRatio float64
	MartingaleAddRatio    float64
	Score                 float64
	CopyabilityScore      float64
	NetExpectancy15sBps   float64
	NetExpectancy30sBps   float64
	BlindTested           bool
	HysteresisRetained    bool
	Precision15mChecked   bool
	BlindSummary          BlindSimSummary
	MetricsJSON           []byte
	Whale                 WhaleRecord
	Candidate             TraderCandidate
	Snapshot              DailySnapshotRecord
}

// RescoreCommand 描述 cmd.radar.rescore 命令载荷。
type RescoreCommand struct {
	TaskID    string   `json:"task_id,omitempty"`
	Network   string   `json:"network,omitempty"`
	Addresses []string `json:"addresses,omitempty"`
	AsOfMs    int64    `json:"as_of_ms,omitempty"`
}

// RescoreReport 汇总单轮复算结果。
type RescoreReport struct {
	Evaluated           int
	L3Passed            int
	Precision15mChecked int
	Whitelisted         int
	ForwardKoi          int
	ReverseBeacon       int
	Retained            int
	Demoted             int
	Candidates          int
	Eliminated          int
	Failed              int
	DurationMs          int64
	RulesetHash         string
}

// RadarScoredEvent 为 evt.radar.scored 领域事件载荷。
type RadarScoredEvent struct {
	Network             string `json:"network"`
	RulesetHash         string `json:"ruleset_hash"`
	ConfigDigest        string `json:"config_digest"`
	Evaluated           int    `json:"evaluated"`
	L3Passed            int    `json:"l3_passed"`
	Precision15mChecked int    `json:"precision_15m_checked"`
	Whitelisted         int    `json:"whitelisted"`
	ForwardKoi          int    `json:"forward_koi"`
	ReverseBeacon       int    `json:"reverse_beacon"`
	Retained            int    `json:"retained"`
	Demoted             int    `json:"demoted"`
	Candidates          int    `json:"candidates"`
	Eliminated          int    `json:"eliminated"`
	DurationMs          int64  `json:"duration_ms"`
	ScoredAtMs          int64  `json:"scored_at_ms"`
}

// CandleBar 为多参数历史盲跟模拟使用的 1h K 线精简极值结构。
type CandleBar struct {
	CloseTimeMs int64
	High        float64
	Low         float64
	Close       float64
}

// CHViewReader 定义只读 ClickHouse 去重视图查询契约（严禁裸 FINAL，强制走 LIMIT 1 BY 视图）。
type CHViewReader interface {
	QueryTraderFillsDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]TraderFill, error)
	QueryTraderFundingDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]FundingPayment, error)
	QueryTraderSnapshotsDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]PositionSnapshot, error)
}

// CandleBarReader 为可选接口：用于 RescoreOnce 一次性只读加载 1h K 线供盲跟矩阵裁判使用。
type CandleBarReader interface {
	QueryMarketCandles1hForRadar(ctx context.Context, network string, fromMs, toMs int64) (map[string][]CandleBar, error)
}

// Candle15mReader 为可选接口：用于 L4 15m 精验阶段按币种按需加载 15m 永续 K 线。
type Candle15mReader interface {
	QueryMarketCandles15mForCoins(ctx context.Context, network string, coins []string, fromMs, toMs int64) (map[string][]CandleBar, error)
}

// WhitelistedReader 为可选接口：用于双阈值迟滞保级加载当前在榜地址及其跟单方向。
type WhitelistedReader interface {
	ListWhitelistedDirections(ctx context.Context) (map[string]string, error)
}

// RadarStore 定义 PG 规则集、运行时配置、候选池与锦鲤主表持久化契约。
type RadarStore interface {
	GetActiveFilterRuleset(ctx context.Context) (*FilterRuleset, error)
	GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error)
	ListTraderCandidates(ctx context.Context, network string, limit int) ([]TraderCandidate, error)
	UpsertWhale(ctx context.Context, whale WhaleRecord) error
	UpsertTraderCandidate(ctx context.Context, cand TraderCandidate) error
	InsertCandidatePoolDailySnapshot(ctx context.Context, snap DailySnapshotRecord) error
}

// Config 定义 radar-worker 运行参数。
type Config struct {
	Network              string
	LookbackDays         int
	RescoreInterval      time.Duration
	ConfigReloadInterval time.Duration
	MaxCandidatesPerRun  int
	Concurrency          int
	DrainTimeout         time.Duration
	ContractDigest       string
	ProducerBuildSHA     string
}

func (c Config) withDefaults() Config {
	if c.Network == "" {
		c.Network = DefaultNetwork
	}
	if c.LookbackDays <= 0 {
		c.LookbackDays = DefaultLookbackDays
	}
	if c.RescoreInterval <= 0 {
		c.RescoreInterval = DefaultRescoreInterval
	}
	if c.ConfigReloadInterval <= 0 {
		c.ConfigReloadInterval = DefaultConfigReloadInterval
	}
	if c.MaxCandidatesPerRun <= 0 {
		c.MaxCandidatesPerRun = DefaultMaxCandidatesPerRun
	}
	if c.Concurrency <= 0 {
		c.Concurrency = DefaultBlindSimConcurrency
	} else if c.Concurrency > MaxBlindSimConcurrency {
		c.Concurrency = MaxBlindSimConcurrency
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = 30 * time.Second
	}
	if len(c.ContractDigest) != 16 {
		c.ContractDigest = "0000000000000000"
	}
	return c
}

// Deps 汇总 radar-worker 外部依赖（零 L6 驱动直引）。
type Deps struct {
	CHReader       CHViewReader
	Store          RadarStore
	UnitOfWork     pg.UnitOfWork
	Publisher      mq.Publisher
	CmdConsumer    mq.PullConsumer
	ConfigConsumer mq.PullConsumer
	Metrics        *metrics.Registry
	Now            func() time.Time
}

// MarshalRawJSON 将对象编码为紧凑 JSON（失败返回空对象字节）。
func MarshalRawJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		return []byte("{}")
	}
	return b
}
