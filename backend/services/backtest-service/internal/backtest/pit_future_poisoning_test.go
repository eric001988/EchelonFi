package backtest

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"

	"echelonfi/internal/model/ch"
	"github.com/shopspring/decimal"
)

type staticMarketStore struct {
	fills   map[string][]ch.TraderFillRow
	candles []ch.MarketCandleRow
	intel   []ch.AnonymizedIntelRow
	slices  []ch.MarketTradeSliceRow
}

func (s *staticMarketStore) ReadWhaleFillsPIT(_ context.Context, q ch.WhaleFillsPITQuery) ([]ch.TraderFillRow, error) {
	rows := s.fills[q.TraderAddress]
	out := make([]ch.TraderFillRow, 0, len(rows))
	for _, r := range rows {
		if r.FillTimeMs >= q.FromMs && r.FillTimeMs <= q.CutoffMs {
			out = append(out, r)
		}
	}
	return out, nil
}

func (s *staticMarketStore) ReadMarketCandlesPIT(_ context.Context, q ch.MarketCandlesPITQuery) ([]ch.MarketCandleRow, error) {
	out := make([]ch.MarketCandleRow, 0, len(s.candles))
	for _, c := range s.candles {
		if c.IsClosed == 1 && c.OpenTimeMs >= q.FromMs && c.CloseTimeMs <= q.CutoffMs {
			out = append(out, c)
		}
	}
	return out, nil
}

func (s *staticMarketStore) ReadAnonymizedIntelPIT(_ context.Context, q ch.AnonymizedIntelPITQuery) ([]ch.AnonymizedIntelRow, error) {
	out := make([]ch.AnonymizedIntelRow, 0, len(s.intel))
	for _, item := range s.intel {
		if item.PublishedAtMs >= q.FromMs && item.PublishedAtMs <= q.CutoffMs && item.EffectiveAvailableAtMs <= q.CutoffMs {
			out = append(out, item)
		}
	}
	return out, nil
}

func (s *staticMarketStore) WriteMarketTradesSlice(_ context.Context, rows []ch.MarketTradeSliceRow) error {
	s.slices = append(s.slices, rows...)
	return nil
}

type deterministicModel struct{}

func (deterministicModel) Evaluate(_ context.Context, req DecisionRequest) (DecisionResponse, error) {
	// 依据 promptHash 首字节做确定性分支，确保若有任何未来信息渗入 prompt，决策立即分叉。
	band := slippageBandNormal100
	mult := "0.8"
	if len(req.PromptHash) > 0 && req.PromptHash[0] >= '8' {
		band = slippageBandStrict50
		mult = "0.5"
	}
	raw := `{"answers":{"slippage_band":"` + band + `","size_multiplier":` + mult + `,"risk_score_1_to_5":2,"reasoning":"deterministic"}}`
	return DecisionResponse{
		RawText:      raw,
		ResponseJSON: []byte(raw),
		LatencyMs:    12.5,
	}, nil
}

func TestPITFuturePoisoningByteIdentical(t *testing.T) {
	const (
		whale     = "0x1111111111111111111111111111111111111111"
		tStart    = int64(1_700_000_000_000)
		tCutoff   = tStart + 30*60*1000
		tEnd      = tStart + 120*60*1000
		intervalM = int64(15 * 60 * 1000)
	)

	makeFill := func(tid uint64, ts int64, side, dir, px, sz, closedPnl string) ch.TraderFillRow {
		p := decimal.RequireFromString(px)
		s := decimal.RequireFromString(sz)
		return ch.TraderFillRow{
			Network:       "mainnet",
			TraderAddress: whale,
			Tid:           tid,
			Coin:          "BTC",
			Side:          side,
			Dir:           dir,
			Px:            p,
			Sz:            s,
			NotionalUSD:   p.Mul(s),
			ClosedPnl:     decimal.RequireFromString(closedPnl),
			Crossed:       1,
			FillTimeMs:    ts,
		}
	}

	makeCandle := func(openTs, closeTs int64, o, h, l, c string, closed uint8) ch.MarketCandleRow {
		return ch.MarketCandleRow{
			Network:     "mainnet",
			Coin:        "BTC",
			Interval:    "15m",
			OpenTimeMs:  openTs,
			CloseTimeMs: closeTs,
			Open:        decimal.RequireFromString(o),
			High:        decimal.RequireFromString(h),
			Low:         decimal.RequireFromString(l),
			Close:       decimal.RequireFromString(c),
			Volume:      decimal.RequireFromString("100"),
			IsClosed:    closed,
		}
	}

	baseFills := []ch.TraderFillRow{
		makeFill(1, tStart+5*60*1000, "B", "Open Long", "30000", "0.5", "0"),
		makeFill(2, tStart+20*60*1000, "B", "Open Long", "30500", "0.3", "150"),
		makeFill(3, tCutoff, "A", "Close Long", "30800", "0.8", "320"),
		// 未来成交（> tCutoff）
		makeFill(4, tCutoff+10*60*1000, "B", "Open Long", "31000", "1.0", "0"),
		makeFill(5, tCutoff+40*60*1000, "A", "Close Long", "32000", "1.0", "1000"),
	}
	poisonedFills := []ch.TraderFillRow{
		makeFill(1, tStart+5*60*1000, "B", "Open Long", "30000", "0.5", "0"),
		makeFill(2, tStart+20*60*1000, "B", "Open Long", "30500", "0.3", "150"),
		makeFill(3, tCutoff, "A", "Close Long", "30800", "0.8", "320"),
		// 未来成交剧烈篡改 ±90%
		makeFill(4, tCutoff+10*60*1000, "B", "Open Long", "58900", "9.0", "99999"),
		makeFill(5, tCutoff+40*60*1000, "A", "Close Long", "3200", "9.0", "-88888"),
	}

	baseCandles := []ch.MarketCandleRow{
		makeCandle(tStart, tStart+intervalM, "29800", "30200", "29700", "30100", 1),
		makeCandle(tStart+intervalM, tCutoff, "30100", "30900", "30000", "30700", 1),
		// 未收盘 K 线（open <= tCutoff, close > tCutoff）
		makeCandle(tCutoff, tCutoff+intervalM, "30700", "30800", "30600", "30750", 1),
		makeCandle(tCutoff+intervalM, tCutoff+2*intervalM, "30750", "31200", "30500", "31000", 1),
	}
	poisonedCandles := []ch.MarketCandleRow{
		makeCandle(tStart, tStart+intervalM, "29800", "30200", "29700", "30100", 1),
		makeCandle(tStart+intervalM, tCutoff, "30100", "30900", "30000", "30700", 1),
		// 剧烈篡改 +90% / -90%（包含跨 cutoff 的未完结 K 线）
		makeCandle(tCutoff, tCutoff+intervalM, "58330", "65000", "3000", "59000", 1),
		makeCandle(tCutoff+intervalM, tCutoff+2*intervalM, "59000", "99999", "2000", "3100", 1),
	}

	baseIntel := []ch.AnonymizedIntelRow{
		{
			ItemID:                 "intel-1",
			PublishedAtMs:          tStart + 5*60*1000,
			EffectiveAvailableAtMs: tStart + 6*60*1000,
			EventCategory:          "macro",
			SeverityLevel:          2,
			SentimentScore:         0.3,
		},
		// 迟到情报：published <= tCutoff，但 effective_available_at_ms > tCutoff，严禁泄漏。
		{
			ItemID:                 "intel-late",
			PublishedAtMs:          tStart + 10*60*1000,
			EffectiveAvailableAtMs: tCutoff + 5*60*1000,
			EventCategory:          "hack",
			SeverityLevel:          3,
			SentimentScore:         -0.2,
		},
		{
			ItemID:                 "intel-future",
			PublishedAtMs:          tCutoff + 15*60*1000,
			EffectiveAvailableAtMs: tCutoff + 16*60*1000,
			EventCategory:          "regulatory",
			SeverityLevel:          1,
			SentimentScore:         0.5,
		},
	}
	poisonedIntel := []ch.AnonymizedIntelRow{
		{
			ItemID:                 "intel-1",
			PublishedAtMs:          tStart + 5*60*1000,
			EffectiveAvailableAtMs: tStart + 6*60*1000,
			EventCategory:          "macro",
			SeverityLevel:          2,
			SentimentScore:         0.3,
		},
		// 剧烈篡改迟到情报与未来情报
		{
			ItemID:                 "intel-late",
			PublishedAtMs:          tStart + 10*60*1000,
			EffectiveAvailableAtMs: tCutoff + 5*60*1000,
			EventCategory:          "hack",
			SeverityLevel:          5,
			SentimentScore:         -1.0,
		},
		{
			ItemID:                 "intel-future",
			PublishedAtMs:          tCutoff + 15*60*1000,
			EffectiveAvailableAtMs: tCutoff + 16*60*1000,
			EventCategory:          "delist",
			SeverityLevel:          5,
			SentimentScore:         -1.0,
		},
	}

	jobCfg, err := ParseJobConfig([]byte(`{
		"whale_addresses": ["` + whale + `"],
		"initial_equity_usdc": "10000",
		"leverage": "2",
		"sizing_mode": "fixed_margin",
		"fixed_margin_usdc": "1000",
		"max_single_margin_ratio": "0.25",
		"user_max_slippage_bps": 100,
		"sim_slippage_bps": "5",
		"taker_fee_bps": "4.5"
	}`))
	if err != nil {
		t.Fatalf("ParseJobConfig failed: %v", err)
	}

	eval := NewCachedDecisionEvaluator(DefaultModelName, nil, nil, deterministicModel{}, 2, 100, nil)
	engA := NewEngine(&staticMarketStore{
		fills:   map[string][]ch.TraderFillRow{whale: baseFills},
		candles: baseCandles,
		intel:   baseIntel,
	}, nil, eval, nil)
	engB := NewEngine(&staticMarketStore{
		fills:   map[string][]ch.TraderFillRow{whale: poisonedFills},
		candles: poisonedCandles,
		intel:   poisonedIntel,
	}, nil, eval, nil)

	resA, err := engA.Run(context.Background(), EngineInput{
		JobID:         "job-a",
		UserID:        "u1",
		Network:       "mainnet",
		WindowStartMs: tStart,
		WindowEndMs:   tEnd,
		Config:        jobCfg,
	}, EngineHooks{})
	if err != nil {
		t.Fatalf("engine A failed: %v", err)
	}
	resB, err := engB.Run(context.Background(), EngineInput{
		JobID:         "job-b",
		UserID:        "u1",
		Network:       "mainnet",
		WindowStartMs: tStart,
		WindowEndMs:   tEnd,
		Config:        jobCfg,
	}, EngineHooks{})
	if err != nil {
		t.Fatalf("engine B failed: %v", err)
	}

	compared := 0
	for i := range resA.Events {
		evA := resA.Events[i]
		if evA.TimestampMs > tCutoff {
			continue
		}
		evB := resB.Events[i]
		rawA, _ := json.Marshal(evA)
		rawB, _ := json.Marshal(evB)
		if !bytes.Equal(rawA, rawB) {
			t.Fatalf("PIT leakage detected at signal %s:\nA=%s\nB=%s", evA.SignalID, rawA, rawB)
		}
		compared++
	}
	if compared != 3 {
		t.Fatalf("expected 3 events <= tCutoff compared, got %d", compared)
	}

	// 直接测试 BuildPITFeatures 即使误传未来数据也必须 100% 字节级一致。
	fA := BuildPITFeatures(tCutoff, "mainnet", baseFills[2], baseFills, baseCandles, baseIntel, "rh", []string{"s1"})
	fB := BuildPITFeatures(tCutoff, "mainnet", poisonedFills[2], poisonedFills, poisonedCandles, poisonedIntel, "rh", []string{"s1"})
	bA, _ := json.Marshal(fA)
	bB, _ := json.Marshal(fB)
	if !bytes.Equal(bA, bB) {
		t.Fatalf("BuildPITFeatures leaked future data:\nA=%s\nB=%s", bA, bB)
	}
}
