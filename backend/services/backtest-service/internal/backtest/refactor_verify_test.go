package backtest

import (
	"context"
	"strings"
	"testing"

	"echelonfi/internal/model/ch"
	"echelonfi/pkg/decisionproto"
	"github.com/shopspring/decimal"
)

func TestBacktestAndWorkerShareQuestionsHash(t *testing.T) {
	btJSON, btHash := CanonicalQuestions()
	protoJSON, protoHash := decisionproto.CanonicalQuestions()
	if btJSON != protoJSON || btHash != protoHash {
		t.Fatalf("questions hash drift: backtest=%s decisionproto=%s", btHash, protoHash)
	}
}

func TestBuildPITFeaturesExcludesSameMsAndAnonPrompt(t *testing.T) {
	const tMs = int64(1_793_000_000_000)
	sig := ch.TraderFillRow{
		TraderAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Tid:           200,
		Coin:          "BTC",
		Side:          "B",
		Dir:           "Open Long",
		Px:            decimal.NewFromInt(65000),
		Sz:            decimal.RequireFromString("0.1"),
		NotionalUSD:   decimal.NewFromInt(6500),
		FillTimeMs:    tMs,
	}
	prior := []ch.TraderFillRow{
		{
			TraderAddress: sig.TraderAddress,
			Tid:           199,
			Coin:          "BTC",
			Side:          "A",
			Dir:           "Close Long",
			Px:            decimal.NewFromInt(64900),
			NotionalUSD:   decimal.NewFromInt(6490),
			ClosedPnl:     decimal.NewFromInt(100),
			FillTimeMs:    tMs,
		},
		// 自身同毫秒同 tid 与更大 tid 必须被剔除
		{
			TraderAddress: sig.TraderAddress,
			Tid:           200,
			Coin:          "BTC",
			Side:          "B",
			ClosedPnl:     decimal.NewFromInt(-9999),
			FillTimeMs:    tMs,
		},
		// 其他锦鲤历史不得串扰
		{
			TraderAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			Tid:           100,
			Coin:          "BTC",
			ClosedPnl:     decimal.NewFromInt(5000),
			FillTimeMs:    tMs - 1000,
		},
	}
	// 重复 K 线去重校验
	c1h := []ch.MarketCandleRow{
		{Coin: "BTC", OpenTimeMs: tMs - 7200_000, CloseTimeMs: tMs - 3600_000, Open: decimal.NewFromInt(64000), High: decimal.NewFromInt(65000), Low: decimal.NewFromInt(63500), Close: decimal.NewFromInt(64800), IsClosed: 1},
		{Coin: "BTC", OpenTimeMs: tMs - 7200_000, CloseTimeMs: tMs - 3600_000, Open: decimal.NewFromInt(64000), High: decimal.NewFromInt(65000), Low: decimal.NewFromInt(63500), Close: decimal.NewFromInt(64800), IsClosed: 1},
	}
	ft := BuildPITFeatures(tMs, "mainnet", sig, prior, c1h, nil, "", nil)
	if ft.WhaleHistoryCount != 1 {
		t.Fatalf("expected only tid=199 of same trader, got histCount=%d", ft.WhaleHistoryCount)
	}
	if ft.CandleCount != 1 {
		t.Fatalf("expected duplicate candle to be deduped to 1, got %d", ft.CandleCount)
	}
	prompt, _ := AssemblePrompt(ft, "")
	for _, bad := range []string{"BTC", "0xaaaa", "65000", "2026-"} {
		if strings.Contains(prompt, bad) {
			t.Fatalf("anonymous prompt leaked %q:\n%s", bad, prompt)
		}
	}
}

func TestCloseExemptFlipAndPerCoinCap(t *testing.T) {
	const (
		t0     = int64(1_793_000_000_000)
		whaleA = "0x1111111111111111111111111111111111111111"
		whaleB = "0x2222222222222222222222222222222222222222"
	)
	store := &staticMarketStore{
		fills: map[string][]ch.TraderFillRow{
			whaleA: {
				{Network: "mainnet", TraderAddress: whaleA, Tid: 1, Coin: "ETH", Side: "B", Dir: "Open Long", Px: decimal.NewFromInt(2000), Sz: decimal.NewFromInt(1), NotionalUSD: decimal.NewFromInt(2000), FillTimeMs: t0 + 1000},
				{Network: "mainnet", TraderAddress: whaleA, Tid: 2, Coin: "ETH", Side: "B", Dir: "Open Long", Px: decimal.NewFromInt(2000), Sz: decimal.NewFromInt(1), NotionalUSD: decimal.NewFromInt(2000), StartPosition: decimal.NewFromInt(1), FillTimeMs: t0 + 2000},
				{Network: "mainnet", TraderAddress: whaleA, Tid: 3, Coin: "ETH", Side: "A", Dir: "Close Long", Px: decimal.NewFromInt(2100), Sz: decimal.NewFromInt(2), NotionalUSD: decimal.NewFromInt(4200), StartPosition: decimal.NewFromInt(2), FillTimeMs: t0 + 3000},
				// 现货必须被过滤
				{Network: "mainnet", TraderAddress: whaleA, Tid: 4, Coin: "@151", Side: "B", Dir: "Buy", Px: decimal.NewFromInt(1), Sz: decimal.NewFromInt(100), NotionalUSD: decimal.NewFromInt(100), FillTimeMs: t0 + 4000},
			},
			whaleB: {
				{Network: "mainnet", TraderAddress: whaleB, Tid: 10, Coin: "ETH", Side: "B", Dir: "Open Long", Px: decimal.NewFromInt(2000), Sz: decimal.NewFromInt(1), NotionalUSD: decimal.NewFromInt(2000), FillTimeMs: t0 + 1500},
			},
		},
		candles: []ch.MarketCandleRow{
			{Network: "mainnet", Coin: "ETH", Interval: "1h", OpenTimeMs: t0 - 3600_000, CloseTimeMs: t0, Open: decimal.NewFromInt(1980), High: decimal.NewFromInt(2020), Low: decimal.NewFromInt(1970), Close: decimal.NewFromInt(2000), Volume: decimal.NewFromInt(500), IsClosed: 1},
		},
	}

	// 模型永远返回高风险 skip，验证平仓仍然 100% 豁免执行（无模型调用）。
	lowRiskModel := &countingModel{
		resp: DecisionResponse{
			ResponseJSON: []byte(`{"answers":{"slippage_band":"loose_150bps","size_multiplier":1.5,"risk_score_1_to_5":1,"tail_loss_risk":0.5,"reasoning":"ok"}}`),
		},
	}
	eval := NewCachedDecisionEvaluator(DefaultModelName, newMemPromptCache(), &memQuota{limit: 100}, lowRiskModel, 2, 100, nil)
	eng := NewEngine(store, nil, eval, nil)

	cfg, err := ParseJobConfig([]byte(`{
		"whale_addresses": ["` + whaleA + `", "` + whaleB + `"],
		"candle_interval": "1h",
		"initial_equity_usdc": "1000",
		"leverage": "5",
		"sizing_mode": "fixed_margin",
		"fixed_margin_usdc": "100",
		"max_single_margin_ratio": "0.14",
		"stop_loss_pct": "0.06",
		"taker_fee_bps": "4.5"
	}`))
	if err != nil {
		t.Fatalf("parse cfg failed: %v", err)
	}
	res, err := eng.Run(context.Background(), EngineInput{
		JobID:         "verify-refactor",
		UserID:        "u1",
		Network:       "mainnet",
		WindowStartMs: t0,
		WindowEndMs:   t0 + 10_000,
		Config:        cfg,
	}, EngineHooks{})
	if err != nil {
		t.Fatalf("engine run failed: %v", err)
	}
	// 现货 @151 已过滤 -> 共 4 条事件；Close Long 豁免 -> 模型只调 3 次
	if len(res.Events) != 4 {
		t.Fatalf("expected 4 perp events (spot filtered), got %d", len(res.Events))
	}
	if res.Summary.ModelCalls+res.Summary.CacheHits != 3 {
		t.Fatalf("expected Close Long exempt (3 total evals), got calls=%d hits=%d", res.Summary.ModelCalls, res.Summary.CacheHits)
	}
	if res.Summary.CacheHits != 1 {
		t.Fatalf("expected anonymous identical open signals to share prompt cache (1 hit), got %d", res.Summary.CacheHits)
	}
	if res.Events[3].ModelAction != "close_exempt" {
		t.Fatalf("expected close_exempt action on Close Long, got %q", res.Events[3].ModelAction)
	}
	// whaleB 仓位未受 whaleA Close Long 误平，且 per_coin 封顶导致总额 <= 140U
	if len(res.Final.Portfolio.Model.Positions) != 1 {
		t.Fatalf("expected whaleB ETH position isolated and preserved, got %d positions", len(res.Final.Portfolio.Model.Positions))
	}
	if res.Final.Portfolio.Model.coinMarginUsed("ETH").GreaterThan(decimal.NewFromInt(141)) {
		t.Fatalf("expected ETH cumulative margin capped near 140U, got %s", res.Final.Portfolio.Model.coinMarginUsed("ETH"))
	}
	// 验证 1.5 被夹紧到 <= 1.0
	if res.Events[0].ModelSizeMult.GreaterThan(decimal.NewFromFloat(decisionproto.MaxSizeMultiplierHardCap)) {
		t.Fatalf("expected size_multiplier <= 1.0, got %s", res.Events[0].ModelSizeMult)
	}
}

func TestProtectedStopAndLiquidation(t *testing.T) {
	// 10x 杠杆强平距离约 5%，故 8% 止损必须被收紧至 <= 0.8 * 强平距离
	entry := decimal.NewFromInt(100)
	sl := computeProtectedStopPrice(entry, decimal.RequireFromString("0.08"), decimal.NewFromInt(10), true)
	liq := computeLiqPrice(entry, decimal.NewFromInt(10), true)
	if !sl.GreaterThan(liq) {
		t.Fatalf("expected 10x protected stop %s strictly above liq %s", sl, liq)
	}

	// 验证 15m 缺失时 buildScanBarsByCoin 完整保留全部 1h K 线，并真实触发止损
	c1h := []ch.MarketCandleRow{
		{Coin: "ETH", OpenTimeMs: 0, CloseTimeMs: 1000, Low: decimal.NewFromInt(99), High: decimal.NewFromInt(101), Close: decimal.NewFromInt(100), IsClosed: 1},
		{Coin: "ETH", OpenTimeMs: 1000, CloseTimeMs: 2000, Low: decimal.NewFromInt(90), High: decimal.NewFromInt(100), Close: decimal.NewFromInt(92), IsClosed: 1},
	}
	bars := buildScanBarsByCoin(nil, c1h)
	if len(bars["ETH"]) != 2 {
		t.Fatalf("expected all 2 1h bars preserved when 15m missing, got %d", len(bars["ETH"]))
	}
	l := newLedgerState(decimal.NewFromInt(1000))
	l.CashUSDC = decimal.NewFromInt(900)
	l.Positions["w:ETH"] = Position{
		TraderAddress: "w", Coin: "ETH", IsLong: true,
		Size: decimal.NewFromInt(10), EntryPx: entry, MarginUsed: decimal.NewFromInt(100),
		LastMarkPx: entry, StopLossPx: sl, LiqPx: liq,
	}
	scanExtremaProtection(&l, bars, 500, 2500, JobConfig{TakerFeeBps: decimal.RequireFromString("4.5")})
	if l.LiquidationCount != 1 || len(l.Positions) != 0 {
		t.Fatalf("expected bar[1] low=90 to trigger liquidation, got liq=%d pos=%d", l.LiquidationCount, len(l.Positions))
	}
}
