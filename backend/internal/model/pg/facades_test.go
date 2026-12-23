package pg

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

func TestFacades_TxContextAndVaultLifecycle(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	suffix := randomHexSuffix(t)
	loginAddr := "0xfac" + suffix
	rbAddr := "0xfrb" + suffix
	fundingAddr := "0xffnd" + suffix
	copyAddr := "0xfcpy" + suffix
	agent1Addr := "0xfa1" + suffix
	agent2Addr := "0xfa2" + suffix
	nonceVal := "nonce-" + suffix

	defer func() {
		_, _ = store.pool.Exec(ctx, "DELETE FROM vault.siwe_nonces WHERE nonce = $1", nonceVal)
		_, _ = store.pool.Exec(ctx, "DELETE FROM vault.users WHERE login_address IN ($1, $2)", loginAddr, rbAddr)
	}()

	// 验证门面方法透明感知 txCtx 回滚。
	rollbackErr := errors.New("rollback via facade")
	err := store.RunInTx(ctx, func(txCtx context.Context) error {
		if _, createErr := store.CreateUser(txCtx, CreateUserParams{
			LoginAddress: rbAddr,
			Role:         "user",
		}); createErr != nil {
			return createErr
		}
		return rollbackErr
	})
	if !errors.Is(err, rollbackErr) {
		t.Fatalf("expected rollback sentinel, got: %v", err)
	}
	if _, err = store.GetUserByLoginAddress(ctx, rbAddr); !IsNotFound(err) {
		t.Fatalf("expected rolled-back user not found, got: %v", err)
	}

	// User / SIWE Nonce / Account / Transfer。
	user, err := store.CreateUser(ctx, CreateUserParams{
		LoginAddress: strings.ToUpper(loginAddr),
		Role:         "user",
		PrivyUserID:  "privy-" + suffix,
	})
	if err != nil {
		t.Fatalf("CreateUser failed: %v", err)
	}
	gotUser, err := store.GetUserByID(ctx, user.ID)
	if err != nil || gotUser.LoginAddress != loginAddr {
		t.Fatalf("GetUserByID got=%+v err=%v", gotUser, err)
	}

	nonce, err := store.InsertSiweNonce(ctx, InsertSiweNonceParams{
		Nonce:     nonceVal,
		Address:   loginAddr,
		ChainID:   42161,
		ExpiresAt: time.Now().UTC().Add(5 * time.Minute),
	})
	if err != nil || nonce.Nonce != nonceVal {
		t.Fatalf("InsertSiweNonce got=%+v err=%v", nonce, err)
	}
	consumed, err := store.ConsumeSiweNonce(ctx, nonceVal, loginAddr)
	if err != nil || consumed.ConsumedAt == nil {
		t.Fatalf("ConsumeSiweNonce got=%+v err=%v", consumed, err)
	}

	if _, err = store.UpsertAccount(ctx, UpsertAccountParams{
		UserID:          user.ID,
		AccountType:     "funding",
		Address:         fundingAddr,
		DerivationIndex: 0,
		Network:         "testnet",
	}); err != nil {
		t.Fatalf("UpsertAccount funding failed: %v", err)
	}
	copyAcc, err := store.UpsertAccount(ctx, UpsertAccountParams{
		UserID:          user.ID,
		AccountType:     "copy_isolated",
		Address:         copyAddr,
		DerivationIndex: 1,
		Network:         "testnet",
	})
	if err != nil {
		t.Fatalf("UpsertAccount copy failed: %v", err)
	}
	accs, err := store.ListAccountsByUser(ctx, user.ID, "testnet")
	if err != nil || len(accs) != 2 {
		t.Fatalf("ListAccountsByUser len=%d err=%v", len(accs), err)
	}

	tr, err := store.InsertTransferOrGet(ctx, InsertTransferParams{
		UserID:         user.ID,
		IdempotencyKey: "tr-" + suffix,
		TransferType:   "internal_transfer",
		FromAddress:    fundingAddr,
		ToAddress:      copyAddr,
		AmountUsdc:     decimal.NewFromInt(250),
		Network:        "testnet",
		Status:         "pending",
	})
	if err != nil || tr.AmountUsdc.Cmp(decimal.NewFromInt(250)) != 0 {
		t.Fatalf("InsertTransferOrGet got=%+v err=%v", tr, err)
	}
	trs, err := store.ListTransfersByUser(ctx, user.ID, 10, 0)
	if err != nil || len(trs) != 1 {
		t.Fatalf("ListTransfersByUser len=%d err=%v", len(trs), err)
	}

	// Agent Renew Lease & 原子替换 ActiveAgentKey 视图。
	lease, err := store.ClaimAgentRenewLease(ctx, ClaimAgentRenewLeaseParams{
		AccountID:  copyAcc.ID,
		Network:    "testnet",
		LeaseOwner: "renew-worker-" + suffix,
		LeaseSecs:  60,
	})
	if err != nil || lease.FenceToken != 1 {
		t.Fatalf("ClaimAgentRenewLease got=%+v err=%v", lease, err)
	}
	validUntil := time.Now().UTC().Add(24 * time.Hour)
	staged, err := store.StageAgentRenewPending(ctx, StageAgentRenewPendingParams{
		AccountID:           copyAcc.ID,
		FenceToken:          lease.FenceToken,
		IdempotencyKey:      "renew-" + suffix,
		PendingAgentAddress: agent2Addr,
		PendingAgentName:    "echelon-test",
		PendingKeyID:        "kms-key-2",
		PendingCiphertext:   "aes256gcm:cipher2",
		PendingValidUntil:   &validUntil,
		LeaseSecs:           60,
	})
	if err != nil || staged.Phase != "staged" {
		t.Fatalf("StageAgentRenewPending got=%+v err=%v", staged, err)
	}
	due, err := store.ListDueAgentRenewLeases(ctx, 10)
	if err != nil {
		t.Fatalf("ListDueAgentRenewLeases failed: %v", err)
	}
	_ = due

	k1, err := store.InsertActiveAgentKey(ctx, InsertActiveAgentKeyParams{
		AccountID:           copyAcc.ID,
		AccountAddress:      copyAddr,
		Network:             "testnet",
		AgentAddress:        agent1Addr,
		AgentName:           "agent-1",
		KeyID:               "kms-key-1",
		EncryptedPrivateKey: "aes256gcm:cipher1",
		ValidUntil:          time.Now().UTC().Add(1 * time.Hour),
		FenceToken:          1,
	})
	if err != nil {
		t.Fatalf("InsertActiveAgentKey failed: %v", err)
	}
	k2, err := store.ReplaceActiveAgentKey(ctx, InsertActiveAgentKeyParams{
		AccountID:           copyAcc.ID,
		AccountAddress:      copyAddr,
		Network:             "testnet",
		AgentAddress:        agent2Addr,
		AgentName:           "agent-2",
		KeyID:               "kms-key-2",
		EncryptedPrivateKey: "aes256gcm:cipher2",
		ValidUntil:          validUntil,
		FenceToken:          2,
		RotatedFromID:       k1.ID,
	})
	if err != nil {
		t.Fatalf("ReplaceActiveAgentKey failed: %v", err)
	}
	activeView, err := store.ListActiveAgentKeysView(ctx, "testnet", copyAddr)
	if err != nil || len(activeView) != 1 || activeView[0].AgentKeyID != k2.ID {
		t.Fatalf("ListActiveAgentKeysView got=%+v err=%v", activeView, err)
	}
	expiring, err := store.ListExpiringActiveAgentKeys(ctx, time.Now().UTC().Add(48*time.Hour), 50)
	if err != nil {
		t.Fatalf("ListExpiringActiveAgentKeys failed: %v", err)
	}
	if len(expiring) == 0 {
		t.Fatalf("expected at least one expiring agent key")
	}
	finished, err := store.FinishAgentRenewLease(ctx, copyAcc.ID, lease.FenceToken)
	if err != nil || finished.Phase != "succeeded" {
		t.Fatalf("FinishAgentRenewLease got=%+v err=%v", finished, err)
	}
}

func TestFacades_EngineLifecycleAndFences(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	suffix := randomHexSuffix(t)
	userAddr := "0xengu" + suffix
	copyAddr := "0xengc" + suffix
	whaleAddr := "0xengw" + suffix
	coin := "TST" + strings.ToUpper(suffix[:4])
	cloid := "0x" + uuid.NewString()
	cloid = strings.ReplaceAll(cloid, "-", "")
	digest16 := fmt.Sprintf("%016s", suffix)
	if len(digest16) > 16 {
		digest16 = digest16[:16]
	}

	user, err := store.CreateUser(ctx, CreateUserParams{LoginAddress: userAddr, Role: "user"})
	if err != nil {
		t.Fatalf("CreateUser failed: %v", err)
	}
	copyAcc, err := store.UpsertAccount(ctx, UpsertAccountParams{
		UserID:      user.ID,
		AccountType: "copy_isolated",
		Address:     copyAddr,
		Network:     "testnet",
	})
	if err != nil {
		t.Fatalf("UpsertAccount failed: %v", err)
	}

	var (
		subID    string
		signalID string
		orderID  string
	)
	defer func() {
		_, _ = store.pool.Exec(ctx, "DELETE FROM engine.reclaim_tasks WHERE source_account_id = $1", copyAcc.ID)
		_, _ = store.pool.Exec(ctx, "DELETE FROM engine.stop_loss_repair_tasks WHERE account_addr = $1", copyAddr)
		_, _ = store.pool.Exec(ctx, "DELETE FROM engine.position_allocations WHERE account_addr = $1", copyAddr)
		_, _ = store.pool.Exec(ctx, "DELETE FROM engine.executions WHERE account_addr = $1", copyAddr)
		if orderID != "" {
			_, _ = store.pool.Exec(ctx, "DELETE FROM engine.orders WHERE id = $1", orderID)
		}
		if signalID != "" {
			_, _ = store.pool.Exec(ctx, "DELETE FROM engine.signals WHERE id = $1", signalID)
		}
		if subID != "" {
			_, _ = store.pool.Exec(ctx, "DELETE FROM engine.subscriptions WHERE id = $1", subID)
		}
		_, _ = store.pool.Exec(ctx, "DELETE FROM engine.position_epochs WHERE account_addr = $1 AND coin = $2", copyAddr, coin)
		_, _ = store.pool.Exec(ctx, "DELETE FROM vault.users WHERE id = $1", user.ID)
	}()

	sub, err := store.CreateSubscription(ctx, CreateSubscriptionParams{
		UserID:               user.ID,
		CopyAccountID:        copyAcc.ID,
		CopyAccountAddress:   copyAddr,
		WhaleAddress:         whaleAddr,
		SignalNetwork:        "mainnet",
		ExecutionNetwork:     "testnet",
		CopyMode:             "fixed_amount",
		FixedMarginUsdc:      decimal.NewFromInt(100),
		ProportionalRatio:    decimal.NewFromInt(1),
		MaxLeverage:          5,
		MaxSingleMarginRatio: decimal.RequireFromString("0.2"),
		MaxOpenSlippageBps:   50,
		AntiKnifeFloorBps:    200,
		StopLossPct:          decimal.RequireFromString("0.05"),
		DailyMaxLossPct:      decimal.RequireFromString("0.15"),
		RiskPreference:       "balanced",
		DecisionEnabled:      true,
		AllowEarlyReduce:     true,
		ConfigDigest:         digest16,
	})
	if err != nil {
		t.Fatalf("CreateSubscription failed: %v", err)
	}
	subID = sub.ID

	if _, err = store.GetSubscriptionByID(ctx, subID); err != nil {
		t.Fatalf("GetSubscriptionByID failed: %v", err)
	}
	whales, err := store.ListActiveWhales(ctx)
	if err != nil || len(whales) == 0 {
		t.Fatalf("ListActiveWhales len=%d err=%v", len(whales), err)
	}
	subsByWhale, err := store.ListActiveSubscriptionsBySignalWhale(ctx, "mainnet", whaleAddr)
	if err != nil || len(subsByWhale) != 1 {
		t.Fatalf("ListActiveSubscriptionsBySignalWhale len=%d err=%v", len(subsByWhale), err)
	}
	if _, err = store.UpdateSubscriptionCoinRoutes(ctx, subID, []byte(`{"BTC":"`+copyAddr+`"}`)); err != nil {
		t.Fatalf("UpdateSubscriptionCoinRoutes failed: %v", err)
	}

	// position_epochs 资金栅栏完整状态流转。
	ep, err := store.EnsurePositionEpochRow(ctx, "testnet", copyAddr, coin)
	if err != nil || ep.OpenEpoch != 0 {
		t.Fatalf("EnsurePositionEpochRow got=%+v err=%v", ep, err)
	}
	snap, err := store.ReadObservedOpenEpoch(ctx, "testnet", copyAddr, coin)
	if err != nil || snap.OpenEpoch != 0 {
		t.Fatalf("ReadObservedOpenEpoch got=%+v err=%v", snap, err)
	}
	openFence, err := store.AcquireOpenFenceIfFresh(ctx, AcquireOpenFenceParams{
		ExecutionNetwork: "testnet",
		AccountAddr:      copyAddr,
		Coin:             coin,
		LeaseOwner:       "owner-open",
		ExpectedEpoch:    snap.OpenEpoch,
		LeaseSecs:        30,
	})
	if err != nil || openFence.FenceToken != 1 {
		t.Fatalf("AcquireOpenFenceIfFresh got=%+v err=%v", openFence, err)
	}
	if _, err = store.RenewEpochLease(ctx, RenewEpochLeaseParams{
		ExecutionNetwork: "testnet",
		AccountAddr:      copyAddr,
		Coin:             coin,
		LeaseOwner:       "owner-open",
		FenceToken:       openFence.FenceToken,
		LeaseSecs:        45,
	}); err != nil {
		t.Fatalf("RenewEpochLease failed: %v", err)
	}
	if _, err = store.ReleaseEpochLease(ctx, ReleaseEpochLeaseParams{
		ExecutionNetwork: "testnet",
		AccountAddr:      copyAddr,
		Coin:             coin,
		LeaseOwner:       "owner-open",
		FenceToken:       openFence.FenceToken,
	}); err != nil {
		t.Fatalf("ReleaseEpochLease failed: %v", err)
	}
	riskFence, err := store.AcquireRiskReducingFence(ctx, AcquireRiskReducingFenceParams{
		ExecutionNetwork: "testnet",
		AccountAddr:      copyAddr,
		Coin:             coin,
		LeaseOwner:       "owner-risk",
		LeaseSecs:        30,
	})
	if err != nil || riskFence.OpenEpoch != 1 || riskFence.PendingRiskCnt != 1 {
		t.Fatalf("AcquireRiskReducingFence got=%+v err=%v", riskFence, err)
	}
	if err = store.DecrementPendingRiskCount(ctx, "testnet", copyAddr, coin); err != nil {
		t.Fatalf("DecrementPendingRiskCount failed: %v", err)
	}

	// Signal / Order / Execution / Allocation / Repair / Reclaim。
	nowMs := time.Now().UTC().UnixMilli()
	sig, err := store.InsertSignalOnConflictDoNothing(ctx, InsertSignalParams{
		SignalNetwork:  "mainnet",
		WhaleAddress:   whaleAddr,
		Coin:           coin,
		SourceTid:      nowMs,
		LegSeq:         0,
		SignalKind:     "open",
		Side:           "buy",
		WhalePx:        decimal.NewFromInt(100),
		WhaleSz:        decimal.NewFromInt(2),
		ClosedPnlUsdc:  decimal.Zero,
		SignalTimeMs:   nowMs,
		IngestedAtMs:   nowMs + 50,
		IngestSource:   "hl_ws_user_fills",
		DispatchLane:   "fast.copy.open",
		DispatchStatus: "queued",
		ContractDigest: digest16,
	})
	if err != nil {
		t.Fatalf("InsertSignalOnConflictDoNothing failed: %v", err)
	}
	signalID = sig.ID

	if err = store.UpdateSignalDispatchStatus(ctx, signalID, "published"); err != nil {
		t.Fatalf("UpdateSignalDispatchStatus failed: %v", err)
	}
	ord, err := store.InsertOrder(ctx, InsertOrderParams{
		SubscriptionID:   subID,
		SignalID:         signalID,
		ExecutionNetwork: "testnet",
		AccountAddr:      copyAddr,
		Coin:             coin,
		Leg:              "entry",
		LegSeq:           0,
		Side:             "buy",
		OrderType:        "ioc_limit",
		ReduceOnly:       false,
		Cloid:            cloid,
		LimitPx:          decimal.RequireFromString("100.5"),
		RequestedSz:      decimal.NewFromInt(1),
		Status:           "READY_TO_SUBMIT",
		ConfigDigest:     digest16,
	})
	if err != nil {
		t.Fatalf("InsertOrder failed: %v", err)
	}
	orderID = ord.ID

	gotOrd, err := store.GetOrderByCloid(ctx, cloid)
	if err != nil || gotOrd.ID != orderID {
		t.Fatalf("GetOrderByCloid got=%+v err=%v", gotOrd, err)
	}
	ft := riskFence.FenceToken
	expMs := nowMs + 10000
	if _, err = store.RecordOrderSubmitting(ctx, RecordOrderSubmittingParams{
		ID:             orderID,
		ExpectedStatus: "READY_TO_SUBMIT",
		FenceToken:     &ft,
		ExpiresAfterMs: &expMs,
	}); err != nil {
		t.Fatalf("RecordOrderSubmitting failed: %v", err)
	}
	pending, err := store.ListPendingVerifyOrders(ctx, "testnet", copyAddr, coin)
	if err != nil || len(pending) != 1 {
		t.Fatalf("ListPendingVerifyOrders len=%d err=%v", len(pending), err)
	}
	hlOid := int64(998877)
	filledSz := decimal.NewFromInt(1)
	avgPx := decimal.NewFromInt(100)
	if _, err = store.AdvanceOrderStatusCAS(ctx, AdvanceOrderCASParams{
		ID:             orderID,
		ExpectedStatus: "SUBMITTING",
		TargetStatus:   "FILLED",
		HlOid:          &hlOid,
		FilledSz:       &filledSz,
		AvgFillPx:      &avgPx,
	}); err != nil {
		t.Fatalf("AdvanceOrderStatusCAS failed: %v", err)
	}

	if _, err = store.InsertExecutionOnConflictDoNothing(ctx, InsertExecutionParams{
		OrderID:          orderID,
		SubscriptionID:   subID,
		ExecutionNetwork: "testnet",
		AccountAddr:      copyAddr,
		Coin:             coin,
		Side:             "buy",
		Px:               decimal.NewFromInt(100),
		Sz:               decimal.NewFromInt(1),
		FeeUsdc:          decimal.RequireFromString("0.05"),
		BuilderFeeUsdc:   decimal.Zero,
		HlTid:            nowMs,
		ExecutedAt:       time.Now().UTC(),
	}); err != nil {
		t.Fatalf("InsertExecutionOnConflictDoNothing failed: %v", err)
	}

	if _, err = store.UpsertPositionAllocation(ctx, UpsertPositionAllocationParams{
		ExecutionNetwork: "testnet",
		AccountAddr:      copyAddr,
		Coin:             coin,
		SubscriptionID:   subID,
		AllocatedSzi:     decimal.NewFromInt(1),
		AvgEntryPx:       decimal.NewFromInt(100),
		RealizedPnlUsdc:  decimal.Zero,
		LastOrderID:      orderID,
	}); err != nil {
		t.Fatalf("UpsertPositionAllocation failed: %v", err)
	}
	sumSzi, err := store.SumAllocationsByAccountCoin(ctx, "testnet", copyAddr, coin)
	if err != nil || sumSzi.Cmp(decimal.NewFromInt(1)) != 0 {
		t.Fatalf("SumAllocationsByAccountCoin got=%s err=%v", sumSzi, err)
	}
	if err = store.ZeroAllocationsForExternalClose(ctx, "testnet", copyAddr, coin); err != nil {
		t.Fatalf("ZeroAllocationsForExternalClose failed: %v", err)
	}

	slTask, err := store.InsertStopLossRepairTask(ctx, InsertStopLossRepairTaskParams{
		ExecutionNetwork: "testnet",
		SubscriptionID:   subID,
		AccountAddr:      copyAddr,
		Coin:             coin,
		SourceOrderID:    orderID,
		RemainingSz:      decimal.NewFromInt(1),
		TargetStopPx:     decimal.NewFromInt(95),
		Side:             "sell",
		LastError:        "sl failed",
	})
	if err != nil {
		t.Fatalf("InsertStopLossRepairTask failed: %v", err)
	}
	if _, err = store.ResolveStopLossRepairTask(ctx, slTask.ID, "resolved_restored", cloid); err != nil {
		t.Fatalf("ResolveStopLossRepairTask failed: %v", err)
	}

	rcTask, err := store.InsertReclaimTask(ctx, InsertReclaimTaskParams{
		ExecutionNetwork:     "testnet",
		UserID:               user.ID,
		SourceAccountID:      copyAcc.ID,
		SourceAccountAddress: copyAddr,
		TargetFundingAddress: userAddr,
		TriggerOrderID:       orderID,
		IdempotencyKey:       "rc-" + suffix,
	})
	if err != nil {
		t.Fatalf("InsertReclaimTask failed: %v", err)
	}
	if _, err = store.CompleteReclaimTask(ctx, CompleteReclaimTaskParams{
		ID:     rcTask.ID,
		Status: "skipped_empty",
	}); err != nil {
		t.Fatalf("CompleteReclaimTask failed: %v", err)
	}
}

func TestFacades_CollectorOpsRadarDecisionBacktestResearch(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	suffix := randomHexSuffix(t)
	digest16 := fmt.Sprintf("%016s", suffix)
	if len(digest16) > 16 {
		digest16 = digest16[:16]
	}
	hash64 := strings.Repeat("a", 48) + digest16
	sha40 := strings.Repeat("b", 24) + digest16
	shardID := "shard-test-" + suffix
	eventID := uuid.NewString()
	taskID := uuid.NewString()
	dedupKey := "alert-test-" + suffix
	ns := "ns-test-" + suffix
	dbTable := "tbl_test_" + suffix
	whaleAddr := "0xrad" + suffix
	skillID := "skill-test-" + suffix
	coin := "UC" + strings.ToUpper(suffix[:4])
	roundCode := "rnd-" + suffix

	var (
		roundID    string
		proposalID string
		jobID      string
		dlID       string
	)
	defer func() {
		if proposalID != "" {
			_, _ = store.pool.Exec(ctx, "DELETE FROM research.proposal_events WHERE proposal_id = $1", proposalID)
			_, _ = store.pool.Exec(ctx, "DELETE FROM research.proposals WHERE id = $1", proposalID)
		}
		if roundID != "" {
			_, _ = store.pool.Exec(ctx, "DELETE FROM research.agent_runs WHERE round_id = $1", roundID)
			_, _ = store.pool.Exec(ctx, "DELETE FROM research.experiment_rounds WHERE id = $1", roundID)
		}
		if jobID != "" {
			_, _ = store.pool.Exec(ctx, "DELETE FROM backtest.job_events WHERE job_id = $1", jobID)
			_, _ = store.pool.Exec(ctx, "DELETE FROM backtest.job_checkpoints WHERE job_id = $1", jobID)
			_, _ = store.pool.Exec(ctx, "DELETE FROM backtest.jobs WHERE id = $1", jobID)
		}
		_, _ = store.pool.Exec(ctx, "DELETE FROM decision.prompt_skills WHERE skill_id = $1", skillID)
		_, _ = store.pool.Exec(ctx, "DELETE FROM decision.prompt_cache WHERE prompt_hash = $1", hash64)
		_, _ = store.pool.Exec(ctx, "DELETE FROM radar.candidate_pool_daily_snapshots WHERE address = $1", whaleAddr)
		_, _ = store.pool.Exec(ctx, "DELETE FROM radar.trader_candidates WHERE address = $1", whaleAddr)
		_, _ = store.pool.Exec(ctx, "DELETE FROM radar.whales WHERE address = $1", whaleAddr)
		_, _ = store.pool.Exec(ctx, "DELETE FROM radar.filter_rulesets WHERE ruleset_hash = $1", hash64)
		_, _ = store.pool.Exec(ctx, "DELETE FROM ops.ch_archive_outbox WHERE table_name = $1", dbTable)
		_, _ = store.pool.Exec(ctx, "DELETE FROM ops.archive_manifests WHERE table_name = $1", dbTable)
		if dlID != "" {
			_, _ = store.pool.Exec(ctx, "DELETE FROM ops.dead_letter_events WHERE id = $1", dlID)
		}
		_, _ = store.pool.Exec(ctx, "DELETE FROM ops.alert_events WHERE dedup_key = $1", dedupKey)
		_, _ = store.pool.Exec(ctx, "DELETE FROM ops.runtime_configs WHERE namespace = $1", ns)
		_, _ = store.pool.Exec(ctx, "DELETE FROM ops.async_tasks WHERE task_id = $1", taskID)
		_, _ = store.pool.Exec(ctx, "DELETE FROM ops.msg_outbox WHERE event_id = $1", eventID)
		_, _ = store.pool.Exec(ctx, "DELETE FROM collector.slice_universe_coins WHERE coin = $1", coin)
		_, _ = store.pool.Exec(ctx, "DELETE FROM collector.sync_watermarks WHERE scope_key = $1", shardID)
		_, _ = store.pool.Exec(ctx, "DELETE FROM collector.shard_leases WHERE shard_id = $1", shardID)
	}()

	// Collector
	sl, err := store.ClaimShardLease(ctx, ClaimShardLeaseParams{
		ShardID:     shardID,
		ServiceName: "trade_collector",
		ShardIndex:  0,
		ShardCount:  1,
		Network:     "mainnet",
		Owner:       "pod-1",
		LeaseSecs:   30,
	})
	if err != nil || sl.FenceToken != 1 {
		t.Fatalf("ClaimShardLease got=%+v err=%v", sl, err)
	}
	if _, err = store.RenewShardLease(ctx, RenewShardLeaseParams{
		ShardID:       shardID,
		Owner:         "pod-1",
		FenceToken:    sl.FenceToken,
		LeaseSecs:     30,
		AssignedCoins: 10,
	}); err != nil {
		t.Fatalf("RenewShardLease failed: %v", err)
	}
	ts := int64(1700000000000)
	if _, err = store.AdvanceSyncWatermarkMonotonic(ctx, AdvanceSyncWatermarkParams{
		TaskType:           "hl_trades_slice",
		Network:            "mainnet",
		ScopeKey:           shardID,
		LastSyncedTimeMs:   &ts,
		RecordsSyncedDelta: 5,
	}); err != nil {
		t.Fatalf("AdvanceSyncWatermarkMonotonic failed: %v", err)
	}
	if _, err = store.GetSyncWatermark(ctx, "hl_trades_slice", "mainnet", shardID); err != nil {
		t.Fatalf("GetSyncWatermark failed: %v", err)
	}
	if _, err = store.UpsertUniverseCoin(ctx, UpsertUniverseCoinParams{
		Network:         "mainnet",
		Coin:            coin,
		Tier:            "core_anchor",
		AssetClass:      "altcoin",
		MarketType:      "perp",
		IsActive:        true,
		DayNtlVlmUsd:    decimal.NewFromInt(10000),
		OpenInterestUsd: decimal.NewFromInt(5000),
	}); err != nil {
		t.Fatalf("UpsertUniverseCoin failed: %v", err)
	}
	if _, err = store.ListIntelSources(ctx); err != nil {
		t.Fatalf("ListIntelSources failed: %v", err)
	}
	if _, err = store.ListActiveIntelCategories(ctx); err != nil {
		t.Fatalf("ListActiveIntelCategories failed: %v", err)
	}
	if _, err = store.ListActiveIntelAssetAliases(ctx, "mainnet"); err != nil {
		t.Fatalf("ListActiveIntelAssetAliases failed: %v", err)
	}

	// Ops: MsgOutbox / AsyncTask / RuntimeConfig / Alert / DeadLetter / ArchiveManifest / ChArchiveOutbox
	if _, err = store.InsertMsgOutbox(ctx, InsertMsgOutboxParams{
		EventID:           eventID,
		StreamName:        "EVT_DOMAIN",
		Subject:           "evt.test",
		ContractDigest:    digest16,
		SchemaFingerprint: digest16,
		ContentType:       "application/x-protobuf",
		PayloadPB:         []byte("hello"),
	}); err != nil {
		t.Fatalf("InsertMsgOutbox failed: %v", err)
	}
	claimedOutbox, err := store.ClaimMsgOutboxBatch(ctx, "relay-1", []string{digest16}, 10)
	if err != nil || len(claimedOutbox) != 1 {
		t.Fatalf("ClaimMsgOutboxBatch len=%d err=%v", len(claimedOutbox), err)
	}
	if err = store.MarkMsgOutboxSent(ctx, eventID); err != nil {
		t.Fatalf("MarkMsgOutboxSent failed: %v", err)
	}
	if _, err = store.InsertAsyncTask(ctx, InsertAsyncTaskParams{
		TaskID:         taskID,
		Scope:          "backtest",
		IdempotencyKey: "task-" + suffix,
		PayloadSha256:  hash64,
		ContractDigest: digest16,
	}); err != nil {
		t.Fatalf("InsertAsyncTask failed: %v", err)
	}
	if _, err = store.UpdateAsyncTaskProgress(ctx, taskID, 50, "half"); err != nil {
		t.Fatalf("UpdateAsyncTaskProgress failed: %v", err)
	}
	if _, err = store.UpdateAsyncTaskTerminal(ctx, UpdateAsyncTaskTerminalParams{
		TaskID: taskID,
		Status: "succeeded",
	}); err != nil {
		t.Fatalf("UpdateAsyncTaskTerminal failed: %v", err)
	}
	if _, err = store.InsertRuntimeConfig(ctx, InsertRuntimeConfigParams{
		Namespace:    ns,
		ConfigDigest: hash64,
		ApplyMode:    "config_hot_reload",
		ValueJSON:    []byte(`{"k":1}`),
		IsActive:     false,
		Status:       "staged",
		Description:  "test",
		UpdatedBy:    "tester",
		Reason:       "unit test",
	}); err != nil {
		t.Fatalf("InsertRuntimeConfig failed: %v", err)
	}
	if _, err = store.ActivateHotRuntimeConfig(ctx, ns, hash64); err != nil {
		t.Fatalf("ActivateHotRuntimeConfig failed: %v", err)
	}
	al, err := store.UpsertAlertEvent(ctx, UpsertAlertEventParams{
		DedupKey:      dedupKey,
		Severity:      "P2",
		SourceService: "unit-test",
		Category:      "smoke",
		Title:         "smoke",
		Summary:       "smoke",
	})
	if err != nil {
		t.Fatalf("UpsertAlertEvent failed: %v", err)
	}
	if _, err = store.AckAlertEvent(ctx, al.ID, "admin"); err != nil {
		t.Fatalf("AckAlertEvent failed: %v", err)
	}
	if _, err = store.ResolveAlertEvent(ctx, dedupKey); err != nil {
		t.Fatalf("ResolveAlertEvent failed: %v", err)
	}
	dl, err := store.InsertDeadLetterEvent(ctx, InsertDeadLetterEventParams{
		EventID:           eventID,
		OriginalStream:    "EVT_DOMAIN",
		OriginalSubject:   "evt.test",
		ConsumerName:      "consumer-test",
		ContractDigest:    digest16,
		SchemaFingerprint: digest16,
		FailureReason:     "boom",
		DeliverCount:      3,
		PayloadPB:         []byte("bad"),
	})
	if err != nil {
		t.Fatalf("InsertDeadLetterEvent failed: %v", err)
	}
	dlID = dl.ID
	if _, err = store.MarkDeadLetterReplayed(ctx, dlID, "admin", "replayed"); err != nil {
		t.Fatalf("MarkDeadLetterReplayed failed: %v", err)
	}
	if _, err = store.InsertArchiveManifest(ctx, InsertArchiveManifestParams{
		ChDatabase:       "echelonfi",
		TableName:        dbTable,
		PartitionKey:     "202612",
		HivePath:         "s3://test/" + dbTable + ".parquet",
		FileSha256:       hash64,
		FileBytes:        1024,
		RowCountSource:   10,
		RowCountParquet:  10,
		CompressionCodec: "zstd",
		CompressionLevel: 3,
	}); err != nil {
		t.Fatalf("InsertArchiveManifest failed: %v", err)
	}
	if _, err = store.InsertChArchiveOutbox(ctx, InsertChArchiveOutboxParams{
		ChDatabase:   "echelonfi",
		TableName:    dbTable,
		PartitionKey: "202612",
		TargetURI:    "s3://test/" + dbTable,
		Compression:  "zstd",
	}); err != nil {
		t.Fatalf("InsertChArchiveOutbox failed: %v", err)
	}

	// Radar & Decision
	if _, err = store.InsertFilterRuleset(ctx, InsertFilterRulesetParams{
		RulesetHash: hash64,
		Name:        "test-rs-" + suffix,
		Description: "test",
		Status:      "draft",
	}); err != nil {
		t.Fatalf("InsertFilterRuleset failed: %v", err)
	}
	score := 88.5
	if _, err = store.UpsertWhale(ctx, UpsertWhaleParams{
		Address:         whaleAddr,
		Source:          "manual",
		Status:          "candidate",
		Tier:            "B",
		Score:           &score,
		AntiCheatStatus: "pending",
	}); err != nil {
		t.Fatalf("UpsertWhale failed: %v", err)
	}
	if _, err = store.UpsertTraderCandidate(ctx, UpsertTraderCandidateParams{
		Network:               "mainnet",
		Address:               whaleAddr,
		DiscoverySource:       "trades_slice_funnel",
		FirstSeenMs:           ts,
		LastSeenMs:            ts + 1000,
		StreamFillCount24h:    10,
		StreamNotionalUsd24h:  decimal.NewFromInt(50000),
		StreamMaxSingleNtlUsd: decimal.NewFromInt(10000),
		PriorityScore:         90,
		BackfillStatus:        "discovered",
	}); err != nil {
		t.Fatalf("UpsertTraderCandidate failed: %v", err)
	}
	if err = store.InsertCandidatePoolDailySnapshot(ctx, InsertCandidatePoolDailySnapshotParams{
		SnapshotDate:   time.Now().UTC(),
		Network:        "mainnet",
		Address:        whaleAddr,
		FirstSeenMs:    ts,
		BackfillStatus: "discovered",
		RulesetHash:    hash64,
	}); err != nil {
		t.Fatalf("InsertCandidatePoolDailySnapshot failed: %v", err)
	}
	affected, err := store.InsertPromptCacheDoNothing(ctx, InsertPromptCacheParams{
		PromptHash:    hash64,
		ModelName:     "gemini-decision-2",
		QuestionsHash: hash64,
		ResponseJSON:  []byte(`{"ok":true}`),
		LatencyMs:     12.3,
		CachedAt:      time.Now().UTC(),
	})
	if err != nil || affected != 1 {
		t.Fatalf("InsertPromptCacheDoNothing affected=%d err=%v", affected, err)
	}
	if err = store.RecordPromptCacheHit(ctx, hash64, "gemini-decision-2", hash64); err != nil {
		t.Fatalf("RecordPromptCacheHit failed: %v", err)
	}
	if _, err = store.InsertPromptSkill(ctx, InsertPromptSkillParams{
		SkillID:       skillID,
		SkillDigest:   digest16,
		Name:          "Test Skill",
		Category:      "trend",
		Status:        "draft",
		Priority:      100,
		PromptBlockEn: "follow clean trends",
		MaxTokens:     120,
	}); err != nil {
		t.Fatalf("InsertPromptSkill failed: %v", err)
	}

	// Backtest & Research
	job, err := store.InsertBacktestJobOrGet(ctx, InsertBacktestJobParams{
		UserID:         "tester-" + suffix,
		IdempotencyKey: "bt-" + suffix,
		Name:           "bt-smoke",
		Network:        "mainnet",
		DatasetSplit:   "validation",
		WindowStartMs:  ts,
		WindowEndMs:    ts + 3600_000,
	})
	if err != nil {
		t.Fatalf("InsertBacktestJobOrGet failed: %v", err)
	}
	jobID = job.ID
	if _, err = store.UpsertBacktestCheckpoint(ctx, UpsertBacktestCheckpointParams{
		JobID:           jobID,
		StateEpoch:      0,
		CursorTimeMs:    ts + 1000,
		CursorSignalID:  "sig-1",
		ProcessedEvents: 10,
	}); err != nil {
		t.Fatalf("UpsertBacktestCheckpoint failed: %v", err)
	}
	if _, err = store.InsertBacktestJobEvent(ctx, jobID, "progress", []byte(`{"pct":10}`)); err != nil {
		t.Fatalf("InsertBacktestJobEvent failed: %v", err)
	}
	evts, err := store.ListBacktestJobEventsAfter(ctx, jobID, 0, 10)
	if err != nil || len(evts) != 1 {
		t.Fatalf("ListBacktestJobEventsAfter len=%d err=%v", len(evts), err)
	}

	rnd, err := store.InsertExperimentRound(ctx, InsertExperimentRoundParams{
		RoundCode:      roundCode,
		ExperimentType: "decision_skills_tuning",
		DatasetSplit:   "validation",
		WindowStartMs:  ts,
		WindowEndMs:    ts + 3600_000,
		KoiRulesetHash: hash64,
		AssemblerHash:  digest16,
		QuestionsHash:  hash64,
		GitCommitSha:   sha40,
		Hypothesis:     "smoke test",
	})
	if err != nil {
		t.Fatalf("InsertExperimentRound failed: %v", err)
	}
	roundID = rnd.ID
	if _, err = store.InsertAgentRun(ctx, InsertAgentRunParams{
		RoundID:     roundID,
		AgentRole:   "researcher",
		ModelName:   "gemini",
		InputDigest: hash64,
		Verdict:     "pass",
		CostUsd:     decimal.RequireFromString("0.01"),
	}); err != nil {
		t.Fatalf("InsertAgentRun failed: %v", err)
	}
	prop, err := store.InsertProposal(ctx, InsertProposalParams{
		RoundID:              roundID,
		TargetService:        "decision-worker",
		ProposalType:         "decision_skills_change",
		Title:                "smoke proposal",
		TargetArtifactDigest: hash64,
		GitBranch:            "research/" + suffix,
		ReportMarkdown:       "# smoke",
	})
	if err != nil {
		t.Fatalf("InsertProposal failed: %v", err)
	}
	proposalID = prop.ID
	reviewer := "admin"
	if _, err = store.AdvanceProposalStatusCAS(ctx, AdvanceProposalStatusCASParams{
		ID:             proposalID,
		ExpectedStatus: "pending_review",
		TargetStatus:   "approved",
		ReviewedBy:     &reviewer,
	}); err != nil {
		t.Fatalf("AdvanceProposalStatusCAS failed: %v", err)
	}
	if _, err = store.InsertProposalEvent(ctx, proposalID, "pending_review", "approved", "admin", nil); err != nil {
		t.Fatalf("InsertProposalEvent failed: %v", err)
	}
	pEvts, err := store.ListProposalEvents(ctx, proposalID)
	if err != nil || len(pEvts) != 1 {
		t.Fatalf("ListProposalEvents len=%d err=%v", len(pEvts), err)
	}
}
