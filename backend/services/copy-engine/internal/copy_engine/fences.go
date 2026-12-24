package copy_engine

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/shopspring/decimal"
)

// ErrFenceBusy 表示目标槽位正被其他未过期执行者持有，需退避重试。
var ErrFenceBusy = errors.New("copy_engine: position epoch fence busy")

const (
	// DefaultLeaseTTL 为 PG position_epochs 执行租约时长。
	DefaultLeaseTTL = 5 * time.Second
	// DefaultLeaseRenewInterval 为执行中续租心跳间隔。
	DefaultLeaseRenewInterval = 1500 * time.Millisecond
	// SafeSubmitWindow 为发 HTTP 下单前强制校验的最小剩余租约窗口。
	SafeSubmitWindow = 1500 * time.Millisecond
	// ChainExpireSafetyMargin 为链上 expiresAfter 相对租约过期的提前量。
	ChainExpireSafetyMargin = 500 * time.Millisecond
	// ClockSkewBufferMs 为查无此单时判定 EXPIRED_SAFE 必须等待的时钟缓冲。
	ClockSkewBufferMs int64 = 2000
)

// OrderStatus 对齐 engine.orders.status 单向状态机枚举。
type OrderStatus string

const (
	OrderStatusReceived               OrderStatus = "RECEIVED"
	OrderStatusEvaluating             OrderStatus = "EVALUATING"
	OrderStatusReadyToSubmit          OrderStatus = "READY_TO_SUBMIT"
	OrderStatusSubmitting             OrderStatus = "SUBMITTING"
	OrderStatusSubmittedPendingVerify OrderStatus = "SUBMITTED_PENDING_VERIFY"
	OrderStatusFilled                 OrderStatus = "FILLED"
	OrderStatusPartial                OrderStatus = "PARTIAL"
	OrderStatusCanceled               OrderStatus = "CANCELED"
	OrderStatusExpiredSafe            OrderStatus = "EXPIRED_SAFE"
	OrderStatusRejected               OrderStatus = "REJECTED"
	OrderStatusAbortedSuperseded      OrderStatus = "ABORTED_SUPERSEDED"
)

// OrderLeg 对齐 engine.orders.leg 枚举。
type OrderLeg string

const (
	OrderLegEntry     OrderLeg = "entry"
	OrderLegAdd       OrderLeg = "add"
	OrderLegReduce    OrderLeg = "reduce"
	OrderLegClose     OrderLeg = "close"
	OrderLegFlipClose OrderLeg = "flip_close"
	OrderLegFlipOpen  OrderLeg = "flip_open"
	OrderLegStopLoss  OrderLeg = "stop_loss"
)

// SlippageSource 对齐 engine.orders.slippage_source 枚举。
type SlippageSource string

const (
	SlippageSourceModelBandCapped     SlippageSource = "model_band_capped"
	SlippageSourceUserCapRuleFallback SlippageSource = "user_cap_rule_fallback"
	SlippageSourceRiskReducingExempt  SlippageSource = "risk_reducing_exempt"
)

var (
	// ErrInvalidOrderTransition 表示违反订单单向状态机约束。
	ErrInvalidOrderTransition = errors.New("copy_engine: invalid order status transition")
	// ErrLeaseWindowExpired 表示租约剩余窗口不足 1.5s，严禁发出下单 HTTP 请求。
	ErrLeaseWindowExpired = errors.New("copy_engine: lease remaining window below safety threshold")
	// ErrFenceLost 表示续租或释放租约时 fence_token 已失效。
	ErrFenceLost = errors.New("copy_engine: fence token lost or lease expired")
	// ErrOrderCASConflict 表示 AdvanceOrderStatusCAS 命中 0 行（状态已被并发推进）。
	ErrOrderCASConflict = errors.New("copy_engine: order status CAS conflict")
	// ErrOrderAlreadyExists 表示相同 cloid 的订单已落盘，严禁重复提交。
	ErrOrderAlreadyExists = errors.New("copy_engine: order cloid already exists")
)

// ValidateOrderTransition 校验订单状态是否符合严格单向状态机。
func ValidateOrderTransition(from, to OrderStatus) error {
	var allowed bool
	switch from {
	case OrderStatusReceived:
		allowed = to == OrderStatusEvaluating || to == OrderStatusReadyToSubmit || to == OrderStatusAbortedSuperseded
	case OrderStatusEvaluating:
		allowed = to == OrderStatusReadyToSubmit || to == OrderStatusAbortedSuperseded
	case OrderStatusReadyToSubmit:
		allowed = to == OrderStatusSubmitting || to == OrderStatusAbortedSuperseded
	case OrderStatusSubmitting:
		allowed = to == OrderStatusSubmittedPendingVerify ||
			to == OrderStatusFilled ||
			to == OrderStatusPartial ||
			to == OrderStatusCanceled ||
			to == OrderStatusExpiredSafe ||
			to == OrderStatusRejected
	case OrderStatusSubmittedPendingVerify:
		allowed = to == OrderStatusFilled ||
			to == OrderStatusPartial ||
			to == OrderStatusCanceled ||
			to == OrderStatusExpiredSafe ||
			to == OrderStatusRejected
	case OrderStatusFilled, OrderStatusPartial, OrderStatusCanceled, OrderStatusExpiredSafe, OrderStatusRejected, OrderStatusAbortedSuperseded:
		allowed = false
	default:
		allowed = false
	}
	if !allowed {
		return fmt.Errorf("%w: %s -> %s", ErrInvalidOrderTransition, from, to)
	}
	return nil
}

// EpochState 表示 PG engine.position_epochs 行快照。
type EpochState struct {
	ExecutionNetwork Network
	AccountAddr      string
	Coin             string
	OpenEpoch        int64
	PendingRiskCnt   int32
	FenceToken       int64
	LeaseOwner       string
	LeaseExpiresAt   time.Time
}

// LeaseHandle 表示持有中的 PG engine.position_epochs 执行租约。
// expiresAtNano 指针在值拷贝与续租协程间共享，保证续租结果实时对执行器可见。
type LeaseHandle struct {
	ExecutionNetwork Network
	AccountAddr      string
	Coin             string
	OpenEpoch        int64
	PendingRiskCnt   int32
	FenceToken       int64
	OwnerID          string
	ExpiresAt        time.Time
	expiresAtNano    *atomic.Int64
}

// InitExpiry 绑定共享原子过期时间槽（值拷贝前调用一次即可）。
func (l *LeaseHandle) InitExpiry(exp time.Time) {
	l.ExpiresAt = exp
	if l.expiresAtNano == nil {
		l.expiresAtNano = &atomic.Int64{}
	}
	l.expiresAtNano.Store(exp.UnixNano())
}

// EffectiveExpiresAt 返回包含后台续租刷新后的最新过期时间。
func (l LeaseHandle) EffectiveExpiresAt() time.Time {
	if l.expiresAtNano != nil {
		if ns := l.expiresAtNano.Load(); ns > 0 {
			return time.Unix(0, ns)
		}
	}
	return l.ExpiresAt
}

// HasSafeSubmitWindow 校验发 HTTP 前剩余租约是否严格大于 1.5s。
func (l LeaseHandle) HasSafeSubmitWindow(now time.Time) bool {
	return l.EffectiveExpiresAt().Sub(now) > SafeSubmitWindow
}

// ChainExpiresAfterMs 返回写入 Hyperliquid 订单的链上硬过期时间戳（lease_expires_at - 500ms）。
func (l LeaseHandle) ChainExpiresAfterMs() int64 {
	return l.EffectiveExpiresAt().Add(-ChainExpireSafetyMargin).UnixMilli()
}

// PositionFenceStore 封装 PG engine.position_epochs（严格对齐 backend/sql/queries/engine_epochs.sql）。
// 严禁使用 Valkey 实现资金栅栏。
type PositionFenceStore interface {
	EnsurePositionEpochRow(ctx context.Context, execNet Network, accountAddr, coin string) (EpochState, error)
	ReadObservedOpenEpoch(ctx context.Context, execNet Network, accountAddr, coin string) (EpochState, error)
	AcquireOpenFenceIfFresh(ctx context.Context, execNet Network, accountAddr, coin, ownerID string, observedOpenEpoch int64, ttl time.Duration) (LeaseHandle, bool, error)
	AcquireRiskReducingFence(ctx context.Context, execNet Network, accountAddr, coin, ownerID string, ttl time.Duration) (LeaseHandle, error)
	RenewEpochLease(ctx context.Context, handle LeaseHandle, ttl time.Duration) (LeaseHandle, error)
	ReleaseEpochLease(ctx context.Context, handle LeaseHandle, decrementPendingRisk bool) error
	DecrementPendingRiskCount(ctx context.Context, execNet Network, accountAddr, coin string) error
}

// OrderRecord 对齐 PG engine.orders 行视图。
type OrderRecord struct {
	ID                   string
	SubscriptionID       string
	SignalID             string
	ExecutionNetwork     Network
	AccountAddr          string
	Coin                 string
	Leg                  OrderLeg
	LegSeq               uint32
	Side                 SignalSide
	OrderType            string
	ReduceOnly           bool
	Cloid                string
	HLOid                *int64
	ObservedOpenEpoch    *int64
	FenceToken           *int64
	ExpiresAfterMs       *int64
	EffectiveSlippageBps *uint32
	SlippageSource       *SlippageSource
	LimitPx              decimal.Decimal
	RequestedSz          decimal.Decimal
	FilledSz             decimal.Decimal
	AvgFillPx            *decimal.Decimal
	Status               OrderStatus
	CrossNetworkMode     bool
	ConfigDigest         string
	DecisionID           string
	ErrorCode            string
	ErrorMessage         string
	UpdatedAt            time.Time
}

// InsertOrderParams 对齐 engine_signals_orders.sql: InsertOrder。
type InsertOrderParams struct {
	SubscriptionID       string
	SignalID             string
	ExecutionNetwork     Network
	AccountAddr          string
	Coin                 string
	Leg                  OrderLeg
	LegSeq               uint32
	Side                 SignalSide
	OrderType            string
	ReduceOnly           bool
	Cloid                string
	ObservedOpenEpoch    *int64
	EffectiveSlippageBps *uint32
	SlippageSource       *SlippageSource
	LimitPx              decimal.Decimal
	RequestedSz          decimal.Decimal
	Status               OrderStatus
	CrossNetworkMode     bool
	ConfigDigest         string
	DecisionID           string
}

// RecordOrderSubmittingParams 对齐 engine_signals_orders.sql: RecordOrderSubmitting。
type RecordOrderSubmittingParams struct {
	OrderID        string
	ExpectedStatus OrderStatus
	FenceToken     int64
	ExpiresAfterMs int64
}

// AdvanceOrderCASParams 对齐 engine_signals_orders.sql: AdvanceOrderStatusCAS。
type AdvanceOrderCASParams struct {
	OrderID        string
	ExpectedStatus OrderStatus
	NextStatus     OrderStatus
	HLOid          *int64
	FilledSz       *decimal.Decimal
	AvgFillPx      *decimal.Decimal
	ErrorCode      string
	ErrorMessage   string
}

// OrderStore 对齐 backend/sql/queries/engine_signals_orders.sql 订单持久化接口。
type OrderStore interface {
	InsertOrder(ctx context.Context, params InsertOrderParams) (OrderRecord, error)
	GetOrderByCloid(ctx context.Context, cloid string) (OrderRecord, error)
	RecordOrderSubmitting(ctx context.Context, params RecordOrderSubmittingParams) (OrderRecord, error)
	AdvanceOrderStatusCAS(ctx context.Context, params AdvanceOrderCASParams) (OrderRecord, error)
	ListPendingVerifyOrders(ctx context.Context, execNet Network, accountAddr, coin string) ([]OrderRecord, error)
}

// PendingTarget 描述启动接管扫描时指定检查的 (execution_network, account_addr, coin) 目标。
type PendingTarget struct {
	ExecutionNetwork Network
	AccountAddr      string
	Coin             string
}

// HasPendingSubmittingOrVerify 报告某目标是否存在 SUBMITTING / SUBMITTED_PENDING_VERIFY 订单。
func HasPendingSubmittingOrVerify(ctx context.Context, store OrderStore, execNet Network, accountAddr, coin string) (bool, error) {
	orders, err := store.ListPendingVerifyOrders(ctx, execNet, accountAddr, coin)
	if err != nil {
		return false, fmt.Errorf("list pending verify orders: %w", err)
	}
	return len(orders) > 0, nil
}
