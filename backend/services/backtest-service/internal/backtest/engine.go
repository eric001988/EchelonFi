package backtest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/pkg/copymath"
	"echelonfi/pkg/decisionproto"
	"github.com/shopspring/decimal"
)

const (
	defaultSingleCoinMarginRatio = "0.1400"
	defaultTotalMarginRatio      = "0.7000"
	defaultMaxConcurrentPos      = 8
	defaultStopLossPctStr        = "0.0600"
	defaultRiskPreference        = "balanced"
	candle1hLookbackMs           = int64(80 * 60 * 60 * 1000)
)

// JobConfig 描述回测任务冻结的 config_snapshot 参数。
type JobConfig struct {
	WhaleAddresses         []string        `json:"whale_addresses"`
	Coins                  []string        `json:"coins,omitempty"`
	CandleInterval         string          `json:"candle_interval,omitempty"`
	InitialEquityUSDC      decimal.Decimal `json:"initial_equity_usdc"`
	Leverage               decimal.Decimal `json:"leverage"`
	SizingMode             string          `json:"sizing_mode,omitempty"`
	FixedMarginUSDC        decimal.Decimal `json:"fixed_margin_usdc,omitempty"`
	EquityPct              decimal.Decimal `json:"equity_pct,omitempty"`
	WhaleEquityUSDC        decimal.Decimal `json:"whale_equity_usdc,omitempty"`
	ScaleFactor            decimal.Decimal `json:"scale_factor,omitempty"`
	MaxSingleMarginRatio   decimal.Decimal `json:"max_single_margin_ratio"`
	MaxTotalMarginRatio    decimal.Decimal `json:"max_total_margin_ratio,omitempty"`
	MaxConcurrentPositions int             `json:"max_concurrent_positions,omitempty"`
	AddCooldownMs          int64           `json:"add_cooldown_ms,omitempty"`
	StopLossPct            decimal.Decimal `json:"stop_loss_pct,omitempty"`
	RiskPreference         string          `json:"risk_preference,omitempty"`
	UserMaxSlippageBps     uint32          `json:"user_max_slippage_bps,omitempty"`
	AntiKnifeFloorBps      uint32          `json:"anti_knife_floor_bps,omitempty"`
	TakerFeeBps            decimal.Decimal `json:"taker_fee_bps,omitempty"`
	BuilderFeeBps          decimal.Decimal `json:"builder_fee_bps,omitempty"`
	SimSlippageBps         decimal.Decimal `json:"sim_slippage_bps,omitempty"`
	SzDecimals             int32           `json:"sz_decimals,omitempty"`
	RulesetHash            string          `json:"ruleset_hash,omitempty"`
	SkillDigests           []string        `json:"skill_digests,omitempty"`
	UseModel               *bool             `json:"use_model,omitempty"`
	EnableEnhancedPrompt   bool              `json:"enable_enhanced_prompt,omitempty"`
	MaxModelCalls          int               `json:"max_model_calls,omitempty"`
	FollowDirection        string            `json:"follow_direction,omitempty"`
	WhaleDirections        map[string]string `json:"whale_directions,omitempty"`
}

func (c JobConfig) directionFor(trader string) string {
	a := strings.ToLower(strings.TrimSpace(trader))
	if c.WhaleDirections != nil {
		if d := strings.ToLower(strings.TrimSpace(c.WhaleDirections[a])); d == "reverse" || d == "forward" {
			return d
		}
	}
	if strings.EqualFold(strings.TrimSpace(c.FollowDirection), "reverse") {
		return "reverse"
	}
	return "forward"
}

func flipTraderFill(sig ch.TraderFillRow) ch.TraderFillRow {
	out := sig
	switch strings.ToUpper(strings.TrimSpace(out.Side)) {
	case "B", "BUY":
		out.Side = "A"
	case "A", "S", "SELL":
		out.Side = "B"
	}
	d := strings.TrimSpace(out.Dir)
	switch {
	case strings.EqualFold(d, "Open Long"):
		out.Dir = "Open Short"
	case strings.EqualFold(d, "Open Short"):
		out.Dir = "Open Long"
	case strings.EqualFold(d, "Close Long"):
		out.Dir = "Close Short"
	case strings.EqualFold(d, "Close Short"):
		out.Dir = "Close Long"
	case strings.EqualFold(d, "Long > Short"):
		out.Dir = "Short > Long"
	case strings.EqualFold(d, "Short > Long"):
		out.Dir = "Long > Short"
	case strings.EqualFold(d, "Buy"):
		out.Dir = "Sell"
	case strings.EqualFold(d, "Sell"):
		out.Dir = "Buy"
	}
	// 反向跟单必须同步翻转 StartPosition 与 ClosedPnl，否则加仓判定与交易员历史特征符号全错。
	out.StartPosition = out.StartPosition.Neg()
	out.ClosedPnl = out.ClosedPnl.Neg()
	return out
}

// ParseJobConfig 解析并校验冻结的 config_snapshot JSON（入口校验一次，内部直接流转）。
func ParseJobConfig(raw []byte) (JobConfig, error) {
	var cfg JobConfig
	if len(raw) == 0 {
		return JobConfig{}, fmt.Errorf("%w: config_snapshot is empty", ErrInvalidConfig)
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return JobConfig{}, fmt.Errorf("%w: unmarshal config_snapshot: %w", ErrInvalidConfig, err)
	}
	if len(cfg.WhaleAddresses) == 0 {
		return JobConfig{}, fmt.Errorf("%w: whale_addresses must not be empty", ErrInvalidConfig)
	}
	normalized := make([]string, 0, len(cfg.WhaleAddresses))
	seen := make(map[string]struct{}, len(cfg.WhaleAddresses))
	for _, addr := range cfg.WhaleAddresses {
		a := strings.ToLower(strings.TrimSpace(addr))
		if a == "" {
			continue
		}
		if _, dup := seen[a]; dup {
			continue
		}
		seen[a] = struct{}{}
		normalized = append(normalized, a)
	}
	if len(normalized) == 0 {
		return JobConfig{}, fmt.Errorf("%w: no valid whale address", ErrInvalidConfig)
	}
	slices.Sort(normalized)
	cfg.WhaleAddresses = normalized

	if cfg.CandleInterval == "" {
		cfg.CandleInterval = DefaultCandleInterval
	}
	if cfg.InitialEquityUSDC.LessThanOrEqual(decimal.Zero) {
		cfg.InitialEquityUSDC = decimal.NewFromInt(10_000)
	}
	if cfg.Leverage.LessThanOrEqual(decimal.Zero) {
		cfg.Leverage = decimal.NewFromInt(5)
	}
	if cfg.SizingMode == "" {
		cfg.SizingMode = string(copymath.SizingModeFixedMargin)
	}
	switch copymath.SizingMode(cfg.SizingMode) {
	case copymath.SizingModeProportional:
		if cfg.FixedMarginUSDC.IsPositive() || cfg.EquityPct.IsPositive() {
			return JobConfig{}, fmt.Errorf("%w: proportional sizing_mode is mutually exclusive with fixed_margin_usdc and equity_pct", ErrInvalidConfig)
		}
	case copymath.SizingModeFixedMargin:
		if cfg.FixedMarginUSDC.IsPositive() && cfg.EquityPct.IsPositive() {
			return JobConfig{}, fmt.Errorf("%w: fixed_margin_usdc and equity_pct are mutually exclusive", ErrInvalidConfig)
		}
		if cfg.FixedMarginUSDC.LessThanOrEqual(decimal.Zero) && cfg.EquityPct.LessThanOrEqual(decimal.Zero) {
			cfg.FixedMarginUSDC = cfg.InitialEquityUSDC.Mul(decimal.RequireFromString("0.05"))
		}
	default:
		return JobConfig{}, fmt.Errorf("%w: unsupported sizing_mode %q", ErrInvalidConfig, cfg.SizingMode)
	}
	if cfg.WhaleEquityUSDC.LessThanOrEqual(decimal.Zero) {
		cfg.WhaleEquityUSDC = decimal.NewFromInt(100_000)
	}
	if cfg.ScaleFactor.LessThanOrEqual(decimal.Zero) {
		cfg.ScaleFactor = decimal.NewFromInt(1)
	}
	hardCap := decimal.RequireFromString(copymath.MaxSingleMarginRatioHardCap)
	if cfg.MaxSingleMarginRatio.LessThanOrEqual(decimal.Zero) {
		cfg.MaxSingleMarginRatio = decimal.RequireFromString(defaultSingleCoinMarginRatio)
	}
	if cfg.MaxSingleMarginRatio.GreaterThan(hardCap) {
		return JobConfig{}, fmt.Errorf("%w: max_single_margin_ratio %s exceeds hard cap %s", ErrInvalidConfig, cfg.MaxSingleMarginRatio.String(), copymath.MaxSingleMarginRatioHardCap)
	}
	if cfg.MaxTotalMarginRatio.LessThanOrEqual(decimal.Zero) || cfg.MaxTotalMarginRatio.GreaterThan(decimal.NewFromInt(1)) {
		cfg.MaxTotalMarginRatio = decimal.RequireFromString(defaultTotalMarginRatio)
	}
	if cfg.MaxConcurrentPositions < 0 {
		cfg.MaxConcurrentPositions = 0
	}
	if cfg.StopLossPct.IsZero() {
		cfg.StopLossPct = decimal.RequireFromString(defaultStopLossPctStr)
	}
	if cfg.StopLossPct.IsNegative() || cfg.StopLossPct.GreaterThanOrEqual(decimal.NewFromInt(1)) {
		return JobConfig{}, fmt.Errorf("%w: stop_loss_pct must be in [0, 1)", ErrInvalidConfig)
	}
	if strings.TrimSpace(cfg.RiskPreference) == "" {
		cfg.RiskPreference = defaultRiskPreference
	}
	if cfg.UserMaxSlippageBps == 0 {
		cfg.UserMaxSlippageBps = copymath.SlippageBpsWide
	}
	if cfg.UserMaxSlippageBps > copymath.SlippageBpsExtended {
		cfg.UserMaxSlippageBps = copymath.SlippageBpsExtended
	}
	if cfg.AntiKnifeFloorBps == 0 {
		cfg.AntiKnifeFloorBps = copymath.DefaultAntiKnifeFloorBps
	}
	if cfg.TakerFeeBps.IsNegative() {
		return JobConfig{}, fmt.Errorf("%w: taker_fee_bps must be non-negative", ErrInvalidConfig)
	}
	if cfg.TakerFeeBps.IsZero() {
		cfg.TakerFeeBps = decimal.RequireFromString("4.5")
	}
	if cfg.BuilderFeeBps.IsNegative() {
		cfg.BuilderFeeBps = decimal.Zero
	}
	if cfg.SimSlippageBps.IsNegative() {
		cfg.SimSlippageBps = decimal.Zero
	}
	if cfg.SzDecimals < 0 {
		cfg.SzDecimals = 0
	}
	if cfg.SzDecimals == 0 {
		cfg.SzDecimals = 4
	}
	return cfg, nil
}

func (c JobConfig) modelEnabled() bool {
	if c.UseModel == nil {
		return true
	}
	return *c.UseModel
}

// Position 为单锦鲤+单币种永续模拟持仓（纯 decimal 精确账本）。
type Position struct {
	TraderAddress string          `json:"trader_address,omitempty"`
	Coin          string          `json:"coin"`
	IsLong        bool            `json:"is_long"`
	Size          decimal.Decimal `json:"size"`
	EntryPx       decimal.Decimal `json:"entry_px"`
	MarginUsed    decimal.Decimal `json:"margin_used"`
	LastMarkPx    decimal.Decimal `json:"last_mark_px"`
	StopLossPx    decimal.Decimal `json:"stop_loss_px,omitempty"`
	LiqPx         decimal.Decimal `json:"liq_px,omitempty"`
}

// LedgerState 记录单条模拟账户（blind 或 model）的完整可序列化状态。
type LedgerState struct {
	CashUSDC         decimal.Decimal     `json:"cash_usdc"`
	RealizedPnlUSDC  decimal.Decimal     `json:"realized_pnl_usdc"`
	TotalFeesUSDC    decimal.Decimal     `json:"total_fees_usdc"`
	TotalSlipUSDC    decimal.Decimal     `json:"total_slip_usdc"`
	PeakEquityUSDC   decimal.Decimal     `json:"peak_equity_usdc"`
	MaxDrawdownPct   decimal.Decimal     `json:"max_drawdown_pct"`
	TradeCount       int64               `json:"trade_count"`
	SkipCount        int64               `json:"skip_count"`
	WinCount         int64               `json:"win_count"`
	LiquidationCount int64               `json:"liquidation_count"`
	StopLossCount    int64               `json:"stop_loss_count"`
	LastAddMs        map[string]int64    `json:"last_add_ms,omitempty"`
	Positions        map[string]Position `json:"positions"`
}

func newLedgerState(initialEquity decimal.Decimal) LedgerState {
	return LedgerState{
		CashUSDC:       initialEquity,
		PeakEquityUSDC: initialEquity,
		LastAddMs:      make(map[string]int64),
		Positions:      make(map[string]Position),
	}
}

func positionKey(trader, coin string) string {
	return strings.ToLower(strings.TrimSpace(trader)) + ":" + coin
}

func (l *LedgerState) coinMarginUsed(coin string) decimal.Decimal {
	total := decimal.Zero
	for _, pos := range l.Positions {
		if pos.Coin == coin {
			total = total.Add(pos.MarginUsed)
		}
	}
	return total
}

func (l *LedgerState) totalMarginUsed() decimal.Decimal {
	total := decimal.Zero
	for _, pos := range l.Positions {
		total = total.Add(pos.MarginUsed)
	}
	return total
}

// Equity 计算当前市值重估总权益 = 现金 + 占用保证金 + 未实现盈亏。
func (l *LedgerState) Equity() decimal.Decimal {
	total := l.CashUSDC
	for _, pos := range l.Positions {
		mark := pos.LastMarkPx
		if mark.LessThanOrEqual(decimal.Zero) {
			mark = pos.EntryPx
		}
		var upnl decimal.Decimal
		if pos.IsLong {
			upnl = mark.Sub(pos.EntryPx).Mul(pos.Size)
		} else {
			upnl = pos.EntryPx.Sub(mark).Mul(pos.Size)
		}
		total = total.Add(pos.MarginUsed).Add(upnl)
	}
	return total
}

func (l *LedgerState) updateDrawdown() {
	eq := l.Equity()
	if eq.GreaterThan(l.PeakEquityUSDC) {
		l.PeakEquityUSDC = eq
	}
	if l.PeakEquityUSDC.IsPositive() {
		dd := l.PeakEquityUSDC.Sub(eq).Div(l.PeakEquityUSDC).Mul(decimal.NewFromInt(100))
		if dd.GreaterThan(l.MaxDrawdownPct) {
			l.MaxDrawdownPct = dd
		}
	}
}

// PortfolioCheckpoint 为落入 backtest.job_checkpoints.portfolio_state 的双账本快照。
type PortfolioCheckpoint struct {
	Blind LedgerState `json:"blind"`
	Model LedgerState `json:"model"`
}

// MetricsAccumulator 为落入 backtest.job_checkpoints.metrics_acc 的累计统计快照。
type MetricsAccumulator struct {
	CacheHits       int64 `json:"cache_hits"`
	ModelCalls      int64 `json:"model_calls"`
	DegradedCalls   int64 `json:"degraded_calls"`
	BackfilledFills int64 `json:"backfilled_fills"`
}

// TradeEventRecord 为逐笔写入 backtest.job_events 的完整决策与执行事件。
type TradeEventRecord struct {
	SignalID        string          `json:"signal_id"`
	TimestampMs     int64           `json:"timestamp_ms"`
	TraderAddress   string          `json:"trader_address"`
	Coin            string          `json:"coin"`
	Side            string          `json:"side"`
	Dir             string          `json:"dir"`
	SignalPx        decimal.Decimal `json:"signal_px"`
	PromptText      string          `json:"prompt_text"`
	PromptHash      string          `json:"prompt_hash"`
	QuestionsHash   string          `json:"questions_hash"`
	RawResponse     string          `json:"raw_response"`
	CacheHit        bool            `json:"cache_hit"`
	ModelDegraded   bool            `json:"model_degraded"`
	ModelAction     string          `json:"model_action"`
	ModelSlippage   string          `json:"model_slippage_band"`
	ModelSizeMult   decimal.Decimal `json:"model_size_multiplier"`
	ModelPositionSz decimal.Decimal `json:"model_position_size"`
	ModelExecPx     decimal.Decimal `json:"model_exec_px"`
	ModelTradePnl   decimal.Decimal `json:"model_trade_pnl_usdc"`
	ModelEquity     decimal.Decimal `json:"model_equity_usdc"`
	BlindPositionSz decimal.Decimal `json:"blind_position_size"`
	BlindExecPx     decimal.Decimal `json:"blind_exec_px"`
	BlindTradePnl   decimal.Decimal `json:"blind_trade_pnl_usdc"`
	BlindEquity     decimal.Decimal `json:"blind_equity_usdc"`
	Reason          string          `json:"reason,omitempty"`
}

// LedgerSummary 为单条策略账本的汇总指标。
type LedgerSummary struct {
	InitialEquityUSDC decimal.Decimal `json:"initial_equity_usdc"`
	FinalEquityUSDC   decimal.Decimal `json:"final_equity_usdc"`
	TotalReturnPct    decimal.Decimal `json:"total_return_pct"`
	RealizedPnlUSDC   decimal.Decimal `json:"realized_pnl_usdc"`
	MaxDrawdownPct    decimal.Decimal `json:"max_drawdown_pct"`
	TotalFeesUSDC     decimal.Decimal `json:"total_fees_usdc"`
	TotalSlipUSDC     decimal.Decimal `json:"total_slip_usdc"`
	TradeCount        int64           `json:"trade_count"`
	SkipCount         int64           `json:"skip_count"`
	WinCount          int64           `json:"win_count"`
	LiquidationCount  int64           `json:"liquidation_count"`
	StopLossCount     int64           `json:"stop_loss_count"`
}

// SimulationSummary 为回测完成后的双轨对照汇总指标（纯 decimal）。
type SimulationSummary struct {
	Network              string        `json:"network"`
	WindowStartMs        int64         `json:"window_start_ms"`
	WindowEndMs          int64         `json:"window_end_ms"`
	ProcessedEvents      int64         `json:"processed_events"`
	ResumedFromProcessed int64         `json:"resumed_from_processed,omitempty"`
	Blind                LedgerSummary `json:"blind"`
	Model                LedgerSummary `json:"model"`
	AlphaEquityUSDC      decimal.Decimal `json:"alpha_equity_usdc"`
	AlphaReturnPct       decimal.Decimal `json:"alpha_return_pct"`
	CacheHits            int64         `json:"cache_hits"`
	ModelCalls           int64         `json:"model_calls"`
	DegradedCalls        int64         `json:"degraded_calls"`
	BackfilledFills      int64         `json:"backfilled_fills"`
}

// EngineSnapshot 描述引擎向外汇报断点与事件的回调入参。
type EngineSnapshot struct {
	CursorTimeMs    int64
	CursorSignalID  string
	ProcessedEvents int64
	TotalEvents     int64
	Portfolio       PortfolioCheckpoint
	Metrics         MetricsAccumulator
}

// EngineHooks 允许 runner 注入断点持久化、事件写入与进度通知回调。
type EngineHooks struct {
	OnTradeEvent func(ctx context.Context, ev TradeEventRecord, snap EngineSnapshot) error
	OnCheckpoint func(ctx context.Context, snap EngineSnapshot, force bool) error
}

// InitialState 描述从 checkpoint 恢复时的初始状态。
type InitialState struct {
	CursorTimeMs    int64
	CursorSignalID  string
	ProcessedEvents int64
	Portfolio       PortfolioCheckpoint
	Metrics         MetricsAccumulator
}

// EngineInput 描述单次回测仿真运行输入。
type EngineInput struct {
	JobID         string
	UserID        string
	Network       string
	WindowStartMs int64
	WindowEndMs   int64
	Config        JobConfig
	Resume        *InitialState
}

// EngineResult 描述仿真运行输出。
type EngineResult struct {
	Summary SimulationSummary
	Events  []TradeEventRecord
	Final   EngineSnapshot
}

// Engine 为严格 PIT 的多锦鲤组合模拟器，同时对照「无模型盲跟」与「带决策模型」。
type Engine struct {
	market     MarketStore
	backfiller HistoryBackfiller
	evaluator  *CachedDecisionEvaluator
	logger     *slog.Logger
}

// NewEngine 构造回测引擎。
func NewEngine(market MarketStore, backfiller HistoryBackfiller, evaluator *CachedDecisionEvaluator, logger *slog.Logger) *Engine {
	if logger == nil {
		logger = slog.Default()
	}
	return &Engine{
		market:     market,
		backfiller: backfiller,
		evaluator:  evaluator,
		logger:     logger,
	}
}

// LoadWindowData 加载指定窗口内全部非现货锦鲤历史成交、已去重 K 线与脱敏情报。
func (e *Engine) LoadWindowData(
	ctx context.Context,
	network string,
	windowStartMs, windowEndMs int64,
	cfg JobConfig,
) (signals []ch.TraderFillRow, candles []ch.MarketCandleRow, intel []ch.AnonymizedIntelRow, backfilledCount int64, err error) {
	signals, candles, _, intel, backfilledCount, err = e.loadWindowDataMulti(ctx, network, windowStartMs, windowEndMs, cfg)
	return signals, candles, intel, backfilledCount, err
}

func (e *Engine) loadWindowDataMulti(
	ctx context.Context,
	network string,
	windowStartMs, windowEndMs int64,
	cfg JobConfig,
) (signals []ch.TraderFillRow, candles1h []ch.MarketCandleRow, candles15m []ch.MarketCandleRow, intel []ch.AnonymizedIntelRow, backfilledCount int64, err error) {
	// 用户决策 2：全部历史数据（成交/K 线/情报）统一来自主网，严禁误打测试网 REST 污染切片库。
	netName := "mainnet"
	if strings.EqualFold(strings.TrimSpace(network), "testnet") {
		e.logger.Info("backtest forcing mainnet historical signal dataset for testnet execution target",
			slog.String("requested_network", network),
		)
	}
	signals = make([]ch.TraderFillRow, 0)
	coinSet := make(map[string]struct{}, len(cfg.Coins))
	for _, c := range cfg.Coins {
		if trimmed := strings.TrimSpace(c); trimmed != "" {
			coinSet[trimmed] = struct{}{}
		}
	}

	for _, trader := range cfg.WhaleAddresses {
		rows, readErr := e.market.ReadWhaleFillsPIT(ctx, ch.WhaleFillsPITQuery{
			Network:       netName,
			TraderAddress: trader,
			FromMs:        windowStartMs,
			CutoffMs:      windowEndMs,
			Limit:         50000,
		})
		if readErr != nil {
			return nil, nil, nil, nil, 0, fmt.Errorf("read whale fills for %s: %w", trader, readErr)
		}
		if len(rows) == 0 && e.backfiller != nil {
			filled, slicesToWrite, bfErr := e.backfiller.BackfillWhaleFills(ctx, netName, trader, windowStartMs, windowEndMs)
			if bfErr != nil {
				e.logger.Warn("backfill whale fills failed",
					slog.String("trader", trader),
					slog.String("network", netName),
					slog.String("error", bfErr.Error()),
				)
			} else if len(filled) > 0 {
				if len(slicesToWrite) > 0 {
					if writeErr := e.market.WriteMarketTradesSlice(ctx, slicesToWrite); writeErr != nil {
						return nil, nil, nil, nil, 0, fmt.Errorf("persist backfilled market trade slices for %s: %w", trader, writeErr)
					}
				}
				rows = filled
				backfilledCount += int64(len(filled))
			}
		}
		for _, r := range rows {
			if r.FillTimeMs < windowStartMs || r.FillTimeMs > windowEndMs {
				continue
			}
			// 过滤纯现货成交（如 @151 / @156），避免按永续杠杆开多。
			if isSpotCoin(r.Coin) || strings.EqualFold(r.MarketType, "spot") {
				continue
			}
			if len(coinSet) > 0 {
				if _, ok := coinSet[r.Coin]; !ok {
					continue
				}
			}
			signals = append(signals, r)
		}
	}

	slices.SortFunc(signals, func(a, b ch.TraderFillRow) int {
		if a.FillTimeMs != b.FillTimeMs {
			if a.FillTimeMs < b.FillTimeMs {
				return -1
			}
			return 1
		}
		if cmp := strings.Compare(strings.ToLower(a.TraderAddress), strings.ToLower(b.TraderAddress)); cmp != 0 {
			return cmp
		}
		if a.Tid < b.Tid {
			return -1
		}
		if a.Tid > b.Tid {
			return 1
		}
		return 0
	})

	activeCoins := cfg.Coins
	if len(activeCoins) == 0 {
		seenCoins := make(map[string]struct{})
		for _, s := range signals {
			seenCoins[s.Coin] = struct{}{}
		}
		activeCoins = make([]string, 0, len(seenCoins))
		for c := range seenCoins {
			activeCoins = append(activeCoins, c)
		}
		slices.Sort(activeCoins)
	}

	candleFrom := max(windowStartMs-candle1hLookbackMs, 0)
	primaryInterval := cfg.CandleInterval
	primary, readErr := e.readAndBackfillCandles(ctx, netName, primaryInterval, candleFrom, windowEndMs, activeCoins)
	if readErr != nil {
		return nil, nil, nil, nil, 0, readErr
	}
	if primaryInterval == "1h" {
		candles1h = dedupMarketCandles(primary)
		candles15m, _ = e.readCandlesOptional(ctx, netName, "15m", max(windowStartMs-DefaultCandleLookbackMs, 0), windowEndMs, activeCoins)
	} else {
		candles15m = dedupMarketCandles(primary)
		raw1h, err1h := e.readAndBackfillCandles(ctx, netName, "1h", candleFrom, windowEndMs, activeCoins)
		if err1h == nil && len(raw1h) > 0 {
			candles1h = dedupMarketCandles(raw1h)
		} else if primaryInterval == "15m" && len(candles15m) > 0 {
			e.logger.Warn("1h candles unavailable, resampling from closed 15m candles",
				slog.Any("error", err1h),
				slog.Int("candles_15m", len(candles15m)),
			)
			candles1h = resample15mTo1h(candles15m)
		} else if err1h != nil {
			return nil, nil, nil, nil, 0, fmt.Errorf("read 1h candles pit: %w", err1h)
		}
	}

	intelFrom := max(windowStartMs-DefaultIntelLookbackMs, 0)
	intel, err = e.market.ReadAnonymizedIntelPIT(ctx, ch.AnonymizedIntelPITQuery{
		FromMs:   intelFrom,
		CutoffMs: windowEndMs,
		Limit:    5000,
	})
	if err != nil {
		return nil, nil, nil, nil, 0, fmt.Errorf("read anonymized intel pit: %w", err)
	}
	return signals, candles1h, candles15m, intel, backfilledCount, nil
}

func (e *Engine) readAndBackfillCandles(ctx context.Context, network, interval string, fromMs, cutoffMs int64, coins []string) ([]ch.MarketCandleRow, error) {
	if len(coins) == 0 {
		return nil, nil
	}
	candleWriter, canWrite := e.market.(CandleWriter)
	all := make([]ch.MarketCandleRow, 0)
	// 按单币种读取避免多币种共享 Limit 造成静默截断，并在缺失时逐币补拉。
	for _, coin := range coins {
		rows, err := e.market.ReadMarketCandlesPIT(ctx, ch.MarketCandlesPITQuery{
			Network:  network,
			Interval: interval,
			FromMs:   fromMs,
			CutoffMs: cutoffMs,
			Coins:    []string{coin},
			Limit:    50000,
		})
		if err != nil {
			return nil, fmt.Errorf("read market candles (%s %s) pit: %w", coin, interval, err)
		}
		if len(rows) == 0 && e.backfiller != nil {
			fetched, bfErr := e.backfiller.BackfillCandles(ctx, network, coin, interval, fromMs, cutoffMs)
			if bfErr != nil {
				e.logger.Warn("backfill candles failed", slog.String("coin", coin), slog.String("interval", interval), slog.String("error", bfErr.Error()))
				continue
			}
			if len(fetched) > 0 {
				if canWrite {
					if writeErr := candleWriter.WriteMarketCandles(ctx, fetched); writeErr != nil {
						return nil, fmt.Errorf("persist backfilled candles for %s: %w", coin, writeErr)
					}
				}
				rows = fetched
			}
		}
		all = append(all, rows...)
	}
	return all, nil
}

func (e *Engine) readCandlesOptional(ctx context.Context, network, interval string, fromMs, cutoffMs int64, coins []string) ([]ch.MarketCandleRow, error) {
	if len(coins) == 0 {
		return nil, nil
	}
	all := make([]ch.MarketCandleRow, 0)
	for _, coin := range coins {
		rows, err := e.market.ReadMarketCandlesPIT(ctx, ch.MarketCandlesPITQuery{
			Network:  network,
			Interval: interval,
			FromMs:   fromMs,
			CutoffMs: cutoffMs,
			Coins:    []string{coin},
			Limit:    50000,
		})
		if err != nil {
			return nil, err
		}
		all = append(all, rows...)
	}
	return dedupMarketCandles(all), nil
}

// resample15mTo1h 仅在 1h 缺失时将严格已收盘的 15m K 线按 UTC 整点聚合为 1h K 线，避免直接用 15m 冒充 1h。
func resample15mTo1h(candles15m []ch.MarketCandleRow) []ch.MarketCandleRow {
	const hourMs int64 = 60 * 60 * 1000
	type bucketKey struct {
		coin   string
		openMs int64
	}
	buckets := make(map[bucketKey]*ch.MarketCandleRow)
	order := make([]bucketKey, 0)
	for _, c := range candles15m {
		if c.IsClosed != 1 || c.OpenTimeMs <= 0 {
			continue
		}
		k := bucketKey{coin: c.Coin, openMs: (c.OpenTimeMs / hourMs) * hourMs}
		b, ok := buckets[k]
		if !ok {
			copied := c
			copied.Interval = "1h"
			copied.OpenTimeMs = k.openMs
			copied.CloseTimeMs = k.openMs + hourMs
			buckets[k] = &copied
			order = append(order, k)
			continue
		}
		if c.High.GreaterThan(b.High) {
			b.High = c.High
		}
		if c.Low.LessThan(b.Low) {
			b.Low = c.Low
		}
		b.Close = c.Close
		b.Volume = b.Volume.Add(c.Volume)
		b.QuoteVolume = b.QuoteVolume.Add(c.QuoteVolume)
		b.TradeCount += c.TradeCount
	}
	out := make([]ch.MarketCandleRow, 0, len(order))
	for _, k := range order {
		out = append(out, *buckets[k])
	}
	return dedupMarketCandles(out)
}

func dedupMarketCandles(rows []ch.MarketCandleRow) []ch.MarketCandleRow {
	if len(rows) == 0 {
		return nil
	}
	cp := make([]ch.MarketCandleRow, len(rows))
	copy(cp, rows)
	slices.SortFunc(cp, func(a, b ch.MarketCandleRow) int {
		if a.Coin != b.Coin {
			return strings.Compare(a.Coin, b.Coin)
		}
		if a.CloseTimeMs < b.CloseTimeMs {
			return -1
		}
		if a.CloseTimeMs > b.CloseTimeMs {
			return 1
		}
		return 0
	})
	out := make([]ch.MarketCandleRow, 0, len(cp))
	for _, c := range cp {
		if c.IsClosed != 1 || c.CloseTimeMs <= 0 {
			continue
		}
		if n := len(out); n > 0 && out[n-1].Coin == c.Coin && out[n-1].CloseTimeMs == c.CloseTimeMs {
			out[n-1] = c
			continue
		}
		out = append(out, c)
	}
	return out
}

func isSpotCoin(coin string) bool {
	c := strings.TrimSpace(coin)
	return strings.HasPrefix(c, "@") || strings.HasPrefix(c, "#")
}

// Run 执行严格 PIT 组合回测并返回双轨对照结果与逐笔事件。
func (e *Engine) Run(ctx context.Context, in EngineInput, hooks EngineHooks) (EngineResult, error) {
	signals, candles1h, candles15m, intel, backfilledCount, err := e.loadWindowDataMulti(ctx, in.Network, in.WindowStartMs, in.WindowEndMs, in.Config)
	if err != nil {
		return EngineResult{}, err
	}

	var portfolio PortfolioCheckpoint
	var metrics MetricsAccumulator
	var cursorTimeMs int64
	var cursorSignalID string
	var processed int64
	var resumedFrom int64

	if in.Resume != nil {
		portfolio = in.Resume.Portfolio
		if portfolio.Blind.Positions == nil {
			portfolio.Blind.Positions = make(map[string]Position)
		}
		if portfolio.Model.Positions == nil {
			portfolio.Model.Positions = make(map[string]Position)
		}
		if portfolio.Blind.LastAddMs == nil {
			portfolio.Blind.LastAddMs = make(map[string]int64)
		}
		if portfolio.Model.LastAddMs == nil {
			portfolio.Model.LastAddMs = make(map[string]int64)
		}
		metrics = in.Resume.Metrics
		cursorTimeMs = in.Resume.CursorTimeMs
		cursorSignalID = in.Resume.CursorSignalID
		processed = in.Resume.ProcessedEvents
		resumedFrom = processed
	} else {
		portfolio = PortfolioCheckpoint{
			Blind: newLedgerState(in.Config.InitialEquityUSDC),
			Model: newLedgerState(in.Config.InitialEquityUSDC),
		}
		metrics.BackfilledFills = backfilledCount
	}

	policy := decisionproto.DefaultPolicyConfig()
	policy.EnableEnhancedLine = in.Config.EnableEnhancedPrompt
	questionsJSON, questionsHash := decisionproto.CanonicalQuestionsFor(policy.EnableEnhancedLine)
	healthMon := decisionproto.NewScoreHealthMonitor(100, policy.MaxRiskBalanced)

	// 准备按币种分组的极值扫描 K 线索引（15m 优先，缺失时回退 1h）与二分查询索引（消除 O(N*M)）。
	scanBarsByCoin := buildScanBarsByCoin(candles15m, candles1h)
	candles1hByCoin := indexClosedCandlesByCoin(candles1h)
	candles15mByCoin := indexClosedCandlesByCoin(candles15m)
	sortedIntel := sortIntelByPublished(intel)
	lastScanMs := int64(0)
	if in.Resume != nil && cursorTimeMs > 0 {
		lastScanMs = cursorTimeMs
	}

	events := make([]TradeEventRecord, 0, len(signals))
	totalEvents := int64(len(signals))
	netName := normalizeNetwork(in.Network)
	priorByTrader := make(map[string][]ch.TraderFillRow, len(in.Config.WhaleAddresses))

	// 若开启决策模型且挂载评估器，先用纯内存盲跟+前置硬规则预扫去重，再以 8~12 并发预热 prompt_cache。
	var (
		prefetched    map[string]DecisionEvalResult
		prefetchedErr map[string]error
		consumedHash  map[string]bool
	)
	if in.Config.modelEnabled() && e.evaluator != nil && len(signals) > 0 {
		prefetched, prefetchedErr = e.prefetchModelDecisions(
			ctx, in, signals, portfolio.Model, scanBarsByCoin, candles1hByCoin, candles15mByCoin, sortedIntel,
			netName, policy.EnableEnhancedLine, questionsJSON, questionsHash, cursorTimeMs, cursorSignalID,
		)
		consumedHash = make(map[string]bool, len(prefetched))
	}

	for i := range signals {
		sig := signals[i]
		sigTrader := strings.ToLower(strings.TrimSpace(sig.TraderAddress))
		if in.Config.directionFor(sigTrader) == "reverse" {
			sig = flipTraderFill(sig)
		}
		sigID := makeSignalID(sig)
		t := sig.FillTimeMs

		if in.Resume != nil && (t < cursorTimeMs || (t == cursorTimeMs && sigID <= cursorSignalID)) {
			priorByTrader[sigTrader] = append(priorByTrader[sigTrader], sig)
			continue
		}

		if err = ctx.Err(); err != nil {
			snap := EngineSnapshot{
				CursorTimeMs:    cursorTimeMs,
				CursorSignalID:  cursorSignalID,
				ProcessedEvents: processed,
				TotalEvents:     totalEvents,
				Portfolio:       portfolio,
				Metrics:         metrics,
			}
			if hooks.OnCheckpoint != nil {
				if cpErr := hooks.OnCheckpoint(context.WithoutCancel(ctx), snap, true); cpErr != nil {
					return EngineResult{}, errors.Join(fmt.Errorf("engine canceled: %w", err), cpErr)
				}
			}
			return EngineResult{}, fmt.Errorf("engine canceled: %w", err)
		}

		// 在推进到时刻 t 前，使用 (lastScanMs, t] 内已收盘 K 线极值执行物理止损与强平检测。
		if lastScanMs > 0 && t > lastScanMs {
			scanExtremaProtection(&portfolio.Blind, scanBarsByCoin, lastScanMs, t, in.Config)
			scanExtremaProtection(&portfolio.Model, scanBarsByCoin, lastScanMs, t, in.Config)
		}
		if t > lastScanMs {
			lastScanMs = t
		}

		// 更新双方现有持仓市值（严格 <= t 的最新信号价，仅更新当前锦鲤该币种与同币种参考）。
		markPx := sig.Px
		markCoinPositions(&portfolio.Blind, sig.Coin, markPx)
		markCoinPositions(&portfolio.Model, sig.Coin, markPx)

		// 识别平/减仓与反手单。
		isBuy := isBuySide(sig.Side)
		dirLower := strings.ToLower(strings.TrimSpace(sig.Dir))
		posKey := positionKey(sigTrader, sig.Coin)
		isExplicitClose := strings.Contains(dirLower, "close") || dirLower == "sell"
		isFlip := strings.Contains(dirLower, ">")

		// 1) 无模型盲跟轨迹
		blindExecSz, blindExecPx, blindPnl := executeSignal(&portfolio.Blind, sig, in.Config, decimal.NewFromInt(1), decimal.Zero, markPx, isExplicitClose, isFlip)
		portfolio.Blind.updateDrawdown()

		// 2) 带快速决策模型轨迹：平/减仓 100% 豁免模型与开仓滑点护栏；反手单拆为旧仓全平直通 + 新开腿过模型。
		var modelExecSz, modelExecPx, modelPnl decimal.Decimal
		var evalRes DecisionEvalResult
		modelReason := ""
		evalRes.QuestionsHash = questionsHash

		if isExplicitClose {
			modelExecSz, modelExecPx, modelPnl = executeCloseOnly(&portfolio.Model, sig, in.Config, markPx)
			evalRes.Decision = ParsedDecision{Action: "close_exempt", Reasoning: "close/reduce exempt from model"}
			modelReason = "close_exempt"
		} else {
			if isFlip {
				// 先豁免直通全平旧仓，再将新开反向腿送交模型。
				if existing, hasPos := findPosition(&portfolio.Model, posKey, sig.Coin); hasPos && existing.IsLong != isBuy {
					_, _, closePnl := closePositionFull(&portfolio.Model, posKey, sig.Coin, sig, in.Config, markPx)
					modelPnl = modelPnl.Add(closePnl)
				}
			}

			// 严格 PIT 匿名特征（使用二分索引查询 <= t 且 TID < sig.TID 的历史）。
			pit1h := sliceCandlesPIT(candles1hByCoin[sig.Coin], max(t-candle1hLookbackMs, 0), t)
			pit15m := sliceCandlesPIT(candles15mByCoin[sig.Coin], max(t-DefaultCandleLookbackMs, 0), t)
			pitIntel := sliceIntelPIT(sortedIntel, max(t-DefaultIntelLookbackMs, 0), t)
			features := BuildPITFeaturesMulti(t, netName, sig, priorByTrader[sigTrader], pit1h, pit15m, pitIntel, in.Config.RulesetHash, in.Config.SkillDigests)
			promptText, promptHash := AssemblePromptWithMode(features, policy.EnableEnhancedLine)

			// 冷却检查：若同一锦鲤+币种在 AddCooldownMs 内刚加过仓，跳过避免连环拆单耗尽现金。
			cooledDown := false
			if in.Config.AddCooldownMs > 0 && features.Proto.IsAdd {
				if lastMs, ok := portfolio.Model.LastAddMs[posKey]; ok && t-lastMs < in.Config.AddCooldownMs {
					cooledDown = true
				}
			}

			// 前置硬门禁（用户需求 #3 + 决策 3A）：明显跟不了单的情况直接短路跳过，绝不浪费大模型调用与延迟！
			precheckSkipReason := checkOpenPrecheck(&portfolio.Model, in.Config, posKey, sig.Coin, isBuy, isFlip, features.Proto.IsAdd, t, cooledDown)

			maxBudget := in.Config.MaxModelCalls
			if maxBudget <= 0 {
				maxBudget = 1000
			}

			if precheckSkipReason != "" {
				portfolio.Model.SkipCount++
				evalRes = DecisionEvalResult{
					PromptText:    promptText,
					PromptHash:    promptHash,
					QuestionsHash: questionsHash,
					Decision:      ParsedDecision{Action: "skip", SlippageBand: slippageBandReject, Reasoning: precheckSkipReason},
				}
				modelReason = precheckSkipReason
			} else if in.Config.modelEnabled() && e.evaluator != nil && metrics.ModelCalls >= int64(maxBudget) {
				evalRes = DecisionEvalResult{
					PromptText:    promptText,
					PromptHash:    promptHash,
					QuestionsHash: questionsHash,
					Decision:      ParsedDecision{Action: "follow", SlippageBand: slippageBandNormal100, SizeMultiplier: decimal.NewFromInt(1), Degraded: true, Reasoning: "model_budget_exceeded"},
				}
				execSz, execPx, openPnl := executeOpenOrAdd(&portfolio.Model, sig, in.Config, decimal.NewFromInt(1), decimal.Zero, markPx, features.Proto.IsAdd)
				modelExecSz, modelExecPx, modelPnl = execSz, execPx, modelPnl.Add(openPnl)
				metrics.DegradedCalls++
				modelReason = "model_budget_exceeded"
			} else if in.Config.modelEnabled() && e.evaluator != nil {
				var evalErr error
				if pErr, hasErr := prefetchedErr[promptHash]; hasErr {
					evalErr = pErr
				} else if cachedRes, hasCached := prefetched[promptHash]; hasCached {
					evalRes = cachedRes
					if consumedHash[promptHash] {
						evalRes.CacheHit = true
					} else {
						consumedHash[promptHash] = true
					}
				} else {
					evalRes, evalErr = e.evaluator.Evaluate(ctx, in.UserID, promptText, promptHash, questionsJSON, questionsHash, in.Config.UserMaxSlippageBps)
				}
				if evalErr != nil {
					return EngineResult{}, fmt.Errorf("evaluate decision for signal %s: %w", sigID, evalErr)
				}
				if evalRes.CacheHit {
					metrics.CacheHits++
				} else if evalRes.Decision.Degraded {
					metrics.DegradedCalls++
				} else {
					metrics.ModelCalls++
				}
				if evalRes.Decision.HasTailRisk {
					if st := healthMon.Record(evalRes.Decision.TailLossRisk); !st.Healthy {
						e.logger.Warn("decision score distribution health alert",
							slog.String("reason", st.AlertReason),
							slog.Int("samples", st.SampleCount),
							slog.Float64("stddev", st.StdDev),
							slog.Float64("iqr", st.IQR),
							slog.Float64("reject_rate", st.RejectRate),
						)
					}
					pol := policy.EvaluatePolicy(in.Config.RiskPreference, evalRes.Decision.TailLossRisk, features.Proto)
					if pol.Skip {
						portfolio.Model.SkipCount++
						evalRes.Decision.Action = "skip"
						evalRes.Decision.SlippageBand = pol.SlippageBand
						evalRes.Decision.SizeMultiplier = decimal.Zero
						modelReason = pol.Reason
					} else {
						tightSL := decimal.Zero
						if pol.TightStopLossPct > 0 {
							tightSL = decimal.NewFromFloat(pol.TightStopLossPct)
						}
						evalRes.Decision.Action = "follow"
						evalRes.Decision.SlippageBand = pol.SlippageBand
						evalRes.Decision.SizeMultiplier = decimal.NewFromFloat(pol.SizeMultiplier).Round(4)
						modelReason = pol.Reason
						execSz, execPx, openPnl := executeOpenOrAdd(&portfolio.Model, sig, in.Config, evalRes.Decision.SizeMultiplier, tightSL, markPx, features.Proto.IsAdd)
						modelExecSz, modelExecPx, modelPnl = execSz, execPx, modelPnl.Add(openPnl)
					}
				} else if evalRes.Decision.Action == "skip" || evalRes.Decision.SizeMultiplier.LessThanOrEqual(decimal.Zero) {
					portfolio.Model.SkipCount++
					modelReason = evalRes.Decision.Reasoning
					if modelReason == "" {
						modelReason = "model rejected signal"
					}
				} else {
					mult := evalRes.Decision.SizeMultiplier
					if mult.GreaterThan(decimal.NewFromInt(1)) {
						mult = decimal.NewFromInt(1)
					}
					execSz, execPx, openPnl := executeOpenOrAdd(&portfolio.Model, sig, in.Config, mult, decimal.Zero, markPx, features.Proto.IsAdd)
					modelExecSz, modelExecPx, modelPnl = execSz, execPx, modelPnl.Add(openPnl)
					modelReason = evalRes.Decision.Reasoning
				}
			} else {
				evalRes = DecisionEvalResult{
					PromptText:    promptText,
					PromptHash:    promptHash,
					QuestionsHash: questionsHash,
					Decision: ParsedDecision{
						Action:         "follow",
						SlippageBand:   slippageBandNormal100,
						MaxSlippageBps: in.Config.UserMaxSlippageBps,
						SizeMultiplier: decimal.NewFromInt(1),
						RiskScore:      3,
						Reasoning:      "model disabled",
					},
				}
				execSz, execPx, openPnl := executeOpenOrAdd(&portfolio.Model, sig, in.Config, decimal.NewFromInt(1), decimal.Zero, markPx, features.Proto.IsAdd)
				modelExecSz, modelExecPx, modelPnl = execSz, execPx, modelPnl.Add(openPnl)
				modelReason = "model disabled"
			}
		}
		portfolio.Model.updateDrawdown()

		priorByTrader[sigTrader] = append(priorByTrader[sigTrader], sig)
		cursorTimeMs = t
		cursorSignalID = sigID
		processed++

		ev := TradeEventRecord{
			SignalID:        sigID,
			TimestampMs:     t,
			TraderAddress:   sigTrader,
			Coin:            sig.Coin,
			Side:            sig.Side,
			Dir:             sig.Dir,
			SignalPx:        sig.Px,
			PromptText:      evalRes.PromptText,
			PromptHash:      evalRes.PromptHash,
			QuestionsHash:   evalRes.QuestionsHash,
			RawResponse:     evalRes.RawResponse,
			CacheHit:        evalRes.CacheHit,
			ModelDegraded:   evalRes.Decision.Degraded,
			ModelAction:     evalRes.Decision.Action,
			ModelSlippage:   evalRes.Decision.SlippageBand,
			ModelSizeMult:   evalRes.Decision.SizeMultiplier,
			ModelPositionSz: modelExecSz,
			ModelExecPx:     modelExecPx,
			ModelTradePnl:   modelPnl.Round(6),
			ModelEquity:     portfolio.Model.Equity().Round(6),
			BlindPositionSz: blindExecSz,
			BlindExecPx:     blindExecPx,
			BlindTradePnl:   blindPnl.Round(6),
			BlindEquity:     portfolio.Blind.Equity().Round(6),
			Reason:          modelReason,
		}
		events = append(events, ev)

		snap := EngineSnapshot{
			CursorTimeMs:    cursorTimeMs,
			CursorSignalID:  cursorSignalID,
			ProcessedEvents: processed,
			TotalEvents:     totalEvents,
			Portfolio:       portfolio,
			Metrics:         metrics,
		}
		if hooks.OnTradeEvent != nil {
			if hookErr := hooks.OnTradeEvent(ctx, ev, snap); hookErr != nil {
				return EngineResult{}, hookErr
			}
		}
		if hooks.OnCheckpoint != nil {
			if hookErr := hooks.OnCheckpoint(ctx, snap, false); hookErr != nil {
				return EngineResult{}, hookErr
			}
		}
	}

	// 窗尾补扫至 WindowEndMs 并用最后一根已收盘 K 线统一盯市，避免陈旧信号价掩盖穿仓/浮亏。
	if lastScanMs > 0 && in.WindowEndMs > lastScanMs {
		scanExtremaProtection(&portfolio.Blind, scanBarsByCoin, lastScanMs, in.WindowEndMs, in.Config)
		scanExtremaProtection(&portfolio.Model, scanBarsByCoin, lastScanMs, in.WindowEndMs, in.Config)
	}
	markPositionsAtWindowEnd(&portfolio.Blind, scanBarsByCoin, in.WindowEndMs)
	markPositionsAtWindowEnd(&portfolio.Model, scanBarsByCoin, in.WindowEndMs)
	portfolio.Blind.updateDrawdown()
	portfolio.Model.updateDrawdown()

	finalSnap := EngineSnapshot{
		CursorTimeMs:    cursorTimeMs,
		CursorSignalID:  cursorSignalID,
		ProcessedEvents: processed,
		TotalEvents:     totalEvents,
		Portfolio:       portfolio,
		Metrics:         metrics,
	}
	if hooks.OnCheckpoint != nil {
		if hookErr := hooks.OnCheckpoint(ctx, finalSnap, true); hookErr != nil {
			return EngineResult{}, hookErr
		}
	}

	blindSum := buildLedgerSummary(in.Config.InitialEquityUSDC, &portfolio.Blind)
	modelSum := buildLedgerSummary(in.Config.InitialEquityUSDC, &portfolio.Model)
	summary := SimulationSummary{
		Network:              netName,
		WindowStartMs:        in.WindowStartMs,
		WindowEndMs:          in.WindowEndMs,
		ProcessedEvents:      processed,
		ResumedFromProcessed: resumedFrom,
		Blind:                blindSum,
		Model:                modelSum,
		AlphaEquityUSDC:      modelSum.FinalEquityUSDC.Sub(blindSum.FinalEquityUSDC).Round(6),
		AlphaReturnPct:       modelSum.TotalReturnPct.Sub(blindSum.TotalReturnPct).Round(4),
		CacheHits:            metrics.CacheHits,
		ModelCalls:           metrics.ModelCalls,
		DegradedCalls:        metrics.DegradedCalls,
		BackfilledFills:      metrics.BackfilledFills,
	}
	return EngineResult{
		Summary: summary,
		Events:  events,
		Final:   finalSnap,
	}, nil
}

func buildScanBarsByCoin(candles15m, candles1h []ch.MarketCandleRow) map[string][]ch.MarketCandleRow {
	out := make(map[string][]ch.MarketCandleRow)
	has15m := make(map[string]bool)
	for _, c := range candles15m {
		out[c.Coin] = append(out[c.Coin], c)
		has15m[c.Coin] = true
	}
	for _, c := range candles1h {
		if !has15m[c.Coin] {
			out[c.Coin] = append(out[c.Coin], c)
		}
	}
	return out
}

func computeMMR(leverage decimal.Decimal) decimal.Decimal {
	half := decimal.RequireFromString("0.5")
	floor := decimal.RequireFromString("0.005")
	if leverage.LessThanOrEqual(decimal.Zero) {
		return floor
	}
	mmr := half.Div(leverage)
	if mmr.LessThan(floor) {
		return floor
	}
	return mmr
}

func computeLiqPrice(entryPx, leverage decimal.Decimal, isLong bool) decimal.Decimal {
	mmr := computeMMR(leverage)
	invLev := decimal.NewFromInt(1).Div(leverage)
	denom := decimal.NewFromInt(1)
	if isLong {
		denom = denom.Sub(mmr)
		if denom.LessThanOrEqual(decimal.Zero) {
			return decimal.Zero
		}
		return entryPx.Mul(decimal.NewFromInt(1).Sub(invLev)).Div(denom)
	}
	denom = denom.Add(mmr)
	return entryPx.Mul(decimal.NewFromInt(1).Add(invLev)).Div(denom)
}

func computeProtectedStopPrice(entryPx, stopPct, leverage decimal.Decimal, isLong bool) decimal.Decimal {
	if stopPct.LessThanOrEqual(decimal.Zero) || entryPx.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero
	}
	// 物理护栏：止损距离不得超过 0.8 * 强平距离，防高杠杆固定宽止损失效。
	mmr := computeMMR(leverage)
	invLev := decimal.NewFromInt(1).Div(leverage)
	liqDist := invLev.Sub(mmr).Abs()
	maxStop := liqDist.Mul(decimal.RequireFromString("0.8"))
	effStop := stopPct
	if maxStop.IsPositive() && effStop.GreaterThan(maxStop) {
		effStop = maxStop
	}
	px, err := copymath.ComputeStopLossTriggerPx(entryPx, effStop, isLong)
	if err != nil {
		return decimal.Zero
	}
	return px
}

func scanExtremaProtection(l *LedgerState, barsByCoin map[string][]ch.MarketCandleRow, fromMs, toMs int64, cfg JobConfig) {
	if len(l.Positions) == 0 {
		return
	}
	bpsDenom := decimal.NewFromInt(10_000)
	feeRatio := cfg.TakerFeeBps.Add(cfg.BuilderFeeBps).Div(bpsDenom)

	keys := make([]string, 0, len(l.Positions))
	for k := range l.Positions {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	for _, k := range keys {
		pos := l.Positions[k]
		bars := barsByCoin[pos.Coin]
		for _, bar := range bars {
			// 仅扫描开仓/上次扫描时刻之后完整开始的 K 线，避免新开仓被当根 K 线开仓前插针误触发止损/强平。
			if bar.OpenTimeMs < fromMs || bar.CloseTimeMs <= fromMs || bar.CloseTimeMs > toMs {
				continue
			}
			// 优先检测强平，再检测物理止损（同一 bar 内以最保守顺序结算）。
			if pos.LiqPx.IsPositive() {
				liqHit := (pos.IsLong && bar.Low.LessThanOrEqual(pos.LiqPx)) || (!pos.IsLong && bar.High.GreaterThanOrEqual(pos.LiqPx))
				if liqHit {
					loss := pos.MarginUsed
					l.RealizedPnlUSDC = l.RealizedPnlUSDC.Sub(loss)
					l.LiquidationCount++
					l.TradeCount++
					delete(l.Positions, k)
					break
				}
			}
			if pos.StopLossPx.IsPositive() {
				slHit := (pos.IsLong && bar.Low.LessThanOrEqual(pos.StopLossPx)) || (!pos.IsLong && bar.High.GreaterThanOrEqual(pos.StopLossPx))
				if slHit {
					exitPx := pos.StopLossPx
					var grossPnl decimal.Decimal
					if pos.IsLong {
						grossPnl = exitPx.Sub(pos.EntryPx).Mul(pos.Size)
					} else {
						grossPnl = pos.EntryPx.Sub(exitPx).Mul(pos.Size)
					}
					closeFee := pos.Size.Mul(exitPx).Mul(feeRatio)
					netPnl := grossPnl.Sub(closeFee)
					l.CashUSDC = l.CashUSDC.Add(pos.MarginUsed).Add(netPnl)
					if l.CashUSDC.IsNegative() {
						l.CashUSDC = decimal.Zero
					}
					l.RealizedPnlUSDC = l.RealizedPnlUSDC.Add(netPnl)
					l.TotalFeesUSDC = l.TotalFeesUSDC.Add(closeFee)
					l.StopLossCount++
					l.TradeCount++
					delete(l.Positions, k)
					break
				}
			}
		}
	}
}

func markPositionsAtWindowEnd(l *LedgerState, barsByCoin map[string][]ch.MarketCandleRow, windowEndMs int64) {
	for k, pos := range l.Positions {
		bars := barsByCoin[pos.Coin]
		var latestClose decimal.Decimal
		for i := len(bars) - 1; i >= 0; i-- {
			if bars[i].CloseTimeMs <= windowEndMs && bars[i].Close.IsPositive() {
				latestClose = bars[i].Close
				break
			}
		}
		if latestClose.IsPositive() {
			pos.LastMarkPx = latestClose
			l.Positions[k] = pos
		}
	}
}

func buildLedgerSummary(initial decimal.Decimal, l *LedgerState) LedgerSummary {
	finalEq := l.Equity().Round(6)
	retPct := decimal.Zero
	if initial.IsPositive() {
		retPct = finalEq.Sub(initial).Div(initial).Mul(decimal.NewFromInt(100)).Round(4)
	}
	return LedgerSummary{
		InitialEquityUSDC: initial.Round(6),
		FinalEquityUSDC:   finalEq,
		TotalReturnPct:    retPct,
		RealizedPnlUSDC:   l.RealizedPnlUSDC.Round(6),
		MaxDrawdownPct:    l.MaxDrawdownPct.Round(4),
		TotalFeesUSDC:     l.TotalFeesUSDC.Round(6),
		TotalSlipUSDC:     l.TotalSlipUSDC.Round(6),
		TradeCount:        l.TradeCount,
		SkipCount:         l.SkipCount,
		WinCount:          l.WinCount,
		LiquidationCount:  l.LiquidationCount,
		StopLossCount:     l.StopLossCount,
	}
}

func makeSignalID(sig ch.TraderFillRow) string {
	return fmt.Sprintf("%s:%d", strings.ToLower(strings.TrimSpace(sig.TraderAddress)), sig.Tid)
}

func isBuySide(side string) bool {
	return strings.EqualFold(strings.TrimSpace(side), "B")
}

func markCoinPositions(l *LedgerState, coin string, px decimal.Decimal) {
	if px.LessThanOrEqual(decimal.Zero) {
		return
	}
	for k, pos := range l.Positions {
		if pos.Coin == coin {
			pos.LastMarkPx = px
			l.Positions[k] = pos
		}
	}
}

func findPosition(l *LedgerState, posKey, coin string) (Position, bool) {
	if pos, ok := l.Positions[posKey]; ok {
		return pos, true
	}
	// 兼容旧 checkpoint 按 coin 为键的仓位
	if pos, ok := l.Positions[coin]; ok {
		return pos, true
	}
	return Position{}, false
}

func deletePosition(l *LedgerState, posKey, coin string) {
	if _, ok := l.Positions[posKey]; ok {
		delete(l.Positions, posKey)
		return
	}
	delete(l.Positions, coin)
}

func indexClosedCandlesByCoin(all []ch.MarketCandleRow) map[string][]ch.MarketCandleRow {
	out := make(map[string][]ch.MarketCandleRow)
	for _, c := range all {
		if c.IsClosed != 1 {
			continue
		}
		out[c.Coin] = append(out[c.Coin], c)
	}
	for coin := range out {
		rows := out[coin]
		slices.SortFunc(rows, func(a, b ch.MarketCandleRow) int {
			if a.OpenTimeMs < b.OpenTimeMs {
				return -1
			}
			if a.OpenTimeMs > b.OpenTimeMs {
				return 1
			}
			return 0
		})
		out[coin] = rows
	}
	return out
}

func sliceCandlesPIT(sorted []ch.MarketCandleRow, fromMs, cutoffMs int64) []ch.MarketCandleRow {
	if len(sorted) == 0 {
		return nil
	}
	startIdx := 0
	lo, hi := 0, len(sorted)
	for lo < hi {
		mid := (lo + hi) / 2
		if sorted[mid].OpenTimeMs < fromMs {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	startIdx = lo
	var out []ch.MarketCandleRow
	for i := startIdx; i < len(sorted); i++ {
		if sorted[i].OpenTimeMs > cutoffMs {
			break
		}
		if sorted[i].CloseTimeMs <= cutoffMs {
			out = append(out, sorted[i])
		}
	}
	return out
}

func sortIntelByPublished(all []ch.AnonymizedIntelRow) []ch.AnonymizedIntelRow {
	if len(all) == 0 {
		return nil
	}
	cp := make([]ch.AnonymizedIntelRow, len(all))
	copy(cp, all)
	slices.SortFunc(cp, func(a, b ch.AnonymizedIntelRow) int {
		if a.PublishedAtMs < b.PublishedAtMs {
			return -1
		}
		if a.PublishedAtMs > b.PublishedAtMs {
			return 1
		}
		return 0
	})
	return cp
}

func sliceIntelPIT(sorted []ch.AnonymizedIntelRow, fromMs, cutoffMs int64) []ch.AnonymizedIntelRow {
	if len(sorted) == 0 {
		return nil
	}
	lo, hi := 0, len(sorted)
	for lo < hi {
		mid := (lo + hi) / 2
		if sorted[mid].PublishedAtMs < fromMs {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	var out []ch.AnonymizedIntelRow
	for i := lo; i < len(sorted); i++ {
		if sorted[i].PublishedAtMs > cutoffMs {
			break
		}
		if sorted[i].EffectiveAvailableAtMs <= cutoffMs {
			out = append(out, sorted[i])
		}
	}
	return out
}

func filterCandlesPIT(all []ch.MarketCandleRow, coin string, fromMs, cutoffMs int64) []ch.MarketCandleRow {
	out := make([]ch.MarketCandleRow, 0)
	for _, c := range all {
		if c.Coin != coin || c.IsClosed != 1 {
			continue
		}
		if c.OpenTimeMs < fromMs || c.CloseTimeMs > cutoffMs {
			continue
		}
		out = append(out, c)
	}
	return out
}

func filterIntelPIT(all []ch.AnonymizedIntelRow, fromMs, cutoffMs int64) []ch.AnonymizedIntelRow {
	out := make([]ch.AnonymizedIntelRow, 0)
	for _, item := range all {
		if item.PublishedAtMs < fromMs || item.PublishedAtMs > cutoffMs {
			continue
		}
		if item.EffectiveAvailableAtMs > cutoffMs {
			continue
		}
		out = append(out, item)
	}
	return out
}

func simExecPrice(refPx decimal.Decimal, isBuy bool, slipBps decimal.Decimal) decimal.Decimal {
	ratio := slipBps.Div(decimal.NewFromInt(10_000))
	var px decimal.Decimal
	if isBuy {
		px = refPx.Mul(decimal.NewFromInt(1).Add(ratio))
	} else {
		px = refPx.Mul(decimal.NewFromInt(1).Sub(ratio))
	}
	if px.LessThanOrEqual(decimal.Zero) {
		return refPx
	}
	return px
}

func executeSignal(
	l *LedgerState,
	sig ch.TraderFillRow,
	cfg JobConfig,
	sizeMult decimal.Decimal,
	tightStopPct decimal.Decimal,
	refPx decimal.Decimal,
	isExplicitClose bool,
	isFlip bool,
) (execSize, execPx, realizedDelta decimal.Decimal) {
	if isExplicitClose {
		return executeCloseOnly(l, sig, cfg, refPx)
	}
	posKey := positionKey(sig.TraderAddress, sig.Coin)
	isBuy := isBuySide(sig.Side)
	if isFlip {
		if existing, hasPos := findPosition(l, posKey, sig.Coin); hasPos && existing.IsLong != isBuy {
			_, _, closePnl := closePositionFull(l, posKey, sig.Coin, sig, cfg, refPx)
			realizedDelta = realizedDelta.Add(closePnl)
		}
	}
	startPosF, _ := sig.StartPosition.Float64()
	isAdd := (isBuy && startPosF > 0) || (!isBuy && startPosF < 0)
	sz, px, pnl := executeOpenOrAdd(l, sig, cfg, sizeMult, tightStopPct, refPx, isAdd)
	return sz, px, realizedDelta.Add(pnl).Round(6)
}

func executeCloseOnly(l *LedgerState, sig ch.TraderFillRow, cfg JobConfig, refPx decimal.Decimal) (execSize, execPx, realizedDelta decimal.Decimal) {
	if refPx.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero, decimal.Zero, decimal.Zero
	}
	posKey := positionKey(sig.TraderAddress, sig.Coin)
	_, hasPos := findPosition(l, posKey, sig.Coin)
	if !hasPos {
		return decimal.Zero, decimal.Zero, decimal.Zero
	}
	// 支持按 sig.Sz / |startPos| 比例减仓；无法判定时全平。
	closeFrac := decimal.NewFromInt(1)
	absStart := sig.StartPosition.Abs()
	if absStart.IsPositive() && sig.Sz.IsPositive() && sig.Sz.LessThan(absStart) {
		closeFrac = sig.Sz.Div(absStart)
		if closeFrac.GreaterThan(decimal.NewFromInt(1)) {
			closeFrac = decimal.NewFromInt(1)
		}
	}
	return closePositionFraction(l, posKey, sig.Coin, sig, cfg, refPx, closeFrac)
}

func closePositionFull(l *LedgerState, posKey, coin string, sig ch.TraderFillRow, cfg JobConfig, refPx decimal.Decimal) (decimal.Decimal, decimal.Decimal, decimal.Decimal) {
	return closePositionFraction(l, posKey, coin, sig, cfg, refPx, decimal.NewFromInt(1))
}

func closePositionFraction(l *LedgerState, posKey, coin string, sig ch.TraderFillRow, cfg JobConfig, refPx, frac decimal.Decimal) (execSize, execPx, realizedDelta decimal.Decimal) {
	existing, hasPos := findPosition(l, posKey, coin)
	if !hasPos || refPx.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero, decimal.Zero, decimal.Zero
	}
	closeSize := existing.Size.Mul(frac)
	closeMargin := existing.MarginUsed.Mul(frac)
	if frac.GreaterThanOrEqual(decimal.RequireFromString("0.999")) {
		closeSize = existing.Size
		closeMargin = existing.MarginUsed
	}
	execPx = simExecPrice(refPx, !existing.IsLong, cfg.SimSlippageBps)
	bpsDenom := decimal.NewFromInt(10_000)
	feeRatio := cfg.TakerFeeBps.Add(cfg.BuilderFeeBps).Div(bpsDenom)

	var grossPnl decimal.Decimal
	if existing.IsLong {
		grossPnl = execPx.Sub(existing.EntryPx).Mul(closeSize)
	} else {
		grossPnl = existing.EntryPx.Sub(execPx).Mul(closeSize)
	}
	closeFee := closeSize.Mul(execPx).Mul(feeRatio)
	slipCost := closeSize.Mul(execPx.Sub(refPx).Abs())
	netPnl := grossPnl.Sub(closeFee)

	l.CashUSDC = l.CashUSDC.Add(closeMargin).Add(netPnl)
	if l.CashUSDC.IsNegative() {
		l.CashUSDC = decimal.Zero
	}
	l.RealizedPnlUSDC = l.RealizedPnlUSDC.Add(netPnl)
	l.TotalFeesUSDC = l.TotalFeesUSDC.Add(closeFee)
	l.TotalSlipUSDC = l.TotalSlipUSDC.Add(slipCost)
	l.TradeCount++
	if netPnl.IsPositive() {
		l.WinCount++
	}

	remSize := existing.Size.Sub(closeSize)
	if remSize.LessThanOrEqual(decimal.RequireFromString("0.000001")) {
		deletePosition(l, posKey, coin)
	} else {
		existing.Size = remSize
		existing.MarginUsed = existing.MarginUsed.Sub(closeMargin)
		existing.LastMarkPx = refPx
		l.Positions[posKey] = existing
	}
	return closeSize.Round(cfg.SzDecimals), execPx.Round(6), netPnl.Round(6)
}

func executeOpenOrAdd(
	l *LedgerState,
	sig ch.TraderFillRow,
	cfg JobConfig,
	sizeMult decimal.Decimal,
	tightStopPct decimal.Decimal,
	refPx decimal.Decimal,
	isAdd bool,
) (execSize, execPx, realizedDelta decimal.Decimal) {
	if refPx.LessThanOrEqual(decimal.Zero) || sizeMult.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero, decimal.Zero, decimal.Zero
	}
	eq := l.Equity()
	if eq.LessThanOrEqual(decimal.Zero) || l.CashUSDC.LessThanOrEqual(decimal.Zero) {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, decimal.Zero
	}
	posKey := positionKey(sig.TraderAddress, sig.Coin)
	existing, hasPos := findPosition(l, posKey, sig.Coin)
	isBuy := isBuySide(sig.Side)

	// 若未启用显式反手但同键反向，先全平旧仓。
	if hasPos && existing.IsLong != isBuy {
		_, _, closePnl := closePositionFull(l, posKey, sig.Coin, sig, cfg, refPx)
		realizedDelta = realizedDelta.Add(closePnl)
		hasPos = false
		eq = l.Equity()
	}

	// 并发持仓数上限（仅限全新开仓）。
	if !hasPos && cfg.MaxConcurrentPositions > 0 && len(l.Positions) >= cfg.MaxConcurrentPositions {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}

	// 单币种累计持仓封顶（per_coin，默认 14%）与总保证金占比封顶（默认 70%）。
	coinUsed := l.coinMarginUsed(sig.Coin)
	coinRemain := eq.Mul(cfg.MaxSingleMarginRatio).Sub(coinUsed)
	if coinRemain.LessThanOrEqual(decimal.Zero) {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}
	totalRemain := eq.Mul(cfg.MaxTotalMarginRatio).Sub(l.totalMarginUsed())
	if totalRemain.LessThanOrEqual(decimal.Zero) {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}

	execPx = simExecPrice(refPx, isBuy, cfg.SimSlippageBps)
	bpsDenom := decimal.NewFromInt(10_000)
	feeRatio := cfg.TakerFeeBps.Add(cfg.BuilderFeeBps).Div(bpsDenom)

	// 计算现金不足扣费后的真实可用保证金：margin * (1 + lev*feeRatio) <= cash。
	usableCash := l.CashUSDC.Div(decimal.NewFromInt(1).Add(cfg.Leverage.Mul(feeRatio)))
	availMargin := usableCash
	if coinRemain.LessThan(availMargin) {
		availMargin = coinRemain
	}
	if totalRemain.LessThan(availMargin) {
		availMargin = totalRemain
	}
	if availMargin.LessThanOrEqual(decimal.Zero) {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}

	desiredMargin := cfg.FixedMarginUSDC.Mul(sizeMult)
	if cfg.EquityPct.IsPositive() {
		desiredMargin = eq.Mul(cfg.EquityPct).Mul(sizeMult)
	}
	mode := copymath.SizingMode(cfg.SizingMode)
	if mode != copymath.SizingModeProportional && mode != copymath.SizingModeFixedMargin {
		mode = copymath.SizingModeFixedMargin
	}
	sizingInput := copymath.PositionSizeInput{
		Mode:                 mode,
		FollowerEquityUSDC:   eq,
		AvailableMarginUSDC:  availMargin,
		Leverage:             cfg.Leverage,
		ExecutionPx:          execPx,
		MaxSingleMarginRatio: cfg.MaxSingleMarginRatio,
		WhaleOrderMarginUSDC: sig.NotionalUSD.Div(cfg.Leverage),
		WhaleEquityUSDC:      cfg.WhaleEquityUSDC,
		ScaleFactor:          cfg.ScaleFactor.Mul(sizeMult),
		FixedMarginUSDC:      desiredMargin,
		SzDecimals:           cfg.SzDecimals,
	}
	sizeRes, sizeErr := copymath.ComputePositionSize(sizingInput)
	if sizeErr != nil {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}

	openFee := sizeRes.NotionalUSDC.Mul(feeRatio)
	slipCost := sizeRes.Size.Mul(execPx.Sub(refPx).Abs())
	marginReq := sizeRes.NotionalUSDC.Div(cfg.Leverage)
	if marginReq.Add(openFee).GreaterThan(l.CashUSDC) {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}

	l.CashUSDC = l.CashUSDC.Sub(marginReq).Sub(openFee)
	l.TotalFeesUSDC = l.TotalFeesUSDC.Add(openFee)
	l.TotalSlipUSDC = l.TotalSlipUSDC.Add(slipCost)
	l.TradeCount++
	if isAdd {
		if l.LastAddMs == nil {
			l.LastAddMs = make(map[string]int64)
		}
		l.LastAddMs[posKey] = sig.FillTimeMs
	}

	stopPct := cfg.StopLossPct
	if tightStopPct.IsPositive() && (stopPct.IsZero() || tightStopPct.LessThan(stopPct)) {
		stopPct = tightStopPct
	}

	if hasPos && existing.IsLong == isBuy {
		newSize := existing.Size.Add(sizeRes.Size)
		weightedEntry := existing.EntryPx.Mul(existing.Size).Add(execPx.Mul(sizeRes.Size)).Div(newSize)
		l.Positions[posKey] = Position{
			TraderAddress: strings.ToLower(sig.TraderAddress),
			Coin:          sig.Coin,
			IsLong:        isBuy,
			Size:          newSize,
			EntryPx:       weightedEntry,
			MarginUsed:    existing.MarginUsed.Add(marginReq),
			LastMarkPx:    refPx,
			StopLossPx:    computeProtectedStopPrice(weightedEntry, stopPct, cfg.Leverage, isBuy),
			LiqPx:         computeLiqPrice(weightedEntry, cfg.Leverage, isBuy),
		}
	} else {
		l.Positions[posKey] = Position{
			TraderAddress: strings.ToLower(sig.TraderAddress),
			Coin:          sig.Coin,
			IsLong:        isBuy,
			Size:          sizeRes.Size,
			EntryPx:       execPx,
			MarginUsed:    marginReq,
			LastMarkPx:    refPx,
			StopLossPx:    computeProtectedStopPrice(execPx, stopPct, cfg.Leverage, isBuy),
			LiqPx:         computeLiqPrice(execPx, cfg.Leverage, isBuy),
		}
	}
	return sizeRes.Size.Round(cfg.SzDecimals), execPx.Round(6), realizedDelta.Round(6)
}

// WriteArtifactAtomic 原子写入回测报告 JSON（先写 .tmp、fsync、再 rename 防半截文件）。
func WriteArtifactAtomic(artifactDir, jobID string, result EngineResult) (string, error) {
	safeID := strings.TrimSpace(jobID)
	if safeID == "" || strings.ContainsAny(safeID, `/\..`) {
		return "", fmt.Errorf("%w: invalid artifact job_id %q", ErrInvalidConfig, jobID)
	}
	cleanDir := filepath.Clean(artifactDir)
	if err := os.MkdirAll(cleanDir, 0o750); err != nil {
		return "", fmt.Errorf("create artifact dir: %w", err)
	}
	target := filepath.Join(cleanDir, safeID+".json")
	tmpPath := target + ".tmp"

	payload, err := json.MarshalIndent(struct {
		JobID       string             `json:"job_id"`
		GeneratedAt string             `json:"generated_at"`
		Summary     SimulationSummary  `json:"summary"`
		Events      []TradeEventRecord `json:"events"`
	}{
		JobID:       safeID,
		GeneratedAt: time.Now().UTC().Format(time.RFC3339),
		Summary:     result.Summary,
		Events:      result.Events,
	}, "", "  ")
	if err != nil {
		return "", fmt.Errorf("marshal backtest artifact: %w", err)
	}

	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600) //nolint:gosec // 路径已校验且限制在 artifactDir 内
	if err != nil {
		return "", fmt.Errorf("open temp artifact: %w", err)
	}
	if _, err = f.Write(payload); err != nil {
		_ = f.Close() //nolint:errcheck // 已在写失败路径返回原始错误
		return "", fmt.Errorf("write temp artifact: %w", err)
	}
	if err = f.Sync(); err != nil {
		_ = f.Close() //nolint:errcheck // 已在同步失败路径返回原始错误
		return "", fmt.Errorf("fsync temp artifact: %w", err)
	}
	if err = f.Close(); err != nil {
		return "", fmt.Errorf("close temp artifact: %w", err)
	}
	if err = os.Rename(tmpPath, target); err != nil {
		return "", fmt.Errorf("rename artifact into place: %w", err)
	}
	return target, nil
}

func checkOpenPrecheck(ledger *LedgerState, cfg JobConfig, posKey, coin string, isBuy, isFlip, isAdd bool, t int64, cooledDown bool) string {
	if cooledDown {
		return "add_cooldown"
	}
	if ledger.CashUSDC.LessThanOrEqual(decimal.Zero) {
		return "insufficient_balance_precheck"
	}
	minMarginNeed := decimal.NewFromInt(10).Div(cfg.Leverage.Abs())
	if cfg.Leverage.LessThanOrEqual(decimal.Zero) {
		minMarginNeed = decimal.NewFromInt(10)
	}
	if ledger.CashUSDC.LessThan(minMarginNeed) {
		return "below_min_notional_precheck"
	}
	if existing, hasPos := findPosition(ledger, posKey, coin); hasPos && !isFlip && existing.IsLong != isBuy {
		return "coin_conflict_precheck"
	}
	if !isAdd && cfg.MaxConcurrentPositions > 0 && len(ledger.Positions) >= cfg.MaxConcurrentPositions {
		if _, hasPos := findPosition(ledger, posKey, coin); !hasPos {
			return "max_positions_precheck"
		}
	}
	return ""
}

func cloneLedgerState(src LedgerState) LedgerState {
	dst := src
	dst.LastAddMs = make(map[string]int64, len(src.LastAddMs))
	for k, v := range src.LastAddMs {
		dst.LastAddMs[k] = v
	}
	dst.Positions = make(map[string]Position, len(src.Positions))
	for k, v := range src.Positions {
		dst.Positions[k] = v
	}
	return dst
}

type prefetchTask struct {
	promptText string
	promptHash string
}

func (e *Engine) prefetchModelDecisions(
	ctx context.Context,
	in EngineInput,
	signals []ch.TraderFillRow,
	startLedger LedgerState,
	scanBarsByCoin map[string][]ch.MarketCandleRow,
	candles1hByCoin map[string][]ch.MarketCandleRow,
	candles15mByCoin map[string][]ch.MarketCandleRow,
	sortedIntel []ch.AnonymizedIntelRow,
	netName string,
	enableEnhanced bool,
	questionsJSON, questionsHash string,
	cursorTimeMs int64,
	cursorSignalID string,
) (map[string]DecisionEvalResult, map[string]error) {
	simLedger := cloneLedgerState(startLedger)
	priorByTrader := make(map[string][]ch.TraderFillRow, len(in.Config.WhaleAddresses))
	maxBudget := in.Config.MaxModelCalls
	if maxBudget <= 0 {
		maxBudget = 1000
	}

	seenHash := make(map[string]struct{}, len(signals))
	tasks := make([]prefetchTask, 0, len(signals))
	lastScanMs := int64(0)
	if in.Resume != nil && cursorTimeMs > 0 {
		lastScanMs = cursorTimeMs
	}

	for i := range signals {
		sig := signals[i]
		sigTrader := strings.ToLower(strings.TrimSpace(sig.TraderAddress))
		if in.Config.directionFor(sigTrader) == "reverse" {
			sig = flipTraderFill(sig)
		}
		sigID := makeSignalID(sig)
		t := sig.FillTimeMs
		if in.Resume != nil && (t < cursorTimeMs || (t == cursorTimeMs && sigID <= cursorSignalID)) {
			priorByTrader[sigTrader] = append(priorByTrader[sigTrader], sig)
			continue
		}
		if lastScanMs > 0 && t > lastScanMs {
			scanExtremaProtection(&simLedger, scanBarsByCoin, lastScanMs, t, in.Config)
		}
		if t > lastScanMs {
			lastScanMs = t
		}
		markPx := sig.Px
		markCoinPositions(&simLedger, sig.Coin, markPx)

		isBuy := isBuySide(sig.Side)
		dirLower := strings.ToLower(strings.TrimSpace(sig.Dir))
		posKey := positionKey(sigTrader, sig.Coin)
		isExplicitClose := strings.Contains(dirLower, "close") || dirLower == "sell"
		isFlip := strings.Contains(dirLower, ">")

		if !isExplicitClose {
			if isFlip {
				if existing, hasPos := findPosition(&simLedger, posKey, sig.Coin); hasPos && existing.IsLong != isBuy {
					closePositionFull(&simLedger, posKey, sig.Coin, sig, in.Config, markPx)
				}
			}
			pit1h := sliceCandlesPIT(candles1hByCoin[sig.Coin], max(t-candle1hLookbackMs, 0), t)
			pit15m := sliceCandlesPIT(candles15mByCoin[sig.Coin], max(t-DefaultCandleLookbackMs, 0), t)
			pitIntel := sliceIntelPIT(sortedIntel, max(t-DefaultIntelLookbackMs, 0), t)
			features := BuildPITFeaturesMulti(t, netName, sig, priorByTrader[sigTrader], pit1h, pit15m, pitIntel, in.Config.RulesetHash, in.Config.SkillDigests)
			promptText, promptHash := AssemblePromptWithMode(features, enableEnhanced)

			cooledDown := false
			if in.Config.AddCooldownMs > 0 && features.Proto.IsAdd {
				if lastMs, ok := simLedger.LastAddMs[posKey]; ok && t-lastMs < in.Config.AddCooldownMs {
					cooledDown = true
				}
			}
			if checkOpenPrecheck(&simLedger, in.Config, posKey, sig.Coin, isBuy, isFlip, features.Proto.IsAdd, t, cooledDown) == "" {
				if _, dup := seenHash[promptHash]; !dup && len(tasks) < maxBudget {
					seenHash[promptHash] = struct{}{}
					tasks = append(tasks, prefetchTask{promptText: promptText, promptHash: promptHash})
				}
			}
			executeOpenOrAdd(&simLedger, sig, in.Config, decimal.NewFromInt(1), decimal.Zero, markPx, features.Proto.IsAdd)
		} else {
			executeCloseOnly(&simLedger, sig, in.Config, markPx)
		}
		priorByTrader[sigTrader] = append(priorByTrader[sigTrader], sig)
	}

	if len(tasks) == 0 {
		return nil, nil
	}

	workers := min(max(e.evaluator.Concurrency(), 1), 12)
	workers = min(workers, len(tasks))

	results := make(map[string]DecisionEvalResult, len(tasks))
	errs := make(map[string]error)
	var mu sync.Mutex
	var stopDispatch atomic.Bool

	jobs := make(chan prefetchTask, len(tasks))
	for _, task := range tasks {
		jobs <- task
	}
	close(jobs)

	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for task := range jobs {
				if stopDispatch.Load() || ctx.Err() != nil {
					return
				}
				res, err := e.evaluator.Evaluate(ctx, in.UserID, task.promptText, task.promptHash, questionsJSON, questionsHash, in.Config.UserMaxSlippageBps)
				if err != nil {
					if errors.Is(err, ErrQuotaExceeded) {
						stopDispatch.Store(true)
					}
					mu.Lock()
					errs[task.promptHash] = err
					mu.Unlock()
					continue
				}
				mu.Lock()
				results[task.promptHash] = res
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return results, errs
}
