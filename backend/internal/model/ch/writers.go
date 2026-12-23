package ch

import (
	"context"
	"fmt"
	"strings"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

// AuditEventRow 对应 echelonfi.user_operation_logs 的显式列写入结构。
type AuditEventRow struct {
	EventID            string
	UserID             string
	CopyAccountAddress string
	SubscriptionID     string
	Network            string
	OperationType      string
	TargetEntityType   string
	TargetEntityID     string
	BeforeStateJSON    string
	AfterStateJSON     string
	ContextJSON        string
	ActorSource        string
	EventTimeMs        int64
	IngestedAtMs       int64
}

// MarketTradeSliceRow 对应 echelonfi.market_trades_slice 的显式列写入结构。
type MarketTradeSliceRow struct {
	Network      string
	Coin         string
	Tid          uint64
	Side         string
	Px           decimal.Decimal
	Sz           decimal.Decimal
	NotionalUSD  decimal.Decimal
	Buyer        string
	Seller       string
	TakerAddress string
	MakerAddress string
	Hash         string
	FillTimeMs   int64
	IngestedAtMs int64
	IsWSSnapshot uint8
	Source       string
}

// MarketCandleRow 对应 echelonfi.candles 的显式列写入结构。
type MarketCandleRow struct {
	Network      string
	Coin         string
	Interval     string
	OpenTimeMs   int64
	CloseTimeMs  int64
	Open         decimal.Decimal
	High         decimal.Decimal
	Low          decimal.Decimal
	Close        decimal.Decimal
	Volume       decimal.Decimal
	QuoteVolume  decimal.Decimal
	TradeCount   uint32
	IsClosed     uint8
	IngestedAtMs int64
	Source       string
}

// IntelMediaItemRow 对应 echelonfi_raw.intel_media_items 的显式列写入结构。
type IntelMediaItemRow struct {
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

// IntelAssetCategoryEventRow 对应 echelonfi.intel_asset_category_events 的显式列写入结构（15 列）。
type IntelAssetCategoryEventRow struct {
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

// IntelMacroIndexRow 对应 echelonfi.intel_macro_indices 的显式列写入结构（8 列）。
type IntelMacroIndexRow struct {
	IndexName              string
	ValueNum               float64
	Classification         string
	PublishedAtMs          int64
	IngestedAtMs           int64
	EffectiveAvailableAtMs int64
	IsBackfilled           uint8
	Source                 string
}

// FundingRateRow 对应 echelonfi.funding_rates 的显式列写入结构（7 列）。
type FundingRateRow struct {
	Network       string
	Coin          string
	FundingTimeMs int64
	FundingRate   decimal.Decimal
	Premium       decimal.Decimal
	IngestedAtMs  int64
	Source        string
}

// TraderFundingPaymentRow 对应 echelonfi.trader_funding_payments 的显式列写入结构（10 列）。
type TraderFundingPaymentRow struct {
	Network       string
	TraderAddress string
	Coin          string
	FundingTimeMs int64
	USDCAmount    decimal.Decimal
	Szi           decimal.Decimal
	FundingRate   decimal.Decimal
	NSamples      uint16
	IngestedAtMs  int64
	Source        string
}

// TraderLedgerUpdateRow 对应 echelonfi.trader_ledger_updates 的显式列写入结构（12 列）。
type TraderLedgerUpdateRow struct {
	Network       string
	TraderAddress string
	EventTimeMs   int64
	Hash          string
	DeltaType     string
	Token         string
	Amount        decimal.Decimal
	USDCValue     decimal.Decimal
	Fee           decimal.Decimal
	RawDeltaJSON  string
	IngestedAtMs  int64
	Source        string
}

// TraderPositionSnapshotRow 对应 echelonfi.trader_position_snapshots 的显式列写入结构（25 列）。
type TraderPositionSnapshotRow struct {
	Network                    string
	TraderAddress              string
	SnapshotTimeMs             int64
	IngestedAtMs               int64
	AccountAbstraction         string
	AccountValue               decimal.Decimal
	SpotUSDCUSD                decimal.Decimal
	SpotUSDCHoldUSD            decimal.Decimal
	SpotUSDCAvailableUSD       decimal.Decimal
	EffectiveAccountValue      decimal.Decimal
	TotalNtlPos                decimal.Decimal
	TotalRawUSD                decimal.Decimal
	TotalMarginUsed            decimal.Decimal
	CrossMaintenanceMarginUsed decimal.Decimal
	Withdrawable               decimal.Decimal
	TotalUnrealizedPnl         decimal.Decimal
	UnrealizedPnlRatio         float64
	PerpUnrealizedPnlRatio     float64
	PerpNetDeltaRatio          *float64
	SpotNonUSDCNtlUSD          decimal.Decimal
	SpotPerpHedgeRatio         *float64
	OpenPositionsCount         uint16
	MaxPositionLeverage        uint16
	PositionsJSON              string
	Source                     string
}

// DecisionLogRow 对应 echelonfi.model_decisions 的显式列写入结构。
type DecisionLogRow struct {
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

var (
	auditEventsColumns = []string{
		"event_id",
		"user_id",
		"copy_account_address",
		"subscription_id",
		"network",
		"operation_type",
		"target_entity_type",
		"target_entity_id",
		"before_state_json",
		"after_state_json",
		"context_json",
		"actor_source",
		"event_time_ms",
		"ingested_at_ms",
	}

	marketTradesSliceColumns = []string{
		"network",
		"coin",
		"tid",
		"side",
		"px",
		"sz",
		"notional_usd",
		"buyer",
		"seller",
		"taker_address",
		"maker_address",
		"hash",
		"fill_time_ms",
		"ingested_at_ms",
		"is_ws_snapshot",
		"source",
	}

	marketCandlesColumns = []string{
		"network",
		"coin",
		"interval",
		"open_time_ms",
		"close_time_ms",
		"open",
		"high",
		"low",
		"close",
		"volume",
		"quote_volume",
		"trade_count",
		"is_closed",
		"ingested_at_ms",
		"source",
	}

	intelMediaItemsColumns = []string{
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

	intelAssetCategoryEventsColumns = []string{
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

	intelMacroIndicesColumns = []string{
		"index_name",
		"value_num",
		"classification",
		"published_at_ms",
		"ingested_at_ms",
		"effective_available_at_ms",
		"is_backfilled",
		"source",
	}

	fundingRatesColumns = []string{
		"network",
		"coin",
		"funding_time_ms",
		"funding_rate",
		"premium",
		"ingested_at_ms",
		"source",
	}

	traderFillsColumns = []string{
		"network",
		"trader_address",
		"tid",
		"oid",
		"coin",
		"market_type",
		"dex",
		"side",
		"dir",
		"px",
		"sz",
		"notional_usd",
		"start_position",
		"closed_pnl",
		"fee",
		"fee_token",
		"builder_fee",
		"crossed",
		"is_self_liquidation",
		"liquidated_user",
		"twap_id",
		"hash",
		"is_aggregated",
		"fill_time_ms",
		"ingested_at_ms",
		"source",
	}

	traderFundingPaymentsColumns = []string{
		"network",
		"trader_address",
		"coin",
		"funding_time_ms",
		"usdc_amount",
		"szi",
		"funding_rate",
		"n_samples",
		"ingested_at_ms",
		"source",
	}

	traderLedgerUpdatesColumns = []string{
		"network",
		"trader_address",
		"event_time_ms",
		"hash",
		"delta_type",
		"token",
		"amount",
		"usdc_value",
		"fee",
		"raw_delta_json",
		"ingested_at_ms",
		"source",
	}

	traderPositionSnapshotsColumns = []string{
		"network",
		"trader_address",
		"snapshot_time_ms",
		"ingested_at_ms",
		"account_abstraction",
		"account_value",
		"spot_usdc_usd",
		"spot_usdc_hold_usd",
		"spot_usdc_available_usd",
		"effective_account_value",
		"total_ntl_pos",
		"total_raw_usd",
		"total_margin_used",
		"cross_maintenance_margin_used",
		"withdrawable",
		"total_unrealized_pnl",
		"unrealized_pnl_ratio",
		"perp_unrealized_pnl_ratio",
		"perp_net_delta_ratio",
		"spot_non_usdc_ntl_usd",
		"spot_perp_hedge_ratio",
		"open_positions_count",
		"max_position_leverage",
		"positions_json",
		"source",
	}

	decisionLogsColumns = []string{
		"decision_id",
		"signal_id",
		"user_id",
		"subscription_id",
		"network",
		"mode",
		"experiment_round_id",
		"as_of_ms",
		"trader_address",
		"coin",
		"asset_class",
		"side",
		"signal_action",
		"risk_preference",
		"model_name",
		"assembler_hash",
		"questions_hash",
		"matched_skill_ids",
		"skill_digests",
		"prompt_hash",
		"features_json",
		"assembled_prompt_input",
		"questions_json",
		"model_status",
		"latency_ms",
		"response_json",
		"error_message",
		"follow_probability",
		"risk_score_1_to_5",
		"raw_expected_multiplier",
		"max_open_slippage_bps",
		"final_action",
		"final_size_multiplier",
		"is_boosted",
		"decision_basis",
		"hard_veto_reasons",
		"created_at_ms",
	}
)

// WriteAuditEvents 按显式列名批量写入 echelonfi.user_operation_logs。
func (c *Client) WriteAuditEvents(ctx context.Context, rows []AuditEventRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.user_operation_logs", auditEventsColumns, rows, func(batch driver.Batch, r AuditEventRow) error {
		eventID, err := uuid.Parse(strings.TrimSpace(r.EventID))
		if err != nil {
			return fmt.Errorf("parse audit event_id %q: %w", r.EventID, err)
		}
		if err := batch.Append(
			eventID,
			r.UserID,
			r.CopyAccountAddress,
			r.SubscriptionID,
			defaultStr(r.Network, "mainnet"),
			r.OperationType,
			r.TargetEntityType,
			r.TargetEntityID,
			defaultStr(r.BeforeStateJSON, "{}"),
			defaultStr(r.AfterStateJSON, "{}"),
			defaultStr(r.ContextJSON, "{}"),
			defaultStr(r.ActorSource, "web_panel"),
			r.EventTimeMs,
			r.IngestedAtMs,
		); err != nil {
			return fmt.Errorf("append audit event row: %w", err)
		}
		return nil
	})
}

// WriteMarketTradesSlice 按显式列名批量写入 echelonfi.market_trades_slice。
func (c *Client) WriteMarketTradesSlice(ctx context.Context, rows []MarketTradeSliceRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.market_trades_slice", marketTradesSliceColumns, rows, func(batch driver.Batch, r MarketTradeSliceRow) error {
		if err := batch.Append(
			defaultStr(r.Network, "mainnet"),
			r.Coin,
			r.Tid,
			r.Side,
			r.Px,
			r.Sz,
			r.NotionalUSD,
			strings.ToLower(r.Buyer),
			strings.ToLower(r.Seller),
			strings.ToLower(r.TakerAddress),
			strings.ToLower(r.MakerAddress),
			r.Hash,
			r.FillTimeMs,
			r.IngestedAtMs,
			r.IsWSSnapshot,
			defaultStr(r.Source, "hl_official_ws"),
		); err != nil {
			return fmt.Errorf("append market trade slice row: %w", err)
		}
		return nil
	})
}

// WriteMarketCandles 按显式列名批量写入 echelonfi.candles。
func (c *Client) WriteMarketCandles(ctx context.Context, rows []MarketCandleRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.candles", marketCandlesColumns, rows, func(batch driver.Batch, r MarketCandleRow) error {
		if err := batch.Append(
			defaultStr(r.Network, "mainnet"),
			r.Coin,
			r.Interval,
			r.OpenTimeMs,
			r.CloseTimeMs,
			r.Open,
			r.High,
			r.Low,
			r.Close,
			r.Volume,
			r.QuoteVolume,
			r.TradeCount,
			r.IsClosed,
			r.IngestedAtMs,
			defaultStr(r.Source, "hl_candle_snapshot"),
		); err != nil {
			return fmt.Errorf("append market candle row: %w", err)
		}
		return nil
	})
}

// WriteIntelMediaItems 按显式列名批量写入 echelonfi_raw.intel_media_items。
func (c *Client) WriteIntelMediaItems(ctx context.Context, rows []IntelMediaItemRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi_raw.intel_media_items", intelMediaItemsColumns, rows, func(batch driver.Batch, r IntelMediaItemRow) error {
		tags := r.AssetTags
		if tags == nil {
			tags = []string{}
		}
		if err := batch.Append(
			r.ItemID,
			r.Source,
			defaultStr(r.SourceCategory, "global_media"),
			r.SourceItemID,
			r.Lang,
			r.PublishedAtMs,
			r.IngestedAtMs,
			r.EffectiveAvailableAtMs,
			r.PubLagMs,
			r.IsBackfilled,
			r.CanonicalURL,
			r.RawTitle,
			r.RawSummary,
			r.TitleHash,
			r.EventDedupBucket,
			r.EventCategory,
			r.ImpactScope,
			defaultStr(r.PrimaryAsset, "MARKET"),
			defaultStr(r.AssetClass, "market_wide"),
			r.SeverityLevel,
			r.SentimentScore,
			tags,
			fixedString(r.ClassifierHash, 16),
		); err != nil {
			return fmt.Errorf("append intel media item row: %w", err)
		}
		return nil
	})
}

// WriteIntelAssetCategoryEvents 按显式列名批量写入 echelonfi.intel_asset_category_events。
func (c *Client) WriteIntelAssetCategoryEvents(ctx context.Context, rows []IntelAssetCategoryEventRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.intel_asset_category_events", intelAssetCategoryEventsColumns, rows, func(batch driver.Batch, r IntelAssetCategoryEventRow) error {
		if err := batch.Append(
			r.ItemID,
			r.Source,
			r.AssetSymbol,
			r.EventCategory,
			defaultStr(r.SourceCategory, "global_media"),
			defaultStr(r.AssetClass, "market_wide"),
			r.ImpactScope,
			r.SeverityLevel,
			r.SentimentScore,
			r.EventDedupBucket,
			r.PublishedAtMs,
			r.IngestedAtMs,
			r.EffectiveAvailableAtMs,
			r.IsBackfilled,
			fixedString(r.ClassifierHash, 16),
		); err != nil {
			return fmt.Errorf("append intel asset category event row: %w", err)
		}
		return nil
	})
}

// WriteIntelMacroIndices 按显式列名批量写入 echelonfi.intel_macro_indices。
func (c *Client) WriteIntelMacroIndices(ctx context.Context, rows []IntelMacroIndexRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.intel_macro_indices", intelMacroIndicesColumns, rows, func(batch driver.Batch, r IntelMacroIndexRow) error {
		if err := batch.Append(
			r.IndexName,
			r.ValueNum,
			r.Classification,
			r.PublishedAtMs,
			r.IngestedAtMs,
			r.EffectiveAvailableAtMs,
			r.IsBackfilled,
			r.Source,
		); err != nil {
			return fmt.Errorf("append intel macro index row: %w", err)
		}
		return nil
	})
}

// WriteFundingRates 按显式列名批量写入 echelonfi.funding_rates。
func (c *Client) WriteFundingRates(ctx context.Context, rows []FundingRateRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.funding_rates", fundingRatesColumns, rows, func(batch driver.Batch, r FundingRateRow) error {
		if err := batch.Append(
			defaultStr(r.Network, "mainnet"),
			r.Coin,
			r.FundingTimeMs,
			r.FundingRate,
			r.Premium,
			r.IngestedAtMs,
			defaultStr(r.Source, "hl_funding_history"),
		); err != nil {
			return fmt.Errorf("append funding rate row: %w", err)
		}
		return nil
	})
}

// WriteTraderFills 按显式列名批量写入 echelonfi.trader_fills。
func (c *Client) WriteTraderFills(ctx context.Context, rows []TraderFillRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.trader_fills", traderFillsColumns, rows, func(batch driver.Batch, r TraderFillRow) error {
		if err := batch.Append(
			defaultStr(r.Network, "mainnet"),
			strings.ToLower(r.TraderAddress),
			r.Tid,
			r.Oid,
			r.Coin,
			defaultStr(r.MarketType, "perp"),
			r.Dex,
			r.Side,
			r.Dir,
			r.Px,
			r.Sz,
			r.NotionalUSD,
			r.StartPosition,
			r.ClosedPnl,
			r.Fee,
			defaultStr(r.FeeToken, "USDC"),
			r.BuilderFee,
			r.Crossed,
			r.IsSelfLiquidation,
			strings.ToLower(r.LiquidatedUser),
			r.TwapID,
			r.Hash,
			r.IsAggregated,
			r.FillTimeMs,
			r.IngestedAtMs,
			defaultStr(r.Source, "hl_user_fills_by_time"),
		); err != nil {
			return fmt.Errorf("append trader fill row: %w", err)
		}
		return nil
	})
}

// WriteTraderFundingPayments 按显式列名批量写入 echelonfi.trader_funding_payments。
func (c *Client) WriteTraderFundingPayments(ctx context.Context, rows []TraderFundingPaymentRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.trader_funding_payments", traderFundingPaymentsColumns, rows, func(batch driver.Batch, r TraderFundingPaymentRow) error {
		if err := batch.Append(
			defaultStr(r.Network, "mainnet"),
			strings.ToLower(r.TraderAddress),
			r.Coin,
			r.FundingTimeMs,
			r.USDCAmount,
			r.Szi,
			r.FundingRate,
			r.NSamples,
			r.IngestedAtMs,
			defaultStr(r.Source, "hl_user_funding"),
		); err != nil {
			return fmt.Errorf("append trader funding payment row: %w", err)
		}
		return nil
	})
}

// WriteTraderLedgerUpdates 按显式列名批量写入 echelonfi.trader_ledger_updates。
func (c *Client) WriteTraderLedgerUpdates(ctx context.Context, rows []TraderLedgerUpdateRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.trader_ledger_updates", traderLedgerUpdatesColumns, rows, func(batch driver.Batch, r TraderLedgerUpdateRow) error {
		if err := batch.Append(
			defaultStr(r.Network, "mainnet"),
			strings.ToLower(r.TraderAddress),
			r.EventTimeMs,
			r.Hash,
			defaultStr(r.DeltaType, "unknown"),
			defaultStr(r.Token, "USDC"),
			r.Amount,
			r.USDCValue,
			r.Fee,
			defaultStr(r.RawDeltaJSON, "{}"),
			r.IngestedAtMs,
			defaultStr(r.Source, "hl_non_funding_ledger"),
		); err != nil {
			return fmt.Errorf("append trader ledger update row: %w", err)
		}
		return nil
	})
}

// WriteTraderPositionSnapshots 按显式列名批量写入 echelonfi.trader_position_snapshots。
func (c *Client) WriteTraderPositionSnapshots(ctx context.Context, rows []TraderPositionSnapshotRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.trader_position_snapshots", traderPositionSnapshotsColumns, rows, func(batch driver.Batch, r TraderPositionSnapshotRow) error {
		if err := batch.Append(
			defaultStr(r.Network, "mainnet"),
			strings.ToLower(r.TraderAddress),
			r.SnapshotTimeMs,
			r.IngestedAtMs,
			defaultStr(r.AccountAbstraction, "unknown"),
			r.AccountValue,
			r.SpotUSDCUSD,
			r.SpotUSDCHoldUSD,
			r.SpotUSDCAvailableUSD,
			r.EffectiveAccountValue,
			r.TotalNtlPos,
			r.TotalRawUSD,
			r.TotalMarginUsed,
			r.CrossMaintenanceMarginUsed,
			r.Withdrawable,
			r.TotalUnrealizedPnl,
			r.UnrealizedPnlRatio,
			r.PerpUnrealizedPnlRatio,
			r.PerpNetDeltaRatio,
			r.SpotNonUSDCNtlUSD,
			r.SpotPerpHedgeRatio,
			r.OpenPositionsCount,
			r.MaxPositionLeverage,
			defaultStr(r.PositionsJSON, "[]"),
			defaultStr(r.Source, "hl_clearinghouse_state"),
		); err != nil {
			return fmt.Errorf("append trader position snapshot row: %w", err)
		}
		return nil
	})
}

// WriteDecisionLogs 按显式列名批量写入 echelonfi.model_decisions。
func (c *Client) WriteDecisionLogs(ctx context.Context, rows []DecisionLogRow) error {
	return c.sendExplicitBatch(ctx, "echelonfi.model_decisions", decisionLogsColumns, rows, func(batch driver.Batch, r DecisionLogRow) error {
		skillIDs := r.MatchedSkillIDs
		if skillIDs == nil {
			skillIDs = []string{}
		}
		digests := make([]string, len(r.SkillDigests))
		for i, d := range r.SkillDigests {
			digests[i] = fixedString(d, 16)
		}
		vetos := r.HardVetoReasons
		if vetos == nil {
			vetos = []string{}
		}
		if err := batch.Append(
			r.DecisionID,
			r.SignalID,
			r.UserID,
			r.SubscriptionID,
			defaultStr(r.Network, "mainnet"),
			r.Mode,
			r.ExperimentRoundID,
			r.AsOfMs,
			strings.ToLower(r.TraderAddress),
			r.Coin,
			r.AssetClass,
			r.Side,
			r.SignalAction,
			r.RiskPreference,
			defaultStr(r.ModelName, "gemini-decision-2"),
			fixedString(r.AssemblerHash, 16),
			fixedString(r.QuestionsHash, 64),
			skillIDs,
			digests,
			fixedString(r.PromptHash, 64),
			r.FeaturesJSON,
			r.AssembledPromptInput,
			defaultStr(r.QuestionsJSON, "[]"),
			r.ModelStatus,
			r.LatencyMs,
			defaultStr(r.ResponseJSON, "{}"),
			r.ErrorMessage,
			r.FollowProbability,
			r.RiskScore1To5,
			r.RawExpectedMultiplier,
			r.MaxOpenSlippageBps,
			r.FinalAction,
			r.FinalSizeMultiplier,
			r.IsBoosted,
			r.DecisionBasis,
			vetos,
			r.CreatedAtMs,
		); err != nil {
			return fmt.Errorf("append decision log row: %w", err)
		}
		return nil
	})
}

func (c *Client) sendExplicitBatch[T any](ctx context.Context, table string, columns []string, rows []T, appendFn BatchAppender[T]) error {
	if len(rows) == 0 {
		return nil
	}
	query, err := BuildExplicitInsertSQL(table, columns)
	if err != nil {
		return err
	}
	sender, err := NewClickHouseBatchSender(c.conn, query, appendFn)
	if err != nil {
		return err
	}
	if err := sender.SendBatch(ctx, rows); err != nil {
		return fmt.Errorf("write %s batch: %w", table, err)
	}
	return nil
}

func defaultStr(s, fallback string) string {
	if s == "" {
		return fallback
	}
	return s
}

func fixedString(s string, length int) string {
	if len(s) == length {
		return s
	}
	if len(s) > length {
		return s[:length]
	}
	return s + strings.Repeat("0", length-len(s))
}
