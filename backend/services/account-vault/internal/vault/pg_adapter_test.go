package vault

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"echelonfi/internal/model/pg"
	"github.com/shopspring/decimal"
)

func TestNewPGRepositoryNilStore(t *testing.T) {
	if _, err := NewPGRepository(nil); err == nil {
		t.Fatal("expected error for nil pg store")
	}
}

func TestDurationSecsCeil(t *testing.T) {
	cases := []struct {
		in   time.Duration
		want int32
	}{
		{0, 1},
		{-time.Second, 1},
		{200 * time.Millisecond, 1},
		{1500 * time.Millisecond, 2},
		{30 * time.Second, 30},
	}
	for _, tc := range cases {
		if got := durationSecsCeil(tc.in); got != tc.want {
			t.Errorf("durationSecsCeil(%s) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

func TestPGRepositoryLiveRoundTrip(t *testing.T) {
	dsn := os.Getenv("PG_DSN")
	if dsn == "" {
		dsn = pg.DefaultDSN
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	store, err := pg.Open(ctx, pg.Config{DSN: dsn, MaxConns: 4, MinConns: 1, ConnectTimeout: 2 * time.Second})
	if err != nil {
		t.Skipf("postgres unavailable for live vault adapter test: %v", err)
	}
	defer store.Close()

	repo, err := NewPGRepository(store)
	if err != nil {
		t.Fatalf("NewPGRepository: %v", err)
	}

	tag := randomHexSuffix(t, 6)
	now := time.Now().UTC().Truncate(time.Millisecond)
	loginAddr := fmt.Sprintf("0x1000000000000000000000000000%s", tag)
	accAddr := fmt.Sprintf("0x2000000000000000000000000000%s", tag)
	agent1Addr := fmt.Sprintf("0x3000000000000000000000000000%s", tag)
	agent2Addr := fmt.Sprintf("0x4000000000000000000000000000%s", tag)

	// SIWE nonce 写入与一次性核销。
	nonceVal := "n-" + tag
	if err = repo.CreateSiweNonce(ctx, SiweNonce{
		Nonce:     nonceVal,
		Address:   loginAddr,
		ChainID:   42161,
		ExpiresAt: now.Add(5 * time.Minute),
		CreatedAt: now,
	}); err != nil {
		t.Fatalf("CreateSiweNonce: %v", err)
	}
	consumed, err := repo.ConsumeSiweNonce(ctx, nonceVal, loginAddr, now)
	if err != nil || consumed == nil || consumed.ConsumedAt == nil {
		t.Fatalf("ConsumeSiweNonce failed: consumed=%+v err=%v", consumed, err)
	}
	if _, err = repo.ConsumeSiweNonce(ctx, nonceVal, loginAddr, now); !errors.Is(err, ErrNonceInvalid) {
		t.Fatalf("expected ErrNonceInvalid on replay, got %v", err)
	}

	// User 与 Account 写入与查询。
	user, err := repo.GetOrCreateUserByAddress(ctx, loginAddr, "privy-"+tag, now)
	if err != nil {
		t.Fatalf("GetOrCreateUserByAddress: %v", err)
	}
	fetchedUser, err := repo.GetUserByID(ctx, user.ID)
	if err != nil || fetchedUser.LoginAddress != loginAddr {
		t.Fatalf("GetUserByID mismatch: %+v err=%v", fetchedUser, err)
	}
	acc, created, err := repo.UpsertAccount(ctx, Account{
		UserID:          user.ID,
		AccountType:     AccountTypeCopyIsolated,
		Address:         accAddr,
		DerivationIndex: 0,
		Network:         NetworkTestnet,
		Status:          AccountStatusActive,
	})
	if err != nil || !created {
		t.Fatalf("UpsertAccount create failed: created=%v err=%v", created, err)
	}
	gotAcc, err := repo.GetAccountByID(ctx, acc.ID)
	if err != nil || gotAcc.Address != accAddr {
		t.Fatalf("GetAccountByID mismatch: %+v err=%v", gotAcc, err)
	}
	nextIdx, err := repo.NextIsolatedDerivationIndex(ctx, user.ID, NetworkTestnet)
	if err != nil || nextIdx != 1 {
		t.Fatalf("NextIsolatedDerivationIndex = %d, err=%v, want 1", nextIdx, err)
	}

	// 幂等划转与结果更新。
	tr, isNew, err := repo.CreateOrGetTransfer(ctx, Transfer{
		UserID:         user.ID,
		IdempotencyKey: "idem-" + tag,
		TransferType:   TransferTypeInternal,
		FromAddress:    loginAddr,
		ToAddress:      accAddr,
		AmountUSDC:     decimal.RequireFromString("12.50"),
		Network:        NetworkTestnet,
		Status:         TransferStatusPend,
	})
	if err != nil || !isNew {
		t.Fatalf("CreateOrGetTransfer new failed: isNew=%v err=%v", isNew, err)
	}
	trReplay, isNewReplay, err := repo.CreateOrGetTransfer(ctx, Transfer{
		UserID:         user.ID,
		IdempotencyKey: "idem-" + tag,
		TransferType:   TransferTypeInternal,
		FromAddress:    loginAddr,
		ToAddress:      accAddr,
		AmountUSDC:     decimal.RequireFromString("12.50"),
		Network:        NetworkTestnet,
		Status:         TransferStatusPend,
	})
	if err != nil || isNewReplay || trReplay.ID != tr.ID {
		t.Fatalf("CreateOrGetTransfer replay mismatch: id=%s/%s isNew=%v err=%v", trReplay.ID, tr.ID, isNewReplay, err)
	}
	if err = repo.UpdateTransferResult(ctx, tr.ID, TransferStatusSubmit, "0xtx-"+tag, "", now.Add(time.Second)); err != nil {
		t.Fatalf("UpdateTransferResult: %v", err)
	}

	// 初始 AgentKey 与续签租约全状态机 + fence_token 防护。
	k1, err := repo.InsertInitialAgentKey(ctx, AgentKey{
		AccountID:           acc.ID,
		AccountAddress:      accAddr,
		Network:             NetworkTestnet,
		AgentAddress:        agent1Addr,
		AgentName:           "agent-1",
		KeyID:               "agent-default",
		EncryptedPrivateKey: "aes256gcm:agent-default:test:cipher1",
		ValidUntil:          now.Add(24 * time.Hour),
		FenceToken:          1,
	})
	if err != nil {
		t.Fatalf("InsertInitialAgentKey: %v", err)
	}
	active, err := repo.GetActiveAgentKey(ctx, acc.ID, NetworkTestnet)
	if err != nil || active.ID != k1.ID {
		t.Fatalf("GetActiveAgentKey mismatch: %+v err=%v", active, err)
	}

	lease, acquired, err := repo.AcquireRenewLease(ctx, acc.ID, NetworkTestnet, "owner-a", now, now.Add(30*time.Second))
	if err != nil || !acquired {
		t.Fatalf("AcquireRenewLease failed: acquired=%v err=%v", acquired, err)
	}
	if _, busy, bErr := repo.AcquireRenewLease(ctx, acc.ID, NetworkTestnet, "owner-b", now, now.Add(30*time.Second)); bErr != nil || busy {
		t.Fatalf("expected busy lease for owner-b, got busy=%v err=%v", busy, bErr)
	}
	if err = repo.RenewLeaseHeartbeat(ctx, acc.ID, "owner-a", lease.FenceToken, now.Add(60*time.Second)); err != nil {
		t.Fatalf("RenewLeaseHeartbeat: %v", err)
	}
	if err = repo.RenewLeaseHeartbeat(ctx, acc.ID, "owner-a", lease.FenceToken-1, now.Add(60*time.Second)); !errors.Is(err, ErrStaleFence) {
		t.Fatalf("expected ErrStaleFence on stale heartbeat, got %v", err)
	}
	if _, err = repo.SaveStagedRenew(ctx, SaveStagedRenewParams{
		AccountID:           acc.ID,
		Network:             NetworkTestnet,
		LeaseOwner:          "owner-a",
		FenceToken:          lease.FenceToken,
		IdempotencyKey:      "renew-" + tag,
		PendingAgentAddress: agent2Addr,
		PendingAgentName:    "agent-2",
		PendingKeyID:        "agent-default",
		PendingCiphertext:   "aes256gcm:agent-default:test:cipher2",
		PendingValidUntil:   now.Add(30 * 24 * time.Hour),
		Now:                 now,
	}); err != nil {
		t.Fatalf("SaveStagedRenew: %v", err)
	}
	if err = repo.UpdateRenewPhase(ctx, acc.ID, "owner-a", lease.FenceToken, RenewPhaseApproving, now); err != nil {
		t.Fatalf("UpdateRenewPhase: %v", err)
	}
	gotLease, err := repo.GetRenewLease(ctx, acc.ID)
	if err != nil || gotLease.Phase != RenewPhaseApproving {
		t.Fatalf("GetRenewLease mismatch: %+v err=%v", gotLease, err)
	}
	k2, err := repo.ReplaceActiveAgent(ctx, ReplaceActiveAgentParams{
		AccountID:           acc.ID,
		AccountAddress:      accAddr,
		Network:             NetworkTestnet,
		LeaseOwner:          "owner-a",
		FenceToken:          lease.FenceToken,
		NewAgentAddress:     agent2Addr,
		NewAgentName:        "agent-2",
		NewKeyID:            "agent-default",
		NewEncryptedPrivKey: "aes256gcm:agent-default:test:cipher2",
		NewValidUntil:       now.Add(30 * 24 * time.Hour),
		Now:                 now,
	})
	if err != nil || k2.RotatedFromID != k1.ID {
		t.Fatalf("ReplaceActiveAgent mismatch: k2=%+v err=%v", k2, err)
	}

	// MarkRenewFailed 校验：重新抢占后以失败释放。
	lease2, acq2, err := repo.AcquireRenewLease(ctx, acc.ID, NetworkTestnet, "owner-c", now, now.Add(30*time.Second))
	if err != nil || !acq2 {
		t.Fatalf("AcquireRenewLease 2 failed: acq=%v err=%v", acq2, err)
	}
	if err = repo.MarkRenewFailed(ctx, acc.ID, "owner-c", lease2.FenceToken, 1, now.Add(time.Minute), "simulated err", false, now); err != nil {
		t.Fatalf("MarkRenewFailed: %v", err)
	}
	gotLease2, err := repo.GetRenewLease(ctx, acc.ID)
	if err != nil || gotLease2.Phase != RenewPhaseFailed {
		t.Fatalf("expected failed phase, got %+v err=%v", gotLease2, err)
	}
}

func randomHexSuffix(t *testing.T, n int) string {
	t.Helper()
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return hex.EncodeToString(buf)
}
