package trade_collector

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/metrics"
	"echelonfi/pkg/marketcandles"
	"echelonfi/pkg/netpool"
)

// CandleRuntimeConfigNamespace 为 ops.runtime_configs 中 K 线采集热调参数命名空间。
const (
	CandleRuntimeConfigNamespace = "collector.candles.runtime"
	runtimeConfigReloadInterval  = 30 * time.Second
	maxConsecutiveRenewFailures  = 3
)

type candleRuntimeSnapshot struct {
	CandleConcurrency            int
	CandleWriteBatchRows         int
	HistoryBackfillDays          int
	HistoryBackfillCoinsPerCycle int
	FallbackCandles              marketcandles.Config
	ProxyPool                    netpool.Config
}

// CandleRuntimeOverrides 映射 ops.runtime_configs 中 collector.candles.runtime 的可热调字段。
type CandleRuntimeOverrides struct {
	CandleConcurrency            *int     `json:"candle_concurrency,omitempty"`
	CandleWriteBatchRows         *int     `json:"candle_write_batch_rows,omitempty"`
	HistoryBackfillDays          *int     `json:"history_backfill_days,omitempty"`
	HistoryBackfillCoinsPerCycle *int     `json:"history_backfill_coins_per_cycle,omitempty"`
	FallbackCandleSources        []string `json:"fallback_candle_sources,omitempty"`
	FallbackMaxDiffPct           *float64 `json:"fallback_max_diff_pct,omitempty"`
	HTTPProxyPool                []string `json:"http_proxy_pool,omitempty"`
	HTTPProxyCooldownSec         *int     `json:"http_proxy_cooldown_sec,omitempty"`
}

type runtimeOptionsUpdater interface {
	UpdateRuntimeOptions(fbCfg marketcandles.Config, proxyCfg netpool.Config)
}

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
	LeaseStore     LeaseStore
	RuntimeConfigs RuntimeConfigStore
	CHWriter       CHWriter
	ExtendedCH     ExtendedCHStore
	TraderRegistry TraderRegistryStore
	MarketSource   MarketSource
	ExtendedSource ExtendedMarketSource
	Metrics        *metrics.Registry
	Clock          func() time.Time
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
	cfg            Config
	store          LeaseStore
	runtimeConfigs RuntimeConfigStore
	chWriter       CHWriter
	extCH          ExtendedCHStore
	traderReg      TraderRegistryStore
	source         MarketSource
	extSource      ExtendedMarketSource
	logger         *slog.Logger
	metrics        collectorMetrics
	nowFn          func() time.Time
	handover       *HandoverManager
	batchW         *ch.RingBufferBatchWriter[MarketTrade]

	maxFlushedTS     atomic.Int64
	flushedCount     atomic.Int64
	coinsMu          sync.RWMutex
	coins            []string
	backfillCursor   int
	fundingCursor    atomic.Int64
	traderCursor     atomic.Int64
	candleRTCfg      atomic.Pointer[candleRuntimeSnapshot]
	rtMu             sync.Mutex
	lastConfigCheck  time.Time
	lastConfigDigest string

	fundingRTMu      sync.Mutex
	fundingCfg       FundingRuntimeConfig
	fundingLastCheck time.Time
	fundingDigest    string

	tradersRTMu      sync.Mutex
	tradersCfg       TradersRuntimeConfig
	tradersLastCheck time.Time
	tradersDigest    string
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
		cfg:            norm,
		store:          deps.LeaseStore,
		runtimeConfigs: deps.RuntimeConfigs,
		chWriter:       deps.CHWriter,
		extCH:          deps.ExtendedCH,
		traderReg:      deps.TraderRegistry,
		source:         deps.MarketSource,
		extSource:      deps.ExtendedSource,
		logger:         logger,
		metrics:        m,
		nowFn:          nowFn,
		handover:       NewHandoverManager(norm, deps.LeaseStore, nowFn),
		fundingCfg:     defaultFundingRuntimeConfig(),
		tradersCfg:     defaultTradersRuntimeConfig(),
	}
	w.candleRTCfg.Store(&candleRuntimeSnapshot{
		CandleConcurrency:            norm.CandleConcurrency,
		CandleWriteBatchRows:         norm.CandleWriteBatchRows,
		HistoryBackfillDays:          norm.HistoryBackfillDays,
		HistoryBackfillCoinsPerCycle: norm.HistoryBackfillCoinsPerCycle,
		FallbackCandles:              norm.FallbackCandles,
		ProxyPool:                    norm.ProxyPool,
	})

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

// Run 启动宇宙同步、五步租约接管（支持热切窗口退避重试）、WS 采集批刷、租约续期与独立 K 线同步协程。
func (w *Worker) Run(ctx context.Context) error {
	shardCoins, err := w.loadShardCoins(ctx)
	if err != nil {
		return err
	}
	w.coinsMu.Lock()
	w.coins = shardCoins
	w.coinsMu.Unlock()
	w.metrics.AssignedCoins.Set(int64(len(shardCoins)))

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

	var lease ShardLease
	for {
		lease, err = w.handover.AcquireAndHandover(ctx, shardCoins, cb)
		if err == nil {
			break
		}
		if unsubErr := w.source.UnsubscribeAll(context.Background()); unsubErr != nil {
			w.logger.Warn("unsubscribe after failed lease acquire failed", slog.String("error", unsubErr.Error()))
		}
		if ctx.Err() != nil {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			if drainErr := w.batchW.Close(cleanupCtx); drainErr != nil {
				w.logger.Warn("trade_collector cleanup flush failed", slog.String("error", drainErr.Error()))
			}
			cancel()
			return ctx.Err()
		}
		w.logger.Warn("acquire shard lease failed, retrying after backoff",
			slog.String("shard_id", w.cfg.ShardID()),
			slog.String("error", err.Error()),
		)
		timer := time.NewTimer(3 * time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
			cleanupCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			if drainErr := w.batchW.Close(cleanupCtx); drainErr != nil {
				w.logger.Warn("trade_collector cleanup flush failed", slog.String("error", drainErr.Error()))
			}
			cancel()
			return ctx.Err()
		case <-timer.C:
		}
	}
	// 确认持有分片租约后才启动后台批刷循环，防止未持租约期间向 CH 双写。
	w.batchW.Start(ctx)
	w.metrics.FenceToken.Set(lease.FenceToken)

	w.logger.Info("worker started",
		slog.String("worker", ServiceName),
		slog.String("shard_id", w.cfg.ShardID()),
		slog.Int("shard_count", w.cfg.ShardCount),
		slog.Int("assigned_coins", len(shardCoins)),
		slog.Int64("fence_token", lease.FenceToken),
		slog.Int("candle_concurrency", w.cfg.CandleConcurrency),
		slog.String("fallback_channels", strings.Join(w.cfg.FallbackCandles.EnabledChannels, ",")),
		slog.String("proxy_pool", w.cfg.ProxyPool.Summary()),
		slog.Int("history_backfill_days", w.cfg.HistoryBackfillDays),
		slog.Int("candle_write_batch_rows", w.cfg.CandleWriteBatchRows),
	)

	// 解耦 K 线 / 资金费率 / 交易者同步与 3s 租约续期，确保任何网络拉取绝不阻塞租约心跳。
	syncCtx, cancelSync := context.WithCancel(ctx)
	var syncWG sync.WaitGroup
	syncWG.Add(1)
	go func() {
		defer syncWG.Done()
		w.runCandleLoop(syncCtx)
	}()
	if w.extCH != nil && w.extSource != nil {
		syncWG.Add(4)
		go func() {
			defer syncWG.Done()
			w.runFundingLoop(syncCtx)
		}()
		go func() {
			defer syncWG.Done()
			w.runTraderLoop(syncCtx)
		}()
		go func() {
			defer syncWG.Done()
			w.runLeaderboardDiscoveryLoop(syncCtx)
		}()
		go func() {
			defer syncWG.Done()
			w.runL2PrefilterLoop(syncCtx)
		}()
	}

	stopAndDrain := func() error {
		cancelSync()
		syncWG.Wait()
		drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
		defer cancel()
		return w.handover.DrainHandover(drainCtx, cb)
	}

	renewTicker := time.NewTicker(w.cfg.RenewInterval)
	defer renewTicker.Stop()
	consecutiveRenewFailures := 0

	for {
		select {
		case <-ctx.Done():
			return stopAndDrain()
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
				if pg.IsNotFound(renewErr) {
					w.logger.Warn("shard lease lost (owner or fence_token changed), draining immediately",
						slog.String("shard_id", w.cfg.ShardID()),
						slog.String("error", renewErr.Error()),
					)
					return stopAndDrain()
				}
				consecutiveRenewFailures++
				w.logger.Error("trade_collector renew lease failed",
					slog.Int("consecutive_failures", consecutiveRenewFailures),
					slog.String("error", renewErr.Error()),
				)
				if consecutiveRenewFailures >= maxConsecutiveRenewFailures {
					w.logger.Error("shard lease renew failed consecutively, stopping and draining to avoid split-brain",
						slog.String("shard_id", w.cfg.ShardID()),
						slog.Int("consecutive_failures", consecutiveRenewFailures),
					)
					return stopAndDrain()
				}
				continue
			}
			consecutiveRenewFailures = 0
			if renewed.DrainingOwner == w.cfg.InstanceID {
				w.logger.Info("shard lease transferred, entering graceful handover drain",
					slog.String("shard_id", w.cfg.ShardID()),
				)
				return stopAndDrain()
			}
			if maxTS := w.maxFlushedTS.Load(); maxTS > 0 {
				if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskTradesSlice, w.cfg.Network, w.cfg.ShardScopeKey(), maxTS, maxTS, 0); advErr != nil {
					w.logger.Warn("trade_collector advance watermark failed", slog.String("error", advErr.Error()))
				}
			}
		}
	}
}

func (w *Worker) candleRuntimeSnapshot() candleRuntimeSnapshot {
	if snap := w.candleRTCfg.Load(); snap != nil {
		return *snap
	}
	return candleRuntimeSnapshot{
		CandleConcurrency:            w.cfg.CandleConcurrency,
		CandleWriteBatchRows:         w.cfg.CandleWriteBatchRows,
		HistoryBackfillDays:          w.cfg.HistoryBackfillDays,
		HistoryBackfillCoinsPerCycle: w.cfg.HistoryBackfillCoinsPerCycle,
		FallbackCandles:              w.cfg.FallbackCandles,
		ProxyPool:                    w.cfg.ProxyPool,
	}
}

func (w *Worker) reloadRuntimeConfig(ctx context.Context) {
	if w.runtimeConfigs == nil {
		return
	}
	now := w.nowFn()
	w.rtMu.Lock()
	if !w.lastConfigCheck.IsZero() && now.Sub(w.lastConfigCheck) < runtimeConfigReloadInterval {
		w.rtMu.Unlock()
		return
	}
	w.lastConfigCheck = now
	w.rtMu.Unlock()

	raw, err := w.runtimeConfigs.GetActiveRuntimeConfigJSON(ctx, CandleRuntimeConfigNamespace)
	if err != nil {
		w.logger.Warn("load candle runtime config failed, keeping current values", slog.String("error", err.Error()))
		return
	}
	if len(raw) == 0 {
		return
	}
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:8])
	w.rtMu.Lock()
	if digest == w.lastConfigDigest {
		w.rtMu.Unlock()
		return
	}
	w.rtMu.Unlock()

	var ov CandleRuntimeOverrides
	if unmarshalErr := json.Unmarshal(raw, &ov); unmarshalErr != nil {
		w.logger.Warn("decode candle runtime config failed, keeping current values", slog.String("error", unmarshalErr.Error()))
		return
	}

	w.rtMu.Lock()
	next := w.candleRuntimeSnapshot()
	if ov.CandleConcurrency != nil && *ov.CandleConcurrency >= 1 && *ov.CandleConcurrency <= 32 {
		next.CandleConcurrency = *ov.CandleConcurrency
	}
	if ov.CandleWriteBatchRows != nil && *ov.CandleWriteBatchRows > 0 {
		next.CandleWriteBatchRows = *ov.CandleWriteBatchRows
	}
	if ov.HistoryBackfillDays != nil && *ov.HistoryBackfillDays >= 0 {
		next.HistoryBackfillDays = *ov.HistoryBackfillDays
	}
	if ov.HistoryBackfillCoinsPerCycle != nil && *ov.HistoryBackfillCoinsPerCycle >= 0 {
		next.HistoryBackfillCoinsPerCycle = *ov.HistoryBackfillCoinsPerCycle
	}
	nextFB := next.FallbackCandles
	if ov.FallbackCandleSources != nil {
		nextFB.EnabledChannels = ov.FallbackCandleSources
	}
	if ov.FallbackMaxDiffPct != nil && *ov.FallbackMaxDiffPct > 0 && *ov.FallbackMaxDiffPct <= 0.5 {
		nextFB.MaxPriceDiffPct = *ov.FallbackMaxDiffPct
	}
	if normFB, normErr := nextFB.Normalized(); normErr == nil {
		next.FallbackCandles = normFB
	}
	nextProxy := next.ProxyPool
	if ov.HTTPProxyPool != nil {
		nextProxy.Endpoints = ov.HTTPProxyPool
	}
	if ov.HTTPProxyCooldownSec != nil && *ov.HTTPProxyCooldownSec > 0 {
		nextProxy.Cooldown = time.Duration(*ov.HTTPProxyCooldownSec) * time.Second
	}
	next.ProxyPool = nextProxy
	w.candleRTCfg.Store(&next)
	w.lastConfigDigest = digest
	w.rtMu.Unlock()

	if updater, ok := w.source.(runtimeOptionsUpdater); ok {
		updater.UpdateRuntimeOptions(next.FallbackCandles, next.ProxyPool)
	}
	w.logger.Info("trade_collector runtime config hot reloaded",
		slog.String("config_digest", digest),
		slog.Int("candle_concurrency", next.CandleConcurrency),
		slog.Int("candle_write_batch_rows", next.CandleWriteBatchRows),
		slog.Int("history_backfill_days", next.HistoryBackfillDays),
		slog.Int("history_backfill_coins_per_cycle", next.HistoryBackfillCoinsPerCycle),
		slog.String("fallback_channels", strings.Join(next.FallbackCandles.EnabledChannels, ",")),
		slog.String("proxy_pool", next.ProxyPool.Summary()),
	)
}

func (w *Worker) runCandleLoop(ctx context.Context) {
	w.reloadRuntimeConfig(ctx)
	if syncErr := w.SyncClosedCandlesOnce(ctx); syncErr != nil && ctx.Err() == nil {
		w.logger.Error("trade_collector initial candle sync failed", slog.String("error", syncErr.Error()))
	}
	ticker := time.NewTicker(w.cfg.CandleSyncInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			w.reloadRuntimeConfig(ctx)
			if syncErr := w.SyncClosedCandlesOnce(ctx); syncErr != nil && ctx.Err() == nil {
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

type candleTask struct {
	coin              string
	interval          string
	scopeKey          string
	fromMs            int64
	toMs              int64
	latestClosedEndMs int64
	backfill          bool
}

type candleTaskResult struct {
	task    candleTask
	closed  []MarketCandle
	fetchEr error
}

// SyncClosedCandlesOnce 使用受控并发协程池拉取已收盘增量 K 线并按批次流式写 CH，
// 随后执行受配额限制的历史深度滚动回补。
func (w *Worker) SyncClosedCandlesOnce(ctx context.Context) error {
	w.coinsMu.RLock()
	coins := append([]string(nil), w.coins...)
	w.coinsMu.RUnlock()
	snap := w.candleRuntimeSnapshot()

	nowMs := w.nowFn().UnixMilli()
	nowTime := time.UnixMilli(nowMs)
	var failedTasks, normalTasks []candleTask
	for _, coin := range coins {
		for _, interval := range w.cfg.CandleIntervals {
			durMs, err := IntervalDurationMs(interval)
			if err != nil {
				return err
			}
			scopeKey := coin + ":" + interval
			latestClosedEndMs := (nowMs / durMs) * durMs
			fromMs := nowMs - durMs*10
			isFailed := false
			if wm, found, wmErr := w.store.GetSyncWatermark(ctx, TaskCandles, w.cfg.Network, scopeKey); wmErr == nil && found {
				if wm.Status == "failed" {
					// 退避期内的失败分片本轮跳过，避免无效打扰上游
					if !wm.NextRetryAt.IsZero() && wm.NextRetryAt.After(nowTime) {
						continue
					}
					if wm.LastSyncedTimeMs > 0 {
						fromMs = max(wm.LastSyncedTimeMs-durMs, 0)
					}
					isFailed = true
				} else if wm.LastSyncedTimeMs > 0 {
					if latestClosedEndMs > 0 && wm.LastSyncedTimeMs >= latestClosedEndMs {
						continue
					}
					fromMs = wm.LastSyncedTimeMs - durMs
				}
			}
			task := candleTask{
				coin:              coin,
				interval:          interval,
				scopeKey:          scopeKey,
				fromMs:            fromMs,
				toMs:              nowMs,
				latestClosedEndMs: latestClosedEndMs,
			}
			if isFailed {
				failedTasks = append(failedTasks, task)
			} else {
				normalTasks = append(normalTasks, task)
			}
		}
	}
	tasks := make([]candleTask, 0, len(failedTasks)+len(normalTasks))
	tasks = append(tasks, failedTasks...)
	tasks = append(tasks, normalTasks...)

	var firstErr error
	if len(tasks) > 0 {
		if err := w.executeCandleTasks(ctx, tasks, nowMs, snap); err != nil {
			firstErr = err
		}
	}
	if ctx.Err() == nil && snap.HistoryBackfillDays > 0 && snap.HistoryBackfillCoinsPerCycle > 0 && nowMs > 0 {
		targetEarliestMs := nowMs - int64(snap.HistoryBackfillDays)*24*60*60*1000
		if targetEarliestMs > 0 {
			if bfErr := w.backfillHistoricalCandlesOnce(ctx, coins, nowMs, snap); bfErr != nil && firstErr == nil {
				firstErr = bfErr
			}
		}
	}
	return firstErr
}

func backfillChunkSpanMs(interval string) int64 {
	const dayMs = int64(24 * 60 * 60 * 1000)
	switch interval {
	case "15m":
		return 10 * dayMs
	case "1h":
		return 30 * dayMs
	case "4h":
		return 60 * dayMs
	case "1d":
		return 90 * dayMs
	default:
		return 10 * dayMs
	}
}

func (w *Worker) backfillHistoricalCandlesOnce(ctx context.Context, coins []string, nowMs int64, snap candleRuntimeSnapshot) error {
	totalPairs := len(coins) * len(w.cfg.CandleIntervals)
	if totalPairs == 0 {
		return nil
	}
	targetEarliestMs := max(nowMs-int64(snap.HistoryBackfillDays)*24*60*60*1000, 0)
	startIdx := w.backfillCursor % totalPairs
	var tasks []candleTask
	scanned := 0

	for scanned < totalPairs && len(tasks) < snap.HistoryBackfillCoinsPerCycle {
		idx := (startIdx + scanned) % totalPairs
		scanned++
		coin := coins[idx/len(w.cfg.CandleIntervals)]
		interval := w.cfg.CandleIntervals[idx%len(w.cfg.CandleIntervals)]
		durMs, err := IntervalDurationMs(interval)
		if err != nil {
			return err
		}
		scopeKey := coin + ":" + interval
		wm, found, wmErr := w.store.GetSyncWatermark(ctx, TaskCandles, w.cfg.Network, scopeKey)
		if wmErr != nil {
			continue
		}
		if found && wm.EarliestCoveredTimeMs > 0 && wm.EarliestCoveredTimeMs <= targetEarliestMs {
			continue
		}
		chunkToMs := (nowMs / durMs) * durMs
		if found && wm.EarliestCoveredTimeMs > 0 {
			chunkToMs = wm.EarliestCoveredTimeMs
		}
		if chunkToMs <= 0 || chunkToMs <= targetEarliestMs {
			continue
		}
		chunkFromMs := max(chunkToMs-backfillChunkSpanMs(interval), targetEarliestMs)
		if chunkFromMs >= chunkToMs {
			continue
		}
		tasks = append(tasks, candleTask{
			coin:     coin,
			interval: interval,
			scopeKey: scopeKey,
			fromMs:   chunkFromMs,
			toMs:     chunkToMs,
			backfill: true,
		})
	}
	w.backfillCursor = (startIdx + scanned) % totalPairs
	if len(tasks) == 0 {
		return nil
	}
	w.logger.Info("starting historical candle backfill batch",
		slog.Int("tasks", len(tasks)),
		slog.Int("target_days", snap.HistoryBackfillDays),
	)
	return w.executeCandleTasks(ctx, tasks, nowMs, snap)
}

func (w *Worker) executeCandleTasks(ctx context.Context, tasks []candleTask, nowMs int64, snap candleRuntimeSnapshot) error {
	workers := min(max(snap.CandleConcurrency, 1), len(tasks))
	jobs := make(chan candleTask, len(tasks))
	results := make(chan candleTaskResult, workers*2)
	for _, t := range tasks {
		jobs <- t
	}
	close(jobs)

	type historicalCandleSource interface {
		CandleSnapshotHistorical(ctx context.Context, network, coin, interval string, startMs, endMs int64) ([]MarketCandle, error)
	}
	histSrc, hasHistSrc := w.source.(historicalCandleSource)

	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for t := range jobs {
				if ctx.Err() != nil {
					return
				}
				var (
					candles  []MarketCandle
					fetchErr error
				)
				if t.backfill && hasHistSrc {
					candles, fetchErr = histSrc.CandleSnapshotHistorical(ctx, w.cfg.Network, t.coin, t.interval, t.fromMs, t.toMs)
				} else {
					candles, fetchErr = w.source.CandleSnapshot(ctx, w.cfg.Network, t.coin, t.interval, t.fromMs, t.toMs)
				}
				if fetchErr != nil {
					results <- candleTaskResult{task: t, fetchEr: fetchErr}
					continue
				}
				results <- candleTaskResult{task: t, closed: FilterClosedCandles(candles, nowMs)}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(results)
	}()

	batchRows := max(snap.CandleWriteBatchRows, 1)
	var buffer []MarketCandle
	var firstErr error
	var flushedTotal int
	pendingLiveTasks := 0
	failedScopes := make(map[string]struct{})

	flushBuf := func() error {
		if len(buffer) == 0 {
			return nil
		}
		flushed, err := w.flushCandlesChunked(ctx, buffer, batchRows, failedScopes)
		flushedTotal += flushed
		buffer = buffer[:0]
		pendingLiveTasks = 0
		return err
	}

	for res := range results {
		if res.fetchEr != nil {
			w.markWatermarkFailed(ctx, TaskCandles, res.task.scopeKey, res.fetchEr)
			continue
		}
		if len(res.closed) == 0 {
			if res.task.backfill {
				// 远端无更早历史（如新币未上市）时向左推进 earliest_covered_time_ms 避免下轮死循环。
				if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskCandles, w.cfg.Network, res.task.scopeKey, 0, res.task.fromMs, 0); advErr != nil {
					w.logger.Warn("advance empty backfill watermark failed", slog.String("scope", res.task.scopeKey), slog.String("error", advErr.Error()))
				}
			} else if res.task.latestClosedEndMs > 0 {
				// 非回补增量拉取成功但无新收盘 K 线（如冷门币无成交），仍推进水位以清除历史 failed 报错。
				if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskCandles, w.cfg.Network, res.task.scopeKey, res.task.latestClosedEndMs, 0, 0); advErr != nil {
					w.logger.Warn("advance empty candle watermark failed", slog.String("scope", res.task.scopeKey), slog.String("error", advErr.Error()))
				}
			}
			continue
		}
		buffer = append(buffer, res.closed...)
		if res.task.backfill {
			if err := flushBuf(); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				continue
			}
			if _, failed := failedScopes[res.task.scopeKey]; failed {
				continue
			}
			if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskCandles, w.cfg.Network, res.task.scopeKey, 0, res.task.fromMs, 0); advErr != nil {
				w.logger.Warn("advance backfill earliest watermark failed", slog.String("scope", res.task.scopeKey), slog.String("error", advErr.Error()))
			}
		} else {
			pendingLiveTasks++
			if len(buffer) >= batchRows || pendingLiveTasks >= 15 {
				if err := flushBuf(); err != nil && firstErr == nil {
					firstErr = err
				}
			}
		}
	}
	if err := flushBuf(); err != nil && firstErr == nil {
		firstErr = err
	}
	if flushedTotal > 0 {
		w.logger.Info("trade_collector candles synced",
			slog.Int("tasks", len(tasks)),
			slog.Int("flushed_rows", flushedTotal),
			slog.Int("concurrency", workers),
		)
	}
	return firstErr
}

func isShutdownCancel(ctx context.Context, err error) bool {
	return errors.Is(err, context.Canceled) || (ctx != nil && errors.Is(ctx.Err(), context.Canceled))
}

// markWatermarkFailed 统一过滤停机取消（context.Canceled），防止正常重启打断在途请求污染 sync_watermarks 红条。
func (w *Worker) markWatermarkFailed(ctx context.Context, taskType, scopeKey string, err error) {
	if isShutdownCancel(ctx, err) {
		return
	}
	errMsg := ""
	if err != nil {
		errMsg = err.Error()
	}
	if markErr := w.store.MarkSyncWatermarkFailed(ctx, taskType, w.cfg.Network, scopeKey, errMsg); markErr != nil {
		if isShutdownCancel(ctx, markErr) {
			return
		}
		w.logger.Warn("mark sync watermark failed error",
			slog.String("task_type", taskType),
			slog.String("scope", scopeKey),
			slog.String("error", markErr.Error()),
		)
	}
}

func (w *Worker) flushCandlesChunked(ctx context.Context, rows []MarketCandle, batchSize int, failedScopes map[string]struct{}) (int, error) {
	batchSize = max(batchSize, 1)
	flushed := 0
	for start := 0; start < len(rows); start += batchSize {
		end := min(start+batchSize, len(rows))
		chunk := rows[start:end]
		if err := w.chWriter.WriteMarketCandles(ctx, chunk); err != nil {
			w.metrics.FlushErrors.Inc()
			// 将失败批及后续未写批涉及的全部 scope 标记失败，避免水位跳过未落盘空洞。
			seenScope := make(map[string]struct{})
			for _, r := range rows[start:] {
				scope := r.Coin + ":" + r.Interval
				if _, dup := seenScope[scope]; dup {
					continue
				}
				seenScope[scope] = struct{}{}
				failedScopes[scope] = struct{}{}
				w.markWatermarkFailed(ctx, TaskCandles, scope, err)
			}
			return flushed, fmt.Errorf("write closed candles batch (%d rows): %w", len(chunk), err)
		}
		flushed += len(chunk)
		w.metrics.CandlesFlushed.Add(uint64(len(chunk)))

		maxByScope := make(map[string]int64)
		minByScope := make(map[string]int64)
		countByScope := make(map[string]int64)
		for _, c := range chunk {
			scope := c.Coin + ":" + c.Interval
			if _, failed := failedScopes[scope]; failed {
				continue
			}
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
	}
	return flushed, nil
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
