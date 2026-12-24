package trade_collector

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
)

type fakeExtendedCH struct {
	mu         sync.Mutex
	fundings   []ch.FundingRateRow
	fills      []ch.TraderFillRow
	trFundings []ch.TraderFundingPaymentRow
	ledgers    []ch.TraderLedgerUpdateRow
	snapshots  []ch.TraderPositionSnapshotRow
	discovered []ch.DiscoveredTrader
	recentAddr []string
}

func (f *fakeExtendedCH) WriteFundingRates(_ context.Context, rows []ch.FundingRateRow) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fundings = append(f.fundings, rows...)
	return nil
}

func (f *fakeExtendedCH) WriteTraderFills(_ context.Context, rows []ch.TraderFillRow) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fills = append(f.fills, rows...)
	return nil
}

func (f *fakeExtendedCH) WriteTraderFundingPayments(_ context.Context, rows []ch.TraderFundingPaymentRow) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.trFundings = append(f.trFundings, rows...)
	return nil
}

func (f *fakeExtendedCH) WriteTraderLedgerUpdates(_ context.Context, rows []ch.TraderLedgerUpdateRow) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ledgers = append(f.ledgers, rows...)
	return nil
}

func (f *fakeExtendedCH) WriteTraderPositionSnapshots(_ context.Context, rows []ch.TraderPositionSnapshotRow) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.snapshots = append(f.snapshots, rows...)
	return nil
}

func (f *fakeExtendedCH) DiscoverActiveTradersFromSlice(_ context.Context, _ string, _ int64, _, _ int) ([]ch.DiscoveredTrader, error) {
	return f.discovered, nil
}

func (f *fakeExtendedCH) ListRecentTraderFillAddresses(_ context.Context, _ string, _ int) ([]string, error) {
	return f.recentAddr, nil
}

type fakeTraderRegistry struct {
	mu         sync.Mutex
	targets    []string
	upserted   []string
	backfilled []string
}

func (r *fakeTraderRegistry) ListSyncTargetTraders(_ context.Context, _ string, _ int32) ([]string, error) {
	return r.targets, nil
}

func (r *fakeTraderRegistry) ListCandidatesForL2Check(_ context.Context, _ string, _ int32) ([]string, error) {
	return nil, nil
}

func (r *fakeTraderRegistry) MarkCandidateL2Result(_ context.Context, _ string, _ L2ResultInput) error {
	return nil
}

func (r *fakeTraderRegistry) UpsertDiscoveredCandidate(_ context.Context, _ string, cand ch.DiscoveredTrader, _ string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.upserted = append(r.upserted, cand.Address)
	return nil
}

func (r *fakeTraderRegistry) BatchUpsertDiscoveredCandidates(_ context.Context, _ string, cands []DiscoveredCandidateInput) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range cands {
		r.upserted = append(r.upserted, c.Address)
	}
	return len(cands), nil
}

func (r *fakeTraderRegistry) MarkCandidateBackfilled(_ context.Context, _, address string, _, _ int64, _ int32) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.backfilled = append(r.backfilled, address)
	return nil
}

type fakeExtendedSource struct{}

func (s *fakeExtendedSource) FundingHistoryPaginated(_ context.Context, coin string, startMs, _ int64, _ int) ([]hlsdk.FundingHistoryRecord, error) {
	return []hlsdk.FundingHistoryRecord{
		{Coin: coin, FundingRate: "0.00001", Premium: "-0.0002", Time: startMs + 3600_000},
	}, nil
}

func (s *fakeExtendedSource) UserFillsPaginated(_ context.Context, _ string, startMs, _ int64, _ int) ([]hlsdk.UserFill, error) {
	return []hlsdk.UserFill{
		{Coin: "BTC", Px: "100000", Sz: "0.1", Side: "B", Time: startMs + 1000, StartPosition: "0", Dir: "Open Long", ClosedPnl: "0", Fee: "1.0", TID: 7, OID: 8, Crossed: true},
	}, nil
}

func (s *fakeExtendedSource) UserFundingPaginated(_ context.Context, _ string, startMs, _ int64, _ int) ([]hlsdk.UserFundingRecord, error) {
	return []hlsdk.UserFundingRecord{
		{Time: startMs + 3600_000, Delta: hlsdk.UserFundingDelta{Coin: "BTC", USDC: "2.5", Szi: "0.1", FundingRate: "0.00001", NSamples: 24}},
	}, nil
}

func (s *fakeExtendedSource) UserNonFundingLedgerUpdatesPaginated(_ context.Context, _ string, startMs, _ int64, _ int) ([]hlsdk.UserLedgerUpdate, error) {
	return []hlsdk.UserLedgerUpdate{
		{Time: startMs + 2000, Hash: "0xabc", Delta: json.RawMessage(`{"type":"deposit","usdc":"500"}`)},
	}, nil
}

func (s *fakeExtendedSource) FetchPositionSnapshot(_ context.Context, network, trader string, nowMs int64) (ch.TraderPositionSnapshotRow, error) {
	return ch.TraderPositionSnapshotRow{
		Network:               network,
		TraderAddress:         trader,
		SnapshotTimeMs:        nowMs,
		IngestedAtMs:          nowMs,
		AccountValue:          decimal.NewFromInt(1000),
		EffectiveAccountValue: decimal.NewFromInt(1000),
		PositionsJSON:         "[]",
	}, nil
}

func (s *fakeExtendedSource) FetchUserFees(_ context.Context, _ string) (hlsdk.UserFeesResponse, error) {
	return hlsdk.UserFeesResponse{}, nil
}

func (s *fakeExtendedSource) FetchPortfolio(_ context.Context, _ string) (hlsdk.PortfolioResponse, error) {
	return hlsdk.PortfolioResponse{}, nil
}

func TestWorker_FundingAndTraderFourTableSync(t *testing.T) {
	const trader = "0x1111111111111111111111111111111111111111"
	store := newFakeLeaseStore()
	now := time.UnixMilli(1766365200000)
	// 预置既有 fills 水位以验证四表增量同步全链路（首次回补早退由专项用例覆盖）。
	store.watermarks[TaskTraderFills+"|mainnet|"+trader] = SyncWatermark{
		TaskType:         TaskTraderFills,
		Network:          "mainnet",
		ScopeKey:         trader,
		LastSyncedTimeMs: now.UnixMilli() - 120_000,
	}
	extCH := &fakeExtendedCH{
		discovered: []ch.DiscoveredTrader{{Address: trader, FillCount: 10, TotalNotionalUSD: decimal.NewFromInt(5000)}},
	}
	reg := &fakeTraderRegistry{targets: []string{trader}}

	w, err := New(DefaultConfig(), Deps{
		LeaseStore:     store,
		CHWriter:       &fakeCHWriter{},
		ExtendedCH:     extCH,
		TraderRegistry: reg,
		MarketSource:   &fakeMarketSource{},
		ExtendedSource: &fakeExtendedSource{},
		Clock:          func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.coins = []string{"BTC", "ETH"}

	if err = w.SyncFundingRatesOnce(context.Background()); err != nil {
		t.Fatalf("SyncFundingRatesOnce failed: %v", err)
	}
	if len(extCH.fundings) != 2 {
		t.Fatalf("expected 2 funding rows, got %d", len(extCH.fundings))
	}

	if err = w.SyncTradersOnce(context.Background()); err != nil {
		t.Fatalf("SyncTradersOnce failed: %v", err)
	}
	if len(reg.upserted) != 1 || len(reg.backfilled) != 1 {
		t.Fatalf("expected 1 discovered and 1 backfilled, got upserted=%v backfilled=%v", reg.upserted, reg.backfilled)
	}
	if len(extCH.fills) != 1 || len(extCH.trFundings) != 1 || len(extCH.ledgers) != 1 || len(extCH.snapshots) != 1 {
		t.Fatalf("expected 1 row in each of 4 trader tables, got fills=%d fundings=%d ledgers=%d snaps=%d",
			len(extCH.fills), len(extCH.trFundings), len(extCH.ledgers), len(extCH.snapshots))
	}
	if _, ok := store.watermarks[TaskFunding+"|mainnet|BTC"]; !ok {
		t.Fatalf("expected hl_funding watermark written")
	}
	if _, ok := store.watermarks[TaskPositionSnapshots+"|mainnet|"+trader]; !ok {
		t.Fatalf("expected hl_position_snapshots watermark written")
	}

	// 验证热配置关闭后跳过同步。
	w.fundingCfg.Enabled = false
	beforeF := len(extCH.fundings)
	if err = w.SyncFundingRatesOnce(context.Background()); err != nil {
		t.Fatalf("disabled SyncFundingRatesOnce: %v", err)
	}
	if len(extCH.fundings) != beforeF {
		t.Fatalf("expected funding sync skipped when disabled")
	}
}

type failingExtendedCH struct {
	fakeExtendedCH
	err error
}

func (f *failingExtendedCH) WriteFundingRates(_ context.Context, _ []ch.FundingRateRow) error {
	return f.err
}

func (f *failingExtendedCH) WriteTraderFills(_ context.Context, _ []ch.TraderFillRow) error {
	return f.err
}

func (f *failingExtendedCH) WriteTraderFundingPayments(_ context.Context, _ []ch.TraderFundingPaymentRow) error {
	return f.err
}

func (f *failingExtendedCH) WriteTraderLedgerUpdates(_ context.Context, _ []ch.TraderLedgerUpdateRow) error {
	return f.err
}

func (f *failingExtendedCH) WriteTraderPositionSnapshots(_ context.Context, _ []ch.TraderPositionSnapshotRow) error {
	return f.err
}

func TestWorker_WriteFailureCountsFlushErrorsAndMarksFundingFailed(t *testing.T) {
	const trader = "0x2222222222222222222222222222222222222222"
	store := newFakeLeaseStore()
	writeErr := errors.New("code: 241 memory limit")
	extCH := &failingExtendedCH{err: writeErr}
	reg := &fakeTraderRegistry{targets: []string{trader}}
	now := time.UnixMilli(1766365200000)

	w, err := New(DefaultConfig(), Deps{
		LeaseStore:     store,
		CHWriter:       &fakeCHWriter{},
		ExtendedCH:     extCH,
		TraderRegistry: reg,
		MarketSource:   &fakeMarketSource{},
		ExtendedSource: &fakeExtendedSource{},
		Clock:          func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.coins = []string{"BTC", "ETH"}

	if err = w.SyncFundingRatesOnce(context.Background()); !errors.Is(err, writeErr) {
		t.Fatalf("expected funding write error, got %v", err)
	}
	if len(store.failedMarks) == 0 || len(store.advancedMarks) != 0 {
		t.Fatalf("expected funding failed marks without advancing watermark, failed=%v advanced=%v", store.failedMarks, store.advancedMarks)
	}
	beforeErrs := w.metrics.FlushErrors.Load()
	if err = w.SyncTradersOnce(context.Background()); err != nil {
		t.Fatalf("SyncTradersOnce unexpected err: %v", err)
	}
	if got := w.metrics.FlushErrors.Load() - beforeErrs; got != 4 {
		t.Fatalf("expected 4 FlushErrors incremented for 4 trader tables, got %d", got)
	}
}

type lostLeaseStore struct {
	*fakeLeaseStore
}

func (s *lostLeaseStore) RenewShardLease(_ context.Context, _, _ string, _ int64, _, _ int32) (ShardLease, error) {
	return ShardLease{}, pg.ErrNotFound
}

func TestWorker_RenewLeaseNotFoundDrainsImmediately(t *testing.T) {
	cfg := DefaultConfig()
	cfg.ShardCount = 1
	cfg.WarmupDuration = 0
	cfg.OverlapDuration = 0
	cfg.RenewInterval = 15 * time.Millisecond
	cfg.CandleSyncInterval = time.Hour
	cfg.DrainTimeout = time.Second

	store := &lostLeaseStore{fakeLeaseStore: newFakeLeaseStore()}
	w, err := New(cfg, Deps{
		LeaseStore:   store,
		CHWriter:     &fakeCHWriter{},
		MarketSource: &fakeMarketSource{assets: []UniverseCoin{{Network: "mainnet", Coin: "BTC", IsActive: true}}},
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err = w.Run(ctx); err != nil {
		t.Fatalf("expected graceful drain on lease loss, got %v", err)
	}
	if ctx.Err() != nil {
		t.Fatalf("expected worker to drain before context deadline")
	}
}

type countingExtendedSource struct {
	fakeExtendedSource
	fills         []hlsdk.UserFill
	fundingCalls  int
	ledgerCalls   int
	snapshotCalls int
	fundHistCalls []int64
}

func (s *countingExtendedSource) UserFillsPaginated(_ context.Context, _ string, _, _ int64, _ int) ([]hlsdk.UserFill, error) {
	return s.fills, nil
}

func (s *countingExtendedSource) UserFundingPaginated(_ context.Context, _ string, startMs, _ int64, _ int) ([]hlsdk.UserFundingRecord, error) {
	s.fundingCalls++
	return s.fakeExtendedSource.UserFundingPaginated(context.Background(), "", startMs, 0, 0)
}

func (s *countingExtendedSource) UserNonFundingLedgerUpdatesPaginated(_ context.Context, _ string, startMs, _ int64, _ int) ([]hlsdk.UserLedgerUpdate, error) {
	s.ledgerCalls++
	return s.fakeExtendedSource.UserNonFundingLedgerUpdatesPaginated(context.Background(), "", startMs, 0, 0)
}

func (s *countingExtendedSource) FetchPositionSnapshot(_ context.Context, network, trader string, nowMs int64) (ch.TraderPositionSnapshotRow, error) {
	s.snapshotCalls++
	return s.fakeExtendedSource.FetchPositionSnapshot(context.Background(), network, trader, nowMs)
}

func (s *countingExtendedSource) FundingHistoryPaginated(_ context.Context, coin string, startMs, endMs int64, _ int) ([]hlsdk.FundingHistoryRecord, error) {
	s.fundHistCalls = append(s.fundHistCalls, startMs, endMs)
	return nil, nil
}

func TestWorker_InitialBackfillEarlyExitAndIncrementalBypass(t *testing.T) {
	const trader = "0x3333333333333333333333333333333333333333"
	now := time.UnixMilli(1766365200000)
	nowMs := now.UnixMilli()

	// 1. 首次回补近 7 天仅 3 笔成交（< 20）：必须早退，跳过资金费/账本/持仓快照。
	store := newFakeLeaseStore()
	src := &countingExtendedSource{
		fills: []hlsdk.UserFill{
			{Coin: "BTC", Px: "100000", Sz: "0.01", Side: "B", Time: nowMs - 1000, TID: 1},
			{Coin: "BTC", Px: "100000", Sz: "0.01", Side: "A", Time: nowMs - 2000, TID: 2},
			{Coin: "BTC", Px: "100000", Sz: "0.01", Side: "B", Time: nowMs - 3000, TID: 3},
		},
	}
	w, err := New(DefaultConfig(), Deps{
		LeaseStore:     store,
		CHWriter:       &fakeCHWriter{},
		ExtendedCH:     &fakeExtendedCH{},
		TraderRegistry: &fakeTraderRegistry{targets: []string{trader}},
		MarketSource:   &fakeMarketSource{},
		ExtendedSource: src,
		Clock:          func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}

	if err = w.SyncTradersOnce(context.Background()); err != nil {
		t.Fatalf("SyncTradersOnce initial: %v", err)
	}
	if src.fundingCalls != 0 || src.ledgerCalls != 0 || src.snapshotCalls != 0 {
		t.Fatalf("expected early exit skipping funding/ledger/snapshot, got funding=%d ledger=%d snap=%d",
			src.fundingCalls, src.ledgerCalls, src.snapshotCalls)
	}

	// 2. 再次同步属于增量同步（已有 LastSyncedTimeMs）：绝不早退。
	if err = w.SyncTradersOnce(context.Background()); err != nil {
		t.Fatalf("SyncTradersOnce incremental: %v", err)
	}
	if src.fundingCalls != 1 || src.ledgerCalls != 1 || src.snapshotCalls != 1 {
		t.Fatalf("expected incremental sync NOT early-exited, got funding=%d ledger=%d snap=%d",
			src.fundingCalls, src.ledgerCalls, src.snapshotCalls)
	}
}

func TestWorker_Funding180dBackwardBackfill(t *testing.T) {
	now := time.UnixMilli(1766365200000)
	nowMs := now.UnixMilli()
	const hourMs int64 = 60 * 60 * 1000
	latestHourMs := (nowMs / hourMs) * hourMs

	store := newFakeLeaseStore()
	// 模拟已追平最新整点，但仅覆盖了最近 90 天。
	store.watermarks[TaskFunding+"|mainnet|BTC"] = SyncWatermark{
		TaskType:              TaskFunding,
		Network:               "mainnet",
		ScopeKey:              "BTC",
		LastSyncedTimeMs:      latestHourMs,
		EarliestCoveredTimeMs: nowMs - 90*24*hourMs,
	}
	src := &countingExtendedSource{}
	w, err := New(DefaultConfig(), Deps{
		LeaseStore:     store,
		CHWriter:       &fakeCHWriter{},
		ExtendedCH:     &fakeExtendedCH{},
		MarketSource:   &fakeMarketSource{},
		ExtendedSource: src,
		Clock:          func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.coins = []string{"BTC"}
	w.fundingCfg.BackfillDays = 180

	if err = w.SyncFundingRatesOnce(context.Background()); err != nil {
		t.Fatalf("SyncFundingRatesOnce backward backfill: %v", err)
	}
	if len(src.fundHistCalls) != 2 {
		t.Fatalf("expected 1 backward backfill funding chunk call, got %v", src.fundHistCalls)
	}
	gotFrom, gotTo := src.fundHistCalls[0], src.fundHistCalls[1]
	wantTo := nowMs - 90*24*hourMs
	wantFrom := wantTo - 30*24*hourMs
	if gotFrom != wantFrom || gotTo != wantTo {
		t.Fatalf("unexpected backward window: got [%d, %d], want [%d, %d]", gotFrom, gotTo, wantFrom, wantTo)
	}
	if !store.watermarks[TaskFunding+"|mainnet|BTC"].ReachedGenesis {
		t.Fatalf("expected empty backward backfill to mark ReachedGenesis")
	}
}

type histSplitMarketSource struct {
	fakeMarketSource
	histCalls int
	liveCalls int
}

func (s *histSplitMarketSource) CandleSnapshotHistorical(_ context.Context, _, coin, interval string, startMs, endMs int64) ([]MarketCandle, error) {
	s.histCalls++
	return s.fakeMarketSource.CandleSnapshot(context.Background(), "mainnet", coin, interval, startMs, endMs)
}

func (s *histSplitMarketSource) CandleSnapshot(_ context.Context, network, coin, interval string, startMs, endMs int64) ([]MarketCandle, error) {
	s.liveCalls++
	return s.fakeMarketSource.CandleSnapshot(context.Background(), network, coin, interval, startMs, endMs)
}

func TestWorker_CandleHistoricalVsLiveRouting(t *testing.T) {
	now := time.UnixMilli(1766365200000)
	src := &histSplitMarketSource{}
	w, err := New(DefaultConfig(), Deps{
		LeaseStore:   newFakeLeaseStore(),
		CHWriter:     &fakeCHWriter{},
		MarketSource: src,
		Clock:        func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}

	tasks := []candleTask{
		{coin: "BTC", interval: "1h", scopeKey: "BTC:1h", fromMs: now.UnixMilli() - 3600_000, toMs: now.UnixMilli(), backfill: false},
		{coin: "BTC", interval: "1h", scopeKey: "BTC:1h", fromMs: now.UnixMilli() - 7200_000, toMs: now.UnixMilli() - 3600_000, backfill: true},
	}
	if err = w.executeCandleTasks(context.Background(), tasks, now.UnixMilli(), w.candleRuntimeSnapshot()); err != nil {
		t.Fatalf("executeCandleTasks: %v", err)
	}
	if src.liveCalls != 1 || src.histCalls != 1 {
		t.Fatalf("expected 1 live and 1 historical routed call, got live=%d hist=%d", src.liveCalls, src.histCalls)
	}
}

type orderedCandleSource struct {
	fakeMarketSource
	mu    sync.Mutex
	calls []string
}

func (s *orderedCandleSource) CandleSnapshot(_ context.Context, _, coin, interval string, _, _ int64) ([]MarketCandle, error) {
	s.mu.Lock()
	s.calls = append(s.calls, coin+":"+interval)
	s.mu.Unlock()
	return nil, nil
}

func TestWorker_FailedCandlesPrioritizedAndRespectBackoff(t *testing.T) {
	now := time.UnixMilli(1766365200000)
	nowMs := now.UnixMilli()
	store := newFakeLeaseStore()
	// AAA 为正常待拉取；BBB 为已到期失败（应插队到最前面）；CCC 为仍在退避期内的失败（应跳过）。
	store.watermarks[TaskCandles+"|mainnet|BBB:1h"] = SyncWatermark{
		TaskType:         TaskCandles,
		Network:          "mainnet",
		ScopeKey:         "BBB:1h",
		LastSyncedTimeMs: nowMs,
		Status:           "failed",
		NextRetryAt:      now.Add(-time.Minute),
	}
	store.watermarks[TaskCandles+"|mainnet|CCC:1h"] = SyncWatermark{
		TaskType:         TaskCandles,
		Network:          "mainnet",
		ScopeKey:         "CCC:1h",
		LastSyncedTimeMs: nowMs,
		Status:           "failed",
		NextRetryAt:      now.Add(5 * time.Minute),
	}

	src := &orderedCandleSource{}
	cfg := DefaultConfig()
	cfg.CandleIntervals = []string{"1h"}
	cfg.CandleConcurrency = 1
	cfg.HistoryBackfillDays = 0
	cfg.HistoryBackfillCoinsPerCycle = 0

	w, err := New(cfg, Deps{
		LeaseStore:   store,
		CHWriter:     &fakeCHWriter{},
		MarketSource: src,
		Clock:        func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.coins = []string{"AAA", "BBB", "CCC"}

	if err = w.SyncClosedCandlesOnce(context.Background()); err != nil {
		t.Fatalf("SyncClosedCandlesOnce: %v", err)
	}
	if len(src.calls) != 2 || src.calls[0] != "BBB:1h" || src.calls[1] != "AAA:1h" {
		t.Fatalf("expected failed BBB:1h prioritized before AAA:1h and CCC:1h skipped, got %v", src.calls)
	}
}

type orderedFundingSource struct {
	fakeExtendedSource
	mu    sync.Mutex
	coins []string
}

func (s *orderedFundingSource) FundingHistoryPaginated(_ context.Context, coin string, startMs, _ int64, _ int) ([]hlsdk.FundingHistoryRecord, error) {
	s.mu.Lock()
	s.coins = append(s.coins, coin)
	s.mu.Unlock()
	return []hlsdk.FundingHistoryRecord{
		{Coin: coin, FundingRate: "0.00001", Premium: "-0.0002", Time: startMs + 3600_000},
	}, nil
}

func TestWorker_FailedFundingPrioritizedEvenAtLatestHour(t *testing.T) {
	now := time.UnixMilli(1766365200000)
	nowMs := now.UnixMilli()
	store := newFakeLeaseStore()
	// ETH 已追平最新整点但状态为 failed 且退避已到期，必须插队优先重试并洗白为 ok。
	store.watermarks[TaskFunding+"|mainnet|ETH"] = SyncWatermark{
		TaskType:         TaskFunding,
		Network:          "mainnet",
		ScopeKey:         "ETH",
		LastSyncedTimeMs: nowMs,
		Status:           "failed",
		NextRetryAt:      now.Add(-time.Minute),
	}

	src := &orderedFundingSource{}
	w, err := New(DefaultConfig(), Deps{
		LeaseStore:     store,
		CHWriter:       &fakeCHWriter{},
		ExtendedCH:     &fakeExtendedCH{},
		MarketSource:   &fakeMarketSource{},
		ExtendedSource: src,
		Clock:          func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	w.coins = []string{"BTC", "ETH"}
	w.fundingCfg.CoinsPerCycle = 1
	w.fundingCfg.Concurrency = 1

	if err = w.SyncFundingRatesOnce(context.Background()); err != nil {
		t.Fatalf("SyncFundingRatesOnce: %v", err)
	}
	if len(src.coins) != 1 || src.coins[0] != "ETH" {
		t.Fatalf("expected failed ETH prioritized over BTC, got %v", src.coins)
	}
	if store.watermarks[TaskFunding+"|mainnet|ETH"].Status != "ok" {
		t.Fatalf("expected ETH watermark cleared to ok, got %s", store.watermarks[TaskFunding+"|mainnet|ETH"].Status)
	}
}
