package whale_ingest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"testing"
	"time"

	"echelonfi/internal/model/envelope"
	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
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

type failingUnsubWSConn struct {
	fakeWSConn
	failUnsub bool
}

func (c *failingUnsubWSConn) UnsubscribeUserFills(ctx context.Context, addr string) error {
	if c.failUnsub {
		return errors.New("unsub boom")
	}
	return c.fakeWSConn.UnsubscribeUserFills(ctx, addr)
}

type failingUnsubFactory struct {
	conn *failingUnsubWSConn
}

func (f *failingUnsubFactory) Create(_ context.Context, _ Network, connID string, _ func(string, hlsdk.UserFill, bool, int64), _ func([]string)) (WSConn, error) {
	f.conn = &failingUnsubWSConn{fakeWSConn: fakeWSConn{id: connID, subs: make(map[string]bool)}, failUnsub: true}
	return f.conn, nil
}

type staticBackfillFetcher struct {
	fills []hlsdk.UserFill
}

func (f *staticBackfillFetcher) FetchUserFills(_ context.Context, _ Network, _ string, _, _ int64) ([]hlsdk.UserFill, error) {
	return f.fills, nil
}

func TestSignalPayloadContainsDeterministicSignalID(t *testing.T) {
	fill := NormalizedWhaleFill{
		SignalNetwork: NetworkMainnet,
		WhaleAddress:  testAddr(7),
		Coin:          "BTC",
		SourceTID:     999,
		LegSeq:        0,
		SignalKind:    SignalKindOpen,
		Side:          "buy",
		Px:            mustDec("90000"),
		Sz:            mustDec("0.5"),
		SignalTimeMs:  1700000000000,
		IngestedAtMs:  1700000000100,
		IngestSource:  IngestSourceWS,
	}
	bundle, err := BuildSignalOutboxBundle(fill, "0123456789abcdef", "fedcba9876543210", 30_000, 1700000000500)
	if err != nil {
		t.Fatalf("BuildSignalOutboxBundle failed: %v", err)
	}
	envMsg, err := envelope.Unmarshal(bundle.OutboxRecords[0].PayloadPB)
	if err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	var payload map[string]any
	if err = json.Unmarshal(envMsg.GetPayload(), &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if got, _ := payload["signal_id"].(string); got == "" || got != DeterministicSignalID(fill) {
		t.Fatalf("expected deterministic signal_id=%q, got %q", DeterministicSignalID(fill), got)
	}
	if got, _ := payload["contract_digest"].(string); got != "0123456789abcdef" {
		t.Fatalf("expected contract_digest propagated, got %q", got)
	}
}

func TestBackfiller_DedupAndContinueOnSinglePersistError(t *testing.T) {
	store := newFakeSignalStore()
	cfg := DefaultConfig()
	cfg.SignalNetwork = NetworkMainnet
	whale := testAddr(3)
	key := WhaleKey{SignalNetwork: NetworkMainnet, WhaleAddress: whale}

	var mu sync.Mutex
	seen := make([]int64, 0, 2)
	b := NewGapBackfiller(cfg, store, &staticBackfillFetcher{
		fills: []hlsdk.UserFill{
			{Coin: "BTC", Px: "bad-px", Sz: "1", Side: "B", Dir: "Open Long", Time: 1000, TID: 1}, // 归一化错误应被跳过不中断
			{Coin: "BTC", Px: "90000", Sz: "1", Side: "B", Dir: "Open Long", Time: 2000, TID: 2},  // 模拟落库失败
			{Coin: "BTC", Px: "90100", Sz: "1", Side: "B", Dir: "Open Long", Time: 3000, TID: 3},  // 后续 tid 必须继续处理
		},
	}, func(_ context.Context, fill NormalizedWhaleFill) error {
		mu.Lock()
		defer mu.Unlock()
		seen = append(seen, fill.SourceTID)
		if fill.SourceTID == 2 {
			return errors.New("db transient")
		}
		return nil
	}, slog.New(slog.DiscardHandler), func() time.Time { return time.UnixMilli(4000) })

	// 入队去重合并时间窗口
	if !b.Schedule(BackfillRequest{Key: key, FromTimeMs: 1000, ToTimeMs: 2000, Reason: "r1"}) {
		t.Fatalf("first schedule should succeed")
	}
	if !b.Schedule(BackfillRequest{Key: key, FromTimeMs: 500, ToTimeMs: 3500, Reason: "r2"}) {
		t.Fatalf("second schedule should merge")
	}
	if len(b.queue) != 1 || b.inflight[key].FromTimeMs != 500 || b.inflight[key].ToTimeMs != 3500 {
		t.Fatalf("expected merged single inflight request, qlen=%d req=%+v", len(b.queue), b.inflight[key])
	}

	err := b.ProcessOne(context.Background(), b.inflight[key])
	if err == nil {
		t.Fatalf("expected error returned when tid=2 fails")
	}
	if len(seen) != 2 || seen[0] != 2 || seen[1] != 3 {
		t.Fatalf("expected both tid=2 and tid=3 processed, got %v", seen)
	}
	if wm, ok, _ := store.LoadWatermark(context.Background(), key); ok && wm > 0 {
		t.Fatalf("watermark must not advance past failed tid=2, got %d", wm)
	}
}

func TestWorker_ShardFilterAndAsyncWSWriterAndUnsubRollback(t *testing.T) {
	store := newFakeSignalStore()
	for i := range 20 {
		store.whales = append(store.whales, WhaleKey{SignalNetwork: NetworkMainnet, WhaleAddress: testAddr(i)})
	}
	cfg0 := DefaultConfig()
	cfg0.SignalNetwork = NetworkMainnet
	cfg0.ShardCount = 2
	cfg0.ShardIndex = 0
	cfg1 := cfg0
	cfg1.ShardIndex = 1

	w0, err := New(cfg0, Deps{Store: store, WSFactory: &fakeWSFactory{}}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New w0: %v", err)
	}
	w1, err := New(cfg1, Deps{Store: store, WSFactory: &fakeWSFactory{}}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New w1: %v", err)
	}
	if err = w0.ReconcileOnce(context.Background(), "shard"); err != nil {
		t.Fatalf("w0 ReconcileOnce: %v", err)
	}
	if err = w1.ReconcileOnce(context.Background(), "shard"); err != nil {
		t.Fatalf("w1 ReconcileOnce: %v", err)
	}
	s0, s1 := w0.pool.Snapshot(), w1.pool.Snapshot()
	if s0.TotalWhales+s1.TotalWhales != 20 || s0.TotalWhales == 0 || s1.TotalWhales == 0 {
		t.Fatalf("expected 20 whales partitioned across 2 shards, got s0=%d s1=%d", s0.TotalWhales, s1.TotalWhales)
	}

	// 验证退订失败时保留映射状态
	unsubFactory := &failingUnsubFactory{}
	pool := NewShardPoolManager(DefaultConfig(), unsubFactory, nil, nil, time.Now)
	addr := testAddr(99)
	if err = pool.ApplyDiff(context.Background(), []WhaleKey{{SignalNetwork: NetworkMainnet, WhaleAddress: addr}}, nil); err != nil {
		t.Fatalf("subscribe failed: %v", err)
	}
	if err = pool.ApplyDiff(context.Background(), nil, []WhaleKey{{SignalNetwork: NetworkMainnet, WhaleAddress: addr}}); err == nil {
		t.Fatalf("expected unsub failure")
	}
	if pool.Snapshot().TotalWhales != 1 {
		t.Fatalf("expected whale kept in pool after unsub failure")
	}

	// 验证 handleWSFill 走有界异步队列且 Drain 完整排空
	nowMs := time.Now().UnixMilli()
	asyncStore := newFakeSignalStore()
	asyncW, err := New(DefaultConfig(), Deps{Store: asyncStore, WSFactory: &fakeWSFactory{}}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("New asyncW: %v", err)
	}
	asyncW.wg.Add(1)
	go func() {
		defer asyncW.wg.Done()
		asyncW.runWSWriterLoop()
	}()
	asyncW.handleWSFill(addr, hlsdk.UserFill{Coin: "ETH", Px: "3200", Sz: "1", Side: "B", Dir: "Open Long", Time: nowMs, TID: 77}, false, nowMs-1000)
	if err = asyncW.Drain(context.Background()); err != nil {
		t.Fatalf("Drain failed: %v", err)
	}
	asyncStore.mu.Lock()
	gotBundles := len(asyncStore.bundles)
	asyncStore.mu.Unlock()
	if gotBundles != 1 {
		t.Fatalf("expected 1 async persisted bundle after drain, got %d", gotBundles)
	}
}

func mustDec(s string) decimal.Decimal {
	d, err := decimal.NewFromString(s)
	if err != nil {
		panic(err)
	}
	return d
}
