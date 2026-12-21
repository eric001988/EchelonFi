package trade_collector

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/platform/metrics"
)

var (
	// ErrMissingLeaseStore 表示未注入分片租约与水位存储。
	ErrMissingLeaseStore = errors.New("trade_collector: lease store is required")
	// ErrMissingCHWriter 表示未注入 ClickHouse 批写门面。
	ErrMissingCHWriter = errors.New("trade_collector: clickhouse writer is required")
	// ErrMissingMarketSource 表示未注入行情数据源。
	ErrMissingMarketSource = errors.New("trade_collector: market source is required")
)

// Deps 定义 trade_collector 可装配依赖（彻底无 mq / TRADE_STREAM 依赖）。
type Deps struct {
	LeaseStore   LeaseStore
	CHWriter     CHWriter
	MarketSource MarketSource
	Metrics      *metrics.Registry
	Clock        func() time.Time
}

type collectorMetrics struct {
	TradesReceived *metrics.Counter
	TradesFlushed  *metrics.Counter
	BufferDropped  *metrics.Counter
	CandlesFlushed *metrics.Counter
	FlushErrors    *metrics.Counter
	AssignedCoins  *metrics.Gauge
	FenceToken     *metrics.Gauge
}

func newCollectorMetrics(reg *metrics.Registry) collectorMetrics {
	if reg == nil {
		reg = metrics.NewRegistry("trade-collector")
	}
	return collectorMetrics{
		TradesReceived: reg.Counter("collector_trades_received_total", "采集到的实时成交切片总数"),
		TradesFlushed:  reg.Counter("collector_trades_flushed_total", "直刷 ClickHouse 的成交切片行数"),
		BufferDropped:  reg.Counter("collector_buffer_drop_total", "环形缓冲溢出覆盖丢弃行数"),
		CandlesFlushed: reg.Counter("collector_candles_flushed_total", "直刷 ClickHouse 的已收盘 K 线行数"),
		FlushErrors:    reg.Counter("collector_flush_error_total", "批刷 ClickHouse 失败次数"),
		AssignedCoins:  reg.Gauge("collector_assigned_coins", "当前分片纳管币种数"),
		FenceToken:     reg.Gauge("collector_shard_fence_token", "当前持有分片租约栅栏令牌"),
	}
}

type tradeBatchSender struct {
	writer CHWriter
	onMax  func(maxFillMs int64, count int64)
}

func (s *tradeBatchSender) SendBatch(ctx context.Context, rows []MarketTrade) error {
	if len(rows) == 0 {
		return nil
	}
	if err := s.writer.WriteMarketTradesSlice(ctx, rows); err != nil {
		return fmt.Errorf("write market_trades_slice batch: %w", err)
	}
	var maxTS int64
	for i := range rows {
		if rows[i].FillTimeMs > maxTS {
			maxTS = rows[i].FillTimeMs
		}
	}
	if s.onMax != nil {
		s.onMax(maxTS, int64(len(rows)))
	}
	return nil
}

// Worker 实现基于 shard_leases 五步交接与 RingBufferBatchWriter 直刷 ClickHouse 的采集器。
type Worker struct {
	cfg      Config
	store    LeaseStore
	chWriter CHWriter
	source   MarketSource
	logger   *slog.Logger
	metrics  collectorMetrics
	nowFn    func() time.Time
	handover *HandoverManager
	batchW   *ch.RingBufferBatchWriter[MarketTrade]

	maxFlushedTS atomic.Int64
	flushedCount atomic.Int64
	coinsMu      sync.RWMutex
	coins        []string
}

// New 创建 trade_collector Worker。
func New(cfg Config, deps Deps, logger *slog.Logger) (*Worker, error) {
	if deps.LeaseStore == nil {
		return nil, ErrMissingLeaseStore
	}
	if deps.CHWriter == nil {
		return nil, ErrMissingCHWriter
	}
	if deps.MarketSource == nil {
		return nil, ErrMissingMarketSource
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
	m := newCollectorMetrics(deps.Metrics)
	w := &Worker{
		cfg:      norm,
		store:    deps.LeaseStore,
		chWriter: deps.CHWriter,
		source:   deps.MarketSource,
		logger:   logger,
		metrics:  m,
		nowFn:    nowFn,
		handover: NewHandoverManager(norm, deps.LeaseStore, nowFn),
	}

	sender := &tradeBatchSender{
		writer: deps.CHWriter,
		onMax: func(maxTS, count int64) {
			for {
				cur := w.maxFlushedTS.Load()
				if maxTS <= cur || w.maxFlushedTS.CompareAndSwap(cur, maxTS) {
					break
				}
			}
			w.flushedCount.Add(count)
			m.TradesFlushed.Add(uint64(count)) //nolint:gosec // count 为批长度必非负
		},
	}

	batchW, err := ch.NewRingBufferBatchWriter(ch.BatchConfig{
		BufferCap:      norm.RingBufferCap,
		BatchSize:      norm.MaxBatchRows,
		FlushInterval:  norm.FlushInterval,
		FlushTimeout:   norm.FlushTimeout,
		MaxRetries:     norm.MaxRetries,
		RetryBaseDelay: norm.RetryBaseDelay,
		OnFlushError: func(flushErr error) {
			m.FlushErrors.Inc()
			logger.Error("trade_collector batch flush failed", slog.String("error", flushErr.Error()))
		},
	}, sender)
	if err != nil {
		return nil, fmt.Errorf("init trade_collector ring buffer writer: %w", err)
	}
	w.batchW = batchW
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

// RunWorker 为 Phase 3B cmd/worker-bundle 与独立 cmd/trade-collector 提供的标准可装配入口。
func RunWorker(ctx context.Context, cfg Config, deps Deps, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	if deps.LeaseStore == nil || deps.CHWriter == nil || deps.MarketSource == nil {
		logger.Warn("worker awaiting storage/ch/market facade wiring",
			slog.String("worker", ServiceName),
			slog.Bool("has_lease_store", deps.LeaseStore != nil),
			slog.Bool("has_ch_writer", deps.CHWriter != nil),
			slog.Bool("has_market_source", deps.MarketSource != nil),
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

// Run 启动宇宙同步、五步租约接管、WS 采集批刷、租约续期与 K 线同步循环。
func (w *Worker) Run(ctx context.Context) error {
	shardCoins, err := w.loadShardCoins(ctx)
	if err != nil {
		return err
	}
	w.coinsMu.Lock()
	w.coins = shardCoins
	w.coinsMu.Unlock()
	w.metrics.AssignedCoins.Set(int64(len(shardCoins)))

	w.batchW.Start(ctx)

	cb := HandoverCallbacks{
		WarmupSubscribe: func(subCtx context.Context, coins []string) error {
			return w.source.SubscribeTrades(subCtx, coins, w.onTrade)
		},
		StopSubscribe: func(stopCtx context.Context) error {
			return w.source.UnsubscribeAll(stopCtx)
		},
		FinalFlush: func(flushCtx context.Context) (int64, int64, error) {
			if closeErr := w.batchW.Close(flushCtx); closeErr != nil {
				return 0, 0, fmt.Errorf("final flush trade batch: %w", closeErr)
			}
			return w.maxFlushedTS.Load(), w.flushedCount.Load(), nil
		},
	}

	lease, err := w.handover.AcquireAndHandover(ctx, shardCoins, cb)
	if err != nil {
		if drainErr := w.batchW.Close(context.Background()); drainErr != nil {
			w.logger.Warn("trade_collector cleanup flush failed", slog.String("error", drainErr.Error()))
		}
		return err
	}
	w.metrics.FenceToken.Set(lease.FenceToken)

	w.logger.Info("worker started",
		slog.String("worker", ServiceName),
		slog.String("shard_id", w.cfg.ShardID()),
		slog.Int("shard_count", w.cfg.ShardCount),
		slog.Int("assigned_coins", len(shardCoins)),
		slog.Int64("fence_token", lease.FenceToken),
	)

	renewTicker := time.NewTicker(w.cfg.RenewInterval)
	defer renewTicker.Stop()
	candleTicker := time.NewTicker(w.cfg.CandleSyncInterval)
	defer candleTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			defer cancel()
			return w.handover.DrainHandover(drainCtx, cb)
		case <-renewTicker.C:
			renewed, renewErr := w.store.RenewShardLease(
				ctx,
				w.cfg.ShardID(),
				w.cfg.InstanceID,
				w.handover.FenceToken(),
				max(int32(w.cfg.LeaseTTL.Seconds()), 1),
				int32(len(shardCoins)), //nolint:gosec // 币种数量在正常范围内
			)
			if renewErr != nil {
				w.logger.Error("trade_collector renew lease failed", slog.String("error", renewErr.Error()))
				continue
			}
			if renewed.DrainingOwner == w.cfg.InstanceID {
				w.logger.Info("shard lease transferred, entering graceful handover drain",
					slog.String("shard_id", w.cfg.ShardID()),
				)
				drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
				errDrain := w.handover.DrainHandover(drainCtx, cb)
				cancel()
				return errDrain
			}
			if maxTS := w.maxFlushedTS.Load(); maxTS > 0 {
				if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskTradesSlice, w.cfg.Network, w.cfg.ShardScopeKey(), maxTS, maxTS, 0); advErr != nil {
					w.logger.Warn("trade_collector advance watermark failed", slog.String("error", advErr.Error()))
				}
			}
		case <-candleTicker.C:
			if syncErr := w.SyncClosedCandlesOnce(ctx); syncErr != nil {
				w.logger.Error("trade_collector sync closed candles failed", slog.String("error", syncErr.Error()))
			}
		}
	}
}

func (w *Worker) onTrade(t MarketTrade) {
	w.metrics.TradesReceived.Inc()
	if w.batchW.Enqueue(t) {
		w.metrics.BufferDropped.Inc()
	}
}

// SyncClosedCandlesOnce 拉取并仅持久化本分片已收盘 K 线，同时单调推进水位。
func (w *Worker) SyncClosedCandlesOnce(ctx context.Context) error {
	w.coinsMu.RLock()
	coins := append([]string(nil), w.coins...)
	w.coinsMu.RUnlock()

	nowMs := w.nowFn().UnixMilli()
	var batch []MarketCandle
	for _, coin := range coins {
		for _, interval := range w.cfg.CandleIntervals {
			durMs, err := IntervalDurationMs(interval)
			if err != nil {
				return err
			}
			scopeKey := coin + ":" + interval
			fromMs := nowMs - durMs*10
			if wm, found, wmErr := w.store.GetSyncWatermark(ctx, TaskCandles, w.cfg.Network, scopeKey); wmErr == nil && found && wm.LastSyncedTimeMs > 0 {
				fromMs = wm.LastSyncedTimeMs - durMs
			}
			candles, fetchErr := w.source.CandleSnapshot(ctx, w.cfg.Network, coin, interval, fromMs, nowMs)
			if fetchErr != nil {
				if markErr := w.store.MarkSyncWatermarkFailed(ctx, TaskCandles, w.cfg.Network, scopeKey, fetchErr.Error()); markErr != nil {
					w.logger.Warn("mark candle watermark failed error", slog.String("error", markErr.Error()))
				}
				continue
			}
			closed := FilterClosedCandles(candles, nowMs)
			if len(closed) == 0 {
				continue
			}
			batch = append(batch, closed...)
		}
	}
	if len(batch) == 0 {
		return nil
	}
	if err := w.chWriter.WriteMarketCandles(ctx, batch); err != nil {
		w.metrics.FlushErrors.Inc()
		return fmt.Errorf("write closed candles batch: %w", err)
	}
	w.metrics.CandlesFlushed.Add(uint64(len(batch)))

	// 仅在 CH 批量写入成功后，按 coin:interval 单调推进水位。
	maxByScope := make(map[string]int64)
	countByScope := make(map[string]int64)
	minByScope := make(map[string]int64)
	for _, c := range batch {
		scope := c.Coin + ":" + c.Interval
		if c.CloseTimeMs > maxByScope[scope] {
			maxByScope[scope] = c.CloseTimeMs
		}
		if minByScope[scope] == 0 || c.OpenTimeMs < minByScope[scope] {
			minByScope[scope] = c.OpenTimeMs
		}
		countByScope[scope]++
	}
	for scope, maxTS := range maxByScope {
		if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskCandles, w.cfg.Network, scope, maxTS, minByScope[scope], countByScope[scope]); advErr != nil {
			w.logger.Warn("advance candle watermark failed", slog.String("scope", scope), slog.String("error", advErr.Error()))
		}
	}
	return nil
}

func (w *Worker) loadShardCoins(ctx context.Context) ([]string, error) {
	assets, err := w.source.ResolveAllPerpAssets(ctx, w.cfg.Network)
	if err != nil {
		// 远端元数据暂不可达时回退到 PG 已持久化活跃宇宙表。
		w.logger.Warn("resolve remote perp assets failed, falling back to stored universe", slog.String("error", err.Error()))
		stored, listErr := w.store.ListActiveUniverseCoins(ctx, w.cfg.Network)
		if listErr != nil {
			return nil, fmt.Errorf("load active universe coins: %w (remote: %w)", listErr, err)
		}
		assets = stored
	} else {
		for _, a := range assets {
			if upsertErr := w.store.UpsertUniverseCoin(ctx, a); upsertErr != nil {
				w.logger.Warn("upsert universe coin failed", slog.String("coin", a.Coin), slog.String("error", upsertErr.Error()))
			}
		}
	}

	names := make([]string, 0, len(assets))
	for _, a := range assets {
		if a.IsActive && !a.IsDelisted {
			names = append(names, a.Coin)
		}
	}
	return FilterCoinsForShard(w.cfg.Network, names, w.cfg.ShardIndex, w.cfg.ShardCount), nil
}
