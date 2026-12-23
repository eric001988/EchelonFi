package trade_collector

import (
	"context"
	"log/slog"
	"sync"
	"testing"

	"echelonfi/internal/model/ch"
	"echelonfi/pkg/hlsdk"
)

type fakeL2Source struct {
	mu             sync.Mutex
	feesByAddr     map[string]hlsdk.UserFeesResponse
	pfByAddr       map[string]hlsdk.PortfolioResponse
	portfolioCalls map[string]int
}

func (f *fakeL2Source) FundingHistoryPaginated(context.Context, string, int64, int64, int) ([]hlsdk.FundingHistoryRecord, error) {
	return nil, nil
}
func (f *fakeL2Source) UserFillsPaginated(context.Context, string, int64, int64, int) ([]hlsdk.UserFill, error) {
	return nil, nil
}
func (f *fakeL2Source) UserFundingPaginated(context.Context, string, int64, int64, int) ([]hlsdk.UserFundingRecord, error) {
	return nil, nil
}
func (f *fakeL2Source) UserNonFundingLedgerUpdatesPaginated(context.Context, string, int64, int64, int) ([]hlsdk.UserLedgerUpdate, error) {
	return nil, nil
}
func (f *fakeL2Source) FetchPositionSnapshot(context.Context, string, string, int64) (ch.TraderPositionSnapshotRow, error) {
	return ch.TraderPositionSnapshotRow{}, nil
}
func (f *fakeL2Source) FetchUserFees(_ context.Context, trader string) (hlsdk.UserFeesResponse, error) {
	return f.feesByAddr[trader], nil
}
func (f *fakeL2Source) FetchPortfolio(_ context.Context, trader string) (hlsdk.PortfolioResponse, error) {
	f.mu.Lock()
	f.portfolioCalls[trader]++
	f.mu.Unlock()
	return f.pfByAddr[trader], nil
}

type fakeL2Registry struct {
	mu      sync.Mutex
	addrs   []string
	results map[string]L2ResultInput
}

func (r *fakeL2Registry) ListSyncTargetTraders(context.Context, string, int32) ([]string, error) {
	return nil, nil
}
func (r *fakeL2Registry) ListCandidatesForL2Check(context.Context, string, int32) ([]string, error) {
	return r.addrs, nil
}
func (r *fakeL2Registry) MarkCandidateL2Result(_ context.Context, _ string, res L2ResultInput) error {
	r.mu.Lock()
	r.results[res.Address] = res
	r.mu.Unlock()
	return nil
}
func (r *fakeL2Registry) UpsertDiscoveredCandidate(context.Context, string, ch.DiscoveredTrader, string) error {
	return nil
}
func (r *fakeL2Registry) BatchUpsertDiscoveredCandidates(context.Context, string, []DiscoveredCandidateInput) (int, error) {
	return 0, nil
}
func (r *fakeL2Registry) MarkCandidateBackfilled(context.Context, string, string, int64, int64, int32) error {
	return nil
}

func makeActiveFees(addRate string, cross, add string, days int) hlsdk.UserFeesResponse {
	vlm := make([]hlsdk.DailyUserVolume, days)
	for i := range days {
		vlm[i] = hlsdk.DailyUserVolume{Date: "2026-12-20", UserCross: cross, UserAdd: add}
	}
	return hlsdk.UserFeesResponse{DailyUserVlm: vlm, UserCrossRate: "0.0004", UserAddRate: addRate}
}

func makePortfolio(eq, vlm, pnl string) hlsdk.PortfolioResponse {
	return hlsdk.PortfolioResponse{
		"perpMonth": {
			AccountValueHistory: []hlsdk.PortfolioPoint{{TimestampMs: 1, Value: eq}, {TimestampMs: 2, Value: eq}},
			PnlHistory:          []hlsdk.PortfolioPoint{{TimestampMs: 1, Value: "0"}, {TimestampMs: 2, Value: pnl}},
			Vlm:                 vlm,
		},
		"perpWeek": {
			AccountValueHistory: []hlsdk.PortfolioPoint{{TimestampMs: 1, Value: eq}, {TimestampMs: 2, Value: eq}},
			PnlHistory:          []hlsdk.PortfolioPoint{{TimestampMs: 1, Value: "0"}, {TimestampMs: 2, Value: pnl}},
			Vlm:                 vlm,
		},
	}
}

func TestRunL2PrefilterOnceShortCircuitAndClassification(t *testing.T) {
	mmAddr := "0x0000000000000000000000000000000000000001"
	zombieAddr := "0x0000000000000000000000000000000000000002"
	noiseAddr := "0x0000000000000000000000000000000000000003"
	koiAddr := "0x0000000000000000000000000000000000000004"
	beaconAddr := "0x0000000000000000000000000000000000000005"

	src := &fakeL2Source{
		feesByAddr: map[string]hlsdk.UserFeesResponse{
			mmAddr:     makeActiveFees("-0.00001", "50000", "50000", 10),
			zombieAddr: makeActiveFees("0.00015", "5000", "0", 2),
			noiseAddr:  makeActiveFees("0.00015", "50000", "0", 8),
			koiAddr:    makeActiveFees("0.00015", "100000", "10000", 10),
			beaconAddr: makeActiveFees("0.00015", "100000", "10000", 10),
		},
		pfByAddr: map[string]hlsdk.PortfolioResponse{
			noiseAddr:  makePortfolio("20000", "500000", "50"),     // 1 bps < 3 bps -> noise
			koiAddr:    makePortfolio("20000", "500000", "15000"),  // +300 bps -> passed
			beaconAddr: makePortfolio("20000", "500000", "-18000"), // -360 bps -> passed (明灯保留进 L3)
		},
		portfolioCalls: map[string]int{},
	}
	reg := &fakeL2Registry{
		addrs:   []string{mmAddr, zombieAddr, noiseAddr, koiAddr, beaconAddr},
		results: map[string]L2ResultInput{},
	}

	w := &Worker{
		cfg:       Config{Network: "mainnet"},
		logger:    slog.Default(),
		extCH:     &fakeExtendedCH{},
		extSource: src,
		traderReg: reg,
	}
	w.tradersCfg = defaultTradersRuntimeConfig()

	sum, err := w.RunL2PrefilterOnce(context.Background())
	if err != nil {
		t.Fatalf("RunL2PrefilterOnce failed: %v", err)
	}
	if sum.Checked != 5 || sum.Passed != 2 || sum.Pruned != 3 || sum.ShortCircuited != 2 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	// 核心断言：做市商与僵尸户必须短路，FetchPortfolio 调用次数为 0。
	if src.portfolioCalls[mmAddr] != 0 || src.portfolioCalls[zombieAddr] != 0 {
		t.Fatalf("expected short-circuit for mm/zombie, got portfolio calls=%v", src.portfolioCalls)
	}
	if reg.results[mmAddr].AntiCheatStatus != "rejected_mm" {
		t.Fatalf("expected mm rejected_mm, got %+v", reg.results[mmAddr])
	}
	if reg.results[noiseAddr].AntiCheatStatus != "rejected_mediocre_noise" {
		t.Fatalf("expected noise rejected_mediocre_noise, got %+v", reg.results[noiseAddr])
	}
	if reg.results[koiAddr].BackfillStatus != "l2_passed" || reg.results[beaconAddr].BackfillStatus != "l2_passed" {
		t.Fatalf("expected koi and beacon l2_passed, got koi=%+v beacon=%+v", reg.results[koiAddr], reg.results[beaconAddr])
	}
}
