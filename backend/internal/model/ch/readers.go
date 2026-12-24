package ch

import (
	"context"
	"fmt"
	"strings"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

// TraderFillRow 为 echelonfi.v_trader_fills_dedup 去重视图读取的成交记录。
type TraderFillRow struct {
	Network           string
	TraderAddress     string
	Tid               uint64
	Oid               uint64
	Coin              string
	MarketType        string
	Dex               string
	Side              string
	Dir               string
	Px                decimal.Decimal
	Sz                decimal.Decimal
	NotionalUSD       decimal.Decimal
	StartPosition     decimal.Decimal
	ClosedPnl         decimal.Decimal
	Fee               decimal.Decimal
	FeeToken          string
	BuilderFee        *decimal.Decimal
	Crossed           uint8
	IsSelfLiquidation uint8
	LiquidatedUser    string
	TwapID            *uint64
	Hash              string
	IsAggregated      uint8
	FillTimeMs        int64
	IngestedAtMs      int64
	Source            string
}

// AnonymizedIntelRow 为 echelonfi.v_intel_media_anonymized DEFINER 脱敏视图的 17 列结构。
type AnonymizedIntelRow struct {
	ItemID                 string
	Source                 string
	SourceCategory         string
	PublishedAtMs          int64
	IngestedAtMs           int64
	EffectiveAvailableAtMs int64
	IsBackfilled           uint8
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

// WhaleStatsWindow 为指定时间窗内通过去重视图聚合的鲸鱼交易统计。
type WhaleStatsWindow struct {
	FillCount        uint64
	BuyCount         uint64
	SellCount        uint64
	TakerCount       uint64
	MakerCount       uint64
	DistinctCoins    uint64
	TotalNotionalUSD decimal.Decimal
	TotalClosedPnl   decimal.Decimal
	TotalFee         decimal.Decimal
	FirstFillMs      int64
	LastFillMs       int64
}

// WhaleFillsPITQuery 定义鲸鱼成交 PIT 去重视图查询条件。
type WhaleFillsPITQuery struct {
	Network       string
	TraderAddress string
	FromMs        int64
	CutoffMs      int64
	Limit         uint32
}

// MarketCandlesPITQuery 定义已收盘 K 线 PIT 去重视图查询条件。
type MarketCandlesPITQuery struct {
	Network  string
	Interval string
	FromMs   int64
	CutoffMs int64
	Coins    []string
	Limit    uint32
}

// AnonymizedIntelPITQuery 定义脱敏情报 PIT 查询条件。
type AnonymizedIntelPITQuery struct {
	FromMs        int64
	CutoffMs      int64
	EventCategory string
	PrimaryAsset  string
	Limit         uint32
}

// DecisionLogsQuery 定义不可变模型决策日志查询条件。
type DecisionLogsQuery struct {
	Mode              string
	ExperimentRoundID string
	UserID            string
	SubscriptionID    string
	TraderAddress     string
	Coin              string
	SignalID          string
	FromMs            int64
	ToMs              int64
	Limit             uint32
}

// AuditEventsQuery 定义操作审计日志查询条件。
type AuditEventsQuery struct {
	UserID           string
	OperationType    string
	TargetEntityType string
	FromMs           int64
	ToMs             int64
	Limit            uint32
}

const queryWhaleFillsPITSQL = `
SELECT
    network,
    trader_address,
    tid,
    oid,
    coin,
    market_type,
    dex,
    side,
    dir,
    px,
    sz,
    notional_usd,
    start_position,
    closed_pnl,
    fee,
    fee_token,
    builder_fee,
    crossed,
    is_self_liquidation,
    liquidated_user,
    twap_id,
    hash,
    is_aggregated,
    fill_time_ms,
    ingested_at_ms,
    source
FROM echelonfi.v_trader_fills_dedup(
    network = @network,
    trader = @trader,
    from_ms = @from_ms,
    to_ms = @cutoff_ms
)
ORDER BY fill_time_ms ASC, tid ASC
LIMIT @limit`

// ReadWhaleFillsPIT 通过 LIMIT 1 BY 去重视图读取截至 cutoffMs 的鲸鱼成交明细（严禁裸 FINAL）。
func (c *Client) ReadWhaleFillsPIT(ctx context.Context, q WhaleFillsPITQuery) (result []TraderFillRow, retErr error) {
	limit := normalizeLimit(q.Limit, 500)
	rows, err := c.conn.Query(ctx, queryWhaleFillsPITSQL,
		clickhouse.Named("network", defaultStr(q.Network, "mainnet")),
		clickhouse.Named("trader", strings.ToLower(strings.TrimSpace(q.TraderAddress))),
		clickhouse.Named("from_ms", q.FromMs),
		clickhouse.Named("cutoff_ms", q.CutoffMs),
		clickhouse.Named("limit", limit),
	)
	if err != nil {
		return nil, fmt.Errorf("query v_trader_fills_dedup: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close v_trader_fills_dedup rows: %w", closeErr)
		}
	}()

	result = make([]TraderFillRow, 0)
	for rows.Next() {
		var item TraderFillRow
		if scanErr := rows.Scan(
			&item.Network,
			&item.TraderAddress,
			&item.Tid,
			&item.Oid,
			&item.Coin,
			&item.MarketType,
			&item.Dex,
			&item.Side,
			&item.Dir,
			&item.Px,
			&item.Sz,
			&item.NotionalUSD,
			&item.StartPosition,
			&item.ClosedPnl,
			&item.Fee,
			&item.FeeToken,
			&item.BuilderFee,
			&item.Crossed,
			&item.IsSelfLiquidation,
			&item.LiquidatedUser,
			&item.TwapID,
			&item.Hash,
			&item.IsAggregated,
			&item.FillTimeMs,
			&item.IngestedAtMs,
			&item.Source,
		); scanErr != nil {
			return nil, fmt.Errorf("scan v_trader_fills_dedup row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate v_trader_fills_dedup rows: %w", iterErr)
	}
	return result, nil
}

const queryMarketCandlesPITSQL = `
SELECT
    network,
    coin,
    interval,
    open_time_ms,
    close_time_ms,
    open,
    high,
    low,
    close,
    volume,
    quote_volume,
    trade_count,
    is_closed,
    ingested_at_ms,
    source
FROM echelonfi.v_candles_dedup(
    network = @network,
    interval = @interval,
    from_ms = @from_ms,
    to_ms = @cutoff_ms,
    coins = @coins
)
ORDER BY close_time_ms ASC, coin ASC
LIMIT @limit`

// ReadMarketCandlesPIT 通过 LIMIT 1 BY 去重视图读取 close_time_ms <= cutoffMs 的已收盘 K 线。
func (c *Client) ReadMarketCandlesPIT(ctx context.Context, q MarketCandlesPITQuery) (result []MarketCandleRow, retErr error) {
	coins := q.Coins
	if coins == nil {
		coins = []string{}
	}
	limit := normalizeLimit(q.Limit, 1000)
	rows, err := c.conn.Query(ctx, queryMarketCandlesPITSQL,
		clickhouse.Named("network", defaultStr(q.Network, "mainnet")),
		clickhouse.Named("interval", q.Interval),
		clickhouse.Named("from_ms", q.FromMs),
		clickhouse.Named("cutoff_ms", q.CutoffMs),
		clickhouse.Named("coins", coins),
		clickhouse.Named("limit", limit),
	)
	if err != nil {
		return nil, fmt.Errorf("query v_candles_dedup: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close v_candles_dedup rows: %w", closeErr)
		}
	}()

	result = make([]MarketCandleRow, 0)
	for rows.Next() {
		var item MarketCandleRow
		if scanErr := rows.Scan(
			&item.Network,
			&item.Coin,
			&item.Interval,
			&item.OpenTimeMs,
			&item.CloseTimeMs,
			&item.Open,
			&item.High,
			&item.Low,
			&item.Close,
			&item.Volume,
			&item.QuoteVolume,
			&item.TradeCount,
			&item.IsClosed,
			&item.IngestedAtMs,
			&item.Source,
		); scanErr != nil {
			return nil, fmt.Errorf("scan v_candles_dedup row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate v_candles_dedup rows: %w", iterErr)
	}
	return result, nil
}

const queryAnonymizedIntelPITSQL = `
SELECT
    item_id,
    source,
    source_category,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled,
    title_hash,
    event_dedup_bucket,
    event_category,
    impact_scope,
    primary_asset,
    asset_class,
    severity_level,
    sentiment_score,
    asset_tags,
    classifier_hash
FROM echelonfi.v_intel_media_anonymized
WHERE published_at_ms >= @from_ms
  AND published_at_ms <= @cutoff_ms
  AND effective_available_at_ms <= @cutoff_ms
  AND (@event_category = '' OR event_category = @event_category)
  AND (@primary_asset = '' OR primary_asset = @primary_asset)
ORDER BY published_at_ms DESC, item_id ASC
LIMIT @limit`

// ReadAnonymizedIntelPIT 通过 DEFINER 脱敏视图读取严格满足 PIT 双时间戳边界的情报记录。
func (c *Client) ReadAnonymizedIntelPIT(ctx context.Context, q AnonymizedIntelPITQuery) (result []AnonymizedIntelRow, retErr error) {
	limit := normalizeLimit(q.Limit, 200)
	rows, err := c.conn.Query(ctx, queryAnonymizedIntelPITSQL,
		clickhouse.Named("from_ms", q.FromMs),
		clickhouse.Named("cutoff_ms", q.CutoffMs),
		clickhouse.Named("event_category", q.EventCategory),
		clickhouse.Named("primary_asset", q.PrimaryAsset),
		clickhouse.Named("limit", limit),
	)
	if err != nil {
		return nil, fmt.Errorf("query v_intel_media_anonymized: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close v_intel_media_anonymized rows: %w", closeErr)
		}
	}()

	result = make([]AnonymizedIntelRow, 0)
	for rows.Next() {
		var item AnonymizedIntelRow
		if scanErr := rows.Scan(
			&item.ItemID,
			&item.Source,
			&item.SourceCategory,
			&item.PublishedAtMs,
			&item.IngestedAtMs,
			&item.EffectiveAvailableAtMs,
			&item.IsBackfilled,
			&item.TitleHash,
			&item.EventDedupBucket,
			&item.EventCategory,
			&item.ImpactScope,
			&item.PrimaryAsset,
			&item.AssetClass,
			&item.SeverityLevel,
			&item.SentimentScore,
			&item.AssetTags,
			&item.ClassifierHash,
		); scanErr != nil {
			return nil, fmt.Errorf("scan v_intel_media_anonymized row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate v_intel_media_anonymized rows: %w", iterErr)
	}
	return result, nil
}

const queryWhaleStatsWindowSQL = `
SELECT
    count() AS fill_count,
    countIf(side = 'B') AS buy_count,
    countIf(side = 'A') AS sell_count,
    countIf(crossed = 1) AS taker_count,
    countIf(crossed = 0) AS maker_count,
    uniqExact(coin) AS distinct_coins,
    coalesce(sum(notional_usd), toDecimal128(0, 6)) AS total_notional_usd,
    coalesce(sum(closed_pnl), toDecimal128(0, 8)) AS total_closed_pnl,
    coalesce(sum(fee), toDecimal128(0, 8)) AS total_fee,
    coalesce(min(fill_time_ms), 0) AS first_fill_ms,
    coalesce(max(fill_time_ms), 0) AS last_fill_ms
FROM echelonfi.v_trader_fills_dedup(
    network = @network,
    trader = @trader,
    from_ms = @from_ms,
    to_ms = @to_ms
)`

// ReadWhaleStatsWindow 基于 LIMIT 1 BY 去重视图聚合鲸鱼在时间窗内的核心统计。
func (c *Client) ReadWhaleStatsWindow(ctx context.Context, network, traderAddress string, fromMs, toMs int64) (WhaleStatsWindow, error) {
	var st WhaleStatsWindow
	row := c.conn.QueryRow(ctx, queryWhaleStatsWindowSQL,
		clickhouse.Named("network", defaultStr(network, "mainnet")),
		clickhouse.Named("trader", strings.ToLower(strings.TrimSpace(traderAddress))),
		clickhouse.Named("from_ms", fromMs),
		clickhouse.Named("to_ms", toMs),
	)
	if err := row.Scan(
		&st.FillCount,
		&st.BuyCount,
		&st.SellCount,
		&st.TakerCount,
		&st.MakerCount,
		&st.DistinctCoins,
		&st.TotalNotionalUSD,
		&st.TotalClosedPnl,
		&st.TotalFee,
		&st.FirstFillMs,
		&st.LastFillMs,
	); err != nil {
		return WhaleStatsWindow{}, fmt.Errorf("query whale stats window: %w", err)
	}
	return st, nil
}

const queryDecisionLogsBySubjectSQL = `
SELECT
    decision_id,
    signal_id,
    user_id,
    subscription_id,
    network,
    mode,
    experiment_round_id,
    as_of_ms,
    trader_address,
    coin,
    asset_class,
    side,
    signal_action,
    risk_preference,
    model_name,
    assembler_hash,
    questions_hash,
    matched_skill_ids,
    skill_digests,
    prompt_hash,
    features_json,
    assembled_prompt_input,
    questions_json,
    model_status,
    latency_ms,
    response_json,
    error_message,
    follow_probability,
    risk_score_1_to_5,
    raw_expected_multiplier,
    max_open_slippage_bps,
    final_action,
    final_size_multiplier,
    is_boosted,
    decision_basis,
    hard_veto_reasons,
    created_at_ms
FROM echelonfi.model_decisions
WHERE mode = @mode
  AND as_of_ms >= @from_ms
  AND as_of_ms <= @to_ms
  AND (@round_id = '' OR experiment_round_id = @round_id)
  AND (@user_id = '' OR user_id = @user_id)
  AND (@subscription_id = '' OR subscription_id = @subscription_id)
  AND (@trader_address = '' OR trader_address = @trader_address)
  AND (@coin = '' OR coin = @coin)
  AND (@signal_id = '' OR signal_id = @signal_id)
ORDER BY as_of_ms DESC, decision_id ASC
LIMIT @limit`

// ReadDecisionLogsBySubject 按模式、时间窗与主体筛选条件读取不可变决策日志（MergeTree 无 FINAL）。
func (c *Client) ReadDecisionLogsBySubject(ctx context.Context, q DecisionLogsQuery) (result []DecisionLogRow, retErr error) {
	limit := normalizeLimit(q.Limit, 200)
	rows, err := c.conn.Query(ctx, queryDecisionLogsBySubjectSQL,
		clickhouse.Named("mode", defaultStr(q.Mode, "live")),
		clickhouse.Named("from_ms", q.FromMs),
		clickhouse.Named("to_ms", q.ToMs),
		clickhouse.Named("round_id", q.ExperimentRoundID),
		clickhouse.Named("user_id", q.UserID),
		clickhouse.Named("subscription_id", q.SubscriptionID),
		clickhouse.Named("trader_address", strings.ToLower(strings.TrimSpace(q.TraderAddress))),
		clickhouse.Named("coin", q.Coin),
		clickhouse.Named("signal_id", q.SignalID),
		clickhouse.Named("limit", limit),
	)
	if err != nil {
		return nil, fmt.Errorf("query model_decisions by subject: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close model_decisions rows: %w", closeErr)
		}
	}()

	result = make([]DecisionLogRow, 0)
	for rows.Next() {
		var item DecisionLogRow
		if scanErr := rows.Scan(
			&item.DecisionID,
			&item.SignalID,
			&item.UserID,
			&item.SubscriptionID,
			&item.Network,
			&item.Mode,
			&item.ExperimentRoundID,
			&item.AsOfMs,
			&item.TraderAddress,
			&item.Coin,
			&item.AssetClass,
			&item.Side,
			&item.SignalAction,
			&item.RiskPreference,
			&item.ModelName,
			&item.AssemblerHash,
			&item.QuestionsHash,
			&item.MatchedSkillIDs,
			&item.SkillDigests,
			&item.PromptHash,
			&item.FeaturesJSON,
			&item.AssembledPromptInput,
			&item.QuestionsJSON,
			&item.ModelStatus,
			&item.LatencyMs,
			&item.ResponseJSON,
			&item.ErrorMessage,
			&item.FollowProbability,
			&item.RiskScore1To5,
			&item.RawExpectedMultiplier,
			&item.MaxOpenSlippageBps,
			&item.FinalAction,
			&item.FinalSizeMultiplier,
			&item.IsBoosted,
			&item.DecisionBasis,
			&item.HardVetoReasons,
			&item.CreatedAtMs,
		); scanErr != nil {
			return nil, fmt.Errorf("scan model_decisions row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate model_decisions rows: %w", iterErr)
	}
	return result, nil
}

const queryAuditEventsRecentSQL = `
SELECT
    event_id,
    user_id,
    copy_account_address,
    subscription_id,
    network,
    operation_type,
    target_entity_type,
    target_entity_id,
    before_state_json,
    after_state_json,
    context_json,
    actor_source,
    event_time_ms,
    ingested_at_ms
FROM echelonfi.user_operation_logs
WHERE event_time_ms >= @from_ms
  AND event_time_ms <= @to_ms
  AND (@user_id = '' OR user_id = @user_id)
  AND (@operation_type = '' OR operation_type = @operation_type)
  AND (@target_entity_type = '' OR target_entity_type = @target_entity_type)
ORDER BY event_time_ms DESC, event_id ASC
LIMIT @limit`

// ReadAuditEventsRecent 按时间窗与可选条件读取最近操作审计日志（MergeTree 无 FINAL）。
func (c *Client) ReadAuditEventsRecent(ctx context.Context, q AuditEventsQuery) (result []AuditEventRow, retErr error) {
	limit := normalizeLimit(q.Limit, 200)
	rows, err := c.conn.Query(ctx, queryAuditEventsRecentSQL,
		clickhouse.Named("from_ms", q.FromMs),
		clickhouse.Named("to_ms", q.ToMs),
		clickhouse.Named("user_id", q.UserID),
		clickhouse.Named("operation_type", q.OperationType),
		clickhouse.Named("target_entity_type", q.TargetEntityType),
		clickhouse.Named("limit", limit),
	)
	if err != nil {
		return nil, fmt.Errorf("query user_operation_logs recent: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close user_operation_logs rows: %w", closeErr)
		}
	}()

	result = make([]AuditEventRow, 0)
	for rows.Next() {
		var (
			eventID uuid.UUID
			item    AuditEventRow
		)
		if scanErr := rows.Scan(
			&eventID,
			&item.UserID,
			&item.CopyAccountAddress,
			&item.SubscriptionID,
			&item.Network,
			&item.OperationType,
			&item.TargetEntityType,
			&item.TargetEntityID,
			&item.BeforeStateJSON,
			&item.AfterStateJSON,
			&item.ContextJSON,
			&item.ActorSource,
			&item.EventTimeMs,
			&item.IngestedAtMs,
		); scanErr != nil {
			return nil, fmt.Errorf("scan user_operation_logs row: %w", scanErr)
		}
		item.EventID = eventID.String()
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate user_operation_logs rows: %w", iterErr)
	}
	return result, nil
}

// DiscoveredTrader 描述从全网实时成交切片漏斗中发现的活跃交易者统计。
type DiscoveredTrader struct {
	Address          string
	FirstSeenMs      int64
	LastSeenMs       int64
	FillCount        uint64
	ActiveMinutes    uint64
	DistinctCoins    uint64
	TotalNotionalUSD decimal.Decimal
	MaxSingleNtlUSD  decimal.Decimal
	TakerRatio       float64
}

const queryDiscoverActiveTradersSQL = `
SELECT
    addr,
    min(fill_time_ms) AS first_seen_ms,
    max(fill_time_ms) AS last_seen_ms,
    count() AS fill_cnt,
    uniq(intDiv(fill_time_ms, 60000)) AS active_mins,
    uniq(coin) AS distinct_coins,
    sum(notional_usd) AS total_ntl,
    max(notional_usd) AS max_ntl,
    if(count() > 0, countIf(is_taker = 1) / count(), 0) AS taker_ratio
FROM (
    SELECT taker_address AS addr, coin, notional_usd, fill_time_ms, 1 AS is_taker
    FROM echelonfi.market_trades_slice
    WHERE network = @network
      AND fill_time_ms >= @from_ms
      AND length(taker_address) = 42
      AND taker_address != '0x0000000000000000000000000000000000000000'
    UNION ALL
    SELECT maker_address AS addr, coin, notional_usd, fill_time_ms, 0 AS is_taker
    FROM echelonfi.market_trades_slice
    WHERE network = @network
      AND fill_time_ms >= @from_ms
      AND length(maker_address) = 42
      AND maker_address != '0x0000000000000000000000000000000000000000'
)
GROUP BY addr
HAVING fill_cnt >= @min_fills
   AND taker_ratio >= 0.15
   AND total_ntl <= 500000000
ORDER BY active_mins DESC, total_ntl DESC, fill_cnt DESC
LIMIT @limit
SETTINGS max_bytes_before_external_group_by = 100000000, max_threads = 2`

// DiscoverActiveTradersFromSlice 从 market_trades_slice 近窗口内发现活跃真实交易者（零 FINAL，按时间裁剪）。
func (c *Client) DiscoverActiveTradersFromSlice(
	ctx context.Context,
	network string,
	fromMs int64,
	minFills, limit int,
) (result []DiscoveredTrader, retErr error) {
	if minFills < 1 {
		minFills = 5
	}
	if limit <= 0 {
		limit = 200
	}
	rows, err := c.conn.Query(ctx, queryDiscoverActiveTradersSQL,
		clickhouse.Named("network", defaultStr(network, "mainnet")),
		clickhouse.Named("from_ms", fromMs),
		clickhouse.Named("min_fills", uint64(minFills)), //nolint:gosec // >= 1
		clickhouse.Named("limit", uint32(limit)),        //nolint:gosec // 限制范围合理
	)
	if err != nil {
		return nil, fmt.Errorf("discover active traders from slice: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close discover active traders rows: %w", closeErr)
		}
	}()
	result = make([]DiscoveredTrader, 0)
	for rows.Next() {
		var item DiscoveredTrader
		if scanErr := rows.Scan(
			&item.Address,
			&item.FirstSeenMs,
			&item.LastSeenMs,
			&item.FillCount,
			&item.ActiveMinutes,
			&item.DistinctCoins,
			&item.TotalNotionalUSD,
			&item.MaxSingleNtlUSD,
			&item.TakerRatio,
		); scanErr != nil {
			return nil, fmt.Errorf("scan discovered trader: %w", scanErr)
		}
		item.Address = strings.ToLower(item.Address)
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate discovered traders: %w", iterErr)
	}
	return result, nil
}

const queryRecentTraderFillAddressesSQL = `
SELECT trader_address
FROM echelonfi.trader_fills
WHERE network = @network
GROUP BY trader_address
ORDER BY max(fill_time_ms) DESC
LIMIT @limit`

// ListRecentTraderFillAddresses 读取 trader_fills 中最近活跃的交易者地址列表，用于持续续更存量数据。
func (c *Client) ListRecentTraderFillAddresses(ctx context.Context, network string, limit int) (result []string, retErr error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := c.conn.Query(ctx, queryRecentTraderFillAddressesSQL,
		clickhouse.Named("network", defaultStr(network, "mainnet")),
		clickhouse.Named("limit", uint32(limit)), //nolint:gosec // 限制范围合理
	)
	if err != nil {
		return nil, fmt.Errorf("list recent trader fill addresses: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close recent trader addresses rows: %w", closeErr)
		}
	}()
	result = make([]string, 0)
	for rows.Next() {
		var addr string
		if scanErr := rows.Scan(&addr); scanErr != nil {
			return nil, fmt.Errorf("scan recent trader address: %w", scanErr)
		}
		if lower := strings.ToLower(strings.TrimSpace(addr)); lower != "" {
			result = append(result, lower)
		}
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate recent trader addresses: %w", iterErr)
	}
	return result, nil
}

func normalizeLimit(limit, fallback uint32) uint32 {
	if limit == 0 {
		return fallback
	}
	return limit
}

const queryMacroIndicesByNamePITSQL = `
SELECT
    index_name,
    value_num,
    classification,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled,
    source
FROM echelonfi.v_intel_macro_indices_pit(
    index_name = @index_name,
    from_ms = @from_ms,
    cutoff_ms = @cutoff_ms
)
ORDER BY published_at_ms DESC, index_name ASC
LIMIT @limit`

const queryAllMacroIndicesPITSQL = `
SELECT
    index_name,
    value_num,
    classification,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled,
    source
FROM (
    SELECT
        index_name,
        value_num,
        classification,
        published_at_ms,
        ingested_at_ms,
        effective_available_at_ms,
        is_backfilled,
        source
    FROM echelonfi.intel_macro_indices
    WHERE published_at_ms >= @from_ms
      AND published_at_ms <= @cutoff_ms
      AND effective_available_at_ms <= @cutoff_ms
    ORDER BY index_name, published_at_ms, ingested_at_ms DESC
    LIMIT 1 BY index_name, published_at_ms
)
ORDER BY published_at_ms DESC, index_name ASC
LIMIT @limit`

// ReadMacroIndicesPIT 读取严格满足双时间戳 PIT 边界的宏观指数（indexName 非空时走 v_intel_macro_indices_pit，为空时使用 LIMIT 1 BY 查全部指数，零裸 FINAL）。
func (c *Client) ReadMacroIndicesPIT(ctx context.Context, indexName string, fromMs, cutoffMs int64, limit uint32) (result []IntelMacroIndexRow, retErr error) {
	limit = normalizeLimit(limit, 200)
	trimmed := strings.TrimSpace(indexName)
	var (
		rows interface {
			Next() bool
			Scan(dest ...any) error
			Err() error
			Close() error
		}
		err error
	)
	if trimmed != "" {
		rows, err = c.conn.Query(ctx, queryMacroIndicesByNamePITSQL,
			clickhouse.Named("index_name", trimmed),
			clickhouse.Named("from_ms", fromMs),
			clickhouse.Named("cutoff_ms", cutoffMs),
			clickhouse.Named("limit", limit),
		)
	} else {
		rows, err = c.conn.Query(ctx, queryAllMacroIndicesPITSQL,
			clickhouse.Named("from_ms", fromMs),
			clickhouse.Named("cutoff_ms", cutoffMs),
			clickhouse.Named("limit", limit),
		)
	}
	if err != nil {
		return nil, fmt.Errorf("query macro indices pit: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close macro indices rows: %w", closeErr)
		}
	}()

	result = make([]IntelMacroIndexRow, 0)
	for rows.Next() {
		var item IntelMacroIndexRow
		if scanErr := rows.Scan(
			&item.IndexName,
			&item.ValueNum,
			&item.Classification,
			&item.PublishedAtMs,
			&item.IngestedAtMs,
			&item.EffectiveAvailableAtMs,
			&item.IsBackfilled,
			&item.Source,
		); scanErr != nil {
			return nil, fmt.Errorf("scan macro index row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate macro index rows: %w", iterErr)
	}
	return result, nil
}

const queryIntelAssetCategoryEventsPITSQL = `
SELECT
    item_id,
    source,
    asset_symbol,
    event_category,
    source_category,
    asset_class,
    impact_scope,
    severity_level,
    sentiment_score,
    event_dedup_bucket,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled,
    classifier_hash
FROM echelonfi.intel_asset_category_events
WHERE published_at_ms >= @from_ms
  AND published_at_ms <= @cutoff_ms
  AND effective_available_at_ms <= @cutoff_ms
  AND (@asset_symbol = '' OR asset_symbol = @asset_symbol)
  AND (@event_category = '' OR event_category = @event_category)
ORDER BY published_at_ms DESC, item_id ASC
LIMIT @limit`

// ReadIntelAssetCategoryEventsPIT 按双时间戳 PIT 边界读取脱敏资产事件展开表（MergeTree 无 FINAL）。
func (c *Client) ReadIntelAssetCategoryEventsPIT(ctx context.Context, assetSymbol, eventCategory string, fromMs, cutoffMs int64, limit uint32) (result []IntelAssetCategoryEventRow, retErr error) {
	limit = normalizeLimit(limit, 200)
	rows, err := c.conn.Query(ctx, queryIntelAssetCategoryEventsPITSQL,
		clickhouse.Named("from_ms", fromMs),
		clickhouse.Named("cutoff_ms", cutoffMs),
		clickhouse.Named("asset_symbol", strings.TrimSpace(assetSymbol)),
		clickhouse.Named("event_category", strings.TrimSpace(eventCategory)),
		clickhouse.Named("limit", limit),
	)
	if err != nil {
		return nil, fmt.Errorf("query intel_asset_category_events pit: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close intel_asset_category_events rows: %w", closeErr)
		}
	}()

	result = make([]IntelAssetCategoryEventRow, 0)
	for rows.Next() {
		var item IntelAssetCategoryEventRow
		if scanErr := rows.Scan(
			&item.ItemID,
			&item.Source,
			&item.AssetSymbol,
			&item.EventCategory,
			&item.SourceCategory,
			&item.AssetClass,
			&item.ImpactScope,
			&item.SeverityLevel,
			&item.SentimentScore,
			&item.EventDedupBucket,
			&item.PublishedAtMs,
			&item.IngestedAtMs,
			&item.EffectiveAvailableAtMs,
			&item.IsBackfilled,
			&item.ClassifierHash,
		); scanErr != nil {
			return nil, fmt.Errorf("scan intel_asset_category_events row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate intel_asset_category_events rows: %w", iterErr)
	}
	return result, nil
}

const queryModelDecisionByIDSQL = `
SELECT
    decision_id,
    signal_id,
    user_id,
    subscription_id,
    network,
    mode,
    experiment_round_id,
    as_of_ms,
    trader_address,
    coin,
    asset_class,
    side,
    signal_action,
    risk_preference,
    model_name,
    assembler_hash,
    questions_hash,
    matched_skill_ids,
    skill_digests,
    prompt_hash,
    features_json,
    assembled_prompt_input,
    questions_json,
    model_status,
    latency_ms,
    response_json,
    error_message,
    follow_probability,
    risk_score_1_to_5,
    raw_expected_multiplier,
    max_open_slippage_bps,
    final_action,
    final_size_multiplier,
    is_boosted,
    decision_basis,
    hard_veto_reasons,
    created_at_ms
FROM echelonfi.model_decisions
WHERE decision_id = @decision_id
LIMIT 1`

// ReadModelDecisionByID 按 decision_id 精确点查不可变模型决策记录（MergeTree 无 FINAL）。
func (c *Client) ReadModelDecisionByID(ctx context.Context, decisionID string) (out DecisionLogRow, found bool, retErr error) {
	rows, err := c.conn.Query(ctx, queryModelDecisionByIDSQL, clickhouse.Named("decision_id", strings.TrimSpace(decisionID)))
	if err != nil {
		return DecisionLogRow{}, false, fmt.Errorf("query model_decisions by id: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close model_decisions by id rows: %w", closeErr)
		}
	}()
	if !rows.Next() {
		if iterErr := rows.Err(); iterErr != nil {
			return DecisionLogRow{}, false, fmt.Errorf("iterate model_decisions by id: %w", iterErr)
		}
		return DecisionLogRow{}, false, nil
	}
	var item DecisionLogRow
	if scanErr := rows.Scan(
		&item.DecisionID,
		&item.SignalID,
		&item.UserID,
		&item.SubscriptionID,
		&item.Network,
		&item.Mode,
		&item.ExperimentRoundID,
		&item.AsOfMs,
		&item.TraderAddress,
		&item.Coin,
		&item.AssetClass,
		&item.Side,
		&item.SignalAction,
		&item.RiskPreference,
		&item.ModelName,
		&item.AssemblerHash,
		&item.QuestionsHash,
		&item.MatchedSkillIDs,
		&item.SkillDigests,
		&item.PromptHash,
		&item.FeaturesJSON,
		&item.AssembledPromptInput,
		&item.QuestionsJSON,
		&item.ModelStatus,
		&item.LatencyMs,
		&item.ResponseJSON,
		&item.ErrorMessage,
		&item.FollowProbability,
		&item.RiskScore1To5,
		&item.RawExpectedMultiplier,
		&item.MaxOpenSlippageBps,
		&item.FinalAction,
		&item.FinalSizeMultiplier,
		&item.IsBoosted,
		&item.DecisionBasis,
		&item.HardVetoReasons,
		&item.CreatedAtMs,
	); scanErr != nil {
		return DecisionLogRow{}, false, fmt.Errorf("scan model_decisions by id row: %w", scanErr)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return DecisionLogRow{}, false, fmt.Errorf("iterate model_decisions by id: %w", iterErr)
	}
	return item, true, nil
}

const queryTraderFundingDedupSQL = `
SELECT
    network,
    trader_address,
    coin,
    funding_time_ms,
    usdc_amount,
    szi,
    funding_rate,
    n_samples,
    ingested_at_ms,
    source
FROM echelonfi.v_trader_funding_payments_dedup(
    network = @network,
    trader = @trader,
    from_ms = @from_ms,
    to_ms = @to_ms
)
ORDER BY funding_time_ms ASC, coin ASC`

// QueryTraderFundingDedup 通过 LIMIT 1 BY 去重视图读取交易者资金费收支记录（零裸 FINAL）。
func (c *Client) QueryTraderFundingDedup(ctx context.Context, network, trader string, fromMs, toMs int64) (result []TraderFundingPaymentRow, retErr error) {
	rows, err := c.conn.Query(ctx, queryTraderFundingDedupSQL,
		clickhouse.Named("network", defaultStr(network, "mainnet")),
		clickhouse.Named("trader", strings.ToLower(strings.TrimSpace(trader))),
		clickhouse.Named("from_ms", fromMs),
		clickhouse.Named("to_ms", toMs),
	)
	if err != nil {
		return nil, fmt.Errorf("query v_trader_funding_payments_dedup: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close v_trader_funding_payments_dedup rows: %w", closeErr)
		}
	}()

	result = make([]TraderFundingPaymentRow, 0)
	for rows.Next() {
		var item TraderFundingPaymentRow
		if scanErr := rows.Scan(
			&item.Network,
			&item.TraderAddress,
			&item.Coin,
			&item.FundingTimeMs,
			&item.USDCAmount,
			&item.Szi,
			&item.FundingRate,
			&item.NSamples,
			&item.IngestedAtMs,
			&item.Source,
		); scanErr != nil {
			return nil, fmt.Errorf("scan v_trader_funding_payments_dedup row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate v_trader_funding_payments_dedup rows: %w", iterErr)
	}
	return result, nil
}

const queryTraderSnapshotsDedupSQL = `
SELECT
    network,
    trader_address,
    snapshot_time_ms,
    ingested_at_ms,
    account_abstraction,
    account_value,
    spot_usdc_usd,
    spot_usdc_hold_usd,
    spot_usdc_available_usd,
    effective_account_value,
    total_ntl_pos,
    total_raw_usd,
    total_margin_used,
    cross_maintenance_margin_used,
    withdrawable,
    total_unrealized_pnl,
    unrealized_pnl_ratio,
    perp_unrealized_pnl_ratio,
    perp_net_delta_ratio,
    spot_non_usdc_ntl_usd,
    spot_perp_hedge_ratio,
    open_positions_count,
    max_position_leverage,
    positions_json,
    source
FROM echelonfi.v_trader_position_snapshots_dedup(
    network = @network,
    trader = @trader,
    from_ms = @from_ms,
    to_ms = @to_ms
)
ORDER BY snapshot_time_ms ASC
SETTINGS max_bytes_before_external_group_by = 268435456, max_bytes_before_external_sort = 268435456, max_threads = 2`

// QueryTraderSnapshotsDedup 通过 LIMIT 1 BY 去重视图读取交易者持仓快照记录（零裸 FINAL）。
func (c *Client) QueryTraderSnapshotsDedup(ctx context.Context, network, trader string, fromMs, toMs int64) (result []TraderPositionSnapshotRow, retErr error) {
	rows, err := c.conn.Query(ctx, queryTraderSnapshotsDedupSQL,
		clickhouse.Named("network", defaultStr(network, "mainnet")),
		clickhouse.Named("trader", strings.ToLower(strings.TrimSpace(trader))),
		clickhouse.Named("from_ms", fromMs),
		clickhouse.Named("to_ms", toMs),
	)
	if err != nil {
		return nil, fmt.Errorf("query v_trader_position_snapshots_dedup: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close v_trader_position_snapshots_dedup rows: %w", closeErr)
		}
	}()

	result = make([]TraderPositionSnapshotRow, 0)
	for rows.Next() {
		var item TraderPositionSnapshotRow
		if scanErr := rows.Scan(
			&item.Network,
			&item.TraderAddress,
			&item.SnapshotTimeMs,
			&item.IngestedAtMs,
			&item.AccountAbstraction,
			&item.AccountValue,
			&item.SpotUSDCUSD,
			&item.SpotUSDCHoldUSD,
			&item.SpotUSDCAvailableUSD,
			&item.EffectiveAccountValue,
			&item.TotalNtlPos,
			&item.TotalRawUSD,
			&item.TotalMarginUsed,
			&item.CrossMaintenanceMarginUsed,
			&item.Withdrawable,
			&item.TotalUnrealizedPnl,
			&item.UnrealizedPnlRatio,
			&item.PerpUnrealizedPnlRatio,
			&item.PerpNetDeltaRatio,
			&item.SpotNonUSDCNtlUSD,
			&item.SpotPerpHedgeRatio,
			&item.OpenPositionsCount,
			&item.MaxPositionLeverage,
			&item.PositionsJSON,
			&item.Source,
		); scanErr != nil {
			return nil, fmt.Errorf("scan v_trader_position_snapshots_dedup row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate v_trader_position_snapshots_dedup rows: %w", iterErr)
	}
	return result, nil
}

// RadarCandleBar 为雷达多参数盲跟模拟使用的 1h K 线极值与收盘精简结构。
type RadarCandleBar struct {
	Coin        string
	CloseTimeMs int64
	High        float64
	Low         float64
	Close       float64
}

const queryMarketCandles1hForRadarSQL = `
SELECT
    coin,
    close_time_ms,
    toFloat64(high),
    toFloat64(low),
    toFloat64(close)
FROM (
    SELECT coin, close_time_ms, high, low, close
    FROM echelonfi.candles
    WHERE network = @network
      AND interval = '1h'
      AND is_closed = 1
      AND open_time_ms >= @from_ms - 3600000
      AND open_time_ms <= @to_ms
      AND close_time_ms >= @from_ms
      AND close_time_ms <= @to_ms
      AND NOT startsWith(coin, '@')
      AND NOT startsWith(coin, '#')
    ORDER BY network, coin, interval, open_time_ms, ingested_at_ms DESC
    LIMIT 1 BY network, coin, interval, open_time_ms
)
ORDER BY coin ASC, close_time_ms ASC
SETTINGS max_bytes_before_external_group_by = 100000000, max_threads = 2`

// QueryMarketCandles1hForRadar 一次性只读加载指定时间窗内的去重 1h 永续 K 线（零裸 FINAL）。
func (c *Client) QueryMarketCandles1hForRadar(ctx context.Context, network string, fromMs, toMs int64) (result []RadarCandleBar, retErr error) {
	rows, err := c.conn.Query(ctx, queryMarketCandles1hForRadarSQL,
		clickhouse.Named("network", defaultStr(network, "mainnet")),
		clickhouse.Named("from_ms", fromMs),
		clickhouse.Named("to_ms", toMs),
	)
	if err != nil {
		return nil, fmt.Errorf("query market candles 1h for radar: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close market candles 1h for radar rows: %w", closeErr)
		}
	}()

	result = make([]RadarCandleBar, 0, 16384)
	for rows.Next() {
		var item RadarCandleBar
		if scanErr := rows.Scan(
			&item.Coin,
			&item.CloseTimeMs,
			&item.High,
			&item.Low,
			&item.Close,
		); scanErr != nil {
			return nil, fmt.Errorf("scan market candles 1h for radar row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate market candles 1h for radar rows: %w", iterErr)
	}
	return result, nil
}

const queryMarketCandles15mForCoinsSQL = `
SELECT
    coin,
    close_time_ms,
    toFloat64(high),
    toFloat64(low),
    toFloat64(close)
FROM (
    SELECT coin, close_time_ms, high, low, close
    FROM echelonfi.candles
    WHERE network = @network
      AND interval = '15m'
      AND is_closed = 1
      AND open_time_ms >= @from_ms - 900000
      AND open_time_ms <= @to_ms
      AND close_time_ms >= @from_ms
      AND close_time_ms <= @to_ms
      AND coin IN (@coins)
    ORDER BY network, coin, interval, open_time_ms, ingested_at_ms DESC
    LIMIT 1 BY network, coin, interval, open_time_ms
)
ORDER BY coin ASC, close_time_ms ASC
SETTINGS max_bytes_before_external_group_by = 100000000, max_threads = 2`

// QueryMarketCandles15mForCoins 按币种列表只读加载指定时间窗内的去重 15m 永续 K 线（零裸 FINAL）。
func (c *Client) QueryMarketCandles15mForCoins(ctx context.Context, network string, coins []string, fromMs, toMs int64) (result []RadarCandleBar, retErr error) {
	if len(coins) == 0 {
		return []RadarCandleBar{}, nil
	}
	rows, err := c.conn.Query(ctx, queryMarketCandles15mForCoinsSQL,
		clickhouse.Named("network", defaultStr(network, "mainnet")),
		clickhouse.Named("coins", coins),
		clickhouse.Named("from_ms", fromMs),
		clickhouse.Named("to_ms", toMs),
	)
	if err != nil {
		return nil, fmt.Errorf("query market candles 15m for coins: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close market candles 15m for coins rows: %w", closeErr)
		}
	}()

	result = make([]RadarCandleBar, 0, len(coins)*2880)
	for rows.Next() {
		var item RadarCandleBar
		if scanErr := rows.Scan(
			&item.Coin,
			&item.CloseTimeMs,
			&item.High,
			&item.Low,
			&item.Close,
		); scanErr != nil {
			return nil, fmt.Errorf("scan market candles 15m for coins row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate market candles 15m for coins rows: %w", iterErr)
	}
	return result, nil
}
