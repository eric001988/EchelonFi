//go:build integration

package outbox_relay_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/services/outbox-relay/internal/outbox_relay"
	"github.com/google/uuid"
)

type flakyMQPublisher struct {
	real       *mq.Client
	failBefore int32
	attempts   atomic.Int32
}

func (p *flakyMQPublisher) Publish(ctx context.Context, subject, msgID string, payload []byte) error {
	return p.PublishWithHeaders(ctx, subject, msgID, payload, nil)
}

func (p *flakyMQPublisher) PublishWithHeaders(ctx context.Context, subject, msgID string, payload []byte, headers map[string]string) error {
	if p.attempts.Add(1) <= p.failBefore {
		return errors.New("simulated nats disconnect before ack")
	}
	if err := p.real.PublishWithHeaders(ctx, subject, msgID, payload, headers); err != nil {
		return fmt.Errorf("real publish failed: %w", err)
	}
	return nil
}

type pgOutboxRelayStore struct {
	store *pg.Store
}

func (s *pgOutboxRelayStore) ClaimBatch(ctx context.Context, lockedBy string, contractDigests []string, limit int32) ([]outbox_relay.OutboxMessage, error) {
	rows, err := s.store.ClaimMsgOutboxBatch(ctx, lockedBy, contractDigests, limit)
	if err != nil {
		return nil, fmt.Errorf("claim batch: %w", err)
	}
	out := make([]outbox_relay.OutboxMessage, len(rows))
	for i := range rows {
		out[i] = outbox_relay.OutboxMessage{
			EventID:           rows[i].EventID,
			StreamName:        rows[i].StreamName,
			Subject:           rows[i].Subject,
			ContractDigest:    rows[i].ContractDigest,
			SchemaFingerprint: rows[i].SchemaFingerprint,
			ContentType:       rows[i].ContentType,
			HeadersJSON:       rows[i].HeadersJSON,
			PayloadPB:         rows[i].PayloadPB,
			Status:            rows[i].Status,
			Attempts:          rows[i].Attempts,
			NextRetryAt:       rows[i].NextRetryAt,
			LastError:         rows[i].LastError,
			CreatedAt:         rows[i].CreatedAt,
		}
	}
	return out, nil
}

func (s *pgOutboxRelayStore) MarkSent(ctx context.Context, eventID string) error {
	if err := s.store.MarkMsgOutboxSent(ctx, eventID); err != nil {
		return fmt.Errorf("mark sent: %w", err)
	}
	return nil
}

func (s *pgOutboxRelayStore) MarkRetry(ctx context.Context, eventID string, retryDelaySec int32, lastError string) error {
	if err := s.store.MarkMsgOutboxRetry(ctx, eventID, retryDelaySec, lastError); err != nil {
		return fmt.Errorf("mark retry: %w", err)
	}
	return nil
}

func (s *pgOutboxRelayStore) MarkDead(ctx context.Context, eventID, lastError string) error {
	if err := s.store.MarkMsgOutboxDead(ctx, eventID, lastError); err != nil {
		return fmt.Errorf("mark dead: %w", err)
	}
	return nil
}

// TestOutboxRelayReconnectAndDedup 验证发布故障 -> 重连恢复后 outbox-relay 幂等补发，
// 且重复投递相同 Nats-Msg-Id 时 JetStream 去重严格生效（零重复消费）。
func TestOutboxRelayReconnectAndDedup(t *testing.T) {
	dsn := os.Getenv("PG_DSN")
	if dsn == "" {
		dsn = pg.DefaultDSN
	}
	natsURL := os.Getenv("NATS_URL")
	if natsURL == "" {
		natsURL = mq.DefaultURL
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()

	store, err := pg.Open(ctx, pg.Config{DSN: dsn, MaxConns: 4, MinConns: 1, ConnectTimeout: 3 * time.Second})
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	defer store.Close()

	mqClient, err := mq.Open(ctx, mq.Config{URL: natsURL, Name: "it-outbox-test", ConnectTimeout: 3 * time.Second})
	if err != nil {
		t.Fatalf("open nats: %v", err)
	}
	defer mqClient.Close()
	if err = mqClient.EnsureStreams(ctx); err != nil {
		t.Fatalf("ensure streams: %v", err)
	}

	tag := itRandHex(t, 6)
	contractDigest := "it00" + tag
	subject := "evt.it.outbox." + tag
	eventID := uuid.NewString()
	payload := []byte(`{"event":"outbox_reconnect","tag":"` + tag + `"}`)

	if _, err = store.InsertMsgOutbox(ctx, pg.InsertMsgOutboxParams{
		EventID:           eventID,
		StreamName:        mq.StreamEvtDomain,
		Subject:           subject,
		ContractDigest:    contractDigest,
		SchemaFingerprint: "it-schema",
		ContentType:       "application/json",
		PayloadPB:         payload,
	}); err != nil {
		t.Fatalf("InsertMsgOutbox: %v", err)
	}

	// 1. 模拟首次发布失败（触发 Retry 退避）。
	flaky := &flakyMQPublisher{real: mqClient, failBefore: 1}
	cfg := outbox_relay.DefaultConfig()
	cfg.InstanceID = "it-relay-" + tag
	cfg.ContractDigests = []string{contractDigest}
	cfg.BatchSize = 10
	cfg.PollInterval = 150 * time.Millisecond
	cfg.BaseBackoff = 1 * time.Second
	cfg.MaxBackoff = 2 * time.Second

	worker, err := outbox_relay.New(cfg, outbox_relay.Deps{
		Store:     &pgOutboxRelayStore{store: store},
		Publisher: flaky,
	}, nil)
	if err != nil {
		t.Fatalf("new outbox_relay worker: %v", err)
	}

	if _, err = worker.ProcessOnce(ctx); err != nil {
		t.Fatalf("first ProcessOnce: %v", err)
	}
	if got := flaky.attempts.Load(); got != 1 {
		t.Fatalf("expected 1 failed publish attempt, got %d", got)
	}

	// 2. 等待最小退避窗口过后恢复发布并补发成功。
	time.Sleep(1200 * time.Millisecond)
	if _, err = worker.ProcessOnce(ctx); err != nil {
		t.Fatalf("second ProcessOnce after reconnect: %v", err)
	}
	if got := flaky.attempts.Load(); got != 2 {
		t.Fatalf("expected 2 publish attempts total (1 fail + 1 success), got %d", got)
	}

	// 3. 主动使用同一 Nats-Msg-Id 重复投递，验证 JetStream Duplicates 窗口去重严格生效。
	if err = mqClient.Publish(ctx, subject, eventID, payload); err != nil {
		t.Fatalf("duplicate publish with same Nats-Msg-Id: %v", err)
	}

	cons, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        mq.StreamEvtDomain,
		Durable:       "it-outbox-verify-" + tag,
		FilterSubject: subject,
		BatchSize:     10,
		FetchTimeout:  500 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("create verify consumer: %v", err)
	}
	msgs, err := cons.Fetch(ctx, 10)
	if err != nil {
		t.Fatalf("fetch verify messages: %v", err)
	}
	for _, m := range msgs {
		if ackErr := m.Ack(ctx); ackErr != nil {
			t.Errorf("ack msg: %v", ackErr)
		}
	}
	if len(msgs) != 1 {
		t.Fatalf("expected exactly 1 deduplicated message on %s, got %d", subject, len(msgs))
	}
	if msgs[0].ID() != eventID {
		t.Fatalf("expected msg id %s, got %s", eventID, msgs[0].ID())
	}
	t.Logf("outbox reconnect & dedup verified: event_id=%s attempts=%d received=%d",
		eventID, flaky.attempts.Load(), len(msgs))
}

func itRandHex(t *testing.T, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return hex.EncodeToString(b)
}
