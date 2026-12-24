package trade_collector

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/shopspring/decimal"
)

type fakeLeaseStore struct {
	mu              sync.Mutex
	activeHandovers int64
	fence           int64
	clearedDraining []string
	watermarks      map[string]SyncWatermark
	failedMarks     []string
	advancedMarks   []int64
	universe        []UniverseCoin
}

func newFakeLeaseStore() *fakeLeaseStore {
	return &fakeLeaseStore{watermarks: make(map[string]SyncWatermark)}
}

func (s *fakeLeaseStore) ClaimShardLease(_ context.Context, shardID, serviceName string, shardIndex, shardCount int32, network, owner string, _ int32) (ShardLease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fence++
	return ShardLease{
		ShardID:     shardID,
		ServiceName: serviceName,
		ShardIndex:  shardIndex,
		ShardCount:  shardCount,
		Network:     network,
		Owner:       owner,
		FenceToken:  s.fence,
	}, nil
}

func (s *fakeLeaseStore) RenewShardLease(_ context.Context, shardID, owner string, fenceToken int64, _, assignedCoins int32) (ShardLease, error) {
	return ShardLease{ShardID: shardID, Owner: owner, FenceToken: fenceToken, AssignedCoins: assignedCoins}, nil
}

func (s *fakeLeaseStore) ClearShardDrainingOwner(_ context.Context, shardID, drainingOwner string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clearedDraining = append(s.clearedDraining, shardID+":"+drainingOwner)
	return nil
}

func (s *fakeLeaseStore) CountActiveShardHandovers(_ context.Context, _ string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeHandovers, nil
}

func (s *fakeLeaseStore) GetSyncWatermark(_ context.Context, taskType, network, scopeKey string) (SyncWatermark, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	wm, ok := s.watermarks[taskType+"|"+network+"|"+scopeKey]
	return wm, ok, nil
}

func (s *fakeLeaseStore) AdvanceSyncWatermarkMonotonic(_ context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := taskType + "|" + network + "|" + scopeKey
	wm := s.watermarks[k]
	if lastSyncedMs > wm.LastSyncedTimeMs {
		wm.LastSyncedTimeMs = lastSyncedMs
	}
	if earliestMs > 0 && (wm.EarliestCoveredTimeMs == 0 || earliestMs < wm.EarliestCoveredTimeMs) {
		wm.EarliestCoveredTimeMs = earliestMs
	}
	wm.RecordsSyncedTotal += recordsAdded
	wm.Status = "ok"
	s.watermarks[k] = wm
	s.advancedMarks = append(s.advancedMarks, lastSyncedMs)
	return nil
}

func (s *fakeLeaseStore) AdvanceSyncWatermarkWithFlags(_ context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64, isTruncated, reachedGenesis bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := taskType + "|" + network + "|" + scopeKey
	wm := s.watermarks[k]
	if lastSyncedMs > wm.LastSyncedTimeMs {
		wm.LastSyncedTimeMs = lastSyncedMs
	}
	if earliestMs > 0 && (wm.EarliestCoveredTimeMs == 0 || earliestMs < wm.EarliestCoveredTimeMs) {
		wm.EarliestCoveredTimeMs = earliestMs
	}
	wm.RecordsSyncedTotal += recordsAdded
	wm.IsTruncated = wm.IsTruncated || isTruncated
	wm.ReachedGenesis = wm.ReachedGenesis || reachedGenesis
	wm.Status = "ok"
	s.watermarks[k] = wm
	s.advancedMarks = append(s.advancedMarks, lastSyncedMs)
	return nil
}

func (s *fakeLeaseStore) MarkSyncWatermarkFailed(_ context.Context, taskType, network, scopeKey, lastErr string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failedMarks = append(s.failedMarks, taskType+"|"+network+"|"+scopeKey+":"+lastErr)
	return nil
}

func (s *fakeLeaseStore) ListActiveUniverseCoins(_ context.Context, _ string) ([]UniverseCoin, error) {
	return s.universe, nil
}

func (s *fakeLeaseStore) UpsertUniverseCoin(_ context.Context, coin UniverseCoin) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.universe = append(s.universe, coin)
	return nil
}

type fakeCHWriter struct {
	mu          sync.Mutex
	trades      []MarketTrade
	candles     []MarketCandle
	candleBatch []int
}

func (w *fakeCHWriter) WriteMarketTradesSlice(_ context.Context, rows []MarketTrade) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.trades = append(w.trades, rows...)
	return nil
}

func (w *fakeCHWriter) WriteMarketCandles(_ context.Context, rows []MarketCandle) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.candles = append(w.candles, rows...)
	w.candleBatch = append(w.candleBatch, len(rows))
	return nil
}

type fakeMarketSource struct {
	assets  []UniverseCoin
	candles []MarketCandle
	mu      sync.Mutex
	calls   []string
	fn      func(coin, interval string, startMs, endMs int64) []MarketCandle
}

func (s *fakeMarketSource) ResolveAllPerpAssets(_ context.Context, _ string) ([]UniverseCoin, error) {
	return s.assets, nil
}

func (s *fakeMarketSource) CandleSnapshot(_ context.Context, _, coin, interval string, startMs, endMs int64) ([]MarketCandle, error) {
	s.mu.Lock()
	s.calls = append(s.calls, fmt.Sprintf("%s:%s:%d:%d", coin, interval, startMs, endMs))
	fn := s.fn
	s.mu.Unlock()
	if fn != nil {
		return fn(coin, interval, startMs, endMs), nil
	}
	return s.candles, nil
}

func (s *fakeMarketSource) SubscribeTrades(_ context.Context, _ []string, _ func(MarketTrade)) error {
	return nil
}

func (s *fakeMarketSource) UnsubscribeAll(_ context.Context) error { return nil }

func TestStableSharding_CoversAll380NativeAndHIP3Coins(t *testing.T) {
	coins := make([]string, 0, 380)
	for i := range 220 {
		coins = append(coins, fmt.Sprintf("COIN%d", i))
	}
	for i := range 160 {
		coins = append(coins, fmt.Sprintf("xyz:HIP%d", i))
	}
	// 注入重复项验证去重。
	coins = append(coins, "COIN0", "xyz:HIP0")

	const shardCount = 4
	seen := make(map[string]int, 380)
	for idx := range shardCount {
		shard := FilterCoinsForShard("mainnet", coins, idx, shardCount)
		if len(shard) < 60 || len(shard) > 130 {
			t.Fatalf("shard %d unexpectedly skewed: %d coins", idx, len(shard))
		}
		for _, c := range shard {
			seen[c]++
		}
		// 验证稳定性：重复调用结果完全一致。
		if again := FilterCoinsForShard("mainnet", coins, idx, shardCount); len(again) != len(shard) {
			t.Fatalf("unstable sharding result on shard %d", idx)
		}
	}
	if len(seen) != 380 {
		t.Fatalf("expected all 380 unique coins assigned, got %d", len(seen))
	}
	for c, cnt := range seen {
		if cnt != 1 {
			t.Fatalf("coin %s assigned %d times (expected 1)", c, cnt)
		}
	}
}

func TestHandoverStateMachine_FullLifecycleAndFailureGuard(t *testing.T) {
	cfg := DefaultConfig()
	cfg.WarmupDuration = 0
	cfg.OverlapDuration = 0
	cfg.BackfillLookbackMs = 5000

	store := newFakeLeaseStore()
	now := time.UnixMilli(1700000100000)
	store.watermarks[TaskTradesSlice+"|mainnet|shard:0"] = SyncWatermark{LastSyncedTimeMs: 1700000090000}

	// 1. 并发交接上限保护：存在活跃交接时立即返回 ErrHandoverBusy。
	store.activeHandovers = 1
	mgrBusy := NewHandoverManager(cfg, store, func() time.Time { return now })
	if _, err := mgrBusy.AcquireAndHandover(context.Background(), []string{"BTC"}, HandoverCallbacks{}); !errors.Is(err, ErrHandoverBusy) {
		t.Fatalf("expected ErrHandoverBusy, got %v", err)
	}

	// 2. 正常五步交接接管与回补推进水位。
	store.activeHandovers = 0
	mgr := NewHandoverManager(cfg, store, func() time.Time { return now })
	var gotFrom, gotTo int64
	lease, err := mgr.AcquireAndHandover(context.Background(), []string{"BTC", "ETH"}, HandoverCallbacks{
		WarmupSubscribe: func(_ context.Context, _ []string) error { return nil },
		BackfillWindow: func(_ context.Context, fromMs, toMs int64) (int64, int64, error) {
			gotFrom, gotTo = fromMs, toMs
			return 1700000098000, 12, nil
		},
	})
	if err != nil {
		t.Fatalf("AcquireAndHandover failed: %v", err)
	}
	if lease.FenceToken != 1 || mgr.Phase() != HandoverActive {
		t.Fatalf("unexpected lease=%+v phase=%s", lease, mgr.Phase())
	}
	if gotFrom != 1700000085000 || gotTo != 1700000100000 {
		t.Fatalf("expected narrow backfill window [1700000085000, 1700000100000], got [%d, %d]", gotFrom, gotTo)
	}
	if store.watermarks[TaskTradesSlice+"|mainnet|shard:0"].LastSyncedTimeMs != 1700000098000 {
		t.Fatalf("expected watermark advanced to 1700000098000")
	}

	// 3. 末次 CH 刷盘失败时严禁推进水位且不得清除 draining_owner。
	flushErr := errors.New("ch flush failed")
	beforeMarks := len(store.advancedMarks)
	if drainErr := mgr.DrainHandover(context.Background(), HandoverCallbacks{
		StopSubscribe: func(_ context.Context) error { return nil },
		FinalFlush:    func(_ context.Context) (int64, int64, error) { return 1700000110000, 5, flushErr },
	}); !errors.Is(drainErr, flushErr) {
		t.Fatalf("expected wrapped flushErr, got %v", drainErr)
	}
	if len(store.advancedMarks) != beforeMarks {
		t.Fatalf("must NOT advance watermark when final flush fails")
	}
	if len(store.clearedDraining) != 0 {
		t.Fatalf("must NOT clear draining owner when final flush fails")
	}
	if len(store.failedMarks) != 1 {
		t.Fatalf("expected MarkSyncWatermarkFailed called once, got %d", len(store.failedMarks))
	}

	// 4. 末次刷盘成功后推进水位并清除 draining_owner。
	if drainErr := mgr.DrainHandover(context.Background(), HandoverCallbacks{
		StopSubscribe: func(_ context.Context) error { return nil },
		FinalFlush:    func(_ context.Context) (int64, int64, error) { return 1700000120000, 3, nil },
	}); drainErr != nil {
		t.Fatalf("DrainHandover success path failed: %v", drainErr)
	}
	if store.watermarks[TaskTradesSlice+"|mainnet|shard:0"].LastSyncedTimeMs != 1700000120000 {
		t.Fatalf("expected watermark advanced after successful final flush")
	}
	if len(store.clearedDraining) != 1 {
		t.Fatalf("expected draining owner cleared after drain")
	}
}

func TestParseWSTradesAndClosedCandles(t *testing.T) {
	raw := json.RawMessage(`[
		{"coin":"xyz:NVDA","side":"B","px":"120.5","sz":"2.5","time":1700000001000,"hash":"0xabc","tid":101,"users":["0xAAA","0xBBB"]},
		{"coin":"kPEPE","side":"A","px":"0.01","sz":"1000","time":1700000002000,"hash":"0xdef","tid":102,"users":["0xCCC","0xDDD"]}
	]`)
	trades, err := ParseWSTrades("mainnet", raw, 1700000003000, false)
	if err != nil {
		t.Fatalf("ParseWSTrades failed: %v", err)
	}
	if len(trades) != 2 {
		t.Fatalf("expected 2 trades, got %d", len(trades))
	}
	// Buy 侧：buyer=taker, seller=maker，保留原生大小写 coin。
	if trades[0].Coin != "xyz:NVDA" || trades[0].TakerAddress != "0xaaa" || trades[0].MakerAddress != "0xbbb" {
		t.Fatalf("unexpected buy trade normalization: %+v", trades[0])
	}
	if !trades[0].NotionalUSD.Equal(decimal.RequireFromString("301.25")) {
		t.Fatalf("unexpected notional: %s", trades[0].NotionalUSD)
	}
	// Sell 侧：seller=taker, buyer=maker。
	if trades[1].TakerAddress != "0xddd" || trades[1].MakerAddress != "0xccc" {
		t.Fatalf("unexpected sell trade normalization: %+v", trades[1])
	}

	closed := FilterClosedCandles([]MarketCandle{
		{Coin: "BTC", Interval: "15m", OpenTimeMs: 1000, CloseTimeMs: 2000},
		{Coin: "BTC", Interval: "15m", OpenTimeMs: 2000, CloseTimeMs: 3000},
	}, 2500)
	if len(closed) != 1 || closed[0].CloseTimeMs != 2000 || closed[0].IsClosed != 1 {
		t.Fatalf("expected only closed candle retained, got %+v", closed)
	}
}

func TestWorker_SyncClosedCandles(t *testing.T) {
	store := newFakeLeaseStore()
	chW := &fakeCHWriter{}
	src := &fakeMarketSource{
		assets: []UniverseCoin{{Network: "mainnet", Coin: "BTC", IsActive: true}},
		candles: []MarketCandle{
			{Network: "mainnet", Coin: "BTC", Interval: "15m", OpenTimeMs: 1000, CloseTimeMs: 2000, Open: decimal.NewFromInt(100), Close: decimal.NewFromInt(101)},
			{Network: "mainnet", Coin: "BTC", Interval: "15m", OpenTimeMs: 2000, CloseTimeMs: 9999, Open: decimal.NewFromInt(101), Close: decimal.NewFromInt(102)},
		},
	}
	cfg := DefaultConfig()
	cfg.ShardCount = 1
	cfg.ShardIndex = 0
	cfg.CandleIntervals = []string{"15m"}

	w, err := New(cfg, Deps{
		LeaseStore:   store,
		CHWriter:     chW,
		MarketSource: src,
		Clock:        func() time.Time { return time.UnixMilli(5000) },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.coins = []string{"BTC"}
	if err = w.SyncClosedCandlesOnce(context.Background()); err != nil {
		t.Fatalf("SyncClosedCandlesOnce failed: %v", err)
	}
	if len(chW.candles) != 1 || chW.candles[0].CloseTimeMs != 2000 {
		t.Fatalf("expected 1 closed candle flushed, got %+v", chW.candles)
	}
	wm := store.watermarks[TaskCandles+"|mainnet|BTC:15m"]
	if wm.LastSyncedTimeMs != 2000 {
		t.Fatalf("expected candle watermark advanced to 2000, got %+v", wm)
	}
}

func TestWorker_ChunkedFlushSkipSyncedAndHistoricalBackfill(t *testing.T) {
	const durMs int64 = 15 * 60 * 1000
	nowMs := int64(1766000000000)
	latestClosedEnd := (nowMs / durMs) * durMs

	store := newFakeLeaseStore()
	// ETH:15m 已追平最新已收盘根，增量循环应跳过。
	store.watermarks[TaskCandles+"|mainnet|ETH:15m"] = SyncWatermark{
		LastSyncedTimeMs:      latestClosedEnd,
		EarliestCoveredTimeMs: latestClosedEnd - 100*24*60*60*1000,
	}

	chW := &fakeCHWriter{}
	src := &fakeMarketSource{
		fn: func(coin, interval string, startMs, _ int64) []MarketCandle {
			rows := make([]MarketCandle, 0, 5)
			for i := range 5 {
				openMs := startMs + int64(i)*durMs
				rows = append(rows, MarketCandle{
					Network:     "mainnet",
					Coin:        coin,
					Interval:    interval,
					OpenTimeMs:  openMs,
					CloseTimeMs: openMs + durMs,
					Open:        decimal.NewFromInt(100),
					Close:       decimal.NewFromInt(101),
				})
			}
			return rows
		},
	}

	cfg := DefaultConfig()
	cfg.ShardCount = 1
	cfg.CandleIntervals = []string{"15m"}
	cfg.CandleConcurrency = 2
	cfg.CandleWriteBatchRows = 2
	cfg.HistoryBackfillDays = 30
	cfg.HistoryBackfillCoinsPerCycle = 1

	w, err := New(cfg, Deps{
		LeaseStore:   store,
		CHWriter:     chW,
		MarketSource: src,
		Clock:        func() time.Time { return time.UnixMilli(nowMs) },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.coins = []string{"BTC", "ETH"}

	if err = w.SyncClosedCandlesOnce(context.Background()); err != nil {
		t.Fatalf("SyncClosedCandlesOnce failed: %v", err)
	}
	for _, b := range chW.candleBatch {
		if b > 2 {
			t.Fatalf("expected every CH write batch <= 2 rows, got %v", chW.candleBatch)
		}
	}
	if len(chW.candleBatch) < 3 {
		t.Fatalf("expected chunked writes, got batches=%v", chW.candleBatch)
	}

	// 验证 BTC 增量 + 历史回补均被执行且 EarliestCoveredTimeMs 已向左推进。
	btcWM := store.watermarks[TaskCandles+"|mainnet|BTC:15m"]
	if btcWM.EarliestCoveredTimeMs == 0 || btcWM.EarliestCoveredTimeMs >= latestClosedEnd-durMs {
		t.Fatalf("expected BTC earliest watermark moved left by backfill, got %+v", btcWM)
	}
	// ETH 已达增量水位与历史深度目标，不应发起任何请求。
	for _, call := range src.calls {
		if len(call) >= 3 && call[:3] == "ETH" {
			t.Fatalf("expected synced ETH skipped, but saw call %s", call)
		}
	}
}

type fakeRuntimeConfigStore struct {
	mu   sync.Mutex
	data []byte
}

func (f *fakeRuntimeConfigStore) GetActiveRuntimeConfigJSON(_ context.Context, _ string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.data, nil
}

func TestWorker_ReloadRuntimeConfigFromDB(t *testing.T) {
	rcStore := &fakeRuntimeConfigStore{
		data: []byte(`{"candle_concurrency":12,"candle_write_batch_rows":150,"history_backfill_days":45,"history_backfill_coins_per_cycle":5,"fallback_candle_sources":["okx_swap"],"fallback_max_diff_pct":0.02}`),
	}
	w, err := New(DefaultConfig(), Deps{
		LeaseStore:     newFakeLeaseStore(),
		RuntimeConfigs: rcStore,
		CHWriter:       &fakeCHWriter{},
		MarketSource:   &fakeMarketSource{},
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.reloadRuntimeConfig(context.Background())
	snap := w.candleRuntimeSnapshot()
	if snap.CandleConcurrency != 12 || snap.CandleWriteBatchRows != 150 || snap.HistoryBackfillDays != 45 || snap.HistoryBackfillCoinsPerCycle != 5 {
		t.Fatalf("unexpected hot reloaded config: %+v", snap)
	}
	if len(snap.FallbackCandles.EnabledChannels) != 1 || snap.FallbackCandles.EnabledChannels[0] != "okx_swap" {
		t.Fatalf("expected fallback channels hot reloaded to [okx_swap], got %v", snap.FallbackCandles.EnabledChannels)
	}
}

func TestWorker_ShutdownCancelDoesNotMarkWatermarkFailed(t *testing.T) {
	store := newFakeLeaseStore()
	w, err := New(DefaultConfig(), Deps{
		LeaseStore:   store,
		CHWriter:     &fakeCHWriter{},
		MarketSource: &fakeMarketSource{},
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}

	// 1. 错误本身包含 context.Canceled：绝不记红条。
	w.markWatermarkFailed(context.Background(), TaskCandles, "BTC:15m", fmt.Errorf("fetch aborted: %w", context.Canceled))
	// 2. ctx 已因停机取消：绝不记红条。
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	w.markWatermarkFailed(cancelledCtx, TaskTraderFills, "0xabc", errors.New("partial io error"))
	if len(store.failedMarks) != 0 {
		t.Fatalf("expected 0 failed marks on shutdown cancel, got %v", store.failedMarks)
	}

	// 3. 真实非取消错误：照常记失败。
	w.markWatermarkFailed(context.Background(), TaskCandles, "ETH:15m", errors.New("upstream 502"))
	if len(store.failedMarks) != 1 || store.failedMarks[0] != TaskCandles+"|mainnet|ETH:15m:upstream 502" {
		t.Fatalf("expected real error recorded once, got %v", store.failedMarks)
	}
}
