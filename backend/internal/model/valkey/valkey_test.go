package valkey

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"testing"
	"time"
)

func openTestClient(t *testing.T) *Client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cfg := LoadConfigFromEnv()
	client, err := Open(ctx, cfg)
	if err != nil {
		t.Skipf("valkey unavailable at %s: %v", cfg.Addr, err)
	}
	t.Cleanup(client.Close)
	return client
}

func randPrefix(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand.Read failed: %v", err)
	}
	return "test:" + hex.EncodeToString(b) + ":"
}

func TestDistributedLockOwnerIsolation(t *testing.T) {
	c := openTestClient(t)
	ctx := context.Background()
	key := randPrefix(t) + "lock"
	defer func() { _ = c.Delete(ctx, key) }()

	ok, err := c.TryLock(ctx, key, "owner-a", 5*time.Second)
	if err != nil || !ok {
		t.Fatalf("TryLock owner-a = (%v, %v), want (true, nil)", ok, err)
	}
	ok, err = c.TryLock(ctx, key, "owner-b", 5*time.Second)
	if err != nil || ok {
		t.Fatalf("TryLock owner-b = (%v, %v), want (false, nil)", ok, err)
	}
	renewed, err := c.Renew(ctx, key, "owner-b", 10*time.Second)
	if err != nil || renewed {
		t.Fatalf("Renew wrong owner = (%v, %v), want (false, nil)", renewed, err)
	}
	renewed, err = c.Renew(ctx, key, "owner-a", 10*time.Second)
	if err != nil || !renewed {
		t.Fatalf("Renew owner-a = (%v, %v), want (true, nil)", renewed, err)
	}
	if err = c.Unlock(ctx, key, "owner-b"); err != nil {
		t.Fatalf("Unlock wrong owner returned err: %v", err)
	}
	// owner-a 的锁仍应存在，owner-b 无法抢占。
	ok, err = c.TryLock(ctx, key, "owner-b", 5*time.Second)
	if err != nil || ok {
		t.Fatalf("lock deleted by wrong owner: (%v, %v)", ok, err)
	}
	if err = c.Unlock(ctx, key, "owner-a"); err != nil {
		t.Fatalf("Unlock owner-a failed: %v", err)
	}
	ok, err = c.TryLock(ctx, key, "owner-b", 5*time.Second)
	if err != nil || !ok {
		t.Fatalf("TryLock after unlock = (%v, %v), want (true, nil)", ok, err)
	}
}

func TestGeminiUTCQuotaCacheHitAndRefund(t *testing.T) {
	c := openTestClient(t)
	ctx := context.Background()
	userID := randPrefix(t) + "u1"
	now := time.Now().UTC()
	defer func() { _ = c.Delete(ctx, QuotaKey(userID, now)) }()

	// 命中缓存不扣减配额。
	res, err := c.ConsumeQuota(ctx, userID, now, 2, true)
	if err != nil || !res.Allowed || res.Used != 0 || res.Remaining != 2 {
		t.Fatalf("cache hit consume = (%+v, %v), want allowed used=0 remaining=2", res, err)
	}

	// 真实调用扣 1、扣 2、第 3 次拒绝。
	res, err = c.ConsumeQuota(ctx, userID, now, 2, false)
	if err != nil || !res.Allowed || res.Used != 1 || res.Remaining != 1 {
		t.Fatalf("first consume = (%+v, %v)", res, err)
	}
	res, err = c.ConsumeQuota(ctx, userID, now, 2, false)
	if err != nil || !res.Allowed || res.Used != 2 || res.Remaining != 0 {
		t.Fatalf("second consume = (%+v, %v)", res, err)
	}
	res, err = c.ConsumeQuota(ctx, userID, now, 2, false)
	if err != nil || res.Allowed || res.Remaining != 0 {
		t.Fatalf("third consume should deny = (%+v, %v)", res, err)
	}

	// 回退 1 次后应可重新放行。
	left, err := c.RefundQuota(ctx, userID, now)
	if err != nil || left != 1 {
		t.Fatalf("RefundQuota = (%d, %v), want (1, nil)", left, err)
	}
	res, err = c.ConsumeQuota(ctx, userID, now, 2, false)
	if err != nil || !res.Allowed || res.Used != 2 {
		t.Fatalf("consume after refund = (%+v, %v)", res, err)
	}
}

func TestAlertDedupRateLimitAndStreamTicket(t *testing.T) {
	c := openTestClient(t)
	ctx := context.Background()
	prefix := randPrefix(t)

	// 1. 告警防风暴去重。
	dedupKey := prefix + "disk_low"
	defer func() { _ = c.Delete(ctx, AlertDedupKey(dedupKey)) }()

	allow, err := c.AllowAlertDedup(ctx, dedupKey, 2*time.Second)
	if err != nil || !allow {
		t.Fatalf("first alert dedup = (%v, %v), want (true, nil)", allow, err)
	}
	allow, err = c.AllowAlertDedup(ctx, dedupKey, 2*time.Second)
	if err != nil || allow {
		t.Fatalf("second alert dedup = (%v, %v), want (false, nil)", allow, err)
	}

	// 2. 固定窗口限流器。
	bucket := prefix + "rl"
	defer func() { _ = c.Delete(ctx, bucket) }()

	for i := int64(1); i <= 2; i++ {
		ok, count, rlErr := c.AllowRateLimit(ctx, bucket, 2, 2*time.Second)
		if rlErr != nil || !ok || count != i {
			t.Fatalf("rate limit #%d = (%v, %d, %v)", i, ok, count, rlErr)
		}
	}
	ok, count, err := c.AllowRateLimit(ctx, bucket, 2, 2*time.Second)
	if err != nil || ok || count != 2 {
		t.Fatalf("rate limit #3 should deny = (%v, %d, %v)", ok, count, err)
	}

	// 3. 30s 一次性 WS StreamTicket 原子 GETDEL。
	payload := []byte(`{"user_id":"u1","topics":["task:1"]}`)
	ticket, expiresAt, err := c.IssueStreamTicket(ctx, payload, 0)
	if err != nil {
		t.Fatalf("IssueStreamTicket failed: %v", err)
	}
	defer func() { _ = c.Delete(ctx, StreamTicketKey(ticket)) }()
	if time.Until(expiresAt) <= 20*time.Second {
		t.Fatalf("expected ~30s TTL, got %v", time.Until(expiresAt))
	}

	got, err := c.ConsumeStreamTicket(ctx, ticket)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("first ConsumeStreamTicket = (%q, %v)", got, err)
	}
	if _, err = c.ConsumeStreamTicket(ctx, ticket); !errors.Is(err, ErrTicketNotFound) {
		t.Fatalf("second ConsumeStreamTicket err = %v, want ErrTicketNotFound", err)
	}
}

func TestTaskHeartbeatRoundtrip(t *testing.T) {
	c := openTestClient(t)
	ctx := context.Background()
	svc := "test-svc-" + randPrefix(t)
	total := int64(100)
	hb := TaskHeartbeat{
		Service:       svc,
		TaskKey:       "loop",
		State:         "running",
		CurrentBatch:  "batch-1",
		ProgressDone:  42,
		ProgressTotal: &total,
		RatePerMin:    12.5,
	}
	if err := c.SetTaskHeartbeat(ctx, hb, 30*time.Second); err != nil {
		t.Fatalf("SetTaskHeartbeat failed: %v", err)
	}
	defer func() { _ = c.Delete(ctx, taskHeartbeatPrefix+svc+":loop") }()

	list, err := c.ListTaskHeartbeats(ctx)
	if err != nil {
		t.Fatalf("ListTaskHeartbeats failed: %v", err)
	}
	var found bool
	for _, item := range list {
		if item.Service == svc && item.TaskKey == "loop" {
			found = true
			if item.ProgressDone != 42 || item.ProgressTotal == nil || *item.ProgressTotal != 100 || item.State != "running" {
				t.Fatalf("unexpected heartbeat: %+v", item)
			}
		}
	}
	if !found {
		t.Fatalf("expected heartbeat for %s in %+v", svc, list)
	}
}
