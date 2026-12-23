package outbox_relay

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/internal/model/envelope"
	"google.golang.org/protobuf/encoding/protowire"
)

type fakeStore struct {
	mu      sync.Mutex
	pending []OutboxMessage
	sent    []string
	retried []retryRecord
	dead    []deadRecord
	claimCh chan struct{}
}

type retryRecord struct {
	eventID  string
	delaySec int32
	lastErr  string
}

type deadRecord struct {
	eventID string
	lastErr string
}

func (s *fakeStore) ClaimBatch(_ context.Context, _ string, _ []string, limit int32) ([]OutboxMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.claimCh != nil {
		select {
		case s.claimCh <- struct{}{}:
		default:
		}
	}
	if len(s.pending) == 0 {
		return nil, nil
	}
	n := min(int(limit), len(s.pending))
	batch := make([]OutboxMessage, n)
	copy(batch, s.pending[:n])
	s.pending = s.pending[n:]
	return batch, nil
}

func (s *fakeStore) MarkSent(_ context.Context, eventID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, eventID)
	return nil
}

func (s *fakeStore) MarkRetry(_ context.Context, eventID string, retryDelaySec int32, lastError string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.retried = append(s.retried, retryRecord{eventID: eventID, delaySec: retryDelaySec, lastErr: lastError})
	return nil
}

func (s *fakeStore) MarkDead(_ context.Context, eventID string, lastError string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dead = append(s.dead, deadRecord{eventID: eventID, lastErr: lastError})
	return nil
}

type publishedMsg struct {
	subject string
	msgID   string
	payload []byte
	headers map[string]string
}

type fakePublisher struct {
	mu      sync.Mutex
	msgs    []publishedMsg
	failFor map[string]error
	blockCh chan struct{}
}

func (p *fakePublisher) Publish(ctx context.Context, subject, msgID string, payload []byte) error {
	return p.PublishWithHeaders(ctx, subject, msgID, payload, nil)
}

func (p *fakePublisher) PublishWithHeaders(ctx context.Context, subject, msgID string, payload []byte, headers map[string]string) error {
	if p.blockCh != nil {
		select {
		case <-p.blockCh:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err, ok := p.failFor[subject]; ok && err != nil {
		return err
	}
	h := make(map[string]string, len(headers))
	for k, v := range headers {
		h[k] = v
	}
	cp := make([]byte, len(payload))
	copy(cp, payload)
	p.msgs = append(p.msgs, publishedMsg{
		subject: subject,
		msgID:   msgID,
		payload: cp,
		headers: h,
	})
	return nil
}

func testLogger() *slog.Logger {
	return slog.New(slog.DiscardHandler)
}

func TestComputeBackoff(t *testing.T) {
	cases := []struct {
		attempt int32
		want    time.Duration
	}{
		{attempt: 0, want: 2 * time.Second},
		{attempt: 1, want: 2 * time.Second},
		{attempt: 2, want: 4 * time.Second},
		{attempt: 3, want: 8 * time.Second},
		{attempt: 4, want: 16 * time.Second},
		{attempt: 5, want: 32 * time.Second},
		{attempt: 6, want: 60 * time.Second},
		{attempt: 20, want: 60 * time.Second},
	}
	for _, tc := range cases {
		got := ComputeBackoff(tc.attempt, 2*time.Second, 60*time.Second)
		if got != tc.want {
			t.Fatalf("attempt=%d: want %s, got %s", tc.attempt, tc.want, got)
		}
	}
}

func TestWorker_PublishSuccessPreservesUnknownFields(t *testing.T) {
	rawEnv := &internalpb.MessageEnvelope{
		MessageId:         "00000000-0000-0000-0000-000000000001",
		ContentType:       "application/x-protobuf",
		SchemaFingerprint: "0123456789abcdef",
		Payload:           []byte("hello-whale"),
	}
	baseBytes, err := envelope.Marshal(rawEnv)
	if err != nil {
		t.Fatalf("marshal envelope: %v", err)
	}
	// 追加未来未知字段（field 99），验证中继器严禁 DiscardUnknown 截断回写。
	var withUnknown []byte
	withUnknown = append(withUnknown, baseBytes...)
	withUnknown = protowire.AppendTag(withUnknown, 99, protowire.BytesType)
	withUnknown = protowire.AppendString(withUnknown, "future-ext")

	store := &fakeStore{
		pending: []OutboxMessage{
			{
				EventID:           "00000000-0000-0000-0000-000000000001",
				StreamName:        "EXEC_FAST",
				Subject:           "fast.copy.open",
				ContractDigest:    "abcdef0123456789",
				SchemaFingerprint: "0123456789abcdef",
				ContentType:       "application/x-protobuf",
				HeadersJSON:       []byte(`{"X-Trace-Id":"tr-1"}`),
				PayloadPB:         withUnknown,
				Attempts:          1,
			},
		},
	}
	pub := &fakePublisher{}
	w, err := New(DefaultConfig(), Deps{Store: store, Publisher: pub}, testLogger())
	if err != nil {
		t.Fatalf("new worker: %v", err)
	}

	processed, err := w.ProcessOnce(context.Background())
	if err != nil {
		t.Fatalf("ProcessOnce failed: %v", err)
	}
	if processed != 1 {
		t.Fatalf("expected processed=1, got %d", processed)
	}
	if len(store.sent) != 1 || store.sent[0] != "00000000-0000-0000-0000-000000000001" {
		t.Fatalf("unexpected sent ids: %v", store.sent)
	}
	if len(pub.msgs) != 1 {
		t.Fatalf("expected 1 published msg, got %d", len(pub.msgs))
	}
	gotMsg := pub.msgs[0]
	if gotMsg.msgID != "00000000-0000-0000-0000-000000000001" {
		t.Fatalf("expected Nats-Msg-Id equal event_id, got %s", gotMsg.msgID)
	}
	if gotMsg.headers["X-Trace-Id"] != "tr-1" {
		t.Fatalf("expected custom header preserved, got %v", gotMsg.headers)
	}
	decoded, err := envelope.Unmarshal(gotMsg.payload)
	if err != nil {
		t.Fatalf("unmarshal forwarded payload: %v", err)
	}
	if !envelope.HasUnknownFields(decoded) {
		t.Fatalf("expected unknown fields preserved intact after relay")
	}
	if w.metrics.UnknownFields.Load() != 1 {
		t.Fatalf("expected unknown fields metric=1, got %d", w.metrics.UnknownFields.Load())
	}
}

func TestWorker_RetryBackoffAndDLQ(t *testing.T) {
	pubErr := errors.New("jetstream unavailable")
	store := &fakeStore{
		pending: []OutboxMessage{
			{
				EventID:    "evt-retry-1",
				StreamName: "CMD_WORK",
				Subject:    "cmd.radar.rescore",
				PayloadPB:  []byte("p1"),
				Attempts:   1,
			},
			{
				EventID:    "evt-retry-2",
				StreamName: "CMD_WORK",
				Subject:    "cmd.radar.rescore",
				PayloadPB:  []byte("p2"),
				Attempts:   3,
			},
			{
				EventID:           "evt-dead-1",
				StreamName:        "EXEC_FAST",
				Subject:           "fast.copy.urgent",
				ContractDigest:    "1111222233334444",
				SchemaFingerprint: "5555666677778888",
				PayloadPB:         []byte("urgent-payload"),
				Attempts:          5,
			},
		},
	}
	pub := &fakePublisher{
		failFor: map[string]error{
			"cmd.radar.rescore": pubErr,
			"fast.copy.urgent":  pubErr,
		},
	}
	cfg := DefaultConfig()
	cfg.BaseBackoff = 2 * time.Second
	cfg.MaxBackoff = 60 * time.Second
	cfg.MaxAttempts = 5

	w, err := New(cfg, Deps{Store: store, Publisher: pub}, testLogger())
	if err != nil {
		t.Fatalf("new worker: %v", err)
	}

	if _, err = w.ProcessOnce(context.Background()); err != nil {
		t.Fatalf("ProcessOnce failed: %v", err)
	}
	if len(store.retried) != 2 {
		t.Fatalf("expected 2 retried rows, got %d", len(store.retried))
	}
	if store.retried[0].delaySec != 2 || store.retried[1].delaySec != 8 {
		t.Fatalf("unexpected exponential backoff delays: %+v", store.retried)
	}
	if len(store.dead) != 1 || store.dead[0].eventID != "evt-dead-1" {
		t.Fatalf("expected 1 dead row, got %+v", store.dead)
	}
	if len(pub.msgs) != 1 || pub.msgs[0].subject != "dlq.fast.copy.urgent" {
		t.Fatalf("expected dlq message published, got %+v", pub.msgs)
	}
	if pub.msgs[0].msgID != "dlq:evt-dead-1:5" {
		t.Fatalf("unexpected dlq msg id: %s", pub.msgs[0].msgID)
	}
	if pub.msgs[0].headers[headerOriginalSubject] != "fast.copy.urgent" {
		t.Fatalf("missing original subject header: %+v", pub.msgs[0].headers)
	}
}

func TestWorker_DualContextDrain(t *testing.T) {
	blockCh := make(chan struct{})
	claimCh := make(chan struct{}, 2)
	store := &fakeStore{
		pending: []OutboxMessage{
			{EventID: "evt-drain-1", StreamName: "EVT_DOMAIN", Subject: "evt.whale.fill", PayloadPB: []byte("d1"), Attempts: 1},
		},
		claimCh: claimCh,
	}
	pub := &fakePublisher{blockCh: blockCh}
	cfg := DefaultConfig()
	cfg.PollInterval = 50 * time.Millisecond
	cfg.DrainTimeout = 2 * time.Second

	w, err := New(cfg, Deps{Store: store, Publisher: pub}, testLogger())
	if err != nil {
		t.Fatalf("new worker: %v", err)
	}

	fetchCtx, cancelFetch := context.WithCancel(context.Background())
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelDrain()

	done := make(chan error, 1)
	go func() {
		done <- w.RunWithDrain(fetchCtx, drainCtx)
	}()

	<-claimCh
	// 立即取消 fetchCtx 停拉，但保持 drainCtx 有效，验证在途消息能完成发布并 MarkSent。
	cancelFetch()
	time.Sleep(20 * time.Millisecond)
	close(blockCh)

	if runErr := <-done; runErr != nil {
		t.Fatalf("RunWithDrain failed: %v", runErr)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.sent) != 1 || store.sent[0] != "evt-drain-1" {
		t.Fatalf("expected in-flight message marked sent during drain, got %v", store.sent)
	}
}

func TestWorker_BatchBudgetReleasesRemainingMessages(t *testing.T) {
	now := time.Unix(1700000000, 0)
	var mu sync.Mutex
	calls := 0
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		calls++
		// calls=1 计算 deadline 返回 now；i=0 跳过检查发送 evt-1；i=1(calls=2) 推进 25s 触发释放。
		if calls >= 2 {
			return now.Add(25 * time.Second)
		}
		return now
	}
	store := &fakeStore{
		pending: []OutboxMessage{
			{EventID: "evt-1", StreamName: "EVT_DOMAIN", Subject: "evt.a", PayloadPB: []byte("1"), Attempts: 1},
			{EventID: "evt-2", StreamName: "EVT_DOMAIN", Subject: "evt.b", PayloadPB: []byte("2"), Attempts: 1},
		},
	}
	pub := &fakePublisher{}
	w, err := New(DefaultConfig(), Deps{Store: store, Publisher: pub, Clock: clock}, testLogger())
	if err != nil {
		t.Fatalf("new worker: %v", err)
	}
	if _, err = w.ProcessOnce(context.Background()); err != nil {
		t.Fatalf("ProcessOnce failed: %v", err)
	}
	if len(store.sent) != 1 || store.sent[0] != "evt-1" {
		t.Fatalf("expected evt-1 sent, got %v", store.sent)
	}
	if len(store.retried) != 1 || store.retried[0].eventID != "evt-2" {
		t.Fatalf("expected evt-2 released via MarkRetry, got %+v", store.retried)
	}
}

func TestRunWorkerHealthyPastDrainTimeout(t *testing.T) {
	store := &fakeStore{}
	pub := &fakePublisher{}
	cfg := DefaultConfig()
	cfg.PollInterval = 15 * time.Millisecond
	cfg.DrainTimeout = 40 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		errCh <- RunWorker(ctx, cfg, Deps{Store: store, Publisher: pub}, testLogger())
	}()

	time.Sleep(120 * time.Millisecond)
	store.mu.Lock()
	store.pending = append(store.pending, OutboxMessage{
		EventID:    "evt-after-drain-window",
		StreamName: "EVT_DOMAIN",
		Subject:    "evt.intel.ingested.none",
		PayloadPB:  []byte("ok"),
		Attempts:   1,
	})
	store.mu.Unlock()

	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		store.mu.Lock()
		sentCount := len(store.sent)
		store.mu.Unlock()
		if sentCount == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	if err := <-errCh; err != nil {
		t.Fatalf("RunWorker returned error: %v", err)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.sent) != 1 || store.sent[0] != "evt-after-drain-window" {
		t.Fatalf("expected message sent cleanly past DrainTimeout, sent=%v retried=%v", store.sent, store.retried)
	}
}
