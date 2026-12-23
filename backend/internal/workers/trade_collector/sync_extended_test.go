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
	"echelonfi/pkg/hlsdk"
	"github.com/jackc/pgx/v5"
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
	extCH := &fakeExtendedCH{
		discovered: []ch.DiscoveredTrader{{Address: trader, FillCount: 10, TotalNotionalUSD: decimal.NewFromInt(5000)}},
	}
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
	return ShardLease{}, pgx.ErrNoRows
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
