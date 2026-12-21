package backtest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/logging"
	"echelonfi/pkg/copymath"
	"github.com/shopspring/decimal"
)

const (
	maxGeminiResponseBytes = 2 * 1024 * 1024
	decisionsAPIPath       = "/v1beta/decisions"

	slippageBandStrict50  = "strict_50bps"
	slippageBandNormal100 = "normal_100bps"
	slippageBandLoose150  = "loose_150bps"
	slippageBandReject    = "reject"
)

var retryInDelayRe = regexp.MustCompile(`retry in ([0-9]+(?:\.[0-9]+)?)s`)

// DecisionQuestion 描述结构化问题定义（规范化 JSON 计算 questions_hash）。
type DecisionQuestion struct {
	Key    string   `json:"key"`
	Prompt string   `json:"prompt"`
	Enum   []string `json:"enum,omitempty"`
}

// DefaultQuestions 返回固定顺序的回测决策问题集（零业务版本号，由 SHA-256 摘要标识）。
func DefaultQuestions() []DecisionQuestion {
	return []DecisionQuestion{
		{
			Key:    "slippage_band",
			Prompt: "Select max acceptable open slippage band or reject this trade.",
			Enum:   []string{slippageBandStrict50, slippageBandNormal100, slippageBandLoose150, slippageBandReject},
		},
		{
			Key:    "size_multiplier",
			Prompt: "Return position size multiplier in [0.0, 1.5].",
		},
		{
			Key:    "risk_score_1_to_5",
			Prompt: "Rate trade risk from 1 (low) to 5 (extreme).",
		},
		{
			Key:    "reasoning",
			Prompt: "Provide concise reasoning.",
		},
	}
}

// CanonicalQuestions 计算规范化问题集 JSON 与 SHA-256 hex 摘要。
func CanonicalQuestions() (canonicalJSON, questionsHash string) {
	raw, err := json.Marshal(DefaultQuestions())
	if err != nil {
		raw = []byte("[]")
	}
	sum := sha256.Sum256(raw)
	return string(raw), hex.EncodeToString(sum[:])
}

// PITFeatures 封装决策时刻 t 严格仅依赖 <= t 历史切片的确定性特征。
type PITFeatures struct {
	AsOfMs             int64  `json:"as_of_ms"`
	Network            string `json:"network"`
	TraderAddress      string `json:"trader_address"`
	Coin               string `json:"coin"`
	Side               string `json:"side"`
	Dir                string `json:"dir"`
	SignalPx           string `json:"signal_px"`
	SignalSz           string `json:"signal_sz"`
	SignalNotionalUSD  string `json:"signal_notional_usd"`
	Crossed            uint8  `json:"crossed"`
	WhaleHistoryCount  int    `json:"whale_history_count"`
	WhaleClosedPnlSum  string `json:"whale_closed_pnl_sum"`
	WhaleWinRate       string `json:"whale_win_rate"`
	CandleCount        int    `json:"candle_count"`
	LastClosedCandlePx string `json:"last_closed_candle_px"`
	CandleReturnPct    string `json:"candle_return_pct"`
	CandleHighPx       string `json:"candle_high_px"`
	CandleLowPx        string `json:"candle_low_px"`
	IntelCount         int    `json:"intel_count"`
	IntelMaxSeverity   uint8  `json:"intel_max_severity"`
	IntelAvgSentiment  string `json:"intel_avg_sentiment"`
	RulesetHash        string `json:"ruleset_hash"`
	SkillDigests       string `json:"skill_digests"`
}

// BuildPITFeatures 基于已严格按 cutoffMs 过滤的历史数据构造确定性特征。
// 内部再次执行双时间戳硬过滤防御，确保即使调用方误传未来数据也绝不泄漏。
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
	var closedPnlSum decimal.Decimal
	var wins, closedTrades, histCount int
	for _, f := range priorFills {
		if f.FillTimeMs > cutoffMs {
			continue
		}
		if f.FillTimeMs == signal.FillTimeMs && f.Tid > signal.Tid {
			continue
		}
		histCount++
		closedPnlSum = closedPnlSum.Add(f.ClosedPnl)
		if !f.ClosedPnl.IsZero() {
			closedTrades++
			if f.ClosedPnl.IsPositive() {
				wins++
			}
		}
	}
	winRate := "0.0000"
	if closedTrades > 0 {
		winRate = decimal.NewFromInt(int64(wins)).
			Div(decimal.NewFromInt(int64(closedTrades))).
			StringFixed(4)
	}

	validCandles := make([]ch.MarketCandleRow, 0, len(candles))
	for _, c := range candles {
		if c.IsClosed != 1 || c.CloseTimeMs > cutoffMs {
			continue
		}
		validCandles = append(validCandles, c)
	}
	slices.SortFunc(validCandles, func(a, b ch.MarketCandleRow) int {
		if a.CloseTimeMs < b.CloseTimeMs {
			return -1
		}
		if a.CloseTimeMs > b.CloseTimeMs {
			return 1
		}
		return strings.Compare(a.Coin, b.Coin)
	})

	lastClose := decimal.Zero
	firstOpen := decimal.Zero
	highPx := decimal.Zero
	lowPx := decimal.Zero
	for i, c := range validCandles {
		if i == 0 {
			firstOpen = c.Open
			highPx = c.High
			lowPx = c.Low
		} else {
			if c.High.GreaterThan(highPx) {
				highPx = c.High
			}
			if lowPx.IsZero() || c.Low.LessThan(lowPx) {
				lowPx = c.Low
			}
		}
		lastClose = c.Close
	}
	retPct := "0.0000"
	if firstOpen.IsPositive() && lastClose.IsPositive() {
		retPct = lastClose.Sub(firstOpen).Div(firstOpen).Mul(decimal.NewFromInt(100)).StringFixed(4)
	}

	var intelCount int
	var maxSeverity uint8
	var sentSum float64
	for _, item := range intel {
		if item.PublishedAtMs > cutoffMs || item.EffectiveAvailableAtMs > cutoffMs {
			continue
		}
		intelCount++
		if item.SeverityLevel > maxSeverity {
			maxSeverity = item.SeverityLevel
		}
		sentSum += float64(item.SentimentScore)
	}
	avgSent := "0.0000"
	if intelCount > 0 {
		avgSent = fmt.Sprintf("%.4f", sentSum/float64(intelCount))
	}

	digestsSorted := slices.Clone(skillDigests)
	slices.Sort(digestsSorted)

	return PITFeatures{
		AsOfMs:             cutoffMs,
		Network:            network,
		TraderAddress:      strings.ToLower(strings.TrimSpace(signal.TraderAddress)),
		Coin:               signal.Coin,
		Side:               signal.Side,
		Dir:                signal.Dir,
		SignalPx:           signal.Px.StringFixed(6),
		SignalSz:           signal.Sz.StringFixed(6),
		SignalNotionalUSD:  signal.NotionalUSD.StringFixed(2),
		Crossed:            signal.Crossed,
		WhaleHistoryCount:  histCount,
		WhaleClosedPnlSum:  closedPnlSum.StringFixed(2),
		WhaleWinRate:       winRate,
		CandleCount:        len(validCandles),
		LastClosedCandlePx: lastClose.StringFixed(6),
		CandleReturnPct:    retPct,
		CandleHighPx:       highPx.StringFixed(6),
		CandleLowPx:        lowPx.StringFixed(6),
		IntelCount:         intelCount,
		IntelMaxSeverity:   maxSeverity,
		IntelAvgSentiment:  avgSent,
		RulesetHash:        rulesetHash,
		SkillDigests:       strings.Join(digestsSorted, ","),
	}
}

// AssemblePrompt 生成确定性英文 Prompt 原文与其 SHA-256 哈希。
func AssemblePrompt(f PITFeatures, questionsJSON string) (promptText, promptHash string) {
	featuresBytes, err := json.Marshal(f)
	if err != nil {
		featuresBytes = []byte("{}")
	}
	promptText = strings.Join([]string{
		"You are EchelonFi fast copy-trade risk evaluator.",
		"Use ONLY the point-in-time snapshot below. No external assumptions.",
		"FEATURES_JSON=" + string(featuresBytes),
		"QUESTIONS_JSON=" + questionsJSON,
		"Respond strictly as JSON with keys: slippage_band, size_multiplier, risk_score_1_to_5, reasoning.",
	}, "\n")
	sum := sha256.Sum256([]byte(promptText))
	return promptText, hex.EncodeToString(sum[:])
}

// ParsedDecision 描述解析后的模型决策输出。
type ParsedDecision struct {
	Action         string
	SlippageBand   string
	MaxSlippageBps uint32
	SizeMultiplier decimal.Decimal
	RiskScore      uint8
	Reasoning      string
	Degraded       bool
}

// ParseModelResponse 解析单一精简响应 JSON（{"answers": {...}, "usage": {...}}）或裸 answers JSON。
func ParseModelResponse(raw []byte, defaultMaxSlippageBps uint32) (ParsedDecision, error) {
	var envelope struct {
		Answers json.RawMessage `json:"answers"`
	}
	candidate := bytes.TrimSpace(raw)
	if err := json.Unmarshal(candidate, &envelope); err == nil && len(bytes.TrimSpace(envelope.Answers)) > 0 {
		candidate = bytes.TrimSpace(envelope.Answers)
	}

	var ans struct {
		SlippageBand   string  `json:"slippage_band"`
		SizeMultiplier float64 `json:"size_multiplier"`
		RiskScore      int     `json:"risk_score_1_to_5"`
		Reasoning      string  `json:"reasoning"`
	}
	if err := json.Unmarshal(candidate, &ans); err != nil {
		return ParsedDecision{}, fmt.Errorf("parse model answer json: %w", err)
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

	mult := ans.SizeMultiplier
	if math.IsNaN(mult) || math.IsInf(mult, 0) || mult < 0 {
		mult = 0
	}
	if mult > 1.5 {
		mult = 1.5
	}
	if mult == 0 {
		return ParsedDecision{
			Action:         "skip",
			SlippageBand:   band,
			MaxSlippageBps: validated.Uint32(),
			SizeMultiplier: decimal.Zero,
			RiskScore:      clampRiskScore(ans.RiskScore),
			Reasoning:      ans.Reasoning,
		}, nil
	}

	return ParsedDecision{
		Action:         "follow",
		SlippageBand:   band,
		MaxSlippageBps: validated.Uint32(),
		SizeMultiplier: decimal.NewFromFloat(mult).Round(4),
		RiskScore:      clampRiskScore(ans.RiskScore),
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

	// 1. 优先查询 decision.prompt_cache：命中则零重复计费且不扣 Valkey 配额。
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

	// 2. 若未接入真实模型或未配置密钥，明确降级规则层并标记 degraded=true。
	if e.model == nil {
		base.Decision = ruleLayerFallback(defaultMaxSlippageBps, "model unavailable, degraded to rule layer")
		base.RawResponse = `{"answers":{"slippage_band":"normal_100bps","size_multiplier":1,"risk_score_1_to_5":3,"reasoning":"degraded to rule layer"}}`
		return base, nil
	}

	// 3. 受控并发槽位。
	select {
	case e.sem <- struct{}{}:
		defer func() { <-e.sem }()
	case <-ctx.Done():
		return base, fmt.Errorf("wait decision concurrency slot: %w", ctx.Err())
	}

	// 4. 扣减用户当日 Gemini UTC 自然日配额（cacheHit=false）。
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

	// 5. 调用真实决策模型。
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

	// 6. 写回 decision.prompt_cache（幂等 DO NOTHING）。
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

// GeminiHTTPClient 通过 x-goog-api-key 请求头调用 Gemini generateContent REST API。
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

func championDecisionsQuestions() map[string]any {
	return map[string]any{
		"tail_loss_risk": map[string]any{
			"type":         "score",
			"instructions": "Tail-loss risk 0-4. Heavily penalize add/martingale positions, extreme ATR volatility, and adverse 24h extensions; favor fresh low-volatility maker entries.",
			"criteria": []string{
				"0: fresh open, maker, low volatility, favorable funding, low avg loss",
				"1: fresh open, low-to-mid volatility, controlled avg loss, steady recent win rate",
				"2: fresh open with high volatility or taker/crowded funding, or calm low-vol add",
				"3: regular/adverse/crowded/taker add or fresh extreme volatility",
				"4: adverse martingale add with high wick/volume spike or extreme cascade risk",
			},
		},
	}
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

	payload := geminiDecisionsRequest{
		Model:     modelName,
		Input:     req.Prompt,
		Questions: championDecisionsQuestions(),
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
	ans, ok := envelope.Answers["tail_loss_risk"]
	if !ok || ans.Score == nil {
		return DecisionResponse{}, 0, errors.New("gemini decisions response missing tail_loss_risk score")
	}
	risk := *ans.Score
	if risk < 0 {
		risk = 0
	}
	if risk > 4 {
		risk = 4
	}
	risk1To5 := int(math.Round(risk + 1.0))
	if risk1To5 < 1 {
		risk1To5 = 1
	}
	if risk1To5 > 5 {
		risk1To5 = 5
	}
	var band string
	var mult float64
	switch {
	case risk >= 3.1:
		band, mult = slippageBandReject, 0
	case risk >= 2.2:
		band, mult = slippageBandStrict50, math.Round((0.65-0.30*(risk-2.2)/0.9)*100)/100
	case risk >= 1.2:
		band, mult = slippageBandNormal100, math.Round((0.95-0.30*(risk-1.2))*100)/100
	default:
		band, mult = slippageBandLoose150, 1.0
	}
	stdBytes, err := json.Marshal(map[string]any{
		"slippage_band":     band,
		"size_multiplier":   mult,
		"risk_score_1_to_5": risk1To5,
		"tail_loss_risk":    math.Round(risk*10000) / 10000,
		"reasoning":         fmt.Sprintf("decisions tail_loss_risk=%.3f (0-4) -> %s mult=%.2f", risk, band, mult),
	})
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
