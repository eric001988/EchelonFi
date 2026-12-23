package ch

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"
)

type fakeSender struct {
	mu      sync.Mutex
	batches [][]int
	calls   int
	failN   int
	err     error
}

func (f *fakeSender) SendBatch(_ context.Context, rows []int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.calls <= f.failN {
		return f.err
	}
	cp := make([]int, len(rows))
	copy(cp, rows)
	f.batches = append(f.batches, cp)
	return nil
}

func (f *fakeSender) snapshot() (batches [][]int, calls int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.batches, f.calls
}

func TestRingBufferBatchWriter_FlushByBatchSizeAndInterval(t *testing.T) {
	sender := &fakeSender{}
	w, err := NewRingBufferBatchWriter(BatchConfig{
		BufferCap:      1024,
		BatchSize:      500,
		FlushInterval:  40 * time.Millisecond,
		FlushTimeout:   2 * time.Second,
		MaxRetries:     3,
		RetryBaseDelay: 5 * time.Millisecond,
	}, sender)
	if err != nil {
		t.Fatalf("NewRingBufferBatchWriter failed: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)

	// 写入 500 条应由阈值立即触发一整批发送，无需等待长周期。
	for i := range 500 {
		if w.Enqueue(i) {
			t.Fatalf("unexpected drop at row %d", i)
		}
	}
	waitUntil(t, 500*time.Millisecond, func() bool {
		return w.Stats().Flushed == 500
	})

	// 再写入 3 条不足阈值，应由定时器刷盘。
	w.Enqueue(500)
	w.Enqueue(501)
	w.Enqueue(502)
	waitUntil(t, 500*time.Millisecond, func() bool {
		return w.Stats().Flushed == 503
	})

	if closeErr := w.Close(context.Background()); closeErr != nil {
		t.Fatalf("Close failed: %v", closeErr)
	}

	batches, _ := sender.snapshot()
	if len(batches) != 2 || len(batches[0]) != 500 || len(batches[1]) != 3 {
		t.Fatalf("unexpected batch sizes: %d batches", len(batches))
	}
	if batches[0][0] != 0 || batches[0][499] != 499 || !slices.Equal(batches[1], []int{500, 501, 502}) {
		t.Fatalf("unexpected batch contents: tail=%v", batches[1])
	}
}

func TestRingBufferBatchWriter_RingOverwrite(t *testing.T) {
	sender := &fakeSender{}
	w, err := NewRingBufferBatchWriter(BatchConfig{
		BufferCap: 4,
		BatchSize: 4,
	}, sender)
	if err != nil {
		t.Fatalf("NewRingBufferBatchWriter failed: %v", err)
	}

	for i := 1; i <= 6; i++ {
		w.Enqueue(i)
	}
	stats := w.Stats()
	if stats.Dropped != 2 || stats.Buffered != 4 {
		t.Fatalf("expected dropped=2 buffered=4, got %+v", stats)
	}

	if flushErr := w.Flush(context.Background()); flushErr != nil {
		t.Fatalf("Flush failed: %v", flushErr)
	}
	batches, _ := sender.snapshot()
	if len(batches) != 1 || !slices.Equal(batches[0], []int{3, 4, 5, 6}) {
		t.Fatalf("expected oldest overwritten leaving [3 4 5 6], got %v", batches)
	}
}

func TestRingBufferBatchWriter_FlushRetriesAndFails(t *testing.T) {
	sentinel := errors.New("temporary ch error")

	// 前 2 次失败，第 3 次（第 2 次重试）成功。
	okSender := &fakeSender{failN: 2, err: sentinel}
	wOK, err := NewRingBufferBatchWriter(BatchConfig{
		BufferCap:      10,
		BatchSize:      10,
		MaxRetries:     3,
		RetryBaseDelay: 2 * time.Millisecond,
	}, okSender)
	if err != nil {
		t.Fatalf("NewRingBufferBatchWriter failed: %v", err)
	}
	wOK.Enqueue(42)
	if flushErr := wOK.Flush(context.Background()); flushErr != nil {
		t.Fatalf("expected retry success, got: %v", flushErr)
	}
	if _, calls := okSender.snapshot(); calls != 3 {
		t.Fatalf("expected 3 attempts, got %d", calls)
	}

	// 连续 4 次失败，耗尽 3 次重试后返回原始错误。
	failSender := &fakeSender{failN: 4, err: sentinel}
	wFail, err := NewRingBufferBatchWriter(BatchConfig{
		BufferCap:      10,
		BatchSize:      10,
		MaxRetries:     3,
		RetryBaseDelay: 2 * time.Millisecond,
	}, failSender)
	if err != nil {
		t.Fatalf("NewRingBufferBatchWriter failed: %v", err)
	}
	wFail.Enqueue(99)
	flushErr := wFail.Flush(context.Background())
	if !errors.Is(flushErr, sentinel) {
		t.Fatalf("expected wrapped sentinel error, got: %v", flushErr)
	}
	if _, calls := failSender.snapshot(); calls != 4 {
		t.Fatalf("expected 4 total attempts (1 + 3 retries), got %d", calls)
	}
}

func TestComputeDiskWatermark(t *testing.T) {
	cases := []struct {
		name       string
		total      uint64
		free       uint64
		unreserved uint64
		wantFree   uint64
		wantPct    float64
		wantAlert  bool
		wantLevel  DiskAlertLevel
	}{
		{name: "healthy", total: 1000, free: 400, unreserved: 300, wantFree: 300, wantPct: 30.0, wantAlert: false, wantLevel: DiskAlertOK},
		{name: "warning", total: 1000, free: 200, unreserved: 220, wantFree: 200, wantPct: 20.0, wantAlert: false, wantLevel: DiskAlertWarning},
		{name: "critical_below_15", total: 1000, free: 300, unreserved: 140, wantFree: 140, wantPct: 14.0, wantAlert: true, wantLevel: DiskAlertCritical},
		{name: "emergency_below_8", total: 1000, free: 70, unreserved: 70, wantFree: 70, wantPct: 7.0, wantAlert: true, wantLevel: DiskAlertEmergency},
		{name: "zero_total", total: 0, free: 0, unreserved: 0, wantFree: 0, wantPct: 0.0, wantAlert: false, wantLevel: DiskAlertOK},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ComputeDiskWatermark("default", "/var/lib/clickhouse", tc.total, tc.free, tc.unreserved)
			if got.EffectiveFree != tc.wantFree || got.LowDiskAlert != tc.wantAlert || got.AlertLevel != tc.wantLevel {
				t.Fatalf("unexpected watermark: %+v", got)
			}
			if got.FreePct != tc.wantPct {
				t.Fatalf("expected freePct=%.1f, got %.1f", tc.wantPct, got.FreePct)
			}
			if tc.total > 0 && got.UsedPct != 100.0-tc.wantPct {
				t.Fatalf("expected usedPct=%.1f, got %.1f", 100.0-tc.wantPct, got.UsedPct)
			}
		})
	}
}

func TestBuildExplicitInsertSQL(t *testing.T) {
	sqlStr, err := BuildExplicitInsertSQL("echelonfi.market_trades_slice", []string{"network", "coin", "tid"})
	if err != nil {
		t.Fatalf("BuildExplicitInsertSQL failed: %v", err)
	}
	want := "INSERT INTO echelonfi.market_trades_slice (network, coin, tid)"
	if sqlStr != want {
		t.Fatalf("expected %q, got %q", want, sqlStr)
	}
	if _, badErr := BuildExplicitInsertSQL("echelonfi.market_trades_slice", nil); !errors.Is(badErr, ErrInvalidInsertSQL) {
		t.Fatalf("expected ErrInvalidInsertSQL, got %v", badErr)
	}
	if hasExplicitColumns("INSERT INTO echelonfi.market_trades_slice VALUES") {
		t.Fatalf("expected query without column list to be rejected")
	}
}

func waitUntil(t *testing.T, timeout time.Duration, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s", timeout)
}
