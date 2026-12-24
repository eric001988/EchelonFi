package trade_collector

import (
	"context"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
)

const (
	// TaskFunding 为全网合约资金费率水位 task_type（对齐 PG collector.sync_watermarks CHECK）。
	TaskFunding = "hl_funding"
	// TaskTraderFills 为交易者历史成交明细水位 task_type。
	TaskTraderFills = "hl_trader_fills"
	// TaskTraderFunding 为交易者个人资金费收支水位 task_type。
	TaskTraderFunding = "hl_trader_funding"
	// TaskTraderLedger 为交易者非资金费账本事件水位 task_type。
	TaskTraderLedger = "hl_trader_ledger"
	// TaskPositionSnapshots 为交易者持仓与浮亏快照水位 task_type。
	TaskPositionSnapshots = "hl_position_snapshots"

	// FundingRuntimeConfigNamespace 为 ops.runtime_configs 中资金费率同步热调命名空间。
	FundingRuntimeConfigNamespace = "collector.funding.runtime"
	// TradersRuntimeConfigNamespace 为 ops.runtime_configs 中交易者全维度同步热调命名空间。
	TradersRuntimeConfigNamespace = "collector.traders.runtime"
)

// FundingRuntimeConfig 控制全网合约资金费率常驻同步的可热调参数。
type FundingRuntimeConfig struct {
	Enabled         bool
	SyncInterval    time.Duration
	CoinsPerCycle   int
	Concurrency     int
	BackfillDays    int
	WriteBatchRows  int
}

func defaultFundingRuntimeConfig() FundingRuntimeConfig {
	return FundingRuntimeConfig{
		Enabled:        true,
		SyncInterval:   300 * time.Second,
		CoinsPerCycle:  40,
		Concurrency:    4,
		BackfillDays:   180,
		WriteBatchRows: 200,
	}
}

type fundingRuntimeOverrides struct {
	Enabled         *bool `json:"enabled,omitempty"`
	SyncIntervalSec *int  `json:"sync_interval_sec,omitempty"`
	CoinsPerCycle   *int  `json:"coins_per_cycle,omitempty"`
	Concurrency     *int  `json:"concurrency,omitempty"`
	BackfillDays    *int  `json:"backfill_days,omitempty"`
	WriteBatchRows  *int  `json:"write_batch_rows,omitempty"`
}

// TradersRuntimeConfig 控制交易者成交/资金费/账本/持仓快照常驻同步的可热调参数。
type TradersRuntimeConfig struct {
	Enabled             bool
	SyncInterval        time.Duration
	SnapshotInterval    time.Duration
	TradersPerCycle     int
	Concurrency         int
	BackfillDays        int
	DiscoverMinFills24h int
	DiscoverLimit       int
	WriteBatchRows      int
	L2Enabled           bool
	L2Interval          time.Duration
	L2BatchSize         int
	L2Concurrency       int
}

func defaultTradersRuntimeConfig() TradersRuntimeConfig {
	return TradersRuntimeConfig{
		Enabled:             true,
		SyncInterval:        30 * time.Second,
		SnapshotInterval:    300 * time.Second,
		TradersPerCycle:     40,
		Concurrency:         6,
		BackfillDays:        90,
		DiscoverMinFills24h: 5,
		DiscoverLimit:       200,
		WriteBatchRows:      200,
		L2Enabled:           true,
		L2Interval:          20 * time.Second,
		L2BatchSize:         32,
		L2Concurrency:       6,
	}
}

type tradersRuntimeOverrides struct {
	Enabled             *bool `json:"enabled,omitempty"`
	SyncIntervalSec     *int  `json:"sync_interval_sec,omitempty"`
	SnapshotIntervalSec *int  `json:"snapshot_interval_sec,omitempty"`
	TradersPerCycle     *int  `json:"traders_per_cycle,omitempty"`
	Concurrency         *int  `json:"concurrency,omitempty"`
	BackfillDays        *int  `json:"backfill_days,omitempty"`
	DiscoverMinFills24h *int  `json:"discover_min_fills_24h,omitempty"`
	DiscoverLimit       *int  `json:"discover_limit,omitempty"`
	WriteBatchRows      *int  `json:"write_batch_rows,omitempty"`
	L2Enabled           *bool `json:"l2_enabled,omitempty"`
	L2IntervalSec       *int  `json:"l2_interval_sec,omitempty"`
	L2BatchSize         *int  `json:"l2_batch_size,omitempty"`
	L2Concurrency       *int  `json:"l2_concurrency,omitempty"`
}

// ExtendedCHStore 抽象资金费率与交易者 4 张 ClickHouse 表的批量写入及候选发现查询。
type ExtendedCHStore interface {
	WriteFundingRates(ctx context.Context, rows []ch.FundingRateRow) error
	WriteTraderFills(ctx context.Context, rows []ch.TraderFillRow) error
	WriteTraderFundingPayments(ctx context.Context, rows []ch.TraderFundingPaymentRow) error
	WriteTraderLedgerUpdates(ctx context.Context, rows []ch.TraderLedgerUpdateRow) error
	WriteTraderPositionSnapshots(ctx context.Context, rows []ch.TraderPositionSnapshotRow) error
	DiscoverActiveTradersFromSlice(ctx context.Context, network string, fromMs int64, minFills, limit int) ([]ch.DiscoveredTrader, error)
	ListRecentTraderFillAddresses(ctx context.Context, network string, limit int) ([]string, error)
}

// L2ResultInput 封装候选地址 L2 userFees+portfolio 预筛结果回写参数。
type L2ResultInput struct {
	Address          string
	BackfillStatus   string // l2_passed | l2_pruned
	TakerRatio       *float64
	AntiCheatStatus  string
	AntiCheatReasons []string
	MetricsSnapshot  map[string]any
	PriorityScore    float64
}

// TraderRegistryStore 抽象 PG radar 候选池与目标交易者列表读写契约。
type TraderRegistryStore interface {
	ListSyncTargetTraders(ctx context.Context, network string, limit int32) ([]string, error)
	ListCandidatesForL2Check(ctx context.Context, network string, limit int32) ([]string, error)
	MarkCandidateL2Result(ctx context.Context, network string, res L2ResultInput) error
	UpsertDiscoveredCandidate(ctx context.Context, network string, cand ch.DiscoveredTrader, source string) error
	BatchUpsertDiscoveredCandidates(ctx context.Context, network string, cands []DiscoveredCandidateInput) (int, error)
	MarkCandidateBackfilled(ctx context.Context, network, address string, earliestMs, latestMs int64, fillsCount int32) error
}

// DiscoveredCandidateInput 统一抽象实时成交切片、官榜 Leaderboard 与 Vaults 批量入库候选条目。
type DiscoveredCandidateInput struct {
	Address          string
	DiscoverySource  string
	FirstSeenMs      int64
	LastSeenMs       int64
	FillCount24h     int32
	ActiveMinutes24h int32
	DistinctCoins24h int32
	NotionalUSD24h   decimal.Decimal
	MaxSingleNtlUSD  decimal.Decimal
	TakerRatio       *float64
	PriorityScore    float64
}

// ExtendedMarketSource 抽象 Hyperliquid 资金费率、交易者成交/资金费/账本与持仓快照只读拉取契约。
type ExtendedMarketSource interface {
	FundingHistoryPaginated(ctx context.Context, coin string, startMs, endMs int64, maxPages int) ([]hlsdk.FundingHistoryRecord, error)
	UserFillsPaginated(ctx context.Context, user string, startMs, endMs int64, maxFills int) ([]hlsdk.UserFill, error)
	UserFundingPaginated(ctx context.Context, user string, startMs, endMs int64, maxPages int) ([]hlsdk.UserFundingRecord, error)
	UserNonFundingLedgerUpdatesPaginated(ctx context.Context, user string, startMs, endMs int64, maxPages int) ([]hlsdk.UserLedgerUpdate, error)
	FetchPositionSnapshot(ctx context.Context, network, trader string, nowMs int64) (ch.TraderPositionSnapshotRow, error)
	FetchUserFees(ctx context.Context, trader string) (hlsdk.UserFeesResponse, error)
	FetchPortfolio(ctx context.Context, trader string) (hlsdk.PortfolioResponse, error)
}
