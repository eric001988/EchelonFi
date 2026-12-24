package whale_ingest

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// GapBackfiller 按 sync_watermarks 执行限流窄窗 REST 回补，回补信号与实时 WS 走同一幂等落库函数。
type GapBackfiller struct {
	cfg            Config
	fetcher        BackfillFetcher
	persist        func(ctx context.Context, fill NormalizedWhaleFill) error
	store          SignalOutboxStore
	logger         *slog.Logger
	nowFn          func() time.Time
	onNormalizeErr func()
	queue          chan WhaleKey

	mu       sync.Mutex
	inflight map[WhaleKey]BackfillRequest
}

// NewGapBackfiller 创建窄窗回补器。
func NewGapBackfiller(
	cfg Config,
	store SignalOutboxStore,
	fetcher BackfillFetcher,
	persist func(ctx context.Context, fill NormalizedWhaleFill) error,
	logger *slog.Logger,
	nowFn func() time.Time,
) *GapBackfiller {
	if logger == nil {
		logger = slog.Default()
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &GapBackfiller{
		cfg:      cfg,
		store:    store,
		fetcher:  fetcher,
		persist:  persist,
		logger:   logger,
		nowFn:    nowFn,
		queue:    make(chan WhaleKey, 256),
		inflight: make(map[WhaleKey]BackfillRequest),
	}
}

// ComputeBackfillWindow 计算窄窗回补时间范围：[max(watermark - overlap, now - maxLookback), now]。
func ComputeBackfillWindow(lastWatermarkMs int64, hasWatermark bool, nowMs int64, overlap, maxLookback time.Duration) (fromMs, toMs int64, capped bool) {
	toMs = nowMs
	floorMs := max(nowMs-maxLookback.Milliseconds(), 0)
	if !hasWatermark || lastWatermarkMs <= 0 {
		return floorMs, toMs, false
	}
	rawFrom := max(lastWatermarkMs-overlap.Milliseconds(), 0)
	if rawFrom < floorMs {
		return floorMs, toMs, true
	}
	return rawFrom, toMs, false
}

// Schedule 非阻塞入队一个窄窗回补请求；同一巨鲸在队列中存在未执行请求时合并时间窗口去重。
func (b *GapBackfiller) Schedule(req BackfillRequest) bool {
	b.mu.Lock()
	if existing, exists := b.inflight[req.Key]; exists {
		if req.FromTimeMs < existing.FromTimeMs {
			existing.FromTimeMs = req.FromTimeMs
		}
		if req.ToTimeMs > existing.ToTimeMs {
			existing.ToTimeMs = req.ToTimeMs
		}
		b.inflight[req.Key] = existing
		b.mu.Unlock()
		return true
	}
	b.inflight[req.Key] = req
	b.mu.Unlock()

	select {
	case b.queue <- req.Key:
		return true
	default:
		b.mu.Lock()
		delete(b.inflight, req.Key)
		b.mu.Unlock()
		b.logger.Warn("whale_ingest backfill queue full, dropping request",
			slog.String("whale", req.Key.WhaleAddress),
			slog.String("reason", req.Reason),
		)
		return false
	}
}

// Run 消费回补队列并按令牌桶速率（默认 4 req/s）调用 REST userFillsByTime。
func (b *GapBackfiller) Run(ctx context.Context) error {
	if b.fetcher == nil {
		<-ctx.Done()
		return nil
	}
	interval := time.Second / time.Duration(max(b.cfg.BackfillRateLimitRPS, 1))
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case key := <-b.queue:
			b.mu.Lock()
			req, ok := b.inflight[key]
			delete(b.inflight, key)
			b.mu.Unlock()
			if !ok {
				continue
			}
			select {
			case <-ctx.Done():
				return nil
			case <-ticker.C:
			}
			if err := b.ProcessOne(ctx, req); err != nil {
				b.logger.Warn("whale_ingest backfill request failed",
					slog.String("whale", req.Key.WhaleAddress),
					slog.String("reason", req.Reason),
					slog.String("error", err.Error()),
				)
			}
		}
	}
}

// ProcessOne 执行单次窄窗回补与单调水位推进。
// 单条落库或归一化失败会记录日志并继续处理后续 tid，仅在整窗全部落库成功后再推进水位。
func (b *GapBackfiller) ProcessOne(ctx context.Context, req BackfillRequest) error {
	if req.Key.SignalNetwork != b.cfg.SignalNetwork {
		return fmt.Errorf("%w: backfiller=%s req=%s", ErrNetworkMismatch, b.cfg.SignalNetwork, req.Key.SignalNetwork)
	}
	if b.fetcher == nil {
		return nil
	}
	fills, err := b.fetcher.FetchUserFills(ctx, req.Key.SignalNetwork, req.Key.WhaleAddress, req.FromTimeMs, req.ToTimeMs)
	if err != nil {
		if markErr := b.store.MarkWatermarkFailed(ctx, req.Key, err.Error()); markErr != nil {
			b.logger.Warn("mark whale watermark failed error", slog.String("error", markErr.Error()))
		}
		return fmt.Errorf("fetch backfill fills for %s: %w", req.Key.WhaleAddress, err)
	}

	nowMs := b.nowFn().UnixMilli()
	var (
		maxTS    int64
		errs     []error
		hasError bool
	)
	var persistedCount int64
	for _, raw := range fills {
		legs, skipped, normErr := NormalizeUserFill(
			req.Key.SignalNetwork,
			req.Key.WhaleAddress,
			raw,
			0,
			nowMs,
			0,
			false,
			IngestSourceBackfill,
		)
		if normErr != nil {
			if b.onNormalizeErr != nil {
				b.onNormalizeErr()
			}
			b.logger.Warn("whale_ingest normalize backfill fill failed",
				slog.String("whale", req.Key.WhaleAddress),
				slog.Uint64("tid", raw.TID),
				slog.String("error", normErr.Error()),
			)
			continue
		}
		if skipped {
			continue
		}
		for _, leg := range legs {
			if pErr := b.persist(ctx, leg); pErr != nil {
				hasError = true
				errs = append(errs, fmt.Errorf("persist backfill fill tid=%d for %s: %w", leg.SourceTID, req.Key.WhaleAddress, pErr))
				continue
			}
			persistedCount++
			if leg.SignalTimeMs > maxTS {
				maxTS = leg.SignalTimeMs
			}
		}
	}
	if hasError {
		joined := errors.Join(errs...)
		if markErr := b.store.MarkWatermarkFailed(ctx, req.Key, joined.Error()); markErr != nil {
			b.logger.Warn("mark whale watermark failed error", slog.String("error", markErr.Error()))
		}
		return joined
	}
	advTS := maxTS
	if advTS <= 0 {
		// 整窗无错误但无新成交时仍推进水位清除历史 failed 状态，避免僵尸地址永不恢复 ok。
		advTS = max(req.ToTimeMs-5000, 1)
	}
	var advErr error
	if ext, ok := b.store.(interface {
		AdvanceWatermarkWithDelta(ctx context.Context, key WhaleKey, syncedTimeMs, delta int64) error
	}); ok {
		advErr = ext.AdvanceWatermarkWithDelta(ctx, req.Key, advTS, persistedCount)
	} else {
		advErr = b.store.AdvanceWatermark(ctx, req.Key, advTS)
	}
	if advErr != nil {
		return fmt.Errorf("advance watermark after backfill for %s: %w", req.Key.WhaleAddress, advErr)
	}
	return nil
}
