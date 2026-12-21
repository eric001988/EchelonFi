package backtest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/logging"
	"echelonfi/pkg/copymath"
	"echelonfi/pkg/decisionproto"
	"github.com/shopspring/decimal"
)

const (
	maxGeminiResponseBytes = 2 * 1024 * 1024
	decisionsAPIPath       = "/v1beta/decisions"

	slippageBandStrict50  = decisionproto.SlippageBandStrict50
	slippageBandNormal100 = decisionproto.SlippageBandNormal100
	slippageBandLoose150  = decisionproto.SlippageBandLoose150
	slippageBandReject    = decisionproto.SlippageBandReject
)

var retryInDelayRe = regexp.MustCompile(`retry in ([0-9]+(?:\.[0-9]+)?)s`)

// DefaultQuestions 返回统一共享包中的单问尾险评估定义（零业务版本号）。
func DefaultQuestions() map[string]any {
	return decisionproto.DefaultQuestions()
}

// CanonicalQuestions 计算统一规范化问题集 JSON 与 SHA-256 hex 摘要（回测与实盘共享缓存键）。
func CanonicalQuestions() (canonicalJSON, questionsHash string) {
	return decisionproto.CanonicalQuestions()
}

// PITFeatures 封装决策时刻 t 严格仅依赖 <= t 历史切片的确定性匿名特征与摘要指标。
type PITFeatures struct {
	Proto decisionproto.PITInput `json:"proto"`

	// 兼容既有调试/审计字段（全部严格 PIT，不直接进入匿名 Prompt）。
	AsOfMs            int64  `json:"as_of_ms"`
	Network           string `json:"network"`
	WhaleHistoryCount int    `json:"whale_history_count"`
	WhaleWinRate      string `json:"whale_win_rate"`
	CandleCount       int    `json:"candle_count"`
	IntelCount        int    `json:"intel_count"`
	IntelMaxSeverity  uint8  `json:"intel_max_severity"`
	RulesetHash       string `json:"ruleset_hash"`
	SkillDigests      string `json:"skill_digests"`
}

// BuildPITFeatures 基于严格 <= cutoffMs 的同交易者历史成交、已去重 K 线与双时间戳情报构造匿名 PIT 特征。
// 内部再次执行双时间戳硬过滤防御（含同毫秒 f.Tid >= signal.Tid 剔除），确保零未来泄漏。
func BuildPITFeatures(
	cutoffMs int64,
	network string,
	signal ch.TraderFillRow,
	priorFills []ch.TraderFillRow,
	candles []ch.MarketCandleRow,
	intel []ch.AnonymizedIntelRow,
	rulesetHash string,
	skillDigests []string,
) PITFeatures {
	return BuildPITFeaturesMulti(cutoffMs, network, signal, priorFills, candles, nil, intel, rulesetHash, skillDigests)
}

// BuildPITFeaturesMulti 支持同时传入 1h 与 15m 已收盘 K 线（自动去重并严格过滤 <= cutoffMs）。
func BuildPITFeaturesMulti(
	cutoffMs int64,
	network string,
	signal ch.TraderFillRow,
	priorFills []ch.TraderFillRow,
	candles1h []ch.MarketCandleRow,
	candles15m []ch.MarketCandleRow,
	intel []ch.AnonymizedIntelRow,
	rulesetHash string,
	skillDigests []string,
) PITFeatures {
	sigTrader := strings.ToLower(strings.TrimSpace(signal.TraderAddress))
	isBuy := isBuySide(signal.Side)
	startPosF, _ := signal.StartPosition.Float64()
	isAdd := (isBuy && startPosF > 0) || (!isBuy && startPosF < 0)
	dirLower := strings.ToLower(strings.TrimSpace(signal.Dir))
	isFlip := strings.Contains(dirLower, ">")
	action := "open_long"
	if !isBuy {
		action = "open_short"
	}
	if isFlip {
		if isBuy {
			action = "flip_open_long"
		} else {
			action = "flip_open_short"
		}
	} else if isAdd {
		if isBuy {
			action = "add_long"
		} else {
			action = "add_short"
		}
	}
	sideStr := "LONG"
	if !isBuy {
		sideStr = "SHORT"
	}

	sec := cutoffMs / 1000
	if sec < 0 {
		sec = 0
	}
	hod := int((sec % 86400) / 3600)

	// 1. 严格同交易者 PIT 画像（fill_time_ms < cutoffMs，或同毫秒 tid < signal.Tid）。
	cut24h := cutoffMs - 24*3600*1000
	cut7d := cutoffMs - 7*24*3600*1000
	var (
		histCount, fills24h, fills7d          int
		closedTrades, wins, losses, takers    int
		coinClosed, coinWins, adverseAddCount int
		grossP, grossL, eq, peakEq, maxDDAbs  float64
		coinPnlSum, winBpsSum, lossBpsSum     float64
		lastSameCoinPx                        float64
		lastSameCoinSide                      string
		lastFillMs                            int64
		sizes                                 []float64
		recentClosed                          []bool
		lastSameSidePx                        float64
		hasLastSameSide                       bool
	)
	for _, f := range priorFills {
		if strings.ToLower(strings.TrimSpace(f.TraderAddress)) != sigTrader {
			continue
		}
		if f.FillTimeMs > cutoffMs {
			continue
		}
		if f.FillTimeMs == signal.FillTimeMs && f.Tid >= signal.Tid {
			continue
		}
		histCount++
		if f.FillTimeMs >= cut24h {
			fills24h++
		}
		if f.FillTimeMs >= cut7d {
			fills7d++
		}
		if f.Crossed == 1 {
			takers++
		}
		notionalF, _ := f.NotionalUSD.Abs().Float64()
		if notionalF > 0 {
			sizes = append(sizes, notionalF)
		}
		if f.FillTimeMs > lastFillMs {
			lastFillMs = f.FillTimeMs
		}
		pxF, _ := f.Px.Float64()
		if f.Coin == signal.Coin {
			fDirLower := strings.ToLower(strings.TrimSpace(f.Dir))
			fOpenOrAdd := !strings.Contains(fDirLower, "close") && fDirLower != "sell"
			if lastSameCoinSide == f.Side && fOpenOrAdd && lastSameCoinPx > 0 && pxF > 0 {
				if (f.Side == "B" && pxF < lastSameCoinPx*0.995) || (f.Side == "A" && pxF > lastSameCoinPx*1.005) {
					adverseAddCount++
				}
			}
			lastSameCoinPx = pxF
			lastSameCoinSide = f.Side
			if f.Side == signal.Side && pxF > 0 {
				lastSameSidePx = pxF
				hasLastSameSide = true
			}
		}

		pnlF, _ := f.ClosedPnl.Float64()
		if pnlF != 0 {
			closedTrades++
			isWin := pnlF > 0
			recentClosed = append(recentClosed, isWin)
			if isWin {
				wins++
				grossP += pnlF
				if notionalF > 0 {
					winBpsSum += (pnlF / notionalF) * 10000
				}
			} else {
				losses++
				grossL += math.Abs(pnlF)
				if notionalF > 0 {
					lossBpsSum += (math.Abs(pnlF) / notionalF) * 10000
				}
			}
			eq += pnlF
			if eq > peakEq {
				peakEq = eq
			}
			if dd := peakEq - eq; dd > maxDDAbs {
				maxDDAbs = dd
			}
			if f.Coin == signal.Coin {
				coinClosed++
				coinPnlSum += pnlF
				if isWin {
					coinWins++
				}
			}
		}
	}

	sigPxF, _ := signal.Px.Float64()
	isAdvAdd := false
	if isAdd && hasLastSameSide && sigPxF > 0 {
		if (isBuy && sigPxF < lastSameSidePx*0.995) || (!isBuy && sigPxF > lastSameSidePx*1.005) {
			isAdvAdd = true
		}
	}

	var takerRatio, tradesPerDay, sinceLastMin, winRate, avgWinBps, avgLossBps, pf, coinWR, coinPnlSig float64
	pf = 1.0
	if histCount > 0 {
		takerRatio = float64(takers) / float64(histCount)
		tradesPerDay = float64(fills7d) / 7.0
		sinceLastMin = math.Max(0, float64(cutoffMs-lastFillMs)/60000.0)
	}
	if closedTrades > 0 {
		winRate = float64(wins) / float64(closedTrades)
	}
	if wins > 0 {
		avgWinBps = decisionproto.ClampFloat(winBpsSum/float64(wins), 0, 2000)
	}
	if losses > 0 {
		avgLossBps = decisionproto.ClampFloat(lossBpsSum/float64(losses), 0, 2000)
	}
	if grossL > 0 {
		pf = decisionproto.ClampFloat(grossP/grossL, 0, 10.0)
	} else if wins > 0 {
		pf = 10.0
	}
	if coinClosed > 0 {
		coinWR = float64(coinWins) / float64(coinClosed)
		if coinPnlSum > 0 {
			coinPnlSig = 1
		} else if coinPnlSum < 0 {
			coinPnlSig = -1
		}
	}
	ddDenom := max(peakEq, math.Abs(eq), 1.0)
	ddPct := decisionproto.ClampFloat((maxDDAbs/ddDenom)*100.0, 0, 100)

	var rec10WR, rec30WR float64
	var consecWins, consecLosses int
	if n := len(recentClosed); n > 0 {
		w10, c10 := 0, min(10, n)
		for i := n - c10; i < n; i++ {
			if recentClosed[i] {
				w10++
			}
		}
		rec10WR = float64(w10) / float64(c10)
		w30, c30 := 0, min(30, n)
		for i := n - c30; i < n; i++ {
			if recentClosed[i] {
				w30++
			}
		}
		rec30WR = float64(w30) / float64(c30)
		for i := n - 1; i >= 0; i-- {
			if !recentClosed[i] {
				consecLosses++
			} else {
				break
			}
		}
		for i := n - 1; i >= 0; i-- {
			if recentClosed[i] {
				consecWins++
			} else {
				break
			}
		}
	}

	relSize := 1.0
	sigNotionalF, _ := signal.NotionalUSD.Abs().Float64()
	if len(sizes) > 0 && sigNotionalF > 0 {
		tail := sizes
		if len(tail) > 100 {
			tail = tail[len(tail)-100:]
		}
		cp := make([]float64, len(tail))
		copy(cp, tail)
		sort.Float64s(cp)
		if med := cp[len(cp)/2]; med > 0 {
			relSize = decisionproto.ClampFloat(sigNotionalF/med, 0.01, 20.0)
		}
	}

	// 2. K 线严格已收盘 <= cutoffMs 并按 CloseTimeMs 去重排序。
	c1h := toProtoCandlesPIT(candles1h, signal.Coin, cutoffMs, 80)
	c15m := toProtoCandlesPIT(candles15m, signal.Coin, cutoffMs, 32)
	ind := decisionproto.ComputeCandleIndicators(c1h, c15m)

	// 3. 情报严格双时间戳统计（不泄露明文）。
	var intelCount int
	var maxSeverity uint8
	for _, item := range intel {
		if item.PublishedAtMs > cutoffMs || item.EffectiveAvailableAtMs > cutoffMs {
			continue
		}
		intelCount++
		if item.SeverityLevel > maxSeverity {
			maxSeverity = item.SeverityLevel
		}
	}

	digestsSorted := slices.Clone(skillDigests)
	slices.Sort(digestsSorted)

	return PITFeatures{
		Proto: decisionproto.PITInput{
			AssetClass:         decisionproto.ClassifyAssetClass(signal.Coin),
			Action:             action,
			Side:               sideStr,
			IsAdd:              isAdd,
			IsAdvAdd:           isAdvAdd,
			IsTaker:            signal.Crossed == 1,
			TrRelSize:          relSize,
			HourOfDayUTC:       hod,
			TrFillsTotal:       histCount,
			TrFills24h:         fills24h,
			TrTradesPerDay:     tradesPerDay,
			TrClosedCount:      closedTrades,
			TrWinRate:          winRate,
			TrProfitFactor:     pf,
			TrAvgWinBps:        avgWinBps,
			TrAvgLossBps:       avgLossBps,
			TrTakerRatio:       takerRatio,
			TrDrawdownPct:      ddPct,
			TrRecent10WR:       rec10WR,
			TrRecent30WR:       rec30WR,
			TrConsecWins:       consecWins,
			TrConsecLosses:     consecLosses,
			TrCoinClosedCount:  coinClosed,
			TrCoinWinRate:      coinWR,
			TrCoinRecentPnLSig: coinPnlSig,
			TrAdverseAddCount:  adverseAddCount,
			TrSinceLastMin:     sinceLastMin,
			ATR14_15mPct:       ind.ATR14_15mPct,
			ATR14_1hPct:        ind.ATR14_1hPct,
			Vol1hAnnPct:        ind.Vol1hAnnPct,
			RSI14_1h:           ind.RSI14_1h,
			ZScore20_1h:        ind.ZScore20_1h,
			VolRatio1h:         ind.VolRatio1h,
			Range24hPos:        ind.Range24hPos,
			DDFrom24hHigh:      ind.DDFrom24hHigh,
			RunFrom24hLow:      ind.RunFrom24hLow,
			WickRatio15m:       ind.WickRatio15m,
			FundingAligned:     "neutral",
		},
		AsOfMs:            cutoffMs,
		Network:           network,
		WhaleHistoryCount: histCount,
		WhaleWinRate:      fmt.Sprintf("%.4f", winRate),
		CandleCount:       len(c1h),
		IntelCount:        intelCount,
		IntelMaxSeverity:  maxSeverity,
		RulesetHash:       rulesetHash,
		SkillDigests:      strings.Join(digestsSorted, ","),
	}
}

func toProtoCandlesPIT(all []ch.MarketCandleRow, coin string, cutoffMs int64, maxCount int) []decisionproto.Candle {
	if len(all) == 0 {
		return nil
	}
	raw := make([]decisionproto.Candle, 0, min(len(all), maxCount*2))
	for _, c := range all {
		if c.Coin != coin || c.IsClosed != 1 || c.CloseTimeMs <= 0 || c.CloseTimeMs > cutoffMs {
			continue
		}
		o, _ := c.Open.Float64()
		h, _ := c.High.Float64()
		l, _ := c.Low.Float64()
		cl, _ := c.Close.Float64()
		v, _ := c.Volume.Float64()
		raw = append(raw, decisionproto.Candle{
			OpenMs:  c.OpenTimeMs,
			CloseMs: c.CloseTimeMs,
			Open:    o,
			High:    h,
			Low:     l,
			Close:   cl,
			Volume:  v,
		})
	}
	dedup := decisionproto.DedupSortedCandles(raw)
	if len(dedup) > maxCount {
		dedup = dedup[len(dedup)-maxCount:]
	}
	return dedup
}

// AssemblePrompt 使用共享 decisionproto 生成确定性匿名英文 Prompt 原文与其 SHA-256 哈希。
func AssemblePrompt(f PITFeatures, _ string) (promptText, promptHash string) {
	return AssemblePromptWithMode(f, false)
}

// AssemblePromptWithMode 支持按开关渲染强化锚点行（默认 false）。
func AssemblePromptWithMode(f PITFeatures, enhanced bool) (promptText, promptHash string) {
	promptText = decisionproto.FormatAnonymousPrompt(f.Proto, enhanced)
	return promptText, decisionproto.HashText(promptText)
}

// ParsedDecision 描述解析后的模型决策输出。
type ParsedDecision struct {
	Action         string
	SlippageBand   string
	MaxSlippageBps uint32
	SizeMultiplier decimal.Decimal
	RiskScore      uint8
	TailLossRisk   float64
	HasTailRisk    bool
	Reasoning      string
	Degraded       bool
}

// ParseModelResponse 解析单一精简响应 JSON（{"answers": {...}, "usage": {...}}）或裸 answers JSON。
// size_multiplier 硬上限严锁 decisionproto.MaxSizeMultiplierHardCap (1.0)。
func ParseModelResponse(raw []byte, defaultMaxSlippageBps uint32) (ParsedDecision, error) {
	var envelope struct {
		Answers json.RawMessage `json:"answers"`
	}
	candidate := bytes.TrimSpace(raw)
	if err := json.Unmarshal(candidate, &envelope); err == nil && len(bytes.TrimSpace(envelope.Answers)) > 0 {
		candidate = bytes.TrimSpace(envelope.Answers)
	}

	var ans struct {
		SlippageBand   string   `json:"slippage_band"`
		SizeMultiplier float64  `json:"size_multiplier"`
		RiskScore      int      `json:"risk_score_1_to_5"`
		TailLossRisk   *float64 `json:"tail_loss_risk"`
		Reasoning      string   `json:"reasoning"`
	}
	if err := json.Unmarshal(candidate, &ans); err != nil {
		return ParsedDecision{}, fmt.Errorf("parse model answer json: %w", err)
	}

	tailRisk := 0.0
	hasTailRisk := false
	if ans.TailLossRisk != nil && !math.IsNaN(*ans.TailLossRisk) && !math.IsInf(*ans.TailLossRisk, 0) {
		tailRisk = decisionproto.ClampFloat(*ans.TailLossRisk, 0, 4)
		hasTailRisk = true
	}

	band := strings.TrimSpace(ans.SlippageBand)
	if band == "" {
		band = slippageBandNormal100
	}
	if band == slippageBandReject || strings.EqualFold(band, "OPEN_SLIPPAGE_BAND_REJECT") {
		return ParsedDecision{
			Action:         "skip",
			SlippageBand:   slippageBandReject,
			MaxSlippageBps: 0,
			SizeMultiplier: decimal.Zero,
			RiskScore:      clampRiskScore(ans.RiskScore),
			TailLossRisk:   tailRisk,
			HasTailRisk:    hasTailRisk,
			Reasoning:      ans.Reasoning,
		}, nil
	}

	validated, err := copymath.ValidatedSlippageFromBand(band)
	if err != nil {
		if errors.Is(err, copymath.ErrSlippageBandReject) {
			return ParsedDecision{
				Action:         "skip",
				SlippageBand:   slippageBandReject,
				SizeMultiplier: decimal.Zero,
				RiskScore:      clampRiskScore(ans.RiskScore),
				TailLossRisk:   tailRisk,
				HasTailRisk:    hasTailRisk,
				Reasoning:      ans.Reasoning,
			}, nil
		}
		if defaultMaxSlippageBps == 0 {
			defaultMaxSlippageBps = copymath.SlippageBpsNormal
		}
		fallback, fbErr := copymath.NewValidatedSlippageBps(defaultMaxSlippageBps)
		if fbErr != nil {
			return ParsedDecision{}, fmt.Errorf("invalid fallback slippage bps: %w", fbErr)
		}
		validated = fallback
	}

	mult := decisionproto.ClampFloat(ans.SizeMultiplier, 0, decisionproto.MaxSizeMultiplierHardCap)
	if mult == 0 {
		return ParsedDecision{
			Action:         "skip",
			SlippageBand:   band,
			MaxSlippageBps: validated.Uint32(),
			SizeMultiplier: decimal.Zero,
			RiskScore:      clampRiskScore(ans.RiskScore),
			TailLossRisk:   tailRisk,
			HasTailRisk:    hasTailRisk,
			Reasoning:      ans.Reasoning,
		}, nil
	}

	return ParsedDecision{
		Action:         "follow",
		SlippageBand:   band,
		MaxSlippageBps: validated.Uint32(),
		SizeMultiplier: decimal.NewFromFloat(mult).Round(4),
		RiskScore:      clampRiskScore(ans.RiskScore),
		TailLossRisk:   tailRisk,
		HasTailRisk:    hasTailRisk,
		Reasoning:      ans.Reasoning,
	}, nil
}

func clampRiskScore(score int) uint8 {
	if score < 1 {
		return 1
	}
	if score > 5 {
		return 5
	}
	return uint8(score) //nolint:gosec // 已夹紧至 [1, 5]
}

// DecisionEvalResult 封装一次完整决策评估（含缓存命中与原始反馈）。
type DecisionEvalResult struct {
	PromptText    string
	PromptHash    string
	QuestionsHash string
	RawResponse   string
	CacheHit      bool
	LatencyMs     float64
	Decision      ParsedDecision
}

// CachedDecisionEvaluator 负责先查 prompt_cache、未命中控并发并扣 Valkey 配额、调真实模型并写回缓存。
type CachedDecisionEvaluator struct {
	modelName  string
	cache      PromptCacheStore
	quota      QuotaManager
	model      DecisionModel
	dailyLimit int64
	sem        chan struct{}
	now        func() time.Time
	mu         sync.Mutex
}

// NewCachedDecisionEvaluator 构造带缓存与配额控制的评估器。
func NewCachedDecisionEvaluator(
	modelName string,
	cache PromptCacheStore,
	quota QuotaManager,
	model DecisionModel,
	concurrency int,
	dailyLimit int64,
	nowFn func() time.Time,
) *CachedDecisionEvaluator {
	if strings.TrimSpace(modelName) == "" {
		modelName = DefaultModelName
	}
	if concurrency <= 0 {
		concurrency = DefaultModelConcurrency
	}
	if dailyLimit <= 0 {
		dailyLimit = DefaultDailyQuotaLimit
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &CachedDecisionEvaluator{
		modelName:  modelName,
		cache:      cache,
		quota:      quota,
		model:      model,
		dailyLimit: dailyLimit,
		sem:        make(chan struct{}, concurrency),
		now:        nowFn,
	}
}

// Evaluate 严格按「查缓存 -> 命中零计费不扣配额 -> 未命中扣配额调模型 -> 写回缓存」流程执行。
func (e *CachedDecisionEvaluator) Evaluate(
	ctx context.Context,
	userID string,
	promptText, promptHash, questionsJSON, questionsHash string,
	defaultMaxSlippageBps uint32,
) (DecisionEvalResult, error) {
	base := DecisionEvalResult{
		PromptText:    promptText,
		PromptHash:    promptHash,
		QuestionsHash: questionsHash,
	}

	if e.cache != nil {
		cached, err := e.cache.GetPromptCache(ctx, promptHash, e.modelName, questionsHash)
		if err == nil {
			if hitErr := e.cache.RecordPromptCacheHit(ctx, promptHash, e.modelName, questionsHash); hitErr != nil {
				_ = hitErr //nolint:errcheck // 命中计数更新失败不阻塞主决策返回
			}
			parsed, parseErr := ParseModelResponse(cached.ResponseJSON, defaultMaxSlippageBps)
			if parseErr == nil {
				base.CacheHit = true
				base.RawResponse = string(cached.ResponseJSON)
				base.LatencyMs = cached.LatencyMs
				base.Decision = parsed
				return base, nil
			}
		} else if !isNotFound(err) {
			return base, fmt.Errorf("lookup prompt cache: %w", err)
		}
	}

	if e.model == nil {
		base.Decision = ruleLayerFallback(defaultMaxSlippageBps, "model unavailable, degraded to rule layer")
		base.RawResponse = `{"answers":{"slippage_band":"normal_100bps","size_multiplier":1,"risk_score_1_to_5":3,"reasoning":"degraded to rule layer"}}`
		return base, nil
	}

	select {
	case e.sem <- struct{}{}:
		defer func() { <-e.sem }()
	case <-ctx.Done():
		return base, fmt.Errorf("wait decision concurrency slot: %w", ctx.Err())
	}

	utcNow := e.now().UTC()
	quotaCharged := false
	if e.quota != nil {
		qr, err := e.quota.ConsumeQuota(ctx, userID, utcNow, e.dailyLimit, false)
		if err != nil {
			return base, fmt.Errorf("consume gemini quota: %w", err)
		}
		if !qr.Allowed {
			return base, fmt.Errorf("%w: used=%d limit=%d", ErrQuotaExceeded, qr.Used, qr.Limit)
		}
		quotaCharged = true
	}

	resp, err := e.model.Evaluate(ctx, DecisionRequest{
		Prompt:        promptText,
		PromptHash:    promptHash,
		QuestionsHash: questionsHash,
		QuestionsJSON: questionsJSON,
		ModelName:     e.modelName,
	})
	if err != nil {
		if quotaCharged && e.quota != nil {
			if _, refErr := e.quota.RefundQuota(context.WithoutCancel(ctx), userID, utcNow); refErr != nil {
				return base, fmt.Errorf("model evaluate failed (%w) and refund quota failed: %w", err, refErr)
			}
		}
		return base, fmt.Errorf("evaluate decision model: %w", err)
	}

	payload := resp.ResponseJSON
	if len(payload) == 0 && resp.RawText != "" {
		payload = []byte(resp.RawText)
	}
	parsed, parseErr := ParseModelResponse(payload, defaultMaxSlippageBps)
	if parseErr != nil {
		if quotaCharged && e.quota != nil {
			if _, refErr := e.quota.RefundQuota(context.WithoutCancel(ctx), userID, utcNow); refErr != nil {
				return base, fmt.Errorf("parse model response failed (%w) and refund quota failed: %w", parseErr, refErr)
			}
		}
		return base, parseErr
	}

	if e.cache != nil {
		e.mu.Lock()
		_, cacheErr := e.cache.InsertPromptCacheDoNothing(ctx, pg.InsertPromptCacheParams{
			PromptHash:    promptHash,
			ModelName:     e.modelName,
			QuestionsHash: questionsHash,
			ResponseJSON:  payload,
			LatencyMs:     resp.LatencyMs,
			CachedAt:      utcNow,
		})
		e.mu.Unlock()
		if cacheErr != nil {
			return base, fmt.Errorf("store prompt cache: %w", cacheErr)
		}
	}

	base.CacheHit = false
	base.RawResponse = string(payload)
	base.LatencyMs = resp.LatencyMs
	base.Decision = parsed
	return base, nil
}

func ruleLayerFallback(defaultMaxSlippageBps uint32, reason string) ParsedDecision {
	if defaultMaxSlippageBps == 0 {
		defaultMaxSlippageBps = copymath.SlippageBpsWide
	}
	return ParsedDecision{
		Action:         "follow",
		SlippageBand:   slippageBandNormal100,
		MaxSlippageBps: defaultMaxSlippageBps,
		SizeMultiplier: decimal.NewFromInt(1),
		RiskScore:      3,
		Reasoning:      reason,
		Degraded:       true,
	}
}

// GeminiHTTPClient 通过 x-goog-api-key 请求头调用 Gemini Decisions API（POST /v1beta/decisions）。
// 密钥永不出现在 URL、日志或错误信息中。
type GeminiHTTPClient struct {
	baseURL        string
	modelName      string
	apiKey         logging.SecretBytes
	httpClient     *http.Client
	maxRetries     int
	retryBaseDelay time.Duration
}

// NewGeminiHTTPClient 构造真实 Gemini HTTP 客户端。
func NewGeminiHTTPClient(cfg Config, httpClient *http.Client) *GeminiHTTPClient {
	cfg = cfg.withDefaults()
	client := httpClient
	if client == nil {
		client = &http.Client{Timeout: cfg.RequestTimeout}
	}
	return &GeminiHTTPClient{
		baseURL:        strings.TrimRight(cfg.GeminiBaseURL, "/"),
		modelName:      cfg.ModelName,
		apiKey:         cfg.GeminiAPIKey,
		httpClient:     client,
		maxRetries:     cfg.MaxRetries,
		retryBaseDelay: cfg.RetryBaseDelay,
	}
}

type geminiDecisionsRequest struct {
	Model     string         `json:"model"`
	Input     string         `json:"input"`
	Questions map[string]any `json:"questions"`
}

type geminiDecisionAnswer struct {
	Type       string   `json:"type"`
	Score      *float64 `json:"score,omitempty"`
	Confidence *float64 `json:"confidence,omitempty"`
}

type geminiDecisionsResponse struct {
	Answers map[string]geminiDecisionAnswer `json:"answers"`
	Usage   json.RawMessage                 `json:"usage"`
}

type compactCachePayload struct {
	Answers json.RawMessage `json:"answers"`
	Usage   json.RawMessage `json:"usage,omitempty"`
}

// Evaluate 调用 Gemini Decisions API（POST /v1beta/decisions）返回精简缓存 JSON（仅 answers + usage）。
func (c *GeminiHTTPClient) Evaluate(ctx context.Context, req DecisionRequest) (DecisionResponse, error) {
	if c.apiKey.Len() == 0 {
		return DecisionResponse{}, ErrEmptyAPIKey
	}
	modelName := strings.TrimSpace(req.ModelName)
	if modelName == "" {
		modelName = c.modelName
	}

	questions := decisionproto.DefaultQuestions()
	if trimmed := strings.TrimSpace(req.QuestionsJSON); trimmed != "" && trimmed != "{}" {
		var custom map[string]any
		if err := json.Unmarshal([]byte(trimmed), &custom); err == nil {
			if _, hasTail := custom[decisionproto.RiskKeyTailLoss]; hasTail {
				questions = custom
			}
		}
	}

	payload := geminiDecisionsRequest{
		Model:     modelName,
		Input:     req.Prompt,
		Questions: questions,
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return DecisionResponse{}, fmt.Errorf("marshal gemini decisions request: %w", err)
	}

	endpoint := c.baseURL + decisionsAPIPath
	start := time.Now()
	attempts := 1 + c.maxRetries
	var lastErr error
	for attempt := range attempts {
		resp, retryHint, callErr := c.doOnce(ctx, endpoint, bodyBytes)
		if callErr == nil {
			resp.LatencyMs = float64(time.Since(start).Microseconds()) / 1000.0
			return resp, nil
		}
		lastErr = callErr
		if !errors.Is(callErr, ErrRetryableGemini) || ctx.Err() != nil || attempt == attempts-1 {
			break
		}
		delay := c.retryBaseDelay * time.Duration(1<<attempt)
		if retryHint > 0 && retryHint+time.Second > delay {
			delay = retryHint + time.Second
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return DecisionResponse{}, fmt.Errorf("gemini retry canceled: %w (last error: %w)", ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
	return DecisionResponse{}, fmt.Errorf("gemini request failed after %d attempts: %w", attempts, lastErr)
}

func (c *GeminiHTTPClient) doOnce(ctx context.Context, endpoint string, bodyBytes []byte) (res DecisionResponse, retryHint time.Duration, retErr error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return DecisionResponse{}, 0, fmt.Errorf("build gemini http request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if revealErr := c.apiKey.Reveal(func(b []byte) error {
		httpReq.Header.Set("x-goog-api-key", string(b))
		return nil
	}); revealErr != nil {
		return DecisionResponse{}, 0, fmt.Errorf("set gemini auth header: %w", revealErr)
	}

	httpResp, err := c.httpClient.Do(httpReq) //nolint:gosec // 端点由服务端受控配置注入，且请求已带 ctx 超时
	if err != nil {
		if ctx.Err() != nil {
			return DecisionResponse{}, 0, fmt.Errorf("gemini http context done: %w", ctx.Err())
		}
		return DecisionResponse{}, 0, fmt.Errorf("%w: transport error: %w", ErrRetryableGemini, err)
	}
	defer func() {
		if closeErr := httpResp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close gemini response body: %w", closeErr)
		}
	}()

	rawBody, err := io.ReadAll(io.LimitReader(httpResp.Body, maxGeminiResponseBytes))
	if err != nil {
		return DecisionResponse{}, 0, fmt.Errorf("%w: read gemini response body: %w", ErrRetryableGemini, err)
	}
	if httpResp.StatusCode == http.StatusTooManyRequests || httpResp.StatusCode >= http.StatusInternalServerError {
		if m := retryInDelayRe.FindStringSubmatch(string(rawBody)); len(m) == 2 {
			if sec, pErr := strconv.ParseFloat(m[1], 64); pErr == nil && sec > 0 && sec <= 120 {
				retryHint = time.Duration((sec + 1.0) * float64(time.Second))
			}
		}
		return DecisionResponse{}, retryHint, fmt.Errorf("%w: status=%d body=%s", ErrRetryableGemini, httpResp.StatusCode, truncateError(rawBody))
	}
	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return DecisionResponse{}, 0, fmt.Errorf("gemini rejected request: status=%d body=%s", httpResp.StatusCode, truncateError(rawBody))
	}

	var envelope geminiDecisionsResponse
	if unmarshalErr := json.Unmarshal(rawBody, &envelope); unmarshalErr != nil {
		return DecisionResponse{}, 0, fmt.Errorf("unmarshal gemini decisions envelope: %w", unmarshalErr)
	}
	ans, ok := envelope.Answers[decisionproto.RiskKeyTailLoss]
	if !ok || ans.Score == nil {
		return DecisionResponse{}, 0, errors.New("gemini decisions response missing tail_loss_risk score")
	}
	conf := 0.5
	if ans.Confidence != nil {
		conf = *ans.Confidence
	}
	stdBytes, err := decisionproto.MapScoreToStandardJSON(*ans.Score, conf)
	if err != nil {
		return DecisionResponse{}, 0, fmt.Errorf("marshal mapped decision json: %w", err)
	}

	compact := compactCachePayload{
		Answers: json.RawMessage(stdBytes),
	}
	if len(envelope.Usage) > 0 && string(envelope.Usage) != "null" {
		compact.Usage = envelope.Usage
	}
	compactBytes, err := json.Marshal(compact)
	if err != nil {
		return DecisionResponse{}, 0, fmt.Errorf("marshal compact gemini cache payload: %w", err)
	}
	return DecisionResponse{
		RawText:      string(stdBytes),
		ResponseJSON: compactBytes,
	}, 0, nil
}

func truncateError(raw []byte) string {
	s := strings.TrimSpace(string(raw))
	if len(s) > 256 {
		return s[:256]
	}
	return s
}
