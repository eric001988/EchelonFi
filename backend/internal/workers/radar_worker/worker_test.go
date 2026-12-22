package radar_worker

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/metrics"
)

type fakeCHReader struct {
	fills     map[string][]TraderFill
	fundings  map[string][]FundingPayment
	snapshots map[string][]PositionSnapshot
}

func (f *fakeCHReader) QueryTraderFillsDedup(_ context.Context, _, trader string, _, _ int64) ([]TraderFill, error) {
	return f.fills[trader], nil
}

func (f *fakeCHReader) QueryTraderFundingDedup(_ context.Context, _, trader string, _, _ int64) ([]FundingPayment, error) {
	return f.fundings[trader], nil
}

func (f *fakeCHReader) QueryTraderSnapshotsDedup(_ context.Context, _, trader string, _, _ int64) ([]PositionSnapshot, error) {
	return f.snapshots[trader], nil
}

type fakeRadarStore struct {
	mu          sync.Mutex
	ruleset     *FilterRuleset
	runtimeJSON []byte
	candidates  []TraderCandidate
	whales      []WhaleRecord
	savedCands  []TraderCandidate
	snapshots   []DailySnapshotRecord
}

func (s *fakeRadarStore) GetActiveFilterRuleset(_ context.Context) (*FilterRuleset, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ruleset == nil {
		return nil, nil
	}
	cp := *s.ruleset
	return &cp, nil
}

func (s *fakeRadarStore) GetActiveRuntimeConfigJSON(_ context.Context, _ string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]byte, len(s.runtimeJSON))
	copy(cp, s.runtimeJSON)
	return cp, nil
}

func (s *fakeRadarStore) ListTraderCandidates(_ context.Context, _ string, _ int) ([]TraderCandidate, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]TraderCandidate, len(s.candidates))
	copy(cp, s.candidates)
	return cp, nil
}

func (s *fakeRadarStore) UpsertWhale(_ context.Context, w WhaleRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.whales = append(s.whales, w)
	return nil
}

func (s *fakeRadarStore) UpsertTraderCandidate(_ context.Context, c TraderCandidate) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.savedCands = append(s.savedCands, c)
	return nil
}

func (s *fakeRadarStore) InsertCandidatePoolDailySnapshot(_ context.Context, snap DailySnapshotRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.snapshots = append(s.snapshots, snap)
	return nil
}

type fakePublisher struct {
	mu   sync.Mutex
	msgs []struct {
		subject string
		msgID   string
		payload []byte
	}
}

func (p *fakePublisher) Publish(_ context.Context, subject, msgID string, payload []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.msgs = append(p.msgs, struct {
		subject string
		msgID   string
		payload []byte
	}{subject: subject, msgID: msgID, payload: payload})
	return nil
}

type fakeMessage struct {
	id      string
	subject string
	payload []byte
	acked   atomic.Bool
}

func (m *fakeMessage) ID() string                         { return m.id }
func (m *fakeMessage) Subject() string                    { return m.subject }
func (m *fakeMessage) Payload() []byte                    { return m.payload }
func (m *fakeMessage) Ack(_ context.Context) error        { m.acked.Store(true); return nil }
func (m *fakeMessage) Nak(_ context.Context) error        { return nil }
func (m *fakeMessage) InProgress(_ context.Context) error { return nil }

type fakeConsumer struct {
	ch      chan mq.Message
	drained atomic.Bool
}

func newFakeConsumer(buf int) *fakeConsumer {
	return &fakeConsumer{ch: make(chan mq.Message, buf)}
}

func (c *fakeConsumer) Fetch(ctx context.Context, _ int) ([]mq.Message, error) {
	select {
	case msg := <-c.ch:
		return []mq.Message{msg}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *fakeConsumer) Drain(_ context.Context) error {
	c.drained.Store(true)
	return nil
}

func makeHealthyFills(n int, asOfMs int64, wins, losses int) []TraderFill {
	fills := make([]TraderFill, 0, n)
	for i := range n {
		pnl := 0.0
		if i < wins {
			pnl = 150.0
		} else if i < wins+losses {
			pnl = -60.0
		}
		fills = append(fills, TraderFill{
			TID:         uint64(i + 1),
			Coin:        "BTC",
			Side:        "B",
			Dir:         "Open Long",
			Px:          95000 + float64(i)*100,
			Sz:          0.1,
			NotionalUSD: 9500,
			ClosedPnL:   pnl,
			Fee:         1.0,
			Crossed:     true,
			FillTimeMs:  asOfMs - int64(n-i)*3_600_000,
		})
	}
	return fills
}

func ptrFloat(v float64) *float64 { return &v }

func TestCHViewSQLContainsLimitByAndNoFinal(t *testing.T) {
	for name, q := range map[string]string{
		"fills":     QueryTraderFillsDedupSQL,
		"funding":   QueryTraderFundingDedupSQL,
		"snapshots": QueryTraderSnapshotsDedupSQL,
	} {
		upper := strings.ToUpper(q)
		if strings.Contains(upper, "FINAL") {
			t.Fatalf("query %s must NOT use FINAL: %s", name, q)
		}
		if !strings.Contains(q, "v_trader_") || !strings.Contains(q, "_dedup(") {
			t.Fatalf("query %s must use parameterized LIMIT 1 BY dedup view: %s", name, q)
		}
	}
}

func TestHardFilterBelow20Trades7d(t *testing.T) {
	asOfMs := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC).UnixMilli()
	rc := &RuntimeConfig{Network: "mainnet", Ruleset: DefaultRuleset()}
	// 故意尝试把阈值降到 5，验证 normalizeRuleset 仍强制兜底 20
	rc.Ruleset.PreFilterConfig.MinTrades7d = 5

	cand := TraderCandidate{Network: "mainnet", Address: "0xabc1"}
	fills19 := makeHealthyFills(19, asOfMs, 15, 4)
	res19 := EvaluateTrader(cand, fills19, nil, []PositionSnapshot{{AccountValue: 20000, MaxPositionLeverage: 3}}, rc, asOfMs)
	if res19.Status != WhaleStatusEliminated || res19.Tier != WhaleTierEliminated || res19.AntiCheatStatus != AntiCheatRejectedInactive {
		t.Fatalf("expected 19 trades in 7d to be eliminated as inactive, got status=%s tier=%s anti_cheat=%s", res19.Status, res19.Tier, res19.AntiCheatStatus)
	}

	fills20 := makeHealthyFills(20, asOfMs, 14, 6)
	res20 := EvaluateTrader(cand, fills20, nil, []PositionSnapshot{{AccountValue: 20000, MaxPositionLeverage: 3}}, rc, asOfMs)
	if res20.Status == WhaleStatusEliminated {
		t.Fatalf("expected 20 healthy trades in 7d to pass active filter, got reason=%s", res20.DemotionReason)
	}
}

func TestAntiCheatDetectionEliminatesCheaters(t *testing.T) {
	asOfMs := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC).UnixMilli()
	rc := &RuntimeConfig{Network: "mainnet", Ruleset: DefaultRuleset()}
	cand := TraderCandidate{Network: "mainnet", Address: "0xcheater"}

	// 1. 现货合约对冲套利
	hedgeRes := EvaluateTrader(cand, makeHealthyFills(25, asOfMs, 15, 5), nil, []PositionSnapshot{
		{AccountValue: 50000, SpotPerpHedgeRatio: ptrFloat(0.85), MaxPositionLeverage: 2},
	}, rc, asOfMs)
	if hedgeRes.Status != WhaleStatusEliminated || hedgeRes.AntiCheatStatus != AntiCheatRejectedArbHedge {
		t.Fatalf("expected spot-perp hedge to be eliminated, got %+v", hedgeRes)
	}

	// 2. 短窗高频反向对敲刷量
	washFills := make([]TraderFill, 0, 24)
	for i := range 24 {
		side := "B"
		if i%2 == 1 {
			side = "A"
		}
		washFills = append(washFills, TraderFill{
			TID:         uint64(i + 1),
			Coin:        "ETH",
			Side:        side,
			Px:          3200,
			Sz:          1,
			NotionalUSD: 3200,
			ClosedPnL:   10,
			Fee:         0.5,
			Crossed:     true,
			FillTimeMs:  asOfMs - int64(24-i)*10_000,
		})
	}
	washRes := EvaluateTrader(cand, washFills, nil, []PositionSnapshot{{AccountValue: 20000, MaxPositionLeverage: 4}}, rc, asOfMs)
	if washRes.Status != WhaleStatusEliminated || washRes.AntiCheatStatus != AntiCheatRejectedArbHedge {
		t.Fatalf("expected wash trader to be eliminated, got status=%s anti_cheat=%s reasons=%v", washRes.Status, washRes.AntiCheatStatus, washRes.AntiCheatReasons)
	}

	// 3. 资金费主导套利
	fundRes := EvaluateTrader(cand, makeHealthyFills(22, asOfMs, 6, 4), []FundingPayment{
		{Coin: "BTC", FundingTimeMs: asOfMs - 3600_000, USDCAmount: 5000},
	}, []PositionSnapshot{{AccountValue: 30000, MaxPositionLeverage: 2}}, rc, asOfMs)
	if fundRes.Status != WhaleStatusEliminated || fundRes.AntiCheatStatus != AntiCheatRejectedArbHedge {
		t.Fatalf("expected funding arb trader to be eliminated, got status=%s anti_cheat=%s reasons=%v", fundRes.Status, fundRes.AntiCheatStatus, fundRes.AntiCheatReasons)
	}

	// 4. 高比例马丁加仓
	martingaleFills := make([]TraderFill, 0, 22)
	for i := range 22 {
		martingaleFills = append(martingaleFills, TraderFill{
			TID:           uint64(i + 1),
			Coin:          "SOL",
			Side:          "B",
			Dir:           "Open Long",
			Px:            200.0 - float64(i)*3.0, // 持续下跌逆势加仓
			Sz:            10,
			NotionalUSD:   1800,
			StartPosition: float64(i+1) * 10,
			ClosedPnL:     20,
			Fee:           0.5,
			Crossed:       true,
			FillTimeMs:    asOfMs - int64(22-i)*3_600_000,
		})
	}
	mgRes := EvaluateTrader(cand, martingaleFills, nil, []PositionSnapshot{{AccountValue: 20000, MaxPositionLeverage: 8}}, rc, asOfMs)
	if mgRes.Status != WhaleStatusEliminated || mgRes.AntiCheatStatus != AntiCheatRejectedFloatingLoss {
		t.Fatalf("expected martingale trader to be eliminated, got status=%s anti_cheat=%s ratio=%f", mgRes.Status, mgRes.AntiCheatStatus, mgRes.MartingaleAddRatio)
	}
}

func TestFiniteProfitFactorNoInfOrNaN(t *testing.T) {
	asOfMs := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC).UnixMilli()
	rc := &RuntimeConfig{Network: "mainnet", Ruleset: DefaultRuleset()}
	cand := TraderCandidate{Network: "mainnet", Address: "0xallwin"}

	// 全胜零亏损样本
	res := EvaluateTrader(cand, makeHealthyFills(25, asOfMs, 25, 0), nil, []PositionSnapshot{
		{AccountValue: 30000, MaxPositionLeverage: 3},
	}, rc, asOfMs)
	if math.IsInf(res.ProfitFactor, 0) || math.IsNaN(res.ProfitFactor) {
		t.Fatalf("profit factor must be finite, got %v", res.ProfitFactor)
	}
	if res.ProfitFactor <= 0 || res.ProfitFactor > DefaultMaxProfitFactorCap {
		t.Fatalf("profit factor out of bounds: %v", res.ProfitFactor)
	}
	if !res.ProfitFactorSmoothed || !res.HasZeroLossSamples {
		t.Fatalf("expected zero-loss smoothing flags to be true, got smoothed=%v zeroLoss=%v", res.ProfitFactorSmoothed, res.HasZeroLossSamples)
	}
	if math.IsInf(res.Score, 0) || math.IsNaN(res.Score) || math.IsInf(res.CopyabilityScore, 0) || math.IsNaN(res.CopyabilityScore) {
		t.Fatalf("scores must be finite, got score=%v copyability=%v", res.Score, res.CopyabilityScore)
	}
}

func TestTradingStyleClassificationAndCandidateCheck(t *testing.T) {
	cfg := DefaultRuleset().StyleClassifierConfig
	if got := ClassifyTradingStyle(15, 0.12, 0.8, cfg); got != StyleAggressive {
		t.Fatalf("expected aggressive, got %s", got)
	}
	if got := ClassifyTradingStyle(6, 0.15, 0.5, cfg); got != StyleBalanced {
		t.Fatalf("expected balanced, got %s", got)
	}
	if got := ClassifyTradingStyle(2.5, 0.06, 0.3, cfg); got != StyleConservative {
		t.Fatalf("expected conservative, got %s", got)
	}

	validCandStyles := map[string]bool{
		CandidateStyleTrendSwing:        true,
		CandidateStyleBreakoutMomentum:  true,
		CandidateStyleMeanReversion:     true,
		CandidateStyleMultiAssetRotator: true,
		CandidateStyleSingleSpecialist:  true,
		CandidateStyleUnknown:           true,
	}
	for _, st := range []string{StyleAggressive, StyleBalanced, StyleConservative} {
		for _, coins := range []int{0, 1, 2, 6} {
			cs := classifyCandidateStyle(coins, st, 0.1)
			if !validCandStyles[cs] {
				t.Fatalf("candidate style %q violates PG CHECK constraint", cs)
			}
		}
	}
}

func TestRescoreOnceHotReloadAndDrain(t *testing.T) {
	asOf := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	asOfMs := asOf.UnixMilli()

	rs := DefaultRuleset()
	store := &fakeRadarStore{
		ruleset:     &rs,
		runtimeJSON: []byte(`{"lookback_days":60,"rescore_interval_sec":300,"max_candidates_per_run":50}`),
		candidates: []TraderCandidate{
			{Network: "mainnet", Address: "0xGoodWhale", DiscoverySource: "trades_slice_funnel"},
			{Network: "mainnet", Address: "0xInactiveWhale", DiscoverySource: "trades_slice_funnel"},
		},
	}
	chReader := &fakeCHReader{
		fills: map[string][]TraderFill{
			"0xgoodwhale":     makeHealthyFills(25, asOfMs, 18, 7),
			"0xinactivewhale": makeHealthyFills(10, asOfMs, 10, 0),
		},
		snapshots: map[string][]PositionSnapshot{
			"0xgoodwhale":     {{AccountValue: 40000, MaxPositionLeverage: 3}},
			"0xinactivewhale": {{AccountValue: 10000, MaxPositionLeverage: 2}},
		},
	}
	pub := &fakePublisher{}
	cmdCons := newFakeConsumer(4)
	cfgCons := newFakeConsumer(4)
	reg := metrics.NewRegistry("radar-worker")

	w := New(Config{
		Network:              "mainnet",
		RescoreInterval:      time.Hour,
		ConfigReloadInterval: time.Hour,
		DrainTimeout:         2 * time.Second,
	}, Deps{
		CHReader:       chReader,
		Store:          store,
		Publisher:      pub,
		CmdConsumer:    cmdCons,
		ConfigConsumer: cfgCons,
		Metrics:        reg,
		Now:            func() time.Time { return asOf },
	}, slog.New(slog.DiscardHandler))

	rc1, err := w.ReloadConfig(context.Background())
	if err != nil {
		t.Fatalf("reload config failed: %v", err)
	}
	if rc1.LookbackDays != 60 || rc1.MaxCandidatesPerRun != 50 {
		t.Fatalf("runtime config override not applied: %+v", rc1)
	}

	// 并发读写验证 atomic.Pointer 无竞争
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for range 50 {
			next := *rc1
			next.LoadedAt = asOf
			w.SetRuntimeConfig(&next)
		}
	}()
	go func() {
		defer wg.Done()
		for range 50 {
			if snap := w.CurrentConfig(); snap == nil {
				t.Errorf("unexpected nil runtime config")
			}
		}
	}()
	wg.Wait()

	report, err := w.RescoreOnce(context.Background(), RescoreCommand{AsOfMs: asOfMs})
	if err != nil {
		t.Fatalf("rescore once failed: %v", err)
	}
	if report.Evaluated != 2 || report.Whitelisted != 1 || report.Eliminated != 1 || len(store.whales) != 2 || len(store.snapshots) != 2 {
		t.Fatalf("unexpected rescore report: %+v whales=%d snaps=%d", report, len(store.whales), len(store.snapshots))
	}
	if len(pub.msgs) != 1 || pub.msgs[0].subject != SubjectEvtRadarScored {
		t.Fatalf("expected evt.radar.scored to be published, got %+v", pub.msgs)
	}
	envMsg, err := envelope.Unmarshal(pub.msgs[0].payload)
	if err != nil {
		t.Fatalf("unmarshal envelope failed: %v", err)
	}
	var scored RadarScoredEvent
	if err = json.Unmarshal(envMsg.GetPayload(), &scored); err != nil {
		t.Fatalf("unmarshal scored event failed: %v", err)
	}
	if scored.Whitelisted != 1 || scored.Eliminated != 1 {
		t.Fatalf("unexpected scored event payload: %+v", scored)
	}

	// 验证 Run 监听 evt.config.updated 并优雅 Drain
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Config{
			Network:              "mainnet",
			RescoreInterval:      time.Hour,
			ConfigReloadInterval: time.Hour,
			DrainTimeout:         2 * time.Second,
		}, Deps{
			CHReader:       chReader,
			Store:          store,
			Publisher:      pub,
			CmdConsumer:    cmdCons,
			ConfigConsumer: cfgCons,
			Now:            func() time.Time { return asOf },
		}, slog.New(slog.DiscardHandler))
	}()

	time.Sleep(50 * time.Millisecond)
	msg := &fakeMessage{id: "cfg-r1", subject: SubjectEvtConfigUpdated, payload: []byte(`{"namespace":"radar.runtime"}`)}
	cfgCons.ch <- msg
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if msg.acked.Load() {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !msg.acked.Load() {
		t.Fatalf("expected evt.config.updated message to be acked")
	}
	cancel()
	if runErr := <-done; runErr != nil {
		t.Fatalf("run returned error: %v", runErr)
	}
	if !cmdCons.drained.Load() || !cfgCons.drained.Load() {
		t.Fatalf("expected both consumers to be drained")
	}
}

func TestBatchLossAsymmetryAndExtendedMetrics(t *testing.T) {
	asOfMs := time.Date(2026, 12, 22, 2, 0, 0, 0, time.UTC).UnixMilli()
	rc := &RuntimeConfig{Network: "mainnet", Ruleset: DefaultRuleset()}
	cand := TraderCandidate{Network: "mainnet", Address: "0xsplit", FillsTruncated: true}

	// 构造碎单盈利批次（同币种 10s 间隔 5 笔合计 +500）+ 亏损批次（2 笔合计 -1200），
	// 按碎单均盈(100)算单笔最大亏(600)为 6.0 会误杀，按批次均盈(500)算 1200/500 = 2.4 不误杀。
	fills := make([]TraderFill, 0, 24)
	for b := range 4 {
		baseTs := asOfMs - int64(20-b*3)*3_600_000
		for j := range 5 {
			fills = append(fills, TraderFill{
				TID:         uint64(b*10 + j + 1),
				Coin:        "BTC",
				Side:        "A",
				Dir:         "Close Long",
				Px:          95000,
				Sz:          0.02,
				NotionalUSD: 1900,
				ClosedPnL:   100,
				Fee:         0.5,
				Crossed:     true,
				FillTimeMs:  baseTs + int64(j)*10_000,
			})
		}
	}
	lossBase := asOfMs - 3_600_000
	for j := range 2 {
		fills = append(fills, TraderFill{
			TID:         uint64(100 + j),
			Coin:        "BTC",
			Side:        "A",
			Dir:         "Close Long",
			Px:          94000,
			Sz:          0.1,
			NotionalUSD: 9400,
			ClosedPnL:   -600,
			Fee:         1.0,
			Crossed:     true,
			FillTimeMs:  lossBase + int64(j)*10_000,
		})
	}
	// 补 2 个额外亏损笔满足 MinLossesForReliableEdge=3
	for j := range 2 {
		fills = append(fills, TraderFill{
			TID:         uint64(200 + j),
			Coin:        "ETH",
			Side:        "A",
			Dir:         "Close Long",
			Px:          3200,
			Sz:          0.1,
			NotionalUSD: 320,
			ClosedPnL:   -50,
			Fee:         0.2,
			Crossed:     true,
			FillTimeMs:  asOfMs - int64(1000+j*120_000),
		})
	}

	res := EvaluateTrader(cand, fills, nil, []PositionSnapshot{{AccountValue: 10000, MaxPositionLeverage: 3}}, rc, asOfMs)
	if res.AntiCheatStatus != AntiCheatPassed {
		t.Fatalf("expected split winning fills aggregated into batch to pass loss asymmetry, got status=%s reasons=%v", res.AntiCheatStatus, res.AntiCheatReasons)
	}
	if !res.FillsTruncated || !res.Candidate.FillsTruncated {
		t.Fatalf("expected fills_truncated propagated")
	}
	if res.AccountValueUSDC != 10000 || res.ROIPct == nil {
		t.Fatalf("expected account_value_usdc=10000 and non-nil roi_pct, got val=%v roi=%v", res.AccountValueUSDC, res.ROIPct)
	}

	// 验证 primary_anti_cheat_reason 在淘汰时写入快照
	badRes := EvaluateTrader(cand, makeHealthyFills(10, asOfMs, 8, 2), nil, []PositionSnapshot{{AccountValue: 10000}}, rc, asOfMs)
	if badRes.PrimaryAntiCheatReason != "inactive_below_20_trades_7d" {
		t.Fatalf("unexpected primary anti-cheat reason: %q", badRes.PrimaryAntiCheatReason)
	}
	var snap map[string]any
	if err := json.Unmarshal(badRes.MetricsJSON, &snap); err != nil {
		t.Fatalf("unmarshal metrics snapshot: %v", err)
	}
	if snap["primary_anti_cheat_reason"] != "inactive_below_20_trades_7d" {
		t.Fatalf("expected primary_anti_cheat_reason in snapshot, got %v", snap["primary_anti_cheat_reason"])
	}
}
