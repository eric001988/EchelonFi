package whale_ingest

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// GapBackfiller 按 sync_watermarks 执行限流窄窗 REST 回补，回补信号与实时 WS 走同一幂等落库函数。
type GapBackfiller struct {
	cfg      Config
	fetcher  BackfillFetcher
	persist  func(ctx context.Context, fill NormalizedWhaleFill) error
	store    SignalOutboxStore
	logger   *slog.Logger
	nowFn    func() time.Time
	queue    chan BackfillRequest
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
		cfg:     cfg,
		store:   store,
		fetcher: fetcher,
		persist: persist,
		logger:  logger,
		nowFn:   nowFn,
		queue:   make(chan BackfillRequest, 256),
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

// Schedule 非阻塞入队一个窄窗回补请求。
func (b *GapBackfiller) Schedule(req BackfillRequest) bool {
	select {
	case b.queue <- req:
		return true
	default:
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
		case req := <-b.queue:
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
	var maxTS int64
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
		if normErr != nil || skipped {
			continue
		}
		for _, leg := range legs {
			if pErr := b.persist(ctx, leg); pErr != nil {
				return fmt.Errorf("persist backfill fill tid=%d for %s: %w", leg.SourceTID, req.Key.WhaleAddress, pErr)
			}
			if leg.SignalTimeMs > maxTS {
				maxTS = leg.SignalTimeMs
			}
		}
	}
	if maxTS > 0 {
		if advErr := b.store.AdvanceWatermark(ctx, req.Key, maxTS); advErr != nil {
			return fmt.Errorf("advance watermark after backfill for %s: %w", req.Key.WhaleAddress, advErr)
		}
	}
	return nil
}
