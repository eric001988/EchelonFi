package decision_worker

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"echelonfi/internal/model/ch"
	"github.com/shopspring/decimal"
)

var (
	safeCoinPattern    = regexp.MustCompile(`^[A-Za-z0-9:_-]{1,32}$`)
	safeAddressPattern = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	safeIntervalSet    = map[string]struct{}{
		"1m": {}, "5m": {}, "15m": {}, "30m": {}, "1h": {}, "4h": {}, "1d": {},
	}
	defaultMacroIndices = []string{"fear_and_greed"}
)

// WhaleStatsSummary 汇总 PIT 时间窗内的锦鲤客观历史交易特征。
type WhaleStatsSummary struct {
	TotalFills      int             `json:"total_fills"`
	ClosingFills    int             `json:"closing_fills"`
	WinningFills    int             `json:"winning_fills"`
	WinRate         float64         `json:"win_rate"`
	TotalNotional   decimal.Decimal `json:"total_notional_usd"`
	TotalClosedPnl  decimal.Decimal `json:"total_closed_pnl_usd"`
	TotalFees       decimal.Decimal `json:"total_fees_usd"`
	TakerRatio      float64         `json:"taker_ratio"`
	SameCoinFills   int             `json:"same_coin_fills"`
	LatestFillMs    int64           `json:"latest_fill_ms"`
	PITFilteredRows int             `json:"pit_filtered_rows"`
}

// CandleSummary 汇总近期已收盘 K 线的价格与波动客观指标。
type CandleSummary struct {
	Count           int             `json:"count"`
	LastClose       decimal.Decimal `json:"last_close"`
	PeriodHigh      decimal.Decimal `json:"period_high"`
	PeriodLow       decimal.Decimal `json:"period_low"`
	PeriodReturnPct float64         `json:"period_return_pct"`
	AvgRangePct     float64         `json:"avg_range_pct"`
	LatestCloseMs   int64           `json:"latest_close_ms"`
}

// PITFeatures 为经过 SQL 与代码层双重 PIT 时间上界校验后的完整特征包。
type PITFeatures struct {
	CutoffMs      int64               `json:"cutoff_ms"`
	WhaleStats    WhaleStatsSummary   `json:"whale_stats"`
	AllFills      []TradeFeature      `json:"-"`
	RecentFills   []TradeFeature      `json:"recent_fills"`
	CandleSummary CandleSummary       `json:"candle_summary"`
	Candles       []CandleFeature     `json:"candles"`
	Candles15m    []CandleFeature     `json:"candles_15m,omitempty"`
	IntelEvents   []IntelFeature      `json:"intel_events"`
	MacroIndices  []MacroIndexFeature `json:"macro_indices"`
	FilteredCount int                 `json:"filtered_count"`
}

// PITFeatureAssembler 组装严格 Point-In-Time（<= signal_time_ms）决策特征。
type PITFeatureAssembler struct {
	reader            FeatureReader
	featureLookbackMs int64
	candleInterval    string
	candleLimit       int
	intelLookbackMs   int64
}

// NewPITFeatureAssembler 构造 PIT 特征组装器。
func NewPITFeatureAssembler(reader FeatureReader, cfg Config) *PITFeatureAssembler {
	cfg = cfg.withDefaults()
	return &PITFeatureAssembler{
		reader:            reader,
		featureLookbackMs: cfg.FeatureLookbackMs,
		candleInterval:    cfg.CandleInterval,
		candleLimit:       cfg.CandleLimit,
		intelLookbackMs:   cfg.IntelLookbackMs,
	}
}

// Assemble 查询并在代码层二次强制校验所有特征时间戳 <= req.SignalTimeMs。
func (a *PITFeatureAssembler) Assemble(ctx context.Context, req EvalRequest) (PITFeatures, error) {
	if a.reader == nil {
		return PITFeatures{}, fmt.Errorf("%w: feature reader is nil", ErrNilDependency)
	}
	cutoff := req.SignalTimeMs
	if cutoff <= 0 {
		return PITFeatures{}, fmt.Errorf("%w: signal_time_ms must be positive", ErrInvalidEvalRequest)
	}

	fromMs := max(cutoff-a.featureLookbackMs, 0)
	intelFromMs := max(cutoff-a.intelLookbackMs, 0)
	q := FeatureQuery{
		Network:        req.SignalNetwork,
		WhaleAddress:   strings.ToLower(strings.TrimSpace(req.WhaleAddress)),
		Coin:           strings.TrimSpace(req.Coin),
		FromMs:         fromMs,
		CutoffMs:       cutoff,
		CandleInterval: a.candleInterval,
		CandleLimit:    a.candleLimit,
		IntelFromMs:    intelFromMs,
	}

	rawFills, err := a.reader.ReadTraderFills(ctx, q)
	if err != nil {
		return PITFeatures{}, fmt.Errorf("read pit trader fills: %w", err)
	}
	rawCandles, err := a.reader.ReadClosedCandles(ctx, q)
	if err != nil {
		return PITFeatures{}, fmt.Errorf("read pit closed candles: %w", err)
	}
	var rawCandles15m []CandleFeature
	if a.candleInterval != "15m" {
		q15 := q
		q15.CandleInterval = "15m"
		q15.CandleLimit = DefaultCandle15mLimit
		q15.FromMs = max(cutoff-24*60*60*1000, 0)
		if c15, err15 := a.reader.ReadClosedCandles(ctx, q15); err15 == nil {
			rawCandles15m = c15
		}
	}
	rawIntel, err := a.reader.ReadAnonymizedIntel(ctx, q)
	if err != nil {
		return PITFeatures{}, fmt.Errorf("read pit anonymized intel: %w", err)
	}
	rawMacro, err := a.reader.ReadMacroIndices(ctx, q)
	if err != nil {
		return PITFeatures{}, fmt.Errorf("read pit macro indices: %w", err)
	}

	filtered := 0

	// 1. 代码层强制过滤未来成交（fill_time_ms <= cutoff）。
	fills := make([]TradeFeature, 0, len(rawFills))
	for _, f := range rawFills {
		if f.FillTimeMs <= 0 || f.FillTimeMs > cutoff {
			filtered++
			continue
		}
		fills = append(fills, f)
	}
	sort.Slice(fills, func(i, j int) bool {
		if fills[i].FillTimeMs != fills[j].FillTimeMs {
			return fills[i].FillTimeMs < fills[j].FillTimeMs
		}
		return fills[i].Coin < fills[j].Coin
	})

	// 2. 代码层强制过滤未收盘或未来 K 线（is_closed && close_time_ms <= cutoff）。
	candles, filt1 := filterDedupCandlesPIT(rawCandles, cutoff, a.candleLimit)
	filtered += filt1
	candles15m, filt15 := filterDedupCandlesPIT(rawCandles15m, cutoff, DefaultCandle15mLimit)
	filtered += filt15

	// 3. 代码层强制双时间戳过滤脱敏情报（published_at_ms <= cutoff && effective_available_at_ms <= cutoff）。
	intel := make([]IntelFeature, 0, len(rawIntel))
	for _, item := range rawIntel {
		if item.PublishedAtMs <= 0 || item.EffectiveAvailableAtMs <= 0 ||
			item.PublishedAtMs > cutoff || item.EffectiveAvailableAtMs > cutoff {
			filtered++
			continue
		}
		intel = append(intel, item)
	}
	sort.Slice(intel, func(i, j int) bool {
		if intel[i].EffectiveAvailableAtMs != intel[j].EffectiveAvailableAtMs {
			return intel[i].EffectiveAvailableAtMs < intel[j].EffectiveAvailableAtMs
		}
		return intel[i].ItemID < intel[j].ItemID
	})

	// 4. 代码层强制双时间戳过滤宏观指数。
	macro := make([]MacroIndexFeature, 0, len(rawMacro))
	for _, idx := range rawMacro {
		if idx.PublishedAtMs <= 0 || idx.EffectiveAvailableAtMs <= 0 ||
			idx.PublishedAtMs > cutoff || idx.EffectiveAvailableAtMs > cutoff {
			filtered++
			continue
		}
		macro = append(macro, idx)
	}
	sort.Slice(macro, func(i, j int) bool {
		if idxLess := macro[i].IndexName < macro[j].IndexName; macro[i].IndexName != macro[j].IndexName {
			return idxLess
		}
		return macro[i].PublishedAtMs < macro[j].PublishedAtMs
	})

	whaleStats := summarizeWhaleFills(fills, q.Coin, filtered)
	recentFills := fills
	if len(recentFills) > 10 {
		recentFills = recentFills[len(recentFills)-10:]
	}

	return PITFeatures{
		CutoffMs:      cutoff,
		WhaleStats:    whaleStats,
		AllFills:      fills,
		RecentFills:   recentFills,
		CandleSummary: summarizeCandles(candles),
		Candles:       candles,
		Candles15m:    candles15m,
		IntelEvents:   intel,
		MacroIndices:  macro,
		FilteredCount: filtered,
	}, nil
}

func filterDedupCandlesPIT(raw []CandleFeature, cutoff int64, limit int) ([]CandleFeature, int) {
	if len(raw) == 0 {
		return nil, 0
	}
	filtered := 0
	out := make([]CandleFeature, 0, len(raw))
	for _, c := range raw {
		if !c.IsClosed || c.CloseTimeMs <= 0 || c.CloseTimeMs > cutoff {
			filtered++
			continue
		}
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CloseTimeMs < out[j].CloseTimeMs
	})
	dedup := make([]CandleFeature, 0, len(out))
	for _, c := range out {
		if n := len(dedup); n > 0 && dedup[n-1].CloseTimeMs == c.CloseTimeMs {
			dedup[n-1] = c
			continue
		}
		dedup = append(dedup, c)
	}
	if limit > 0 && len(dedup) > limit {
		dedup = dedup[len(dedup)-limit:]
	}
	return dedup, filtered
}

func summarizeWhaleFills(fills []TradeFeature, targetCoin string, filtered int) WhaleStatsSummary {
	summary := WhaleStatsSummary{
		TotalFills:      len(fills),
		TotalNotional:   decimal.Zero,
		TotalClosedPnl:  decimal.Zero,
		TotalFees:       decimal.Zero,
		PITFilteredRows: filtered,
	}
	if len(fills) == 0 {
		return summary
	}

	takerCount := 0
	for _, f := range fills {
		summary.TotalNotional = summary.TotalNotional.Add(f.NotionalUSD)
		summary.TotalClosedPnl = summary.TotalClosedPnl.Add(f.ClosedPnl)
		summary.TotalFees = summary.TotalFees.Add(f.Fee)
		if f.Crossed {
			takerCount++
		}
		if f.Coin == targetCoin {
			summary.SameCoinFills++
		}
		if f.FillTimeMs > summary.LatestFillMs {
			summary.LatestFillMs = f.FillTimeMs
		}
		if !f.ClosedPnl.IsZero() {
			summary.ClosingFills++
			if f.ClosedPnl.IsPositive() {
				summary.WinningFills++
			}
		}
	}
	summary.TakerRatio = float64(takerCount) / float64(len(fills))
	if summary.ClosingFills > 0 {
		summary.WinRate = float64(summary.WinningFills) / float64(summary.ClosingFills)
	}
	return summary
}

func summarizeCandles(candles []CandleFeature) CandleSummary {
	if len(candles) == 0 {
		return CandleSummary{}
	}
	first := candles[0]
	last := candles[len(candles)-1]
	periodHigh := first.High
	periodLow := first.Low
	rangePctSum := 0.0
	validRangeCount := 0

	for _, c := range candles {
		if c.High.GreaterThan(periodHigh) {
			periodHigh = c.High
		}
		if periodLow.IsZero() || (c.Low.IsPositive() && c.Low.LessThan(periodLow)) {
			periodLow = c.Low
		}
		if c.Open.IsPositive() {
			r, _ := c.High.Sub(c.Low).Div(c.Open).Float64()
			rangePctSum += r * 100.0
			validRangeCount++
		}
	}

	retPct := 0.0
	if first.Open.IsPositive() {
		r, _ := last.Close.Sub(first.Open).Div(first.Open).Float64()
		retPct = r * 100.0
	}
	avgRangePct := 0.0
	if validRangeCount > 0 {
		avgRangePct = rangePctSum / float64(validRangeCount)
	}

	return CandleSummary{
		Count:           len(candles),
		LastClose:       last.Close,
		PeriodHigh:      periodHigh,
		PeriodLow:       periodLow,
		PeriodReturnPct: retPct,
		AvgRangePct:     avgRangePct,
		LatestCloseMs:   last.CloseTimeMs,
	}
}

// BuildTraderFillsPITSQL 生成严格走 v_trader_fills_dedup 视图且带时间上界的查询 SQL（严禁裸 FINAL）。
func BuildTraderFillsPITSQL(q FeatureQuery) (string, error) {
	network, err := validateSQLNetwork(q.Network)
	if err != nil {
		return "", err
	}
	trader := strings.ToLower(strings.TrimSpace(q.WhaleAddress))
	if !safeAddressPattern.MatchString(trader) {
		return "", fmt.Errorf("%w: invalid whale address %q", ErrInvalidEvalRequest, q.WhaleAddress)
	}
	if q.CutoffMs <= 0 || q.FromMs < 0 || q.FromMs > q.CutoffMs {
		return "", fmt.Errorf("%w: invalid pit time range [%d, %d]", ErrInvalidEvalRequest, q.FromMs, q.CutoffMs)
	}
	return fmt.Sprintf(`
SELECT tid, coin, side, dir, px, sz, notional_usd, start_position, closed_pnl, fee, crossed, fill_time_ms, ingested_at_ms
FROM (
    SELECT tid, coin, side, dir, px, sz, notional_usd, start_position, closed_pnl, fee, crossed, fill_time_ms, ingested_at_ms
    FROM echelonfi.v_trader_fills_dedup(
        network = '%s',
        trader = '%s',
        from_ms = %d,
        to_ms = %d
    )
    WHERE fill_time_ms <= %d
    ORDER BY fill_time_ms DESC, tid DESC
    LIMIT 500
)
ORDER BY fill_time_ms ASC, tid ASC`, network, trader, q.FromMs, q.CutoffMs, q.CutoffMs), nil
}

// BuildClosedCandlesPITSQL 生成严格走 v_candles_dedup 视图的已收盘 K 线查询 SQL（严禁裸 FINAL）。
func BuildClosedCandlesPITSQL(q FeatureQuery) (string, error) {
	network, err := validateSQLNetwork(q.Network)
	if err != nil {
		return "", err
	}
	coin := strings.TrimSpace(q.Coin)
	if !safeCoinPattern.MatchString(coin) {
		return "", fmt.Errorf("%w: invalid coin %q", ErrInvalidEvalRequest, q.Coin)
	}
	interval := strings.TrimSpace(q.CandleInterval)
	if _, ok := safeIntervalSet[interval]; !ok {
		return "", fmt.Errorf("%w: invalid candle interval %q", ErrInvalidEvalRequest, interval)
	}
	if q.CutoffMs <= 0 || q.FromMs < 0 || q.FromMs > q.CutoffMs {
		return "", fmt.Errorf("%w: invalid pit time range [%d, %d]", ErrInvalidEvalRequest, q.FromMs, q.CutoffMs)
	}
	limit := q.CandleLimit
	if limit <= 0 || limit > 200 {
		limit = DefaultCandleLimit
	}
	return fmt.Sprintf(`
SELECT coin, interval, open_time_ms, close_time_ms, open, high, low, close, volume, is_closed
FROM echelonfi.v_candles_dedup(
    network = '%s',
    interval = '%s',
    from_ms = %d,
    to_ms = %d,
    coins = ['%s']
)
WHERE is_closed = 1 AND close_time_ms <= %d
ORDER BY close_time_ms DESC
LIMIT %d`, network, interval, q.FromMs, q.CutoffMs, coin, q.CutoffMs, limit), nil
}

// BuildAnonymizedIntelPITSQL 生成严格走 DEFINER 脱敏视图且双时间戳 <= cutoff_ms 的情报查询 SQL。
func BuildAnonymizedIntelPITSQL(q FeatureQuery) (string, error) {
	coin := strings.TrimSpace(q.Coin)
	if !safeCoinPattern.MatchString(coin) {
		return "", fmt.Errorf("%w: invalid coin %q", ErrInvalidEvalRequest, q.Coin)
	}
	if q.CutoffMs <= 0 || q.IntelFromMs < 0 || q.IntelFromMs > q.CutoffMs {
		return "", fmt.Errorf("%w: invalid intel pit range [%d, %d]", ErrInvalidEvalRequest, q.IntelFromMs, q.CutoffMs)
	}
	return fmt.Sprintf(`
SELECT
    item_id, source, source_category, event_category, impact_scope,
    primary_asset, asset_class, severity_level, sentiment_score,
    asset_tags, published_at_ms, effective_available_at_ms
FROM echelonfi.v_intel_media_anonymized
WHERE published_at_ms >= %d
  AND published_at_ms <= %d
  AND effective_available_at_ms <= %d
  AND (primary_asset = 'MARKET' OR primary_asset = '%s' OR has(asset_tags, '%s'))
ORDER BY effective_available_at_ms DESC
LIMIT 20`, q.IntelFromMs, q.CutoffMs, q.CutoffMs, coin, coin), nil
}

// BuildMacroIndicesPITSQL 生成严格走 v_intel_macro_indices_pit 的宏观指数查询 SQL（严禁裸 FINAL）。
func BuildMacroIndicesPITSQL(indexName string, fromMs, cutoffMs int64) (string, error) {
	idx := strings.TrimSpace(indexName)
	if !safeCoinPattern.MatchString(idx) {
		return "", fmt.Errorf("%w: invalid index name %q", ErrInvalidEvalRequest, indexName)
	}
	if cutoffMs <= 0 || fromMs < 0 || fromMs > cutoffMs {
		return "", fmt.Errorf("%w: invalid macro pit range [%d, %d]", ErrInvalidEvalRequest, fromMs, cutoffMs)
	}
	return fmt.Sprintf(`
SELECT index_name, value_num, classification, published_at_ms, effective_available_at_ms
FROM echelonfi.v_intel_macro_indices_pit(
    index_name = '%s',
    from_ms = %d,
    cutoff_ms = %d
)
WHERE published_at_ms <= %d AND effective_available_at_ms <= %d
ORDER BY published_at_ms DESC
LIMIT 5`, idx, fromMs, cutoffMs, cutoffMs, cutoffMs), nil
}

func validateSQLNetwork(network string) (string, error) {
	switch network {
	case "mainnet", "testnet":
		return network, nil
	default:
		return "", fmt.Errorf("%w: invalid network %q", ErrInvalidEvalRequest, network)
	}
}

// CHFeatureReader 通过 internal/model/ch.Client 实现只读 PIT 特征查询（零驱动包直引）。
type CHFeatureReader struct {
	client *ch.Client
}

// NewCHFeatureReader 构造基于 ClickHouse 客户端的 PIT 特征读取器。
func NewCHFeatureReader(client *ch.Client) *CHFeatureReader {
	return &CHFeatureReader{client: client}
}

// ReadTraderFills 查询 PIT 时间窗内去重后的交易者成交明细。
func (r *CHFeatureReader) ReadTraderFills(ctx context.Context, q FeatureQuery) (out []TradeFeature, retErr error) {
	query, err := BuildTraderFillsPITSQL(q)
	if err != nil {
		return nil, err
	}
	rows, err := r.client.Conn().Query(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query v_trader_fills_dedup: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close trader fills rows: %w", closeErr)
		}
	}()

	out = make([]TradeFeature, 0)
	for rows.Next() {
		var f TradeFeature
		var crossed uint8
		if scanErr := rows.Scan(
			&f.Tid, &f.Coin, &f.Side, &f.Dir, &f.Px, &f.Sz, &f.NotionalUSD,
			&f.StartPosition, &f.ClosedPnl, &f.Fee, &crossed, &f.FillTimeMs, &f.IngestedAtMs,
		); scanErr != nil {
			return nil, fmt.Errorf("scan trader fill row: %w", scanErr)
		}
		f.Crossed = crossed == 1
		out = append(out, f)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate trader fills rows: %w", iterErr)
	}
	return out, nil
}

// ReadClosedCandles 查询 PIT 时间窗内去重后的已收盘 K 线。
func (r *CHFeatureReader) ReadClosedCandles(ctx context.Context, q FeatureQuery) (out []CandleFeature, retErr error) {
	query, err := BuildClosedCandlesPITSQL(q)
	if err != nil {
		return nil, err
	}
	rows, err := r.client.Conn().Query(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query v_candles_dedup: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close candles rows: %w", closeErr)
		}
	}()

	out = make([]CandleFeature, 0)
	for rows.Next() {
		var c CandleFeature
		var isClosed uint8
		if scanErr := rows.Scan(
			&c.Coin, &c.Interval, &c.OpenTimeMs, &c.CloseTimeMs,
			&c.Open, &c.High, &c.Low, &c.Close, &c.Volume, &isClosed,
		); scanErr != nil {
			return nil, fmt.Errorf("scan candle row: %w", scanErr)
		}
		c.IsClosed = isClosed == 1
		out = append(out, c)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate candles rows: %w", iterErr)
	}
	return out, nil
}

// ReadAnonymizedIntel 查询 DEFINER 脱敏隔离视图中的 PIT 情报特征。
func (r *CHFeatureReader) ReadAnonymizedIntel(ctx context.Context, q FeatureQuery) (out []IntelFeature, retErr error) {
	query, err := BuildAnonymizedIntelPITSQL(q)
	if err != nil {
		return nil, err
	}
	rows, err := r.client.Conn().Query(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query v_intel_media_anonymized: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close intel rows: %w", closeErr)
		}
	}()

	out = make([]IntelFeature, 0)
	for rows.Next() {
		var item IntelFeature
		if scanErr := rows.Scan(
			&item.ItemID, &item.Source, &item.SourceCategory, &item.EventCategory,
			&item.ImpactScope, &item.PrimaryAsset, &item.AssetClass, &item.SeverityLevel,
			&item.SentimentScore, &item.AssetTags, &item.PublishedAtMs, &item.EffectiveAvailableAtMs,
		); scanErr != nil {
			return nil, fmt.Errorf("scan intel row: %w", scanErr)
		}
		out = append(out, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate intel rows: %w", iterErr)
	}
	return out, nil
}

// ReadMacroIndices 查询 PIT 时间窗内去重后的宏观指数。
func (r *CHFeatureReader) ReadMacroIndices(ctx context.Context, q FeatureQuery) (out []MacroIndexFeature, retErr error) {
	out = make([]MacroIndexFeature, 0)
	for _, indexName := range defaultMacroIndices {
		query, err := BuildMacroIndicesPITSQL(indexName, q.IntelFromMs, q.CutoffMs)
		if err != nil {
			return nil, err
		}
		rows, err := r.client.Conn().Query(ctx, query)
		if err != nil {
			return nil, fmt.Errorf("query v_intel_macro_indices_pit (%s): %w", indexName, err)
		}
		for rows.Next() {
			var idx MacroIndexFeature
			if scanErr := rows.Scan(
				&idx.IndexName, &idx.ValueNum, &idx.Classification,
				&idx.PublishedAtMs, &idx.EffectiveAvailableAtMs,
			); scanErr != nil {
				if closeErr := rows.Close(); closeErr != nil {
					return nil, fmt.Errorf("scan macro index row: %w (close: %w)", scanErr, closeErr)
				}
				return nil, fmt.Errorf("scan macro index row: %w", scanErr)
			}
			out = append(out, idx)
		}
		iterErr := rows.Err()
		closeErr := rows.Close()
		if iterErr != nil {
			return nil, fmt.Errorf("iterate macro index rows: %w", iterErr)
		}
		if closeErr != nil {
			return nil, fmt.Errorf("close macro index rows: %w", closeErr)
		}
	}
	return out, nil
}

// CHDecisionLogWriter 通过显式列名 PrepareBatch 将完整决策留痕写入 echelonfi.model_decisions。
type CHDecisionLogWriter struct {
	client *ch.Client
}

// NewCHDecisionLogWriter 构造 ClickHouse 决策日志写入器。
func NewCHDecisionLogWriter(client *ch.Client) *CHDecisionLogWriter {
	return &CHDecisionLogWriter{client: client}
}

var modelDecisionColumns = []string{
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

// WriteDecisionLog 按显式列名写入单条不可变决策记录至 echelonfi.model_decisions。
func (w *CHDecisionLogWriter) WriteDecisionLog(ctx context.Context, rec DecisionLogRecord) error {
	insertSQL, err := ch.BuildExplicitInsertSQL("echelonfi.model_decisions", modelDecisionColumns)
	if err != nil {
		return fmt.Errorf("build model_decisions insert sql: %w", err)
	}
	batch, err := w.client.Conn().PrepareBatch(ctx, insertSQL)
	if err != nil {
		return fmt.Errorf("prepare model_decisions batch: %w", err)
	}
	if appendErr := batch.Append(
		rec.DecisionID,
		rec.SignalID,
		rec.UserID,
		rec.SubscriptionID,
		rec.Network,
		rec.Mode,
		rec.ExperimentRoundID,
		rec.AsOfMs,
		rec.TraderAddress,
		rec.Coin,
		rec.AssetClass,
		rec.Side,
		rec.SignalAction,
		rec.RiskPreference,
		rec.ModelName,
		fixedHex16(rec.AssemblerHash),
		fixedHex64(rec.QuestionsHash),
		nonNilStrings(rec.MatchedSkillIDs),
		fixedHex16Slice(rec.SkillDigests),
		fixedHex64(rec.PromptHash),
		rec.FeaturesJSON,
		rec.AssembledPromptInput,
		rec.QuestionsJSON,
		rec.ModelStatus,
		rec.LatencyMs,
		rec.ResponseJSON,
		rec.ErrorMessage,
		rec.FollowProbability,
		rec.RiskScore1To5,
		rec.RawExpectedMultiplier,
		rec.MaxOpenSlippageBps,
		rec.FinalAction,
		rec.FinalSizeMultiplier,
		rec.IsBoosted,
		rec.DecisionBasis,
		nonNilStrings(rec.HardVetoReasons),
		rec.CreatedAtMs,
	); appendErr != nil {
		if abortErr := batch.Abort(); abortErr != nil {
			return fmt.Errorf("append model_decisions row: %w (abort: %w)", appendErr, abortErr)
		}
		return fmt.Errorf("append model_decisions row: %w", appendErr)
	}
	if sendErr := batch.Send(); sendErr != nil {
		return fmt.Errorf("send model_decisions batch: %w", sendErr)
	}
	return nil
}

func fixedHex16(raw string) string {
	return padOrTrim(raw, 16)
}

func fixedHex64(raw string) string {
	return padOrTrim(raw, 64)
}

func fixedHex16Slice(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	out := make([]string, len(in))
	for i, s := range in {
		out[i] = fixedHex16(s)
	}
	return out
}

func padOrTrim(raw string, size int) string {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == size {
		return trimmed
	}
	if len(trimmed) > size {
		return trimmed[:size]
	}
	return trimmed + strings.Repeat("0", size-len(trimmed))
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}
