package whale_ingest

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"testing"
	"time"

	"echelonfi/internal/model/envelope"
	"echelonfi/pkg/hlsdk"
)

type fakeWSConn struct {
	mu     sync.Mutex
	id     string
	subs   map[string]bool
	closed bool
}

func (c *fakeWSConn) SubscribeUserFills(_ context.Context, addr string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.subs[addr] = true
	return nil
}

func (c *fakeWSConn) UnsubscribeUserFills(_ context.Context, addr string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.subs, addr)
	return nil
}

func (c *fakeWSConn) Close(_ context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	return nil
}

type fakeWSFactory struct {
	mu    sync.Mutex
	conns []*fakeWSConn
}

func (f *fakeWSFactory) Create(_ context.Context, _ Network, connID string, _ func(string, hlsdk.UserFill, bool, int64), _ func([]string)) (WSConn, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := &fakeWSConn{id: connID, subs: make(map[string]bool)}
	f.conns = append(f.conns, c)
	return c, nil
}

type fakeSignalStore struct {
	mu         sync.Mutex
	whales     []WhaleKey
	bundles    []SignalPersistenceBundle
	watermarks map[WhaleKey]int64
}

func newFakeSignalStore() *fakeSignalStore {
	return &fakeSignalStore{watermarks: make(map[WhaleKey]int64)}
}

func (s *fakeSignalStore) ListActiveWhales(_ context.Context, signalNetwork Network) ([]WhaleKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]WhaleKey, 0)
	for _, w := range s.whales {
		if w.SignalNetwork == signalNetwork {
			out = append(out, w)
		}
	}
	return out, nil
}

func (s *fakeSignalStore) PersistBundle(_ context.Context, bundle SignalPersistenceBundle) (string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bundles = append(s.bundles, bundle)
	return "sig-1", true, nil
}

func (s *fakeSignalStore) LoadWatermark(_ context.Context, key WhaleKey) (int64, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.watermarks[key]
	return v, ok, nil
}

func (s *fakeSignalStore) AdvanceWatermark(_ context.Context, key WhaleKey, syncedTimeMs int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if syncedTimeMs > s.watermarks[key] {
		s.watermarks[key] = syncedTimeMs
	}
	return nil
}

func (s *fakeSignalStore) MarkWatermarkFailed(_ context.Context, _ WhaleKey, _ string) error {
	return nil
}

func testAddr(i int) string {
	return fmt.Sprintf("0x%040x", i+1)
}

func TestShardPool_MultiConnScalingAndNetworkIsolation(t *testing.T) {
	cfg := DefaultConfig()
	cfg.SignalNetwork = NetworkMainnet
	cfg.MaxWhalesPerWSConn = 10
	cfg.TargetWhalesPerShard = 8
	cfg.MaxWSConnsPerProcess = 64

	factory := &fakeWSFactory{}
	now := time.UnixMilli(1700000000000)
	pool := NewShardPoolManager(cfg, factory, nil, nil, func() time.Time { return now })

	// 1. 跨网地址混入必须被严格拒绝（物理隔离 signal_network）。
	if _, _, err := pool.DiffWhales([]WhaleKey{{SignalNetwork: NetworkTestnet, WhaleAddress: testAddr(1)}}); !errors.Is(err, ErrNetworkMismatch) {
		t.Fatalf("expected ErrNetworkMismatch for testnet whale in mainnet pool, got %v", err)
	}

	// 2. 注入 25 个主网地址：必须自动拆成多条连接且每条 <= Target/Max（突破单连接 10 上限）。
	desired := make([]WhaleKey, 25)
	for i := range 25 {
		desired[i] = WhaleKey{SignalNetwork: NetworkMainnet, WhaleAddress: testAddr(i)}
	}
	toAdd, toRemove, err := pool.DiffWhales(desired)
	if err != nil {
		t.Fatalf("DiffWhales failed: %v", err)
	}
	if len(toAdd) != 25 || len(toRemove) != 0 {
		t.Fatalf("unexpected diff: add=%d remove=%d", len(toAdd), len(toRemove))
	}
	if err = pool.ApplyDiff(context.Background(), toAdd, toRemove); err != nil {
		t.Fatalf("ApplyDiff failed: %v", err)
	}

	snap := pool.Snapshot()
	if snap.TotalWhales != 25 || snap.ConnCount < 3 {
		t.Fatalf("expected 25 whales spread over >=3 conns, got total=%d conns=%d", snap.TotalWhales, snap.ConnCount)
	}
	for _, c := range snap.Conns {
		if c.WhaleCount > MaxWhalesPerWSConn {
			t.Fatalf("conn %s exceeded HL hard limit 10: %d", c.ConnID, c.WhaleCount)
		}
	}

	// 3. 粘性保持：仅删除 1 个地址再对账，其余 24 个地址保持在原连接不抖动。
	beforeConn := pool.whaleToConn[testAddr(0)]
	toAdd2, toRemove2, err := pool.DiffWhales(desired[:24])
	if err != nil {
		t.Fatalf("DiffWhales #2 failed: %v", err)
	}
	if len(toAdd2) != 0 || len(toRemove2) != 1 {
		t.Fatalf("expected add=0 remove=1, got add=%d remove=%d", len(toAdd2), len(toRemove2))
	}
	if err = pool.ApplyDiff(context.Background(), toAdd2, toRemove2); err != nil {
		t.Fatalf("ApplyDiff #2 failed: %v", err)
	}
	if pool.whaleToConn[testAddr(0)] != beforeConn {
		t.Fatalf("expected sticky assignment preserved")
	}

	// 4. 全部退订且超 IdleConnTTL 后自动回收连接。
	_, remAll, err := pool.DiffWhales(nil)
	if err != nil {
		t.Fatalf("DiffWhales clear failed: %v", err)
	}
	if err = pool.ApplyDiff(context.Background(), nil, remAll); err != nil {
		t.Fatalf("ApplyDiff clear failed: %v", err)
	}
	now = now.Add(cfg.IdleConnTTL + time.Second)
	reaped := pool.ReapIdleConns(context.Background())
	if reaped != snap.ConnCount {
		t.Fatalf("expected %d idle conns reaped, got %d", snap.ConnCount, reaped)
	}
}

func TestNormalizeAndDualLaneRouting_FlipAndStaleSafety(t *testing.T) {
	whale := testAddr(42)
	const subAt int64 = 1700000000000
	const nowMs int64 = 1700000050000

	// 1. 快照帧与订阅前早于 grace 的历史帧必须丢弃。
	_, skippedSnap, err := NormalizeUserFill(NetworkMainnet, whale, hlsdk.UserFill{
		Coin: "BTC", Px: "90000", Sz: "0.1", Side: "B", Dir: "Open Long", Time: subAt + 1000, TID: 1,
	}, subAt, nowMs, 10_000, true, IngestSourceWS)
	if err != nil || !skippedSnap {
		t.Fatalf("expected snapshot fill skipped, skipped=%v err=%v", skippedSnap, err)
	}
	_, skippedOld, err := NormalizeUserFill(NetworkMainnet, whale, hlsdk.UserFill{
		Coin: "BTC", Px: "90000", Sz: "0.1", Side: "B", Dir: "Open Long", Time: subAt - 20_000, TID: 2,
	}, subAt, nowMs, 10_000, false, IngestSourceWS)
	if err != nil || !skippedOld {
		t.Fatalf("expected pre-subscription fill skipped, skipped=%v err=%v", skippedOld, err)
	}

	// 2. 反手成交必须拆为 leg_seq=0 (flip_close -> fast.copy.urgent) 与 leg_seq=1 (flip_open -> fast.copy.open)。
	legs, skipped, err := NormalizeUserFill(NetworkMainnet, whale, hlsdk.UserFill{
		Coin:          "ETH",
		Px:            "3200",
		Sz:            "5",
		Side:          "B",
		Dir:           "Short > Long",
		StartPosition: "-2",
		ClosedPnl:     "150.5",
		Time:          nowMs - 40_000, // 故意超龄（>30s）验证双轨安全分流！
		TID:           1001,
	}, subAt, nowMs, 10_000, false, IngestSourceBackfill)
	if err != nil || skipped {
		t.Fatalf("flip normalize failed: skipped=%v err=%v", skipped, err)
	}
	if len(legs) != 2 {
		t.Fatalf("expected 2 legs for flip, got %d", len(legs))
	}
	if legs[0].SignalKind != SignalKindFlipClose || legs[0].LegSeq != 0 || RouteLane(legs[0].SignalKind) != LaneUrgent {
		t.Fatalf("unexpected flip_close leg: %+v", legs[0])
	}
	if legs[1].SignalKind != SignalKindFlipOpen || legs[1].LegSeq != 1 || RouteLane(legs[1].SignalKind) != LaneOpen {
		t.Fatalf("unexpected flip_open leg: %+v", legs[1])
	}

	// 3. 超龄安全校验：
	//    - flip_close 仍必须发 fast.copy.urgent + evt.whale.fill；
	//    - flip_open 必须标记 skipped_stale，不发 EXEC_FAST，仅保留 evt.whale.fill。
	closeBundle, err := BuildSignalOutboxBundle(legs[0], "0123456789abcdef", "fedcba9876543210", 30_000, nowMs)
	if err != nil {
		t.Fatalf("build close bundle: %v", err)
	}
	if closeBundle.DispatchStatus != DispatchStatusQueued || len(closeBundle.OutboxRecords) != 2 {
		t.Fatalf("stale risk-reducing signal MUST still dispatch urgent lane: %+v", closeBundle)
	}
	if closeBundle.OutboxRecords[0].Subject != string(LaneUrgent) || closeBundle.OutboxRecords[1].Subject != SubjectWhaleFillEvent {
		t.Fatalf("unexpected outbox subjects for close leg: %s, %s", closeBundle.OutboxRecords[0].Subject, closeBundle.OutboxRecords[1].Subject)
	}
	// 验证 envelope.Unmarshal 严格无损解码。
	decoded, err := envelope.Unmarshal(closeBundle.OutboxRecords[0].PayloadPB)
	if err != nil || decoded.GetMessageId() != closeBundle.OutboxRecords[0].EventID {
		t.Fatalf("envelope round-trip failed: err=%v decoded=%+v", err, decoded)
	}

	openBundle, err := BuildSignalOutboxBundle(legs[1], "0123456789abcdef", "fedcba9876543210", 30_000, nowMs)
	if err != nil {
		t.Fatalf("build open bundle: %v", err)
	}
	if openBundle.DispatchStatus != DispatchStatusSkippedStale || openBundle.PrimaryOutboxID != "" {
		t.Fatalf("stale open signal MUST be skipped_stale: %+v", openBundle)
	}
	if len(openBundle.OutboxRecords) != 1 || openBundle.OutboxRecords[0].Subject != SubjectWhaleFillEvent {
		t.Fatalf("stale open signal must NOT emit EXEC_FAST, got %+v", openBundle.OutboxRecords)
	}
}

func TestComputeBackfillWindow_CappedAt15m(t *testing.T) {
	nowMs := int64(1700002000000)
	fromMs, toMs, capped := ComputeBackfillWindow(nowMs-int64(2*time.Hour/time.Millisecond), true, nowMs, 5*time.Second, 15*time.Minute)
	if !capped {
		t.Fatalf("expected window capped at 15m")
	}
	if toMs != nowMs || toMs-fromMs != (15*time.Minute).Milliseconds() {
		t.Fatalf("unexpected capped window: [%d, %d]", fromMs, toMs)
	}
}

func TestWorker_ReconcileFiltersBySignalNetwork(t *testing.T) {
	store := newFakeSignalStore()
	mainnetWhale := testAddr(10)
	testnetWhale := testAddr(20)
	store.whales = []WhaleKey{
		{SignalNetwork: NetworkMainnet, WhaleAddress: mainnetWhale},
		{SignalNetwork: NetworkTestnet, WhaleAddress: testnetWhale},
	}

	cfg := DefaultConfig()
	cfg.SignalNetwork = NetworkMainnet
	factory := &fakeWSFactory{}
	w, err := New(cfg, Deps{Store: store, WSFactory: factory}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}
	if err = w.ReconcileOnce(context.Background(), "cold_start"); err != nil {
		t.Fatalf("ReconcileOnce failed: %v", err)
	}
	snap := w.pool.Snapshot()
	if snap.TotalWhales != 1 || snap.Conns[0].Whales[0] != mainnetWhale {
		t.Fatalf("expected only mainnet whale subscribed, got %+v", snap)
	}
}
