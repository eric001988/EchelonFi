package mq

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

func openTestClient(t *testing.T) *Client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cfg := LoadConfigFromEnv()
	client, err := Open(ctx, cfg)
	if err != nil {
		t.Skipf("nats unavailable at %s: %v", cfg.URL, err)
	}
	t.Cleanup(client.Close)
	return client
}

func randSuffix(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand.Read failed: %v", err)
	}
	return hex.EncodeToString(b)
}

func TestEnsureStreamsIdempotentAndConfigExact(t *testing.T) {
	c := openTestClient(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 连续调用两次验证幂等性。
	if err := c.EnsureStreams(ctx); err != nil {
		t.Fatalf("first EnsureStreams failed: %v", err)
	}
	if err := c.EnsureStreams(ctx); err != nil {
		t.Fatalf("second EnsureStreams failed: %v", err)
	}

	for _, want := range DefaultStreams() {
		stream, err := c.js.Stream(ctx, want.Name)
		if err != nil {
			t.Fatalf("get stream %s failed: %v", want.Name, err)
		}
		info, err := stream.Info(ctx)
		if err != nil {
			t.Fatalf("stream info %s failed: %v", want.Name, err)
		}
		got := info.Config
		if got.Retention != want.Retention || got.Storage != want.Storage || got.Discard != want.Discard {
			t.Fatalf("stream %s policy mismatch: got (%v,%v,%v), want (%v,%v,%v)",
				want.Name, got.Retention, got.Storage, got.Discard, want.Retention, want.Storage, want.Discard)
		}
		if got.MaxAge != want.MaxAge || got.MaxBytes != want.MaxBytes || got.Duplicates != want.Duplicates {
			t.Fatalf("stream %s limits mismatch: got (%v,%d,%v), want (%v,%d,%v)",
				want.Name, got.MaxAge, got.MaxBytes, got.Duplicates, want.MaxAge, want.MaxBytes, want.Duplicates)
		}
	}
}

func TestPublishDedupAndDualContextDrainZeroLoss(t *testing.T) {
	c := openTestClient(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	if err := c.EnsureStreams(ctx); err != nil {
		t.Fatalf("EnsureStreams failed: %v", err)
	}

	suffix := randSuffix(t)
	subject := "cmd.test.drain." + suffix
	durable := "test_drain_" + suffix
	msgID := "msg-" + suffix
	payload := []byte("drain-safe-payload")

	cons, err := c.NewPullConsumer(ctx, ConsumerConfig{
		Stream:            StreamCmdWork,
		Durable:           durable,
		FilterSubject:     subject,
		MaxDeliver:        3,
		AckWait:           300 * time.Millisecond,
		HeartbeatInterval: 80 * time.Millisecond,
		FetchTimeout:      150 * time.Millisecond,
		BatchSize:         4,
	})
	if err != nil {
		t.Fatalf("NewPullConsumer failed: %v", err)
	}
	defer func() {
		_ = c.js.DeleteConsumer(context.Background(), StreamCmdWork, durable)
	}()

	// 缺失 Nats-Msg-Id 应立即拒绝。
	if err = c.Publish(ctx, subject, "", payload); !errors.Is(err, ErrEmptyMessageID) {
		t.Fatalf("empty msgID err = %v, want ErrEmptyMessageID", err)
	}

	// 同 Nats-Msg-Id 连续发布两次，JetStream 应去重为 1 条。
	if err = c.Publish(ctx, subject, msgID, payload); err != nil {
		t.Fatalf("first publish failed: %v", err)
	}
	if err = c.Publish(ctx, subject, msgID, payload); err != nil {
		t.Fatalf("second publish failed: %v", err)
	}

	fetchCtx, stopFetch := context.WithCancel(ctx)
	drainCtx, stopDrain := context.WithTimeout(ctx, 5*time.Second)
	defer stopDrain()

	var processed atomic.Int64
	started := make(chan struct{})
	runDone := make(chan error, 1)

	go func() {
		runDone <- cons.Run(fetchCtx, drainCtx, func(_ context.Context, msg Message) error {
			if !bytes.Equal(msg.Payload(), payload) {
				t.Errorf("payload = %q, want %q", msg.Payload(), payload)
			}
			if msg.ID() != msgID {
				t.Errorf("msgID = %q, want %q", msg.ID(), msgID)
			}
			close(started)
			// 超过 AckWait 以验证 InProgress 心跳续期，同时测试 fetchCtx 取消后仍零丢单完成 Ack。
			time.Sleep(450 * time.Millisecond)
			processed.Add(1)
			return nil
		})
	}()

	<-started
	stopFetch()

	if runErr := <-runDone; runErr != nil {
		t.Fatalf("Run drain failed: %v", runErr)
	}
	if got := processed.Load(); got != 1 {
		t.Fatalf("processed count = %d, want 1", got)
	}
}

func TestConsumerRoutesToDLQAfterMaxDeliver(t *testing.T) {
	c := openTestClient(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	if err := c.EnsureStreams(ctx); err != nil {
		t.Fatalf("EnsureStreams failed: %v", err)
	}

	suffix := randSuffix(t)
	subject := "cmd.test.dlq." + suffix
	dlqSubject := DefaultDLQPrefix + subject
	durable := "test_dlq_" + suffix
	dlqDurable := "test_dlq_reader_" + suffix
	msgID := "dlq-msg-" + suffix
	payload := []byte("poison-payload")

	cons, err := c.NewPullConsumer(ctx, ConsumerConfig{
		Stream:        StreamCmdWork,
		Durable:       durable,
		FilterSubject: subject,
		MaxDeliver:    2,
		AckWait:       2 * time.Second,
		FetchTimeout:  200 * time.Millisecond,
		BatchSize:     4,
	})
	if err != nil {
		t.Fatalf("NewPullConsumer failed: %v", err)
	}
	dlqCons, err := c.NewPullConsumer(ctx, ConsumerConfig{
		Stream:        StreamDLQEvents,
		Durable:       dlqDurable,
		FilterSubject: dlqSubject,
		FetchTimeout:  500 * time.Millisecond,
		BatchSize:     4,
	})
	if err != nil {
		t.Fatalf("NewPullConsumer dlq failed: %v", err)
	}
	defer func() {
		_ = c.js.DeleteConsumer(context.Background(), StreamCmdWork, durable)
		_ = c.js.DeleteConsumer(context.Background(), StreamDLQEvents, dlqDurable)
		if s, sErr := c.js.Stream(context.Background(), StreamDLQEvents); sErr == nil {
			_ = s.Purge(context.Background(), jetstream.WithPurgeSubject(dlqSubject))
		}
	}()

	if err = c.Publish(ctx, subject, msgID, payload); err != nil {
		t.Fatalf("publish failed: %v", err)
	}

	var attempts atomic.Int64
	fetchCtx, stopFetch := context.WithTimeout(ctx, 4*time.Second)
	defer stopFetch()

	go func() {
		_ = cons.Run(fetchCtx, ctx, func(_ context.Context, _ Message) error {
			if attempts.Add(1) >= 2 {
				stopFetch()
			}
			return errors.New("permanent failure")
		})
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		msgs, fetchErr := dlqCons.Fetch(ctx, 1)
		if fetchErr != nil {
			t.Fatalf("dlq fetch failed: %v", fetchErr)
		}
		if len(msgs) == 1 {
			if !bytes.Equal(msgs[0].Payload(), payload) {
				t.Fatalf("dlq payload = %q, want %q", msgs[0].Payload(), payload)
			}
			if ackErr := msgs[0].Ack(ctx); ackErr != nil {
				t.Fatalf("dlq ack failed: %v", ackErr)
			}
			if got := attempts.Load(); got != 2 {
				t.Fatalf("attempts = %d, want 2", got)
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for message on %s (attempts=%d)", dlqSubject, attempts.Load())
}
