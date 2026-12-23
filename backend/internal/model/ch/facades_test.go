package ch

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

func openTestClient(t *testing.T) *Client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cfg := LoadConfigFromEnv()
	client, err := Open(ctx, cfg)
	if err != nil {
		t.Skipf("clickhouse unavailable at %s: %v", cfg.NativeAddr, err)
	}
	t.Cleanup(func() {
		_ = client.Close()
	})
	return client
}

func randHex(t *testing.T, nBytes int) string {
	t.Helper()
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand.Read failed: %v", err)
	}
	return hex.EncodeToString(buf)
}

func TestFacades_WriteAndReadPITViews(t *testing.T) {
	client := openTestClient(t)
	ctx := context.Background()
	suffix := randHex(t, 6)
	nowMs := time.Now().UTC().Truncate(time.Minute).UnixMilli()
	coin := "TST" + strings.ToUpper(suffix[:4])
	trader := "0xch" + suffix
	eventID := uuid.NewString()
	itemID := "intel-" + suffix
	decisionID := "dec-" + suffix
	digest16 := strings.Repeat("c", 16)
	hash64 := strings.Repeat("d", 64)

	defer func() {
		cleanupStmts := []string{
			"ALTER TABLE echelonfi.user_operation_logs DELETE WHERE event_id = '" + eventID + "' SETTINGS mutations_sync = 2",
			"ALTER TABLE echelonfi.market_trades_slice DELETE WHERE coin = '" + coin + "' SETTINGS mutations_sync = 2",
			"ALTER TABLE echelonfi.candles DELETE WHERE coin = '" + coin + "' SETTINGS mutations_sync = 2",
			"ALTER TABLE echelonfi_raw.intel_media_items DELETE WHERE item_id = '" + itemID + "' SETTINGS mutations_sync = 2",
			"ALTER TABLE echelonfi.model_decisions DELETE WHERE decision_id = '" + decisionID + "' SETTINGS mutations_sync = 2",
			"ALTER TABLE echelonfi.trader_fills DELETE WHERE trader_address = '" + trader + "' SETTINGS mutations_sync = 2",
		}
		for _, stmt := range cleanupStmts {
			_ = client.conn.Exec(ctx, stmt)
		}
	}()

	// 1. WriteAuditEvents + ReadAuditEventsRecent
	if err := client.WriteAuditEvents(ctx, []AuditEventRow{{
		EventID:          eventID,
		UserID:           "user-" + suffix,
		Network:          "testnet",
		OperationType:    "unit_test_op",
		TargetEntityType: "subscription",
		TargetEntityID:   "sub-" + suffix,
		EventTimeMs:      nowMs,
		IngestedAtMs:     nowMs + 10,
	}}); err != nil {
		t.Fatalf("WriteAuditEvents failed: %v", err)
	}
	audits, err := client.ReadAuditEventsRecent(ctx, AuditEventsQuery{
		UserID: "user-" + suffix,
		FromMs: nowMs - 1000,
		ToMs:   nowMs + 1000,
		Limit:  10,
	})
	if err != nil || len(audits) != 1 || audits[0].EventID != eventID {
		t.Fatalf("ReadAuditEventsRecent got=%+v err=%v", audits, err)
	}

	// 2. WriteMarketTradesSlice
	if err = client.WriteMarketTradesSlice(ctx, []MarketTradeSliceRow{{
		Network:      "mainnet",
		Coin:         coin,
		Tid:          123456,
		Side:         "B",
		Px:           decimal.NewFromInt(100),
		Sz:           decimal.NewFromInt(2),
		NotionalUSD:  decimal.NewFromInt(200),
		Buyer:        trader,
		Seller:       "0xseller" + suffix,
		TakerAddress: trader,
		MakerAddress: "0xseller" + suffix,
		FillTimeMs:   nowMs,
		IngestedAtMs: nowMs + 10,
	}}); err != nil {
		t.Fatalf("WriteMarketTradesSlice failed: %v", err)
	}

	// 3. WriteMarketCandles（含重复版本 + 超出 cutoff 的未来 K 线验证去重与 PIT）
	if err = client.WriteMarketCandles(ctx, []MarketCandleRow{
		{
			Network:      "mainnet",
			Coin:         coin,
			Interval:     "15m",
			OpenTimeMs:   nowMs - 900_000,
			CloseTimeMs:  nowMs,
			Open:         decimal.NewFromInt(99),
			High:         decimal.NewFromInt(101),
			Low:          decimal.NewFromInt(98),
			Close:        decimal.NewFromInt(100),
			Volume:       decimal.NewFromInt(10),
			QuoteVolume:  decimal.NewFromInt(1000),
			TradeCount:   5,
			IsClosed:     1,
			IngestedAtMs: nowMs + 10,
		},
		{
			Network:      "mainnet",
			Coin:         coin,
			Interval:     "15m",
			OpenTimeMs:   nowMs - 900_000,
			CloseTimeMs:  nowMs,
			Open:         decimal.NewFromInt(99),
			High:         decimal.NewFromInt(102),
			Low:          decimal.NewFromInt(98),
			Close:        decimal.NewFromInt(101),
			Volume:       decimal.NewFromInt(11),
			QuoteVolume:  decimal.NewFromInt(1100),
			TradeCount:   6,
			IsClosed:     1,
			IngestedAtMs: nowMs + 50,
		},
		{
			Network:      "mainnet",
			Coin:         coin,
			Interval:     "15m",
			OpenTimeMs:   nowMs,
			CloseTimeMs:  nowMs + 900_000,
			Open:         decimal.NewFromInt(101),
			High:         decimal.NewFromInt(105),
			Low:          decimal.NewFromInt(100),
			Close:        decimal.NewFromInt(104),
			Volume:       decimal.NewFromInt(5),
			QuoteVolume:  decimal.NewFromInt(520),
			TradeCount:   2,
			IsClosed:     1,
			IngestedAtMs: nowMs + 60,
		},
	}); err != nil {
		t.Fatalf("WriteMarketCandles failed: %v", err)
	}
	candles, err := client.ReadMarketCandlesPIT(ctx, MarketCandlesPITQuery{
		Network:  "mainnet",
		Interval: "15m",
		FromMs:   nowMs - 1_000_000,
		CutoffMs: nowMs,
		Coins:    []string{coin},
		Limit:    10,
	})
	if err != nil || len(candles) != 1 || !candles[0].Close.Equal(decimal.NewFromInt(101)) {
		t.Fatalf("ReadMarketCandlesPIT expected 1 deduped candle close=101, got=%+v err=%v", candles, err)
	}

	// 4. WriteIntelMediaItems + ReadAnonymizedIntelPIT（验证 DEFINER 视图与双时间戳 PIT）
	if err = client.WriteIntelMediaItems(ctx, []IntelMediaItemRow{
		{
			ItemID:                 itemID,
			Source:                 "unit_test_rss",
			SourceItemID:           suffix,
			Lang:                   "en",
			PublishedAtMs:          nowMs - 1000,
			IngestedAtMs:           nowMs,
			EffectiveAvailableAtMs: nowMs - 500,
			CanonicalURL:           "https://example.com/" + suffix,
			RawTitle:               "secret raw title",
			RawSummary:             "secret raw summary",
			TitleHash:              hash64,
			EventDedupBucket:       "bucket-1",
			EventCategory:          "listing",
			ImpactScope:            "single_asset",
			PrimaryAsset:           coin,
			AssetClass:             "altcoin",
			SeverityLevel:          2,
			SentimentScore:         0.5,
			AssetTags:              []string{coin},
			ClassifierHash:         digest16,
		},
	}); err != nil {
		t.Fatalf("WriteIntelMediaItems failed: %v", err)
	}
	intelBefore, err := client.ReadAnonymizedIntelPIT(ctx, AnonymizedIntelPITQuery{
		FromMs:       nowMs - 5000,
		CutoffMs:     nowMs - 800,
		PrimaryAsset: coin,
		Limit:        10,
	})
	if err != nil || len(intelBefore) != 0 {
		t.Fatalf("ReadAnonymizedIntelPIT before effective time expected 0, got=%+v err=%v", intelBefore, err)
	}
	intelAfter, err := client.ReadAnonymizedIntelPIT(ctx, AnonymizedIntelPITQuery{
		FromMs:       nowMs - 5000,
		CutoffMs:     nowMs,
		PrimaryAsset: coin,
		Limit:        10,
	})
	if err != nil || len(intelAfter) != 1 || intelAfter[0].ItemID != itemID {
		t.Fatalf("ReadAnonymizedIntelPIT after effective time got=%+v err=%v", intelAfter, err)
	}

	// 5. WriteDecisionLogs + ReadDecisionLogsBySubject
	prob := 0.72
	risk := uint8(2)
	mult := 1.15
	slip := uint16(35)
	if err = client.WriteDecisionLogs(ctx, []DecisionLogRow{{
		DecisionID:            decisionID,
		SignalID:              "sig-" + suffix,
		UserID:                "user-" + suffix,
		SubscriptionID:        "sub-" + suffix,
		Network:               "mainnet",
		Mode:                  "live",
		AsOfMs:                nowMs,
		TraderAddress:         trader,
		Coin:                  coin,
		AssetClass:            "altcoin",
		Side:                  "buy",
		SignalAction:          "open",
		RiskPreference:        "balanced",
		AssemblerHash:         digest16,
		QuestionsHash:         hash64,
		MatchedSkillIDs:       []string{"trend_follow"},
		SkillDigests:          []string{digest16},
		PromptHash:            hash64,
		FeaturesJSON:          `{}`,
		AssembledPromptInput:  "prompt",
		ModelStatus:           "ok",
		LatencyMs:             42.5,
		FollowProbability:     &prob,
		RiskScore1To5:         &risk,
		RawExpectedMultiplier: &mult,
		MaxOpenSlippageBps:    &slip,
		FinalAction:           "follow",
		FinalSizeMultiplier:   1.0,
		DecisionBasis:         "model",
		CreatedAtMs:           nowMs + 50,
	}}); err != nil {
		t.Fatalf("WriteDecisionLogs failed: %v", err)
	}
	decisions, err := client.ReadDecisionLogsBySubject(ctx, DecisionLogsQuery{
		Mode:          "live",
		TraderAddress: trader,
		FromMs:        nowMs - 1000,
		ToMs:          nowMs + 1000,
		Limit:         10,
	})
	if err != nil || len(decisions) != 1 || decisions[0].DecisionID != decisionID {
		t.Fatalf("ReadDecisionLogsBySubject got=%+v err=%v", decisions, err)
	}

	// 6. trader_fills 去重视图 ReadWhaleFillsPIT + ReadWhaleStatsWindow
	batch, err := client.conn.PrepareBatch(ctx, "INSERT INTO echelonfi.trader_fills (network, trader_address, tid, coin, market_type, side, dir, px, sz, notional_usd, start_position, closed_pnl, fee, crossed, fill_time_ms, ingested_at_ms)")
	if err != nil {
		t.Fatalf("PrepareBatch trader_fills failed: %v", err)
	}
	for _, ing := range []struct {
		fee string
		ms  int64
	}{{fee: "0.05", ms: nowMs}, {fee: "0.04", ms: nowMs + 100}} {
		if appErr := batch.Append(
			"mainnet", trader, uint64(1), coin, "perp", "B", "Open Long",
			decimal.NewFromInt(100), decimal.NewFromInt(1), decimal.NewFromInt(100),
			decimal.Zero, decimal.Zero, decimal.RequireFromString(ing.fee), uint8(1),
			nowMs-200, ing.ms,
		); appErr != nil {
			t.Fatalf("append trader_fill failed: %v", appErr)
		}
	}
	if err = batch.Send(); err != nil {
		t.Fatalf("send trader_fills failed: %v", err)
	}

	fills, err := client.ReadWhaleFillsPIT(ctx, WhaleFillsPITQuery{
		Network:       "mainnet",
		TraderAddress: trader,
		FromMs:        nowMs - 1000,
		CutoffMs:      nowMs,
		Limit:         10,
	})
	if err != nil || len(fills) != 1 || !fills[0].Fee.Equal(decimal.RequireFromString("0.04")) {
		t.Fatalf("ReadWhaleFillsPIT expected 1 deduped fill fee=0.04, got=%+v err=%v", fills, err)
	}
	stats, err := client.ReadWhaleStatsWindow(ctx, "mainnet", trader, nowMs-1000, nowMs)
	if err != nil || stats.FillCount != 1 || stats.TakerCount != 1 || stats.DistinctCoins != 1 {
		t.Fatalf("ReadWhaleStatsWindow got=%+v err=%v", stats, err)
	}
}
