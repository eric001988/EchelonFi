package outbox_relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/metrics"
)

const (
	headerOriginalSubject = "X-Original-Subject"
	headerOriginalStream  = "X-Original-Stream"
	headerOriginalMsgID   = "X-Original-Msg-Id"
	headerAttempts        = "X-Attempts"
	headerLastError       = "X-Last-Error"
	headerContractDigest  = "X-Contract-Digest"
	headerSchemaFP        = "X-Schema-Fingerprint"
	headerContentType     = "Content-Type"

	maxErrorLen        = 512
	defaultBatchBudget = 20 * time.Second
)

var (
	// ErrMissingStore 表示未注入 Outbox 存储门面。
	ErrMissingStore = errors.New("outbox_relay: store is required")
	// ErrMissingPublisher 表示未注入 JetStream 发布器。
	ErrMissingPublisher = errors.New("outbox_relay: publisher is required")
)

// OutboxMessage 对应 ops.msg_outbox 的零 L6 依赖领域视图。
type OutboxMessage struct {
	EventID           string
	StreamName        string
	Subject           string
	ContractDigest    string
	SchemaFingerprint string
	ContentType       string
	HeadersJSON       []byte
	PayloadPB         []byte
	Status            string
	Attempts          int32
	NextRetryAt       time.Time
	LastError         string
	CreatedAt         time.Time
}

// Store 抽象 ops.msg_outbox 的抢占与状态回写契约（由 internal/model/pg 门面实现）。
type Store interface {
	ClaimBatch(ctx context.Context, lockedBy string, contractDigests []string, limit int32) ([]OutboxMessage, error)
	MarkSent(ctx context.Context, eventID string) error
	MarkRetry(ctx context.Context, eventID string, retryDelaySec int32, lastError string) error
	MarkDead(ctx context.Context, eventID string, lastError string) error
}

// HeaderPublisher 是支持附加消息头的幂等发布器（*mq.Client 原生实现）。
type HeaderPublisher interface {
	PublishWithHeaders(ctx context.Context, subject, msgID string, payload []byte, headers map[string]string) error
}

// Deps 定义 outbox_relay 可装配依赖。
type Deps struct {
	Store        Store
	Publisher    mq.Publisher
	DLQPublisher mq.Publisher
	Metrics      *metrics.Registry
	Clock        func() time.Time
}

// RelayMetrics 记录中继器运行观测指标。
type RelayMetrics struct {
	Claimed       *metrics.Counter
	Sent          *metrics.Counter
	Retried       *metrics.Counter
	DeadLettered  *metrics.Counter
	PublishErrors *metrics.Counter
	UnknownFields *metrics.Counter
	InFlight      *metrics.Gauge
}

func newRelayMetrics(reg *metrics.Registry) RelayMetrics {
	if reg == nil {
		reg = metrics.NewRegistry("outbox-relay")
	}
	return RelayMetrics{
		Claimed:       reg.Counter("outbox_relay_claimed_total", "抢占到的 Outbox 消息总数"),
		Sent:          reg.Counter("outbox_relay_sent_total", "成功发布的 Outbox 消息总数"),
		Retried:       reg.Counter("outbox_relay_retry_total", "进入指数退避重试的 Outbox 消息总数"),
		DeadLettered:  reg.Counter("outbox_relay_dlq_total", "超限标记 dead 并转投 DLQ 的消息总数"),
		PublishErrors: reg.Counter("outbox_relay_publish_error_total", "发布到 JetStream 失败次数"),
		UnknownFields: reg.Counter("outbox_relay_unknown_fields_total", "检测到未知 protobuf 字段的原样透传消息数"),
		InFlight:      reg.Gauge("outbox_relay_inflight", "当前正在投递处理的 Outbox 消息数"),
	}
}

// Worker 实现双上下文停拉、指数退避重试与超限死信转投的 Outbox 中继器。
type Worker struct {
	cfg     Config
	store   Store
	pub     mq.Publisher
	dlqPub  mq.Publisher
	logger  *slog.Logger
	metrics RelayMetrics
	nowFn   func() time.Time

	draining atomic.Bool
	wg       sync.WaitGroup
}

// New 校验配置与依赖并创建 Worker。
func New(cfg Config, deps Deps, logger *slog.Logger) (*Worker, error) {
	if deps.Store == nil {
		return nil, ErrMissingStore
	}
	if deps.Publisher == nil {
		return nil, ErrMissingPublisher
	}
	if logger == nil {
		logger = slog.Default()
	}
	dlqPub := deps.DLQPublisher
	if dlqPub == nil {
		dlqPub = deps.Publisher
	}
	nowFn := deps.Clock
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Worker{
		cfg:     cfg.normalized(),
		store:   deps.Store,
		pub:     deps.Publisher,
		dlqPub:  dlqPub,
		logger:  logger,
		metrics: newRelayMetrics(deps.Metrics),
		nowFn:   nowFn,
	}, nil
}

// Run 兼容旧版 worker-bundle 占位签名；未接线存储门面时仅记录状态并等待 ctx 退出。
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

// RunWorker 为 Phase 3B cmd/worker-bundle 与独立 cmd/outbox-relay 提供的标准可装配入口。
func RunWorker(ctx context.Context, cfg Config, deps Deps, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	if deps.Store == nil || deps.Publisher == nil {
		logger.Warn("worker awaiting storage/mq facade wiring",
			slog.String("worker", "outbox-relay"),
			slog.Bool("has_store", deps.Store != nil),
			slog.Bool("has_publisher", deps.Publisher != nil),
		)
		<-ctx.Done()
		logger.Info("worker drained", slog.String("worker", "outbox-relay"))
		return nil
	}
	w, err := New(cfg, deps, logger)
	if err != nil {
		return err
	}
	return w.RunWithDrain(ctx, context.WithoutCancel(ctx))
}

// RunWithDrain 使用双上下文驱动中继主循环：
// - fetchCtx 取消后立即停止新的 SKIP LOCKED 抢占；
// - baseDrainCtx 在正常轮询期保持未超时，仅在进入排水阶段时派生存活预算护航在途批次完成回写。
func (w *Worker) RunWithDrain(fetchCtx, baseDrainCtx context.Context) error {
	w.logger.Info("worker started",
		slog.String("worker", "outbox-relay"),
		slog.String("instance_id", w.cfg.InstanceID),
		slog.Duration("poll_interval", w.cfg.PollInterval),
		slog.Int("batch_size", int(w.cfg.BatchSize)),
		slog.Int("max_attempts", int(w.cfg.MaxAttempts)),
	)

	timer := time.NewTimer(0)
	defer timer.Stop()

	enterDrain := func() error {
		drainCtx, cancel := context.WithTimeout(context.WithoutCancel(baseDrainCtx), w.cfg.DrainTimeout)
		defer cancel()
		return w.Drain(drainCtx)
	}

	for {
		select {
		case <-fetchCtx.Done():
			return enterDrain()
		case <-timer.C:
			if w.draining.Load() {
				return enterDrain()
			}
			processed, err := w.processOnceWithDrain(fetchCtx, baseDrainCtx)
			if err != nil && fetchCtx.Err() == nil {
				w.logger.Error("outbox relay poll cycle failed",
					slog.String("error", err.Error()),
				)
			}
			if processed >= int(w.cfg.BatchSize) && fetchCtx.Err() == nil {
				// 批次打满说明仍有积压，立即续拉避免人为睡眠放大尾延迟。
				timer.Reset(0)
				continue
			}
			timer.Reset(w.cfg.PollInterval)
		}
	}
}

// ProcessOnce 执行单轮抢占与发布，便于单元测试与定时触发。
func (w *Worker) ProcessOnce(ctx context.Context) (int, error) {
	return w.processOnceWithDrain(ctx, ctx)
}

func (w *Worker) processOnceWithDrain(fetchCtx, drainCtx context.Context) (int, error) {
	if w.draining.Load() || fetchCtx.Err() != nil {
		return 0, nil
	}
	msgs, err := w.store.ClaimBatch(fetchCtx, w.cfg.InstanceID, w.cfg.ContractDigests, w.cfg.BatchSize)
	if err != nil {
		if fetchCtx.Err() != nil {
			return 0, nil
		}
		return 0, fmt.Errorf("claim outbox batch: %w", err)
	}
	if len(msgs) == 0 {
		return 0, nil
	}

	w.metrics.Claimed.Add(uint64(len(msgs)))
	w.wg.Add(1)
	defer w.wg.Done()

	var firstErr error
	batchDeadline := w.nowFn().Add(defaultBatchBudget)
	for i, msg := range msgs {
		// 单批总预算控制在 20s 内（低于 ops.msg_outbox 30s 锁过期回收阈值），防止超时重复抢占。
		if i > 0 && !w.nowFn().Before(batchDeadline) {
			if markErr := w.store.MarkRetry(drainCtx, msg.EventID, 1, "batch time budget exceeded"); markErr != nil && firstErr == nil {
				firstErr = fmt.Errorf("release outbox %s after batch budget exceeded: %w", msg.EventID, markErr)
			}
			continue
		}
		if handleErr := w.dispatchOne(drainCtx, msg); handleErr != nil && firstErr == nil {
			firstErr = handleErr
		}
	}
	return len(msgs), firstErr
}

func (w *Worker) dispatchOne(drainCtx context.Context, msg OutboxMessage) error {
	w.metrics.InFlight.Set(w.metrics.InFlight.Load() + 1)
	defer w.metrics.InFlight.Set(w.metrics.InFlight.Load() - 1)

	// 严格禁止 DiscardUnknown：仅探测未知字段供可观测告警，始终原样透传 msg.PayloadPB。
	if envMsg, unmarshalErr := envelope.Unmarshal(msg.PayloadPB); unmarshalErr == nil {
		if envelope.HasUnknownFields(envMsg) {
			w.metrics.UnknownFields.Inc()
			w.logger.Warn("outbox envelope contains unknown fields; forwarding raw bytes intact",
				slog.String("event_id", msg.EventID),
				slog.String("subject", msg.Subject),
			)
		}
	}

	headers := parseHeadersJSON(msg.HeadersJSON)
	if msg.ContractDigest != "" {
		headers[headerContractDigest] = strings.TrimSpace(msg.ContractDigest)
	}
	if msg.SchemaFingerprint != "" {
		headers[headerSchemaFP] = strings.TrimSpace(msg.SchemaFingerprint)
	}
	if msg.ContentType != "" {
		headers[headerContentType] = msg.ContentType
	}

	sendCtx, cancelSend := context.WithTimeout(drainCtx, w.cfg.SendTimeout)
	pubErr := publishMessage(sendCtx, w.pub, msg.Subject, msg.EventID, msg.PayloadPB, headers)
	cancelSend()

	if pubErr == nil {
		if markErr := w.store.MarkSent(drainCtx, msg.EventID); markErr != nil {
			return fmt.Errorf("mark outbox %s sent: %w", msg.EventID, markErr)
		}
		w.metrics.Sent.Inc()
		return nil
	}

	w.metrics.PublishErrors.Inc()
	errText := truncateText(pubErr.Error(), maxErrorLen)
	attempts := max(msg.Attempts, 1)

	if attempts >= w.cfg.MaxAttempts {
		return w.handleDeadLetter(drainCtx, msg, attempts, errText, pubErr)
	}

	backoff := ComputeBackoff(attempts, w.cfg.BaseBackoff, w.cfg.MaxBackoff)
	delaySec := int32(math.Ceil(backoff.Seconds()))
	if delaySec < 1 {
		delaySec = 1
	}
	if markErr := w.store.MarkRetry(drainCtx, msg.EventID, delaySec, errText); markErr != nil {
		return fmt.Errorf("mark outbox %s retry: %w (publish error: %w)", msg.EventID, markErr, pubErr)
	}
	w.metrics.Retried.Inc()
	w.logger.Warn("outbox publish failed, scheduled exponential backoff retry",
		slog.String("event_id", msg.EventID),
		slog.String("subject", msg.Subject),
		slog.Int("attempts", int(attempts)),
		slog.Int("retry_delay_sec", int(delaySec)),
		slog.String("error", errText),
	)
	return nil
}

func (w *Worker) handleDeadLetter(drainCtx context.Context, msg OutboxMessage, attempts int32, errText string, pubErr error) error {
	dlqSubject := w.cfg.DLQPrefix + msg.Subject
	dlqMsgID := fmt.Sprintf("dlq:%s:%d", msg.EventID, attempts)
	dlqHeaders := map[string]string{
		headerOriginalSubject: msg.Subject,
		headerOriginalStream:  msg.StreamName,
		headerOriginalMsgID:   msg.EventID,
		headerAttempts:        strconv.Itoa(int(attempts)),
		headerLastError:       errText,
	}
	if msg.ContractDigest != "" {
		dlqHeaders[headerContractDigest] = strings.TrimSpace(msg.ContractDigest)
	}
	if msg.SchemaFingerprint != "" {
		dlqHeaders[headerSchemaFP] = strings.TrimSpace(msg.SchemaFingerprint)
	}

	dlqCtx, cancelDLQ := context.WithTimeout(drainCtx, w.cfg.SendTimeout)
	dlqErr := publishMessage(dlqCtx, w.dlqPub, dlqSubject, dlqMsgID, msg.PayloadPB, dlqHeaders)
	cancelDLQ()

	finalErr := errText
	if dlqErr != nil {
		finalErr = truncateText(fmt.Sprintf("%s; dlq_publish_failed=%s", errText, dlqErr.Error()), maxErrorLen)
		w.logger.Error("outbox dlq publish failed, marking dead for manual replay",
			slog.String("event_id", msg.EventID),
			slog.String("dlq_subject", dlqSubject),
			slog.String("error", dlqErr.Error()),
		)
	}

	if markErr := w.store.MarkDead(drainCtx, msg.EventID, finalErr); markErr != nil {
		return fmt.Errorf("mark outbox %s dead: %w (publish error: %w)", msg.EventID, markErr, pubErr)
	}
	w.metrics.DeadLettered.Inc()
	w.logger.Error("outbox message marked dead and routed to dlq",
		slog.String("event_id", msg.EventID),
		slog.String("subject", msg.Subject),
		slog.String("dlq_subject", dlqSubject),
		slog.Int("attempts", int(attempts)),
	)
	return nil
}

// Drain 进入排水态，停止接收新批次并等待所有在途投递与状态回写完成。
func (w *Worker) Drain(ctx context.Context) error {
	w.draining.Store(true)
	done := make(chan struct{})
	go func() {
		w.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		w.logger.Info("worker drained", slog.String("worker", "outbox-relay"))
		return nil
	case <-ctx.Done():
		return fmt.Errorf("outbox_relay drain timeout: %w", ctx.Err())
	}
}

// ComputeBackoff 计算指数退避间隔：base * 2^(attempt-1)，上限封顶 maxDelay。
func ComputeBackoff(attempt int32, base, maxDelay time.Duration) time.Duration {
	if base <= 0 {
		base = DefaultBaseBackoff
	}
	if maxDelay < base {
		maxDelay = base
	}
	if attempt <= 1 {
		return base
	}
	delay := base
	for range attempt - 1 {
		if delay >= maxDelay/2 {
			return maxDelay
		}
		delay *= 2
	}
	if delay > maxDelay {
		return maxDelay
	}
	return delay
}

func publishMessage(ctx context.Context, pub mq.Publisher, subject, msgID string, payload []byte, headers map[string]string) error {
	if hp, ok := pub.(HeaderPublisher); ok && len(headers) > 0 {
		if err := hp.PublishWithHeaders(ctx, subject, msgID, payload, headers); err != nil {
			return fmt.Errorf("publish with headers to %s: %w", subject, err)
		}
		return nil
	}
	if err := pub.Publish(ctx, subject, msgID, payload); err != nil {
		return fmt.Errorf("publish to %s: %w", subject, err)
	}
	return nil
}

func parseHeadersJSON(raw []byte) map[string]string {
	out := make(map[string]string)
	if len(raw) == 0 {
		return out
	}
	var parsed map[string]string
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return out
	}
	for k, v := range parsed {
		out[k] = v
	}
	return out
}

func truncateText(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}
