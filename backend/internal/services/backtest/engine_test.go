package backtest

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/logging"
	"github.com/shopspring/decimal"
)

type memPromptCache struct {
	items map[string]pg.DecisionPromptCache
	hits  int64
}

func newMemPromptCache() *memPromptCache {
	return &memPromptCache{items: make(map[string]pg.DecisionPromptCache)}
}

func cacheKey(ph, m, qh string) string { return ph + "|" + m + "|" + qh }

func (m *memPromptCache) GetPromptCache(_ context.Context, promptHash, modelName, questionsHash string) (pg.DecisionPromptCache, error) {
	item, ok := m.items[cacheKey(promptHash, modelName, questionsHash)]
	if !ok {
		return pg.DecisionPromptCache{}, ErrPromptCacheNotFound
	}
	return item, nil
}

func (m *memPromptCache) InsertPromptCacheDoNothing(_ context.Context, arg pg.InsertPromptCacheParams) (int64, error) {
	k := cacheKey(arg.PromptHash, arg.ModelName, arg.QuestionsHash)
	if _, exists := m.items[k]; exists {
		return 0, nil
	}
	m.items[k] = pg.DecisionPromptCache{
		PromptHash:    arg.PromptHash,
		ModelName:     arg.ModelName,
		QuestionsHash: arg.QuestionsHash,
		ResponseJSON:  arg.ResponseJSON,
		LatencyMs:     arg.LatencyMs,
		CachedAt:      arg.CachedAt,
	}
	return 1, nil
}

func (m *memPromptCache) RecordPromptCacheHit(_ context.Context, _, _, _ string) error {
	m.hits++
	return nil
}

type memQuota struct {
	used    int64
	charges int64
	refunds int64
	limit   int64
}

func (q *memQuota) ConsumeQuota(_ context.Context, _ string, _ time.Time, limit int64, cacheHit bool) (valkey.QuotaResult, error) {
	if cacheHit {
		return valkey.QuotaResult{Allowed: true, Used: q.used, Remaining: max(limit-q.used, 0), Limit: limit}, nil
	}
	if q.limit > 0 {
		limit = q.limit
	}
	if q.used >= limit {
		return valkey.QuotaResult{Allowed: false, Used: q.used, Remaining: 0, Limit: limit}, nil
	}
	q.used++
	q.charges++
	return valkey.QuotaResult{Allowed: true, Used: q.used, Remaining: limit - q.used, Limit: limit}, nil
}

func (q *memQuota) RefundQuota(_ context.Context, _ string, _ time.Time) (int64, error) {
	if q.used > 0 {
		q.used--
	}
	q.refunds++
	return q.used, nil
}

type countingModel struct {
	calls atomic.Int64
	resp  DecisionResponse
	err   error
}

func (m *countingModel) Evaluate(_ context.Context, _ DecisionRequest) (DecisionResponse, error) {
	m.calls.Add(1)
	if m.err != nil {
		return DecisionResponse{}, m.err
	}
	return m.resp, nil
}

type mockBackfiller struct {
	calls  atomic.Int64
	fills  []ch.TraderFillRow
	slices []ch.MarketTradeSliceRow
}

func (b *mockBackfiller) BackfillWhaleFills(_ context.Context, _, _ string, _, _ int64) ([]ch.TraderFillRow, []ch.MarketTradeSliceRow, error) {
	b.calls.Add(1)
	return b.fills, b.slices, nil
}

func (b *mockBackfiller) BackfillCandles(_ context.Context, _, _, _ string, _, _ int64) ([]ch.MarketCandleRow, error) {
	return nil, nil
}

func TestCachedDecisionEvaluatorHitZeroChargeAndRefund(t *testing.T) {
	cache := newMemPromptCache()
	quota := &memQuota{limit: 10}
	model := &countingModel{
		resp: DecisionResponse{
			ResponseJSON: []byte(`{"answers":{"slippage_band":"strict_50bps","size_multiplier":0.5,"risk_score_1_to_5":2,"reasoning":"ok"}}`),
			LatencyMs:    15.2,
		},
	}
	eval := NewCachedDecisionEvaluator(DefaultModelName, cache, quota, model, 2, 10, nil)

	// 首次未命中：调用模型 + 扣配额 + 写缓存。
	r1, err := eval.Evaluate(context.Background(), "u1", "prompt-1", "ph-1", "[]", "qh-1", 100)
	if err != nil {
		t.Fatalf("first evaluate failed: %v", err)
	}
	if r1.CacheHit {
		t.Fatalf("expected cache miss on first call")
	}
	if model.calls.Load() != 1 || quota.charges != 1 {
		t.Fatalf("expected 1 model call and 1 quota charge, got calls=%d charges=%d", model.calls.Load(), quota.charges)
	}

	// 二次命中：零模型调用、零额外扣配额、命中计数递增。
	r2, err := eval.Evaluate(context.Background(), "u1", "prompt-1", "ph-1", "[]", "qh-1", 100)
	if err != nil {
		t.Fatalf("second evaluate failed: %v", err)
	}
	if !r2.CacheHit {
		t.Fatalf("expected cache hit on second call")
	}
	if model.calls.Load() != 1 || quota.charges != 1 || cache.hits != 1 {
		t.Fatalf("expected zero duplicate call/charge on hit, got calls=%d charges=%d hits=%d",
			model.calls.Load(), quota.charges, cache.hits)
	}

	// 失败路径：扣配额后模型报错，必须自动退还配额。
	failModel := &countingModel{err: errors.New("upstream 500")}
	failEval := NewCachedDecisionEvaluator(DefaultModelName, cache, quota, failModel, 2, 10, nil)
	if _, err = failEval.Evaluate(context.Background(), "u1", "prompt-2", "ph-2", "[]", "qh-1", 100); err == nil {
		t.Fatalf("expected error on failing model")
	}
	if quota.refunds != 1 || quota.used != 1 {
		t.Fatalf("expected quota refunded, got refunds=%d used=%d", quota.refunds, quota.used)
	}
}

func TestEngineBlindVsModelComparisonAndBackfill(t *testing.T) {
	const whale = "0x2222222222222222222222222222222222222222"
	t0 := int64(1_700_000_000_000)

	// 本地 CH 缺少该锦鲤成交，触发 HistoryBackfiller 补拉并回写 WriteMarketTradesSlice。
	bf := &mockBackfiller{
		fills: []ch.TraderFillRow{
			{
				Network:       "mainnet",
				TraderAddress: whale,
				Tid:           10,
				Coin:          "ETH",
				Side:          "B",
				Dir:           "Open Long",
				Px:            decimal.NewFromInt(2000),
				Sz:            decimal.NewFromInt(1),
				NotionalUSD:   decimal.NewFromInt(2000),
				FillTimeMs:    t0 + 1000,
			},
			{
				Network:       "mainnet",
				TraderAddress: whale,
				Tid:           11,
				Coin:          "ETH",
				Side:          "A",
				Dir:           "Close Long",
				Px:            decimal.NewFromInt(1800), // 下跌 10%，模型若跳过则产生正 Alpha。
				Sz:            decimal.NewFromInt(1),
				NotionalUSD:   decimal.NewFromInt(1800),
				FillTimeMs:    t0 + 2000,
			},
		},
		slices: []ch.MarketTradeSliceRow{
			{Network: "mainnet", Coin: "ETH", Tid: 10, Side: "B", Px: decimal.NewFromInt(2000), Sz: decimal.NewFromInt(1), FillTimeMs: t0 + 1000},
			{Network: "mainnet", Coin: "ETH", Tid: 11, Side: "A", Px: decimal.NewFromInt(1800), Sz: decimal.NewFromInt(1), FillTimeMs: t0 + 2000},
		},
	}

	store := &staticMarketStore{fills: map[string][]ch.TraderFillRow{}}
	// 模型明确 reject 开仓，盲跟则亏钱 -> 模型权益 > 盲跟权益，Alpha > 0。
	rejectModel := &countingModel{
		resp: DecisionResponse{
			ResponseJSON: []byte(`{"answers":{"slippage_band":"reject","size_multiplier":0,"risk_score_1_to_5":5,"reasoning":"bearish"}}`),
		},
	}
	eval := NewCachedDecisionEvaluator(DefaultModelName, newMemPromptCache(), &memQuota{limit: 10}, rejectModel, 2, 10, nil)
	eng := NewEngine(store, bf, eval, nil)

	jobCfg, err := ParseJobConfig([]byte(`{
		"whale_addresses": ["` + whale + `"],
		"initial_equity_usdc": "10000",
		"leverage": "2",
		"sizing_mode": "fixed_margin",
		"fixed_margin_usdc": "1000",
		"max_single_margin_ratio": "0.2",
		"taker_fee_bps": "5",
		"sim_slippage_bps": "0"
	}`))
	if err != nil {
		t.Fatalf("ParseJobConfig failed: %v", err)
	}

	res, err := eng.Run(context.Background(), EngineInput{
		JobID:         "bt-compare",
		UserID:        "u1",
		Network:       "mainnet",
		WindowStartMs: t0,
		WindowEndMs:   t0 + 10_000,
		Config:        jobCfg,
	}, EngineHooks{})
	if err != nil {
		t.Fatalf("engine run failed: %v", err)
	}

	if bf.calls.Load() != 1 {
		t.Fatalf("expected 1 backfill call, got %d", bf.calls.Load())
	}
	if len(store.slices) != 2 {
		t.Fatalf("expected 2 slices written back to CH, got %d", len(store.slices))
	}
	if !res.Summary.Model.FinalEquityUSDC.Equal(decimal.NewFromInt(10000)) {
		t.Fatalf("expected model equity unchanged at 10000, got %s", res.Summary.Model.FinalEquityUSDC)
	}
	if !res.Summary.Blind.FinalEquityUSDC.LessThan(decimal.NewFromInt(10000)) {
		t.Fatalf("expected blind equity < 10000, got %s", res.Summary.Blind.FinalEquityUSDC)
	}
	if !res.Summary.AlphaEquityUSDC.IsPositive() {
		t.Fatalf("expected positive alpha equity, got %s", res.Summary.AlphaEquityUSDC)
	}

	// 原子产物写出 & 路径遍历拦截
	tmpDir := t.TempDir()
	path, err := WriteArtifactAtomic(tmpDir, "bt-compare", res)
	if err != nil {
		t.Fatalf("WriteArtifactAtomic failed: %v", err)
	}
	if filepath.Dir(path) != filepath.Clean(tmpDir) {
		t.Fatalf("unexpected artifact path: %s", path)
	}
	if _, err = os.Stat(path); err != nil {
		t.Fatalf("artifact not found: %v", err)
	}
	if _, err = WriteArtifactAtomic(tmpDir, "../escape", res); err == nil {
		t.Fatalf("expected path traversal rejection")
	}
}

func TestGeminiHTTPClientUsesHeaderAndCompactsJSON(t *testing.T) {
	var seenKey string
	var seenPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenKey = r.Header.Get("x-goog-api-key")
		seenPath = r.URL.Path
		if r.URL.Query().Get("key") != "" {
			t.Errorf("api key must not be in query string")
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"candidates": []any{
				map[string]any{
					"content": map[string]any{
						"parts": []any{
							map[string]any{
								"text": `{"slippage_band":"strict_50bps","size_multiplier":0.7,"risk_score_1_to_5":2,"reasoning":"trend ok"}`,
							},
						},
					},
				},
			},
			"usageMetadata": map[string]int{"totalTokenCount": 42},
		})
	}))
	defer srv.Close()

	cli := NewGeminiHTTPClient(Config{
		GeminiBaseURL: srv.URL,
		ModelName:     DefaultModelName,
		GeminiAPIKey:  logging.NewSecretBytes([]byte("test-secret-placeholder")),
		MaxRetries:    1,
	}, srv.Client())

	resp, err := cli.Evaluate(context.Background(), DecisionRequest{Prompt: "hello"})
	if err != nil {
		t.Fatalf("gemini evaluate failed: %v", err)
	}
	if seenKey != "test-secret-placeholder" {
		t.Fatalf("expected x-goog-api-key header, got %q", seenKey)
	}
	if seenPath != "/v1beta/models/"+DefaultModelName+":generateContent" {
		t.Fatalf("unexpected endpoint path: %s", seenPath)
	}
	if len(resp.ResponseJSON) == 0 {
		t.Fatalf("expected non-empty compact cache JSON")
	}
	var compact struct {
		Answers json.RawMessage `json:"answers"`
		Usage   json.RawMessage `json:"usage"`
	}
	if err = json.Unmarshal(resp.ResponseJSON, &compact); err != nil {
		t.Fatalf("invalid compact json: %v", err)
	}
	if len(compact.Answers) == 0 || len(compact.Usage) == 0 {
		t.Fatalf("expected answers and usage keys in compact payload: %s", resp.ResponseJSON)
	}
}
