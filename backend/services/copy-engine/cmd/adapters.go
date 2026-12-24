package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"echelonfi/internal/model/pg"
	"echelonfi/pkg/hlsdk"
	"echelonfi/services/copy-engine/internal/copy_engine"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

// pgEngineAdapters 将 internal/model/pg.Store 强类型门面适配为 copy_engine 所需的全部接口。
type pgEngineAdapters struct {
	store          *pg.Store
	contractDigest string
	schemaFP       string
}

var (
	_ copy_engine.AgentKeyViewStore   = (*pgEngineAdapters)(nil)
	_ copy_engine.PositionFenceStore  = (*pgEngineAdapters)(nil)
	_ copy_engine.OrderStore                 = (*pgEngineAdapters)(nil)
	_ copy_engine.AccountPendingOrderChecker = (*pgEngineAdapters)(nil)
	_ copy_engine.SubscriptionStore   = (*pgEngineAdapters)(nil)
	_ copy_engine.AllocationStore     = (*pgEngineAdapters)(nil)
	_ copy_engine.StopLossRepairStore = (*pgEngineAdapters)(nil)
	_ copy_engine.ReclaimStore        = (*pgEngineAdapters)(nil)
	_ copy_engine.OutboxEmitter       = (*pgEngineAdapters)(nil)
	_ copy_engine.ExecutionRecorder   = (*pgEngineAdapters)(nil)
)

func newPGEngineAdapters(store *pg.Store, contractDigest, schemaFP string) *pgEngineAdapters {
	return &pgEngineAdapters{
		store:          store,
		contractDigest: contractDigest,
		schemaFP:       schemaFP,
	}
}

func (a *pgEngineAdapters) ListActiveAgentKeysView(ctx context.Context, network copy_engine.Network, accountAddress string) ([]copy_engine.AgentKeyRecord, error) {
	rows, err := a.store.ListActiveAgentKeysView(ctx, string(network), strings.ToLower(strings.TrimSpace(accountAddress)))
	if err != nil {
		return nil, fmt.Errorf("list active agent keys view: %w", err)
	}
	out := make([]copy_engine.AgentKeyRecord, len(rows))
	for i := range rows {
		out[i] = copy_engine.AgentKeyRecord{
			AgentKeyID:          rows[i].AgentKeyID,
			AccountID:           rows[i].AccountID,
			AccountAddress:      rows[i].AccountAddress,
			Network:             copy_engine.Network(rows[i].Network),
			AgentAddress:        rows[i].AgentAddress,
			KeyID:               rows[i].KeyID,
			EncryptedPrivateKey: rows[i].EncryptedPrivateKey,
			ValidUntil:          rows[i].ValidUntil,
			FenceToken:          rows[i].FenceToken,
		}
	}
	return out, nil
}

func (a *pgEngineAdapters) EnsurePositionEpochRow(ctx context.Context, execNet copy_engine.Network, accountAddr, coin string) (copy_engine.EpochState, error) {
	row, err := a.store.EnsurePositionEpochRow(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)), coin)
	if err != nil {
		return copy_engine.EpochState{}, fmt.Errorf("ensure position epoch row: %w", err)
	}
	var exp time.Time
	if row.LeaseExpiresAt != nil {
		exp = *row.LeaseExpiresAt
	}
	return copy_engine.EpochState{
		ExecutionNetwork: copy_engine.Network(row.ExecutionNetwork),
		AccountAddr:      row.AccountAddr,
		Coin:             row.Coin,
		OpenEpoch:        row.OpenEpoch,
		PendingRiskCnt:   row.PendingRiskCnt,
		FenceToken:       row.FenceToken,
		LeaseOwner:       row.LeaseOwner,
		LeaseExpiresAt:   exp,
	}, nil
}

func (a *pgEngineAdapters) ReadObservedOpenEpoch(ctx context.Context, execNet copy_engine.Network, accountAddr, coin string) (copy_engine.EpochState, error) {
	snap, err := a.store.ReadObservedOpenEpoch(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)), coin)
	if err != nil {
		if pg.IsNotFound(err) {
			return a.EnsurePositionEpochRow(ctx, execNet, accountAddr, coin)
		}
		return copy_engine.EpochState{}, fmt.Errorf("read observed open epoch: %w", err)
	}
	var exp time.Time
	if snap.LeaseExpiresAt != nil {
		exp = *snap.LeaseExpiresAt
	}
	return copy_engine.EpochState{
		ExecutionNetwork: execNet,
		AccountAddr:      strings.ToLower(strings.TrimSpace(accountAddr)),
		Coin:             coin,
		OpenEpoch:        snap.OpenEpoch,
		PendingRiskCnt:   snap.PendingRiskCnt,
		FenceToken:       snap.FenceToken,
		LeaseOwner:       snap.LeaseOwner,
		LeaseExpiresAt:   exp,
	}, nil
}

func (a *pgEngineAdapters) AcquireOpenFenceIfFresh(ctx context.Context, execNet copy_engine.Network, accountAddr, coin, ownerID string, observedOpenEpoch int64, ttl time.Duration) (copy_engine.LeaseHandle, bool, error) {
	acct := strings.ToLower(strings.TrimSpace(accountAddr))
	snap, err := a.store.AcquireOpenFenceIfFresh(ctx, pg.AcquireOpenFenceParams{
		ExecutionNetwork: string(execNet),
		AccountAddr:      acct,
		Coin:             coin,
		LeaseOwner:       ownerID,
		ExpectedEpoch:    observedOpenEpoch,
		LeaseSecs:        ttlSecsCeil(ttl),
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.LeaseHandle{}, false, nil
		}
		return copy_engine.LeaseHandle{}, false, fmt.Errorf("acquire open fence: %w", err)
	}
	var exp time.Time
	if snap.LeaseExpiresAt != nil {
		exp = *snap.LeaseExpiresAt
	}
	return copy_engine.LeaseHandle{
		ExecutionNetwork: execNet,
		AccountAddr:      acct,
		Coin:             coin,
		OpenEpoch:        snap.OpenEpoch,
		PendingRiskCnt:   snap.PendingRiskCnt,
		FenceToken:       snap.FenceToken,
		OwnerID:          ownerID,
		ExpiresAt:        exp,
	}, true, nil
}

func (a *pgEngineAdapters) AcquireRiskReducingFence(ctx context.Context, execNet copy_engine.Network, accountAddr, coin, ownerID string, ttl time.Duration) (copy_engine.LeaseHandle, error) {
	acct := strings.ToLower(strings.TrimSpace(accountAddr))
	row, err := a.store.AcquireRiskReducingFence(ctx, pg.AcquireRiskReducingFenceParams{
		ExecutionNetwork: string(execNet),
		AccountAddr:      acct,
		Coin:             coin,
		LeaseOwner:       ownerID,
		LeaseSecs:        ttlSecsCeil(ttl),
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.LeaseHandle{}, copy_engine.ErrFenceLost
		}
		return copy_engine.LeaseHandle{}, fmt.Errorf("acquire risk reducing fence: %w", err)
	}
	if !strings.EqualFold(strings.TrimSpace(row.LeaseOwner), strings.TrimSpace(ownerID)) {
		return copy_engine.LeaseHandle{}, copy_engine.ErrFenceBusy
	}
	var exp time.Time
	if row.LeaseExpiresAt != nil {
		exp = *row.LeaseExpiresAt
	}
	return copy_engine.LeaseHandle{
		ExecutionNetwork: execNet,
		AccountAddr:      acct,
		Coin:             coin,
		OpenEpoch:        row.OpenEpoch,
		PendingRiskCnt:   row.PendingRiskCnt,
		FenceToken:       row.FenceToken,
		OwnerID:          ownerID,
		ExpiresAt:        exp,
	}, nil
}

func (a *pgEngineAdapters) RenewEpochLease(ctx context.Context, handle copy_engine.LeaseHandle, ttl time.Duration) (copy_engine.LeaseHandle, error) {
	snap, err := a.store.RenewEpochLease(ctx, pg.RenewEpochLeaseParams{
		ExecutionNetwork: string(handle.ExecutionNetwork),
		AccountAddr:      handle.AccountAddr,
		Coin:             handle.Coin,
		LeaseOwner:       handle.OwnerID,
		FenceToken:       handle.FenceToken,
		LeaseSecs:        ttlSecsCeil(ttl),
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.LeaseHandle{}, copy_engine.ErrFenceLost
		}
		return copy_engine.LeaseHandle{}, fmt.Errorf("renew epoch lease: %w", err)
	}
	var exp time.Time
	if snap.LeaseExpiresAt != nil {
		exp = *snap.LeaseExpiresAt
	}
	handle.OpenEpoch = snap.OpenEpoch
	handle.PendingRiskCnt = snap.PendingRiskCnt
	handle.FenceToken = snap.FenceToken
	handle.ExpiresAt = exp
	return handle, nil
}

func (a *pgEngineAdapters) ReleaseEpochLease(ctx context.Context, handle copy_engine.LeaseHandle, decrementPendingRisk bool) error {
	_, err := a.store.ReleaseEpochLease(ctx, pg.ReleaseEpochLeaseParams{
		ExecutionNetwork:    string(handle.ExecutionNetwork),
		AccountAddr:         handle.AccountAddr,
		Coin:                handle.Coin,
		LeaseOwner:          handle.OwnerID,
		FenceToken:          handle.FenceToken,
		DecrementRiskAction: decrementPendingRisk,
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.ErrFenceLost
		}
		return fmt.Errorf("release epoch lease: %w", err)
	}
	return nil
}

func (a *pgEngineAdapters) DecrementPendingRiskCount(ctx context.Context, execNet copy_engine.Network, accountAddr, coin string) error {
	if err := a.store.DecrementPendingRiskCount(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)), coin); err != nil {
		return fmt.Errorf("decrement pending risk count: %w", err)
	}
	return nil
}

func (a *pgEngineAdapters) InsertOrder(ctx context.Context, params copy_engine.InsertOrderParams) (copy_engine.OrderRecord, error) {
	var slipSrc string
	if params.SlippageSource != nil {
		slipSrc = string(*params.SlippageSource)
	}
	var effBps *int32
	if params.EffectiveSlippageBps != nil {
		v := int32(min(*params.EffectiveSlippageBps, math.MaxInt32)) //nolint:gosec // 已夹紧
		effBps = &v
	}
	row, err := a.store.InsertOrderOnConflictDoNothing(ctx, pg.InsertOrderParams{
		SubscriptionID:       params.SubscriptionID,
		SignalID:             params.SignalID,
		ExecutionNetwork:     string(params.ExecutionNetwork),
		AccountAddr:          strings.ToLower(strings.TrimSpace(params.AccountAddr)),
		Coin:                 params.Coin,
		Leg:                  string(params.Leg),
		LegSeq:               int32(min(params.LegSeq, math.MaxInt32)), //nolint:gosec // 已夹紧
		Side:                 string(params.Side),
		OrderType:            params.OrderType,
		ReduceOnly:           params.ReduceOnly,
		Cloid:                params.Cloid,
		ObservedOpenEpoch:    params.ObservedOpenEpoch,
		EffectiveSlippageBps: effBps,
		SlippageSource:       slipSrc,
		LimitPx:              params.LimitPx,
		RequestedSz:          params.RequestedSz,
		Status:               string(params.Status),
		CrossNetworkMode:     params.CrossNetworkMode,
		ConfigDigest:         params.ConfigDigest,
		DecisionID:           params.DecisionID,
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.OrderRecord{}, copy_engine.ErrOrderAlreadyExists
		}
		return copy_engine.OrderRecord{}, fmt.Errorf("insert order: %w", err)
	}
	return fromPGOrder(row), nil
}

func (a *pgEngineAdapters) GetOrderByCloid(ctx context.Context, cloid string) (copy_engine.OrderRecord, error) {
	row, err := a.store.GetOrderByCloid(ctx, cloid)
	if err != nil {
		return copy_engine.OrderRecord{}, fmt.Errorf("get order by cloid: %w", err)
	}
	return fromPGOrder(row), nil
}

func (a *pgEngineAdapters) RecordOrderSubmitting(ctx context.Context, params copy_engine.RecordOrderSubmittingParams) (copy_engine.OrderRecord, error) {
	ft := params.FenceToken
	exp := params.ExpiresAfterMs
	row, err := a.store.RecordOrderSubmitting(ctx, pg.RecordOrderSubmittingParams{
		ID:             params.OrderID,
		ExpectedStatus: string(params.ExpectedStatus),
		FenceToken:     &ft,
		ExpiresAfterMs: &exp,
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.OrderRecord{}, copy_engine.ErrOrderCASConflict
		}
		return copy_engine.OrderRecord{}, fmt.Errorf("record order submitting: %w", err)
	}
	return fromPGOrder(row), nil
}

func (a *pgEngineAdapters) AdvanceOrderStatusCAS(ctx context.Context, params copy_engine.AdvanceOrderCASParams) (copy_engine.OrderRecord, error) {
	var errCode, errMsg *string
	if params.ErrorCode != "" {
		v := params.ErrorCode
		errCode = &v
	}
	if params.ErrorMessage != "" {
		v := params.ErrorMessage
		errMsg = &v
	}
	row, err := a.store.AdvanceOrderStatusCAS(ctx, pg.AdvanceOrderCASParams{
		ID:             params.OrderID,
		ExpectedStatus: string(params.ExpectedStatus),
		TargetStatus:   string(params.NextStatus),
		HlOid:          params.HLOid,
		FilledSz:       params.FilledSz,
		AvgFillPx:      params.AvgFillPx,
		ErrorCode:      errCode,
		ErrorMessage:   errMsg,
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.OrderRecord{}, copy_engine.ErrOrderCASConflict
		}
		return copy_engine.OrderRecord{}, fmt.Errorf("advance order status cas: %w", err)
	}
	return fromPGOrder(row), nil
}

func (a *pgEngineAdapters) ListPendingVerifyOrders(ctx context.Context, execNet copy_engine.Network, accountAddr, coin string) ([]copy_engine.OrderRecord, error) {
	rows, err := a.store.ListPendingVerifyOrders(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)), coin)
	if err != nil {
		return nil, fmt.Errorf("list pending verify orders: %w", err)
	}
	out := make([]copy_engine.OrderRecord, len(rows))
	for i := range rows {
		out[i] = fromPGOrder(rows[i])
	}
	return out, nil
}

func (a *pgEngineAdapters) HasPendingSubmittingOrVerifyForAccount(ctx context.Context, execNet copy_engine.Network, accountAddr string) (bool, error) {
	has, err := a.store.HasPendingSubmittingOrVerifyForAccount(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)))
	if err != nil {
		return false, fmt.Errorf("has pending submitting or verify for account: %w", err)
	}
	return has, nil
}

func (a *pgEngineAdapters) ListActiveSubscriptionsBySignalWhale(ctx context.Context, signalNetwork copy_engine.Network, whaleAddr string) ([]copy_engine.SubscriptionView, error) {
	rows, err := a.store.ListActiveSubscriptionsBySignalWhale(ctx, string(signalNetwork), strings.ToLower(strings.TrimSpace(whaleAddr)))
	if err != nil {
		return nil, fmt.Errorf("list active subscriptions: %w", err)
	}
	return fromPGSubscriptions(rows)
}

func (a *pgEngineAdapters) ListRiskReducingSubscriptionsBySignalWhale(ctx context.Context, signalNetwork copy_engine.Network, whaleAddr string) ([]copy_engine.SubscriptionView, error) {
	rows, err := a.store.ListRiskReducingSubscriptionsBySignalWhale(ctx, string(signalNetwork), strings.ToLower(strings.TrimSpace(whaleAddr)))
	if err != nil {
		return nil, fmt.Errorf("list risk reducing subscriptions: %w", err)
	}
	return fromPGSubscriptions(rows)
}

func (a *pgEngineAdapters) GetSubscriptionByID(ctx context.Context, subscriptionID string) (copy_engine.SubscriptionView, bool, error) {
	row, err := a.store.GetSubscriptionByID(ctx, strings.TrimSpace(subscriptionID))
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.SubscriptionView{}, false, nil
		}
		return copy_engine.SubscriptionView{}, false, fmt.Errorf("get subscription by id: %w", err)
	}
	list, err := fromPGSubscriptions([]pg.EngineSubscription{row})
	if err != nil {
		return copy_engine.SubscriptionView{}, false, err
	}
	return list[0], true, nil
}

func fromPGSubscriptions(rows []pg.EngineSubscription) ([]copy_engine.SubscriptionView, error) {
	out := make([]copy_engine.SubscriptionView, len(rows))
	for i := range rows {
		var routes map[string]copy_engine.IsolatedAccountRoute
		if len(rows[i].CoinAccountRoutes) > 0 {
			if uErr := json.Unmarshal(rows[i].CoinAccountRoutes, &routes); uErr != nil {
				return nil, fmt.Errorf("unmarshal coin account routes for subscription %s: %w", rows[i].ID, uErr)
			}
		}
		out[i] = copy_engine.SubscriptionView{
			ID:                   rows[i].ID,
			UserID:               rows[i].UserID,
			CopyAccountID:        rows[i].CopyAccountID,
			CopyAccountAddress:   rows[i].CopyAccountAddress,
			WhaleAddress:         rows[i].WhaleAddress,
			SignalNetwork:        copy_engine.Network(rows[i].SignalNetwork),
			ExecutionNetwork:     copy_engine.Network(rows[i].ExecutionNetwork),
			Status:               rows[i].Status,
			CopyMode:             rows[i].CopyMode,
			FollowDirection:      rows[i].FollowDirection,
			FixedMarginUSDC:      rows[i].FixedMarginUsdc,
			ProportionalRatio:    rows[i].ProportionalRatio,
			MaxLeverage:          rows[i].MaxLeverage,
			MaxSingleMarginRatio: rows[i].MaxSingleMarginRatio,
			MaxOpenSlippageBps:   uint32(max(rows[i].MaxOpenSlippageBps, 0)), //nolint:gosec // 滑点非负
			AntiKnifeFloorBps:    uint32(max(rows[i].AntiKnifeFloorBps, 0)),  //nolint:gosec // 滑点非负
			StopLossPct:          rows[i].StopLossPct,
			TakeProfitPct:        rows[i].TakeProfitPct,
			DailyMaxLossPct:      rows[i].DailyMaxLossPct,
			RiskPreference:       rows[i].RiskPreference,
			DecisionEnabled:      rows[i].DecisionEnabled,
			AllowEarlyReduce:     rows[i].AllowEarlyReduce,
			CoinAccountRoutes:    routes,
			ConfigDigest:         rows[i].ConfigDigest,
		}
	}
	return out, nil
}

func (a *pgEngineAdapters) UpdateSubscriptionCoinRoutes(ctx context.Context, subscriptionID string, routes map[string]copy_engine.IsolatedAccountRoute) error {
	raw, err := json.Marshal(routes)
	if err != nil {
		return fmt.Errorf("marshal coin routes: %w", err)
	}
	if _, err = a.store.UpdateSubscriptionCoinRoutes(ctx, subscriptionID, raw); err != nil {
		return fmt.Errorf("update subscription coin routes: %w", err)
	}
	return nil
}

func (a *pgEngineAdapters) UpsertPositionAllocation(ctx context.Context, rec copy_engine.AllocationRecord) (copy_engine.AllocationRecord, error) {
	row, err := a.store.UpsertPositionAllocation(ctx, pg.UpsertPositionAllocationParams{
		ExecutionNetwork:    string(rec.ExecutionNetwork),
		AccountAddr:         strings.ToLower(strings.TrimSpace(rec.AccountAddr)),
		Coin:                rec.Coin,
		SubscriptionID:      rec.SubscriptionID,
		IsolatedAccountID:   rec.IsolatedAccountID,
		AllocatedSzi:        rec.AllocatedSzi,
		AvgEntryPx:          rec.AvgEntryPx,
		RealizedPnlUsdc:     rec.RealizedPnlUSDC,
		ActiveStopLossCloid: rec.ActiveStopLossCloid,
		StopLossTriggerPx:   rec.StopLossTriggerPx,
		LastOrderID:         rec.LastOrderID,
		DriftReason:         rec.DriftReason,
	})
	if err != nil {
		return copy_engine.AllocationRecord{}, fmt.Errorf("upsert position allocation: %w", err)
	}
	return fromPGAllocation(row), nil
}

func (a *pgEngineAdapters) SumAllocationsByAccountCoin(ctx context.Context, execNet copy_engine.Network, accountAddr, coin string) (decimal.Decimal, error) {
	sum, err := a.store.SumAllocationsByAccountCoin(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)), coin)
	if err != nil {
		return decimal.Zero, fmt.Errorf("sum allocations: %w", err)
	}
	return sum, nil
}

func (a *pgEngineAdapters) ListOpenAllocationsByAccount(ctx context.Context, execNet copy_engine.Network, accountAddr string) ([]copy_engine.AllocationRecord, error) {
	rows, err := a.store.ListOpenAllocationsByAccount(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)))
	if err != nil {
		return nil, fmt.Errorf("list open allocations: %w", err)
	}
	out := make([]copy_engine.AllocationRecord, len(rows))
	for i := range rows {
		out[i] = fromPGAllocation(rows[i])
	}
	return out, nil
}

func (a *pgEngineAdapters) ZeroAllocationsForExternalClose(ctx context.Context, execNet copy_engine.Network, accountAddr, coin string) error {
	if err := a.store.ZeroAllocationsForExternalClose(ctx, string(execNet), strings.ToLower(strings.TrimSpace(accountAddr)), coin); err != nil {
		return fmt.Errorf("zero allocations for external close: %w", err)
	}
	return nil
}

func (a *pgEngineAdapters) InsertStopLossRepairTask(ctx context.Context, params copy_engine.InsertStopLossRepairParams) (copy_engine.StopLossRepairTask, error) {
	row, err := a.store.InsertStopLossRepairTask(ctx, pg.InsertStopLossRepairTaskParams{
		ExecutionNetwork: string(params.ExecutionNetwork),
		SubscriptionID:   params.SubscriptionID,
		AccountAddr:      strings.ToLower(strings.TrimSpace(params.AccountAddr)),
		Coin:             params.Coin,
		SourceOrderID:    params.SourceOrderID,
		RemainingSz:      params.RemainingSz,
		TargetStopPx:     params.TargetStopPx,
		Side:             string(params.Side),
		LastError:        params.LastError,
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.StopLossRepairTask{SourceOrderID: params.SourceOrderID, Status: copy_engine.RepairStatusPending}, nil
		}
		return copy_engine.StopLossRepairTask{}, fmt.Errorf("insert stop loss repair task: %w", err)
	}
	return fromPGRepairTask(row), nil
}

func (a *pgEngineAdapters) ClaimStopLossRepairTasks(ctx context.Context, limit int32) ([]copy_engine.StopLossRepairTask, error) {
	rows, err := a.store.ClaimStopLossRepairTasks(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("claim stop loss repair tasks: %w", err)
	}
	out := make([]copy_engine.StopLossRepairTask, len(rows))
	for i := range rows {
		out[i] = fromPGRepairTask(rows[i])
	}
	return out, nil
}

func (a *pgEngineAdapters) ResolveStopLossRepairTask(ctx context.Context, taskID string, status copy_engine.StopLossRepairStatus, restoredCloid string) (copy_engine.StopLossRepairTask, error) {
	row, err := a.store.ResolveStopLossRepairTask(ctx, taskID, string(status), restoredCloid)
	if err != nil {
		return copy_engine.StopLossRepairTask{}, fmt.Errorf("resolve stop loss repair task: %w", err)
	}
	return fromPGRepairTask(row), nil
}

func (a *pgEngineAdapters) RetryOrEscalateStopLossRepairTask(ctx context.Context, taskID, lastErr string, retryDelaySecs int32) (copy_engine.StopLossRepairTask, error) {
	row, err := a.store.RetryOrEscalateStopLossRepairTask(ctx, taskID, lastErr, retryDelaySecs)
	if err != nil {
		return copy_engine.StopLossRepairTask{}, fmt.Errorf("retry or escalate stop loss repair task: %w", err)
	}
	return fromPGRepairTask(row), nil
}

func (a *pgEngineAdapters) ListPendingRepairTasks(ctx context.Context, limit int32) ([]copy_engine.StopLossRepairTask, error) {
	rows, err := a.store.ListPendingRepairTasks(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("list pending repair tasks: %w", err)
	}
	out := make([]copy_engine.StopLossRepairTask, len(rows))
	for i := range rows {
		out[i] = fromPGRepairTask(rows[i])
	}
	return out, nil
}

func (a *pgEngineAdapters) InsertReclaimTask(ctx context.Context, params copy_engine.InsertReclaimParams) (copy_engine.ReclaimTask, error) {
	row, err := a.store.InsertReclaimTask(ctx, pg.InsertReclaimTaskParams{
		ExecutionNetwork:     string(params.ExecutionNetwork),
		UserID:               params.UserID,
		SourceAccountID:      params.SourceAccountID,
		SourceAccountAddress: strings.ToLower(strings.TrimSpace(params.SourceAccountAddress)),
		TargetFundingAddress: strings.ToLower(strings.TrimSpace(params.TargetFundingAddress)),
		TriggerOrderID:       params.TriggerOrderID,
		IdempotencyKey:       params.IdempotencyKey,
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return copy_engine.ReclaimTask{IdempotencyKey: params.IdempotencyKey, Status: copy_engine.ReclaimStatusPending}, nil
		}
		return copy_engine.ReclaimTask{}, fmt.Errorf("insert reclaim task: %w", err)
	}
	return fromPGReclaimTask(row), nil
}

func (a *pgEngineAdapters) ClaimReclaimTasks(ctx context.Context, limit int32) ([]copy_engine.ReclaimTask, error) {
	rows, err := a.store.ClaimReclaimTasks(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("claim reclaim tasks: %w", err)
	}
	out := make([]copy_engine.ReclaimTask, len(rows))
	for i := range rows {
		out[i] = fromPGReclaimTask(rows[i])
	}
	return out, nil
}

func (a *pgEngineAdapters) CompleteReclaimTask(ctx context.Context, taskID string, status copy_engine.ReclaimStatus, amount *decimal.Decimal, txHash string) (copy_engine.ReclaimTask, error) {
	row, err := a.store.CompleteReclaimTask(ctx, pg.CompleteReclaimTaskParams{
		ID:                  taskID,
		Status:              string(status),
		ReclaimedAmountUsdc: amount,
		TransferTxHash:      txHash,
	})
	if err != nil {
		return copy_engine.ReclaimTask{}, fmt.Errorf("complete reclaim task: %w", err)
	}
	return fromPGReclaimTask(row), nil
}

func (a *pgEngineAdapters) RetryOrEscalateReclaimTask(ctx context.Context, taskID, lastErr string, retryDelaySecs int32) (copy_engine.ReclaimTask, error) {
	row, err := a.store.RetryOrEscalateReclaimTask(ctx, taskID, lastErr, retryDelaySecs)
	if err != nil {
		return copy_engine.ReclaimTask{}, fmt.Errorf("retry or escalate reclaim task: %w", err)
	}
	return fromPGReclaimTask(row), nil
}

func normalizeOutboxEventID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if _, err := uuid.Parse(trimmed); err == nil {
		return trimmed
	}
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte(trimmed)).String()
}

func (a *pgEngineAdapters) EnqueueOutbox(ctx context.Context, eventID, streamName, subject, contentType string, payload []byte) error {
	if _, err := a.store.InsertMsgOutbox(ctx, pg.InsertMsgOutboxParams{
		EventID:           normalizeOutboxEventID(eventID),
		StreamName:        streamName,
		Subject:           subject,
		ContractDigest:    a.contractDigest,
		SchemaFingerprint: a.schemaFP,
		ContentType:       contentType,
		PayloadPB:         payload,
	}); err != nil {
		return fmt.Errorf("enqueue outbox: %w", err)
	}
	return nil
}

func ttlSecsCeil(d time.Duration) int32 {
	if d <= 0 {
		return 1
	}
	secs := int64(d / time.Second)
	if d%time.Second != 0 {
		secs++
	}
	if secs < 1 {
		secs = 1
	}
	if secs > math.MaxInt32 {
		return math.MaxInt32
	}
	return int32(secs)
}

func fromPGOrder(r pg.EngineOrder) copy_engine.OrderRecord {
	var slipBps *uint32
	if r.EffectiveSlippageBps != nil {
		v := uint32(max(*r.EffectiveSlippageBps, 0)) //nolint:gosec // 滑点非负
		slipBps = &v
	}
	var slipSrc *copy_engine.SlippageSource
	if r.SlippageSource != "" {
		v := copy_engine.SlippageSource(r.SlippageSource)
		slipSrc = &v
	}
	return copy_engine.OrderRecord{
		ID:                   r.ID,
		SubscriptionID:       r.SubscriptionID,
		SignalID:             r.SignalID,
		ExecutionNetwork:     copy_engine.Network(r.ExecutionNetwork),
		AccountAddr:          r.AccountAddr,
		Coin:                 r.Coin,
		Leg:                  copy_engine.OrderLeg(r.Leg),
		LegSeq:               uint32(max(r.LegSeq, 0)), //nolint:gosec // leg_seq 非负
		Side:                 copy_engine.SignalSide(r.Side),
		OrderType:            r.OrderType,
		ReduceOnly:           r.ReduceOnly,
		Cloid:                r.Cloid,
		HLOid:                r.HlOid,
		ObservedOpenEpoch:    r.ObservedOpenEpoch,
		FenceToken:           r.FenceToken,
		ExpiresAfterMs:       r.ExpiresAfterMs,
		EffectiveSlippageBps: slipBps,
		SlippageSource:       slipSrc,
		LimitPx:              r.LimitPx,
		RequestedSz:          r.RequestedSz,
		FilledSz:             r.FilledSz,
		AvgFillPx:            r.AvgFillPx,
		Status:               copy_engine.OrderStatus(r.Status),
		CrossNetworkMode:     r.CrossNetworkMode,
		ConfigDigest:         r.ConfigDigest,
		DecisionID:           r.DecisionID,
		ErrorCode:            r.ErrorCode,
		ErrorMessage:         r.ErrorMessage,
		UpdatedAt:            r.UpdatedAt,
	}
}

func fromPGAllocation(r pg.EnginePositionAllocation) copy_engine.AllocationRecord {
	return copy_engine.AllocationRecord{
		ExecutionNetwork:    copy_engine.Network(r.ExecutionNetwork),
		AccountAddr:         r.AccountAddr,
		Coin:                r.Coin,
		SubscriptionID:      r.SubscriptionID,
		IsolatedAccountID:   r.IsolatedAccountID,
		AllocatedSzi:        r.AllocatedSzi,
		AvgEntryPx:          r.AvgEntryPx,
		RealizedPnlUSDC:     r.RealizedPnlUsdc,
		ActiveStopLossCloid: r.ActiveStopLossCloid,
		StopLossTriggerPx:   r.StopLossTriggerPx,
		LastOrderID:         r.LastOrderID,
		DriftReason:         r.DriftReason,
	}
}

func fromPGRepairTask(r pg.EngineStopLossRepairTask) copy_engine.StopLossRepairTask {
	return copy_engine.StopLossRepairTask{
		ID:               r.ID,
		ExecutionNetwork: copy_engine.Network(r.ExecutionNetwork),
		SubscriptionID:   r.SubscriptionID,
		AccountAddr:      r.AccountAddr,
		Coin:             r.Coin,
		SourceOrderID:    r.SourceOrderID,
		RemainingSz:      r.RemainingSz,
		TargetStopPx:     r.TargetStopPx,
		Side:             copy_engine.SignalSide(r.Side),
		Status:           copy_engine.StopLossRepairStatus(r.Status),
		AttemptCount:     r.AttemptCount,
		MaxAttempts:      r.MaxAttempts,
		LastError:        r.LastError,
		RestoredCloid:    r.RestoredCloid,
		NextRetryAt:      r.NextRetryAt,
	}
}

func fromPGReclaimTask(r pg.EngineReclaimTask) copy_engine.ReclaimTask {
	return copy_engine.ReclaimTask{
		ID:                   r.ID,
		ExecutionNetwork:     copy_engine.Network(r.ExecutionNetwork),
		UserID:               r.UserID,
		SourceAccountID:      r.SourceAccountID,
		SourceAccountAddress: r.SourceAccountAddress,
		TargetFundingAddress: r.TargetFundingAddress,
		TriggerOrderID:       r.TriggerOrderID,
		IdempotencyKey:       r.IdempotencyKey,
		Status:               copy_engine.ReclaimStatus(r.Status),
		ReclaimedAmountUSDC:  r.ReclaimedAmountUsdc,
		TransferTxHash:       r.TransferTxHash,
		AttemptCount:         r.AttemptCount,
		MaxAttempts:          r.MaxAttempts,
		LastError:            r.LastError,
		NextRetryAt:          r.NextRetryAt,
	}
}

func (a *pgEngineAdapters) RecordExecution(ctx context.Context, rec copy_engine.ExecutionRecord) error {
	_, err := a.store.InsertExecutionOnConflictDoNothing(ctx, pg.InsertExecutionParams{
		OrderID:          rec.OrderID,
		SubscriptionID:   rec.SubscriptionID,
		ExecutionNetwork: string(rec.ExecutionNetwork),
		AccountAddr:      strings.ToLower(strings.TrimSpace(rec.AccountAddr)),
		Coin:             rec.Coin,
		Side:             rec.Side,
		Px:               rec.Px,
		Sz:               rec.Sz,
		FeeUsdc:          rec.FeeUSDC,
		BuilderFeeUsdc:   rec.BuilderFeeUSDC,
		HlTid:            rec.HLTid,
		ExecutedAt:       rec.ExecutedAt.UTC(),
	})
	if err != nil && !pg.IsNotFound(err) {
		return fmt.Errorf("insert execution: %w", err)
	}
	return nil
}

type builderFeeRuntimeConfig struct {
	Enabled           bool     `json:"enabled"`
	ActiveAddress     string   `json:"active_address"`
	PreviousAddresses []string `json:"previous_addresses"`
	FeeTenthsBps      uint64   `json:"fee_tenths_bps"`
}

type builderFeeCacheEntry struct {
	cfg      builderFeeRuntimeConfig
	loadedAt time.Time
}

type builderApprovalCacheEntry struct {
	maxFee   uint64
	loadedAt time.Time
}

// pgBuilderFeeProvider 从 ops.runtime_configs 热读双网络 Builder Fee 配置，并通过 MaxBuilderFee 缓存校验授权。
type pgBuilderFeeProvider struct {
	store     *pg.Store
	mainnet   *hlsdk.InfoClient
	testnet   *hlsdk.InfoClient
	mu        sync.Mutex
	cfgCache  map[string]builderFeeCacheEntry
	apprCache map[string]builderApprovalCacheEntry
}

var _ copy_engine.BuilderFeeProvider = (*pgBuilderFeeProvider)(nil)

func newPGBuilderFeeProvider(store *pg.Store, mainnetURL, testnetURL string) *pgBuilderFeeProvider {
	hc := &http.Client{Timeout: 2 * time.Second}
	var mn, tn *hlsdk.InfoClient
	if u := strings.TrimSpace(mainnetURL); u != "" {
		mn = hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: u, HTTPClient: hc})
	} else {
		mn = hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: hlsdk.MainnetAPIURL, HTTPClient: hc})
	}
	if u := strings.TrimSpace(testnetURL); u != "" {
		tn = hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: u, HTTPClient: hc})
	} else {
		tn = hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: hlsdk.TestnetAPIURL, HTTPClient: hc})
	}
	return &pgBuilderFeeProvider{
		store:     store,
		mainnet:   mn,
		testnet:   tn,
		cfgCache:  make(map[string]builderFeeCacheEntry),
		apprCache: make(map[string]builderApprovalCacheEntry),
	}
}

func (p *pgBuilderFeeProvider) loadConfig(ctx context.Context, execNet copy_engine.Network) (builderFeeRuntimeConfig, error) {
	ns := "engine.builder_fee." + string(execNet)
	p.mu.Lock()
	if cached, ok := p.cfgCache[ns]; ok && time.Since(cached.loadedAt) < 30*time.Second {
		p.mu.Unlock()
		return cached.cfg, nil
	}
	p.mu.Unlock()

	row, err := p.store.GetActiveRuntimeConfig(ctx, ns)
	if err != nil {
		if pg.IsNotFound(err) {
			return builderFeeRuntimeConfig{}, nil
		}
		return builderFeeRuntimeConfig{}, err
	}
	var cfg builderFeeRuntimeConfig
	if err := json.Unmarshal(row.ValueJSON, &cfg); err != nil {
		return builderFeeRuntimeConfig{}, fmt.Errorf("parse %s: %w", ns, err)
	}
	p.mu.Lock()
	p.cfgCache[ns] = builderFeeCacheEntry{cfg: cfg, loadedAt: time.Now()}
	p.mu.Unlock()
	return cfg, nil
}

func (p *pgBuilderFeeProvider) queryMaxFee(ctx context.Context, execNet copy_engine.Network, user, builder string) (uint64, error) {
	key := string(execNet) + "|" + user + "|" + builder
	p.mu.Lock()
	if cached, ok := p.apprCache[key]; ok && time.Since(cached.loadedAt) < 60*time.Second {
		p.mu.Unlock()
		return cached.maxFee, nil
	}
	p.mu.Unlock()

	client := p.mainnet
	if execNet == copy_engine.NetworkTestnet {
		client = p.testnet
	}
	if client == nil {
		return 0, nil
	}
	qCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	maxFee, err := client.MaxBuilderFee(qCtx, user, builder)
	if err != nil {
		return 0, err
	}
	p.mu.Lock()
	p.apprCache[key] = builderApprovalCacheEntry{maxFee: maxFee, loadedAt: time.Now()}
	p.mu.Unlock()
	return maxFee, nil
}

func (p *pgBuilderFeeProvider) ResolveOpenBuilderFee(ctx context.Context, execNet copy_engine.Network, accountAddr string) (*hlsdk.BuilderFee, error) {
	cfg, err := p.loadConfig(ctx, execNet)
	if err != nil {
		return nil, err
	}
	if !cfg.Enabled || cfg.FeeTenthsBps == 0 || cfg.FeeTenthsBps > 100 {
		return nil, nil
	}
	user := strings.ToLower(strings.TrimSpace(accountAddr))
	candidates := make([]string, 0, 1+len(cfg.PreviousAddresses))
	if active := strings.ToLower(strings.TrimSpace(cfg.ActiveAddress)); active != "" {
		candidates = append(candidates, active)
	}
	for _, prev := range cfg.PreviousAddresses {
		if addr := strings.ToLower(strings.TrimSpace(prev)); addr != "" {
			candidates = append(candidates, addr)
		}
	}
	for _, builder := range candidates {
		maxFee, qErr := p.queryMaxFee(ctx, execNet, user, builder)
		if qErr != nil {
			continue
		}
		if maxFee >= cfg.FeeTenthsBps {
			return &hlsdk.BuilderFee{
				Address: builder,
				Fee:     cfg.FeeTenthsBps,
			}, nil
		}
	}
	return nil, nil
}
