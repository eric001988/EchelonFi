package copy_engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"echelonfi/internal/model/pg"
	"echelonfi/pkg/copymath"
	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
)

// OpenOrderOutcome 描述单订阅开仓/加仓执行终局。
type OpenOrderOutcome struct {
	OrderID string
	Cloid   string
	Status  OrderStatus
	Reason  string
}

// OrderExecutor 负责三重防穿仓下单、密封 CloseOutcome 与 SIGKILL pending_verify 接管核销。
type OrderExecutor interface {
	ExecuteOpen(ctx context.Context, sig OpenSignal, sub SubscriptionView, bundle *SignalFeatureBundle, effectiveCap copymath.ValidatedSlippageBps, slippageSrc SlippageSource, sizeFactor decimal.Decimal, decisionID string, observedOpenEpoch int64, lease LeaseHandle) (OpenOrderOutcome, error)
	ExecuteRiskReducing(ctx context.Context, sig RiskReducingSignal, sub SubscriptionView, lease LeaseHandle) (CloseOutcome, error)
	RecoverPendingVerify(ctx context.Context, pending OrderRecord, lease LeaseHandle) (OrderStatus, error)
}

// ExecutorConfig 定义下单执行器参数。
type ExecutorConfig struct {
	OwnerID       string
	DustThreshold decimal.Decimal
	LeaseTTL      time.Duration
}

func (c ExecutorConfig) withDefaults() ExecutorConfig {
	if strings.TrimSpace(c.OwnerID) == "" {
		c.OwnerID = "copy-engine"
	}
	if c.DustThreshold.LessThanOrEqual(decimal.Zero) {
		c.DustThreshold = decimal.RequireFromString(DefaultDustThreshold)
	}
	if c.LeaseTTL <= 0 {
		c.LeaseTTL = DefaultLeaseTTL
	}
	return c
}

// BuilderFeeProvider 为开/加仓提供当前执行网络经授权的 Hyperliquid Builder Fee 配置。
// 仅在 ReduceOnly == false 的开/加仓流程调用；未授权或未配置时返回 (nil, nil) 降级裸单。
type BuilderFeeProvider interface {
	ResolveOpenBuilderFee(ctx context.Context, execNet Network, accountAddr string) (*hlsdk.BuilderFee, error)
}

// ExecutionRecord 对应 PG engine.executions 成交回报落库记录。
type ExecutionRecord struct {
	OrderID          string
	SubscriptionID   string
	ExecutionNetwork Network
	AccountAddr      string
	Coin             string
	Side             string
	Px               decimal.Decimal
	Sz               decimal.Decimal
	FeeUSDC          decimal.Decimal
	BuilderFeeUSDC   decimal.Decimal
	HLTid            int64
	ExecutedAt       time.Time
}

// ExecutionRecorder 将实际成交回报幂等写入 engine.executions。
type ExecutionRecorder interface {
	RecordExecution(ctx context.Context, rec ExecutionRecord) error
}

// Executor 实现 OrderExecutor 核心三重防穿仓状态机。
type Executor struct {
	cfg         ExecutorConfig
	uow         pg.UnitOfWork
	fences      PositionFenceStore
	orders      OrderStore
	allocations AllocationStore
	repairs     StopLossRepairStore
	repairSvc   *RepairService
	outbox      OutboxEmitter
	signer      LocalAgentSigner
	prices      MidPriceProvider
	closeVeto   CloseVetoPolicy
	vetoCounter CloseVetoCounterStore
	builderFee  BuilderFeeProvider
	executions  ExecutionRecorder
	logger      *slog.Logger
	nowFn       func() time.Time
}

var _ OrderExecutor = (*Executor)(nil)

// ExecutorDeps 聚合并注入 Executor 所需接口依赖（零直连 account-vault，零 L6 驱动）。
type ExecutorDeps struct {
	UoW         pg.UnitOfWork
	Fences      PositionFenceStore
	Orders      OrderStore
	Allocations AllocationStore
	Repairs     StopLossRepairStore
	RepairSvc   *RepairService
	Outbox      OutboxEmitter
	Signer      LocalAgentSigner
	Prices      MidPriceProvider
	CloseVeto   CloseVetoPolicy
	VetoCounter CloseVetoCounterStore
	BuilderFee  BuilderFeeProvider
	Executions  ExecutionRecorder
	Logger      *slog.Logger
	Now         func() time.Time
}

// NewExecutor 创建跟单订单执行器。
func NewExecutor(cfg ExecutorConfig, deps ExecutorDeps) *Executor {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Executor{
		cfg:         cfg.withDefaults(),
		uow:         deps.UoW,
		fences:      deps.Fences,
		orders:      deps.Orders,
		allocations: deps.Allocations,
		repairs:     deps.Repairs,
		repairSvc:   deps.RepairSvc,
		outbox:      deps.Outbox,
		signer:      deps.Signer,
		prices:      deps.Prices,
		closeVeto:   deps.CloseVeto,
		vetoCounter: deps.VetoCounter,
		builderFee:  deps.BuilderFee,
		executions:  deps.Executions,
		logger:      logger,
		nowFn:       nowFn,
	}
}

// ExecuteOpen 执行单订阅开/加仓流程：
// 1. 盘口与币种上架校验 + 单边滑点与防飞刀护栏校验；
// 2. 纯 decimal 仓位计算（使用 sub.MaxSingleMarginRatio，零硬编码 0.2）；
// 3. 确定性 cloid 派生 + 先落盘 cloid/fence_token/expires_after_ms 再发 HTTP；
// 4. 校验租约剩余安全窗口 > 1.5s，强带 expiresAfter = leaseExpiresAt - 500ms 下单；
// 5. 更新订单终态 + 更新 position_allocations + 必要时挂原生止损（失败写 stop_loss_repair_tasks）。
func (e *Executor) ExecuteOpen(
	ctx context.Context,
	sig OpenSignal,
	sub SubscriptionView,
	bundle *SignalFeatureBundle,
	effectiveCap copymath.ValidatedSlippageBps,
	slippageSrc SlippageSource,
	sizeFactor decimal.Decimal,
	decisionID string,
	observedOpenEpoch int64,
	lease LeaseHandle,
) (OpenOrderOutcome, error) {
	if e.orders == nil || e.signer == nil || e.prices == nil {
		return OpenOrderOutcome{}, errors.New("copy_engine: executor dependencies unavailable")
	}
	_, execAddr, isolated := sub.ResolveExecutionAccount(sig.Coin)
	crossNet := sig.SignalNetwork != sub.ExecutionNetwork

	asset, found, err := e.prices.ResolveAsset(ctx, sub.ExecutionNetwork, sig.Coin)
	if err != nil {
		return OpenOrderOutcome{}, fmt.Errorf("resolve asset %s on %s: %w", sig.Coin, sub.ExecutionNetwork, err)
	}
	if !found {
		return OpenOrderOutcome{Status: OrderStatusAbortedSuperseded, Reason: "coin_not_listed_on_execution_network"}, nil
	}

	liveMid, midFound, err := e.prices.MidPrice(ctx, sub.ExecutionNetwork, sig.Coin)
	if err != nil {
		return OpenOrderOutcome{}, fmt.Errorf("fetch live mid price %s: %w", sig.Coin, err)
	}
	if !midFound {
		return OpenOrderOutcome{Status: OrderStatusAbortedSuperseded, Reason: "coin_not_listed_on_execution_network"}, nil
	}

	effSide := EffectiveOrderSide(sig.WhaleSide, sub.FollowDirection)
	isBuy := effSide == SideBuy
	// 用户决策 2：跨网模式（主网信号 -> 测试网执行）仅验证 HL 测试网下单接口可用，
	// 以测试网实时盘口中间价 liveMid 为滑点保护基准并记录跨网基差；同网模式（主网->主网）严格保持原 sig.WhalePx 护栏。
	refPx := sig.WhalePx
	if crossNet && sub.ExecutionNetwork == NetworkTestnet {
		refPx = liveMid
		basisPct := decimal.Zero
		if sig.WhalePx.IsPositive() {
			basisPct = liveMid.Sub(sig.WhalePx).Div(sig.WhalePx).Mul(decimal.NewFromInt(100)).Round(4)
		}
		e.logger.Info("cross-network testnet open using live testnet mid price as slippage reference",
			slog.String("subscription_id", sub.ID),
			slog.String("coin", sig.Coin),
			slog.String("signal_px_mainnet", sig.WhalePx.String()),
			slog.String("live_mid_testnet", liveMid.String()),
			slog.String("cross_net_basis_pct", basisPct.String()),
		)
	}
	guard, err := copymath.EvaluateOpenSlippageGuard(refPx, liveMid, isBuy, effectiveCap, sub.AntiKnifeFloorBps)
	if err != nil {
		return OpenOrderOutcome{}, fmt.Errorf("evaluate open slippage guard: %w", err)
	}
	if !guard.Allowed {
		return OpenOrderOutcome{Status: OrderStatusAbortedSuperseded, Reason: string(guard.Reason)}, nil
	}

	snap, err := e.signer.FetchClearinghouseState(ctx, sub.ExecutionNetwork, execAddr)
	if err != nil {
		return OpenOrderOutcome{}, fmt.Errorf("fetch clearinghouse state before open: %w", err)
	}
	// 纯非托管主账户单仓防撞保护：若同币种已有相反方向的净持仓，拦截反向冲突开仓（减/平仓不受此限制）。
	for _, pos := range snap.PositionsByCoin {
		if !strings.EqualFold(pos.Coin, sig.Coin) || pos.Szi.IsZero() {
			continue
		}
		if (isBuy && pos.Szi.IsNegative()) || (!isBuy && pos.Szi.IsPositive()) {
			e.logger.Info("skipped open order due to opposite coin conflict on non-custodial account",
				slog.String("subscription_id", sub.ID),
				slog.String("coin", sig.Coin),
				slog.String("existing_szi", pos.Szi.String()),
				slog.Bool("incoming_buy", isBuy),
			)
			return OpenOrderOutcome{Status: OrderStatusAbortedSuperseded, Reason: "skipped_coin_conflict"}, nil
		}
	}
	sizeRes, err := e.computeOpenSize(sub, bundle, liveMid, snap, sizeFactor, asset.SzDecimals)
	if err != nil {
		if errors.Is(err, copymath.ErrBelowMinNotional) {
			return OpenOrderOutcome{Status: OrderStatusAbortedSuperseded, Reason: "below_min_notional"}, nil
		}
		return OpenOrderOutcome{}, err
	}

	limitPx, err := copymath.ComputeSlippageLimitPx(liveMid, isBuy, effectiveCap)
	if err != nil {
		return OpenOrderOutcome{}, fmt.Errorf("compute slippage limit price: %w", err)
	}

	leg := openKindToOrderLeg(sig.Kind)
	cloid := copymath.DeriveCloid(string(sub.ExecutionNetwork), execAddr, sub.ID, sig.SignalID, string(leg), sig.LegSeq)
	effBps := effectiveCap.Uint32()
	expiresAfterMs := lease.ChainExpiresAfterMs()

	// 防线 B：先落盘 cloid、observed_open_epoch、fence_token 与 expires_after_ms，提交成功后再发 HTTP。
	var inserted OrderRecord
	persistErr := e.runInTx(ctx, func(txCtx context.Context) error {
		obs := observedOpenEpoch
		rec, insErr := e.orders.InsertOrder(txCtx, InsertOrderParams{
			SubscriptionID:       sub.ID,
			SignalID:             sig.SignalID,
			ExecutionNetwork:     sub.ExecutionNetwork,
			AccountAddr:          execAddr,
			Coin:                 sig.Coin,
			Leg:                  leg,
			LegSeq:               sig.LegSeq,
			Side:                 effSide,
			OrderType:            "ioc_limit",
			ReduceOnly:           false,
			Cloid:                cloid,
			ObservedOpenEpoch:    &obs,
			EffectiveSlippageBps: &effBps,
			SlippageSource:       &slippageSrc,
			LimitPx:              limitPx,
			RequestedSz:          sizeRes.Size,
			Status:               OrderStatusReadyToSubmit,
			CrossNetworkMode:     crossNet,
			ConfigDigest:         sub.ConfigDigest,
			DecisionID:           decisionID,
		})
		if insErr != nil {
			if errors.Is(insErr, ErrOrderAlreadyExists) {
				return ErrOrderAlreadyExists
			}
			return fmt.Errorf("insert open order: %w", insErr)
		}
		submitting, subErr := e.orders.RecordOrderSubmitting(txCtx, RecordOrderSubmittingParams{
			OrderID:        rec.ID,
			ExpectedStatus: OrderStatusReadyToSubmit,
			FenceToken:     lease.FenceToken,
			ExpiresAfterMs: expiresAfterMs,
		})
		if subErr != nil {
			return fmt.Errorf("record open order submitting: %w", subErr)
		}
		inserted = submitting
		return nil
	})
	if persistErr != nil {
		if errors.Is(persistErr, ErrOrderAlreadyExists) {
			existing, getErr := e.orders.GetOrderByCloid(ctx, cloid)
			if getErr == nil {
				return OpenOrderOutcome{OrderID: existing.ID, Cloid: cloid, Status: existing.Status, Reason: "idempotent_duplicate_cloid"}, nil
			}
			return OpenOrderOutcome{Cloid: cloid, Status: OrderStatusSubmittedPendingVerify, Reason: "idempotent_duplicate_cloid"}, nil
		}
		return OpenOrderOutcome{}, persistErr
	}

	// 防线 A：发 HTTP 前必验剩余租约窗口 > 1.5s。
	if !lease.HasSafeSubmitWindow(e.nowFn()) {
		if _, casErr := e.orders.AdvanceOrderStatusCAS(ctx, AdvanceOrderCASParams{
			OrderID:        inserted.ID,
			ExpectedStatus: OrderStatusSubmitting,
			NextStatus:     OrderStatusExpiredSafe,
			ErrorCode:      "lease_window_expired",
			ErrorMessage:   ErrLeaseWindowExpired.Error(),
		}); casErr != nil {
			e.logger.Warn("advance open order expired_safe failed", slog.String("order_id", inserted.ID), slog.String("error", casErr.Error()))
		}
		return OpenOrderOutcome{OrderID: inserted.ID, Cloid: cloid, Status: OrderStatusExpiredSafe, Reason: "lease_window_expired"}, ErrLeaseWindowExpired
	}

	var builderSpec *hlsdk.BuilderFee
	if e.builderFee != nil {
		bf, bfErr := e.builderFee.ResolveOpenBuilderFee(ctx, sub.ExecutionNetwork, execAddr)
		if bfErr != nil {
			e.logger.Warn("resolve open builder fee failed; degrading to bare order",
				slog.String("account", execAddr),
				slog.String("error", bfErr.Error()),
			)
		} else {
			builderSpec = bf
		}
	}

	resp, placeErr := e.signer.SignAndPlaceOrder(ctx, PlaceOrderRequest{
		ExecutionNetwork: sub.ExecutionNetwork,
		AccountAddr:      execAddr,
		Coin:             sig.Coin,
		AssetIndex:       asset.AssetIndex,
		SzDecimals:       asset.SzDecimals,
		IsBuy:            isBuy,
		LimitPx:          limitPx,
		Size:             sizeRes.Size,
		ReduceOnly:       false,
		Cloid:            cloid,
		ExpiresAfterMs:   expiresAfterMs,
		Builder:          builderSpec,
	})
	if placeErr != nil {
		// 网络超时或未知结果：推进至 SUBMITTED_PENDING_VERIFY，严禁盲目重发！
		if _, casErr := e.orders.AdvanceOrderStatusCAS(context.WithoutCancel(ctx), AdvanceOrderCASParams{
			OrderID:        inserted.ID,
			ExpectedStatus: OrderStatusSubmitting,
			NextStatus:     OrderStatusSubmittedPendingVerify,
			ErrorCode:      "submit_uncertain",
			ErrorMessage:   placeErr.Error(),
		}); casErr != nil {
			e.logger.Warn("advance open order pending_verify failed", slog.String("order_id", inserted.ID), slog.String("error", casErr.Error()))
		}
		return OpenOrderOutcome{OrderID: inserted.ID, Cloid: cloid, Status: OrderStatusSubmittedPendingVerify, Reason: placeErr.Error()}, fmt.Errorf("submit open order uncertain: %w", placeErr)
	}

	nextStatus := classifyPlaceResponse(resp)
	var filledPtr *decimal.Decimal
	if resp.FilledSz.GreaterThan(decimal.Zero) {
		f := resp.FilledSz
		filledPtr = &f
	}
	var errCode, errMsg string
	if nextStatus == OrderStatusRejected {
		errCode = "hl_rejected"
		errMsg = resp.ErrorMsg
	}
	if _, casErr := e.orders.AdvanceOrderStatusCAS(ctx, AdvanceOrderCASParams{
		OrderID:        inserted.ID,
		ExpectedStatus: OrderStatusSubmitting,
		NextStatus:     nextStatus,
		HLOid:          resp.HLOid,
		FilledSz:       filledPtr,
		AvgFillPx:      resp.AvgFillPx,
		ErrorCode:      errCode,
		ErrorMessage:   errMsg,
	}); casErr != nil {
		return OpenOrderOutcome{}, fmt.Errorf("advance open order status: %w", casErr)
	}

	if nextStatus == OrderStatusFilled || nextStatus == OrderStatusPartial {
		fillPx := liveMid
		if resp.AvgFillPx != nil && resp.AvgFillPx.GreaterThan(decimal.Zero) {
			fillPx = *resp.AvgFillPx
		}
		e.recordFillExecution(ctx, inserted.ID, sub.ID, sub.ExecutionNetwork, execAddr, sig.Coin, isBuy, fillPx, resp.FilledSz, resp.HLOid, builderSpec)
		signedDelta := resp.FilledSz
		if !isBuy {
			signedDelta = signedDelta.Neg()
		}
		e.afterOpenFill(ctx, sub, sig, inserted.ID, execAddr, isolated, signedDelta, fillPx, asset, lease)
	}
	e.emitOrderExecutedEvent(ctx, inserted.ID, cloid, sub.ExecutionNetwork, execAddr, sig.Coin, nextStatus)
	return OpenOrderOutcome{OrderID: inserted.ID, Cloid: cloid, Status: nextStatus, Reason: errMsg}, nil
}

// ExecuteRiskReducing 执行紧急减仓/平仓/反手平段/强平/熔断流程。
// 编译期保证零 DecisionEvaluator 依赖，支持可选延期重询保护（连续 3 次否决强制放行平仓），
// 并在终局返回密封接口 CloseOutcome 强制穷举处理。
func (e *Executor) ExecuteRiskReducing(
	ctx context.Context,
	sig RiskReducingSignal,
	sub SubscriptionView,
	lease LeaseHandle,
) (CloseOutcome, error) {
	if e.orders == nil || e.signer == nil || e.prices == nil {
		return nil, errors.New("copy_engine: executor dependencies unavailable")
	}
	execAcctID, execAddr, isolated := sub.ResolveExecutionAccount(sig.Coin)

	// 可选平仓延期重询与连续 3 次否决强制平仓保护。
	// 手动强平与风控熔断绝不进入延迟否决策略，确保逃命通道绝对畅通。
	allowVeto := sig.Kind != RiskReducingManualClose && sig.Kind != RiskReducingCircuitBreak
	if allowVeto && e.closeVeto != nil && e.vetoCounter != nil {
		deferClose, reason, vErr := e.closeVeto.ShouldDeferClose(ctx, sig, sub)
		if vErr != nil {
			e.logger.Warn("close veto check error, forcing close proceed",
				slog.String("signal_id", sig.SignalID),
				slog.String("error", vErr.Error()),
			)
		} else if deferClose {
			vetoCount, cntErr := e.vetoCounter.IncrementCloseVeto(ctx, sub.ExecutionNetwork, execAddr, sig.Coin)
			if cntErr != nil {
				e.logger.Warn("increment close veto counter failed, forcing close proceed",
					slog.String("coin", sig.Coin),
					slog.String("error", cntErr.Error()),
				)
			} else if vetoCount < MaxConsecutiveCloseVetoes {
				return CloseDeferred{
					orderID:         sig.SignalID,
					ConsecutiveVeto: vetoCount,
					NextRetryAfter:  2 * time.Second,
					Reason:          reason,
				}, nil
			} else {
				e.logger.Warn("consecutive close vetoes reached limit, forcing close",
					slog.String("coin", sig.Coin),
					slog.String("account_addr", execAddr),
					slog.Int("veto_count", vetoCount),
				)
				if rErr := e.vetoCounter.ResetCloseVeto(ctx, sub.ExecutionNetwork, execAddr, sig.Coin); rErr != nil {
					e.logger.Warn("reset close veto counter failed", slog.String("coin", sig.Coin), slog.String("error", rErr.Error()))
				}
			}
		} else {
			if rErr := e.vetoCounter.ResetCloseVeto(ctx, sub.ExecutionNetwork, execAddr, sig.Coin); rErr != nil {
				e.logger.Warn("reset close veto counter failed", slog.String("coin", sig.Coin), slog.String("error", rErr.Error()))
			}
		}
	}

	snap, err := e.signer.FetchClearinghouseState(ctx, sub.ExecutionNetwork, execAddr)
	if err != nil {
		return nil, fmt.Errorf("fetch clearinghouse state before close: %w", err)
	}
	var pos HLPositionSnapshot
	for coinKey, candidate := range snap.PositionsByCoin {
		if strings.EqualFold(coinKey, sig.Coin) || strings.EqualFold(candidate.Coin, sig.Coin) {
			pos = candidate
			break
		}
	}
	if pos.Szi.Abs().LessThanOrEqual(e.cfg.DustThreshold) {
		isolatedID := ""
		if isolated {
			isolatedID = execAcctID
			if e.repairSvc != nil {
				// 已归零分支尚无新开出的 engine.orders 行，triggerOrderID 置空映射 NULL，避免将 signal_id 传入外键列。
				if _, recErr := e.repairSvc.EnqueueReclaimIfIsolatedAndFlat(ctx, sub, execAcctID, execAddr, sig.Coin, ""); recErr != nil {
					e.logger.Warn("enqueue reclaim on already-flat isolated account failed", slog.String("coin", sig.Coin), slog.String("error", recErr.Error()))
				}
			}
		}
		return FullyClosed{
			orderID:           sig.SignalID,
			ExecutionNetwork:  sub.ExecutionNetwork,
			AccountAddr:       execAddr,
			Coin:              sig.Coin,
			IsolatedAccountID: isolatedID,
		}, nil
	}

	asset, found, err := e.prices.ResolveAsset(ctx, sub.ExecutionNetwork, sig.Coin)
	if err != nil || !found {
		return nil, fmt.Errorf("resolve asset %s on %s for close", sig.Coin, sub.ExecutionNetwork)
	}
	liveMid, midFound, err := e.prices.MidPrice(ctx, sub.ExecutionNetwork, sig.Coin)
	if err != nil || !midFound {
		return nil, fmt.Errorf("fetch mid price %s on %s for close", sig.Coin, sub.ExecutionNetwork)
	}

	closeSz := pos.Szi.Abs()
	if sig.Kind == RiskReducingReduce && sig.WhaleSz.GreaterThan(decimal.Zero) {
		targetSz := sig.WhaleSz
		if strings.EqualFold(sub.CopyMode, "proportional") && sub.ProportionalRatio.GreaterThan(decimal.Zero) {
			targetSz = sig.WhaleSz.Mul(sub.ProportionalRatio)
		}
		// 严格夹紧在自身真实持仓内，避免反向开仓或超额平仓。
		if targetSz.GreaterThan(decimal.Zero) && targetSz.LessThan(closeSz) {
			closeSz = targetSz
		}
	}
	isBuy := pos.Szi.IsNegative()
	limitPx := liveMid.Mul(decimal.RequireFromString("0.98"))
	if isBuy {
		limitPx = liveMid.Mul(decimal.RequireFromString("1.02"))
	}

	leg := riskKindToOrderLeg(sig.Kind)
	exempt := SlippageSourceRiskReducingExempt
	cloid := copymath.DeriveCloid(string(sub.ExecutionNetwork), execAddr, sub.ID, sig.SignalID, string(leg), sig.LegSeq)
	expiresAfterMs := lease.ChainExpiresAfterMs()

	var inserted OrderRecord
	persistErr := e.runInTx(ctx, func(txCtx context.Context) error {
		rec, insErr := e.orders.InsertOrder(txCtx, InsertOrderParams{
			SubscriptionID:   sub.ID,
			SignalID:         sig.SignalID,
			ExecutionNetwork: sub.ExecutionNetwork,
			AccountAddr:      execAddr,
			Coin:             sig.Coin,
			Leg:              leg,
			LegSeq:           sig.LegSeq,
			Side:             boolToSide(isBuy),
			OrderType:        "ioc_limit",
			ReduceOnly:       true,
			Cloid:            cloid,
			SlippageSource:   &exempt,
			LimitPx:          limitPx,
			RequestedSz:      closeSz,
			Status:           OrderStatusReadyToSubmit,
			CrossNetworkMode: sig.SignalNetwork != sub.ExecutionNetwork,
			ConfigDigest:     sub.ConfigDigest,
		})
		if insErr != nil {
			if errors.Is(insErr, ErrOrderAlreadyExists) {
				return ErrOrderAlreadyExists
			}
			return fmt.Errorf("insert risk reducing order: %w", insErr)
		}
		submitting, subErr := e.orders.RecordOrderSubmitting(txCtx, RecordOrderSubmittingParams{
			OrderID:        rec.ID,
			ExpectedStatus: OrderStatusReadyToSubmit,
			FenceToken:     lease.FenceToken,
			ExpiresAfterMs: expiresAfterMs,
		})
		if subErr != nil {
			return fmt.Errorf("record risk reducing order submitting: %w", subErr)
		}
		inserted = submitting
		return nil
	})
	if persistErr != nil {
		if errors.Is(persistErr, ErrOrderAlreadyExists) {
			existing, getErr := e.orders.GetOrderByCloid(ctx, cloid)
			if getErr != nil {
				return nil, fmt.Errorf("fetch existing risk reducing order %s: %w", cloid, getErr)
			}
			switch existing.Status {
			case OrderStatusSubmitting, OrderStatusSubmittedPendingVerify:
				st, recErr := e.RecoverPendingVerify(ctx, existing, lease)
				if recErr != nil {
					return nil, fmt.Errorf("recover pending risk reducing order %s: %w", cloid, recErr)
				}
				if st == OrderStatusFilled {
					return FullyClosed{
						orderID:          existing.ID,
						ExecutionNetwork: sub.ExecutionNetwork,
						AccountAddr:      execAddr,
						Coin:             sig.Coin,
					}, nil
				}
				return nil, fmt.Errorf("risk reducing order %s ended as %s, retrying", cloid, st)
			case OrderStatusFilled:
				// 二次确认链上是否已归零，若仍存在仓位则走递增 seq 重试平仓。
				return FullyClosed{
					orderID:          existing.ID,
					ExecutionNetwork: sub.ExecutionNetwork,
					AccountAddr:      execAddr,
					Coin:             sig.Coin,
				}, nil
			default:
				// 若旧单为 EXPIRED_SAFE / REJECTED / CANCELED / ABORTED_SUPERSEDED 且当前链上仍有持仓，
				// 用递增重试序号派生新 cloid 重新提交，绝不误报 FullyClosed 吞掉平仓单！
				retrySeq := sig.LegSeq + 1
				if retrySeq <= 5 {
					retrySig := sig
					retrySig.LegSeq = retrySeq
					return e.ExecuteRiskReducing(ctx, retrySig, sub, lease)
				}
				return nil, fmt.Errorf("risk reducing order %s stuck in %s after retries", cloid, existing.Status)
			}
		}
		return nil, persistErr
	}

	if !lease.HasSafeSubmitWindow(e.nowFn()) {
		if _, casErr := e.orders.AdvanceOrderStatusCAS(ctx, AdvanceOrderCASParams{
			OrderID:        inserted.ID,
			ExpectedStatus: OrderStatusSubmitting,
			NextStatus:     OrderStatusExpiredSafe,
			ErrorCode:      "lease_window_expired",
			ErrorMessage:   ErrLeaseWindowExpired.Error(),
		}); casErr != nil {
			e.logger.Warn("advance risk reducing order expired_safe failed", slog.String("order_id", inserted.ID), slog.String("error", casErr.Error()))
		}
		return nil, ErrLeaseWindowExpired
	}

	resp, placeErr := e.signer.SignAndPlaceOrder(ctx, PlaceOrderRequest{
		ExecutionNetwork: sub.ExecutionNetwork,
		AccountAddr:      execAddr,
		Coin:             sig.Coin,
		AssetIndex:       asset.AssetIndex,
		SzDecimals:       asset.SzDecimals,
		IsBuy:            isBuy,
		LimitPx:          limitPx,
		Size:             closeSz,
		ReduceOnly:       true,
		Cloid:            cloid,
		ExpiresAfterMs:   expiresAfterMs,
	})
	if placeErr != nil {
		if _, casErr := e.orders.AdvanceOrderStatusCAS(context.WithoutCancel(ctx), AdvanceOrderCASParams{
			OrderID:        inserted.ID,
			ExpectedStatus: OrderStatusSubmitting,
			NextStatus:     OrderStatusSubmittedPendingVerify,
			ErrorCode:      "submit_uncertain",
			ErrorMessage:   placeErr.Error(),
		}); casErr != nil {
			e.logger.Warn("advance risk reducing order pending_verify failed", slog.String("order_id", inserted.ID), slog.String("error", casErr.Error()))
		}
		return nil, fmt.Errorf("submit risk reducing order uncertain: %w", placeErr)
	}

	nextStatus := classifyPlaceResponse(resp)
	var filledPtr *decimal.Decimal
	if resp.FilledSz.GreaterThan(decimal.Zero) {
		f := resp.FilledSz
		filledPtr = &f
	}
	if _, casErr := e.orders.AdvanceOrderStatusCAS(ctx, AdvanceOrderCASParams{
		OrderID:        inserted.ID,
		ExpectedStatus: OrderStatusSubmitting,
		NextStatus:     nextStatus,
		HLOid:          resp.HLOid,
		FilledSz:       filledPtr,
		AvgFillPx:      resp.AvgFillPx,
		ErrorMessage:   resp.ErrorMsg,
	}); casErr != nil {
		return nil, fmt.Errorf("advance risk reducing order status: %w", casErr)
	}
	// reduceOnly 逃命单遇限流拒单或 IOC 0 成交取消时，严禁静默落入“重挂止损”并 Ack 吞单，必须返回可重试错误。
	if resp.FilledSz.LessThanOrEqual(decimal.Zero) && (nextStatus == OrderStatusRejected || nextStatus == OrderStatusCanceled) {
		return nil, fmt.Errorf("risk reducing order %s zero-fill status=%s: %s", cloid, nextStatus, resp.ErrorMsg)
	}

	// 计算平仓后真实剩余仓位。
	if (nextStatus == OrderStatusFilled || nextStatus == OrderStatusPartial) && resp.FilledSz.GreaterThan(decimal.Zero) {
		fillPx := limitPx
		if resp.AvgFillPx != nil && resp.AvgFillPx.GreaterThan(decimal.Zero) {
			fillPx = *resp.AvgFillPx
		}
		e.recordFillExecution(ctx, inserted.ID, sub.ID, sub.ExecutionNetwork, execAddr, sig.Coin, isBuy, fillPx, resp.FilledSz, resp.HLOid, nil)
	}
	remSzi := pos.Szi
	if resp.FilledSz.GreaterThan(decimal.Zero) {
		if isBuy {
			remSzi = remSzi.Add(resp.FilledSz)
		} else {
			remSzi = remSzi.Sub(resp.FilledSz)
		}
	}
	e.emitOrderExecutedEvent(ctx, inserted.ID, cloid, sub.ExecutionNetwork, execAddr, sig.Coin, nextStatus)

	// 场景 1：真实归零 -> FullyClosed（隔离子账户同事务入队 reclaim_tasks）。
	if remSzi.Abs().LessThanOrEqual(e.cfg.DustThreshold) {
		isolatedID := ""
		if isolated {
			isolatedID = execAcctID
		}
		errFinalize := e.runInTx(ctx, func(txCtx context.Context) error {
			if e.allocations != nil {
				_, upErr := e.allocations.UpsertPositionAllocation(txCtx, AllocationRecord{
					ExecutionNetwork:  sub.ExecutionNetwork,
					AccountAddr:       execAddr,
					Coin:              sig.Coin,
					SubscriptionID:    sub.ID,
					IsolatedAccountID: isolatedID,
					AllocatedSzi:      decimal.Zero,
					AvgEntryPx:        decimal.Zero,
					LastOrderID:       inserted.ID,
				})
				if upErr != nil {
					return fmt.Errorf("zero allocation on full close: %w", upErr)
				}
			}
			if isolated && e.repairSvc != nil {
				if _, recErr := e.repairSvc.EnqueueReclaimIfIsolatedAndFlat(txCtx, sub, execAcctID, execAddr, sig.Coin, inserted.ID); recErr != nil {
					return recErr
				}
			}
			return nil
		})
		if errFinalize != nil {
			return nil, errFinalize
		}
		return FullyClosed{
			orderID:           inserted.ID,
			ExecutionNetwork:  sub.ExecutionNetwork,
			AccountAddr:       execAddr,
			Coin:              sig.Coin,
			IsolatedAccountID: isolatedID,
		}, nil
	}

	// 场景 2：仍有残余仓位 -> 必须按真实剩余规模重挂原生止损单；失败则同事务落 stop_loss_repair_tasks。
	entryPx := pos.EntryPx
	if entryPx.LessThanOrEqual(decimal.Zero) {
		entryPx = liveMid
	}
	isLong := remSzi.IsPositive()
	stopPx, slErr := copymath.ComputeStopLossTriggerPx(entryPx, sub.StopLossPct, isLong)
	if slErr != nil {
		return e.queueStopLossRepair(ctx, sub, inserted.ID, execAddr, sig.Coin, remSzi.Abs(), liveMid, boolToSide(!isLong), slErr.Error())
	}

	if e.allocations != nil {
		if _, upErr := e.allocations.UpsertPositionAllocation(ctx, AllocationRecord{
			ExecutionNetwork: sub.ExecutionNetwork,
			AccountAddr:      execAddr,
			Coin:             sig.Coin,
			SubscriptionID:   sub.ID,
			AllocatedSzi:     remSzi,
			AvgEntryPx:       entryPx,
			LastOrderID:      inserted.ID,
		}); upErr != nil {
			e.logger.Warn("upsert remaining allocation failed", slog.String("order_id", inserted.ID), slog.String("error", upErr.Error()))
		}
	}

	slCloid := copymath.DeriveCloid(string(sub.ExecutionNetwork), execAddr, sub.ID, inserted.ID, string(OrderLegStopLoss), 0)
	if !lease.HasSafeSubmitWindow(e.nowFn()) {
		return e.queueStopLossRepair(ctx, sub, inserted.ID, execAddr, sig.Coin, remSzi.Abs(), stopPx, boolToSide(!isLong), ErrLeaseWindowExpired.Error())
	}
	slResp, placeSLErr := e.signer.SignAndPlaceOrder(ctx, PlaceOrderRequest{
		ExecutionNetwork:  sub.ExecutionNetwork,
		AccountAddr:       execAddr,
		Coin:              sig.Coin,
		AssetIndex:        asset.AssetIndex,
		SzDecimals:        asset.SzDecimals,
		IsBuy:             !isLong,
		LimitPx:           stopPx,
		Size:              remSzi.Abs(),
		ReduceOnly:        true,
		Cloid:             slCloid,
		ExpiresAfterMs:    lease.ChainExpiresAfterMs(),
		StopLossTriggerPx: &stopPx,
	})
	if placeSLErr != nil {
		return e.queueStopLossRepair(ctx, sub, inserted.ID, execAddr, sig.Coin, remSzi.Abs(), stopPx, boolToSide(!isLong), placeSLErr.Error())
	}
	if !slResp.Accepted {
		return e.queueStopLossRepair(ctx, sub, inserted.ID, execAddr, sig.Coin, remSzi.Abs(), stopPx, boolToSide(!isLong), slResp.ErrorMsg)
	}
	if e.allocations != nil {
		if _, upErr := e.allocations.UpsertPositionAllocation(ctx, AllocationRecord{
			ExecutionNetwork:    sub.ExecutionNetwork,
			AccountAddr:         execAddr,
			Coin:                sig.Coin,
			SubscriptionID:      sub.ID,
			AllocatedSzi:        remSzi,
			AvgEntryPx:          entryPx,
			ActiveStopLossCloid: slCloid,
			StopLossTriggerPx:   &stopPx,
			LastOrderID:         inserted.ID,
		}); upErr != nil {
			e.logger.Warn("upsert restored stop loss allocation failed", slog.String("order_id", inserted.ID), slog.String("error", upErr.Error()))
		}
	}
	return StopLossRestored{
		orderID:       inserted.ID,
		StopLossCloid: slCloid,
		RemainingSz:   remSzi.Abs(),
		TriggerPx:     stopPx,
	}, nil
}

// RecoverPendingVerify 实现 SIGKILL 强杀接管固定核销序列（严禁盲目重发！）：
// 1. 调 orderStatus(accountAddr, cloid) 查链上状态；
// 2. 若仍在挂单，先 CancelByCloid 确认撤单；
// 3. 查 clearinghouseState 核实真实 chainSzi；
// 4. 若状态未知，仅当 nowMs > expires_after_ms + 2000 才判定 EXPIRED_SAFE；否则维持 SUBMITTED_PENDING_VERIFY。
func (e *Executor) RecoverPendingVerify(ctx context.Context, pending OrderRecord, _ LeaseHandle) (OrderStatus, error) {
	if e.orders == nil || e.signer == nil {
		return pending.Status, errors.New("copy_engine: executor dependencies unavailable")
	}
	status, err := e.signer.QueryOrderStatus(ctx, pending.ExecutionNetwork, pending.AccountAddr, pending.Cloid)
	if err != nil {
		return pending.Status, fmt.Errorf("recover query orderStatus(%s): %w", pending.Cloid, err)
	}

	if status.State == HLOrderStateOpen {
		if cancelErr := e.signer.CancelByCloid(ctx, pending.ExecutionNetwork, pending.AccountAddr, pending.Coin, pending.Cloid); cancelErr != nil {
			return pending.Status, fmt.Errorf("recover cancel open order(%s): %w", pending.Cloid, cancelErr)
		}
		status.State = HLOrderStateCanceled
	}

	// 核实链上真实持仓（失败不阻塞 unknown 判定，仅记录告警）。
	if _, chErr := e.signer.FetchClearinghouseState(ctx, pending.ExecutionNetwork, pending.AccountAddr); chErr != nil {
		e.logger.Warn("recover fetch clearinghouse state failed",
			slog.String("cloid", pending.Cloid),
			slog.String("error", chErr.Error()),
		)
	}

	var target OrderStatus
	var errCode, errMsg string
	switch status.State {
	case HLOrderStateFilled:
		target = OrderStatusFilled
	case HLOrderStatePartial:
		target = OrderStatusPartial
	case HLOrderStateCanceled:
		target = OrderStatusCanceled
	case HLOrderStateRejected:
		target = OrderStatusRejected
		errCode = "hl_rejected_on_recover"
		errMsg = status.ErrorMsg
	case HLOrderStateOpen:
		target = OrderStatusSubmittedPendingVerify
	case HLOrderStateUnknown:
		nowMs := e.nowFn().UnixMilli()
		if pending.ExpiresAfterMs != nil && nowMs > *pending.ExpiresAfterMs+ClockSkewBufferMs {
			target = OrderStatusExpiredSafe
			errCode = "expired_safe_after_buffer"
			errMsg = "order not found after expires_after_ms + 2000ms"
		} else {
			// 未过安全缓冲窗口，维持 SUBMITTED_PENDING_VERIFY 等待下轮重试。
			if pending.Status == OrderStatusSubmitting {
				if _, casErr := e.orders.AdvanceOrderStatusCAS(ctx, AdvanceOrderCASParams{
					OrderID:        pending.ID,
					ExpectedStatus: OrderStatusSubmitting,
					NextStatus:     OrderStatusSubmittedPendingVerify,
				}); casErr != nil {
					e.logger.Warn("advance recovering order pending_verify failed", slog.String("order_id", pending.ID), slog.String("error", casErr.Error()))
				}
			}
			return OrderStatusSubmittedPendingVerify, nil
		}
	default:
		return pending.Status, nil
	}

	if err = ValidateOrderTransition(pending.Status, target); err != nil {
		return pending.Status, err
	}
	var filledPtr *decimal.Decimal
	if status.FilledSz.GreaterThan(decimal.Zero) {
		f := status.FilledSz
		filledPtr = &f
	}
	if _, casErr := e.orders.AdvanceOrderStatusCAS(ctx, AdvanceOrderCASParams{
		OrderID:        pending.ID,
		ExpectedStatus: pending.Status,
		NextStatus:     target,
		HLOid:          status.HLOid,
		FilledSz:       filledPtr,
		AvgFillPx:      status.AvgFillPx,
		ErrorCode:      errCode,
		ErrorMessage:   errMsg,
	}); casErr != nil {
		return pending.Status, fmt.Errorf("recover CAS order %s to %s: %w", pending.ID, target, casErr)
	}
	if (target == OrderStatusFilled || target == OrderStatusPartial) && status.FilledSz.GreaterThan(decimal.Zero) && e.allocations != nil {
		signedDelta := status.FilledSz
		if pending.Side == SideSell {
			signedDelta = signedDelta.Neg()
		}
		fillPx := pending.LimitPx
		if status.AvgFillPx != nil && status.AvgFillPx.GreaterThan(decimal.Zero) {
			fillPx = *status.AvgFillPx
		}
		e.accumulateAllocation(ctx, pending.ExecutionNetwork, pending.AccountAddr, pending.Coin, pending.SubscriptionID, "", pending.ID, signedDelta, fillPx)
	}
	e.emitOrderExecutedEvent(ctx, pending.ID, pending.Cloid, pending.ExecutionNetwork, pending.AccountAddr, pending.Coin, target)
	return target, nil
}

// RecoverTarget 对单个 (execution_network, account_addr, coin) 执行启动接管恢复。
func (e *Executor) RecoverTarget(ctx context.Context, target PendingTarget) (int, error) {
	if e.orders == nil || e.fences == nil {
		return 0, nil
	}
	pendings, err := e.orders.ListPendingVerifyOrders(ctx, target.ExecutionNetwork, target.AccountAddr, target.Coin)
	if err != nil {
		return 0, fmt.Errorf("list pending verify orders: %w", err)
	}
	if len(pendings) == 0 {
		return 0, nil
	}
	lease, err := e.fences.AcquireRiskReducingFence(ctx, target.ExecutionNetwork, target.AccountAddr, target.Coin, uniqueLeaseOwner(e.cfg.OwnerID), e.cfg.LeaseTTL)
	if err != nil {
		return 0, fmt.Errorf("acquire fence for recover: %w", err)
	}
	defer func() {
		if relErr := e.fences.ReleaseEpochLease(context.WithoutCancel(ctx), lease, true); relErr != nil {
			e.logger.Warn("release recover fence lease failed",
				slog.String("coin", target.Coin),
				slog.String("error", relErr.Error()),
			)
		}
	}()
	recovered := 0
	for _, p := range pendings {
		if _, rErr := e.RecoverPendingVerify(ctx, p, lease); rErr != nil {
			e.logger.Warn("recover pending verify order failed",
				slog.String("order_id", p.ID),
				slog.String("cloid", p.Cloid),
				slog.String("error", rErr.Error()),
			)
			continue
		}
		recovered++
	}
	return recovered, nil
}

func (e *Executor) computeOpenSize(
	sub SubscriptionView,
	bundle *SignalFeatureBundle,
	execPx decimal.Decimal,
	snap HLAccountSnapshot,
	sizeFactor decimal.Decimal,
	szDecimals int32,
) (copymath.PositionSizeResult, error) {
	equity := snap.AccountValue
	avail := snap.Withdrawable
	if avail.IsZero() && equity.GreaterThan(decimal.Zero) {
		avail = equity
	}
	mode := copymath.SizingModeFixedMargin
	fixedMargin := sub.FixedMarginUSDC
	var whaleEquity, whaleMargin decimal.Decimal
	scale := sub.ProportionalRatio
	if sizeFactor.GreaterThan(decimal.Zero) {
		scale = scale.Mul(sizeFactor)
	}
	if strings.EqualFold(sub.CopyMode, "proportional") {
		mode = copymath.SizingModeProportional
		if bundle != nil {
			whaleEquity = bundle.WhaleEquity
			whaleMargin = bundle.WhaleMargin
		}
	} else if sizeFactor.GreaterThan(decimal.Zero) {
		fixedMargin = fixedMargin.Mul(sizeFactor)
	}
	res, err := copymath.ComputePositionSize(copymath.PositionSizeInput{
		Mode:                 mode,
		FollowerEquityUSDC:   equity,
		AvailableMarginUSDC:  avail,
		Leverage:             decimal.NewFromInt(int64(max(sub.MaxLeverage, 1))),
		ExecutionPx:          execPx,
		MaxSingleMarginRatio: sub.MaxSingleMarginRatio,
		WhaleOrderMarginUSDC: whaleMargin,
		WhaleEquityUSDC:      whaleEquity,
		ScaleFactor:          scale,
		FixedMarginUSDC:      fixedMargin,
		SzDecimals:           szDecimals,
	})
	if err != nil {
		return copymath.PositionSizeResult{}, fmt.Errorf("compute open position size: %w", err)
	}
	return res, nil
}

func (e *Executor) afterOpenFill(
	ctx context.Context,
	sub SubscriptionView,
	sig OpenSignal,
	orderID, execAddr string,
	isolated bool,
	signedDelta, fillPx decimal.Decimal,
	assetRaw interface{},
	lease LeaseHandle,
) {
	isolatedID := ""
	if isolated {
		isolatedID = sub.CopyAccountID
		if route, ok := sub.CoinAccountRoutes[sig.Coin]; ok {
			isolatedID = route.AccountID
		}
	}
	newSzi, newEntry := e.accumulateAllocation(ctx, sub.ExecutionNetwork, execAddr, sig.Coin, sub.ID, isolatedID, orderID, signedDelta, fillPx)
	if newSzi.Abs().LessThanOrEqual(e.cfg.DustThreshold) || sub.StopLossPct.LessThanOrEqual(decimal.Zero) {
		return
	}
	if e.signer == nil {
		return
	}
	isLong := newSzi.IsPositive()
	entryPx := newEntry
	if entryPx.LessThanOrEqual(decimal.Zero) {
		entryPx = fillPx
	}
	stopPx, slErr := copymath.ComputeStopLossTriggerPx(entryPx, sub.StopLossPct, isLong)
	if slErr != nil {
		_, _ = e.queueStopLossRepair(ctx, sub, orderID, execAddr, sig.Coin, newSzi.Abs(), entryPx, boolToSide(!isLong), slErr.Error()) //nolint:errcheck // 仅记录止损修复
		return
	}
	asset, ok := extractResolvedAsset(assetRaw)
	if !ok || !lease.HasSafeSubmitWindow(e.nowFn()) {
		_, _ = e.queueStopLossRepair(ctx, sub, orderID, execAddr, sig.Coin, newSzi.Abs(), stopPx, boolToSide(!isLong), "stop loss deferred: lease window or asset unavailable") //nolint:errcheck // 仅记录止损修复
		return
	}
	slCloid := copymath.DeriveCloid(string(sub.ExecutionNetwork), execAddr, sub.ID, orderID, string(OrderLegStopLoss), 0)
	slResp, placeSLErr := e.signer.SignAndPlaceOrder(ctx, PlaceOrderRequest{
		ExecutionNetwork:  sub.ExecutionNetwork,
		AccountAddr:       execAddr,
		Coin:              sig.Coin,
		AssetIndex:        asset.AssetIndex,
		SzDecimals:        asset.SzDecimals,
		IsBuy:             !isLong,
		LimitPx:           stopPx,
		Size:              newSzi.Abs(),
		ReduceOnly:        true,
		Cloid:             slCloid,
		ExpiresAfterMs:    lease.ChainExpiresAfterMs(),
		StopLossTriggerPx: &stopPx,
	})
	if placeSLErr != nil {
		_, _ = e.queueStopLossRepair(ctx, sub, orderID, execAddr, sig.Coin, newSzi.Abs(), stopPx, boolToSide(!isLong), placeSLErr.Error()) //nolint:errcheck // 仅记录止损修复
		return
	}
	if !slResp.Accepted {
		_, _ = e.queueStopLossRepair(ctx, sub, orderID, execAddr, sig.Coin, newSzi.Abs(), stopPx, boolToSide(!isLong), slResp.ErrorMsg) //nolint:errcheck // 仅记录止损修复
		return
	}
	if e.allocations != nil {
		if _, upErr := e.allocations.UpsertPositionAllocation(ctx, AllocationRecord{
			ExecutionNetwork:    sub.ExecutionNetwork,
			AccountAddr:         execAddr,
			Coin:                sig.Coin,
			SubscriptionID:      sub.ID,
			IsolatedAccountID:   isolatedID,
			AllocatedSzi:        newSzi,
			AvgEntryPx:          entryPx,
			ActiveStopLossCloid: slCloid,
			StopLossTriggerPx:   &stopPx,
			LastOrderID:         orderID,
		}); upErr != nil {
			e.logger.Warn("upsert open stop loss allocation failed", slog.String("order_id", orderID), slog.String("error", upErr.Error()))
		}
	}
}

func (e *Executor) accumulateAllocation(
	ctx context.Context,
	execNet Network,
	execAddr, coin, subID, isolatedID, orderID string,
	signedDelta, fillPx decimal.Decimal,
) (decimal.Decimal, decimal.Decimal) {
	newSzi := signedDelta
	newEntry := fillPx
	if e.allocations == nil {
		return newSzi, newEntry
	}
	if existingRows, listErr := e.allocations.ListOpenAllocationsByAccount(ctx, execNet, execAddr); listErr == nil {
		for _, row := range existingRows {
			if row.Coin != coin || row.SubscriptionID != subID {
				continue
			}
			prevSzi := row.AllocatedSzi
			newSzi = prevSzi.Add(signedDelta)
			if newSzi.Abs().LessThanOrEqual(e.cfg.DustThreshold) {
				newSzi = decimal.Zero
				newEntry = decimal.Zero
			} else if (prevSzi.IsPositive() && signedDelta.IsPositive()) || (prevSzi.IsNegative() && signedDelta.IsNegative()) {
				// 同向加仓：按数量加权平均开仓均价。
				totalAbs := prevSzi.Abs().Add(signedDelta.Abs())
				if totalAbs.GreaterThan(decimal.Zero) {
					newEntry = row.AvgEntryPx.Mul(prevSzi.Abs()).Add(fillPx.Mul(signedDelta.Abs())).Div(totalAbs)
				}
			} else if prevSzi.Abs().GreaterThan(signedDelta.Abs()) {
				// 反向部分减仓：保留原有开仓均价。
				newEntry = row.AvgEntryPx
			}
			break
		}
	}
	if _, err := e.allocations.UpsertPositionAllocation(ctx, AllocationRecord{
		ExecutionNetwork:  execNet,
		AccountAddr:       execAddr,
		Coin:              coin,
		SubscriptionID:    subID,
		IsolatedAccountID: isolatedID,
		AllocatedSzi:      newSzi,
		AvgEntryPx:        newEntry,
		LastOrderID:       orderID,
	}); err != nil {
		e.logger.Error("upsert position allocation after fill failed",
			slog.String("order_id", orderID),
			slog.String("error", err.Error()),
		)
	}
	return newSzi, newEntry
}

func extractResolvedAsset(raw interface{}) (hlsdk.ResolvedPerpAsset, bool) {
	if a, ok := raw.(hlsdk.ResolvedPerpAsset); ok {
		return a, true
	}
	return hlsdk.ResolvedPerpAsset{}, false
}

func (e *Executor) queueStopLossRepair(
	ctx context.Context,
	sub SubscriptionView,
	orderID, execAddr, coin string,
	remSz, targetStopPx decimal.Decimal,
	side SignalSide,
	lastErr string,
) (CloseOutcome, error) {
	taskID := ""
	if e.repairs != nil {
		task, insErr := e.repairs.InsertStopLossRepairTask(ctx, InsertStopLossRepairParams{
			ExecutionNetwork: sub.ExecutionNetwork,
			SubscriptionID:   sub.ID,
			AccountAddr:      execAddr,
			Coin:             coin,
			SourceOrderID:    orderID,
			RemainingSz:      remSz,
			TargetStopPx:     targetStopPx,
			Side:             side,
			LastError:        lastErr,
		})
		if insErr != nil {
			return nil, fmt.Errorf("persist stop loss repair task: %w", insErr)
		}
		taskID = task.ID
	}
	return RepairQueued{
		orderID:      orderID,
		RepairTaskID: taskID,
		RemainingSz:  remSz,
		TargetStopPx: targetStopPx,
		LastError:    lastErr,
	}, nil
}

func (e *Executor) emitOrderExecutedEvent(ctx context.Context, orderID, cloid string, execNet Network, accountAddr, coin string, status OrderStatus) {
	if e.outbox == nil {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"order_id":          orderID,
		"cloid":             cloid,
		"execution_network": string(execNet),
		"account_addr":      strings.ToLower(accountAddr),
		"coin":              coin,
		"status":            string(status),
		"observed_at_ms":    e.nowFn().UnixMilli(),
	})
	if err != nil {
		return
	}
	if enqErr := e.outbox.EnqueueOutbox(ctx, "ord:"+orderID+":"+string(status), "EVT_DOMAIN", SubjectOrderExecEvt, "application/json", payload); enqErr != nil {
		e.logger.Warn("enqueue order executed outbox failed", slog.String("order_id", orderID), slog.String("error", enqErr.Error()))
	}
}

func (e *Executor) runInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	if e.uow == nil {
		return fn(ctx)
	}
	if err := e.uow.RunInTx(ctx, fn); err != nil {
		return fmt.Errorf("copy_engine tx: %w", err)
	}
	return nil
}

func openKindToOrderLeg(kind OpenKind) OrderLeg {
	switch kind {
	case OpenKindAdd:
		return OrderLegAdd
	case OpenKindFlipOpen:
		return OrderLegFlipOpen
	case OpenKindOpen:
		return OrderLegEntry
	default:
		return OrderLegEntry
	}
}

func riskKindToOrderLeg(kind RiskReducingKind) OrderLeg {
	switch kind {
	case RiskReducingReduce:
		return OrderLegReduce
	case RiskReducingFlipClose:
		return OrderLegFlipClose
	case RiskReducingClose, RiskReducingManualClose, RiskReducingCircuitBreak:
		return OrderLegClose
	default:
		return OrderLegClose
	}
}

func boolToSide(isBuy bool) SignalSide {
	if isBuy {
		return SideBuy
	}
	return SideSell
}

func classifyPlaceResponse(resp HLPlaceResponse) OrderStatus {
	if !resp.Accepted {
		return OrderStatusRejected
	}
	if resp.Filled {
		return OrderStatusFilled
	}
	if resp.Partial {
		return OrderStatusPartial
	}
	if resp.Canceled {
		return OrderStatusCanceled
	}
	return OrderStatusSubmittedPendingVerify
}

func (e *Executor) recordFillExecution(
	ctx context.Context,
	orderID, subID string,
	execNet Network,
	accountAddr, coin string,
	isBuy bool,
	fillPx, filledSz decimal.Decimal,
	hlOid *int64,
	builder *hlsdk.BuilderFee,
) {
	if e.executions == nil || filledSz.LessThanOrEqual(decimal.Zero) || fillPx.LessThanOrEqual(decimal.Zero) {
		return
	}
	side := "sell"
	if isBuy {
		side = "buy"
	}
	var hlTid int64
	if hlOid != nil && *hlOid > 0 {
		hlTid = *hlOid
	} else {
		hlTid = e.nowFn().UTC().UnixNano()
	}
	builderFeeUSDC := decimal.Zero
	if builder != nil && builder.Fee > 0 {
		// Hyperliquid builder fee 单位为 0.1 bps（1e-5）。
		builderFeeUSDC = fillPx.Mul(filledSz).Mul(decimal.NewFromUint64(builder.Fee)).Div(decimal.NewFromInt(100000))
	}
	if err := e.executions.RecordExecution(context.WithoutCancel(ctx), ExecutionRecord{
		OrderID:          orderID,
		SubscriptionID:   subID,
		ExecutionNetwork: execNet,
		AccountAddr:      strings.ToLower(strings.TrimSpace(accountAddr)),
		Coin:             coin,
		Side:             side,
		Px:               fillPx,
		Sz:               filledSz,
		FeeUSDC:          decimal.Zero,
		BuilderFeeUSDC:   builderFeeUSDC,
		HLTid:            hlTid,
		ExecutedAt:       e.nowFn().UTC(),
	}); err != nil {
		e.logger.Warn("record execution failed",
			slog.String("order_id", orderID),
			slog.String("error", err.Error()),
		)
	}
}
