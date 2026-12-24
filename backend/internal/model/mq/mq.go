// Package mq 提供 NATS JetStream 流拓扑幂等创建、幂等发布、双上下文 Pull 消费与优雅排水。
package mq

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

const (
	// DefaultURL 为 0.0.2 独立 NATS JetStream 开发地址。
	DefaultURL = "nats://127.0.0.1:24222"
	// DefaultConnectTimeout 为建连超时。
	DefaultConnectTimeout = 5 * time.Second
	// DefaultMaxDeliver 为单条消息默认最大投递次数，超限转投 DLQ。
	DefaultMaxDeliver = 5
	// DefaultAckWait 为消费者确认超时。
	DefaultAckWait = 30 * time.Second
	// DefaultMaxAckPending 为单消费者最大在途未确认数。
	DefaultMaxAckPending = 64
	// DefaultBatchSize 为单次拉取默认批量。
	DefaultBatchSize = 16
	// DefaultFetchTimeout 为单次拉取等待超时。
	DefaultFetchTimeout = time.Second
	// DefaultDLQPrefix 为死信主题前缀（dlq.<subject>）。
	DefaultDLQPrefix = "dlq."

	// StreamCmdWork 为命令队列流（WorkQueue）。
	StreamCmdWork = "CMD_WORK"
	// StreamExecFast 为高优急停/快轨执行流（WorkQueue）。
	StreamExecFast = "EXEC_FAST"
	// StreamEvtDomain 为领域事件流（Limits）。
	StreamEvtDomain = "EVT_DOMAIN"
	// StreamAuditLog 为审计日志流（Limits）。
	StreamAuditLog = "AUDIT_LOG"
	// StreamDLQEvents 为死信归档流（Limits）。
	StreamDLQEvents = "DLQ_EVENTS"

	headerOriginalSubject = "X-Original-Subject"
	headerOriginalStream  = "X-Original-Stream"
	headerOriginalMsgID   = "X-Original-Msg-Id"
	headerDeliverCount    = "X-Deliver-Count"
	headerLastError       = "X-Last-Error"

	bytesPerMB = 1024 * 1024
	bytesPerGB = 1024 * bytesPerMB
)

var (
	// ErrEmptyURL 表示未配置 NATS 连接地址。
	ErrEmptyURL = errors.New("nats url is empty")
	// ErrEmptySubject 表示发布主题为空。
	ErrEmptySubject = errors.New("nats subject is empty")
	// ErrEmptyMessageID 表示幂等发布缺失 Nats-Msg-Id。
	ErrEmptyMessageID = errors.New("nats message id is required for idempotent publish")
	// ErrInvalidConsumerConfig 表示 Pull 消费者配置缺失必填项。
	ErrInvalidConsumerConfig = errors.New("invalid pull consumer config")
)

// Message 表示一条待确认的队列消息。
type Message interface {
	ID() string
	Subject() string
	Payload() []byte
	Ack(ctx context.Context) error
	Nak(ctx context.Context) error
	InProgress(ctx context.Context) error
}

// Publisher 定义幂等消息发布接口。
type Publisher interface {
	Publish(ctx context.Context, subject, msgID string, payload []byte) error
}

// PullConsumer 定义支持精确停拉与在途排水的 Pull 消费者接口。
type PullConsumer interface {
	Fetch(ctx context.Context, batch int) ([]Message, error)
	Drain(ctx context.Context) error
}

// StreamSpec 描述单条 JetStream 正交 Stream 的强约束配置。
type StreamSpec struct {
	Name       string
	Subjects   []string
	Retention  jetstream.RetentionPolicy
	Storage    jetstream.StorageType
	Discard    jetstream.DiscardPolicy
	MaxAge     time.Duration
	MaxBytes   int64
	MaxMsgs    int64
	MaxMsgSize int32
	Duplicates time.Duration
}

// DefaultStreams 返回系统全部 5 条正交 JetStream Stream 拓扑定义。
func DefaultStreams() []StreamSpec {
	return []StreamSpec{
		{
			Name:       StreamCmdWork,
			Subjects:   []string{"cmd.>"},
			Retention:  jetstream.WorkQueuePolicy,
			Storage:    jetstream.FileStorage,
			Discard:    jetstream.DiscardNew,
			MaxAge:     7 * 24 * time.Hour,
			MaxBytes:   bytesPerGB,
			Duplicates: 2 * time.Minute,
		},
		{
			Name:       StreamExecFast,
			Subjects:   []string{"fast.>"},
			Retention:  jetstream.WorkQueuePolicy,
			Storage:    jetstream.FileStorage,
			Discard:    jetstream.DiscardNew,
			MaxAge:     24 * time.Hour,
			MaxBytes:   512 * bytesPerMB,
			Duplicates: 2 * time.Minute,
		},
		{
			Name:       StreamEvtDomain,
			Subjects:   []string{"evt.>"},
			Retention:  jetstream.LimitsPolicy,
			Storage:    jetstream.FileStorage,
			Discard:    jetstream.DiscardOld,
			MaxAge:     7 * 24 * time.Hour,
			MaxBytes:   2 * bytesPerGB,
			MaxMsgs:    2_000_000,
			MaxMsgSize: 2 * 1024 * 1024,
			Duplicates: 2 * time.Minute,
		},
		{
			Name:       StreamAuditLog,
			Subjects:   []string{"audit.>"},
			Retention:  jetstream.LimitsPolicy,
			Storage:    jetstream.FileStorage,
			Discard:    jetstream.DiscardNew,
			MaxAge:     7 * 24 * time.Hour,
			MaxBytes:   2 * bytesPerGB,
			MaxMsgs:    2_000_000,
			MaxMsgSize: 2 * 1024 * 1024,
			Duplicates: 5 * time.Minute,
		},
		{
			Name:       StreamDLQEvents,
			Subjects:   []string{"dlq.>"},
			Retention:  jetstream.LimitsPolicy,
			Storage:    jetstream.FileStorage,
			Discard:    jetstream.DiscardOld,
			MaxAge:     30 * 24 * time.Hour,
			MaxBytes:   bytesPerGB,
			MaxMsgs:    2_000_000,
			MaxMsgSize: 2 * 1024 * 1024,
			Duplicates: 5 * time.Minute,
		},
	}
}

// Config 定义 NATS JetStream 连接配置。
type Config struct {
	URL            string
	Name           string
	ConnectTimeout time.Duration
}

// LoadConfigFromEnv 从环境变量加载 NATS 配置。
// 支持 NATS_URL、NATS_CLIENT_NAME。
func LoadConfigFromEnv() Config {
	url := strings.TrimSpace(os.Getenv("NATS_URL"))
	if url == "" {
		url = DefaultURL
	}
	name := strings.TrimSpace(os.Getenv("NATS_CLIENT_NAME"))
	if name == "" {
		name = "echelonfi-backend"
	}
	return Config{
		URL:            url,
		Name:           name,
		ConnectTimeout: DefaultConnectTimeout,
	}
}

// Client 封装 NATS 连接与 JetStream 流/发布/消费管理。
type Client struct {
	nc  *nats.Conn
	js  jetstream.JetStream
	cfg Config
}

var _ Publisher = (*Client)(nil)

// Open 建立 NATS 连接并初始化 JetStream 上下文。
func Open(ctx context.Context, cfg Config) (*Client, error) {
	cfg.URL = strings.TrimSpace(cfg.URL)
	if cfg.URL == "" {
		return nil, ErrEmptyURL
	}
	if cfg.ConnectTimeout <= 0 {
		cfg.ConnectTimeout = DefaultConnectTimeout
	}

	opts := []nats.Option{
		nats.Timeout(cfg.ConnectTimeout),
		nats.MaxReconnects(-1),
		nats.ReconnectWait(500 * time.Millisecond),
	}
	if cfg.Name != "" {
		opts = append(opts, nats.Name(cfg.Name))
	}

	nc, err := nats.Connect(cfg.URL, opts...)
	if err != nil {
		return nil, fmt.Errorf("connect nats %s: %w", cfg.URL, err)
	}
	js, err := jetstream.New(nc)
	if err != nil {
		nc.Close()
		return nil, fmt.Errorf("init jetstream: %w", err)
	}
	if err = ctx.Err(); err != nil {
		nc.Close()
		return nil, fmt.Errorf("nats open context cancelled: %w", err)
	}
	return &Client{nc: nc, js: js, cfg: cfg}, nil
}

// Close 关闭底层 NATS 连接。
func (c *Client) Close() {
	if c.nc != nil {
		c.nc.Close()
	}
}

// EnsureStreams 幂等创建并校验 5 条正交 JetStream Stream。
func (c *Client) EnsureStreams(ctx context.Context) error {
	for _, spec := range DefaultStreams() {
		jsCfg := jetstream.StreamConfig{
			Name:       spec.Name,
			Subjects:   spec.Subjects,
			Retention:  spec.Retention,
			Storage:    spec.Storage,
			Discard:    spec.Discard,
			MaxAge:     spec.MaxAge,
			MaxBytes:   spec.MaxBytes,
			MaxMsgs:    spec.MaxMsgs,
			MaxMsgSize: spec.MaxMsgSize,
			Duplicates: spec.Duplicates,
		}
		if _, err := c.js.CreateOrUpdateStream(ctx, jsCfg); err != nil {
			// 若已有 Stream 不允许就地修改部分不可变属性，则保留既有 Discard 策略重试更新其余参数，避免阻断启动。
			if existing, sErr := c.js.Stream(ctx, spec.Name); sErr == nil {
				if info, iErr := existing.Info(ctx); iErr == nil {
					jsCfg.Discard = info.Config.Discard
					jsCfg.MaxMsgSize = info.Config.MaxMsgSize
					if _, uErr := c.js.UpdateStream(ctx, jsCfg); uErr == nil {
						continue
					}
				}
			}
			return fmt.Errorf("ensure stream %s: %w", spec.Name, err)
		}
	}
	return nil
}

// Publish 强带 Nats-Msg-Id 幂等发布消息至 JetStream。
func (c *Client) Publish(ctx context.Context, subject, msgID string, payload []byte) error {
	return c.PublishWithHeaders(ctx, subject, msgID, payload, nil)
}

// PublishWithHeaders 强带 Nats-Msg-Id 与附加头幂等发布消息至 JetStream。
func (c *Client) PublishWithHeaders(ctx context.Context, subject, msgID string, payload []byte, headers map[string]string) error {
	subject = strings.TrimSpace(subject)
	msgID = strings.TrimSpace(msgID)
	if subject == "" {
		return ErrEmptySubject
	}
	if msgID == "" {
		return ErrEmptyMessageID
	}

	msg := &nats.Msg{
		Subject: subject,
		Data:    payload,
		Header:  nats.Header{},
	}
	for k, v := range headers {
		msg.Header.Set(k, v)
	}
	msg.Header.Set(nats.MsgIdHdr, msgID)

	if _, err := c.js.PublishMsg(ctx, msg); err != nil {
		return fmt.Errorf("jetstream publish %s (id=%s): %w", subject, msgID, err)
	}
	return nil
}

// ConsumerConfig 定义双上下文 Pull 消费者参数。
type ConsumerConfig struct {
	Stream            string
	Durable           string
	FilterSubject     string
	MaxDeliver        int
	AckWait           time.Duration
	MaxAckPending     int
	BatchSize         int
	FetchTimeout      time.Duration
	HeartbeatInterval time.Duration
	DLQPrefix         string
}

func (c ConsumerConfig) withDefaults() (ConsumerConfig, error) {
	c.Stream = strings.TrimSpace(c.Stream)
	c.Durable = strings.TrimSpace(c.Durable)
	c.FilterSubject = strings.TrimSpace(c.FilterSubject)
	if c.Stream == "" || c.Durable == "" {
		return ConsumerConfig{}, ErrInvalidConsumerConfig
	}
	if c.MaxDeliver <= 0 {
		c.MaxDeliver = DefaultMaxDeliver
	}
	if c.AckWait <= 0 {
		c.AckWait = DefaultAckWait
	}
	if c.MaxAckPending <= 0 {
		c.MaxAckPending = DefaultMaxAckPending
	}
	if c.BatchSize <= 0 {
		c.BatchSize = DefaultBatchSize
	}
	if c.FetchTimeout <= 0 {
		c.FetchTimeout = DefaultFetchTimeout
	}
	if c.HeartbeatInterval <= 0 {
		c.HeartbeatInterval = max(c.AckWait/3, 50*time.Millisecond)
	}
	if c.DLQPrefix == "" {
		c.DLQPrefix = DefaultDLQPrefix
	}
	return c, nil
}

// JetStreamConsumer 实现双上下文 Pull 消费、InProgress 心跳续期、DLQ 转投与精确排水。
type JetStreamConsumer struct {
	client   *Client
	consumer jetstream.Consumer
	cfg      ConsumerConfig

	draining atomic.Bool
	wg       sync.WaitGroup
}

var _ PullConsumer = (*JetStreamConsumer)(nil)

// NewPullConsumer 幂等创建或绑定 Durable Pull 消费者。
func (c *Client) NewPullConsumer(ctx context.Context, cfg ConsumerConfig) (*JetStreamConsumer, error) {
	normalized, err := cfg.withDefaults()
	if err != nil {
		return nil, err
	}
	consCfg := jetstream.ConsumerConfig{
		Durable:       normalized.Durable,
		AckPolicy:     jetstream.AckExplicitPolicy,
		// 服务端 MaxDeliver 留出 +2 余量，确保客户端在第 N 次转投 DLQ 失败走 Nak 时消息不会被服务端提前静默丢弃。
		MaxDeliver:    normalized.MaxDeliver + 2,
		AckWait:       normalized.AckWait,
		MaxAckPending: normalized.MaxAckPending,
		FilterSubject: normalized.FilterSubject,
	}
	cons, err := c.js.CreateOrUpdateConsumer(ctx, normalized.Stream, consCfg)
	if err != nil {
		return nil, fmt.Errorf("create pull consumer %s on %s: %w", normalized.Durable, normalized.Stream, err)
	}
	return &JetStreamConsumer{
		client:   c,
		consumer: cons,
		cfg:      normalized,
	}, nil
}

// Fetch 在未进入排水态时拉取一批消息，并纳入在途排水等待计数。
func (c *JetStreamConsumer) Fetch(ctx context.Context, batch int) ([]Message, error) {
	if c.draining.Load() {
		return nil, model.ErrDraining
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("fetch context done: %w", err)
	}
	if batch <= 0 {
		batch = c.cfg.BatchSize
	}

	wait := c.cfg.FetchTimeout
	if dl, ok := ctx.Deadline(); ok {
		remaining := time.Until(dl)
		if remaining <= 0 {
			return nil, fmt.Errorf("fetch deadline exceeded: %w", context.DeadlineExceeded)
		}
		if remaining < wait {
			wait = remaining
		}
	}

	msgs, err := c.consumer.Fetch(batch, jetstream.FetchMaxWait(wait))
	if err != nil {
		if errors.Is(err, nats.ErrTimeout) || errors.Is(err, jetstream.ErrNoMessages) {
			return nil, nil
		}
		return nil, fmt.Errorf("fetch from %s/%s: %w", c.cfg.Stream, c.cfg.Durable, err)
	}

	out := make([]Message, 0, batch)
	for msg := range msgs.Messages() {
		c.wg.Add(1)
		out = append(out, &jsMessage{
			raw:     msg,
			onFinal: c.wg.Done,
		})
	}
	if fetchErr := msgs.Error(); fetchErr != nil && !errors.Is(fetchErr, nats.ErrTimeout) && !errors.Is(fetchErr, jetstream.ErrNoMessages) {
		return out, fmt.Errorf("fetch stream error on %s/%s: %w", c.cfg.Stream, c.cfg.Durable, fetchErr)
	}
	return out, nil
}

// Run 使用双上下文模型驱动消费循环：
// - fetchCtx 取消后立即停止新拉取；
// - drainCtx 护航已拉取在途消息完成处理、InProgress 心跳续期、Ack/Nak 或 MaxDeliver DLQ 转投。
func (c *JetStreamConsumer) Run(fetchCtx, drainCtx context.Context, handler func(ctx context.Context, msg Message) error) error {
	for fetchCtx.Err() == nil && !c.draining.Load() {
		batch, err := c.Fetch(fetchCtx, c.cfg.BatchSize)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || fetchCtx.Err() != nil {
				break
			}
			return err
		}
		if len(batch) == 0 {
			continue
		}

		for i, msg := range batch {
			if fetchCtx.Err() != nil || c.draining.Load() {
				for _, rem := range batch[i:] {
					_ = rem.Nak(drainCtx)
				}
				break
			}
			if processErr := c.handleOne(drainCtx, msg, handler); processErr != nil {
				// 单条消息处理失败已在 handleOne 内执行 Nak 或 DLQ 转投；仅当 drainCtx 已取消时终止。
				if drainCtx.Err() != nil {
					return fmt.Errorf("drain interrupted: %w", drainCtx.Err())
				}
			}
		}
	}
	return c.Drain(drainCtx)
}

func (c *JetStreamConsumer) handleOne(drainCtx context.Context, msg Message, handler func(ctx context.Context, msg Message) error) error {
	hbCtx, stopHB := context.WithCancel(drainCtx)
	var hbWG sync.WaitGroup
	hbWG.Add(1)
	go func() {
		defer hbWG.Done()
		ticker := time.NewTicker(c.cfg.HeartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-ticker.C:
				if hbErr := msg.InProgress(hbCtx); hbErr != nil && hbCtx.Err() != nil {
					return
				}
			}
		}
	}()

	err := handler(drainCtx, msg)
	stopHB()
	hbWG.Wait()

	if err == nil {
		if ackErr := msg.Ack(drainCtx); ackErr != nil {
			return fmt.Errorf("ack message: %w", ackErr)
		}
		return nil
	}

	wrapped, ok := msg.(*jsMessage)
	deliverCount := uint64(0)
	if ok {
		if meta, metaErr := wrapped.raw.Metadata(); metaErr == nil {
			deliverCount = meta.NumDelivered
		}
	}

	maxDeliver := max(c.cfg.MaxDeliver, 1)
	if deliverCount >= uint64(maxDeliver) {
		dlqSubject := c.cfg.DLQPrefix + msg.Subject()
		dlqMsgID := fmt.Sprintf("dlq:%s:%d", msg.ID(), deliverCount)
		headers := map[string]string{
			headerOriginalSubject: msg.Subject(),
			headerOriginalStream:  c.cfg.Stream,
			headerOriginalMsgID:   msg.ID(),
			headerDeliverCount:    strconv.FormatUint(deliverCount, 10),
			headerLastError:       truncateHeader(err.Error(), 256),
		}
		if pubErr := c.client.PublishWithHeaders(drainCtx, dlqSubject, dlqMsgID, msg.Payload(), headers); pubErr != nil {
			if nakErr := msg.Nak(drainCtx); nakErr != nil {
				return fmt.Errorf("route to dlq %s failed: %w (nak: %w)", dlqSubject, pubErr, nakErr)
			}
			return fmt.Errorf("route to dlq %s failed: %w", dlqSubject, pubErr)
		}
		if ackErr := msg.Ack(drainCtx); ackErr != nil {
			return fmt.Errorf("ack after dlq %s failed: %w", dlqSubject, ackErr)
		}
		return err
	}

	if nakErr := msg.Nak(drainCtx); nakErr != nil {
		return fmt.Errorf("nak after handler error (%w): %w", err, nakErr)
	}
	return err
}

// Drain 停止接受新拉取，精确等待全部已拉取在途消息完成确认或释放。
func (c *JetStreamConsumer) Drain(ctx context.Context) error {
	c.draining.Store(true)
	done := make(chan struct{})
	go func() {
		c.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("consumer %s/%s drain timeout: %w", c.cfg.Stream, c.cfg.Durable, ctx.Err())
	}
}

type jsMessage struct {
	raw     jetstream.Msg
	once    sync.Once
	onFinal func()
}

func (m *jsMessage) markDone() {
	if m.onFinal != nil {
		m.once.Do(m.onFinal)
	}
}

func (m *jsMessage) ID() string {
	headers := m.raw.Headers()
	if headers == nil {
		return ""
	}
	return headers.Get(nats.MsgIdHdr)
}

func (m *jsMessage) Subject() string {
	return m.raw.Subject()
}

func (m *jsMessage) Payload() []byte {
	return m.raw.Data()
}

func (m *jsMessage) Ack(_ context.Context) error {
	defer m.markDone()
	if err := m.raw.Ack(); err != nil {
		return fmt.Errorf("jetstream ack %s: %w", m.raw.Subject(), err)
	}
	return nil
}

func (m *jsMessage) Nak(_ context.Context) error {
	defer m.markDone()
	if err := m.raw.Nak(); err != nil {
		return fmt.Errorf("jetstream nak %s: %w", m.raw.Subject(), err)
	}
	return nil
}

func (m *jsMessage) InProgress(_ context.Context) error {
	if err := m.raw.InProgress(); err != nil {
		return fmt.Errorf("jetstream in_progress %s: %w", m.raw.Subject(), err)
	}
	return nil
}

func truncateHeader(val string, maxLen int) string {
	if len(val) <= maxLen {
		return val
	}
	return val[:maxLen]
}
