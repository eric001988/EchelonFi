package copy_engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"echelonfi/pkg/copymath"
	"github.com/shopspring/decimal"
)

const (
	// MaxConsecutiveCloseVetoes 为可选平仓延期重询允许的最大连续否决次数；达标强制放行平仓。
	MaxConsecutiveCloseVetoes = 3
	// DefaultDustThreshold 为链上仓位归零判定阈值。
	DefaultDustThreshold = "0.0000001"
	// DefaultMinReclaimUSDC 为隔离子账户触发回收的最小可用 USDC 阈值。
	DefaultMinReclaimUSDC = "1.00"
	// DefaultMaxStopLossAttempts 为止损补挂最大尝试次数。
	DefaultMaxStopLossAttempts = 5
	// DefaultMaxReclaimAttempts 为回收任务最大尝试次数。
	DefaultMaxReclaimAttempts = 12
)

// CloseOutcome 是密封接口：仅本包四个具体终局类型可实现，强制调用方穷举处理。
type CloseOutcome interface {
	closeOutcome()
	OrderID() string
}

// FullyClosed 仓位已真实归零（|chainSzi| <= dustThreshold），无需再挂止损。
type FullyClosed struct {
	orderID           string
	ExecutionNetwork  Network
	AccountAddr       string
	Coin              string
	RealizedPnlUSDC   decimal.Decimal
	IsolatedAccountID string // 非空时在同事务中检查并写入 engine.reclaim_tasks
}

func (FullyClosed) closeOutcome()     {}
func (c FullyClosed) OrderID() string { return c.orderID }

// StopLossRestored 仍有残余仓位，且已按真实剩余规模成功重挂原生止损单。
type StopLossRestored struct {
	orderID         string
	StopLossOrderID string
	StopLossCloid   string
	RemainingSz     decimal.Decimal
	TriggerPx       decimal.Decimal
}

func (StopLossRestored) closeOutcome()     {}
func (s StopLossRestored) OrderID() string { return s.orderID }

// RepairQueued 仍有残余仓位但原生止损重挂失败，必须已持久化写入 engine.stop_loss_repair_tasks。
type RepairQueued struct {
	orderID      string
	RepairTaskID string
	RemainingSz  decimal.Decimal
	TargetStopPx decimal.Decimal
	LastError    string
}

func (RepairQueued) closeOutcome()     {}
func (r RepairQueued) OrderID() string { return r.orderID }

// CloseDeferred 表示可选平仓延期重询被否决（未达连续 3 次否决阈值前暂缓平仓）。
// 一旦连续否决次数 >= MaxConsecutiveCloseVetoes，强制平仓保护立即生效，严禁再返回此状态。
type CloseDeferred struct {
	orderID          string
	ConsecutiveVeto  int
	NextRetryAfter   time.Duration
	Reason           string
}

func (CloseDeferred) closeOutcome()     {}
func (d CloseDeferred) OrderID() string { return d.orderID }

// CloseVetoPolicy 可选平仓延期重询策略（nil 表示始终立即平仓放行）。
// 注意：连续否决达到 MaxConsecutiveCloseVetoes (3) 时，引擎强制放行平仓，保护资金安全。
type CloseVetoPolicy interface {
	ShouldDeferClose(ctx context.Context, sig RiskReducingSignal, sub SubscriptionView) (deferClose bool, reason string, err error)
}

// AllocationRecord 对应 PG engine.position_allocations 行。
type AllocationRecord struct {
	ExecutionNetwork    Network
	AccountAddr         string
	Coin                string
	SubscriptionID      string
	IsolatedAccountID   string
	AllocatedSzi        decimal.Decimal
	AvgEntryPx          decimal.Decimal
	RealizedPnlUSDC     decimal.Decimal
	ActiveStopLossCloid string
	StopLossTriggerPx   *decimal.Decimal
	LastOrderID         string
	DriftReason         string
}

// AllocationStore 对齐 backend/sql/queries/engine_allocations_repairs.sql 分订阅归属表接口。
type AllocationStore interface {
	UpsertPositionAllocation(ctx context.Context, rec AllocationRecord) (AllocationRecord, error)
	SumAllocationsByAccountCoin(ctx context.Context, execNet Network, accountAddr, coin string) (decimal.Decimal, error)
	ListOpenAllocationsByAccount(ctx context.Context, execNet Network, accountAddr string) ([]AllocationRecord, error)
	ZeroAllocationsForExternalClose(ctx context.Context, execNet Network, accountAddr, coin string) error
}

// StopLossRepairStatus 对齐 engine.stop_loss_repair_tasks.status。
type StopLossRepairStatus string

const (
	RepairStatusPending            StopLossRepairStatus = "pending"
	RepairStatusProcessing         StopLossRepairStatus = "processing"
	RepairStatusResolvedRestored   StopLossRepairStatus = "resolved_restored"
	RepairStatusResolvedFlat       StopLossRepairStatus = "resolved_flat"
	RepairStatusEscalatedEmergency StopLossRepairStatus = "escalated_emergency"
)

// StopLossRepairTask 对应 PG engine.stop_loss_repair_tasks 行。
type StopLossRepairTask struct {
	ID               string
	ExecutionNetwork Network
	SubscriptionID   string
	AccountAddr      string
	Coin             string
	SourceOrderID    string
	RemainingSz      decimal.Decimal
	TargetStopPx     decimal.Decimal
	Side             SignalSide
	Status           StopLossRepairStatus
	AttemptCount     int32
	MaxAttempts      int32
	LastError        string
	RestoredCloid    string
	NextRetryAt      time.Time
}

// InsertStopLossRepairParams 对齐 InsertStopLossRepairTask。
type InsertStopLossRepairParams struct {
	ExecutionNetwork Network
	SubscriptionID   string
	AccountAddr      string
	Coin             string
	SourceOrderID    string
	RemainingSz      decimal.Decimal
	TargetStopPx     decimal.Decimal
	Side             SignalSide
	LastError        string
}

// StopLossRepairStore 对齐 backend/sql/queries/engine_allocations_repairs.sql 止损补挂任务表接口。
type StopLossRepairStore interface {
	InsertStopLossRepairTask(ctx context.Context, params InsertStopLossRepairParams) (StopLossRepairTask, error)
	ClaimStopLossRepairTasks(ctx context.Context, limit int32) ([]StopLossRepairTask, error)
	ResolveStopLossRepairTask(ctx context.Context, taskID string, status StopLossRepairStatus, restoredCloid string) (StopLossRepairTask, error)
	RetryOrEscalateStopLossRepairTask(ctx context.Context, taskID, lastErr string, retryDelaySecs int32) (StopLossRepairTask, error)
	ListPendingRepairTasks(ctx context.Context, limit int32) ([]StopLossRepairTask, error)
}

// ReclaimStatus 对齐 engine.reclaim_tasks.status。
type ReclaimStatus string

const (
	ReclaimStatusPending        ReclaimStatus = "pending"
	ReclaimStatusInProgress     ReclaimStatus = "in_progress"
	ReclaimStatusCompleted      ReclaimStatus = "completed"
	ReclaimStatusSkippedEmpty   ReclaimStatus = "skipped_empty"
	ReclaimStatusManualRequired ReclaimStatus = "manual_required"
)

// ReclaimTask 对应 PG engine.reclaim_tasks 行。
type ReclaimTask struct {
	ID                   string
	ExecutionNetwork     Network
	UserID               string
	SourceAccountID      string
	SourceAccountAddress string
	TargetFundingAddress string
	TriggerOrderID       string
	IdempotencyKey       string
	Status               ReclaimStatus
	ReclaimedAmountUSDC  *decimal.Decimal
	TransferTxHash       string
	AttemptCount         int32
	MaxAttempts          int32
	LastError            string
	NextRetryAt          time.Time
}

// InsertReclaimParams 对齐 InsertReclaimTask。
type InsertReclaimParams struct {
	ExecutionNetwork     Network
	UserID               string
	SourceAccountID      string
	SourceAccountAddress string
	TargetFundingAddress string
	TriggerOrderID       string
	IdempotencyKey       string
}

// ReclaimStore 对齐 backend/sql/queries/engine_allocations_repairs.sql 回收任务表接口。
type ReclaimStore interface {
	InsertReclaimTask(ctx context.Context, params InsertReclaimParams) (ReclaimTask, error)
	ClaimReclaimTasks(ctx context.Context, limit int32) ([]ReclaimTask, error)
	CompleteReclaimTask(ctx context.Context, taskID string, status ReclaimStatus, amount *decimal.Decimal, txHash string) (ReclaimTask, error)
	RetryOrEscalateReclaimTask(ctx context.Context, taskID, lastErr string, retryDelaySecs int32) (ReclaimTask, error)
}

// OutboxEmitter 在当前事务上下文中写入 ops.msg_outbox，统一由 outbox-relay 中继发布。
type OutboxEmitter interface {
	EnqueueOutbox(ctx context.Context, eventID, streamName, subject, contentType string, payload []byte) error
}

// CloseVetoCounterStore 持久化记录平仓连续否决次数，严禁仅依赖重启丢失的内存计数。
// 若未注入可选存储，则仅作为无状态直通保护；若已注入，连续 3 次否决强制放行平仓。
type CloseVetoCounterStore interface {
	IncrementCloseVeto(ctx context.Context, execNet Network, accountAddr, coin string) (int, error)
	ResetCloseVeto(ctx context.Context, execNet Network, accountAddr, coin string) error
}

// RepairConfig 定义止损补挂、归属对账与回收巡检参数。
type RepairConfig struct {
	OwnerID                    string
	DustThreshold              decimal.Decimal
	MinReclaimUSDC             decimal.Decimal
	EmergencyCloseOnSLFailure  bool
	RepairBatchLimit           int32
	ReclaimBatchLimit          int32
}

func (c RepairConfig) withDefaults() RepairConfig {
	if strings.TrimSpace(c.OwnerID) == "" {
		c.OwnerID = "copy-engine"
	}
	if c.DustThreshold.LessThanOrEqual(decimal.Zero) {
		c.DustThreshold = decimal.RequireFromString(DefaultDustThreshold)
	}
	if c.MinReclaimUSDC.LessThanOrEqual(decimal.Zero) {
		c.MinReclaimUSDC = decimal.RequireFromString(DefaultMinReclaimUSDC)
	}
	if c.RepairBatchLimit <= 0 {
		c.RepairBatchLimit = 16
	}
	if c.ReclaimBatchLimit <= 0 {
		c.ReclaimBatchLimit = 16
	}
	return c
}

// RepairService 负责止损补挂巡检、分订阅归属聚合对账与冲突隔离子账户回收事件发射。
type RepairService struct {
	cfg         RepairConfig
	fences      PositionFenceStore
	orders      OrderStore
	allocations AllocationStore
	repairs     StopLossRepairStore
	reclaims    ReclaimStore
	subs        SubscriptionStore
	outbox      OutboxEmitter
	signer      LocalAgentSigner
	prices      MidPriceProvider
	logger      *slog.Logger
	nowFn       func() time.Time
}

// NewRepairService 构造止损修复/对账/回收服务。
func NewRepairService(
	cfg RepairConfig,
	fences PositionFenceStore,
	orders OrderStore,
	allocations AllocationStore,
	repairs StopLossRepairStore,
	reclaims ReclaimStore,
	subs SubscriptionStore,
	outbox OutboxEmitter,
	signer LocalAgentSigner,
	prices MidPriceProvider,
	logger *slog.Logger,
	nowFn func() time.Time,
) *RepairService {
	if logger == nil {
		logger = slog.Default()
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &RepairService{
		cfg:         cfg.withDefaults(),
		fences:      fences,
		orders:      orders,
		allocations: allocations,
		repairs:     repairs,
		reclaims:    reclaims,
		subs:        subs,
		outbox:      outbox,
		signer:      signer,
		prices:      prices,
		logger:      logger,
		nowFn:       nowFn,
	}
}

// RunStopLossRepairOnce 认领并处理一批待补挂止损任务。
func (s *RepairService) RunStopLossRepairOnce(ctx context.Context) (int, error) {
	if s.repairs == nil || s.fences == nil || s.signer == nil {
		return 0, nil
	}
	tasks, err := s.repairs.ClaimStopLossRepairTasks(ctx, s.cfg.RepairBatchLimit)
	if err != nil {
		return 0, fmt.Errorf("claim stop loss repair tasks: %w", err)
	}
	for _, task := range tasks {
		if procErr := s.processOneRepairTask(ctx, task); procErr != nil {
			s.logger.Error("stop loss repair task failed",
				slog.String("task_id", task.ID),
				slog.String("coin", task.Coin),
				slog.String("error", procErr.Error()),
			)
		}
	}
	return len(tasks), nil
}

// AccountPendingOrderChecker 为可选扩展接口：跨全币种检查隔离子账户是否存在未决订单。
type AccountPendingOrderChecker interface {
	HasPendingSubmittingOrVerifyForAccount(ctx context.Context, execNet Network, accountAddr string) (bool, error)
}

func (s *RepairService) processOneRepairTask(ctx context.Context, task StopLossRepairTask) error {
	lease, err := s.fences.AcquireRiskReducingFence(ctx, task.ExecutionNetwork, task.AccountAddr, task.Coin, uniqueLeaseOwner(s.cfg.OwnerID), DefaultLeaseTTL)
	if err != nil {
		return s.retryOrEscalateRepair(ctx, task, "acquire fence failed: "+err.Error())
	}
	defer func() {
		if relErr := s.fences.ReleaseEpochLease(context.WithoutCancel(ctx), lease, true); relErr != nil {
			s.logger.Warn("release repair fence lease failed",
				slog.String("task_id", task.ID),
				slog.String("error", relErr.Error()),
			)
		}
	}()

	snap, err := s.signer.FetchClearinghouseState(ctx, task.ExecutionNetwork, task.AccountAddr)
	if err != nil {
		return s.retryOrEscalateRepair(ctx, task, "fetch chain state failed: "+err.Error())
	}
	pos := snap.PositionsByCoin[task.Coin]
	if pos.Szi.Abs().LessThanOrEqual(s.cfg.DustThreshold) {
		if _, resErr := s.repairs.ResolveStopLossRepairTask(ctx, task.ID, RepairStatusResolvedFlat, ""); resErr != nil {
			return fmt.Errorf("resolve flat repair task %s: %w", task.ID, resErr)
		}
		return nil
	}

	if s.prices == nil {
		return s.retryOrEscalateRepair(ctx, task, "mid price provider unavailable")
	}
	asset, found, err := s.prices.ResolveAsset(ctx, task.ExecutionNetwork, task.Coin)
	if err != nil || !found {
		return s.retryOrEscalateRepair(ctx, task, "coin_not_listed_on_execution_network")
	}
	if !lease.HasSafeSubmitWindow(s.nowFn()) {
		return s.retryOrEscalateRepair(ctx, task, ErrLeaseWindowExpired.Error())
	}

	cloid := copymath.DeriveCloid(
		string(task.ExecutionNetwork),
		task.AccountAddr,
		task.SubscriptionID,
		task.SourceOrderID,
		string(OrderLegStopLoss),
		uint32(max(task.AttemptCount, 1)), //nolint:gosec // attempt_count 为正整数
	)
	trigPx := task.TargetStopPx
	isBuy := pos.Szi.IsNegative() // 空仓止损需买入平空，多仓止损需卖出平多
	resp, err := s.signer.SignAndPlaceOrder(ctx, PlaceOrderRequest{
		ExecutionNetwork:  task.ExecutionNetwork,
		AccountAddr:       task.AccountAddr,
		Coin:              task.Coin,
		AssetIndex:        asset.AssetIndex,
		SzDecimals:        asset.SzDecimals,
		IsBuy:             isBuy,
		LimitPx:           trigPx,
		Size:              pos.Szi.Abs(),
		ReduceOnly:        true,
		Cloid:             cloid,
		ExpiresAfterMs:    lease.ChainExpiresAfterMs(),
		StopLossTriggerPx: &trigPx,
	})
	if err != nil {
		return s.retryOrEscalateRepair(ctx, task, err.Error())
	}
	if !resp.Accepted {
		return s.retryOrEscalateRepair(ctx, task, "stop loss rejected: "+resp.ErrorMsg)
	}
	if _, resErr := s.repairs.ResolveStopLossRepairTask(ctx, task.ID, RepairStatusResolvedRestored, cloid); resErr != nil {
		return fmt.Errorf("resolve restored repair task %s: %w", task.ID, resErr)
	}
	return nil
}

func (s *RepairService) retryOrEscalateRepair(ctx context.Context, task StopLossRepairTask, lastErr string) error {
	backoffSecs := retryBackoffSeconds(int(task.AttemptCount), []int32{3, 10, 30, 60, 120})
	updated, err := s.repairs.RetryOrEscalateStopLossRepairTask(ctx, task.ID, lastErr, backoffSecs)
	if err != nil {
		return fmt.Errorf("retry or escalate repair task %s: %w", task.ID, err)
	}
	if updated.Status == RepairStatusEscalatedEmergency {
		s.logger.Error("stop loss repair escalated to emergency",
			slog.String("task_id", task.ID),
			slog.String("coin", task.Coin),
			slog.String("account_addr", task.AccountAddr),
			slog.Int("attempts", int(updated.AttemptCount)),
		)
		if s.outbox != nil {
			payload, mErr := json.Marshal(map[string]any{
				"task_id":      task.ID,
				"coin":         task.Coin,
				"account_addr": task.AccountAddr,
				"reason":       "stop_loss_repair_escalated",
			})
			if mErr == nil {
				if enqErr := s.outbox.EnqueueOutbox(ctx, "sl-esc:"+task.ID, "AUDIT_LOG", SubjectRiskAuditEvt, "application/json", payload); enqErr != nil {
					s.logger.Warn("enqueue stop loss escalation outbox failed", slog.String("task_id", task.ID), slog.String("error", enqErr.Error()))
				}
			}
		}
		if s.cfg.EmergencyCloseOnSLFailure {
			s.emergencyCloseOnRepairFailure(ctx, task)
		}
	}
	return nil
}

func (s *RepairService) emergencyCloseOnRepairFailure(ctx context.Context, task StopLossRepairTask) {
	if s.prices == nil || s.signer == nil {
		return
	}
	snap, err := s.signer.FetchClearinghouseState(ctx, task.ExecutionNetwork, task.AccountAddr)
	if err != nil {
		return
	}
	pos := snap.PositionsByCoin[task.Coin]
	if pos.Szi.Abs().LessThanOrEqual(s.cfg.DustThreshold) {
		return
	}
	mid, found, err := s.prices.MidPrice(ctx, task.ExecutionNetwork, task.Coin)
	if err != nil || !found {
		return
	}
	asset, aFound, err := s.prices.ResolveAsset(ctx, task.ExecutionNetwork, task.Coin)
	if err != nil || !aFound {
		return
	}
	lease, err := s.fences.AcquireRiskReducingFence(ctx, task.ExecutionNetwork, task.AccountAddr, task.Coin, uniqueLeaseOwner(s.cfg.OwnerID), DefaultLeaseTTL)
	if err != nil {
		return
	}
	defer func() {
		if relErr := s.fences.ReleaseEpochLease(context.WithoutCancel(ctx), lease, true); relErr != nil {
			s.logger.Warn("release emergency close lease failed", slog.String("task_id", task.ID), slog.String("error", relErr.Error()))
		}
	}()
	if !lease.HasSafeSubmitWindow(s.nowFn()) {
		return
	}
	isBuy := pos.Szi.IsNegative()
	limitPx := mid.Mul(decimal.RequireFromString("0.98"))
	if isBuy {
		limitPx = mid.Mul(decimal.RequireFromString("1.02"))
	}
	cloid := copymath.DeriveCloid(string(task.ExecutionNetwork), task.AccountAddr, task.SubscriptionID, task.ID, "emergency_close", 0)
	if _, placeErr := s.signer.SignAndPlaceOrder(ctx, PlaceOrderRequest{
		ExecutionNetwork: task.ExecutionNetwork,
		AccountAddr:      task.AccountAddr,
		Coin:             task.Coin,
		AssetIndex:       asset.AssetIndex,
		SzDecimals:       asset.SzDecimals,
		IsBuy:            isBuy,
		LimitPx:          limitPx,
		Size:             pos.Szi.Abs(),
		ReduceOnly:       true,
		Cloid:            cloid,
		ExpiresAfterMs:   lease.ChainExpiresAfterMs(),
	}); placeErr != nil {
		s.logger.Error("emergency close order failed", slog.String("task_id", task.ID), slog.String("error", placeErr.Error()))
	}
}

// AllocationReconcileResult 描述分订阅归属与链上净持仓对账结果。
type AllocationReconcileResult struct {
	ExecutionNetwork Network
	AccountAddr      string
	Coin             string
	DBTotalSzi       decimal.Decimal
	ChainSzi         decimal.Decimal
	Drift            decimal.Decimal
	Action           string // "in_sync" | "reconcile_drift_minor" | "external_close_detected" | "partial_external_reduction"
}

// ReconcileAccountCoin 对单个 (execution_network, account_addr, coin) 执行分订阅归属聚合对账。
func (s *RepairService) ReconcileAccountCoin(ctx context.Context, execNet Network, accountAddr, coin string) (AllocationReconcileResult, error) {
	if s.allocations == nil || s.signer == nil {
		return AllocationReconcileResult{}, errors.New("copy_engine: allocation store or signer unavailable")
	}
	dbSum, err := s.allocations.SumAllocationsByAccountCoin(ctx, execNet, accountAddr, coin)
	if err != nil {
		return AllocationReconcileResult{}, fmt.Errorf("sum position allocations: %w", err)
	}
	snap, err := s.signer.FetchClearinghouseState(ctx, execNet, accountAddr)
	if err != nil {
		return AllocationReconcileResult{}, fmt.Errorf("fetch chain state for reconcile: %w", err)
	}
	chainSzi := snap.PositionsByCoin[coin].Szi
	drift := chainSzi.Sub(dbSum)
	res := AllocationReconcileResult{
		ExecutionNetwork: execNet,
		AccountAddr:      strings.ToLower(accountAddr),
		Coin:             coin,
		DBTotalSzi:       dbSum,
		ChainSzi:         chainSzi,
		Drift:            drift,
		Action:           "in_sync",
	}
	if drift.Abs().LessThanOrEqual(s.cfg.DustThreshold) {
		return res, nil
	}

	// 链上真实归零但 DB 仍有记录：按外部手动平仓/强平归零处理。
	if chainSzi.Abs().LessThanOrEqual(s.cfg.DustThreshold) && !dbSum.IsZero() {
		if zErr := s.allocations.ZeroAllocationsForExternalClose(ctx, execNet, accountAddr, coin); zErr != nil {
			return res, fmt.Errorf("zero allocations for external close: %w", zErr)
		}
		res.Action = "external_close_detected"
		if s.outbox != nil {
			payload, mErr := json.Marshal(res)
			if mErr == nil {
				if enqErr := s.outbox.EnqueueOutbox(ctx,
					fmt.Sprintf("reconcile-ext-close:%s:%s:%s:%d", execNet, strings.ToLower(accountAddr), coin, s.nowFn().Unix()),
					"AUDIT_LOG", SubjectRiskAuditEvt, "application/json", payload); enqErr != nil {
					s.logger.Warn("enqueue reconcile external close outbox failed", slog.String("coin", coin), slog.String("error", enqErr.Error()))
				}
			}
		}
		return res, nil
	}

	// 链上绝对值明显小于 DB 总和：标记部分外部减仓。
	if chainSzi.Abs().LessThan(dbSum.Abs()) {
		res.Action = "partial_external_reduction"
		s.logger.Warn("partial external reduction detected during reconcile",
			slog.String("execution_network", string(execNet)),
			slog.String("account_addr", strings.ToLower(accountAddr)),
			slog.String("coin", coin),
			slog.String("db_total_szi", dbSum.String()),
			slog.String("chain_szi", chainSzi.String()),
		)
		return res, nil
	}

	res.Action = "reconcile_drift_minor"
	s.logger.Warn("minor allocation drift detected",
		slog.String("execution_network", string(execNet)),
		slog.String("account_addr", strings.ToLower(accountAddr)),
		slog.String("coin", coin),
		slog.String("drift", drift.String()),
	)
	return res, nil
}

// EnqueueReclaimIfIsolatedAndFlat 在隔离子账户某币种完全平仓后，
// 检查该子账户下是否无其他活跃持仓且无未决 SUBMITTING/SUBMITTED_PENDING_VERIFY 订单；
// 满足则清除隔离币种路由并持久化写入 engine.reclaim_tasks（幂等）。
func (s *RepairService) EnqueueReclaimIfIsolatedAndFlat(
	ctx context.Context,
	sub SubscriptionView,
	isolatedAccountID, isolatedAccountAddr, coin, triggerOrderID string,
) (bool, error) {
	if s.reclaims == nil || s.allocations == nil || s.orders == nil {
		return false, nil
	}
	if strings.TrimSpace(isolatedAccountID) == "" || strings.TrimSpace(isolatedAccountAddr) == "" {
		return false, nil
	}
	openAllocs, err := s.allocations.ListOpenAllocationsByAccount(ctx, sub.ExecutionNetwork, isolatedAccountAddr)
	if err != nil {
		return false, fmt.Errorf("list open allocations for isolated account: %w", err)
	}
	for _, a := range openAllocs {
		if a.AllocatedSzi.Abs().GreaterThan(s.cfg.DustThreshold) {
			return false, nil
		}
	}
	var hasPending bool
	if acctChecker, ok := s.orders.(AccountPendingOrderChecker); ok {
		hasPending, err = acctChecker.HasPendingSubmittingOrVerifyForAccount(ctx, sub.ExecutionNetwork, isolatedAccountAddr)
	} else {
		hasPending, err = HasPendingSubmittingOrVerify(ctx, s.orders, sub.ExecutionNetwork, isolatedAccountAddr, coin)
	}
	if err != nil {
		return false, err
	}
	if hasPending {
		return false, nil
	}

	if s.subs != nil && len(sub.CoinAccountRoutes) > 0 {
		updated := make(map[string]IsolatedAccountRoute, len(sub.CoinAccountRoutes))
		for k, v := range sub.CoinAccountRoutes {
			if k == coin {
				continue
			}
			updated[k] = v
		}
		if rErr := s.subs.UpdateSubscriptionCoinRoutes(ctx, sub.ID, updated); rErr != nil {
			return false, fmt.Errorf("clear isolated coin route: %w", rErr)
		}
	}

	idemKey := fmt.Sprintf("reclaim:%s:%s:%s", sub.ExecutionNetwork, strings.ToLower(isolatedAccountAddr), triggerOrderID)
	if _, insErr := s.reclaims.InsertReclaimTask(ctx, InsertReclaimParams{
		ExecutionNetwork:     sub.ExecutionNetwork,
		UserID:               sub.UserID,
		SourceAccountID:      isolatedAccountID,
		SourceAccountAddress: strings.ToLower(isolatedAccountAddr),
		TargetFundingAddress: strings.ToLower(sub.CopyAccountAddress),
		TriggerOrderID:       triggerOrderID,
		IdempotencyKey:       idemKey,
	}); insErr != nil {
		return false, fmt.Errorf("insert reclaim task: %w", insErr)
	}
	return true, nil
}

// RunReclaimOnce 认领待回收隔离子账户任务。
// 严格遵守 L3↔L4 零直连红线：校验链上可提现余额与空仓后，通过 ops.msg_outbox 发出
// evt.isolated.ready_to_reclaim 事件交由 account-vault / 桥接层执行实际划转，严禁直连 account-vault。
func (s *RepairService) RunReclaimOnce(ctx context.Context) (int, error) {
	if s.reclaims == nil || s.signer == nil {
		return 0, nil
	}
	tasks, err := s.reclaims.ClaimReclaimTasks(ctx, s.cfg.ReclaimBatchLimit)
	if err != nil {
		return 0, fmt.Errorf("claim reclaim tasks: %w", err)
	}
	for _, task := range tasks {
		if procErr := s.processOneReclaimTask(ctx, task); procErr != nil {
			s.logger.Error("reclaim task failed",
				slog.String("task_id", task.ID),
				slog.String("source_account", task.SourceAccountAddress),
				slog.String("error", procErr.Error()),
			)
		}
	}
	return len(tasks), nil
}

func (s *RepairService) processOneReclaimTask(ctx context.Context, task ReclaimTask) error {
	snap, err := s.signer.FetchClearinghouseState(ctx, task.ExecutionNetwork, task.SourceAccountAddress)
	if err != nil {
		backoff := retryBackoffSeconds(int(task.AttemptCount), []int32{15, 60, 300, 900, 3600})
		if _, rErr := s.reclaims.RetryOrEscalateReclaimTask(ctx, task.ID, "fetch chain state failed: "+err.Error(), backoff); rErr != nil {
			return fmt.Errorf("retry reclaim task %s after state fetch error: %w", task.ID, rErr)
		}
		return nil
	}
	for _, pos := range snap.PositionsByCoin {
		if pos.Szi.Abs().GreaterThan(s.cfg.DustThreshold) {
			backoff := retryBackoffSeconds(int(task.AttemptCount), []int32{15, 60, 300, 900, 3600})
			if _, rErr := s.reclaims.RetryOrEscalateReclaimTask(ctx, task.ID, "isolated account still has open position: "+pos.Coin, backoff); rErr != nil {
				return fmt.Errorf("retry reclaim task %s while position open: %w", task.ID, rErr)
			}
			return nil
		}
	}
	if snap.Withdrawable.LessThan(s.cfg.MinReclaimUSDC) {
		if _, cErr := s.reclaims.CompleteReclaimTask(ctx, task.ID, ReclaimStatusSkippedEmpty, &snap.Withdrawable, ""); cErr != nil {
			return fmt.Errorf("complete skipped empty reclaim task %s: %w", task.ID, cErr)
		}
		return nil
	}
	if s.outbox == nil {
		backoff := retryBackoffSeconds(int(task.AttemptCount), []int32{15, 60, 300, 900, 3600})
		if _, rErr := s.reclaims.RetryOrEscalateReclaimTask(ctx, task.ID, "outbox emitter unavailable", backoff); rErr != nil {
			return fmt.Errorf("retry reclaim task %s without outbox: %w", task.ID, rErr)
		}
		return nil
	}
	payload, err := json.Marshal(map[string]any{
		"reclaim_task_id":        task.ID,
		"execution_network":      string(task.ExecutionNetwork),
		"user_id":                task.UserID,
		"source_account_id":      task.SourceAccountID,
		"source_account_address": task.SourceAccountAddress,
		"target_funding_address": task.TargetFundingAddress,
		"withdrawable_usdc":      snap.Withdrawable.String(),
		"idempotency_key":        task.IdempotencyKey,
	})
	if err != nil {
		return fmt.Errorf("marshal reclaim outbox event: %w", err)
	}
	eventID := "reclaim-ready:" + task.IdempotencyKey
	if err = s.outbox.EnqueueOutbox(ctx, eventID, "EVT_DOMAIN", SubjectIsolatedRec, "application/json", payload); err != nil {
		backoff := retryBackoffSeconds(int(task.AttemptCount), []int32{15, 60, 300, 900, 3600})
		if _, rErr := s.reclaims.RetryOrEscalateReclaimTask(ctx, task.ID, "enqueue outbox failed: "+err.Error(), backoff); rErr != nil {
			s.logger.Warn("retry reclaim task after outbox error failed", slog.String("task_id", task.ID), slog.String("error", rErr.Error()))
		}
		return fmt.Errorf("enqueue reclaim outbox: %w", err)
	}
	return nil
}

func retryBackoffSeconds(attempt int, schedule []int32) int32 {
	if len(schedule) == 0 {
		return 15
	}
	if attempt <= 0 {
		return schedule[0]
	}
	idx := attempt - 1
	if idx >= len(schedule) {
		idx = len(schedule) - 1
	}
	return schedule[idx]
}
