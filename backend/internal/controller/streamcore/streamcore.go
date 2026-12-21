// Package streamcore 承载 L2 网关共享的鉴权、主题 RBAC、指标、事件总线与补帧引擎。
// ConnectRPC Server Streaming 与 /ws/stream 适配器均为薄壳，严禁维护双套中间件。
package streamcore

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/gen/echelon/stream"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
	"github.com/coder/websocket"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

const (
	// DefaultAuthTimeout 为 /ws/stream 建连后首帧认证超时时间。
	DefaultAuthTimeout = 3 * time.Second
	// DefaultHeartbeatInterval 为服务端心跳周期。
	DefaultHeartbeatInterval = 15 * time.Second
	// DefaultBufferSize 为单订阅有界缓冲帧数（慢消费溢出触发 ResyncRequired）。
	DefaultBufferSize = 512
	// DefaultReplayLimit 为单次 last_event_id 补帧上限。
	DefaultReplayLimit = 1000
	// DefaultDrainJitterMax 为 SIGTERM 迁流通知的默认抖动重连上限。
	DefaultDrainJitterMax = 2 * time.Second
	// DefaultSendTimeout 为慢消费阻塞断开超时。
	DefaultSendTimeout = 10 * time.Second
	// CloseCodeUnauthorized 表示 WS 鉴权失败或首帧超时。
	CloseCodeUnauthorized websocket.StatusCode = 4401
	// CloseCodeRateLimited 表示 WS 慢消费持续阻塞或背压超限。
	CloseCodeRateLimited websocket.StatusCode = 4429
	// SubprotocolJSON 为开发调试可选 JSON 协商子协议，生产默认二进制 Protobuf。
	SubprotocolJSON = "echelon-stream-json"

	ringBufferDefaultCap = 1024
)

var (
	// ErrUnauthorized 表示流凭证缺失、无效、过期或已消费。
	ErrUnauthorized = errors.New("stream unauthorized")
	// ErrForbiddenTopic 表示当前主体无权订阅目标主题。
	ErrForbiddenTopic = errors.New("forbidden stream topic")
	// ErrURLTokenForbidden 表示 URL Query 中违规携带 token/jwt。
	ErrURLTokenForbidden = errors.New("token in url query is forbidden")
	// ErrInvalidAuthFrame 表示首帧非合法 AuthFrame。
	ErrInvalidAuthFrame = errors.New("first frame must be auth frame")
	// ErrMissingTicketStore 表示未配置 StreamTicket 核销存储。
	ErrMissingTicketStore = errors.New("stream ticket store is not configured")
	// ErrMissingTokenVerifier 表示未配置 Bearer Token 验签器。
	ErrMissingTokenVerifier = errors.New("stream token verifier is not configured")
)

// AuthClaims 描述已通过鉴权的实时流主体信息。
type AuthClaims struct {
	SubjectID     string
	WalletAddress string
	Roles         []string
	SessionID     string
	JTI           string
	ExpiresAt     time.Time
}

// HasRole 判断主体是否拥有指定角色（忽略大小写）。
func (c AuthClaims) HasRole(role string) bool {
	target := strings.ToLower(strings.TrimSpace(role))
	for _, r := range c.Roles {
		if strings.ToLower(strings.TrimSpace(r)) == target {
			return true
		}
	}
	return false
}

// IsAdmin 判断主体是否为管理员。
func (c AuthClaims) IsAdmin() bool {
	return c.HasRole("admin")
}

// TicketPayload 描述存入 Valkey 的一次性 WS 握手票据载荷。
type TicketPayload struct {
	SubjectID     string   `json:"subject_id"`
	WalletAddress string   `json:"wallet_address,omitempty"`
	Roles         []string `json:"roles"`
	SessionID     string   `json:"session_id,omitempty"`
	Topics        []string `json:"topics"`
	IssuedAtMs    int64    `json:"issued_at_ms"`
}

// TicketStore 定义一次性 WS 票据的签发与 GETDEL 核销契约（由 model/valkey.Client 直接实现）。
type TicketStore interface {
	IssueStreamTicket(ctx context.Context, payload []byte, ttl time.Duration) (string, time.Time, error)
	ConsumeStreamTicket(ctx context.Context, ticket string) ([]byte, error)
}

// TokenVerifier 复用网关统一的 JWT 验签逻辑。
type TokenVerifier func(ctx context.Context, rawToken string) (AuthClaims, error)

// TopicAuthorizer 判定主体是否可访问某主题（返回 nil 表示放行）。
type TopicAuthorizer func(claims AuthClaims, topic string) error

// CancelTaskFunc 处理 /ws/stream 上行的 CancelTaskFrame 控制帧。
type CancelTaskFunc func(ctx context.Context, claims AuthClaims, frame *stream.CancelTaskFrame) error

// ReplayItem 描述从真源或环形缓冲补查到的单条历史事件。
type ReplayItem struct {
	EventID string
	Topic   string
	Seq     int64
	Payload []byte
}

// ReplaySource 提供 last_event_id 权威补帧回调。
type ReplaySource interface {
	ReplayAfter(ctx context.Context, claims AuthClaims, topic string, lastSeq int64, limit int) (items []ReplayItem, earliestSeq int64, err error)
}

// ResumeCursor 描述客户端重连时的事件补帧游标。
type ResumeCursor struct {
	LastEventID string
}

// Event 描述进入共享事件总线的实时领域事件。
type Event struct {
	EventID           string
	Topic             string
	Seq               int64
	EmittedAtMs       int64
	SchemaFingerprint string
	// TargetSubjectID 非空时仅投递给匹配该 SubjectID 的连接（管理员可按规则接收 ops.*）。
	TargetSubjectID string
	// AdminOnly 为 true 时仅投递给 admin 角色连接，严禁跨用户泄漏。
	AdminOnly bool
	Payload   []byte
}

// Engine 定义实时流核心协调契约。
type Engine interface {
	ValidateStreamAccess(ctx context.Context, ticket string) (string, error)
	AuthorizeTopic(claims AuthClaims, topic string) error
	Serve(ctx context.Context, claims AuthClaims, topics []string, lastEventID string, send func(*stream.StreamEnvelope) error) error
	NotifyDraining(jitterMax time.Duration)
}

// Config 定义 streamcore 引擎参数。
type Config struct {
	AuthTimeout       time.Duration
	HeartbeatInterval time.Duration
	BufferSize        int
	ReplayLimit       int
	RingCapacity      int
	SendTimeout       time.Duration
	SchemaFingerprint string
	Tickets           TicketStore
	VerifyToken       TokenVerifier
	AuthorizeTopic    TopicAuthorizer
	Replay            ReplaySource
	OnCancelTask      CancelTaskFunc
	Metrics           *metrics.Registry
	Logger            *slog.Logger
}

// Hub 是共享的无 Sticky 内存实时流核心，负责环形缓冲、主题分发、补帧与排水通知。
type Hub struct {
	cfg Config

	mu          sync.RWMutex
	subscribers map[uint64]*subscriber
	nextSubID   uint64
	rings       map[string]*topicRing
	topicSeq    map[string]int64
	draining    atomic.Bool
	drainCh     chan struct{}
	drainOnce   sync.Once
	drainJitter atomic.Int64

	activeConnGauge *metrics.Gauge
	rejectedCounter *metrics.Counter
	overflowCounter *metrics.Counter
	replayCounter   *metrics.Counter
	drainCounter    *metrics.Counter
}

var _ Engine = (*Hub)(nil)

type subscriber struct {
	id         uint64
	claims     AuthClaims
	mu         sync.RWMutex
	topics     map[string]struct{}
	ch         chan Event
	overflowed atomic.Bool
	lastTopic  atomic.Value
}

func (s *subscriber) hasTopic(topic string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if _, ok := s.topics[topic]; ok {
		return true
	}
	for pattern := range s.topics {
		if matchTopic(pattern, topic) {
			return true
		}
	}
	return false
}

func (s *subscriber) setTopics(topics []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.topics = make(map[string]struct{}, len(topics))
	for _, t := range topics {
		s.topics[t] = struct{}{}
	}
}

func (s *subscriber) addTopics(topics []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range topics {
		s.topics[t] = struct{}{}
	}
}

func (s *subscriber) removeTopics(topics []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range topics {
		delete(s.topics, t)
	}
}

type topicRing struct {
	cap   int
	items []Event
}

func newTopicRing(capacity int) *topicRing {
	return &topicRing{
		cap:   capacity,
		items: make([]Event, 0, min(capacity, 64)),
	}
}

func (r *topicRing) push(ev Event) {
	if r.cap <= 0 {
		return
	}
	if len(r.items) >= r.cap {
		copy(r.items, r.items[1:])
		r.items[len(r.items)-1] = ev
		return
	}
	r.items = append(r.items, ev)
}

func (r *topicRing) after(claims AuthClaims, lastSeq int64, limit int) (items []ReplayItem, earliestSeq int64) {
	if len(r.items) == 0 {
		return nil, 0
	}
	earliestSeq = r.items[0].Seq
	items = make([]ReplayItem, 0)
	for _, ev := range r.items {
		if !canReceive(claims, ev) {
			continue
		}
		if ev.Seq <= lastSeq {
			continue
		}
		items = append(items, ReplayItem{
			EventID: ev.EventID,
			Topic:   ev.Topic,
			Seq:     ev.Seq,
			Payload: append([]byte(nil), ev.Payload...),
		})
		if limit > 0 && len(items) >= limit {
			break
		}
	}
	return items, earliestSeq
}

// NewHub 创建共享实时流协调引擎。
func NewHub(cfg Config) *Hub {
	if cfg.AuthTimeout <= 0 {
		cfg.AuthTimeout = DefaultAuthTimeout
	}
	if cfg.HeartbeatInterval <= 0 {
		cfg.HeartbeatInterval = DefaultHeartbeatInterval
	}
	if cfg.BufferSize <= 0 {
		cfg.BufferSize = DefaultBufferSize
	}
	if cfg.ReplayLimit <= 0 {
		cfg.ReplayLimit = DefaultReplayLimit
	}
	if cfg.RingCapacity <= 0 {
		cfg.RingCapacity = ringBufferDefaultCap
	}
	if cfg.SendTimeout <= 0 {
		cfg.SendTimeout = DefaultSendTimeout
	}
	if cfg.AuthorizeTopic == nil {
		cfg.AuthorizeTopic = DefaultAuthorizeTopic
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}

	h := &Hub{
		cfg:         cfg,
		subscribers: make(map[uint64]*subscriber),
		rings:       make(map[string]*topicRing),
		topicSeq:    make(map[string]int64),
		drainCh:     make(chan struct{}),
	}
	if cfg.Metrics != nil {
		h.activeConnGauge = cfg.Metrics.Gauge("echelon_stream_active_connections", "当前活跃实时流连接数")
		h.rejectedCounter = cfg.Metrics.Counter("echelon_stream_auth_rejected_total", "实时流鉴权拒绝次数")
		h.overflowCounter = cfg.Metrics.Counter("echelon_stream_buffer_overflow_total", "实时流慢消费缓冲溢出次数")
		h.replayCounter = cfg.Metrics.Counter("echelon_stream_replayed_events_total", "实时流补帧重放事件数")
		h.drainCounter = cfg.Metrics.Counter("echelon_stream_drain_notifications_total", "实时流排水迁流通知数")
	}
	return h
}

// DefaultAuthorizeTopic 实现默认最小权限主题隔离策略。
// - ops.* / admin.* / dlq.* / alert.* 仅限 admin；
// - user.<subject_id>.* / order.<subject_id>.* 仅限本人或 admin；
// - task.* / backtest.* 在非 admin 情况下须配合回调或携带明确主体；
// - public.* 任意已鉴权用户可订阅。
func DefaultAuthorizeTopic(claims AuthClaims, topic string) error {
	trimmed := strings.TrimSpace(topic)
	if trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n") {
		return fmt.Errorf("%w: empty or malformed topic", ErrForbiddenTopic)
	}
	if claims.IsAdmin() {
		return nil
	}
	if strings.HasPrefix(trimmed, "ops.") ||
		strings.HasPrefix(trimmed, "admin.") ||
		strings.HasPrefix(trimmed, "dlq.") ||
		strings.HasPrefix(trimmed, "audit.") {
		return fmt.Errorf("%w: %s requires admin role", ErrForbiddenTopic, trimmed)
	}
	if strings.HasPrefix(trimmed, "user.") {
		parts := strings.SplitN(trimmed, ".", 3)
		if len(parts) < 2 || parts[1] != claims.SubjectID {
			return fmt.Errorf("%w: cross-user topic %s denied", ErrForbiddenTopic, trimmed)
		}
		return nil
	}
	if strings.HasPrefix(trimmed, "order.") {
		parts := strings.SplitN(trimmed, ".", 3)
		if len(parts) >= 2 && parts[1] != "user" && parts[1] != claims.SubjectID {
			return fmt.Errorf("%w: cross-user order topic %s denied", ErrForbiddenTopic, trimmed)
		}
		return nil
	}
	if strings.HasPrefix(trimmed, "public.") ||
		strings.HasPrefix(trimmed, "task.") ||
		strings.HasPrefix(trimmed, "backtest.") ||
		strings.HasPrefix(trimmed, "evt.") ||
		trimmed == "order.user" ||
		trimmed == "copy.fill" {
		return nil
	}
	return fmt.Errorf("%w: unknown topic %s", ErrForbiddenTopic, trimmed)
}

// AuthorizeTopic 校验主体对单主题的订阅权限。
func (h *Hub) AuthorizeTopic(claims AuthClaims, topic string) error {
	return h.cfg.AuthorizeTopic(claims, topic)
}

// ValidateStreamAccess 使用一次性 GETDEL 票据核销并返回关联主体标识。
func (h *Hub) ValidateStreamAccess(ctx context.Context, ticket string) (string, error) {
	claims, _, err := h.consumeTicket(ctx, ticket)
	if err != nil {
		return "", err
	}
	return claims.SubjectID, nil
}

// IssueTicket 签发 30s 一次性 WS 握手票据并按当前主体权限过滤主题列表。
func (h *Hub) IssueTicket(ctx context.Context, claims AuthClaims, requestedTopics []string, ttl time.Duration) (ticket string, expiresAt time.Time, accepted []string, err error) {
	if h.cfg.Tickets == nil {
		return "", time.Time{}, nil, ErrMissingTicketStore
	}
	if strings.TrimSpace(claims.SubjectID) == "" {
		return "", time.Time{}, nil, ErrUnauthorized
	}
	accepted = make([]string, 0, len(requestedTopics))
	for _, topic := range requestedTopics {
		t := strings.TrimSpace(topic)
		if t == "" {
			continue
		}
		if authErr := h.AuthorizeTopic(claims, t); authErr != nil {
			return "", time.Time{}, nil, authErr
		}
		accepted = append(accepted, t)
	}
	if len(accepted) == 0 {
		return "", time.Time{}, nil, fmt.Errorf("%w: no valid topics requested", ErrForbiddenTopic)
	}
	if ttl <= 0 {
		ttl = valkey.DefaultStreamTicketTTL
	}
	payload := TicketPayload{
		SubjectID:     claims.SubjectID,
		WalletAddress: claims.WalletAddress,
		Roles:         append([]string(nil), claims.Roles...),
		SessionID:     claims.SessionID,
		Topics:        accepted,
		IssuedAtMs:    time.Now().UTC().UnixMilli(),
	}
	raw, marshalErr := json.Marshal(payload)
	if marshalErr != nil {
		return "", time.Time{}, nil, fmt.Errorf("marshal stream ticket payload: %w", marshalErr)
	}
	ticket, expiresAt, err = h.cfg.Tickets.IssueStreamTicket(ctx, raw, ttl)
	if err != nil {
		return "", time.Time{}, nil, fmt.Errorf("issue stream ticket: %w", err)
	}
	return ticket, expiresAt, accepted, nil
}

func (h *Hub) consumeTicket(ctx context.Context, ticket string) (AuthClaims, []string, error) {
	if h.cfg.Tickets == nil {
		return AuthClaims{}, nil, ErrMissingTicketStore
	}
	raw, err := h.cfg.Tickets.ConsumeStreamTicket(ctx, ticket)
	if err != nil {
		if errors.Is(err, valkey.ErrTicketNotFound) {
			return AuthClaims{}, nil, ErrUnauthorized
		}
		return AuthClaims{}, nil, fmt.Errorf("consume stream ticket: %w", err)
	}
	var payload TicketPayload
	if unmarshalErr := json.Unmarshal(raw, &payload); unmarshalErr != nil {
		return AuthClaims{}, nil, fmt.Errorf("%w: malformed ticket payload", ErrUnauthorized)
	}
	if strings.TrimSpace(payload.SubjectID) == "" {
		return AuthClaims{}, nil, ErrUnauthorized
	}
	claims := AuthClaims{
		SubjectID:     payload.SubjectID,
		WalletAddress: payload.WalletAddress,
		Roles:         payload.Roles,
		SessionID:     payload.SessionID,
		ExpiresAt:     time.Now().UTC().Add(15 * time.Minute),
	}
	return claims, payload.Topics, nil
}

// Publish 将领域事件写入主题环形缓冲并推送至所有有权且订阅该主题的在线连接。
// 严格执行主体隔离与管理员隔离，严禁跨用户泄漏。
func (h *Hub) Publish(ev Event) Event {
	if ev.EmittedAtMs <= 0 {
		ev.EmittedAtMs = time.Now().UTC().UnixMilli()
	}
	if ev.SchemaFingerprint == "" {
		ev.SchemaFingerprint = h.cfg.SchemaFingerprint
	}

	h.mu.Lock()
	if ev.Seq <= 0 {
		h.topicSeq[ev.Topic]++
		ev.Seq = h.topicSeq[ev.Topic]
	} else if ev.Seq > h.topicSeq[ev.Topic] {
		h.topicSeq[ev.Topic] = ev.Seq
	}
	if ev.EventID == "" {
		ev.EventID = FormatEventID(ev.Topic, ev.Seq)
	}
	ring, ok := h.rings[ev.Topic]
	if !ok {
		ring = newTopicRing(h.cfg.RingCapacity)
		h.rings[ev.Topic] = ring
	}
	ring.push(ev)

	targets := make([]*subscriber, 0)
	for _, sub := range h.subscribers {
		if !sub.hasTopic(ev.Topic) {
			continue
		}
		if !canReceive(sub.claims, ev) {
			continue
		}
		targets = append(targets, sub)
	}
	h.mu.Unlock()

	for _, sub := range targets {
		select {
		case sub.ch <- ev:
		default:
			// 缓冲溢出严禁静默丢帧：标记溢出，由发送循环清空并下发 ResyncRequired。
			sub.overflowed.Store(true)
			sub.lastTopic.Store(ev.Topic)
			if h.overflowCounter != nil {
				h.overflowCounter.Inc()
			}
		}
	}
	return ev
}

// NotifyDraining 标记网关进入排水态，通知全部活跃流在 jitterMax 内抖动重连。
func (h *Hub) NotifyDraining(jitterMax time.Duration) {
	if jitterMax <= 0 {
		jitterMax = DefaultDrainJitterMax
	}
	h.drainJitter.Store(jitterMax.Milliseconds())
	h.draining.Store(true)
	h.drainOnce.Do(func() {
		close(h.drainCh)
	})
}

// FormatEventID 将 topic 与单调序号编码为可解析游标。
func FormatEventID(topic string, seq int64) string {
	return topic + ":" + strconv.FormatInt(seq, 10)
}

// ParseEventID 解析 last_event_id 游标；若仅传入纯数字则沿用 defaultTopic。
func ParseEventID(raw, defaultTopic string) (topic string, seq int64, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", 0, false
	}
	if idx := strings.LastIndexByte(trimmed, ':'); idx > 0 && idx < len(trimmed)-1 {
		parsed, err := strconv.ParseInt(trimmed[idx+1:], 10, 64)
		if err != nil || parsed < 0 {
			return "", 0, false
		}
		return trimmed[:idx], parsed, true
	}
	parsed, err := strconv.ParseInt(trimmed, 10, 64)
	if err != nil || parsed < 0 {
		return "", 0, false
	}
	return defaultTopic, parsed, true
}

// Serve 供 Connect Server Streaming 适配器复用：先订实时 -> 查真源/环形缓冲补帧 -> 升序去重 -> 直通推送 + 心跳 + 排水通知。
func (h *Hub) Serve(
	ctx context.Context,
	claims AuthClaims,
	topics []string,
	lastEventID string,
	send func(*stream.StreamEnvelope) error,
) error {
	accepted, err := h.authorizeTopics(claims, topics)
	if err != nil {
		return err
	}
	sub := h.registerSubscriber(claims, accepted)
	defer h.unregisterSubscriber(sub.id)

	maxReplayed, err := h.replayTopics(ctx, claims, accepted, lastEventID, send)
	if err != nil {
		return err
	}

	hbTicker := time.NewTicker(h.cfg.HeartbeatInterval)
	defer hbTicker.Stop()
	var hbSeq uint64

	for {
		if sub.overflowed.Swap(false) {
			h.drainSubscriberChannel(sub.ch)
			ovTopic, ok := sub.lastTopic.Load().(string)
			if !ok {
				ovTopic = ""
			}
			if sendErr := send(h.resyncEnvelope(ovTopic, "buffer_overflow", 0, "")); sendErr != nil {
				return sendErr
			}
		}

		select {
		case <-ctx.Done():
			return nil
		case <-h.drainCh:
			if h.drainCounter != nil {
				h.drainCounter.Inc()
			}
			if sendErr := send(h.reconnectSoonEnvelope("draining")); sendErr != nil {
				h.cfg.Logger.Warn("send drain notification failed", slog.String("error", sendErr.Error()))
			}
			return nil
		case <-hbTicker.C:
			hbSeq++
			if sendErr := send(h.heartbeatEnvelope(hbSeq)); sendErr != nil {
				return sendErr
			}
		case ev := <-sub.ch:
			if lastSeq, ok := maxReplayed[ev.Topic]; ok && ev.Seq <= lastSeq {
				continue
			}
			if sendErr := send(h.eventEnvelope(ev)); sendErr != nil {
				return sendErr
			}
		}
	}
}

// ServeWebSocket 实现 /ws/stream 全双工适配器：
// 1. 严格拒绝 URL Query 中携带 token/jwt（返回 400 Bad Request）；
// 2. 强制 3s 内完成首帧 AuthFrame（30s 一次性 ticket 或备用 bearer_token），否则 Close 4401；
// 3. 支持动态 Subscribe/Unsubscribe/Ping/CancelTask 控制帧、15s 心跳、last_event_id 补帧与 SIGTERM 迁流通知。
func (h *Hub) ServeWebSocket(w http.ResponseWriter, r *http.Request) {
	if hasForbiddenURLToken(r) {
		if h.rejectedCounter != nil {
			h.rejectedCounter.Inc()
		}
		h.cfg.Logger.Warn("rejected websocket with token in url query",
			slog.String("remote_addr", r.RemoteAddr),
			slog.String("path", r.URL.Path),
		)
		http.Error(w, "token query parameter is forbidden; use AuthFrame", http.StatusBadRequest)
		return
	}

	useJSON := negotiateJSON(r)
	acceptOpts := &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Origin 白名单由外层网关中间件统一强校验。
	}
	if useJSON {
		acceptOpts.Subprotocols = []string{SubprotocolJSON}
	}
	conn, err := websocket.Accept(w, r, acceptOpts)
	if err != nil {
		return
	}
	defer func() {
		if closeErr := conn.Close(websocket.StatusNormalClosure, "closed"); closeErr != nil {
			h.cfg.Logger.Debug("ws close completed", slog.String("error", closeErr.Error()))
		}
	}()

	writeMu := &sync.Mutex{}
	sendFrame := func(env *stream.StreamEnvelope) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		writeCtx, cancel := context.WithTimeout(r.Context(), h.cfg.SendTimeout)
		defer cancel()
		data, msgType, encErr := encodeEnvelope(env, useJSON)
		if encErr != nil {
			return encErr
		}
		if writeErr := conn.Write(writeCtx, msgType, data); writeErr != nil {
			return fmt.Errorf("ws write frame: %w", writeErr)
		}
		return nil
	}

	// 首帧 3s 认证窗口（避免直接取消 conn.Read ctx 导致底层连接立即 EOF，确保发出 Close 4401 帧）。
	claims, topics, lastEventID, err := h.authenticateFirstFrame(r.Context(), conn, useJSON, h.cfg.AuthTimeout)
	if err != nil {
		if h.rejectedCounter != nil {
			h.rejectedCounter.Inc()
		}
		h.cfg.Logger.Warn("websocket auth failed", slog.String("error", err.Error()))
		if closeErr := conn.Close(CloseCodeUnauthorized, "unauthorized"); closeErr != nil {
			h.cfg.Logger.Debug("ws unauthorized close", slog.String("error", closeErr.Error()))
		}
		return
	}

	sub := h.registerSubscriber(claims, topics)
	defer h.unregisterSubscriber(sub.id)

	if ackErr := sendFrame(h.authAckEnvelope(claims, topics)); ackErr != nil {
		return
	}
	maxReplayed, err := h.replayTopics(r.Context(), claims, topics, lastEventID, sendFrame)
	if err != nil {
		return
	}

	// 上行控制帧读取协程。
	loopCtx, cancelLoop := context.WithCancel(r.Context())
	defer cancelLoop()
	var maxReplayedMu sync.Mutex

	go func() {
		defer cancelLoop()
		for {
			_, data, readErr := conn.Read(loopCtx)
			if readErr != nil {
				return
			}
			frame, decErr := decodeClientFrame(data, useJSON)
			if decErr != nil {
				continue
			}
			switch body := frame.GetBody().(type) {
			case *stream.ClientStreamFrame_Subscribe:
				newTopics, authErr := h.authorizeTopics(claims, body.Subscribe.GetTopics())
				if authErr != nil {
					if sendErr := sendFrame(h.resyncEnvelope("", "forbidden_topic", 0, "")); sendErr != nil {
						h.cfg.Logger.Debug("ws forbidden topic notice failed", slog.String("error", sendErr.Error()))
					}
					continue
				}
				sub.addTopics(newTopics)
				replayed, repErr := h.replayTopics(loopCtx, claims, newTopics, body.Subscribe.GetLastEventId(), sendFrame)
				if repErr != nil {
					return
				}
				maxReplayedMu.Lock()
				for k, v := range replayed {
					if v > maxReplayed[k] {
						maxReplayed[k] = v
					}
				}
				maxReplayedMu.Unlock()
			case *stream.ClientStreamFrame_Unsubscribe:
				sub.removeTopics(body.Unsubscribe.GetTopics())
			case *stream.ClientStreamFrame_Ping:
				if sendErr := sendFrame(h.heartbeatEnvelope(uint64(max(body.Ping.GetClientTsMs(), 0)))); sendErr != nil {
					h.cfg.Logger.Debug("ws ping reply failed", slog.String("error", sendErr.Error()))
				}
			case *stream.ClientStreamFrame_CancelTask:
				if h.cfg.OnCancelTask != nil {
					if cancelErr := h.cfg.OnCancelTask(loopCtx, claims, body.CancelTask); cancelErr != nil {
						h.cfg.Logger.Warn("ws cancel task failed", slog.String("error", cancelErr.Error()))
					}
				}
			default:
			}
		}
	}()

	hbTicker := time.NewTicker(h.cfg.HeartbeatInterval)
	defer hbTicker.Stop()
	var hbSeq uint64

	for {
		if sub.overflowed.Swap(false) {
			h.drainSubscriberChannel(sub.ch)
			ovTopic, ok := sub.lastTopic.Load().(string)
			if !ok {
				ovTopic = ""
			}
			if sendErr := sendFrame(h.resyncEnvelope(ovTopic, "buffer_overflow", 0, "")); sendErr != nil {
				if closeErr := conn.Close(CloseCodeRateLimited, "slow consumer"); closeErr != nil {
					h.cfg.Logger.Debug("ws slow consumer close", slog.String("error", closeErr.Error()))
				}
				return
			}
		}

		select {
		case <-loopCtx.Done():
			return
		case <-h.drainCh:
			if h.drainCounter != nil {
				h.drainCounter.Inc()
			}
			if sendErr := sendFrame(h.reconnectSoonEnvelope("draining")); sendErr != nil {
				h.cfg.Logger.Debug("ws drain notification failed", slog.String("error", sendErr.Error()))
			}
			return
		case <-hbTicker.C:
			hbSeq++
			if sendErr := sendFrame(h.heartbeatEnvelope(hbSeq)); sendErr != nil {
				return
			}
		case ev := <-sub.ch:
			maxReplayedMu.Lock()
			seenSeq, ok := maxReplayed[ev.Topic]
			maxReplayedMu.Unlock()
			if ok && ev.Seq <= seenSeq {
				continue
			}
			if sendErr := sendFrame(h.eventEnvelope(ev)); sendErr != nil {
				return
			}
		}
	}
}

func (h *Hub) authenticateFirstFrame(parentCtx context.Context, conn *websocket.Conn, useJSON bool, timeout time.Duration) (AuthClaims, []string, string, error) {
	type readResult struct {
		data []byte
		err  error
	}
	readCtx, cancelRead := context.WithCancel(parentCtx)
	ch := make(chan readResult, 1)
	go func() {
		_, data, err := conn.Read(readCtx)
		ch <- readResult{data: data, err: err}
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	var (
		data []byte
		err  error
	)
	select {
	case res := <-ch:
		cancelRead()
		data, err = res.data, res.err
	case <-timer.C:
		// 先发送 4401 Close 帧再取消读协程，确保客户端收到标准授权失败关闭码。
		if closeErr := conn.Close(CloseCodeUnauthorized, "auth timeout"); closeErr != nil {
			h.cfg.Logger.Debug("ws auth timeout close", slog.String("error", closeErr.Error()))
		}
		cancelRead()
		return AuthClaims{}, nil, "", fmt.Errorf("%w: auth frame timeout", ErrInvalidAuthFrame)
	case <-parentCtx.Done():
		cancelRead()
		return AuthClaims{}, nil, "", fmt.Errorf("%w: context cancelled", ErrInvalidAuthFrame)
	}
	if err != nil {
		return AuthClaims{}, nil, "", fmt.Errorf("%w: read first frame: %s", ErrInvalidAuthFrame, err.Error())
	}
	ctx := parentCtx
	frame, err := decodeClientFrame(data, useJSON)
	if err != nil {
		return AuthClaims{}, nil, "", fmt.Errorf("%w: %s", ErrInvalidAuthFrame, err.Error())
	}
	authBody, ok := frame.GetBody().(*stream.ClientStreamFrame_Auth)
	if !ok || authBody.Auth == nil {
		return AuthClaims{}, nil, "", ErrInvalidAuthFrame
	}

	var (
		claims       AuthClaims
		ticketTopics []string
	)
	switch cred := authBody.Auth.GetCredential().(type) {
	case *stream.AuthFrame_StreamTicket:
		claims, ticketTopics, err = h.consumeTicket(ctx, cred.StreamTicket)
		if err != nil {
			return AuthClaims{}, nil, "", err
		}
	case *stream.AuthFrame_BearerToken:
		if h.cfg.VerifyToken == nil {
			return AuthClaims{}, nil, "", ErrMissingTokenVerifier
		}
		claims, err = h.cfg.VerifyToken(ctx, cred.BearerToken)
		if err != nil {
			return AuthClaims{}, nil, "", fmt.Errorf("%w: %s", ErrUnauthorized, err.Error())
		}
	default:
		return AuthClaims{}, nil, "", ErrUnauthorized
	}

	requested := authBody.Auth.GetTopics()
	if len(requested) == 0 {
		requested = ticketTopics
	}
	if len(requested) == 0 {
		requested = []string{"order.user"}
	}
	accepted, err := h.authorizeTopics(claims, requested)
	if err != nil {
		return AuthClaims{}, nil, "", err
	}
	return claims, accepted, authBody.Auth.GetLastEventId(), nil
}

func (h *Hub) authorizeTopics(claims AuthClaims, topics []string) ([]string, error) {
	accepted := make([]string, 0, len(topics))
	for _, topic := range topics {
		t := strings.TrimSpace(topic)
		if t == "" {
			continue
		}
		if err := h.AuthorizeTopic(claims, t); err != nil {
			return nil, err
		}
		accepted = append(accepted, t)
	}
	if len(accepted) == 0 {
		return nil, fmt.Errorf("%w: empty topic list", ErrForbiddenTopic)
	}
	return accepted, nil
}

func (h *Hub) replayTopics(
	ctx context.Context,
	claims AuthClaims,
	topics []string,
	lastEventID string,
	send func(*stream.StreamEnvelope) error,
) (map[string]int64, error) {
	maxReplayed := make(map[string]int64, len(topics))
	if strings.TrimSpace(lastEventID) == "" {
		return maxReplayed, nil
	}

	defaultTopic := ""
	if len(topics) > 0 {
		defaultTopic = topics[0]
	}
	cursorTopic, lastSeq, ok := ParseEventID(lastEventID, defaultTopic)
	if !ok {
		return maxReplayed, nil
	}

	targetTopics := topics
	if cursorTopic != "" && containsTopic(topics, cursorTopic) {
		targetTopics = []string{cursorTopic}
	}

	for _, topic := range targetTopics {
		var (
			items       []ReplayItem
			earliestSeq int64
			err         error
		)
		if h.cfg.Replay != nil {
			items, earliestSeq, err = h.cfg.Replay.ReplayAfter(ctx, claims, topic, lastSeq, h.cfg.ReplayLimit)
			if err != nil {
				return maxReplayed, fmt.Errorf("replay topic %s: %w", topic, err)
			}
		} else {
			h.mu.RLock()
			if ring, exists := h.rings[topic]; exists {
				items, earliestSeq = ring.after(claims, lastSeq, h.cfg.ReplayLimit)
			}
			h.mu.RUnlock()
		}

		if earliestSeq > 0 && lastSeq < earliestSeq-1 {
			if sendErr := send(h.resyncEnvelope(topic, "cursor_expired", earliestSeq, FormatEventID(topic, earliestSeq))); sendErr != nil {
				return maxReplayed, sendErr
			}
			continue
		}

		for _, item := range items {
			env := &stream.StreamEnvelope{
				EventId:           item.EventID,
				Topic:             item.Topic,
				Seq:               item.Seq,
				EmittedAtMs:       time.Now().UTC().UnixMilli(),
				SchemaFingerprint: h.cfg.SchemaFingerprint,
				Event:             &stream.StreamEnvelope_Payload{Payload: item.Payload},
			}
			if sendErr := send(env); sendErr != nil {
				return maxReplayed, sendErr
			}
			if item.Seq > maxReplayed[item.Topic] {
				maxReplayed[item.Topic] = item.Seq
			}
			if h.replayCounter != nil {
				h.replayCounter.Inc()
			}
		}
	}
	return maxReplayed, nil
}

func (h *Hub) registerSubscriber(claims AuthClaims, topics []string) *subscriber {
	h.mu.Lock()
	h.nextSubID++
	sub := &subscriber{
		id:     h.nextSubID,
		claims: claims,
		ch:     make(chan Event, h.cfg.BufferSize),
	}
	sub.setTopics(topics)
	h.subscribers[sub.id] = sub
	count := int64(len(h.subscribers))
	h.mu.Unlock()
	if h.activeConnGauge != nil {
		h.activeConnGauge.Set(count)
	}
	return sub
}

func (h *Hub) unregisterSubscriber(id uint64) {
	h.mu.Lock()
	delete(h.subscribers, id)
	count := int64(len(h.subscribers))
	h.mu.Unlock()
	if h.activeConnGauge != nil {
		h.activeConnGauge.Set(count)
	}
}

func (h *Hub) drainSubscriberChannel(ch chan Event) {
	for {
		select {
		case <-ch:
		default:
			return
		}
	}
}

func (h *Hub) heartbeatEnvelope(seq uint64) *stream.StreamEnvelope {
	nowMs := time.Now().UTC().UnixMilli()
	return &stream.StreamEnvelope{
		EmittedAtMs:       nowMs,
		SchemaFingerprint: h.cfg.SchemaFingerprint,
		Event: &stream.StreamEnvelope_Heartbeat{
			Heartbeat: &stream.Heartbeat{ServerTimeMs: nowMs, Seq: seq},
		},
	}
}

func (h *Hub) resyncEnvelope(topic, reason string, earliestSeq int64, earliestID string) *stream.StreamEnvelope {
	return &stream.StreamEnvelope{
		Topic:             topic,
		EmittedAtMs:       time.Now().UTC().UnixMilli(),
		SchemaFingerprint: h.cfg.SchemaFingerprint,
		Event: &stream.StreamEnvelope_ResyncRequired{
			ResyncRequired: &stream.ResyncRequired{
				Topic:                    topic,
				Reason:                   reason,
				EarliestAvailableSeq:     earliestSeq,
				EarliestAvailableEventId: earliestID,
			},
		},
	}
}

func (h *Hub) reconnectSoonEnvelope(reason string) *stream.StreamEnvelope {
	jitterMs := h.drainJitter.Load()
	if jitterMs <= 0 {
		jitterMs = DefaultDrainJitterMax.Milliseconds()
	}
	if jitterMs > 60000 {
		jitterMs = 60000
	}
	nowMs := time.Now().UTC().UnixMilli()
	return &stream.StreamEnvelope{
		EmittedAtMs:       nowMs,
		SchemaFingerprint: h.cfg.SchemaFingerprint,
		Event: &stream.StreamEnvelope_ReconnectSoon{
			ReconnectSoon: &stream.ReconnectSoon{
				DeadlineMs:  nowMs + jitterMs,
				JitterMaxMs: int32(jitterMs), //nolint:gosec // 已夹紧在 (0, 60000] 区间
				Reason:      reason,
			},
		},
	}
}

func (h *Hub) authAckEnvelope(claims AuthClaims, topics []string) *stream.StreamEnvelope {
	sessionID := claims.SessionID
	if sessionID == "" {
		buf := make([]byte, 8)
		_, _ = rand.Read(buf)
		sessionID = hex.EncodeToString(buf)
	}
	expiresMs := claims.ExpiresAt.UTC().UnixMilli()
	if claims.ExpiresAt.IsZero() {
		expiresMs = time.Now().UTC().Add(15 * time.Minute).UnixMilli()
	}
	return &stream.StreamEnvelope{
		EmittedAtMs:       time.Now().UTC().UnixMilli(),
		SchemaFingerprint: h.cfg.SchemaFingerprint,
		Event: &stream.StreamEnvelope_AuthAck{
			AuthAck: &stream.AuthAck{
				SessionId:      sessionID,
				ExpiresAtMs:    expiresMs,
				AcceptedTopics: topics,
			},
		},
	}
}

func (h *Hub) eventEnvelope(ev Event) *stream.StreamEnvelope {
	return &stream.StreamEnvelope{
		EventId:           ev.EventID,
		Topic:             ev.Topic,
		Seq:               ev.Seq,
		EmittedAtMs:       ev.EmittedAtMs,
		SchemaFingerprint: ev.SchemaFingerprint,
		Event:             &stream.StreamEnvelope_Payload{Payload: ev.Payload},
	}
}

func canReceive(claims AuthClaims, ev Event) bool {
	if ev.AdminOnly && !claims.IsAdmin() {
		return false
	}
	if ev.TargetSubjectID != "" && ev.TargetSubjectID != claims.SubjectID && !claims.IsAdmin() {
		return false
	}
	return true
}

func matchTopic(pattern, topic string) bool {
	if strings.HasSuffix(pattern, ".*") {
		prefix := strings.TrimSuffix(pattern, "*")
		return strings.HasPrefix(topic, prefix)
	}
	return pattern == topic
}

func containsTopic(topics []string, target string) bool {
	for _, t := range topics {
		if matchTopic(t, target) {
			return true
		}
	}
	return false
}

func hasForbiddenURLToken(r *http.Request) bool {
	q := r.URL.Query()
	for _, key := range []string{"token", "jwt", "access_token", "authorization", "bearer"} {
		if q.Has(key) {
			return true
		}
	}
	return false
}

func negotiateJSON(r *http.Request) bool {
	for _, val := range r.Header.Values("Sec-WebSocket-Protocol") {
		for _, part := range strings.Split(val, ",") {
			if strings.TrimSpace(part) == SubprotocolJSON {
				return true
			}
		}
	}
	return false
}

func encodeEnvelope(env *stream.StreamEnvelope, useJSON bool) ([]byte, websocket.MessageType, error) {
	if useJSON {
		data, err := protojson.MarshalOptions{UseProtoNames: true}.Marshal(env)
		if err != nil {
			return nil, websocket.MessageText, fmt.Errorf("marshal stream envelope json: %w", err)
		}
		return data, websocket.MessageText, nil
	}
	data, err := proto.Marshal(env)
	if err != nil {
		return nil, websocket.MessageBinary, fmt.Errorf("marshal stream envelope proto: %w", err)
	}
	return data, websocket.MessageBinary, nil
}

func decodeClientFrame(data []byte, useJSON bool) (*stream.ClientStreamFrame, error) {
	frame := &stream.ClientStreamFrame{}
	if useJSON {
		if err := (protojson.UnmarshalOptions{DiscardUnknown: false}).Unmarshal(data, frame); err != nil {
			return nil, fmt.Errorf("unmarshal client frame json: %w", err)
		}
		return frame, nil
	}
	if err := (proto.UnmarshalOptions{DiscardUnknown: false}).Unmarshal(data, frame); err != nil {
		return nil, fmt.Errorf("unmarshal client frame proto: %w", err)
	}
	return frame, nil
}
