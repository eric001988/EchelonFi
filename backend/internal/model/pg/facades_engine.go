package pg

import (
	"context"
	"fmt"
	"strings"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

// EngineSubscription 为 engine.subscriptions 的纯 Go 领域模型。
type EngineSubscription struct {
	ID                   string
	UserID               string
	CopyAccountID        string
	CopyAccountAddress   string
	WhaleAddress         string
	SignalNetwork        string
	ExecutionNetwork     string
	Status               string
	CopyMode             string
	FollowDirection      string
	FixedMarginUsdc      decimal.Decimal
	ProportionalRatio    decimal.Decimal
	MaxLeverage          int32
	MaxSingleMarginRatio decimal.Decimal
	MaxOpenSlippageBps   int32
	AntiKnifeFloorBps    int32
	StopLossPct          decimal.Decimal
	TakeProfitPct        *decimal.Decimal
	DailyMaxLossPct      decimal.Decimal
	RiskPreference       string
	DecisionEnabled      bool
	AllowEarlyReduce     bool
	CoinAccountRoutes    []byte
	DecoupledCoins       []byte
	ConfigDigest         string
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// ActiveWhale 表示当前至少存在一条活跃订阅的信号鲸鱼。
type ActiveWhale struct {
	SignalNetwork string
	WhaleAddress  string
}

// EnginePositionEpoch 为 engine.position_epochs 资金栅栏的纯 Go 领域模型。
type EnginePositionEpoch struct {
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	OpenEpoch        int64
	PendingRiskCnt   int32
	FenceToken       int64
	LeaseOwner       string
	LeaseExpiresAt   *time.Time
	UpdatedAt        time.Time
}

// EpochFenceSnapshot 为读取或抢占开仓/续租栅栏后返回的快照。
type EpochFenceSnapshot struct {
	OpenEpoch      int64
	PendingRiskCnt int32
	FenceToken     int64
	LeaseOwner     string
	LeaseExpiresAt *time.Time
}

// EpochLeaseRelease 为释放资金栅栏租约后的结果。
type EpochLeaseRelease struct {
	OpenEpoch      int64
	PendingRiskCnt int32
	FenceToken     int64
	UpdatedAt      time.Time
}

// EngineSignal 为 engine.signals 的纯 Go 领域模型。
type EngineSignal struct {
	ID             string
	SignalNetwork  string
	WhaleAddress   string
	Coin           string
	SourceTid      int64
	LegSeq         int32
	SignalKind     string
	Side           string
	WhalePx        decimal.Decimal
	WhaleSz        decimal.Decimal
	ClosedPnlUsdc  decimal.Decimal
	SignalTimeMs   int64
	IngestedAtMs   int64
	IngestSource   string
	DispatchLane   string
	DispatchStatus string
	ContractDigest string
	OutboxEventID  string
	RawPayload     []byte
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

// EngineOrder 为 engine.orders 的纯 Go 领域模型。
type EngineOrder struct {
	ID                   string
	SubscriptionID       string
	SignalID             string
	ExecutionNetwork     string
	AccountAddr          string
	Coin                 string
	Leg                  string
	LegSeq               int32
	Side                 string
	OrderType            string
	ReduceOnly           bool
	Cloid                string
	HlOid                *int64
	ObservedOpenEpoch    *int64
	FenceToken           *int64
	ExpiresAfterMs       *int64
	EffectiveSlippageBps *int32
	SlippageSource       string
	LimitPx              decimal.Decimal
	RequestedSz          decimal.Decimal
	FilledSz             decimal.Decimal
	AvgFillPx            *decimal.Decimal
	Status               string
	CrossNetworkMode     bool
	ConfigDigest         string
	DecisionID           string
	ErrorCode            string
	ErrorMessage         string
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// EngineExecution 为 engine.executions 的纯 Go 领域模型。
type EngineExecution struct {
	ID               string
	OrderID          string
	SubscriptionID   string
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	Side             string
	Px               decimal.Decimal
	Sz               decimal.Decimal
	FeeUsdc          decimal.Decimal
	BuilderFeeUsdc   decimal.Decimal
	HlTid            int64
	ExecutedAt       time.Time
}

// EnginePositionAllocation 为 engine.position_allocations 的纯 Go 领域模型。
type EnginePositionAllocation struct {
	ExecutionNetwork    string
	AccountAddr         string
	Coin                string
	SubscriptionID      string
	IsolatedAccountID   string
	AllocatedSzi        decimal.Decimal
	AvgEntryPx          decimal.Decimal
	RealizedPnlUsdc     decimal.Decimal
	ActiveStopLossCloid string
	StopLossTriggerPx   *decimal.Decimal
	LastOrderID         string
	LastReconciledAt    time.Time
	DriftReason         string
	UpdatedAt           time.Time
}

// EngineStopLossRepairTask 为 engine.stop_loss_repair_tasks 的纯 Go 领域模型。
type EngineStopLossRepairTask struct {
	ID               string
	ExecutionNetwork string
	SubscriptionID   string
	AccountAddr      string
	Coin             string
	SourceOrderID    string
	RemainingSz      decimal.Decimal
	TargetStopPx     decimal.Decimal
	Side             string
	Status           string
	AttemptCount     int32
	MaxAttempts      int32
	LastError        string
	RestoredCloid    string
	NextRetryAt      time.Time
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// EngineReclaimTask 为 engine.reclaim_tasks 的纯 Go 领域模型。
type EngineReclaimTask struct {
	ID                   string
	ExecutionNetwork     string
	UserID               string
	SourceAccountID      string
	SourceAccountAddress string
	TargetFundingAddress string
	TriggerOrderID       string
	IdempotencyKey       string
	Status               string
	ReclaimedAmountUsdc  *decimal.Decimal
	TransferTxHash       string
	AttemptCount         int32
	MaxAttempts          int32
	LastError            string
	NextRetryAt          time.Time
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// CreateSubscriptionParams 创建跟单订阅参数。
type CreateSubscriptionParams struct {
	UserID               string
	CopyAccountID        string
	CopyAccountAddress   string
	WhaleAddress         string
	SignalNetwork        string
	ExecutionNetwork     string
	CopyMode             string
	FollowDirection      string
	FixedMarginUsdc      decimal.Decimal
	ProportionalRatio    decimal.Decimal
	MaxLeverage          int32
	MaxSingleMarginRatio decimal.Decimal
	MaxOpenSlippageBps   int32
	AntiKnifeFloorBps    int32
	StopLossPct          decimal.Decimal
	TakeProfitPct        *decimal.Decimal
	DailyMaxLossPct      decimal.Decimal
	RiskPreference       string
	DecisionEnabled      bool
	AllowEarlyReduce     bool
	CoinAccountRoutes    []byte
	DecoupledCoins       []byte
	ConfigDigest         string
}

// UpdateSubscriptionRiskParams 更新订阅风控参数。
type UpdateSubscriptionRiskParams struct {
	ID                   string
	UserID               string
	MaxLeverage          int32
	MaxSingleMarginRatio decimal.Decimal
	MaxOpenSlippageBps   int32
	AntiKnifeFloorBps    int32
	StopLossPct          decimal.Decimal
	TakeProfitPct        *decimal.Decimal
	DailyMaxLossPct      decimal.Decimal
	RiskPreference       string
	DecisionEnabled      bool
	AllowEarlyReduce     bool
	ConfigDigest         string
}

// AcquireOpenFenceParams 抢占开仓栅栏租约的参数。
type AcquireOpenFenceParams struct {
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	LeaseOwner       string
	ExpectedEpoch    int64
	LeaseSecs        int32
}

// AcquireRiskReducingFenceParams 抢占减仓/平仓风险栅栏的参数。
type AcquireRiskReducingFenceParams struct {
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	LeaseOwner       string
	LeaseSecs        int32
}

// RenewEpochLeaseParams 续期资金栅栏租约参数。
type RenewEpochLeaseParams struct {
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	LeaseOwner       string
	FenceToken       int64
	LeaseSecs        int32
}

// ReleaseEpochLeaseParams 释放资金栅栏租约参数。
type ReleaseEpochLeaseParams struct {
	ExecutionNetwork    string
	AccountAddr         string
	Coin                string
	LeaseOwner          string
	FenceToken          int64
	DecrementRiskAction bool
}

// InsertSignalParams 写入跟单信号参数。
type InsertSignalParams struct {
	ID             string
	SignalNetwork  string
	WhaleAddress   string
	Coin           string
	SourceTid      int64
	LegSeq         int32
	SignalKind     string
	Side           string
	WhalePx        decimal.Decimal
	WhaleSz        decimal.Decimal
	ClosedPnlUsdc  decimal.Decimal
	SignalTimeMs   int64
	IngestedAtMs   int64
	IngestSource   string
	DispatchLane   string
	DispatchStatus string
	ContractDigest string
	OutboxEventID  string
	RawPayload     []byte
}

// InsertOrderParams 插入订单参数。
type InsertOrderParams struct {
	SubscriptionID       string
	SignalID             string
	ExecutionNetwork     string
	AccountAddr          string
	Coin                 string
	Leg                  string
	LegSeq               int32
	Side                 string
	OrderType            string
	ReduceOnly           bool
	Cloid                string
	ObservedOpenEpoch    *int64
	EffectiveSlippageBps *int32
	SlippageSource       string
	LimitPx              decimal.Decimal
	RequestedSz          decimal.Decimal
	Status               string
	CrossNetworkMode     bool
	ConfigDigest         string
	DecisionID           string
}

// RecordOrderSubmittingParams 记录订单进入 SUBMITTING 状态参数。
type RecordOrderSubmittingParams struct {
	ID             string
	ExpectedStatus string
	FenceToken     *int64
	ExpiresAfterMs *int64
}

// AdvanceOrderCASParams 订单状态 CAS 推进参数。
type AdvanceOrderCASParams struct {
	ID             string
	ExpectedStatus string
	TargetStatus   string
	HlOid          *int64
	FilledSz       *decimal.Decimal
	AvgFillPx      *decimal.Decimal
	ErrorCode      *string
	ErrorMessage   *string
}

// InsertExecutionParams 写入成交明细参数。
type InsertExecutionParams struct {
	OrderID          string
	SubscriptionID   string
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	Side             string
	Px               decimal.Decimal
	Sz               decimal.Decimal
	FeeUsdc          decimal.Decimal
	BuilderFeeUsdc   decimal.Decimal
	HlTid            int64
	ExecutedAt       time.Time
}

// UpsertPositionAllocationParams 更新仓位归属分账参数。
type UpsertPositionAllocationParams struct {
	ExecutionNetwork    string
	AccountAddr         string
	Coin                string
	SubscriptionID      string
	IsolatedAccountID   string
	AllocatedSzi        decimal.Decimal
	AvgEntryPx          decimal.Decimal
	RealizedPnlUsdc     decimal.Decimal
	ActiveStopLossCloid string
	StopLossTriggerPx   *decimal.Decimal
	LastOrderID         string
	DriftReason         string
}

// InsertStopLossRepairTaskParams 插入止损修复任务参数。
type InsertStopLossRepairTaskParams struct {
	ExecutionNetwork string
	SubscriptionID   string
	AccountAddr      string
	Coin             string
	SourceOrderID    string
	RemainingSz      decimal.Decimal
	TargetStopPx     decimal.Decimal
	Side             string
	LastError        string
}

// InsertReclaimTaskParams 插入隔离资金回收任务参数。
type InsertReclaimTaskParams struct {
	ExecutionNetwork     string
	UserID               string
	SourceAccountID      string
	SourceAccountAddress string
	TargetFundingAddress string
	TriggerOrderID       string
	IdempotencyKey       string
}

// CompleteReclaimTaskParams 完结回收任务参数。
type CompleteReclaimTaskParams struct {
	ID                  string
	Status              string
	ReclaimedAmountUsdc *decimal.Decimal
	TransferTxHash      string
}

// CreateSubscription 创建跟单订阅（自动感知 txCtx）。
func (s *Store) CreateSubscription(ctx context.Context, arg CreateSubscriptionParams) (EngineSubscription, error) {
	uid, err := parseRequiredUUID("user_id", arg.UserID)
	if err != nil {
		return EngineSubscription{}, err
	}
	aid, err := parseRequiredUUID("copy_account_id", arg.CopyAccountID)
	if err != nil {
		return EngineSubscription{}, err
	}
	dir := arg.FollowDirection
	if dir == "" {
		dir = "forward"
	}
	row, err := s.Queries(ctx).CreateSubscription(ctx, sqlcdb.CreateSubscriptionParams{
		UserID:               uid,
		CopyAccountID:        aid,
		Lower:                arg.CopyAccountAddress,
		Lower_2:              arg.WhaleAddress,
		SignalNetwork:        arg.SignalNetwork,
		ExecutionNetwork:     arg.ExecutionNetwork,
		CopyMode:             arg.CopyMode,
		FollowDirection:      dir,
		FixedMarginUsdc:      arg.FixedMarginUsdc,
		ProportionalRatio:    arg.ProportionalRatio,
		MaxLeverage:          arg.MaxLeverage,
		MaxSingleMarginRatio: arg.MaxSingleMarginRatio,
		MaxOpenSlippageBps:   arg.MaxOpenSlippageBps,
		AntiKnifeFloorBps:    arg.AntiKnifeFloorBps,
		StopLossPct:          arg.StopLossPct,
		TakeProfitPct:        nullDecimalFromPtr(arg.TakeProfitPct),
		DailyMaxLossPct:      arg.DailyMaxLossPct,
		RiskPreference:       arg.RiskPreference,
		DecisionEnabled:      arg.DecisionEnabled,
		AllowEarlyReduce:     arg.AllowEarlyReduce,
		CoinAccountRoutes:    normalizeJSON(arg.CoinAccountRoutes, "{}"),
		DecoupledCoins:       normalizeJSON(arg.DecoupledCoins, "[]"),
		ConfigDigest:         arg.ConfigDigest,
	})
	if err != nil {
		return EngineSubscription{}, fmt.Errorf("create subscription: %w", err)
	}
	return toEngineSubscription(row), nil
}

// GetSubscriptionByID 按 ID 获取订阅（自动感知 txCtx）。
func (s *Store) GetSubscriptionByID(ctx context.Context, id string) (EngineSubscription, error) {
	sid, err := parseRequiredUUID("subscription_id", id)
	if err != nil {
		return EngineSubscription{}, err
	}
	row, err := s.Queries(ctx).GetSubscriptionByID(ctx, sid)
	if err != nil {
		return EngineSubscription{}, fmt.Errorf("get subscription by id: %w", err)
	}
	return toEngineSubscription(row), nil
}

// ListSubscriptionsByUser 列出用户的全部订阅（自动感知 txCtx）。
func (s *Store) ListSubscriptionsByUser(ctx context.Context, userID string) ([]EngineSubscription, error) {
	uid, err := parseRequiredUUID("user_id", userID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListSubscriptionsByUser(ctx, uid)
	if err != nil {
		return nil, fmt.Errorf("list subscriptions by user: %w", err)
	}
	out := make([]EngineSubscription, len(rows))
	for i := range rows {
		out[i] = toEngineSubscription(rows[i])
	}
	return out, nil
}

// ListActiveSubscriptionsBySignalWhale 按信号网络与鲸鱼地址查询全部活跃订阅（自动感知 txCtx）。
func (s *Store) ListActiveSubscriptionsBySignalWhale(ctx context.Context, signalNetwork, whaleAddress string) ([]EngineSubscription, error) {
	rows, err := s.Queries(ctx).ListActiveSubscriptionsBySignalWhale(ctx, sqlcdb.ListActiveSubscriptionsBySignalWhaleParams{
		SignalNetwork: signalNetwork,
		Lower:         whaleAddress,
	})
	if err != nil {
		return nil, fmt.Errorf("list active subscriptions by whale: %w", err)
	}
	out := make([]EngineSubscription, len(rows))
	for i := range rows {
		out[i] = toEngineSubscription(rows[i])
	}
	return out, nil
}

// ListRiskReducingSubscriptionsBySignalWhale 按信号网络与鲸鱼地址查询需执行风控减/平仓的订阅（含暂停/熔断）（自动感知 txCtx）。
func (s *Store) ListRiskReducingSubscriptionsBySignalWhale(ctx context.Context, signalNetwork, whaleAddress string) ([]EngineSubscription, error) {
	rows, err := s.Queries(ctx).ListRiskReducingSubscriptionsBySignalWhale(ctx, sqlcdb.ListRiskReducingSubscriptionsBySignalWhaleParams{
		SignalNetwork: signalNetwork,
		Lower:         whaleAddress,
	})
	if err != nil {
		return nil, fmt.Errorf("list risk reducing subscriptions by whale: %w", err)
	}
	out := make([]EngineSubscription, len(rows))
	for i := range rows {
		out[i] = toEngineSubscription(rows[i])
	}
	return out, nil
}

// ListActiveWhales 列出存在活跃订阅的去重鲸鱼列表（自动感知 txCtx）。
func (s *Store) ListActiveWhales(ctx context.Context) ([]ActiveWhale, error) {
	rows, err := s.Queries(ctx).ListActiveWhales(ctx)
	if err != nil {
		return nil, fmt.Errorf("list active whales: %w", err)
	}
	out := make([]ActiveWhale, len(rows))
	for i := range rows {
		out[i] = ActiveWhale{
			SignalNetwork: rows[i].SignalNetwork,
			WhaleAddress:  rows[i].WhaleAddress,
		}
	}
	return out, nil
}

// UpdateSubscriptionStatus 更新订阅状态（自动感知 txCtx）。
func (s *Store) UpdateSubscriptionStatus(ctx context.Context, id, userID, status string) (EngineSubscription, error) {
	sid, err := parseRequiredUUID("subscription_id", id)
	if err != nil {
		return EngineSubscription{}, err
	}
	uid, err := parseRequiredUUID("user_id", userID)
	if err != nil {
		return EngineSubscription{}, err
	}
	row, err := s.Queries(ctx).UpdateSubscriptionStatus(ctx, sqlcdb.UpdateSubscriptionStatusParams{
		ID:     sid,
		UserID: uid,
		Status: status,
	})
	if err != nil {
		return EngineSubscription{}, fmt.Errorf("update subscription status: %w", err)
	}
	return toEngineSubscription(row), nil
}

// UpdateSubscriptionRisk 更新订阅风控配置（自动感知 txCtx）。
func (s *Store) UpdateSubscriptionRisk(ctx context.Context, arg UpdateSubscriptionRiskParams) (EngineSubscription, error) {
	sid, err := parseRequiredUUID("subscription_id", arg.ID)
	if err != nil {
		return EngineSubscription{}, err
	}
	uid, err := parseRequiredUUID("user_id", arg.UserID)
	if err != nil {
		return EngineSubscription{}, err
	}
	row, err := s.Queries(ctx).UpdateSubscriptionRisk(ctx, sqlcdb.UpdateSubscriptionRiskParams{
		ID:                   sid,
		UserID:               uid,
		MaxLeverage:          arg.MaxLeverage,
		MaxSingleMarginRatio: arg.MaxSingleMarginRatio,
		MaxOpenSlippageBps:   arg.MaxOpenSlippageBps,
		AntiKnifeFloorBps:    arg.AntiKnifeFloorBps,
		StopLossPct:          arg.StopLossPct,
		TakeProfitPct:        nullDecimalFromPtr(arg.TakeProfitPct),
		DailyMaxLossPct:      arg.DailyMaxLossPct,
		RiskPreference:       arg.RiskPreference,
		DecisionEnabled:      arg.DecisionEnabled,
		AllowEarlyReduce:     arg.AllowEarlyReduce,
		ConfigDigest:         arg.ConfigDigest,
	})
	if err != nil {
		return EngineSubscription{}, fmt.Errorf("update subscription risk: %w", err)
	}
	return toEngineSubscription(row), nil
}

// UpdateSubscriptionCoinRoutes 更新币种路由 JSONB（自动感知 txCtx）。
func (s *Store) UpdateSubscriptionCoinRoutes(ctx context.Context, id string, routesJSON []byte) (EngineSubscription, error) {
	sid, err := parseRequiredUUID("subscription_id", id)
	if err != nil {
		return EngineSubscription{}, err
	}
	row, err := s.Queries(ctx).UpdateSubscriptionCoinRoutes(ctx, sqlcdb.UpdateSubscriptionCoinRoutesParams{
		ID:                sid,
		CoinAccountRoutes: normalizeJSON(routesJSON, "{}"),
	})
	if err != nil {
		return EngineSubscription{}, fmt.Errorf("update subscription coin routes: %w", err)
	}
	return toEngineSubscription(row), nil
}

// EnsurePositionEpochRow 确保指定 (network, account, coin) 的资金栅栏行存在（自动感知 txCtx）。
func (s *Store) EnsurePositionEpochRow(ctx context.Context, executionNetwork, accountAddr, coin string) (EnginePositionEpoch, error) {
	row, err := s.Queries(ctx).EnsurePositionEpochRow(ctx, sqlcdb.EnsurePositionEpochRowParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
		Coin:             coin,
	})
	if err != nil {
		return EnginePositionEpoch{}, fmt.Errorf("ensure position epoch row: %w", err)
	}
	return toEnginePositionEpoch(row), nil
}

// ReadObservedOpenEpoch 读取当前资金栅栏 epoch 与租约快照（自动感知 txCtx）。
func (s *Store) ReadObservedOpenEpoch(ctx context.Context, executionNetwork, accountAddr, coin string) (EpochFenceSnapshot, error) {
	row, err := s.Queries(ctx).ReadObservedOpenEpoch(ctx, sqlcdb.ReadObservedOpenEpochParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
		Coin:             coin,
	})
	if err != nil {
		return EpochFenceSnapshot{}, fmt.Errorf("read observed open epoch: %w", err)
	}
	return EpochFenceSnapshot{
		OpenEpoch:      row.OpenEpoch,
		PendingRiskCnt: row.PendingRiskCnt,
		FenceToken:     row.FenceToken,
		LeaseOwner:     textToString(row.LeaseOwner),
		LeaseExpiresAt: timeToPtr(row.LeaseExpiresAt),
	}, nil
}

// AcquireOpenFenceIfFresh 仅在 epoch 未变更且无挂起风险减仓时抢占开仓租约（自动感知 txCtx）。
func (s *Store) AcquireOpenFenceIfFresh(ctx context.Context, arg AcquireOpenFenceParams) (EpochFenceSnapshot, error) {
	row, err := s.Queries(ctx).AcquireOpenFenceIfFresh(ctx, sqlcdb.AcquireOpenFenceIfFreshParams{
		ExecutionNetwork: arg.ExecutionNetwork,
		Lower:            arg.AccountAddr,
		Coin:             arg.Coin,
		LeaseOwner:       OptionalText(arg.LeaseOwner),
		OpenEpoch:        arg.ExpectedEpoch,
		Column6:          arg.LeaseSecs,
	})
	if err != nil {
		return EpochFenceSnapshot{}, fmt.Errorf("acquire open fence if fresh: %w", err)
	}
	return EpochFenceSnapshot{
		OpenEpoch:      row.OpenEpoch,
		PendingRiskCnt: row.PendingRiskCnt,
		FenceToken:     row.FenceToken,
		LeaseOwner:     textToString(row.LeaseOwner),
		LeaseExpiresAt: timeToPtr(row.LeaseExpiresAt),
	}, nil
}

// AcquireRiskReducingFence 递增 open_epoch 与 pending_risk_cnt 以优先抢占减仓/平仓栅栏（自动感知 txCtx）。
func (s *Store) AcquireRiskReducingFence(ctx context.Context, arg AcquireRiskReducingFenceParams) (EnginePositionEpoch, error) {
	row, err := s.Queries(ctx).AcquireRiskReducingFence(ctx, sqlcdb.AcquireRiskReducingFenceParams{
		ExecutionNetwork: arg.ExecutionNetwork,
		Lower:            arg.AccountAddr,
		Coin:             arg.Coin,
		LeaseOwner:       OptionalText(arg.LeaseOwner),
		Column5:          arg.LeaseSecs,
	})
	if err != nil {
		return EnginePositionEpoch{}, fmt.Errorf("acquire risk reducing fence: %w", err)
	}
	return toEnginePositionEpoch(row), nil
}

// RenewEpochLease 续期当前持有者及 fence_token 的栅栏租约（自动感知 txCtx）。
func (s *Store) RenewEpochLease(ctx context.Context, arg RenewEpochLeaseParams) (EpochFenceSnapshot, error) {
	row, err := s.Queries(ctx).RenewEpochLease(ctx, sqlcdb.RenewEpochLeaseParams{
		ExecutionNetwork: arg.ExecutionNetwork,
		Lower:            arg.AccountAddr,
		Coin:             arg.Coin,
		LeaseOwner:       OptionalText(arg.LeaseOwner),
		FenceToken:       arg.FenceToken,
		Column6:          arg.LeaseSecs,
	})
	if err != nil {
		return EpochFenceSnapshot{}, fmt.Errorf("renew epoch lease: %w", err)
	}
	return EpochFenceSnapshot{
		OpenEpoch:      row.OpenEpoch,
		PendingRiskCnt: row.PendingRiskCnt,
		FenceToken:     row.FenceToken,
		LeaseOwner:     textToString(row.LeaseOwner),
		LeaseExpiresAt: timeToPtr(row.LeaseExpiresAt),
	}, nil
}

// ReleaseEpochLease 释放栅栏租约并可选扣减 pending_risk_cnt（自动感知 txCtx）。
func (s *Store) ReleaseEpochLease(ctx context.Context, arg ReleaseEpochLeaseParams) (EpochLeaseRelease, error) {
	row, err := s.Queries(ctx).ReleaseEpochLease(ctx, sqlcdb.ReleaseEpochLeaseParams{
		ExecutionNetwork: arg.ExecutionNetwork,
		Lower:            arg.AccountAddr,
		Coin:             arg.Coin,
		LeaseOwner:       OptionalText(arg.LeaseOwner),
		FenceToken:       arg.FenceToken,
		Column6:          arg.DecrementRiskAction,
	})
	if err != nil {
		return EpochLeaseRelease{}, fmt.Errorf("release epoch lease: %w", err)
	}
	return EpochLeaseRelease{
		OpenEpoch:      row.OpenEpoch,
		PendingRiskCnt: row.PendingRiskCnt,
		FenceToken:     row.FenceToken,
		UpdatedAt:      timeToTime(row.UpdatedAt),
	}, nil
}

// DecrementPendingRiskCount 单独扣减 pending_risk_cnt（下限为 0）（自动感知 txCtx）。
func (s *Store) DecrementPendingRiskCount(ctx context.Context, executionNetwork, accountAddr, coin string) error {
	if err := s.Queries(ctx).DecrementPendingRiskCount(ctx, sqlcdb.DecrementPendingRiskCountParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
		Coin:             coin,
	}); err != nil {
		return fmt.Errorf("decrement pending risk count: %w", err)
	}
	return nil
}

// InsertSignalOnConflictDoNothing 幂等写入鲸鱼信号（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertSignalOnConflictDoNothing(ctx context.Context, arg InsertSignalParams) (EngineSignal, error) {
	sigID := strings.TrimSpace(arg.ID)
	if sigID == "" {
		sigID = uuid.NewString()
	}
	parsedSigID, err := parseRequiredUUID("id", sigID)
	if err != nil {
		return EngineSignal{}, err
	}
	outboxID, err := parseOptionalUUID("outbox_event_id", arg.OutboxEventID)
	if err != nil {
		return EngineSignal{}, err
	}
	row, err := s.Queries(ctx).InsertSignalOnConflictDoNothing(ctx, sqlcdb.InsertSignalOnConflictDoNothingParams{
		ID:             parsedSigID,
		SignalNetwork:  arg.SignalNetwork,
		Lower:          arg.WhaleAddress,
		Coin:           arg.Coin,
		SourceTid:      arg.SourceTid,
		LegSeq:         arg.LegSeq,
		SignalKind:     arg.SignalKind,
		Side:           arg.Side,
		WhalePx:        arg.WhalePx,
		WhaleSz:        arg.WhaleSz,
		ClosedPnlUsdc:  arg.ClosedPnlUsdc,
		SignalTimeMs:   arg.SignalTimeMs,
		IngestedAtMs:   arg.IngestedAtMs,
		IngestSource:   arg.IngestSource,
		DispatchLane:   arg.DispatchLane,
		DispatchStatus: arg.DispatchStatus,
		ContractDigest: arg.ContractDigest,
		OutboxEventID:  outboxID,
		RawPayload:     normalizeJSON(arg.RawPayload, "{}"),
	})
	if err != nil {
		return EngineSignal{}, fmt.Errorf("insert engine signal: %w", err)
	}
	return toEngineSignal(row), nil
}

// UpdateSignalDispatchStatus 更新信号分发状态（自动感知 txCtx）。
func (s *Store) UpdateSignalDispatchStatus(ctx context.Context, id, dispatchStatus string) error {
	sid, err := parseRequiredUUID("signal_id", id)
	if err != nil {
		return err
	}
	if err := s.Queries(ctx).UpdateSignalDispatchStatus(ctx, sqlcdb.UpdateSignalDispatchStatusParams{
		ID:             sid,
		DispatchStatus: dispatchStatus,
	}); err != nil {
		return fmt.Errorf("update signal dispatch status: %w", err)
	}
	return nil
}

// ListRecentSignalsByWhale 查询鲸鱼最近信号列表（自动感知 txCtx）。
func (s *Store) ListRecentSignalsByWhale(ctx context.Context, signalNetwork, whaleAddress string, limit int32) ([]EngineSignal, error) {
	rows, err := s.Queries(ctx).ListRecentSignalsByWhale(ctx, sqlcdb.ListRecentSignalsByWhaleParams{
		SignalNetwork: signalNetwork,
		Lower:         whaleAddress,
		Limit:         limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list recent signals by whale: %w", err)
	}
	out := make([]EngineSignal, len(rows))
	for i := range rows {
		out[i] = toEngineSignal(rows[i])
	}
	return out, nil
}

// InsertOrder 创建跟单订单记录（自动感知 txCtx）。
func (s *Store) InsertOrder(ctx context.Context, arg InsertOrderParams) (EngineOrder, error) {
	subID, err := parseRequiredUUID("subscription_id", arg.SubscriptionID)
	if err != nil {
		return EngineOrder{}, err
	}
	sigID, err := parseRequiredUUID("signal_id", arg.SignalID)
	if err != nil {
		return EngineOrder{}, err
	}
	decID, err := parseOptionalUUID("decision_id", arg.DecisionID)
	if err != nil {
		return EngineOrder{}, err
	}
	row, err := s.Queries(ctx).InsertOrder(ctx, sqlcdb.InsertOrderParams{
		SubscriptionID:       subID,
		SignalID:             sigID,
		ExecutionNetwork:     arg.ExecutionNetwork,
		Lower:                arg.AccountAddr,
		Coin:                 arg.Coin,
		Leg:                  arg.Leg,
		LegSeq:               arg.LegSeq,
		Side:                 arg.Side,
		OrderType:            arg.OrderType,
		ReduceOnly:           arg.ReduceOnly,
		Lower_2:              arg.Cloid,
		ObservedOpenEpoch:    int8FromPtr(arg.ObservedOpenEpoch),
		EffectiveSlippageBps: int4FromPtr(arg.EffectiveSlippageBps),
		SlippageSource:       OptionalText(arg.SlippageSource),
		LimitPx:              arg.LimitPx,
		RequestedSz:          arg.RequestedSz,
		Status:               arg.Status,
		CrossNetworkMode:     arg.CrossNetworkMode,
		ConfigDigest:         arg.ConfigDigest,
		DecisionID:           decID,
	})
	if err != nil {
		return EngineOrder{}, fmt.Errorf("insert engine order: %w", err)
	}
	return toEngineOrder(row), nil
}

// InsertOrderOnConflictDoNothing 按 cloid 幂等写入跟单委托单（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertOrderOnConflictDoNothing(ctx context.Context, arg InsertOrderParams) (EngineOrder, error) {
	subID, err := parseRequiredUUID("subscription_id", arg.SubscriptionID)
	if err != nil {
		return EngineOrder{}, err
	}
	sigID, err := parseRequiredUUID("signal_id", arg.SignalID)
	if err != nil {
		return EngineOrder{}, err
	}
	decID, err := parseOptionalUUID("decision_id", arg.DecisionID)
	if err != nil {
		return EngineOrder{}, err
	}
	row, err := s.Queries(ctx).InsertOrderOnConflictDoNothing(ctx, sqlcdb.InsertOrderOnConflictDoNothingParams{
		SubscriptionID:       subID,
		SignalID:             sigID,
		ExecutionNetwork:     arg.ExecutionNetwork,
		Lower:                arg.AccountAddr,
		Coin:                 arg.Coin,
		Leg:                  arg.Leg,
		LegSeq:               arg.LegSeq,
		Side:                 arg.Side,
		OrderType:            arg.OrderType,
		ReduceOnly:           arg.ReduceOnly,
		Lower_2:              arg.Cloid,
		ObservedOpenEpoch:    int8FromPtr(arg.ObservedOpenEpoch),
		EffectiveSlippageBps: int4FromPtr(arg.EffectiveSlippageBps),
		SlippageSource:       OptionalText(arg.SlippageSource),
		LimitPx:              arg.LimitPx,
		RequestedSz:          arg.RequestedSz,
		Status:               arg.Status,
		CrossNetworkMode:     arg.CrossNetworkMode,
		ConfigDigest:         arg.ConfigDigest,
		DecisionID:           decID,
	})
	if err != nil {
		return EngineOrder{}, fmt.Errorf("insert engine order on conflict do nothing: %w", err)
	}
	return toEngineOrder(row), nil
}

// GetOrderByCloid 按客户端订单 ID（忽略大小写）查询订单（自动感知 txCtx）。
func (s *Store) GetOrderByCloid(ctx context.Context, cloid string) (EngineOrder, error) {
	row, err := s.Queries(ctx).GetOrderByCloid(ctx, cloid)
	if err != nil {
		return EngineOrder{}, fmt.Errorf("get order by cloid: %w", err)
	}
	return toEngineOrder(row), nil
}

// RecordOrderSubmitting CAS 将订单置为 SUBMITTING 并记录 fence_token 与 expires_after_ms（自动感知 txCtx）。
func (s *Store) RecordOrderSubmitting(ctx context.Context, arg RecordOrderSubmittingParams) (EngineOrder, error) {
	oid, err := parseRequiredUUID("order_id", arg.ID)
	if err != nil {
		return EngineOrder{}, err
	}
	row, err := s.Queries(ctx).RecordOrderSubmitting(ctx, sqlcdb.RecordOrderSubmittingParams{
		ID:             oid,
		Status:         arg.ExpectedStatus,
		FenceToken:     int8FromPtr(arg.FenceToken),
		ExpiresAfterMs: int8FromPtr(arg.ExpiresAfterMs),
	})
	if err != nil {
		return EngineOrder{}, fmt.Errorf("record order submitting: %w", err)
	}
	return toEngineOrder(row), nil
}

// AdvanceOrderStatusCAS CAS 推进订单状态并可选回填撮合结果（自动感知 txCtx）。
func (s *Store) AdvanceOrderStatusCAS(ctx context.Context, arg AdvanceOrderCASParams) (EngineOrder, error) {
	oid, err := parseRequiredUUID("order_id", arg.ID)
	if err != nil {
		return EngineOrder{}, err
	}
	row, err := s.Queries(ctx).AdvanceOrderStatusCAS(ctx, sqlcdb.AdvanceOrderStatusCASParams{
		ID:           oid,
		Status:       arg.ExpectedStatus,
		Status_2:     arg.TargetStatus,
		HlOid:        int8FromPtr(arg.HlOid),
		FilledSz:     nullDecimalFromPtr(arg.FilledSz),
		AvgFillPx:    nullDecimalFromPtr(arg.AvgFillPx),
		ErrorCode:    textFromPtr(arg.ErrorCode),
		ErrorMessage: textFromPtr(arg.ErrorMessage),
	})
	if err != nil {
		return EngineOrder{}, fmt.Errorf("advance order status cas: %w", err)
	}
	return toEngineOrder(row), nil
}

// ListOrdersBySubscription 分页列出订阅订单（自动感知 txCtx）。
func (s *Store) ListOrdersBySubscription(ctx context.Context, subscriptionID string, limit, offset int32) ([]EngineOrder, error) {
	sid, err := parseRequiredUUID("subscription_id", subscriptionID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListOrdersBySubscription(ctx, sqlcdb.ListOrdersBySubscriptionParams{
		SubscriptionID: sid,
		Limit:          limit,
		Offset:         offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list orders by subscription: %w", err)
	}
	out := make([]EngineOrder, len(rows))
	for i := range rows {
		out[i] = toEngineOrder(rows[i])
	}
	return out, nil
}

// ListPendingVerifyOrders 查询处于 SUBMITTING / SUBMITTED_PENDING_VERIFY 的待对账订单（自动感知 txCtx）。
func (s *Store) ListPendingVerifyOrders(ctx context.Context, executionNetwork, accountAddr, coin string) ([]EngineOrder, error) {
	rows, err := s.Queries(ctx).ListPendingVerifyOrders(ctx, sqlcdb.ListPendingVerifyOrdersParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
		Coin:             coin,
	})
	if err != nil {
		return nil, fmt.Errorf("list pending verify orders: %w", err)
	}
	out := make([]EngineOrder, len(rows))
	for i := range rows {
		out[i] = toEngineOrder(rows[i])
	}
	return out, nil
}

// HasPendingSubmittingOrVerifyForAccount 跨全币种检查账户是否存在 SUBMITTING / SUBMITTED_PENDING_VERIFY 订单（自动感知 txCtx）。
func (s *Store) HasPendingSubmittingOrVerifyForAccount(ctx context.Context, executionNetwork, accountAddr string) (bool, error) {
	has, err := s.Queries(ctx).HasPendingSubmittingOrVerifyForAccount(ctx, sqlcdb.HasPendingSubmittingOrVerifyForAccountParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
	})
	if err != nil {
		return false, fmt.Errorf("has pending submitting or verify for account: %w", err)
	}
	return has, nil
}

// InsertExecutionOnConflictDoNothing 幂等写入跟单成交回报（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertExecutionOnConflictDoNothing(ctx context.Context, arg InsertExecutionParams) (EngineExecution, error) {
	oid, err := parseRequiredUUID("order_id", arg.OrderID)
	if err != nil {
		return EngineExecution{}, err
	}
	sid, err := parseRequiredUUID("subscription_id", arg.SubscriptionID)
	if err != nil {
		return EngineExecution{}, err
	}
	row, err := s.Queries(ctx).InsertExecutionOnConflictDoNothing(ctx, sqlcdb.InsertExecutionOnConflictDoNothingParams{
		OrderID:          oid,
		SubscriptionID:   sid,
		ExecutionNetwork: arg.ExecutionNetwork,
		Lower:            arg.AccountAddr,
		Coin:             arg.Coin,
		Side:             arg.Side,
		Px:               arg.Px,
		Sz:               arg.Sz,
		FeeUsdc:          arg.FeeUsdc,
		BuilderFeeUsdc:   arg.BuilderFeeUsdc,
		HlTid:            arg.HlTid,
		ExecutedAt:       TimestamptzFromTime(arg.ExecutedAt),
	})
	if err != nil {
		return EngineExecution{}, fmt.Errorf("insert engine execution: %w", err)
	}
	return toEngineExecution(row), nil
}

// ListExecutionsBySubscription 分页列出订阅成交回报（自动感知 txCtx）。
func (s *Store) ListExecutionsBySubscription(ctx context.Context, subscriptionID string, limit, offset int32) ([]EngineExecution, error) {
	sid, err := parseRequiredUUID("subscription_id", subscriptionID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListExecutionsBySubscription(ctx, sqlcdb.ListExecutionsBySubscriptionParams{
		SubscriptionID: sid,
		Limit:          limit,
		Offset:         offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list executions by subscription: %w", err)
	}
	out := make([]EngineExecution, len(rows))
	for i := range rows {
		out[i] = toEngineExecution(rows[i])
	}
	return out, nil
}

// UpsertPositionAllocation 更新或写入子订阅仓位分账（自动感知 txCtx）。
func (s *Store) UpsertPositionAllocation(ctx context.Context, arg UpsertPositionAllocationParams) (EnginePositionAllocation, error) {
	sid, err := parseRequiredUUID("subscription_id", arg.SubscriptionID)
	if err != nil {
		return EnginePositionAllocation{}, err
	}
	isoID, err := parseOptionalUUID("isolated_account_id", arg.IsolatedAccountID)
	if err != nil {
		return EnginePositionAllocation{}, err
	}
	lastOrderID, err := parseOptionalUUID("last_order_id", arg.LastOrderID)
	if err != nil {
		return EnginePositionAllocation{}, err
	}
	row, err := s.Queries(ctx).UpsertPositionAllocation(ctx, sqlcdb.UpsertPositionAllocationParams{
		ExecutionNetwork:    arg.ExecutionNetwork,
		Lower:               arg.AccountAddr,
		Coin:                arg.Coin,
		SubscriptionID:      sid,
		IsolatedAccountID:   isoID,
		AllocatedSzi:        arg.AllocatedSzi,
		AvgEntryPx:          arg.AvgEntryPx,
		RealizedPnlUsdc:     arg.RealizedPnlUsdc,
		ActiveStopLossCloid: OptionalText(arg.ActiveStopLossCloid),
		StopLossTriggerPx:   nullDecimalFromPtr(arg.StopLossTriggerPx),
		LastOrderID:         lastOrderID,
		DriftReason:         OptionalText(arg.DriftReason),
	})
	if err != nil {
		return EnginePositionAllocation{}, fmt.Errorf("upsert position allocation: %w", err)
	}
	return toEnginePositionAllocation(row), nil
}

// SumAllocationsByAccountCoin 汇总指定账户与币种的已分配仓位净量（自动感知 txCtx）。
func (s *Store) SumAllocationsByAccountCoin(ctx context.Context, executionNetwork, accountAddr, coin string) (decimal.Decimal, error) {
	total, err := s.Queries(ctx).SumAllocationsByAccountCoin(ctx, sqlcdb.SumAllocationsByAccountCoinParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
		Coin:             coin,
	})
	if err != nil {
		return decimal.Zero, fmt.Errorf("sum allocations by account coin: %w", err)
	}
	return total, nil
}

// ListOpenAllocationsByAccount 列出指定账户所有非零持仓分账（自动感知 txCtx）。
func (s *Store) ListOpenAllocationsByAccount(ctx context.Context, executionNetwork, accountAddr string) ([]EnginePositionAllocation, error) {
	rows, err := s.Queries(ctx).ListOpenAllocationsByAccount(ctx, sqlcdb.ListOpenAllocationsByAccountParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
	})
	if err != nil {
		return nil, fmt.Errorf("list open allocations by account: %w", err)
	}
	out := make([]EnginePositionAllocation, len(rows))
	for i := range rows {
		out[i] = toEnginePositionAllocation(rows[i])
	}
	return out, nil
}

// ZeroAllocationsForExternalClose 检测到外部强平/手平后将该币种全部非零分账归零（自动感知 txCtx）。
func (s *Store) ZeroAllocationsForExternalClose(ctx context.Context, executionNetwork, accountAddr, coin string) error {
	if err := s.Queries(ctx).ZeroAllocationsForExternalClose(ctx, sqlcdb.ZeroAllocationsForExternalCloseParams{
		ExecutionNetwork: executionNetwork,
		Lower:            accountAddr,
		Coin:             coin,
	}); err != nil {
		return fmt.Errorf("zero allocations for external close: %w", err)
	}
	return nil
}

// InsertStopLossRepairTask 幂等创建止损修复任务（自动感知 txCtx）。
func (s *Store) InsertStopLossRepairTask(ctx context.Context, arg InsertStopLossRepairTaskParams) (EngineStopLossRepairTask, error) {
	sid, err := parseRequiredUUID("subscription_id", arg.SubscriptionID)
	if err != nil {
		return EngineStopLossRepairTask{}, err
	}
	srcOrderID, err := parseRequiredUUID("source_order_id", arg.SourceOrderID)
	if err != nil {
		return EngineStopLossRepairTask{}, err
	}
	row, err := s.Queries(ctx).InsertStopLossRepairTask(ctx, sqlcdb.InsertStopLossRepairTaskParams{
		ExecutionNetwork: arg.ExecutionNetwork,
		SubscriptionID:   sid,
		Lower:            arg.AccountAddr,
		Coin:             arg.Coin,
		SourceOrderID:    srcOrderID,
		RemainingSz:      arg.RemainingSz,
		TargetStopPx:     arg.TargetStopPx,
		Side:             arg.Side,
		LastError:        OptionalText(arg.LastError),
	})
	if err != nil {
		return EngineStopLossRepairTask{}, fmt.Errorf("insert stop loss repair task: %w", err)
	}
	return toEngineStopLossRepairTask(row), nil
}

// ClaimStopLossRepairTasks 抢占到期止损修复任务批次（自动感知 txCtx）。
func (s *Store) ClaimStopLossRepairTasks(ctx context.Context, limit int32) ([]EngineStopLossRepairTask, error) {
	rows, err := s.Queries(ctx).ClaimStopLossRepairTasks(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("claim stop loss repair tasks: %w", err)
	}
	out := make([]EngineStopLossRepairTask, len(rows))
	for i := range rows {
		out[i] = toEngineStopLossRepairTask(rows[i])
	}
	return out, nil
}

// ResolveStopLossRepairTask 完结止损修复任务（自动感知 txCtx）。
func (s *Store) ResolveStopLossRepairTask(ctx context.Context, id, status, restoredCloid string) (EngineStopLossRepairTask, error) {
	tid, err := parseRequiredUUID("repair_task_id", id)
	if err != nil {
		return EngineStopLossRepairTask{}, err
	}
	row, err := s.Queries(ctx).ResolveStopLossRepairTask(ctx, sqlcdb.ResolveStopLossRepairTaskParams{
		ID:            tid,
		Status:        status,
		RestoredCloid: OptionalText(restoredCloid),
	})
	if err != nil {
		return EngineStopLossRepairTask{}, fmt.Errorf("resolve stop loss repair task: %w", err)
	}
	return toEngineStopLossRepairTask(row), nil
}

// RetryOrEscalateStopLossRepairTask 将止损修复任务安排重试或升级紧急告警（自动感知 txCtx）。
func (s *Store) RetryOrEscalateStopLossRepairTask(ctx context.Context, id, lastError string, retryAfterSecs int32) (EngineStopLossRepairTask, error) {
	tid, err := parseRequiredUUID("repair_task_id", id)
	if err != nil {
		return EngineStopLossRepairTask{}, err
	}
	row, err := s.Queries(ctx).RetryOrEscalateStopLossRepairTask(ctx, sqlcdb.RetryOrEscalateStopLossRepairTaskParams{
		ID:        tid,
		LastError: OptionalText(lastError),
		Column3:   retryAfterSecs,
	})
	if err != nil {
		return EngineStopLossRepairTask{}, fmt.Errorf("retry or escalate stop loss repair task: %w", err)
	}
	return toEngineStopLossRepairTask(row), nil
}

// ListPendingRepairTasks 只读列出处于 pending / processing 状态的止损修复任务（无副作用）（自动感知 txCtx）。
func (s *Store) ListPendingRepairTasks(ctx context.Context, limit int32) ([]EngineStopLossRepairTask, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.Queries(ctx).ListPendingRepairTasks(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("list pending repair tasks: %w", err)
	}
	out := make([]EngineStopLossRepairTask, len(rows))
	for i := range rows {
		out[i] = toEngineStopLossRepairTask(rows[i])
	}
	return out, nil
}

// InsertReclaimTask 幂等创建隔离资金回收任务（自动感知 txCtx）。
func (s *Store) InsertReclaimTask(ctx context.Context, arg InsertReclaimTaskParams) (EngineReclaimTask, error) {
	uid, err := parseRequiredUUID("user_id", arg.UserID)
	if err != nil {
		return EngineReclaimTask{}, err
	}
	srcAccID, err := parseRequiredUUID("source_account_id", arg.SourceAccountID)
	if err != nil {
		return EngineReclaimTask{}, err
	}
	trigOrderID, err := parseOptionalUUID("trigger_order_id", arg.TriggerOrderID)
	if err != nil {
		return EngineReclaimTask{}, err
	}
	row, err := s.Queries(ctx).InsertReclaimTask(ctx, sqlcdb.InsertReclaimTaskParams{
		ExecutionNetwork: arg.ExecutionNetwork,
		UserID:           uid,
		SourceAccountID:  srcAccID,
		Lower:            arg.SourceAccountAddress,
		Lower_2:          arg.TargetFundingAddress,
		TriggerOrderID:   trigOrderID,
		IdempotencyKey:   arg.IdempotencyKey,
	})
	if err != nil {
		return EngineReclaimTask{}, fmt.Errorf("insert reclaim task: %w", err)
	}
	return toEngineReclaimTask(row), nil
}

// ClaimReclaimTasks 抢占到期回收任务批次（自动感知 txCtx）。
func (s *Store) ClaimReclaimTasks(ctx context.Context, limit int32) ([]EngineReclaimTask, error) {
	rows, err := s.Queries(ctx).ClaimReclaimTasks(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("claim reclaim tasks: %w", err)
	}
	out := make([]EngineReclaimTask, len(rows))
	for i := range rows {
		out[i] = toEngineReclaimTask(rows[i])
	}
	return out, nil
}

// CompleteReclaimTask 完结回收任务（自动感知 txCtx）。
func (s *Store) CompleteReclaimTask(ctx context.Context, arg CompleteReclaimTaskParams) (EngineReclaimTask, error) {
	tid, err := parseRequiredUUID("reclaim_task_id", arg.ID)
	if err != nil {
		return EngineReclaimTask{}, err
	}
	row, err := s.Queries(ctx).CompleteReclaimTask(ctx, sqlcdb.CompleteReclaimTaskParams{
		ID:                  tid,
		Status:              arg.Status,
		ReclaimedAmountUsdc: nullDecimalFromPtr(arg.ReclaimedAmountUsdc),
		TransferTxHash:      OptionalText(arg.TransferTxHash),
	})
	if err != nil {
		return EngineReclaimTask{}, fmt.Errorf("complete reclaim task: %w", err)
	}
	return toEngineReclaimTask(row), nil
}

// RetryOrEscalateReclaimTask 将回收任务安排重试或升级人工介入（自动感知 txCtx）。
func (s *Store) RetryOrEscalateReclaimTask(ctx context.Context, id, lastError string, retryAfterSecs int32) (EngineReclaimTask, error) {
	tid, err := parseRequiredUUID("reclaim_task_id", id)
	if err != nil {
		return EngineReclaimTask{}, err
	}
	row, err := s.Queries(ctx).RetryOrEscalateReclaimTask(ctx, sqlcdb.RetryOrEscalateReclaimTaskParams{
		ID:        tid,
		LastError: OptionalText(lastError),
		Column3:   retryAfterSecs,
	})
	if err != nil {
		return EngineReclaimTask{}, fmt.Errorf("retry or escalate reclaim task: %w", err)
	}
	return toEngineReclaimTask(row), nil
}

func toEngineSubscription(r sqlcdb.EngineSubscription) EngineSubscription {
	return EngineSubscription{
		ID:                   uuidPtrToString(r.ID),
		UserID:               uuidPtrToString(r.UserID),
		CopyAccountID:        uuidPtrToString(r.CopyAccountID),
		CopyAccountAddress:   r.CopyAccountAddress,
		WhaleAddress:         r.WhaleAddress,
		SignalNetwork:        r.SignalNetwork,
		ExecutionNetwork:     r.ExecutionNetwork,
		Status:               r.Status,
		CopyMode:             r.CopyMode,
		FollowDirection:      r.FollowDirection,
		FixedMarginUsdc:      r.FixedMarginUsdc,
		ProportionalRatio:    r.ProportionalRatio,
		MaxLeverage:          r.MaxLeverage,
		MaxSingleMarginRatio: r.MaxSingleMarginRatio,
		MaxOpenSlippageBps:   r.MaxOpenSlippageBps,
		AntiKnifeFloorBps:    r.AntiKnifeFloorBps,
		StopLossPct:          r.StopLossPct,
		TakeProfitPct:        nullDecimalToPtr(r.TakeProfitPct),
		DailyMaxLossPct:      r.DailyMaxLossPct,
		RiskPreference:       r.RiskPreference,
		DecisionEnabled:      r.DecisionEnabled,
		AllowEarlyReduce:     r.AllowEarlyReduce,
		CoinAccountRoutes:    cloneBytes(r.CoinAccountRoutes),
		DecoupledCoins:       cloneBytes(r.DecoupledCoins),
		ConfigDigest:         r.ConfigDigest,
		CreatedAt:            timeToTime(r.CreatedAt),
		UpdatedAt:            timeToTime(r.UpdatedAt),
	}
}

func toEnginePositionEpoch(r sqlcdb.EnginePositionEpoch) EnginePositionEpoch {
	return EnginePositionEpoch{
		ExecutionNetwork: r.ExecutionNetwork,
		AccountAddr:      r.AccountAddr,
		Coin:             r.Coin,
		OpenEpoch:        r.OpenEpoch,
		PendingRiskCnt:   r.PendingRiskCnt,
		FenceToken:       r.FenceToken,
		LeaseOwner:       textToString(r.LeaseOwner),
		LeaseExpiresAt:   timeToPtr(r.LeaseExpiresAt),
		UpdatedAt:        timeToTime(r.UpdatedAt),
	}
}

func toEngineSignal(r sqlcdb.EngineSignal) EngineSignal {
	return EngineSignal{
		ID:             uuidPtrToString(r.ID),
		SignalNetwork:  r.SignalNetwork,
		WhaleAddress:   r.WhaleAddress,
		Coin:           r.Coin,
		SourceTid:      r.SourceTid,
		LegSeq:         r.LegSeq,
		SignalKind:     r.SignalKind,
		Side:           r.Side,
		WhalePx:        r.WhalePx,
		WhaleSz:        r.WhaleSz,
		ClosedPnlUsdc:  r.ClosedPnlUsdc,
		SignalTimeMs:   r.SignalTimeMs,
		IngestedAtMs:   r.IngestedAtMs,
		IngestSource:   r.IngestSource,
		DispatchLane:   r.DispatchLane,
		DispatchStatus: r.DispatchStatus,
		ContractDigest: r.ContractDigest,
		OutboxEventID:  uuidPtrToString(r.OutboxEventID),
		RawPayload:     cloneBytes(r.RawPayload),
		CreatedAt:      timeToTime(r.CreatedAt),
		UpdatedAt:      timeToTime(r.UpdatedAt),
	}
}

func toEngineOrder(r sqlcdb.EngineOrder) EngineOrder {
	return EngineOrder{
		ID:                   uuidPtrToString(r.ID),
		SubscriptionID:       uuidPtrToString(r.SubscriptionID),
		SignalID:             uuidPtrToString(r.SignalID),
		ExecutionNetwork:     r.ExecutionNetwork,
		AccountAddr:          r.AccountAddr,
		Coin:                 r.Coin,
		Leg:                  r.Leg,
		LegSeq:               r.LegSeq,
		Side:                 r.Side,
		OrderType:            r.OrderType,
		ReduceOnly:           r.ReduceOnly,
		Cloid:                r.Cloid,
		HlOid:                int8ToPtr(r.HlOid),
		ObservedOpenEpoch:    int8ToPtr(r.ObservedOpenEpoch),
		FenceToken:           int8ToPtr(r.FenceToken),
		ExpiresAfterMs:       int8ToPtr(r.ExpiresAfterMs),
		EffectiveSlippageBps: int4ToPtr(r.EffectiveSlippageBps),
		SlippageSource:       textToString(r.SlippageSource),
		LimitPx:              r.LimitPx,
		RequestedSz:          r.RequestedSz,
		FilledSz:             r.FilledSz,
		AvgFillPx:            nullDecimalToPtr(r.AvgFillPx),
		Status:               r.Status,
		CrossNetworkMode:     r.CrossNetworkMode,
		ConfigDigest:         r.ConfigDigest,
		DecisionID:           uuidPtrToString(r.DecisionID),
		ErrorCode:            textToString(r.ErrorCode),
		ErrorMessage:         textToString(r.ErrorMessage),
		CreatedAt:            timeToTime(r.CreatedAt),
		UpdatedAt:            timeToTime(r.UpdatedAt),
	}
}

func toEngineExecution(r sqlcdb.EngineExecution) EngineExecution {
	return EngineExecution{
		ID:               uuidPtrToString(r.ID),
		OrderID:          uuidPtrToString(r.OrderID),
		SubscriptionID:   uuidPtrToString(r.SubscriptionID),
		ExecutionNetwork: r.ExecutionNetwork,
		AccountAddr:      r.AccountAddr,
		Coin:             r.Coin,
		Side:             r.Side,
		Px:               r.Px,
		Sz:               r.Sz,
		FeeUsdc:          r.FeeUsdc,
		BuilderFeeUsdc:   r.BuilderFeeUsdc,
		HlTid:            r.HlTid,
		ExecutedAt:       timeToTime(r.ExecutedAt),
	}
}

func toEnginePositionAllocation(r sqlcdb.EnginePositionAllocation) EnginePositionAllocation {
	return EnginePositionAllocation{
		ExecutionNetwork:    r.ExecutionNetwork,
		AccountAddr:         r.AccountAddr,
		Coin:                r.Coin,
		SubscriptionID:      uuidPtrToString(r.SubscriptionID),
		IsolatedAccountID:   uuidPtrToString(r.IsolatedAccountID),
		AllocatedSzi:        r.AllocatedSzi,
		AvgEntryPx:          r.AvgEntryPx,
		RealizedPnlUsdc:     r.RealizedPnlUsdc,
		ActiveStopLossCloid: textToString(r.ActiveStopLossCloid),
		StopLossTriggerPx:   nullDecimalToPtr(r.StopLossTriggerPx),
		LastOrderID:         uuidPtrToString(r.LastOrderID),
		LastReconciledAt:    timeToTime(r.LastReconciledAt),
		DriftReason:         textToString(r.DriftReason),
		UpdatedAt:           timeToTime(r.UpdatedAt),
	}
}

func toEngineStopLossRepairTask(r sqlcdb.EngineStopLossRepairTask) EngineStopLossRepairTask {
	return EngineStopLossRepairTask{
		ID:               uuidPtrToString(r.ID),
		ExecutionNetwork: r.ExecutionNetwork,
		SubscriptionID:   uuidPtrToString(r.SubscriptionID),
		AccountAddr:      r.AccountAddr,
		Coin:             r.Coin,
		SourceOrderID:    uuidPtrToString(r.SourceOrderID),
		RemainingSz:      r.RemainingSz,
		TargetStopPx:     r.TargetStopPx,
		Side:             r.Side,
		Status:           r.Status,
		AttemptCount:     r.AttemptCount,
		MaxAttempts:      r.MaxAttempts,
		LastError:        textToString(r.LastError),
		RestoredCloid:    textToString(r.RestoredCloid),
		NextRetryAt:      timeToTime(r.NextRetryAt),
		CreatedAt:        timeToTime(r.CreatedAt),
		UpdatedAt:        timeToTime(r.UpdatedAt),
	}
}

func toEngineReclaimTask(r sqlcdb.EngineReclaimTask) EngineReclaimTask {
	return EngineReclaimTask{
		ID:                   uuidPtrToString(r.ID),
		ExecutionNetwork:     r.ExecutionNetwork,
		UserID:               uuidPtrToString(r.UserID),
		SourceAccountID:      uuidPtrToString(r.SourceAccountID),
		SourceAccountAddress: r.SourceAccountAddress,
		TargetFundingAddress: r.TargetFundingAddress,
		TriggerOrderID:       uuidPtrToString(r.TriggerOrderID),
		IdempotencyKey:       r.IdempotencyKey,
		Status:               r.Status,
		ReclaimedAmountUsdc:  nullDecimalToPtr(r.ReclaimedAmountUsdc),
		TransferTxHash:       textToString(r.TransferTxHash),
		AttemptCount:         r.AttemptCount,
		MaxAttempts:          r.MaxAttempts,
		LastError:            textToString(r.LastError),
		NextRetryAt:          timeToTime(r.NextRetryAt),
		CreatedAt:            timeToTime(r.CreatedAt),
		UpdatedAt:            timeToTime(r.UpdatedAt),
	}
}
