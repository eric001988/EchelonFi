//go:build integration

package integration

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"echelonfi/internal/model/mq"
)

// TestJetStreamDualConsumerDrain 验证真实 NATS JetStream 双 Pull Consumer 并发消费下
// 对旧消费者触发停拉并等待在途排空，断言零丢单、零重复、新消费者接管无缝连续。
func TestJetStreamDualConsumerDrain(t *testing.T) {
	natsURL := os.Getenv("NATS_URL")
	if natsURL == "" {
		natsURL = mq.DefaultURL
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	client, err := mq.Open(ctx, mq.Config{
		URL:            natsURL,
		Name:           "it-drain-test",
		ConnectTimeout: 3 * time.Second,
	})
	if err != nil {
		t.Fatalf("open nats jetstream %s: %v", natsURL, err)
	}
	defer client.Close()

	if err = client.EnsureStreams(ctx); err != nil {
		t.Fatalf("ensure streams: %v", err)
	}

	tag := itRandHex(t, 6)
	subject := "fast.it.drain." + tag
	durable := "it-drain-" + tag

	oldConsumer, err := client.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:            mq.StreamExecFast,
		Durable:           durable,
		FilterSubject:     subject,
		BatchSize:         4,
		FetchTimeout:      300 * time.Millisecond,
		AckWait:           5 * time.Second,
		HeartbeatInterval: 200 * time.Millisecond,
		MaxDeliver:        3,
	})
	if err != nil {
		t.Fatalf("create old pull consumer: %v", err)
	}
	newConsumer, err := client.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:            mq.StreamExecFast,
		Durable:           durable,
		FilterSubject:     subject,
		BatchSize:         4,
		FetchTimeout:      300 * time.Millisecond,
		AckWait:           5 * time.Second,
		HeartbeatInterval: 200 * time.Millisecond,
		MaxDeliver:        3,
	})
	if err != nil {
		t.Fatalf("create new pull consumer: %v", err)
	}

	const totalMsgs = 24
	for i := range totalMsgs {
		msgID := fmt.Sprintf("drain-%s-%03d", tag, i)
		payload := fmt.Sprintf(`{"seq":%d,"tag":"%s"}`, i, tag)
		if pubErr := client.Publish(ctx, subject, msgID, []byte(payload)); pubErr != nil {
			t.Fatalf("publish msg %d: %v", i, pubErr)
		}
	}

	var (
		mu          sync.Mutex
		seenCount   = make(map[string]int, totalMsgs)
		oldHandled  atomic.Int64
		newHandled  atomic.Int64
		firstInProg = make(chan struct{}, 1)
	)

	record := func(consumerTag string, id string) {
		mu.Lock()
		seenCount[id]++
		mu.Unlock()
		if consumerTag == "old" {
			oldHandled.Add(1)
		} else {
			newHandled.Add(1)
		}
	}

	oldFetchCtx, cancelOldFetch := context.WithCancel(ctx)
	oldDrainCtx, cancelOldDrain := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelOldDrain()

	oldDone := make(chan error, 1)
	go func() {
		oldDone <- oldConsumer.Run(oldFetchCtx, oldDrainCtx, func(_ context.Context, msg mq.Message) error {
			select {
			case firstInProg <- struct{}{}:
			default:
			}
			// 模拟在途处理耗时，检验 SIGTERM/停拉后仍完整等待在途 Ack。
			time.Sleep(120 * time.Millisecond)
			record("old", msg.ID())
			return nil
		})
	}()

	// 等待旧消费者开始处理首条消息后，立即模拟 SIGTERM（取消 fetchCtx 停拉，保留 drainCtx 排空）。
	select {
	case <-firstInProg:
	case <-time.After(5 * time.Second):
		cancelOldFetch()
		t.Fatal("timed out waiting for old consumer to receive first message")
	}
	cancelOldFetch()

	// 同时启动新消费者接管剩余未拉取消息。
	newFetchCtx, cancelNewFetch := context.WithCancel(ctx)
	newDrainCtx, cancelNewDrain := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelNewDrain()

	newDone := make(chan error, 1)
	go func() {
		newDone <- newConsumer.Run(newFetchCtx, newDrainCtx, func(_ context.Context, msg mq.Message) error {
			time.Sleep(20 * time.Millisecond)
			record("new", msg.ID())
			return nil
		})
	}()

	if drainErr := <-oldDone; drainErr != nil {
		cancelNewFetch()
		t.Fatalf("old consumer drain returned error: %v", drainErr)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(seenCount)
		mu.Unlock()
		if n >= totalMsgs {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	cancelNewFetch()
	if drainErr := <-newDone; drainErr != nil {
		t.Fatalf("new consumer drain returned error: %v", drainErr)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seenCount) != totalMsgs {
		t.Fatalf("expected %d unique messages processed, got %d (old=%d new=%d)",
			totalMsgs, len(seenCount), oldHandled.Load(), newHandled.Load())
	}
	for id, cnt := range seenCount {
		if cnt != 1 {
			t.Errorf("message %s processed %d times, want 1", id, cnt)
		}
	}
	if oldHandled.Load() == 0 || newHandled.Load() == 0 {
		t.Fatalf("expected both old and new consumers to handle messages, got old=%d new=%d",
			oldHandled.Load(), newHandled.Load())
	}
	t.Logf("drain handover verified: total=%d old_handled=%d new_handled=%d duplicates=0 lost=0",
		len(seenCount), oldHandled.Load(), newHandled.Load())
}

func itRandHex(t *testing.T, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return hex.EncodeToString(b)
}
