//go:build integration

package integration

import (
	"context"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"echelonfi/internal/model/pg"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

// TestPositionEpochFencingAndPendingVerifyRecovery 验证真实 PG engine.position_epochs 与 engine.orders：
// 1. 并发开仓与平仓栅栏不变式：平仓推进 open_epoch 后，持有过期 observed_open_epoch 的开仓必被拒绝；
// 2. 过期 fence_token 续租/释放必拒；
// 3. 模拟 SIGKILL 留下 SUBMITTING / SUBMITTED_PENDING_VERIFY 订单后，接管对账可查出并并发 CAS 核销（仅一方成功）。
func TestPositionEpochFencingAndPendingVerifyRecovery(t *testing.T) {
	dsn := os.Getenv("PG_DSN")
	if dsn == "" {
		dsn = pg.DefaultDSN
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	store, err := pg.Open(ctx, pg.Config{
		DSN:            dsn,
		MaxConns:       8,
		MinConns:       2,
		ConnectTimeout: 3 * time.Second,
	})
	if err != nil {
		t.Fatalf("open postgres %s: %v", dsn, err)
	}
	defer store.Close()

	tag := itRandHex(t, 6)
	execNet := "testnet"
	acctAddr := "0x5000000000000000000000000000" + tag
	whaleAddr := "0x6000000000000000000000000000" + tag
	coin := "ETH"

	// 1. 准备唯一隔离账户与订阅/信号记录（满足外键约束）。
	user, err := store.CreateUser(ctx, pg.CreateUserParams{
		LoginAddress: "0x7000000000000000000000000000" + tag,
		Role:         "user",
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	acc, err := store.UpsertAccount(ctx, pg.UpsertAccountParams{
		UserID:          user.ID,
		AccountType:     "copy_isolated",
		Address:         acctAddr,
		DerivationIndex: 0,
		Network:         execNet,
	})
	if err != nil {
		t.Fatalf("UpsertAccount: %v", err)
	}
	sub, err := store.CreateSubscription(ctx, pg.CreateSubscriptionParams{
		UserID:               user.ID,
		CopyAccountID:        acc.ID,
		CopyAccountAddress:   acctAddr,
		WhaleAddress:         whaleAddr,
		SignalNetwork:        execNet,
		ExecutionNetwork:     execNet,
		CopyMode:             "fixed_amount",
		FixedMarginUsdc:      decimal.RequireFromString("50"),
		ProportionalRatio:    decimal.RequireFromString("0.1"),
		MaxLeverage:          5,
		MaxSingleMarginRatio: decimal.RequireFromString("0.2"),
		MaxOpenSlippageBps:   100,
		AntiKnifeFloorBps:    50,
		StopLossPct:          decimal.RequireFromString("0.05"),
		DailyMaxLossPct:      decimal.RequireFromString("0.1"),
		RiskPreference:       "balanced",
		ConfigDigest:         "it00" + tag,
	})
	if err != nil {
		t.Fatalf("CreateSubscription: %v", err)
	}
	sig, err := store.InsertSignalOnConflictDoNothing(ctx, pg.InsertSignalParams{
		SignalNetwork:  execNet,
		WhaleAddress:   whaleAddr,
		Coin:           coin,
		SourceTid:      time.Now().UnixMicro(),
		LegSeq:         0,
		SignalKind:     "open",
		Side:           "buy",
		WhalePx:        decimal.RequireFromString("3000"),
		WhaleSz:        decimal.RequireFromString("1"),
		ClosedPnlUsdc:  decimal.Zero,
		SignalTimeMs:   time.Now().UnixMilli(),
		IngestedAtMs:   time.Now().UnixMilli(),
		IngestSource:   "hl_ws_user_fills",
		DispatchLane:   "fast.copy.open",
		DispatchStatus: "queued",
		ContractDigest: "0000000000000000",
		OutboxEventID:  uuid.NewString(),
	})
	if err != nil {
		t.Fatalf("InsertSignal: %v", err)
	}

	// 2. 初始化资金栅栏并读取初始 open_epoch。
	epochRow, err := store.EnsurePositionEpochRow(ctx, execNet, acctAddr, coin)
	if err != nil {
		t.Fatalf("EnsurePositionEpochRow: %v", err)
	}
	observedEpoch := epochRow.OpenEpoch

	// 3. 紧急平仓抢占栅栏：推进 open_epoch 并递增 pending_risk_cnt。
	riskLease, err := store.AcquireRiskReducingFence(ctx, pg.AcquireRiskReducingFenceParams{
		ExecutionNetwork: execNet,
		AccountAddr:      acctAddr,
		Coin:             coin,
		LeaseOwner:       "engine-close",
		LeaseSecs:        10,
	})
	if err != nil {
		t.Fatalf("AcquireRiskReducingFence: %v", err)
	}
	if riskLease.OpenEpoch <= observedEpoch || riskLease.PendingRiskCnt != 1 {
		t.Fatalf("expected risk fence to advance open_epoch (>%d) and pending_risk_cnt=1, got epoch=%d risk=%d",
			observedEpoch, riskLease.OpenEpoch, riskLease.PendingRiskCnt)
	}

	// 4. 释放平仓租约后，使用过期 observedEpoch 的开仓抢占必须被拒绝！
	if _, err = store.ReleaseEpochLease(ctx, pg.ReleaseEpochLeaseParams{
		ExecutionNetwork:    execNet,
		AccountAddr:         acctAddr,
		Coin:                coin,
		LeaseOwner:          "engine-close",
		FenceToken:          riskLease.FenceToken,
		DecrementRiskAction: true,
	}); err != nil {
		t.Fatalf("ReleaseEpochLease risk: %v", err)
	}

	if _, staleOpenErr := store.AcquireOpenFenceIfFresh(ctx, pg.AcquireOpenFenceParams{
		ExecutionNetwork: execNet,
		AccountAddr:      acctAddr,
		Coin:             coin,
		LeaseOwner:       "engine-open-stale",
		ExpectedEpoch:    observedEpoch,
		LeaseSecs:        10,
	}); !pg.IsNotFound(staleOpenErr) {
		t.Fatalf("expected stale observed_open_epoch to be rejected (IsNotFound), got %v", staleOpenErr)
	}

	// 5. 使用最新 epoch 抢占开仓栅栏必须成功；过期 fence_token 续租/释放必拒。
	openLease, err := store.AcquireOpenFenceIfFresh(ctx, pg.AcquireOpenFenceParams{
		ExecutionNetwork: execNet,
		AccountAddr:      acctAddr,
		Coin:             coin,
		LeaseOwner:       "engine-open-fresh",
		ExpectedEpoch:    riskLease.OpenEpoch,
		LeaseSecs:        10,
	})
	if err != nil {
		t.Fatalf("AcquireOpenFenceIfFresh with fresh epoch: %v", err)
	}
	if _, renewErr := store.RenewEpochLease(ctx, pg.RenewEpochLeaseParams{
		ExecutionNetwork: execNet,
		AccountAddr:      acctAddr,
		Coin:             coin,
		LeaseOwner:       "engine-open-fresh",
		FenceToken:       openLease.FenceToken - 1,
		LeaseSecs:        10,
	}); !pg.IsNotFound(renewErr) {
		t.Fatalf("expected stale fence_token renew to be rejected, got %v", renewErr)
	}
	if _, relErr := store.ReleaseEpochLease(ctx, pg.ReleaseEpochLeaseParams{
		ExecutionNetwork:    execNet,
		AccountAddr:         acctAddr,
		Coin:                coin,
		LeaseOwner:          "engine-open-fresh",
		FenceToken:          openLease.FenceToken - 1,
		DecrementRiskAction: false,
	}); !pg.IsNotFound(relErr) {
		t.Fatalf("expected stale fence_token release to be rejected, got %v", relErr)
	}

	// 6. 模拟 SIGKILL 留下 SUBMITTING 订单（未释放租约，未写终态）。
	cloid := fmt.Sprintf("0x%020x%s", time.Now().UnixNano(), tag)
	if len(cloid) > 34 {
		cloid = cloid[:34]
	}
	order, err := store.InsertOrder(ctx, pg.InsertOrderParams{
		SubscriptionID:    sub.ID,
		SignalID:          sig.ID,
		ExecutionNetwork:  execNet,
		AccountAddr:       acctAddr,
		Coin:              coin,
		Leg:               "entry",
		LegSeq:            0,
		Side:              "buy",
		OrderType:         "ioc_limit",
		ReduceOnly:        false,
		Cloid:             cloid,
		ObservedOpenEpoch: &riskLease.OpenEpoch,
		LimitPx:           decimal.RequireFromString("3010"),
		RequestedSz:       decimal.RequireFromString("0.05"),
		Status:            "READY_TO_SUBMIT",
		ConfigDigest:      "it00" + tag,
	})
	if err != nil {
		t.Fatalf("InsertOrder: %v", err)
	}
	expMs := time.Now().Add(5 * time.Second).UnixMilli()
	ft := openLease.FenceToken
	if _, err = store.RecordOrderSubmitting(ctx, pg.RecordOrderSubmittingParams{
		ID:             order.ID,
		ExpectedStatus: "READY_TO_SUBMIT",
		FenceToken:     &ft,
		ExpiresAfterMs: &expMs,
	}); err != nil {
		t.Fatalf("RecordOrderSubmitting: %v", err)
	}

	// 接管扫描 pending_verify / SUBMITTING 订单。
	pending, err := store.ListPendingVerifyOrders(ctx, execNet, acctAddr, coin)
	if err != nil || len(pending) != 1 || pending[0].ID != order.ID {
		t.Fatalf("ListPendingVerifyOrders mismatch: len=%d err=%v", len(pending), err)
	}

	// 并发 CAS 推进终态，断言严格仅 1 个赢家。
	var winners, conflicts atomic.Int32
	var wg sync.WaitGroup
	filled := decimal.RequireFromString("0.05")
	avgPx := decimal.RequireFromString("3005")
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, casErr := store.AdvanceOrderStatusCAS(ctx, pg.AdvanceOrderCASParams{
				ID:             order.ID,
				ExpectedStatus: "SUBMITTING",
				TargetStatus:   "FILLED",
				FilledSz:       &filled,
				AvgFillPx:      &avgPx,
			})
			if casErr == nil {
				winners.Add(1)
			} else if pg.IsNotFound(casErr) {
				conflicts.Add(1)
			}
		}()
	}
	wg.Wait()
	if winners.Load() != 1 || conflicts.Load() != 5 {
		t.Fatalf("expected exactly 1 CAS winner and 5 conflicts, got winners=%d conflicts=%d",
			winners.Load(), conflicts.Load())
	}

	// 清理租约占用。
	if _, err = store.ReleaseEpochLease(ctx, pg.ReleaseEpochLeaseParams{
		ExecutionNetwork:    execNet,
		AccountAddr:         acctAddr,
		Coin:                coin,
		LeaseOwner:          "engine-open-fresh",
		FenceToken:          openLease.FenceToken,
		DecrementRiskAction: false,
	}); err != nil {
		t.Fatalf("cleanup ReleaseEpochLease: %v", err)
	}
	t.Logf("fencing & recovery verified: stale_epoch=rejected stale_fence=rejected pending_recovered=1 cas_winners=1 cas_conflicts=5")
}
