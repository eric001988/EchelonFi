package trade_collector

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"slices"
	"strings"
	"sync"
	"time"
)

// ErrHandoverBusy 表示当前已有其他分片正在执行双活交接，遵守单分片并发上限防止 HL 429。
var ErrHandoverBusy = errors.New("trade_collector: another shard handover is in progress")

// HandoverPhase 表示五步无缝交接协议的当前阶段。
type HandoverPhase string

const (
	HandoverIdle        HandoverPhase = "idle"
	HandoverWarmingWS   HandoverPhase = "warming_ws"
	HandoverCASClaiming HandoverPhase = "cas_claiming"
	HandoverOverlap     HandoverPhase = "overlap"
	HandoverDraining    HandoverPhase = "draining"
	HandoverBackfilling HandoverPhase = "backfilling"
	HandoverActive      HandoverPhase = "active"
)

// ShardLease 对应 collector.shard_leases 领域视图。
type ShardLease struct {
	ShardID        string
	ServiceName    string
	ShardIndex     int32
	ShardCount     int32
	Network        string
	Owner          string
	DrainingOwner  string
	StandbyOwner   string
	FenceToken     int64
	HandoverAt     time.Time
	LeaseExpiresAt time.Time
	AssignedCoins  int32
}

// SyncWatermark 对应 collector.sync_watermarks 领域视图。
type SyncWatermark struct {
	TaskType              string
	Network               string
	ScopeKey              string
	LastSyncedTimeMs      int64
	EarliestCoveredTimeMs int64
	Status                string
	ConsecutiveFailures   int32
	RecordsSyncedTotal    int64
	IsTruncated           bool
	ReachedGenesis        bool
	NextRetryAt           time.Time
}

// SyncWatermarkFlagsStore 为支持截断/创世标志透传的可选水位扩展接口。
type SyncWatermarkFlagsStore interface {
	AdvanceSyncWatermarkWithFlags(ctx context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64, isTruncated, reachedGenesis bool) error
}

// LeaseStore 抽象 PG collector schema 租约、水位与宇宙表读写契约。
type LeaseStore interface {
	ClaimShardLease(ctx context.Context, shardID, serviceName string, shardIndex, shardCount int32, network, owner string, ttlSec int32) (ShardLease, error)
	RenewShardLease(ctx context.Context, shardID, owner string, fenceToken int64, ttlSec, assignedCoins int32) (ShardLease, error)
	ClearShardDrainingOwner(ctx context.Context, shardID, drainingOwner string) error
	CountActiveShardHandovers(ctx context.Context, serviceName string) (int64, error)
	GetSyncWatermark(ctx context.Context, taskType, network, scopeKey string) (SyncWatermark, bool, error)
	AdvanceSyncWatermarkMonotonic(ctx context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64) error
	MarkSyncWatermarkFailed(ctx context.Context, taskType, network, scopeKey, lastErr string) error
	ListActiveUniverseCoins(ctx context.Context, network string) ([]UniverseCoin, error)
	UpsertUniverseCoin(ctx context.Context, coin UniverseCoin) error
}

// RuntimeConfigStore 为可选热调配置读取契约（映射 ops.runtime_configs）。
type RuntimeConfigStore interface {
	GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error)
}

// CHWriter 定义 ClickHouse 显式列名批写契约（由 internal/model/ch 门面实现）。
type CHWriter interface {
	WriteMarketTradesSlice(ctx context.Context, rows []MarketTrade) error
	WriteMarketCandles(ctx context.Context, rows []MarketCandle) error
}

// MarketSource 抽象 pkg/hlsdk WS/REST 数据源，便于单元测试注入假实现。
type MarketSource interface {
	ResolveAllPerpAssets(ctx context.Context, network string) ([]UniverseCoin, error)
	CandleSnapshot(ctx context.Context, network, coin, interval string, startMs, endMs int64) ([]MarketCandle, error)
	SubscribeTrades(ctx context.Context, coins []string, onTrade func(MarketTrade)) error
	UnsubscribeAll(ctx context.Context) error
}

// ShardForCoin 使用 fnv1a_32(network + ":" + coin) % shardCount 计算稳定分片索引。
func ShardForCoin(network, coin string, shardCount int) int {
	if shardCount <= 1 {
		return 0
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(strings.ToLower(strings.TrimSpace(network))))
	_, _ = h.Write([]byte(":"))
	_, _ = h.Write([]byte(coin))
	return int(h.Sum32() % uint32(shardCount)) //nolint:gosec // shardCount 经校验为正整数 1..64
}

// FilterCoinsForShard 去重排序后返回属于指定分片的币种列表。
func FilterCoinsForShard(network string, coins []string, shardIndex, shardCount int) []string {
	seen := make(map[string]struct{}, len(coins))
	out := make([]string, 0, len(coins)/max(shardCount, 1)+1)
	for _, coin := range coins {
		c := strings.TrimSpace(coin)
		if c == "" {
			continue
		}
		if _, dup := seen[c]; dup {
			continue
		}
		seen[c] = struct{}{}
		if ShardForCoin(network, c, shardCount) == shardIndex {
			out = append(out, c)
		}
	}
	slices.Sort(out)
	return out
}

// HandoverCallbacks 提供五步交接过程中由 Worker 执行的排水与回补钩子。
type HandoverCallbacks struct {
	WarmupSubscribe func(ctx context.Context, coins []string) error
	StopSubscribe   func(ctx context.Context) error
	FinalFlush      func(ctx context.Context) (maxFillTimeMs int64, flushedCount int64, err error)
	BackfillWindow  func(ctx context.Context, fromMs, toMs int64) (maxFillTimeMs int64, added int64, err error)
}

// HandoverManager 实现基于 collector.shard_leases 的五步无缝交接状态机。
type HandoverManager struct {
	cfg   Config
	store LeaseStore
	nowFn func() time.Time

	mu          sync.RWMutex
	phase       HandoverPhase
	fenceToken  int64
	activeCoins []string
	transitions []HandoverPhase
}

// NewHandoverManager 创建五步交接状态机。
func NewHandoverManager(cfg Config, store LeaseStore, nowFn func() time.Time) *HandoverManager {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &HandoverManager{
		cfg:   cfg,
		store: store,
		nowFn: nowFn,
		phase: HandoverIdle,
	}
}

// Phase 返回当前交接状态。
func (m *HandoverManager) Phase() HandoverPhase {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.phase
}

// FenceToken 返回当前持有的租约栅栏令牌。
func (m *HandoverManager) FenceToken() int64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.fenceToken
}

// Transitions 返回状态变更轨迹（供观测与测试断言）。
func (m *HandoverManager) Transitions() []HandoverPhase {
	m.mu.RLock()
	defer m.mu.RUnlock()
	cp := make([]HandoverPhase, len(m.transitions))
	copy(cp, m.transitions)
	return cp
}

func (m *HandoverManager) setPhase(p HandoverPhase) {
	m.mu.Lock()
	m.phase = p
	m.transitions = append(m.transitions, p)
	m.mu.Unlock()
}

// AcquireAndHandover 执行步骤 1~3 及步骤 5（新实例接管）：
// 1. 预热 WS 并等待 WarmupDuration；
// 2. 校验全局单分片并发交接约束并 CAS 抢占租约（fence_token+1）；
// 3. 维持 OverlapDuration 双活重叠窗（依赖 ReplacingMergeTree 天然去重）；
// 5. 读取 sync_watermarks 异步执行窄窗回补并单调推进水位。
func (m *HandoverManager) AcquireAndHandover(ctx context.Context, coins []string, cb HandoverCallbacks) (ShardLease, error) {
	// 步骤 1：预热 WS 订阅。
	m.setPhase(HandoverWarmingWS)
	if cb.WarmupSubscribe != nil {
		if err := cb.WarmupSubscribe(ctx, coins); err != nil {
			m.setPhase(HandoverIdle)
			return ShardLease{}, fmt.Errorf("handover step 1 warmup subscribe: %w", err)
		}
	}
	if err := sleepWithCtx(ctx, m.cfg.WarmupDuration); err != nil {
		m.setPhase(HandoverIdle)
		return ShardLease{}, fmt.Errorf("handover step 1 warmup wait: %w", err)
	}

	// 步骤 2：校验单分片交接并发上限并 CAS 抢占租约。
	m.setPhase(HandoverCASClaiming)
	activeHandovers, err := m.store.CountActiveShardHandovers(ctx, ServiceName)
	if err != nil {
		m.setPhase(HandoverIdle)
		return ShardLease{}, fmt.Errorf("handover step 2 count active handovers: %w", err)
	}
	if activeHandovers > 0 {
		m.setPhase(HandoverIdle)
		return ShardLease{}, ErrHandoverBusy
	}

	ttlSec := max(int32(m.cfg.LeaseTTL.Seconds()), 1)
	lease, err := m.store.ClaimShardLease(
		ctx,
		m.cfg.ShardID(),
		ServiceName,
		int32(m.cfg.ShardIndex), //nolint:gosec // 校验范围 0..63
		int32(m.cfg.ShardCount), //nolint:gosec // 校验范围 1..64
		m.cfg.Network,
		m.cfg.InstanceID,
		ttlSec,
	)
	if err != nil {
		m.setPhase(HandoverIdle)
		return ShardLease{}, fmt.Errorf("handover step 2 claim shard lease: %w", err)
	}

	m.mu.Lock()
	m.fenceToken = lease.FenceToken
	m.activeCoins = append([]string(nil), coins...)
	m.mu.Unlock()

	// 步骤 3：进入双活重叠窗。
	m.setPhase(HandoverOverlap)
	if err = sleepWithCtx(ctx, m.cfg.OverlapDuration); err != nil {
		return lease, fmt.Errorf("handover step 3 overlap wait: %w", err)
	}

	// 步骤 5：基于 sync_watermarks 执行窄窗回补并单调推进水位。
	m.setPhase(HandoverBackfilling)
	if cb.BackfillWindow != nil {
		wm, found, wmErr := m.store.GetSyncWatermark(ctx, TaskTradesSlice, m.cfg.Network, m.cfg.ShardScopeKey())
		if wmErr != nil {
			m.setPhase(HandoverActive)
			return lease, fmt.Errorf("handover step 5 load watermark: %w", wmErr)
		}
		nowMs := m.nowFn().UnixMilli()
		fromMs := nowMs - m.cfg.BackfillLookbackMs
		if found && wm.LastSyncedTimeMs > 0 {
			fromMs = max(wm.LastSyncedTimeMs-m.cfg.BackfillLookbackMs, 0)
		}
		maxTS, added, bfErr := cb.BackfillWindow(ctx, fromMs, nowMs)
		if bfErr != nil {
			if !isShutdownCancel(ctx, bfErr) {
				if markErr := m.store.MarkSyncWatermarkFailed(ctx, TaskTradesSlice, m.cfg.Network, m.cfg.ShardScopeKey(), bfErr.Error()); markErr != nil && !isShutdownCancel(ctx, markErr) {
					return lease, fmt.Errorf("handover step 5 backfill failed: %w (mark failed: %w)", bfErr, markErr)
				}
			}
			m.setPhase(HandoverActive)
			return lease, fmt.Errorf("handover step 5 backfill failed: %w", bfErr)
		}
		if maxTS > 0 {
			if advErr := m.store.AdvanceSyncWatermarkMonotonic(ctx, TaskTradesSlice, m.cfg.Network, m.cfg.ShardScopeKey(), maxTS, fromMs, added); advErr != nil {
				return lease, fmt.Errorf("handover step 5 advance watermark: %w", advErr)
			}
		}
	}

	m.setPhase(HandoverActive)
	return lease, nil
}

// DrainHandover 执行步骤 4（旧实例有序排空关停）：
// ① 停订并关闭 WS -> ② 末次 CH 批刷（失败严禁推进水位） -> ③ 推进水位（仅成功时） -> ④ 清空 draining_owner。
func (m *HandoverManager) DrainHandover(ctx context.Context, cb HandoverCallbacks) error {
	m.setPhase(HandoverDraining)

	var errs []error
	if cb.StopSubscribe != nil {
		if err := cb.StopSubscribe(ctx); err != nil {
			errs = append(errs, fmt.Errorf("handover step 4 stop subscribe: %w", err))
		}
	}

	if cb.FinalFlush != nil {
		maxTS, flushed, err := cb.FinalFlush(ctx)
		if err != nil {
			// 红线：末次批刷失败严禁推进水位线！
			errs = append(errs, fmt.Errorf("handover step 4 final flush: %w", err))
			if !isShutdownCancel(ctx, err) {
				if markErr := m.store.MarkSyncWatermarkFailed(ctx, TaskTradesSlice, m.cfg.Network, m.cfg.ShardScopeKey(), err.Error()); markErr != nil && !isShutdownCancel(ctx, markErr) {
					errs = append(errs, fmt.Errorf("handover step 4 mark watermark failed: %w", markErr))
				}
			}
			return errors.Join(errs...)
		}
		if maxTS > 0 {
			if advErr := m.store.AdvanceSyncWatermarkMonotonic(ctx, TaskTradesSlice, m.cfg.Network, m.cfg.ShardScopeKey(), maxTS, maxTS, flushed); advErr != nil {
				errs = append(errs, fmt.Errorf("handover step 4 advance watermark: %w", advErr))
			}
		}
	}

	if clearErr := m.store.ClearShardDrainingOwner(ctx, m.cfg.ShardID(), m.cfg.InstanceID); clearErr != nil {
		errs = append(errs, fmt.Errorf("handover step 4 clear draining owner: %w", clearErr))
	}

	m.setPhase(HandoverIdle)
	return errors.Join(errs...)
}

func sleepWithCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return fmt.Errorf("wait cancelled: %w", ctx.Err())
	case <-timer.C:
		return nil
	}
}
