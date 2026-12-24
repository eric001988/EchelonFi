package decision_worker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/pkg/copymath"
	"github.com/shopspring/decimal"
)

type fakeFeatureReader struct {
	fills   []TradeFeature
	candles []CandleFeature
	intel   []IntelFeature
	macro   []MacroIndexFeature
}

func (f *fakeFeatureReader) ReadTraderFills(_ context.Context, _ FeatureQuery) ([]TradeFeature, error) {
	return f.fills, nil
}
func (f *fakeFeatureReader) ReadClosedCandles(_ context.Context, q FeatureQuery) ([]CandleFeature, error) {
	var out []CandleFeature
	for _, c := range f.candles {
		if c.Interval != "" && q.CandleInterval != "" && !strings.EqualFold(c.Interval, q.CandleInterval) {
			continue
		}
		out = append(out, c)
	}
	return out, nil
}
func (f *fakeFeatureReader) ReadAnonymizedIntel(_ context.Context, _ FeatureQuery) ([]IntelFeature, error) {
	return f.intel, nil
}
func (f *fakeFeatureReader) ReadMacroIndices(_ context.Context, _ FeatureQuery) ([]MacroIndexFeature, error) {
	return f.macro, nil
}

type fakeSkillStore struct {
	mu     sync.Mutex
	skills []PromptSkill
	err    error
}

func (s *fakeSkillStore) ListActiveSkills(_ context.Context) ([]PromptSkill, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return nil, s.err
	}
	cp := make([]PromptSkill, len(s.skills))
	copy(cp, s.skills)
	return cp, nil
}

func (s *fakeSkillStore) set(skills []PromptSkill, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.skills = skills
	s.err = err
}

type fakeCacheStore struct {
	mu       sync.Mutex
	entries  map[string]PromptCacheEntry
	hitCalls int
	inserted int
}

func newFakeCacheStore() *fakeCacheStore {
	return &fakeCacheStore{entries: make(map[string]PromptCacheEntry)}
}

func cacheMapKey(promptHash, modelName, questionsHash string) string {
	return promptHash + "|" + modelName + "|" + questionsHash
}

func (c *fakeCacheStore) Get(_ context.Context, promptHash, modelName, questionsHash string) (PromptCacheEntry, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[cacheMapKey(promptHash, modelName, questionsHash)]
	return e, ok, nil
}

func (c *fakeCacheStore) RecordHit(_ context.Context, _, _, _ string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.hitCalls++
	return nil
}

func (c *fakeCacheStore) InsertDoNothing(_ context.Context, entry PromptCacheEntry) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k := cacheMapKey(entry.PromptHash, entry.ModelName, entry.QuestionsHash)
	if _, exists := c.entries[k]; exists {
		return 0, nil
	}
	c.entries[k] = entry
	c.inserted++
	return 1, nil
}

type fakeQuotaManager struct {
	mu          sync.Mutex
	used        int64
	consumeHit  int
	consumeMiss int
	refunds     int
	denyAll     bool
	err         error
}

func (q *fakeQuotaManager) ConsumeQuota(_ context.Context, _ string, _ time.Time, limit int64, cacheHit bool) (valkey.QuotaResult, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.err != nil {
		return valkey.QuotaResult{}, q.err
	}
	if cacheHit {
		q.consumeHit++
		return valkey.QuotaResult{Allowed: true, Used: q.used, Remaining: max(limit-q.used, 0), Limit: limit}, nil
	}
	q.consumeMiss++
	if q.denyAll || q.used >= limit {
		return valkey.QuotaResult{Allowed: false, Used: limit, Remaining: 0, Limit: limit}, nil
	}
	q.used++
	return valkey.QuotaResult{Allowed: true, Used: q.used, Remaining: max(limit-q.used, 0), Limit: limit}, nil
}

func (q *fakeQuotaManager) RefundQuota(_ context.Context, _ string, _ time.Time) (int64, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.refunds++
	if q.used > 0 {
		q.used--
	}
	return q.used, nil
}

type fakeLogWriter struct {
	mu   sync.Mutex
	logs []DecisionLogRecord
}

func (l *fakeLogWriter) WriteDecisionLog(_ context.Context, rec DecisionLogRecord) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.logs = append(l.logs, rec)
	return nil
}

type fakeOutboxWriter struct {
	mu      sync.Mutex
	records []OutboxRecord
}

func (o *fakeOutboxWriter) InsertOutbox(_ context.Context, rec OutboxRecord) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.records = append(o.records, rec)
	return nil
}

type fakeUoW struct {
	calls atomic.Int64
}

func (u *fakeUoW) RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	u.calls.Add(1)
	return fn(ctx)
}

type fakeGeminiCaller struct {
	mu    sync.Mutex
	calls int
	resp  GeminiResponse
	err   error
	fn    func(ctx context.Context, req GeminiRequest) (GeminiResponse, error)
}

func (g *fakeGeminiCaller) Evaluate(ctx context.Context, req GeminiRequest) (GeminiResponse, error) {
	g.mu.Lock()
	g.calls++
	fn := g.fn
	resp := g.resp
	err := g.err
	g.mu.Unlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return resp, err
}

type fakeMsg struct {
	id      string
	subject string
	payload []byte
	acked   atomic.Bool
	naked   atomic.Bool
}

func (m *fakeMsg) ID() string                        { return m.id }
func (m *fakeMsg) Subject() string                   { return m.subject }
func (m *fakeMsg) Payload() []byte                   { return m.payload }
func (m *fakeMsg) Ack(_ context.Context) error       { m.acked.Store(true); return nil }
func (m *fakeMsg) Nak(_ context.Context) error       { m.naked.Store(true); return nil }
func (m *fakeMsg) InProgress(_ context.Context) error { return nil }

type fakeConsumer struct {
	mu       sync.Mutex
	batches  [][]mq.Message
	drained  atomic.Bool
	onFetch  func()
}

func (c *fakeConsumer) Fetch(ctx context.Context, _ int) ([]mq.Message, error) {
	if c.onFetch != nil {
		c.onFetch()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if len(c.batches) == 0 {
		return nil, nil
	}
	b := c.batches[0]
	c.batches = c.batches[1:]
	return b, nil
}

func (c *fakeConsumer) Drain(_ context.Context) error {
	c.drained.Store(true)
	return nil
}

func sampleEvalRequest(cutoffMs int64) EvalRequest {
	return EvalRequest{
		SignalID:               "sig-001",
		UserID:                 "user-001",
		SubscriptionID:         "sub-001",
		SignalNetwork:          "mainnet",
		ExecutionNetwork:       "mainnet",
		WhaleAddress:           "0x1111111111111111111111111111111111111111",
		Coin:                   "BTC",
		AssetClass:             "major",
		Side:                   "buy",
		SignalAction:           "open",
		CurrentPx:              decimal.NewFromInt(95000),
		WhalePx:                decimal.NewFromInt(94950),
		WhaleSz:                decimal.RequireFromString("0.5"),
		SignalTimeMs:           cutoffMs,
		RiskPreference:         "balanced",
		MaxLeverage:            5,
		UserMaxOpenSlippageBps: 100,
		AntiKnifeFloorBps:      200,
		ObservedOpenEpoch:      7,
		ConfigDigest:           "0123456789abcdef",
	}
}

func TestPITFeatureAssembler_FiltersFutureLeakageAndNoFINAL(t *testing.T) {
	cutoff := int64(1_700_000_000_000)
	reader := &fakeFeatureReader{
		fills: []TradeFeature{
			{Coin: "BTC", FillTimeMs: cutoff - 5000, NotionalUSD: decimal.NewFromInt(10000), ClosedPnl: decimal.NewFromInt(200), Crossed: true},
			{Coin: "BTC", FillTimeMs: cutoff, NotionalUSD: decimal.NewFromInt(5000), ClosedPnl: decimal.NewFromInt(-50), Crossed: false},
			{Coin: "BTC", FillTimeMs: cutoff + 1, NotionalUSD: decimal.NewFromInt(999999), ClosedPnl: decimal.NewFromInt(88888)}, // 未来成交，必须拦截
		},
		candles: []CandleFeature{
			{Coin: "BTC", Interval: "1h", CloseTimeMs: cutoff - 900_000, Open: decimal.NewFromInt(94000), High: decimal.NewFromInt(95000), Low: decimal.NewFromInt(93500), Close: decimal.NewFromInt(94800), IsClosed: true},
			{Coin: "BTC", Interval: "1h", CloseTimeMs: cutoff, Open: decimal.NewFromInt(94800), High: decimal.NewFromInt(95200), Low: decimal.NewFromInt(94600), Close: decimal.NewFromInt(95000), IsClosed: false}, // 未收盘，必须拦截
			{Coin: "BTC", Interval: "1h", CloseTimeMs: cutoff + 900_000, Open: decimal.NewFromInt(95000), High: decimal.NewFromInt(99999), Low: decimal.NewFromInt(94000), Close: decimal.NewFromInt(99000), IsClosed: true}, // 未来 K 线，必须拦截
		},
		intel: []IntelFeature{
			{ItemID: "ok-1", PublishedAtMs: cutoff - 1000, EffectiveAvailableAtMs: cutoff - 500, EventCategory: "macro"},
			{ItemID: "leak-pub", PublishedAtMs: cutoff + 10, EffectiveAvailableAtMs: cutoff - 500, EventCategory: "macro"},   // 发布时间泄漏
			{ItemID: "leak-avail", PublishedAtMs: cutoff - 1000, EffectiveAvailableAtMs: cutoff + 10, EventCategory: "macro"}, // 可用时间泄漏
		},
		macro: []MacroIndexFeature{
			{IndexName: "fear_and_greed", ValueNum: 62, PublishedAtMs: cutoff - 1000, EffectiveAvailableAtMs: cutoff},
			{IndexName: "fear_and_greed", ValueNum: 99, PublishedAtMs: cutoff, EffectiveAvailableAtMs: cutoff + 1}, // 未来可用，必须拦截
		},
	}

	req := sampleEvalRequest(cutoff)
	assembler := NewPITFeatureAssembler(reader, Config{})
	got, err := assembler.Assemble(context.Background(), req)
	if err != nil {
		t.Fatalf("Assemble failed: %v", err)
	}
	if got.WhaleStats.TotalFills != 2 {
		t.Fatalf("expected 2 PIT fills, got %d", got.WhaleStats.TotalFills)
	}
	if got.CandleSummary.Count != 1 {
		t.Fatalf("expected 1 closed PIT candle, got %d", got.CandleSummary.Count)
	}
	if len(got.IntelEvents) != 1 || got.IntelEvents[0].ItemID != "ok-1" {
		t.Fatalf("unexpected intel events: %+v", got.IntelEvents)
	}
	if len(got.MacroIndices) != 1 || got.MacroIndices[0].ValueNum != 62 {
		t.Fatalf("unexpected macro indices: %+v", got.MacroIndices)
	}
	if got.FilteredCount != 6 {
		t.Fatalf("expected 6 filtered future/unclosed records, got %d", got.FilteredCount)
	}

	// 验证生成的 ClickHouse SQL 严格零裸 FINAL 且携带视图时间上界。
	q := FeatureQuery{
		Network:        req.SignalNetwork,
		WhaleAddress:   req.WhaleAddress,
		Coin:           req.Coin,
		FromMs:         cutoff - 10000,
		CutoffMs:       cutoff,
		CandleInterval: "15m",
		CandleLimit:    16,
		IntelFromMs:    cutoff - 10000,
	}
	fillsSQL, err := BuildTraderFillsPITSQL(q)
	if err != nil {
		t.Fatalf("BuildTraderFillsPITSQL failed: %v", err)
	}
	candlesSQL, err := BuildClosedCandlesPITSQL(q)
	if err != nil {
		t.Fatalf("BuildClosedCandlesPITSQL failed: %v", err)
	}
	intelSQL, err := BuildAnonymizedIntelPITSQL(q)
	if err != nil {
		t.Fatalf("BuildAnonymizedIntelPITSQL failed: %v", err)
	}
	macroSQL, err := BuildMacroIndicesPITSQL("fear_and_greed", q.IntelFromMs, q.CutoffMs)
	if err != nil {
		t.Fatalf("BuildMacroIndicesPITSQL failed: %v", err)
	}
	for name, sqlStr := range map[string]string{
		"fills":   fillsSQL,
		"candles": candlesSQL,
		"intel":   intelSQL,
		"macro":   macroSQL,
	} {
		upper := strings.ToUpper(sqlStr)
		if strings.Contains(upper, " FINAL") {
			t.Fatalf("%s sql must not contain FINAL: %s", name, sqlStr)
		}
		if !strings.Contains(sqlStr, "1700000000000") {
			t.Fatalf("%s sql missing cutoff upper bound: %s", name, sqlStr)
		}
	}
	if !strings.Contains(candlesSQL, "is_closed = 1") {
		t.Fatalf("candles sql must enforce is_closed = 1")
	}
}

func TestWorker_CacheHitZeroQuotaDeductionAndOutbox(t *testing.T) {
	cutoff := int64(1_700_000_000_000)
	req := sampleEvalRequest(cutoff)
	req.UserMaxOpenSlippageBps = 50 // 用户否决线 50 bps

	features := &fakeFeatureReader{
		fills: []TradeFeature{{Coin: "BTC", FillTimeMs: cutoff - 1000, NotionalUSD: decimal.NewFromInt(1000), ClosedPnl: decimal.NewFromInt(50)}},
	}
	assembler := NewPITFeatureAssembler(features, Config{})
	pit, err := assembler.Assemble(context.Background(), req)
	if err != nil {
		t.Fatalf("Assemble failed: %v", err)
	}
	assembled := BuildDecisionPrompt(req, pit, nil)

	cache := newFakeCacheStore()
	cacheJSON := []byte(`{"answers":{"slippage_option":"C","slippage_band":"loose_150bps","size_multiplier":0.75,"confidence":0.84,"risk_score_1_to_5":2,"reasoning":"momentum"}}`)
	_, _ = cache.InsertDoNothing(context.Background(), PromptCacheEntry{
		PromptHash:    assembled.PromptHash,
		ModelName:     DefaultModelName,
		QuestionsHash: assembled.QuestionsHash,
		ResponseJSON:  cacheJSON,
		LatencyMs:     321.5,
		CachedAt:      time.Now().UTC(),
	})

	quota := &fakeQuotaManager{}
	gemini := &fakeGeminiCaller{}
	logs := &fakeLogWriter{}
	outbox := &fakeOutboxWriter{}
	uow := &fakeUoW{}
	reg := metrics.NewRegistry("decision-worker-test")

	w, err := New(Config{PublishRecorded: true}, Deps{
		Cache:        cache,
		Quota:        quota,
		Features:     features,
		DecisionLogs: logs,
		Outbox:       outbox,
		UoW:          uow,
		Gemini:       gemini,
		Metrics:      NewMetrics(reg),
		Now:          func() time.Time { return time.UnixMilli(cutoff + 100).UTC() },
	}, logging.NewLoggerWithWriter(&bytes.Buffer{}, WorkerName, "debug"))
	if err != nil {
		t.Fatalf("New worker failed: %v", err)
	}

	res, err := w.EvaluateOne(context.Background(), req)
	if err != nil {
		t.Fatalf("EvaluateOne failed: %v", err)
	}
	if !res.CacheHit || res.QuotaConsumed {
		t.Fatalf("expected cache hit with zero quota consumption, got %+v", res)
	}
	if quota.consumeMiss != 0 || quota.consumeHit != 1 || quota.used != 0 {
		t.Fatalf("unexpected quota state: miss=%d hit=%d used=%d", quota.consumeMiss, quota.consumeHit, quota.used)
	}
	if gemini.calls != 0 {
		t.Fatalf("gemini must not be called on cache hit, got %d", gemini.calls)
	}
	if cache.hitCalls != 1 {
		t.Fatalf("expected RecordHit called once, got %d", cache.hitCalls)
	}
	// 模型选 C (150bps)，用户否决上限 50bps -> 裁剪后必须为 50bps！
	if !res.HasSlippage || res.ValidatedSlippage.Uint32() != 50 {
		t.Fatalf("expected user veto cap 50bps, got has=%v bps=%v", res.HasSlippage, res.ValidatedSlippage)
	}
	if res.FinalAction != ActionReduce || res.SizeMultiplier != 0.75 {
		t.Fatalf("expected reduce 0.75, got %s %.2f", res.FinalAction, res.SizeMultiplier)
	}
	if len(logs.logs) != 1 || logs.logs[0].DecisionBasis != "cache_hit" || logs.logs[0].AssembledPromptInput == "" {
		t.Fatalf("expected full CH log with cache_hit and prompt, got %+v", logs.logs)
	}
	if uow.calls.Load() != 1 || len(outbox.records) != 2 {
		t.Fatalf("expected 1 UoW tx with 2 outbox records (fast.copy.open + evt.decision.recorded), got uow=%d outbox=%d", uow.calls.Load(), len(outbox.records))
	}
	env, err := envelope.Unmarshal(outbox.records[0].PayloadPB)
	if err != nil {
		t.Fatalf("unmarshal outbox envelope failed: %v", err)
	}
	var openEvt OpenCopyOrderEvent
	if err := json.Unmarshal(env.GetPayload(), &openEvt); err != nil {
		t.Fatalf("unmarshal OpenCopyOrderEvent failed: %v", err)
	}
	if outbox.records[0].Subject != SubjectFastCopyOpen || openEvt.MaxOpenSlippageBps != 50 || openEvt.SizeMultiplier != 0.75 {
		t.Fatalf("unexpected open outbox event: subject=%s evt=%+v", outbox.records[0].Subject, openEvt)
	}
}

func TestWorker_CacheMissQuotaConsumeRefundAndExceeded(t *testing.T) {
	cutoff := int64(1_700_000_000_000)
	req := sampleEvalRequest(cutoff)

	t.Run("miss_success_caches_and_consumes_quota", func(t *testing.T) {
		cache := newFakeCacheStore()
		quota := &fakeQuotaManager{}
		logs := &fakeLogWriter{}
		outbox := &fakeOutboxWriter{}
		gemini := &fakeGeminiCaller{
			resp: GeminiResponse{
				ResponseJSON: []byte(`{"answers":{"slippage_option":"A","slippage_band":"strict_50bps","size_multiplier":1.0,"confidence":0.9,"risk_score_1_to_5":1,"reasoning":"clean"}}`),
				LatencyMs:    412,
			},
		}
		w, _ := New(Config{}, Deps{
			Cache:        cache,
			Quota:        quota,
			Features:     &fakeFeatureReader{},
			DecisionLogs: logs,
			Outbox:       outbox,
			Gemini:       gemini,
		}, logging.NewLoggerWithWriter(&bytes.Buffer{}, WorkerName, "error"))

		res, err := w.EvaluateOne(context.Background(), req)
		if err != nil {
			t.Fatalf("EvaluateOne failed: %v", err)
		}
		if res.CacheHit || !res.QuotaConsumed || res.QuotaRefunded {
			t.Fatalf("unexpected result: %+v", res)
		}
		if quota.used != 1 || cache.inserted != 1 || res.ValidatedSlippage.Uint32() != 50 {
			t.Fatalf("unexpected state: used=%d inserted=%d res=%+v", quota.used, cache.inserted, res)
		}
	})

	t.Run("gemini_error_refunds_quota_and_rejects", func(t *testing.T) {
		quota := &fakeQuotaManager{}
		logs := &fakeLogWriter{}
		outbox := &fakeOutboxWriter{}
		gemini := &fakeGeminiCaller{err: errors.New("upstream 503")}
		w, _ := New(Config{FallbackPolicy: FallbackPolicyReject}, Deps{
			Cache:        newFakeCacheStore(),
			Quota:        quota,
			Features:     &fakeFeatureReader{},
			DecisionLogs: logs,
			Outbox:       outbox,
			Gemini:       gemini,
		}, logging.NewLoggerWithWriter(&bytes.Buffer{}, WorkerName, "error"))

		res, err := w.EvaluateOne(context.Background(), req)
		if err != nil {
			t.Fatalf("EvaluateOne failed: %v", err)
		}
		if !res.QuotaConsumed || !res.QuotaRefunded || quota.used != 0 || quota.refunds != 1 {
			t.Fatalf("expected quota refunded to 0, got used=%d refunds=%d res=%+v", quota.used, quota.refunds, res)
		}
		if res.FinalAction != ActionSkip || len(outbox.records) != 0 {
			t.Fatalf("expected conservative reject without fast.copy.open outbox, got %+v outbox=%d", res, len(outbox.records))
		}
	})

	t.Run("gemini_timeout_fallback_user_cap", func(t *testing.T) {
		quota := &fakeQuotaManager{}
		outbox := &fakeOutboxWriter{}
		gemini := &fakeGeminiCaller{err: context.DeadlineExceeded}
		w, _ := New(Config{FallbackPolicy: FallbackPolicyUserCap}, Deps{
			Cache:        newFakeCacheStore(),
			Quota:        quota,
			Features:     &fakeFeatureReader{},
			DecisionLogs: &fakeLogWriter{},
			Outbox:       outbox,
			Gemini:       gemini,
		}, logging.NewLoggerWithWriter(&bytes.Buffer{}, WorkerName, "error"))

		res, err := w.EvaluateOne(context.Background(), req)
		if err != nil {
			t.Fatalf("EvaluateOne failed: %v", err)
		}
		if !res.QuotaRefunded || !res.DegradedToRuleLayer || res.ModelStatus != ModelStatusHangGuard {
			t.Fatalf("unexpected fallback result: %+v", res)
		}
		if res.FinalAction != ActionFollow || res.ValidatedSlippage.Uint32() != req.UserMaxOpenSlippageBps {
			t.Fatalf("expected user cap fallback %dbps, got %+v", req.UserMaxOpenSlippageBps, res)
		}
		if len(outbox.records) != 1 || outbox.records[0].Subject != SubjectFastCopyOpen {
			t.Fatalf("expected fast.copy.open outbox record, got %d", len(outbox.records))
		}
	})

	t.Run("quota_exceeded_skips_gemini", func(t *testing.T) {
		quota := &fakeQuotaManager{denyAll: true}
		gemini := &fakeGeminiCaller{}
		logs := &fakeLogWriter{}
		w, _ := New(Config{}, Deps{
			Cache:        newFakeCacheStore(),
			Quota:        quota,
			Features:     &fakeFeatureReader{},
			DecisionLogs: logs,
			Gemini:       gemini,
		}, logging.NewLoggerWithWriter(&bytes.Buffer{}, WorkerName, "error"))

		res, err := w.EvaluateOne(context.Background(), req)
		if err != nil {
			t.Fatalf("EvaluateOne failed: %v", err)
		}
		if gemini.calls != 0 || res.ModelStatus != ModelStatusQuotaExceeded || res.FinalAction != ActionSkip {
			t.Fatalf("expected quota exceeded skip without calling gemini, got calls=%d res=%+v", gemini.calls, res)
		}
	})
}

func TestGeminiHTTPClient_Mock4BandsRetryAndNoKeyLeak(t *testing.T) {
	const secretKey = "test-super-secret-gemini-key"
	var attempts atomic.Int32
	var seenHeader atomic.Value
	var seenPath atomic.Value

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenHeader.Store(r.Header.Get("x-goog-api-key"))
		seenPath.Store(r.URL.RequestURI())
		n := attempts.Add(1)
		if n == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":"rate limit"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"answers":{"tail_loss_risk":{"type":"score","score":1.5,"confidence":0.78}},
			"usage":{"total_tokens":221,"total_output_tokens":0}
		}`))
	}))
	defer srv.Close()

	cfg := Config{
		ModelName:      DefaultModelName,
		GeminiBaseURL:  srv.URL,
		GeminiAPIKey:   logging.NewSecretBytes([]byte(secretKey)),
		RequestTimeout: 5 * time.Second,
		MaxRetries:     2,
		RetryBaseDelay: 5 * time.Millisecond,
	}
	client := NewGeminiHTTPClient(cfg, srv.Client())
	resp, err := client.Evaluate(context.Background(), GeminiRequest{Prompt: "evaluate btc"})
	if err != nil {
		t.Fatalf("Evaluate failed: %v", err)
	}
	if attempts.Load() != 2 {
		t.Fatalf("expected 2 attempts (1 retry), got %d", attempts.Load())
	}
	if hdr, _ := seenHeader.Load().(string); hdr != secretKey {
		t.Fatalf("expected x-goog-api-key header to match")
	}
	if uri, _ := seenPath.Load().(string); strings.Contains(uri, secretKey) {
		t.Fatalf("api key must never appear in request URI: %s", uri)
	}

	userCap, _ := copymath.NewValidatedSlippageBps(150)
	parsed, err := ParseDecisionResponseJSON(resp.ResponseJSON, userCap)
	if err != nil {
		t.Fatalf("ParseDecisionResponseJSON failed: %v", err)
	}
	if parsed.Option != SlippageOptionB || parsed.Band != SlippageBandNormal100 || parsed.EffectiveCap.Uint32() != 100 || parsed.SizeMultiplier != 0.86 {
		t.Fatalf("unexpected parsed decision: %+v", parsed)
	}

	// 验证 D 档 reject。
	rej, err := ApplyUserSlippageCap(SlippageOptionD, "", 1.0, userCap)
	if err != nil {
		t.Fatalf("ApplyUserSlippageCap D failed: %v", err)
	}
	if rej.FinalAction != ActionSkip || rej.HasEffectiveCap || rej.SizeMultiplier != 0 {
		t.Fatalf("expected skip for option D, got %+v", rej)
	}

	// 验证 SecretBytes 不泄漏明文。
	if strings.Contains(cfg.GeminiAPIKey.String(), secretKey) {
		t.Fatalf("SecretBytes.String leaked key")
	}
}

func TestSkillRegistry_HotReloadAndMutualExclusion(t *testing.T) {
	store := &fakeSkillStore{
		skills: []PromptSkill{
			{
				SkillID:            "trend_follow",
				SkillDigest:        "aaaaaaaaaaaaaaaa",
				Category:           "trend",
				Priority:           10,
				TriggerDSL:         []byte(`{"coins":["BTC"]}`),
				PromptBlockEn:      "Follow strong trend.",
				IncompatibleSkills: []string{"fade_range"},
			},
			{
				SkillID:       "fade_range",
				SkillDigest:   "bbbbbbbbbbbbbbbb",
				Category:      "regime_filter",
				Priority:      20,
				TriggerDSL:    []byte(`{"coins":["BTC"]}`),
				PromptBlockEn: "Fade range extremes.",
			},
		},
	}

	reg := NewSkillRegistry(store, time.Now)
	snap1, err := reg.Reload(context.Background())
	if err != nil {
		t.Fatalf("Reload 1 failed: %v", err)
	}
	req := sampleEvalRequest(1_700_000_000_000)
	assembled1 := BuildDecisionPrompt(req, PITFeatures{}, snap1.Skills)
	if len(assembled1.MatchedSkillIDs) != 1 || assembled1.MatchedSkillIDs[0] != "trend_follow" {
		t.Fatalf("expected incompatible skill excluded, got %+v", assembled1.MatchedSkillIDs)
	}

	// 热更新失败时必须保持旧快照。
	store.set(nil, errors.New("pg down"))
	snapErr, err := reg.Reload(context.Background())
	if err == nil || snapErr.Digest != snap1.Digest {
		t.Fatalf("expected old snapshot retained on reload error")
	}

	// 通过 configConsumer 热更新新快照。
	store.set([]PromptSkill{
		{
			SkillID:       "macro_guard",
			SkillDigest:   "cccccccccccccccc",
			Category:      "macro_news",
			Priority:      5,
			TriggerDSL:    []byte(`{}`),
			PromptBlockEn: "Respect macro events.",
		},
	}, nil)

	cfgMsg := &fakeMsg{id: "cfg-1", subject: SubjectConfigUpdated, payload: []byte(`{}`)}
	cfgConsumer := &fakeConsumer{batches: [][]mq.Message{{cfgMsg}}}
	w, _ := New(Config{}, Deps{
		Skills:         store,
		ConfigConsumer: cfgConsumer,
		Features:       &fakeFeatureReader{},
	}, logging.NewLoggerWithWriter(&bytes.Buffer{}, WorkerName, "error"))
	w.skills = reg

	w.handleConfigMessage(context.Background(), cfgMsg)
	if !cfgMsg.acked.Load() {
		t.Fatalf("expected config message acked")
	}
	snap2 := reg.Snapshot()
	if snap2.Digest == snap1.Digest || len(snap2.Skills) != 1 || snap2.Skills[0].SkillID != "macro_guard" {
		t.Fatalf("expected hot reloaded skill snapshot, got %+v", snap2.Skills)
	}
}

func TestWorker_DualContextDrain(t *testing.T) {
	cutoff := int64(1_700_000_000_000)
	req := sampleEvalRequest(cutoff)
	rawReq, _ := json.Marshal(req)
	envBytes, _ := envelope.Marshal(envelope.Envelope{
		MessageID:   "msg-1",
		ContentType: "application/json",
		Payload:     rawReq,
	}.ToProto())

	msg1 := &fakeMsg{id: "msg-1", subject: SubjectDecisionEvaluate, payload: envBytes}
	msg2 := &fakeMsg{id: "msg-2", subject: SubjectDecisionEvaluate, payload: envBytes}

	started := make(chan struct{})
	release := make(chan struct{})
	gemini := &fakeGeminiCaller{
		fn: func(ctx context.Context, _ GeminiRequest) (GeminiResponse, error) {
			close(started)
			<-release
			return GeminiResponse{
				ResponseJSON: []byte(`{"answers":{"slippage_option":"A","slippage_band":"strict_50bps","size_multiplier":1.0,"reasoning":"ok"}}`),
				LatencyMs:    100,
			}, nil
		},
	}

	evalConsumer := &fakeConsumer{
		batches: [][]mq.Message{{msg1, msg2}},
	}
	logs := &fakeLogWriter{}
	outbox := &fakeOutboxWriter{}
	w, err := New(Config{
		Concurrency:       1,
		ConsumerBatchSize: 2,
		DrainTimeout:      5 * time.Second,
	}, Deps{
		Consumer:     evalConsumer,
		Features:     &fakeFeatureReader{},
		DecisionLogs: logs,
		Outbox:       outbox,
		Gemini:       gemini,
		Quota:        &fakeQuotaManager{},
		Cache:        newFakeCacheStore(),
	}, logging.NewLoggerWithWriter(&bytes.Buffer{}, WorkerName, "error"))
	if err != nil {
		t.Fatalf("New worker failed: %v", err)
	}

	fetchCtx, cancelFetch := context.WithCancel(context.Background())
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelDrain()

	done := make(chan error, 1)
	go func() {
		done <- w.RunLoops(fetchCtx, drainCtx)
	}()

	<-started
	// 停拉：fetchCtx 取消后，msg2 尚未启动必须被 Nak 回吐，msg1 在 drainCtx 护航下完成并 Ack。
	cancelFetch()
	time.Sleep(50 * time.Millisecond)
	close(release)

	if err := <-done; err != nil {
		t.Fatalf("RunLoops failed: %v", err)
	}
	if !msg1.acked.Load() {
		t.Fatalf("expected in-flight msg1 acked during drain")
	}
	if !msg2.naked.Load() {
		t.Fatalf("expected prefetched unstarted msg2 naked on stop")
	}
	if !evalConsumer.drained.Load() {
		t.Fatalf("expected consumer Drain called")
	}
	if len(logs.logs) != 1 || len(outbox.records) != 1 {
		t.Fatalf("expected 1 CH log and 1 outbox record from drained msg1, got logs=%d outbox=%d", len(logs.logs), len(outbox.records))
	}
}

func TestLoadConfigFromEnv_CaseInsensitiveKey(t *testing.T) {
	t.Setenv("GEMINI_API_KEY", "")
	t.Setenv("gemini_api_key", "lower-case-secret")
	cfg, err := LoadConfigFromEnv()
	if err != nil {
		t.Fatalf("LoadConfigFromEnv failed: %v", err)
	}
	if cfg.GeminiAPIKey.Len() == 0 {
		t.Fatalf("expected lowercase gemini_api_key loaded")
	}
	if strings.Contains(cfg.GeminiAPIKey.String(), "lower-case-secret") {
		t.Fatalf("SecretBytes leaked env secret")
	}
}

func TestParseDecisionResponseJSON_LegacyCacheFormat(t *testing.T) {
	userCap, _ := copymath.NewValidatedSlippageBps(100)
	raw := []byte(`{"answers":{"follow_edge":{"noul":0.82},"risk_severity":{"score":1.5},"position_tier":{"choice":"50%","confidence":0.6}}}`)
	parsed, err := ParseDecisionResponseJSON(raw, userCap)
	if err != nil {
		t.Fatalf("ParseDecisionResponseJSON legacy failed: %v", err)
	}
	if parsed.Option != SlippageOptionB || parsed.EffectiveCap.Uint32() != 100 || parsed.SizeMultiplier != 0.5 || parsed.FinalAction != ActionReduce {
		t.Fatalf("unexpected legacy parsed result: %+v", parsed)
	}

	// 高风险样本应映射为 D/reject。
	highRisk := []byte(`{"answers":{"risk_severity":{"score":3.4},"position_tier":{"choice":"25%"}}}`)
	rej, err := ParseDecisionResponseJSON(highRisk, userCap)
	if err != nil {
		t.Fatalf("ParseDecisionResponseJSON high risk failed: %v", err)
	}
	if rej.FinalAction != ActionSkip || rej.Option != SlippageOptionD {
		t.Fatalf("expected reject for high risk legacy entry, got %+v", rej)
	}
}

func TestBuildDecisionPrompt_InjectsSkillBlock(t *testing.T) {
	req := sampleEvalRequest(1_700_000_000_000)
	base := BuildDecisionPrompt(req, PITFeatures{}, nil)
	if strings.Contains(base.PromptText, "SK:") {
		t.Fatalf("expected no SK block when skills empty, got %s", base.PromptText)
	}
	withSkill := BuildDecisionPrompt(req, PITFeatures{}, []PromptSkill{
		{SkillID: "s1", SkillDigest: "abcd1234abcd1234", Priority: 1, PromptBlockEn: "Avoid chasing breakout after spike."},
	})
	if !strings.Contains(withSkill.PromptText, "Avoid chasing breakout after spike.") {
		t.Fatalf("expected skill PromptBlockEn injected, got %s", withSkill.PromptText)
	}
}

func TestGeminiHTTPClient_FastFailsRateLimitExceedingDeadline(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"message":"Rate limit exceeded. Please retry in 25s"}}`))
	}))
	defer srv.Close()

	cli := NewGeminiHTTPClient(Config{
		GeminiBaseURL:  srv.URL,
		GeminiAPIKey:   logging.NewSecretBytes([]byte("dummy-key")),
		RequestTimeout: 5 * time.Second,
		MaxRetries:     2,
	}, srv.Client())
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	start := time.Now()
	_, err := cli.Evaluate(ctx, GeminiRequest{Prompt: "test"})
	if !errors.Is(err, ErrRateLimitedGemini) {
		t.Fatalf("expected ErrRateLimitedGemini fast-fail, got %v", err)
	}
	if time.Since(start) > 1500*time.Millisecond {
		t.Fatalf("expected fast-fail without sleeping full deadline, took %v", time.Since(start))
	}
}

type failingOnceLogWriter struct {
	mu    sync.Mutex
	calls int
}

func (w *failingOnceLogWriter) WriteDecisionLog(_ context.Context, _ DecisionLogRecord) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.calls++
	if w.calls == 1 {
		return errors.New("ch temp write error")
	}
	return nil
}

func TestWorker_DedupsRecentSignalOnLogRetry(t *testing.T) {
	quota := &fakeQuotaManager{}
	gemini := &fakeGeminiCaller{
		resp: GeminiResponse{
			ResponseJSON: []byte(`{"answers":{"slippage_option":"B","slippage_band":"normal_100bps","size_multiplier":0.8,"tail_loss_risk":1.5}}`),
			LatencyMs:    12,
		},
	}
	logW := &failingOnceLogWriter{}
	w, err := New(Config{ModelName: DefaultModelName}, Deps{
		Features:     &fakeFeatureReader{},
		Cache:        newFakeCacheStore(),
		Quota:        quota,
		Gemini:       gemini,
		DecisionLogs: logW,
		Now:          func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	}, nil)
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	req := sampleEvalRequest(1_700_000_000_000)
	if _, evalErr := w.EvaluateOne(context.Background(), req); evalErr == nil {
		t.Fatalf("expected first attempt to fail on CH log write")
	}
	res, err := w.EvaluateOne(context.Background(), req)
	if err != nil {
		t.Fatalf("expected retry attempt to succeed, got %v", err)
	}
	if res.ModelStatus != ModelStatusOK || gemini.calls != 1 || quota.consumeMiss != 1 {
		t.Fatalf("expected single gemini call and quota charge on retry, got gemini=%d quotaMiss=%d status=%s", gemini.calls, quota.consumeMiss, res.ModelStatus)
	}
}
