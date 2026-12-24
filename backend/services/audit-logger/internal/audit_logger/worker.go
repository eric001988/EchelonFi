package audit_logger

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/metrics"
)

var (
	// ErrMissingConsumer 表示未注入 JetStream Pull 消费者。
	ErrMissingConsumer = errors.New("audit_logger: pull consumer is required")
	// ErrMissingCHWriter 表示未注入 ClickHouse 批写门面。
	ErrMissingCHWriter = errors.New("audit_logger: clickhouse log writer is required")
)

// Deps 定义 audit_logger 可装配依赖。
type Deps struct {
	Consumer mq.PullConsumer
	CHWriter CHLogWriter
	OpsSink  OpsLogSink
	Metrics  *metrics.Registry
	Clock    func() time.Time
}

type auditMetrics struct {
	Received      *metrics.Counter
	FlushedCH     *metrics.Counter
	FlushedOps    *metrics.Counter
	FlushErrors   *metrics.Counter
	DecodeErrors  *metrics.Counter
	UnknownFields *metrics.Counter
	Buffered      *metrics.Gauge
}

func newAuditMetrics(reg *metrics.Registry) auditMetrics {
	if reg == nil {
		reg = metrics.NewRegistry("audit-logger")
	}
	return auditMetrics{
		Received:      reg.Counter("audit_logger_received_total", "接收到的审计消息总数"),
		FlushedCH:     reg.Counter("audit_logger_flushed_ch_total", "批量写入 ClickHouse 的审计日志行数"),
		FlushedOps:    reg.Counter("audit_logger_flushed_ops_total", "路由写入附加操作日志存储的行数"),
		FlushErrors:   reg.Counter("audit_logger_flush_error_total", "批刷失败次数"),
		DecodeErrors:  reg.Counter("audit_logger_decode_error_total", "审计消息解码失败次数"),
		UnknownFields: reg.Counter("audit_logger_unknown_fields_total", "含未知 protobuf 字段的审计信封数量"),
		Buffered:      reg.Gauge("audit_logger_buffered", "当前待刷盘内存缓冲行数"),
	}
}

type pendingEntry struct {
	row UserOperationLog
	msg mq.Message
}

// Worker 实现内存批缓冲、刷盘成功后再 Ack 与 Drain 刷尽排空。
type Worker struct {
	cfg           Config
	consumer      mq.PullConsumer
	chWriter      CHLogWriter
	opsSink       OpsLogSink
	opsEventTypes map[string]struct{}
	logger        *slog.Logger
	metrics       auditMetrics
	nowFn         func() time.Time

	mu       sync.Mutex
	buf      []pendingEntry
	flushMu  sync.Mutex
	draining atomic.Bool
}

// New 创建 audit_logger Worker。
func New(cfg Config, deps Deps, logger *slog.Logger) (*Worker, error) {
	if deps.Consumer == nil {
		return nil, ErrMissingConsumer
	}
	if deps.CHWriter == nil {
		return nil, ErrMissingCHWriter
	}
	if logger == nil {
		logger = slog.Default()
	}
	norm := cfg.normalized()
	opsSet := make(map[string]struct{}, len(norm.OpsEventTypes))
	for _, t := range norm.OpsEventTypes {
		opsSet[t] = struct{}{}
	}
	nowFn := deps.Clock
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Worker{
		cfg:           norm,
		consumer:      deps.Consumer,
		chWriter:      deps.CHWriter,
		opsSink:       deps.OpsSink,
		opsEventTypes: opsSet,
		logger:        logger,
		metrics:       newAuditMetrics(deps.Metrics),
		nowFn:         nowFn,
		buf:           make([]pendingEntry, 0, norm.BatchSize),
	}, nil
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

// RunWorker 为 Phase 3B cmd/worker-bundle 与独立 cmd/audit-logger 提供的标准可装配入口。
func RunWorker(ctx context.Context, cfg Config, deps Deps, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	if deps.Consumer == nil || deps.CHWriter == nil {
		logger.Warn("worker awaiting mq/clickhouse facade wiring",
			slog.String("worker", "audit-logger"),
			slog.Bool("has_consumer", deps.Consumer != nil),
			slog.Bool("has_ch_writer", deps.CHWriter != nil),
		)
		<-ctx.Done()
		logger.Info("worker drained", slog.String("worker", "audit-logger"))
		return nil
	}
	w, err := New(cfg, deps, logger)
	if err != nil {
		return err
	}
	return w.RunWithDrain(ctx, context.WithoutCancel(ctx))
}

// RunWithDrain 使用双上下文驱动 Pull 消费与批刷：
// - fetchCtx 取消后立即停止 Fetch；
// - baseDrainCtx 在运行期保持未超时，仅在进入排水态时才创建 DrainTimeout 预算护航刷盘与 Ack。
func (w *Worker) RunWithDrain(fetchCtx, baseDrainCtx context.Context) error {
	w.logger.Info("worker started",
		slog.String("worker", "audit-logger"),
		slog.String("stream", w.cfg.Stream),
		slog.String("durable", w.cfg.Durable),
		slog.Int("batch_size", w.cfg.BatchSize),
		slog.Duration("flush_interval", w.cfg.FlushInterval),
	)

	ticker := time.NewTicker(w.cfg.FlushInterval)
	defer ticker.Stop()

	enterDrain := func() error {
		drainCtx, cancel := context.WithTimeout(context.WithoutCancel(baseDrainCtx), w.cfg.DrainTimeout)
		defer cancel()
		return w.Drain(drainCtx)
	}

	for fetchCtx.Err() == nil && !w.draining.Load() {
		select {
		case <-fetchCtx.Done():
			return enterDrain()
		case <-ticker.C:
			flushCtx, cancel := context.WithTimeout(baseDrainCtx, w.cfg.FlushTimeout)
			if err := w.Flush(flushCtx); err != nil {
				w.logger.Error("audit_logger periodic flush failed", slog.String("error", err.Error()))
			}
			cancel()
		default:
			if err := w.fetchOnce(fetchCtx, baseDrainCtx); err != nil && fetchCtx.Err() == nil {
				w.logger.Error("audit_logger fetch failed", slog.String("error", err.Error()))
				timer := time.NewTimer(250 * time.Millisecond)
				select {
				case <-fetchCtx.Done():
					timer.Stop()
				case <-timer.C:
				}
			}
		}
	}
	return enterDrain()
}

func (w *Worker) fetchOnce(fetchCtx, drainCtx context.Context) error {
	remainingCap := w.remainingBufferCap()
	if remainingCap <= 0 {
		flushCtx, cancel := context.WithTimeout(drainCtx, w.cfg.FlushTimeout)
		defer cancel()
		return w.Flush(flushCtx)
	}
	batchLimit := min(w.cfg.BatchSize, remainingCap)
	msgs, err := w.consumer.Fetch(fetchCtx, batchLimit)
	if err != nil {
		if fetchCtx.Err() != nil {
			return nil
		}
		return fmt.Errorf("fetch audit messages: %w", err)
	}
	if len(msgs) == 0 {
		return nil
	}

	nowMs := w.nowFn().UnixMilli()
	shouldFlush := false
	for _, msg := range msgs {
		w.metrics.Received.Inc()
		row, hasUnknown, parseErr := ParseAuditMessage(msg, nowMs)
		if hasUnknown {
			w.metrics.UnknownFields.Inc()
		}
		if parseErr != nil {
			w.metrics.DecodeErrors.Inc()
			w.logger.Error("audit_logger decode failed, naking message",
				slog.String("msg_id", msg.ID()),
				slog.String("subject", msg.Subject()),
				slog.String("error", parseErr.Error()),
			)
			if nakErr := msg.Nak(drainCtx); nakErr != nil {
				w.logger.Warn("audit_logger nak failed", slog.String("error", nakErr.Error()))
			}
			continue
		}
		w.mu.Lock()
		w.buf = append(w.buf, pendingEntry{row: row, msg: msg})
		bufLen := len(w.buf)
		w.metrics.Buffered.Set(int64(bufLen))
		if bufLen >= w.cfg.BatchSize {
			shouldFlush = true
		}
		w.mu.Unlock()
	}

	if shouldFlush {
		flushCtx, cancel := context.WithTimeout(drainCtx, w.cfg.FlushTimeout)
		defer cancel()
		return w.Flush(flushCtx)
	}
	return nil
}

// Flush 强制刷盘当前内存缓冲内全部记录，仅在写入成功后才逐条 Ack。
// 若写入失败，严禁提前 Ack，而是执行 Nak 交由 JetStream 重投。
func (w *Worker) Flush(ctx context.Context) error {
	w.flushMu.Lock()
	defer w.flushMu.Unlock()

	for {
		batch := w.takeBatch(w.cfg.BatchSize)
		if len(batch) == 0 {
			return nil
		}

		rows := make([]UserOperationLog, len(batch))
		for i := range batch {
			rows[i] = batch[i].row
		}

		if err := w.writeWithRetry(ctx, rows); err != nil {
			w.metrics.FlushErrors.Inc()
			for i := range batch {
				if nakErr := batch[i].msg.Nak(ctx); nakErr != nil {
					w.logger.Warn("audit_logger nak after flush failure failed",
						slog.String("msg_id", batch[i].msg.ID()),
						slog.String("error", nakErr.Error()),
					)
				}
			}
			return err
		}
		w.metrics.FlushedCH.Add(uint64(len(rows)))

		if w.opsSink != nil {
			opsRows := w.filterOpsRows(rows)
			if len(opsRows) > 0 {
				if err := w.writeOpsWithRetry(ctx, opsRows); err != nil {
					w.metrics.FlushErrors.Inc()
					for i := range batch {
						if nakErr := batch[i].msg.Nak(ctx); nakErr != nil {
							w.logger.Warn("audit_logger nak after ops sink failure failed",
								slog.String("msg_id", batch[i].msg.ID()),
								slog.String("error", nakErr.Error()),
							)
						}
					}
					return err
				}
				w.metrics.FlushedOps.Add(uint64(len(opsRows)))
			}
		}

		// 只有持久化全部成功后才确认 Ack，保证至少一次零丢失语义。
		for i := range batch {
			if ackErr := batch[i].msg.Ack(ctx); ackErr != nil {
				w.logger.Warn("audit_logger ack failed",
					slog.String("msg_id", batch[i].msg.ID()),
					slog.String("error", ackErr.Error()),
				)
			}
		}
	}
}

// Drain 停止拉取新消息，刷尽内存缓冲内全部记录并确认 Ack，最后排空底层消费者。
func (w *Worker) Drain(ctx context.Context) error {
	w.draining.Store(true)
	flushErr := w.Flush(ctx)
	drainErr := w.consumer.Drain(ctx)
	if flushErr != nil || drainErr != nil {
		return errors.Join(flushErr, drainErr)
	}
	w.logger.Info("worker drained", slog.String("worker", "audit-logger"))
	return nil
}

func (w *Worker) remainingBufferCap() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.cfg.BufferCap - len(w.buf)
}

func (w *Worker) takeBatch(limit int) []pendingEntry {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.buf) == 0 {
		return nil
	}
	n := min(limit, len(w.buf))
	batch := make([]pendingEntry, n)
	copy(batch, w.buf[:n])
	clear(w.buf[:n])
	remaining := copy(w.buf, w.buf[n:])
	clear(w.buf[remaining:])
	w.buf = w.buf[:remaining]
	w.metrics.Buffered.Set(int64(len(w.buf)))
	return batch
}

func (w *Worker) filterOpsRows(rows []UserOperationLog) []UserOperationLog {
	if len(w.opsEventTypes) == 0 {
		return nil
	}
	out := make([]UserOperationLog, 0)
	for _, r := range rows {
		if _, ok := w.opsEventTypes[r.OperationType]; ok {
			out = append(out, r)
		}
	}
	return out
}

func (w *Worker) writeWithRetry(ctx context.Context, rows []UserOperationLog) error {
	var lastErr error
	attempts := 1 + w.cfg.MaxRetries
	for attempt := range attempts {
		if err := w.chWriter.WriteUserOperationLogs(ctx, rows); err != nil {
			lastErr = err
		} else {
			return nil
		}
		if attempt == attempts-1 {
			break
		}
		delay := w.cfg.RetryBaseDelay * time.Duration(1<<attempt)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("audit_logger ch flush cancelled: %w (last error: %w)", ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
	return fmt.Errorf("audit_logger ch flush failed after %d retries: %w", w.cfg.MaxRetries, lastErr)
}

func (w *Worker) writeOpsWithRetry(ctx context.Context, rows []UserOperationLog) error {
	var lastErr error
	attempts := 1 + w.cfg.MaxRetries
	for attempt := range attempts {
		if err := w.opsSink.WriteOperationLogs(ctx, rows); err != nil {
			lastErr = err
		} else {
			return nil
		}
		if attempt == attempts-1 {
			break
		}
		delay := w.cfg.RetryBaseDelay * time.Duration(1<<attempt)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("audit_logger ops sink flush cancelled: %w (last error: %w)", ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
	return fmt.Errorf("audit_logger ops sink flush failed after %d retries: %w", w.cfg.MaxRetries, lastErr)
}
