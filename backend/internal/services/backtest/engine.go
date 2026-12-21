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
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/pkg/copymath"
	"github.com/shopspring/decimal"
)

// JobConfig 描述回测任务冻结的 config_snapshot 参数。
type JobConfig struct {
	WhaleAddresses       []string        `json:"whale_addresses"`
	Coins                []string        `json:"coins,omitempty"`
	CandleInterval       string          `json:"candle_interval,omitempty"`
	InitialEquityUSDC    decimal.Decimal `json:"initial_equity_usdc"`
	Leverage             decimal.Decimal `json:"leverage"`
	SizingMode           string          `json:"sizing_mode,omitempty"`
	FixedMarginUSDC      decimal.Decimal `json:"fixed_margin_usdc,omitempty"`
	WhaleEquityUSDC      decimal.Decimal `json:"whale_equity_usdc,omitempty"`
	ScaleFactor          decimal.Decimal `json:"scale_factor,omitempty"`
	MaxSingleMarginRatio decimal.Decimal `json:"max_single_margin_ratio"`
	UserMaxSlippageBps   uint32          `json:"user_max_slippage_bps,omitempty"`
	AntiKnifeFloorBps    uint32          `json:"anti_knife_floor_bps,omitempty"`
	TakerFeeBps          decimal.Decimal `json:"taker_fee_bps,omitempty"`
	BuilderFeeBps        decimal.Decimal `json:"builder_fee_bps,omitempty"`
	SimSlippageBps       decimal.Decimal `json:"sim_slippage_bps,omitempty"`
	SzDecimals           int32           `json:"sz_decimals,omitempty"`
	RulesetHash          string          `json:"ruleset_hash,omitempty"`
	SkillDigests         []string        `json:"skill_digests,omitempty"`
	UseModel             *bool           `json:"use_model,omitempty"`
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
		cfg.Leverage = decimal.NewFromInt(2)
	}
	if cfg.SizingMode == "" {
		cfg.SizingMode = string(copymath.SizingModeFixedMargin)
	}
	if cfg.SizingMode == string(copymath.SizingModeFixedMargin) && cfg.FixedMarginUSDC.LessThanOrEqual(decimal.Zero) {
		cfg.FixedMarginUSDC = cfg.InitialEquityUSDC.Mul(decimal.RequireFromString("0.1"))
	}
	if cfg.WhaleEquityUSDC.LessThanOrEqual(decimal.Zero) {
		cfg.WhaleEquityUSDC = decimal.NewFromInt(100_000)
	}
	if cfg.ScaleFactor.LessThanOrEqual(decimal.Zero) {
		cfg.ScaleFactor = decimal.NewFromInt(1)
	}
	hardCap := decimal.RequireFromString(copymath.MaxSingleMarginRatioHardCap)
	if cfg.MaxSingleMarginRatio.LessThanOrEqual(decimal.Zero) {
		cfg.MaxSingleMarginRatio = decimal.RequireFromString("0.2000")
	}
	if cfg.MaxSingleMarginRatio.GreaterThan(hardCap) {
		return JobConfig{}, fmt.Errorf("%w: max_single_margin_ratio %s exceeds hard cap %s", ErrInvalidConfig, cfg.MaxSingleMarginRatio.String(), copymath.MaxSingleMarginRatioHardCap)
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

// Position 为单币种永续模拟持仓（纯 decimal 精确账本）。
type Position struct {
	Coin       string          `json:"coin"`
	IsLong     bool            `json:"is_long"`
	Size       decimal.Decimal `json:"size"`
	EntryPx    decimal.Decimal `json:"entry_px"`
	MarginUsed decimal.Decimal `json:"margin_used"`
	LastMarkPx decimal.Decimal `json:"last_mark_px"`
}

// LedgerState 记录单条模拟账户（blind 或 model）的完整可序列化状态。
type LedgerState struct {
	CashUSDC        decimal.Decimal     `json:"cash_usdc"`
	RealizedPnlUSDC decimal.Decimal     `json:"realized_pnl_usdc"`
	TotalFeesUSDC   decimal.Decimal     `json:"total_fees_usdc"`
	TotalSlipUSDC   decimal.Decimal     `json:"total_slip_usdc"`
	PeakEquityUSDC  decimal.Decimal     `json:"peak_equity_usdc"`
	MaxDrawdownPct  decimal.Decimal     `json:"max_drawdown_pct"`
	TradeCount      int64               `json:"trade_count"`
	SkipCount       int64               `json:"skip_count"`
	WinCount        int64               `json:"win_count"`
	Positions       map[string]Position `json:"positions"`
}

func newLedgerState(initialEquity decimal.Decimal) LedgerState {
	return LedgerState{
		CashUSDC:       initialEquity,
		PeakEquityUSDC: initialEquity,
		Positions:      make(map[string]Position),
	}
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
}

// SimulationSummary 为回测完成后的双轨对照汇总指标（纯 decimal）。
type SimulationSummary struct {
	Network         string        `json:"network"`
	WindowStartMs   int64         `json:"window_start_ms"`
	WindowEndMs     int64         `json:"window_end_ms"`
	ProcessedEvents int64         `json:"processed_events"`
	Blind           LedgerSummary `json:"blind"`
	Model           LedgerSummary `json:"model"`
	AlphaEquityUSDC decimal.Decimal `json:"alpha_equity_usdc"`
	AlphaReturnPct  decimal.Decimal `json:"alpha_return_pct"`
	CacheHits       int64         `json:"cache_hits"`
	ModelCalls      int64         `json:"model_calls"`
	DegradedCalls   int64         `json:"degraded_calls"`
	BackfilledFills int64         `json:"backfilled_fills"`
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

// LoadWindowData 加载指定窗口内全部锦鲤历史成交（缺失时自动在线补拉并回写 CH）、K 线与脱敏情报。
func (e *Engine) LoadWindowData(
	ctx context.Context,
	network string,
	windowStartMs, windowEndMs int64,
	cfg JobConfig,
) (signals []ch.TraderFillRow, candles []ch.MarketCandleRow, intel []ch.AnonymizedIntelRow, backfilledCount int64, err error) {
	netName := normalizeNetwork(network)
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
			return nil, nil, nil, 0, fmt.Errorf("read whale fills for %s: %w", trader, readErr)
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
						return nil, nil, nil, 0, fmt.Errorf("persist backfilled market trade slices for %s: %w", trader, writeErr)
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
			if len(coinSet) > 0 {
				if _, ok := coinSet[r.Coin]; !ok {
					continue
				}
			}
			signals = append(signals, r)
		}
	}

	// 按时间升序、地址升序、tid 升序确保完全确定性顺序。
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

	candleFrom := max(windowStartMs-DefaultCandleLookbackMs, 0)
	candles, err = e.market.ReadMarketCandlesPIT(ctx, ch.MarketCandlesPITQuery{
		Network:  netName,
		Interval: cfg.CandleInterval,
		FromMs:   candleFrom,
		CutoffMs: windowEndMs,
		Coins:    activeCoins,
		Limit:    50000,
	})
	if err != nil {
		return nil, nil, nil, 0, fmt.Errorf("read market candles pit: %w", err)
	}
	if len(candles) == 0 && e.backfiller != nil && len(activeCoins) > 0 {
		candleWriter, canWrite := e.market.(CandleWriter)
		for _, coin := range activeCoins {
			fetched, bfErr := e.backfiller.BackfillCandles(ctx, netName, coin, cfg.CandleInterval, candleFrom, windowEndMs)
			if bfErr != nil {
				e.logger.Warn("backfill candles failed",
					slog.String("coin", coin),
					slog.String("error", bfErr.Error()),
				)
				continue
			}
			if len(fetched) > 0 {
				if canWrite {
					if writeErr := candleWriter.WriteMarketCandles(ctx, fetched); writeErr != nil {
						return nil, nil, nil, 0, fmt.Errorf("persist backfilled candles for %s: %w", coin, writeErr)
					}
				}
				candles = append(candles, fetched...)
			}
		}
	}

	intelFrom := max(windowStartMs-DefaultIntelLookbackMs, 0)
	intel, err = e.market.ReadAnonymizedIntelPIT(ctx, ch.AnonymizedIntelPITQuery{
		FromMs:   intelFrom,
		CutoffMs: windowEndMs,
		Limit:    5000,
	})
	if err != nil {
		return nil, nil, nil, 0, fmt.Errorf("read anonymized intel pit: %w", err)
	}
	return signals, candles, intel, backfilledCount, nil
}

// Run 执行严格 PIT 组合回测并返回双轨对照结果与逐笔事件。
func (e *Engine) Run(ctx context.Context, in EngineInput, hooks EngineHooks) (EngineResult, error) {
	signals, candles, intel, backfilledCount, err := e.LoadWindowData(ctx, in.Network, in.WindowStartMs, in.WindowEndMs, in.Config)
	if err != nil {
		return EngineResult{}, err
	}

	var portfolio PortfolioCheckpoint
	var metrics MetricsAccumulator
	var cursorTimeMs int64
	var cursorSignalID string
	var processed int64

	if in.Resume != nil {
		portfolio = in.Resume.Portfolio
		if portfolio.Blind.Positions == nil {
			portfolio.Blind.Positions = make(map[string]Position)
		}
		if portfolio.Model.Positions == nil {
			portfolio.Model.Positions = make(map[string]Position)
		}
		metrics = in.Resume.Metrics
		cursorTimeMs = in.Resume.CursorTimeMs
		cursorSignalID = in.Resume.CursorSignalID
		processed = in.Resume.ProcessedEvents
	} else {
		portfolio = PortfolioCheckpoint{
			Blind: newLedgerState(in.Config.InitialEquityUSDC),
			Model: newLedgerState(in.Config.InitialEquityUSDC),
		}
		metrics.BackfilledFills = backfilledCount
	}

	questionsJSON, questionsHash := CanonicalQuestions()
	events := make([]TradeEventRecord, 0, len(signals))
	totalEvents := int64(len(signals))
	netName := normalizeNetwork(in.Network)
	priorFills := make([]ch.TraderFillRow, 0, len(signals))

	for i := range signals {
		sig := signals[i]
		sigID := makeSignalID(sig)
		t := sig.FillTimeMs

		// 记录历史切片（严格 <= t）用于后续信号特征。
		// 已处理过的断点之前信号仍加入 priorFills，确保断点续跑特征 100% 与全量运行一致。
		if in.Resume != nil && (t < cursorTimeMs || (t == cursorTimeMs && sigID <= cursorSignalID)) {
			priorFills = append(priorFills, sig)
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

		// 严格 PIT 双时间戳裁剪：
		// - 成交特征仅取 fill_time_ms <= t 的历史记录；
		// - K 线仅取 close_time_ms <= t 且 is_closed == 1 且属于 [t-lookback, t]；
		// - 情报仅取 published_at_ms <= t 且 effective_available_at_ms <= t。
		pitCandles := filterCandlesPIT(candles, sig.Coin, max(t-DefaultCandleLookbackMs, 0), t)
		pitIntel := filterIntelPIT(intel, max(t-DefaultIntelLookbackMs, 0), t)
		features := BuildPITFeatures(t, netName, sig, priorFills, pitCandles, pitIntel, in.Config.RulesetHash, in.Config.SkillDigests)
		promptText, promptHash := AssemblePrompt(features, questionsJSON)

		// 更新双方现有持仓市值（使用严格 <= t 的最新价：信号价或已收盘 K 线）。
		markPx := sig.Px
		markPosition(&portfolio.Blind, sig.Coin, markPx)
		markPosition(&portfolio.Model, sig.Coin, markPx)

		// 1) 无模型盲跟轨迹
		blindExecSz, blindExecPx, blindPnl := executeSignal(&portfolio.Blind, sig, in.Config, decimal.NewFromInt(1), in.Config.UserMaxSlippageBps, markPx)
		portfolio.Blind.updateDrawdown()

		// 2) 带快速决策模型轨迹
		var evalRes DecisionEvalResult
		var evalErr error
		if in.Config.modelEnabled() && e.evaluator != nil {
			evalRes, evalErr = e.evaluator.Evaluate(ctx, in.UserID, promptText, promptHash, questionsJSON, questionsHash, in.Config.UserMaxSlippageBps)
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
		} else {
			evalRes = DecisionEvalResult{
				PromptText:    promptText,
				PromptHash:    promptHash,
				QuestionsHash: questionsHash,
				RawResponse:   "",
				Decision: ParsedDecision{
					Action:         "follow",
					SlippageBand:   slippageBandNormal100,
					MaxSlippageBps: in.Config.UserMaxSlippageBps,
					SizeMultiplier: decimal.NewFromInt(1),
					RiskScore:      3,
					Reasoning:      "model disabled",
				},
			}
		}

		var modelExecSz, modelExecPx, modelPnl decimal.Decimal
		modelReason := evalRes.Decision.Reasoning
		if evalRes.Decision.Action == "skip" || evalRes.Decision.SizeMultiplier.LessThanOrEqual(decimal.Zero) {
			portfolio.Model.SkipCount++
			if modelReason == "" {
				modelReason = "model rejected signal"
			}
		} else {
			var slipCap copymath.ValidatedSlippageBps
			var capErr error
			if evalRes.Decision.MaxSlippageBps > 0 {
				userCap, uErr := copymath.NewValidatedSlippageBps(in.Config.UserMaxSlippageBps)
				modelCap, mErr := copymath.NewValidatedSlippageBps(evalRes.Decision.MaxSlippageBps)
				if uErr == nil && mErr == nil {
					slipCap = copymath.EffectiveOpenSlippageBps(modelCap, userCap)
				} else {
					capErr = errors.Join(uErr, mErr)
				}
			} else {
				slipCap, capErr = copymath.NewValidatedSlippageBps(in.Config.UserMaxSlippageBps)
			}
			if capErr != nil {
				portfolio.Model.SkipCount++
				modelReason = "invalid slippage cap"
			} else {
				guard, gErr := copymath.EvaluateOpenSlippageGuard(sig.Px, markPx, isBuySide(sig.Side), slipCap, in.Config.AntiKnifeFloorBps)
				if gErr != nil || !guard.Allowed {
					portfolio.Model.SkipCount++
					if gErr != nil {
						modelReason = gErr.Error()
					} else {
						modelReason = string(guard.Reason)
					}
				} else {
					modelExecSz, modelExecPx, modelPnl = executeSignal(&portfolio.Model, sig, in.Config, evalRes.Decision.SizeMultiplier, slipCap.Uint32(), markPx)
				}
			}
		}
		portfolio.Model.updateDrawdown()

		priorFills = append(priorFills, sig)
		cursorTimeMs = t
		cursorSignalID = sigID
		processed++

		ev := TradeEventRecord{
			SignalID:        sigID,
			TimestampMs:     t,
			TraderAddress:   strings.ToLower(sig.TraderAddress),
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
			ModelTradePnl:   modelPnl,
			ModelEquity:     portfolio.Model.Equity().Round(6),
			BlindPositionSz: blindExecSz,
			BlindExecPx:     blindExecPx,
			BlindTradePnl:   blindPnl,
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
		Network:         netName,
		WindowStartMs:   in.WindowStartMs,
		WindowEndMs:     in.WindowEndMs,
		ProcessedEvents: processed,
		Blind:           blindSum,
		Model:           modelSum,
		AlphaEquityUSDC: modelSum.FinalEquityUSDC.Sub(blindSum.FinalEquityUSDC).Round(6),
		AlphaReturnPct:  modelSum.TotalReturnPct.Sub(blindSum.TotalReturnPct).Round(4),
		CacheHits:       metrics.CacheHits,
		ModelCalls:      metrics.ModelCalls,
		DegradedCalls:   metrics.DegradedCalls,
		BackfilledFills: metrics.BackfilledFills,
	}
	return EngineResult{
		Summary: summary,
		Events:  events,
		Final:   finalSnap,
	}, nil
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
	}
}

func makeSignalID(sig ch.TraderFillRow) string {
	return fmt.Sprintf("%s:%d", strings.ToLower(strings.TrimSpace(sig.TraderAddress)), sig.Tid)
}

func isBuySide(side string) bool {
	return strings.EqualFold(strings.TrimSpace(side), "B")
}

func markPosition(l *LedgerState, coin string, px decimal.Decimal) {
	if px.LessThanOrEqual(decimal.Zero) {
		return
	}
	if pos, ok := l.Positions[coin]; ok {
		pos.LastMarkPx = px
		l.Positions[coin] = pos
	}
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

// executeSignal 使用纯 decimal 与 copymath 统一口径模拟单笔开仓/加仓/平仓/反手。
func executeSignal(
	l *LedgerState,
	sig ch.TraderFillRow,
	cfg JobConfig,
	sizeMult decimal.Decimal,
	effectiveSlipBps uint32,
	refPx decimal.Decimal,
) (execSize, execPx, realizedDelta decimal.Decimal) {
	if refPx.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero, decimal.Zero, decimal.Zero
	}
	isBuy := isBuySide(sig.Side)
	bpsDenom := decimal.NewFromInt(10_000)

	// 按配置的仿真滑点（不超过生效滑点上限）计算不利成交价。
	slipBps := cfg.SimSlippageBps
	maxSlip := decimal.NewFromInt(int64(effectiveSlipBps))
	if slipBps.GreaterThan(maxSlip) {
		slipBps = maxSlip
	}
	slipRatio := slipBps.Div(bpsDenom)
	if isBuy {
		execPx = refPx.Mul(decimal.NewFromInt(1).Add(slipRatio))
	} else {
		execPx = refPx.Mul(decimal.NewFromInt(1).Sub(slipRatio))
	}
	if execPx.LessThanOrEqual(decimal.Zero) {
		execPx = refPx
	}

	feeRatio := cfg.TakerFeeBps.Add(cfg.BuilderFeeBps).Div(bpsDenom)
	existing, hasPos := l.Positions[sig.Coin]

	// 1) 若明确为平仓指令或与现有持仓反向，先平掉现有仓位结算盈亏。
	dirLower := strings.ToLower(strings.TrimSpace(sig.Dir))
	isCloseOnly := strings.Contains(dirLower, "close")
	if hasPos && existing.IsLong != isBuy {
		var grossPnl decimal.Decimal
		if existing.IsLong {
			grossPnl = execPx.Sub(existing.EntryPx).Mul(existing.Size)
		} else {
			grossPnl = existing.EntryPx.Sub(execPx).Mul(existing.Size)
		}
		closeNotional := existing.Size.Mul(execPx)
		closeFee := closeNotional.Mul(feeRatio)
		slipCost := existing.Size.Mul(execPx.Sub(refPx).Abs())
		netPnl := grossPnl.Sub(closeFee)

		l.CashUSDC = l.CashUSDC.Add(existing.MarginUsed).Add(netPnl)
		l.RealizedPnlUSDC = l.RealizedPnlUSDC.Add(netPnl)
		l.TotalFeesUSDC = l.TotalFeesUSDC.Add(closeFee)
		l.TotalSlipUSDC = l.TotalSlipUSDC.Add(slipCost)
		l.TradeCount++
		if netPnl.IsPositive() {
			l.WinCount++
		}
		delete(l.Positions, sig.Coin)
		realizedDelta = netPnl
		execSize = existing.Size
		if isCloseOnly {
			return execSize.Round(cfg.SzDecimals), execPx.Round(6), realizedDelta.Round(6)
		}
		hasPos = false
	} else if isCloseOnly {
		// 无持仓可平，跳过。
		return decimal.Zero, decimal.Zero, decimal.Zero
	}

	// 2) 开仓/加仓：复用 pkg/copymath.ComputePositionSize 确保实盘回测同口径。
	eq := l.Equity()
	if eq.LessThanOrEqual(decimal.Zero) || l.CashUSDC.LessThanOrEqual(decimal.Zero) {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}
	scale := cfg.ScaleFactor.Mul(sizeMult)
	mode := copymath.SizingMode(cfg.SizingMode)
	if mode != copymath.SizingModeProportional && mode != copymath.SizingModeFixedMargin {
		mode = copymath.SizingModeFixedMargin
	}
	sizingInput := copymath.PositionSizeInput{
		Mode:                 mode,
		FollowerEquityUSDC:   eq,
		AvailableMarginUSDC:  l.CashUSDC,
		Leverage:             cfg.Leverage,
		ExecutionPx:          execPx,
		MaxSingleMarginRatio: cfg.MaxSingleMarginRatio,
		WhaleOrderMarginUSDC: sig.NotionalUSD.Div(cfg.Leverage),
		WhaleEquityUSDC:      cfg.WhaleEquityUSDC,
		ScaleFactor:          scale,
		FixedMarginUSDC:      cfg.FixedMarginUSDC.Mul(sizeMult),
		SzDecimals:           cfg.SzDecimals,
	}
	sizeRes, sizeErr := copymath.ComputePositionSize(sizingInput)
	if sizeErr != nil {
		l.SkipCount++
		return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
	}

	openFee := sizeRes.NotionalUSDC.Mul(feeRatio)
	slipCost := sizeRes.Size.Mul(execPx.Sub(refPx).Abs())
	marginReq := sizeRes.CappedMarginUSDC
	if marginReq.Add(openFee).GreaterThan(l.CashUSDC) {
		marginReq = l.CashUSDC.Sub(openFee)
		if marginReq.LessThanOrEqual(decimal.Zero) {
			l.SkipCount++
			return decimal.Zero, decimal.Zero, realizedDelta.Round(6)
		}
	}

	l.CashUSDC = l.CashUSDC.Sub(marginReq).Sub(openFee)
	l.TotalFeesUSDC = l.TotalFeesUSDC.Add(openFee)
	l.TotalSlipUSDC = l.TotalSlipUSDC.Add(slipCost)
	l.TradeCount++

	if hasPos && existing.IsLong == isBuy {
		newSize := existing.Size.Add(sizeRes.Size)
		weightedEntry := existing.EntryPx.Mul(existing.Size).Add(execPx.Mul(sizeRes.Size)).Div(newSize)
		l.Positions[sig.Coin] = Position{
			Coin:       sig.Coin,
			IsLong:     isBuy,
			Size:       newSize,
			EntryPx:    weightedEntry,
			MarginUsed: existing.MarginUsed.Add(marginReq),
			LastMarkPx: refPx,
		}
	} else {
		l.Positions[sig.Coin] = Position{
			Coin:       sig.Coin,
			IsLong:     isBuy,
			Size:       sizeRes.Size,
			EntryPx:    execPx,
			MarginUsed: marginReq,
			LastMarkPx: refPx,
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
