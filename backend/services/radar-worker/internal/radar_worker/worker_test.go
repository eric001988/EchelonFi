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
	fills      map[string][]TraderFill
	fundings   map[string][]FundingPayment
	snapshots  map[string][]PositionSnapshot
	candles    map[string][]CandleBar
	candles15m map[string][]CandleBar
	c15mCalls  atomic.Int64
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

func (f *fakeCHReader) QueryMarketCandles1hForRadar(_ context.Context, _ string, _, _ int64) (map[string][]CandleBar, error) {
	return f.candles, nil
}

func (f *fakeCHReader) QueryMarketCandles15mForCoins(_ context.Context, _ string, coins []string, _, _ int64) (map[string][]CandleBar, error) {
	f.c15mCalls.Add(1)
	out := make(map[string][]CandleBar, len(coins))
	for _, c := range coins {
		if bars := f.candles15m[c]; len(bars) > 0 {
			out[c] = bars
		}
	}
	return out, nil
}

type fakeRadarStore struct {
	mu          sync.Mutex
	ruleset     *FilterRuleset
	runtimeJSON []byte
	candidates  []TraderCandidate
	whitelisted map[string]string
	whales      []WhaleRecord
	savedCands  []TraderCandidate
	snapshots   []DailySnapshotRecord
}

func (s *fakeRadarStore) ListWhitelistedDirections(_ context.Context) (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make(map[string]string, len(s.whitelisted))
	for k, v := range s.whitelisted {
		cp[k] = v
	}
	return cp, nil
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

// makeRoundTripFills 构造覆盖近 7 天且满足活跃/名义额门槛的真实开平仓配对成交序列。
// outcome: "win" (正向稳赚 -> 锦鲤), "loss" (反向稳赚 -> 明灯), "noise" (扣除摩擦正反均不达标 -> 混子).
func makeRoundTripFills(pairs int, asOfMs int64, coin, outcome string) []TraderFill {
	fills := make([]TraderFill, 0, pairs*2)
	for i := range pairs {
		openTs := asOfMs - int64(pairs-i)*6*3_600_000
		closeTs := openTs + 2*3_600_000
		if i >= pairs-10 {
			// 确保至少 20 笔成交落在近 7 天内
			idx := i - (pairs - 10)
			openTs = asOfMs - int64(10-idx)*10*3_600_000
			closeTs = openTs + 2*3_600_000
		}
		openPx := 100.0
		closePx := 103.0
		pnl := 90.0
		switch outcome {
		case "loss":
			closePx = 97.0
			pnl = -90.0
		case "noise":
			closePx = 100.05
			pnl = 1.5
		}
		sz := 30.0
		fills = append(fills,
			TraderFill{
				TID:         uint64(i*2 + 1),
				Coin:        coin,
				Side:        "B",
				Dir:         "Open Long",
				Px:          openPx,
				Sz:          sz,
				NotionalUSD: openPx * sz,
				Fee:         1.0,
				Crossed:     true,
				FillTimeMs:  openTs,
			},
			TraderFill{
				TID:           uint64(i*2 + 2),
				Coin:          coin,
				Side:          "A",
				Dir:           "Close Long",
				Px:            closePx,
				Sz:            sz,
				NotionalUSD:   closePx * sz,
				StartPosition: sz,
				ClosedPnL:     pnl,
				Fee:           1.0,
				Crossed:       true,
				FillTimeMs:    closeTs,
			},
		)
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
	if res19.Status != WhaleStatusEliminated || res19.Tier != WhaleTierEliminated || res19.AntiCheatStatus != AntiCheatRejectedInactive || res19.BlindTested {
		t.Fatalf("expected 19 trades in 7d to be eliminated at L3 skipping L4, got status=%s tier=%s anti_cheat=%s blind_tested=%v", res19.Status, res19.Tier, res19.AntiCheatStatus, res19.BlindTested)
	}

	fills20 := makeRoundTripFills(10, asOfMs, "BTC", "win")
	res20 := EvaluateTrader(cand, fills20, nil, []PositionSnapshot{{AccountValue: 20000, MaxPositionLeverage: 3}}, rc, asOfMs)
	if res20.Status == WhaleStatusEliminated || !res20.BlindTested || res20.FollowDirection != FollowDirectionForward {
		t.Fatalf("expected 20 healthy round-trip trades to pass L3+L4 as forward koi, got status=%s dir=%s blind_tested=%v reason=%s", res20.Status, res20.FollowDirection, res20.BlindTested, res20.DemotionReason)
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
	if hedgeRes.Status != WhaleStatusEliminated || hedgeRes.AntiCheatStatus != AntiCheatRejectedArbHedge || hedgeRes.BlindTested {
		t.Fatalf("expected spot-perp hedge to be eliminated at L3 skipping L4, got %+v", hedgeRes)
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

	// 4. 高比例马丁加仓（补足 >= 50,000 成交名义额以通过第一关活跃度门槛）
	martingaleFills := make([]TraderFill, 0, 22)
	for i := range 22 {
		martingaleFills = append(martingaleFills, TraderFill{
			TID:           uint64(i + 1),
			Coin:          "SOL",
			Side:          "B",
			Dir:           "Open Long",
			Px:            200.0 - float64(i)*3.0, // 持续下跌逆势加仓
			Sz:            15,
			NotionalUSD:   3000,
			StartPosition: float64(i+1) * 15,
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

func TestBilateralDirectionClassificationAndNoiseFilter(t *testing.T) {
	asOfMs := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC).UnixMilli()
	rc := &RuntimeConfig{Network: "mainnet", Ruleset: DefaultRuleset()}
	snaps := []PositionSnapshot{{AccountValue: 30000, MaxPositionLeverage: 4}}

	// 1. 正向高手（真实开平仓配对盈利，4 套 30d + 7d 全赚 0 爆仓）应进入 whitelisted + forward
	fwdFills := makeRoundTripFills(15, asOfMs, "BTC", "win")
	fwdRes := EvaluateTrader(TraderCandidate{Network: "mainnet", Address: "0xfwd"}, fwdFills, nil, snaps, rc, asOfMs)
	if fwdRes.Status != WhaleStatusWhitelisted || fwdRes.FollowDirection != FollowDirectionForward || !fwdRes.BlindTested || !fwdRes.BlindSummary.ForwardPass {
		t.Fatalf("expected forward trader whitelisted by blind matrix, got status=%s dir=%s tested=%v sum=%+v reasons=%v",
			fwdRes.Status, fwdRes.FollowDirection, fwdRes.BlindTested, fwdRes.BlindSummary, fwdRes.AntiCheatReasons)
	}

	// 2. 稳定反向反指（真实开平仓配对持续亏损，反向 4 套 30d + 7d 全赚 0 爆仓）应进入 whitelisted + reverse
	revFills := makeRoundTripFills(15, asOfMs, "ETH", "loss")
	revRes := EvaluateTrader(TraderCandidate{Network: "mainnet", Address: "0xrev"}, revFills, nil, snaps, rc, asOfMs)
	if revRes.Status != WhaleStatusWhitelisted || revRes.FollowDirection != FollowDirectionReverse || !revRes.BlindTested || !revRes.BlindSummary.ReversePass {
		t.Fatalf("expected reverse trader whitelisted by blind matrix, got status=%s dir=%s tested=%v sum=%+v reasons=%v",
			revRes.Status, revRes.FollowDirection, revRes.BlindTested, revRes.BlindSummary, revRes.AntiCheatReasons)
	}

	// 3. 不上不下的混子（微盈利但扣除手续费和滑点正反盲跟均不达标）应被 L4 淘汰
	noiseFills := makeRoundTripFills(15, asOfMs, "SOL", "noise")
	noiseRes := EvaluateTrader(TraderCandidate{Network: "mainnet", Address: "0xnoise"}, noiseFills, nil, snaps, rc, asOfMs)
	if noiseRes.Status != WhaleStatusEliminated || noiseRes.AntiCheatStatus != AntiCheatRejectedMediocre || !noiseRes.BlindTested || noiseRes.PrimaryAntiCheatReason != "blind_sim_not_consistently_profitable" {
		t.Fatalf("expected mediocre noise trader eliminated by blind matrix, got status=%s anti_cheat=%s tested=%v reasons=%v",
			noiseRes.Status, noiseRes.AntiCheatStatus, noiseRes.BlindTested, noiseRes.AntiCheatReasons)
	}

	// 4. 注入 1h 暴跌 K 线（精确落在最后一笔持仓 [asOfMs-10h, asOfMs-8h] 区间内）触发强平/止损后，必须被 L4 淘汰
	crashCandles := map[string][]CandleBar{
		"BTC": {
			{CloseTimeMs: asOfMs - 9*3_600_000, High: 105, Low: 50, Close: 60},
		},
	}
	liqRes := EvaluateTraderWithCandles(TraderCandidate{Network: "mainnet", Address: "0xliq"}, fwdFills, nil, snaps, crashCandles, rc, asOfMs)
	if liqRes.Status != WhaleStatusEliminated || !liqRes.BlindTested || liqRes.BlindSummary.ForwardPass {
		t.Fatalf("expected crashed candle liquidation to disqualify forward koi, got status=%s dir=%s sum=%+v",
			liqRes.Status, liqRes.FollowDirection, liqRes.BlindSummary)
	}
}

func TestL4DualModeFundingOverfitAndHysteresis(t *testing.T) {
	asOfMs := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC).UnixMilli()
	rc := &RuntimeConfig{Network: "mainnet", Ruleset: DefaultRuleset()}
	snaps := []PositionSnapshot{{AccountValue: 30000, MaxPositionLeverage: 3}}

	// 1. 路线 2：前 9 笔小额试错亏 1%，最后 6 笔重仓大赚（固定保证金可能亏或弱于按比例跟随；测试按比例跟随可独立通过并记录 VerifiedModes）
	propFills := make([]TraderFill, 0, 30)
	for i := range 15 {
		openTs := asOfMs - int64(15-i)*8*3_600_000
		closeTs := openTs + 2*3_600_000
		sz := 10.0
		closePx := 99.0 // 小额亏 1%
		pnl := -10.0
		if i >= 9 {
			sz = 200.0 // 重仓赢 4%
			closePx = 104.0
			pnl = 800.0
		}
		propFills = append(propFills,
			TraderFill{TID: uint64(i*2 + 1), Coin: "BTC", Side: "B", Dir: "Open Long", Px: 100, Sz: sz, NotionalUSD: 100 * sz, Fee: 1, Crossed: true, FillTimeMs: openTs},
			TraderFill{TID: uint64(i*2 + 2), Coin: "BTC", Side: "A", Dir: "Close Long", Px: closePx, Sz: sz, NotionalUSD: closePx * sz, StartPosition: sz, ClosedPnL: pnl, Fee: 1, Crossed: true, FillTimeMs: closeTs},
		)
	}
	propRes := EvaluateTraderWithOptions(TraderCandidate{Network: "mainnet", Address: "0xprop"}, propFills, nil, snaps, nil, nil, "", rc, asOfMs)
	if propRes.Status != WhaleStatusWhitelisted || propRes.FollowDirection != FollowDirectionForward {
		t.Fatalf("expected proportional-winning trader to pass via route 2, got status=%s dir=%s sum=%+v reasons=%v", propRes.Status, propRes.FollowDirection, propRes.BlindSummary, propRes.AntiCheatReasons)
	}
	if len(propRes.BlindSummary.FwdVerifiedModes) == 0 || !strings.Contains(strings.Join(propRes.BlindSummary.FwdVerifiedModes, ","), "proportional") {
		t.Fatalf("expected proportional in verified modes, got %v", propRes.BlindSummary.FwdVerifiedModes)
	}

	// 2. 1h 初筛 -> 15m 精验：1h K 线平稳无插针，但 15m K 线精确插针暴跌到 50 触发强平 -> 必须淘汰
	fwdFills := makeRoundTripFills(12, asOfMs, "BTC", "win")
	calm1h := map[string][]CandleBar{
		"BTC": {{CloseTimeMs: asOfMs - 9*3_600_000, High: 104, Low: 98, Close: 101}},
	}
	spike15m := map[string][]CandleBar{
		"BTC": {{CloseTimeMs: asOfMs - 9*3_600_000, High: 104, Low: 50, Close: 101}},
	}
	precRes := EvaluateTraderWithOptions(
		TraderCandidate{Network: "mainnet", Address: "0xprec15m"},
		fwdFills, nil, snaps, calm1h,
		func(_ []string) (map[string][]CandleBar, error) { return spike15m, nil },
		"", rc, asOfMs,
	)
	if !precRes.Precision15mChecked || precRes.Status != WhaleStatusEliminated || precRes.BlindSummary.Precision != "15m" {
		t.Fatalf("expected 15m spike to catch and eliminate trader after 1h pass, got prec=%v status=%s precision=%s sum=%+v",
			precRes.Precision15mChecked, precRes.Status, precRes.BlindSummary.Precision, precRes.BlindSummary)
	}

	// 3. 真实资金费结算：持多期间极高正资金费应显著侵蚀正向收益，并增厚反向收益
	highFundings := []FundingPayment{
		{Coin: "BTC", FundingTimeMs: asOfMs - 9*3_600_000, FundingRate: 0.25}, // 极端 25% 费率仅用于验证符号与结算
	}
	fundRes := EvaluateTraderWithOptions(TraderCandidate{Network: "mainnet", Address: "0xfund"}, fwdFills, highFundings, snaps, calm1h, nil, "", rc, asOfMs)
	if fundRes.BlindSummary.FwdFundNet >= 0 || fundRes.BlindSummary.RevFundNet <= 0 {
		t.Fatalf("expected long funding drag (<0) and reverse funding gain (>0), got fwdFund=%v revFund=%v",
			fundRes.BlindSummary.FwdFundNet, fundRes.BlindSummary.RevFundNet)
	}

	// 4. 防过拟合：单笔暴赚（+40%）+ 其余 11 笔微亏 -> exMaxRet < 0 拦截
	luckyFills := make([]TraderFill, 0, 24)
	for i := range 12 {
		openTs := asOfMs - int64(12-i)*10*3_600_000
		closeTs := openTs + 2*3_600_000
		closePx := 99.6
		pnl := -12.0
		if i == 11 {
			closePx = 150.0
			pnl = 1500.0
		}
		luckyFills = append(luckyFills,
			TraderFill{TID: uint64(i*2 + 1), Coin: "ETH", Side: "B", Dir: "Open Long", Px: 100, Sz: 30, NotionalUSD: 3000, Fee: 1, Crossed: true, FillTimeMs: openTs},
			TraderFill{TID: uint64(i*2 + 2), Coin: "ETH", Side: "A", Dir: "Close Long", Px: closePx, Sz: 30, NotionalUSD: closePx * 30, StartPosition: 30, ClosedPnL: pnl, Fee: 1, Crossed: true, FillTimeMs: closeTs},
		)
	}
	luckyRes := EvaluateTraderWithOptions(TraderCandidate{Network: "mainnet", Address: "0xlucky"}, luckyFills, nil, snaps, nil, nil, "", rc, asOfMs)
	if luckyRes.Status != WhaleStatusEliminated || luckyRes.BlindSummary.FwdExMaxRet >= 0 {
		t.Fatalf("expected single-lucky-trade trader rejected by exMaxRet, got status=%s exMax=%v ret=%v",
			luckyRes.Status, luckyRes.BlindSummary.FwdExMaxRet, luckyRes.BlindSummary.Fwd5xRet)
	}

	// 5. 防过拟合：前 15d (H1) 持续大亏、后 15d (H2) 赚回 -> 严入榜拦截
	h1CrashFills := make([]TraderFill, 0, 32)
	for i := range 8 {
		openTs := asOfMs - int64(28-i)*24*3_600_000
		closeTs := openTs + 4*3_600_000
		h1CrashFills = append(h1CrashFills,
			TraderFill{TID: uint64(i*2 + 1), Coin: "SOL", Side: "B", Dir: "Open Long", Px: 100, Sz: 30, NotionalUSD: 3000, Fee: 1, Crossed: true, FillTimeMs: openTs},
			TraderFill{TID: uint64(i*2 + 2), Coin: "SOL", Side: "A", Dir: "Close Long", Px: 92, Sz: 30, NotionalUSD: 2760, StartPosition: 30, ClosedPnL: -240, Fee: 1, Crossed: true, FillTimeMs: closeTs},
		)
	}
	for i := range 10 {
		openTs := asOfMs - int64(10-i)*10*3_600_000
		closeTs := openTs + 2*3_600_000
		h1CrashFills = append(h1CrashFills,
			TraderFill{TID: uint64(100 + i*2), Coin: "SOL", Side: "B", Dir: "Open Long", Px: 100, Sz: 30, NotionalUSD: 3000, Fee: 1, Crossed: true, FillTimeMs: openTs},
			TraderFill{TID: uint64(101 + i*2), Coin: "SOL", Side: "A", Dir: "Close Long", Px: 105, Sz: 30, NotionalUSD: 3150, StartPosition: 30, ClosedPnL: 150, Fee: 1, Crossed: true, FillTimeMs: closeTs},
		)
	}
	h1Res := EvaluateTraderWithOptions(TraderCandidate{Network: "mainnet", Address: "0xh1bad"}, h1CrashFills, nil, snaps, nil, nil, "", rc, asOfMs)
	if h1Res.Status != WhaleStatusEliminated || h1Res.BlindSummary.FwdH1Ret > -0.05 {
		t.Fatalf("expected H1 crash trader rejected by walk-forward check, got status=%s h1=%v h2=%v",
			h1Res.Status, h1Res.BlindSummary.FwdH1Ret, h1Res.BlindSummary.FwdH2Ret)
	}

	// 6. 双阈值迟滞保级：微赚（低于严入榜 +1%，高于保级 0%）-> 新人淘汰、老在榜同向保级
	mildFills := make([]TraderFill, 0, 24)
	for i := range 12 {
		openTs := asOfMs - int64(12-i)*10*3_600_000
		closeTs := openTs + 2*3_600_000
		mildFills = append(mildFills,
			TraderFill{TID: uint64(i*2 + 1), Coin: "BTC", Side: "B", Dir: "Open Long", Px: 100, Sz: 30, NotionalUSD: 3000, Fee: 1, Crossed: true, FillTimeMs: openTs},
			TraderFill{TID: uint64(i*2 + 2), Coin: "BTC", Side: "A", Dir: "Close Long", Px: 100.38, Sz: 30, NotionalUSD: 3011.4, StartPosition: 30, ClosedPnL: 11.4, Fee: 1, Crossed: true, FillTimeMs: closeTs},
		)
	}
	newMild := EvaluateTraderWithOptions(TraderCandidate{Network: "mainnet", Address: "0xmild"}, mildFills, nil, snaps, nil, nil, "", rc, asOfMs)
	if newMild.Status != WhaleStatusEliminated || newMild.HysteresisRetained {
		t.Fatalf("expected mild trader NOT admitted as new koi, got status=%s retained=%v ret=%v min=%v",
			newMild.Status, newMild.HysteresisRetained, newMild.BlindSummary.Fwd5xRet, newMild.BlindSummary.FwdMinRet)
	}
	oldMild := EvaluateTraderWithOptions(TraderCandidate{Network: "mainnet", Address: "0xmild"}, mildFills, nil, snaps, nil, nil, FollowDirectionForward, rc, asOfMs)
	if oldMild.Status != WhaleStatusWhitelisted || !oldMild.HysteresisRetained || oldMild.FollowDirection != FollowDirectionForward {
		t.Fatalf("expected existing koi retained by hysteresis, got status=%s dir=%s retained=%v ret=%v min=%v exMax=%v",
			oldMild.Status, oldMild.FollowDirection, oldMild.HysteresisRetained, oldMild.BlindSummary.Fwd5xRet, oldMild.BlindSummary.FwdMinRet, oldMild.BlindSummary.FwdExMaxRet)
	}

	// 7. 双阈值迟滞自动降级：老在榜锦鲤表现恶化 -> status=demoted, follow_direction=none
	degradedFills := makeRoundTripFills(12, asOfMs, "BTC", "noise")
	demotedRes := EvaluateTraderWithOptions(TraderCandidate{Network: "mainnet", Address: "0xoldbad"}, degradedFills, nil, snaps, nil, nil, FollowDirectionForward, rc, asOfMs)
	if demotedRes.Status != WhaleStatusDemoted || demotedRes.FollowDirection != FollowDirectionNone || demotedRes.PrimaryAntiCheatReason != "demoted_blind_sim_degraded" {
		t.Fatalf("expected degraded existing koi demoted, got status=%s dir=%s reason=%q",
			demotedRes.Status, demotedRes.FollowDirection, demotedRes.PrimaryAntiCheatReason)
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
		runtimeJSON: []byte(`{"lookback_days":60,"rescore_interval_sec":300,"max_candidates_per_run":50,"concurrency":4}`),
		candidates: []TraderCandidate{
			{Network: "mainnet", Address: "0xGoodWhale", DiscoverySource: "trades_slice_funnel"},
			{Network: "mainnet", Address: "0xReverseBeacon", DiscoverySource: "trades_slice_funnel"},
			{Network: "mainnet", Address: "0xNoiseTrader", DiscoverySource: "trades_slice_funnel"},
			{Network: "mainnet", Address: "0xInactiveWhale", DiscoverySource: "trades_slice_funnel"},
		},
	}
	chReader := &fakeCHReader{
		fills: map[string][]TraderFill{
			"0xgoodwhale":     makeRoundTripFills(15, asOfMs, "BTC", "win"),
			"0xreversebeacon": makeRoundTripFills(15, asOfMs, "ETH", "loss"),
			"0xnoisetrader":   makeRoundTripFills(15, asOfMs, "SOL", "noise"),
			"0xinactivewhale": makeHealthyFills(10, asOfMs, 10, 0),
		},
		snapshots: map[string][]PositionSnapshot{
			"0xgoodwhale":     {{AccountValue: 40000, MaxPositionLeverage: 3}},
			"0xreversebeacon": {{AccountValue: 40000, MaxPositionLeverage: 3}},
			"0xnoisetrader":   {{AccountValue: 40000, MaxPositionLeverage: 3}},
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
	if rc1.LookbackDays != 60 || rc1.MaxCandidatesPerRun != 50 || rc1.Concurrency != 4 {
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
	if report.Evaluated != 4 || report.L3Passed != 3 || report.Whitelisted != 2 || report.ForwardKoi != 1 || report.ReverseBeacon != 1 || report.Eliminated != 2 || len(store.whales) != 4 || len(store.snapshots) != 4 {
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
	if scored.Whitelisted != 2 || scored.L3Passed != 3 || scored.ForwardKoi != 1 || scored.ReverseBeacon != 1 || scored.Eliminated != 2 {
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
	if !res.BlindTested {
		t.Fatalf("expected candidate passing L3 to enter L4 blind matrix, got status=%s reasons=%v", res.AntiCheatStatus, res.AntiCheatReasons)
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
