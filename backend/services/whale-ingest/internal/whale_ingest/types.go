package whale_ingest

import (
	"context"
	"errors"

	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
)

// Network 表示信号发生的真实网络（物理隔离于 execution_network）。
type Network string

const (
	// NetworkMainnet 为 Hyperliquid 主网信号。
	NetworkMainnet Network = "mainnet"
	// NetworkTestnet 为 Hyperliquid 测试网信号。
	NetworkTestnet Network = "testnet"
)

// SignalLane 对应快慢双轨 Routing Subject。
type SignalLane string

const (
	// LaneUrgent 仅承载减/平/撤/反手先平段（绝对不调 LLM）。
	LaneUrgent SignalLane = "fast.copy.urgent"
	// LaneOpen 承载开/加/反手后开段。
	LaneOpen SignalLane = "fast.copy.open"
	// SubjectWhaleFillEvent 为领域事件主题。
	SubjectWhaleFillEvent = "evt.whale.fill"
)

// SignalKind 细分动作语义（严格对齐 engine.signals CHECK 约束）。
type SignalKind string

const (
	SignalKindOpen      SignalKind = "open"
	SignalKindAdd       SignalKind = "add"
	SignalKindReduce    SignalKind = "reduce"
	SignalKindClose     SignalKind = "close"
	SignalKindFlipClose SignalKind = "flip_close"
	SignalKindFlipOpen  SignalKind = "flip_open"
)

// DispatchStatus 对齐 engine.signals.dispatch_status CHECK 约束。
const (
	DispatchStatusQueued       = "queued"
	DispatchStatusPublished    = "published"
	DispatchStatusSkippedStale = "skipped_stale"
	DispatchStatusFailed       = "failed"
)

// IngestSource 对齐 engine.signals.ingest_source CHECK 约束。
const (
	IngestSourceWS       = "hl_ws_user_fills"
	IngestSourceBackfill = "hl_rest_backfill"
)

// StreamName 常量对齐 JetStream 拓扑。
const (
	StreamExecFast  = "EXEC_FAST"
	StreamEvtDomain = "EVT_DOMAIN"
)

var (
	// ErrNetworkMismatch 表示尝试将非本实例 signal_network 的地址混入信号池。
	ErrNetworkMismatch = errors.New("whale_ingest: signal_network mismatch")
	// ErrInvalidAddress 表示巨鲸地址格式不符合 0x+40 hex 规范。
	ErrInvalidAddress = errors.New("whale_ingest: invalid evm address")
	// ErrConnPoolFull 表示达到单实例最大 WS 连接数限制。
	ErrConnPoolFull = errors.New("whale_ingest: ws connection pool limit reached")
	// ErrMissingStore 表示未注入 SignalOutboxStore。
	ErrMissingStore = errors.New("whale_ingest: signal outbox store is required")
)

// WhaleKey 是监听订阅去重键（物理仅含 SignalNetwork，严禁混入 execution_network）。
type WhaleKey struct {
	SignalNetwork Network
	WhaleAddress  string
}

// NormalizedWhaleFill 为 WS 与 REST 回补统一的归一化巨鲸成交结构。
type NormalizedWhaleFill struct {
	SignalNetwork Network
	WhaleAddress  string
	Coin          string
	SourceTID     int64
	LegSeq        int32
	OID           int64
	Hash          string
	Side          string // "buy" | "sell"
	Dir           string
	SignalKind    SignalKind
	Px            decimal.Decimal
	Sz            decimal.Decimal
	ClosedPnl     decimal.Decimal
	Crossed       bool
	SignalTimeMs  int64
	IngestedAtMs  int64
	IngestSource  string
	RawPayload    []byte
}

// OutboxRecord 表示与 engine.signals 同事务写入 ops.msg_outbox 的记录。
type OutboxRecord struct {
	EventID           string
	StreamName        string
	Subject           string
	ContractDigest    string
	SchemaFingerprint string
	ContentType       string
	HeadersJSON       []byte
	PayloadPB         []byte
}

// SignalPersistenceBundle 表示单个 PG 事务必须原子落库的完整载荷。
type SignalPersistenceBundle struct {
	Fill              NormalizedWhaleFill
	DispatchLane      SignalLane
	DispatchStatus    string
	ContractDigest    string
	SchemaFingerprint string
	PrimaryOutboxID   string // 指向 fast.copy.* 的 event_id（skipped_stale 时为空）
	OutboxRecords     []OutboxRecord
}

// BackfillRequest 描述窄窗 REST 回补请求。
type BackfillRequest struct {
	Key        WhaleKey
	FromTimeMs int64
	ToTimeMs   int64
	Reason     string // "cold_start" | "ws_reconnect" | "handover_tail"
}

// ConnSnapshot 描述单条 WS 连接健康快照。
type ConnSnapshot struct {
	ConnID       string
	WhaleCount   int
	Whales       []string
	IdleSinceMs  int64
	Disconnected bool
}

// PoolHealthSnapshot 描述多 WS 连接池整体状态。
type PoolHealthSnapshot struct {
	SignalNetwork Network
	ConnCount     int
	TotalWhales   int
	Conns         []ConnSnapshot
}

// SignalOutboxStore 在单个 PG 事务内同写 engine.signals + ops.msg_outbox，并管理水位与活跃巨鲸列表。
type SignalOutboxStore interface {
	ListActiveWhales(ctx context.Context, signalNetwork Network) ([]WhaleKey, error)
	PersistBundle(ctx context.Context, bundle SignalPersistenceBundle) (signalID string, inserted bool, err error)
	LoadWatermark(ctx context.Context, key WhaleKey) (lastSyncedMs int64, found bool, err error)
	AdvanceWatermark(ctx context.Context, key WhaleKey, syncedTimeMs int64) error
	MarkWatermarkFailed(ctx context.Context, key WhaleKey, errMsg string) error
}

// WSConn 抽象单条 Hyperliquid WS 连接（生产由 pkg/hlsdk.WSClient 适配）。
type WSConn interface {
	SubscribeUserFills(ctx context.Context, whaleAddress string) error
	UnsubscribeUserFills(ctx context.Context, whaleAddress string) error
	Close(ctx context.Context) error
}

// WSConnFactory 创建指定 signal_network 的 WS 连接。
type WSConnFactory interface {
	Create(ctx context.Context, network Network, connID string, onFill func(whale string, fill hlsdk.UserFill, isSnapshot bool, subscribedAtMs int64), onReconnect func(whales []string)) (WSConn, error)
}

// BackfillFetcher 抽象 Hyperliquid REST userFillsByTime 分页查询。
type BackfillFetcher interface {
	FetchUserFills(ctx context.Context, network Network, whaleAddress string, startMs, endMs int64) ([]hlsdk.UserFill, error)
}
