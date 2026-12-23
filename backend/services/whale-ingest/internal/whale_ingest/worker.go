package whale_ingest

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"echelonfi/internal/platform/metrics"
	"echelonfi/pkg/hlsdk"
)

// Deps 定义 whale_ingest 可装配依赖（编译期零 ClickHouse 依赖，杜绝误写 market_trades_slice）。
type Deps struct {
	Store           SignalOutboxStore
	WSFactory       WSConnFactory
	BackfillFetcher BackfillFetcher
	Metrics         *metrics.Registry
	Clock           func() time.Time
}

type ingestMetrics struct {
	ReceivedWS      *metrics.Counter
	InsertedOpen    *metrics.Counter
	InsertedUrg     *metrics.Counter
	SkippedStale    *metrics.Counter
	Duplicates      *metrics.Counter
	SnapshotsDrop   *metrics.Counter
	NormalizeErrors *metrics.Counter
	PersistErrors   *metrics.Counter
	ActiveWhales    *metrics.Gauge
	ActiveConns     *metrics.Gauge
}

func newIngestMetrics(reg *metrics.Registry) ingestMetrics {
	if reg == nil {
		reg = metrics.NewRegistry("whale-ingest")
	}
	return ingestMetrics{
		ReceivedWS:      reg.Counter("whale_ingest_ws_fills_received_total", "接收到的 WS userFills 原始成交数"),
		InsertedOpen:    reg.Counter("whale_ingest_open_signals_total", "落库并路由至 fast.copy.open 的信号数"),
		InsertedUrg:     reg.Counter("whale_ingest_urgent_signals_total", "落库并路由至 fast.copy.urgent 的信号数"),
		SkippedStale:    reg.Counter("whale_ingest_skipped_stale_total", "因超龄跳过 EXEC_FAST 的开仓信号数"),
		Duplicates:      reg.Counter("whale_ingest_duplicate_signals_total", "PG 唯一键幂等去重的重复信号数"),
		SnapshotsDrop:   reg.Counter("whale_ingest_snapshot_dropped_total", "丢弃的 WS 首帧快照或订阅前历史成交数"),
		NormalizeErrors: reg.Counter("whale_ingest_normalize_error_total", "WS 或回补成交归一化失败次数"),
		PersistErrors:   reg.Counter("whale_ingest_persist_error_total", "信号事务落库失败次数"),
		ActiveWhales:    reg.Gauge("whale_ingest_active_whales", "当前监听的去重活跃巨鲸数"),
		ActiveConns:     reg.Gauge("whale_ingest_active_ws_conns", "当前活跃 WS 连接数"),
	}
}

const defaultWSQueueCap = 1024

// Worker 整合多 WS 连接池、冷启动恢复、30s 增量对账与窄窗 REST 回补。
type Worker struct {
	cfg      Config
	store    SignalOutboxStore
	pool     *ShardPoolManager
	backfill *GapBackfiller
	logger   *slog.Logger
	metrics  ingestMetrics
	nowFn    func() time.Time
	wsQueue  chan NormalizedWhaleFill
	wsStopCh chan struct{}
	stopOnce sync.Once
	wg       sync.WaitGroup
}

// New 创建 whale_ingest Worker。
func New(cfg Config, deps Deps, logger *slog.Logger) (*Worker, error) {
	if deps.Store == nil {
		return nil, ErrMissingStore
	}
	if logger == nil {
		logger = slog.Default()
	}
	norm, err := cfg.normalized()
	if err != nil {
		return nil, err
	}
	nowFn := deps.Clock
	if nowFn == nil {
		nowFn = time.Now
	}

	w := &Worker{
		cfg:      norm,
		store:    deps.Store,
		logger:   logger,
		metrics:  newIngestMetrics(deps.Metrics),
		nowFn:    nowFn,
		wsQueue:  make(chan NormalizedWhaleFill, defaultWSQueueCap),
		wsStopCh: make(chan struct{}),
	}

	if deps.WSFactory != nil {
		w.pool = NewShardPoolManager(norm, deps.WSFactory, w.handleWSFill, w.handleWSReconnect, nowFn)
	}
	w.backfill = NewGapBackfiller(norm, deps.Store, deps.BackfillFetcher, w.persistFillNoWatermark, logger, nowFn)
	w.backfill.onNormalizeErr = func() { w.metrics.NormalizeErrors.Inc() }
	return w, nil
}

// Run 兼容旧版 worker-bundle 占位签名。
func Run(ctx context.Context, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	cfg, err := LoadConfigFromEnv()
	if err != nil {
		return err
	}
	return RunWorker(ctx, cfg, Deps{}, logger)
}

// RunWorker 为 Phase 3B cmd/worker-bundle 与独立 cmd/whale-ingest 提供的标准可装配入口。
func RunWorker(ctx context.Context, cfg Config, deps Deps, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	if deps.Store == nil || deps.WSFactory == nil {
		logger.Warn("worker awaiting store/ws facade wiring",
			slog.String("worker", ServiceName),
			slog.String("signal_network", string(cfg.SignalNetwork)),
			slog.Bool("has_store", deps.Store != nil),
			slog.Bool("has_ws_factory", deps.WSFactory != nil),
		)
		<-ctx.Done()
		logger.Info("worker drained", slog.String("worker", ServiceName))
		return nil
	}
	w, err := New(cfg, deps, logger)
	if err != nil {
		return err
	}
	return w.Run(ctx)
}

// Run 执行启动自动恢复、30s 增量对账、窄窗回补与优雅排水。
func (w *Worker) Run(ctx context.Context) error {
	w.logger.Info("worker started",
		slog.String("worker", ServiceName),
		slog.String("signal_network", string(w.cfg.SignalNetwork)),
		slog.Duration("reconcile_interval", w.cfg.ReconcileInterval),
	)

	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		w.runWSWriterLoop()
	}()

	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		if err := w.backfill.Run(ctx); err != nil {
			w.logger.Warn("whale_ingest backfiller stopped", slog.String("error", err.Error()))
		}
	}()

	// 启动冷恢复：拉取活跃订阅并按水位安排窄窗回补。
	if err := w.ReconcileOnce(ctx, "cold_start"); err != nil {
		w.logger.Error("whale_ingest cold start reconcile failed", slog.String("error", err.Error()))
	}

	reconcileTicker := time.NewTicker(w.cfg.ReconcileInterval)
	defer reconcileTicker.Stop()
	reapTicker := time.NewTicker(w.cfg.IdleConnTTL / 2)
	defer reapTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			defer cancel()
			return w.Drain(drainCtx)
		case <-reconcileTicker.C:
			if err := w.ReconcileOnce(ctx, "reconcile"); err != nil {
				w.logger.Error("whale_ingest reconcile cycle failed", slog.String("error", err.Error()))
			}
		case <-reapTicker.C:
			if w.pool != nil {
				if reaped := w.pool.ReapIdleConns(ctx); reaped > 0 {
					w.logger.Info("reaped idle ws connections", slog.Int("count", reaped))
				}
			}
		}
	}
}

// ReconcileOnce 执行单次活跃巨鲸列表对账，计算对称差集并驱动多 WS 连接池增删及回补。
func (w *Worker) ReconcileOnce(ctx context.Context, reason string) error {
	desired, err := w.store.ListActiveWhales(ctx, w.cfg.SignalNetwork)
	if err != nil {
		return fmt.Errorf("list active whales for %s: %w", w.cfg.SignalNetwork, err)
	}
	for _, s := range w.cfg.StaticWhales {
		addr, normErr := NormalizeAddress(s)
		if normErr != nil {
			w.logger.Warn("ignoring invalid static whale address", slog.String("addr", s), slog.String("error", normErr.Error()))
			continue
		}
		desired = append(desired, WhaleKey{SignalNetwork: w.cfg.SignalNetwork, WhaleAddress: addr})
	}
	if w.cfg.ShardCount > 1 {
		filtered := make([]WhaleKey, 0, len(desired))
		for _, k := range desired {
			if k.SignalNetwork != w.cfg.SignalNetwork {
				filtered = append(filtered, k)
				continue
			}
			addr, normErr := NormalizeAddress(k.WhaleAddress)
			if normErr != nil {
				filtered = append(filtered, k)
				continue
			}
			if int(fnv32(addr)%uint32(w.cfg.ShardCount)) == w.cfg.ShardIndex { //nolint:gosec // ShardCount 已校验 1..64
				filtered = append(filtered, k)
			}
		}
		desired = filtered
	}

	if w.pool == nil {
		return nil
	}
	toAdd, toRemove, err := w.pool.DiffWhales(desired)
	if err != nil {
		return err
	}
	if len(toAdd) > 0 || len(toRemove) > 0 {
		if applyErr := w.pool.ApplyDiff(ctx, toAdd, toRemove); applyErr != nil {
			return applyErr
		}
		nowMs := w.nowFn().UnixMilli()
		for _, k := range toAdd {
			wmMs, found, wmErr := w.store.LoadWatermark(ctx, k)
			if wmErr != nil {
				w.logger.Warn("load watermark for new whale failed", slog.String("whale", k.WhaleAddress), slog.String("error", wmErr.Error()))
				continue
			}
			fromMs, toMs, capped := ComputeBackfillWindow(wmMs, found, nowMs, w.cfg.BackfillOverlap, w.cfg.BackfillMaxLookback)
			if capped {
				w.logger.Warn("whale_ingest backfill window capped at max lookback",
					slog.String("whale", k.WhaleAddress),
					slog.Duration("max_lookback", w.cfg.BackfillMaxLookback),
				)
			}
			if found && wmMs > 0 {
				w.backfill.Schedule(BackfillRequest{
					Key:        k,
					FromTimeMs: fromMs,
					ToTimeMs:   toMs,
					Reason:     reason,
				})
			} else if advErr := w.store.AdvanceWatermark(ctx, k, max(nowMs-w.cfg.SnapshotSkewGrace.Milliseconds(), 0)); advErr != nil {
				w.logger.Warn("init watermark for whale failed", slog.String("whale", k.WhaleAddress), slog.String("error", advErr.Error()))
			}
		}
	}

	snap := w.pool.Snapshot()
	w.metrics.ActiveWhales.Set(int64(snap.TotalWhales))
	w.metrics.ActiveConns.Set(int64(snap.ConnCount))
	return nil
}

// PersistFill 归一化后将单条信号与 Outbox 信封同事务写入 PG，并单调推进水位。
func (w *Worker) PersistFill(ctx context.Context, fill NormalizedWhaleFill) error {
	inserted, err := w.persistFillBundle(ctx, fill)
	if err != nil || !inserted {
		return err
	}
	key := WhaleKey{SignalNetwork: fill.SignalNetwork, WhaleAddress: fill.WhaleAddress}
	var advErr error
	if ext, ok := w.store.(interface {
		AdvanceWatermarkWithDelta(ctx context.Context, key WhaleKey, syncedTimeMs, delta int64) error
	}); ok {
		advErr = ext.AdvanceWatermarkWithDelta(ctx, key, fill.SignalTimeMs, 1)
	} else {
		advErr = w.store.AdvanceWatermark(ctx, key, fill.SignalTimeMs)
	}
	if advErr != nil {
		w.logger.Warn("advance whale watermark failed",
			slog.String("whale", fill.WhaleAddress),
			slog.String("error", advErr.Error()),
		)
	}
	return nil
}

func (w *Worker) persistFillNoWatermark(ctx context.Context, fill NormalizedWhaleFill) error {
	_, err := w.persistFillBundle(ctx, fill)
	return err
}

func (w *Worker) persistFillBundle(ctx context.Context, fill NormalizedWhaleFill) (bool, error) {
	if fill.SignalNetwork != w.cfg.SignalNetwork {
		return false, fmt.Errorf("%w: worker=%s fill=%s", ErrNetworkMismatch, w.cfg.SignalNetwork, fill.SignalNetwork)
	}
	bundle, err := BuildSignalOutboxBundle(
		fill,
		w.cfg.ContractDigest,
		w.cfg.SchemaFingerprint,
		w.cfg.MaxOpenSignalAge.Milliseconds(),
		w.nowFn().UnixMilli(),
	)
	if err != nil {
		return false, err
	}
	_, inserted, err := w.store.PersistBundle(ctx, bundle)
	if err != nil {
		w.metrics.PersistErrors.Inc()
		return false, fmt.Errorf("persist signal bundle: %w", err)
	}
	if !inserted {
		w.metrics.Duplicates.Inc()
		return false, nil
	}

	switch {
	case bundle.DispatchStatus == DispatchStatusSkippedStale:
		w.metrics.SkippedStale.Inc()
	case bundle.DispatchLane == LaneUrgent:
		w.metrics.InsertedUrg.Inc()
	default:
		w.metrics.InsertedOpen.Inc()
	}
	return true, nil
}

func (w *Worker) runWSWriterLoop() {
	for {
		select {
		case leg := <-w.wsQueue:
			w.persistWSFill(leg)
		case <-w.wsStopCh:
			for {
				select {
				case leg := <-w.wsQueue:
					w.persistWSFill(leg)
				default:
					return
				}
			}
		}
	}
}

func (w *Worker) persistWSFill(leg NormalizedWhaleFill) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if pErr := w.PersistFill(ctx, leg); pErr != nil {
		w.logger.Error("whale_ingest persist ws fill failed",
			slog.String("whale", leg.WhaleAddress),
			slog.Int64("tid", leg.SourceTID),
			slog.String("error", pErr.Error()),
		)
		w.scheduleFallbackBackfill(leg.WhaleAddress, leg.SignalTimeMs, "ws_persist_retry")
	}
}

func (w *Worker) scheduleFallbackBackfill(whale string, signalTimeMs int64, reason string) {
	nowMs := w.nowFn().UnixMilli()
	fromMs := max(signalTimeMs-w.cfg.BackfillOverlap.Milliseconds(), max(nowMs-w.cfg.BackfillMaxLookback.Milliseconds(), 0))
	w.backfill.Schedule(BackfillRequest{
		Key:        WhaleKey{SignalNetwork: w.cfg.SignalNetwork, WhaleAddress: whale},
		FromTimeMs: fromMs,
		ToTimeMs:   max(nowMs, signalTimeMs),
		Reason:     reason,
	})
}

func (w *Worker) handleWSFill(whale string, fill hlsdk.UserFill, isSnapshot bool, subscribedAtMs int64) {
	w.metrics.ReceivedWS.Inc()
	legs, skipped, err := NormalizeUserFill(
		w.cfg.SignalNetwork,
		whale,
		fill,
		subscribedAtMs,
		w.nowFn().UnixMilli(),
		w.cfg.SnapshotSkewGrace.Milliseconds(),
		isSnapshot,
		IngestSourceWS,
	)
	if err != nil {
		w.metrics.NormalizeErrors.Inc()
		w.logger.Warn("whale_ingest normalize ws fill failed",
			slog.String("whale", whale),
			slog.String("error", err.Error()),
		)
		return
	}
	if skipped {
		w.metrics.SnapshotsDrop.Inc()
		return
	}
	for _, leg := range legs {
		select {
		case w.wsQueue <- leg:
		default:
			w.metrics.PersistErrors.Inc()
			w.logger.Error("whale_ingest ws queue full, scheduling backfill",
				slog.String("whale", leg.WhaleAddress),
				slog.Int64("tid", leg.SourceTID),
			)
			w.scheduleFallbackBackfill(leg.WhaleAddress, leg.SignalTimeMs, "ws_queue_full")
		}
	}
}

func (w *Worker) handleWSReconnect(whales []string) {
	if len(whales) == 0 {
		return
	}
	nowMs := w.nowFn().UnixMilli()
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		var subWG sync.WaitGroup
		sem := make(chan struct{}, 8)
		for _, rawAddr := range whales {
			addr, err := NormalizeAddress(rawAddr)
			if err != nil {
				continue
			}
			subWG.Add(1)
			go func(whaleAddr string) {
				defer subWG.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				key := WhaleKey{SignalNetwork: w.cfg.SignalNetwork, WhaleAddress: whaleAddr}
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				wmMs, found, wmErr := w.store.LoadWatermark(ctx, key)
				cancel()
				if wmErr != nil {
					w.logger.Warn("load watermark on ws reconnect failed", slog.String("whale", whaleAddr), slog.String("error", wmErr.Error()))
					return
				}
				fromMs, toMs, _ := ComputeBackfillWindow(wmMs, found, nowMs, w.cfg.BackfillOverlap, w.cfg.BackfillMaxLookback)
				w.backfill.Schedule(BackfillRequest{
					Key:        key,
					FromTimeMs: fromMs,
					ToTimeMs:   toMs,
					Reason:     "ws_reconnect",
				})
			}(addr)
		}
		subWG.Wait()
	}()
}

// Drain 进入优雅排水态，关闭全部 WS 连接并等待后台写库/回补协程退出。
func (w *Worker) Drain(ctx context.Context) error {
	var poolErr error
	if w.pool != nil {
		w.pool.MarkDraining()
		poolErr = w.pool.WaitAndClose(ctx)
	}
	w.stopOnce.Do(func() { close(w.wsStopCh) })
	done := make(chan struct{})
	go func() {
		w.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		w.logger.Info("worker drained", slog.String("worker", ServiceName))
		return poolErr
	case <-ctx.Done():
		return fmt.Errorf("whale_ingest drain timeout: %w", ctx.Err())
	}
}
