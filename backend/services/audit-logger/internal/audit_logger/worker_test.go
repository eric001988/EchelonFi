package audit_logger

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
)

type fakeMsg struct {
	id      string
	subject string
	payload []byte
	acked   atomic.Int32
	naked   atomic.Int32
}

func (m *fakeMsg) ID() string                          { return m.id }
func (m *fakeMsg) Subject() string                     { return m.subject }
func (m *fakeMsg) Payload() []byte                     { return m.payload }
func (m *fakeMsg) Ack(_ context.Context) error         { m.acked.Add(1); return nil }
func (m *fakeMsg) Nak(_ context.Context) error         { m.naked.Add(1); return nil }
func (m *fakeMsg) InProgress(_ context.Context) error  { return nil }

type fakeConsumer struct {
	mu      sync.Mutex
	batches [][]mq.Message
	drained atomic.Bool
}

func (c *fakeConsumer) Fetch(_ context.Context, _ int) ([]mq.Message, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.batches) == 0 {
		return nil, nil
	}
	b := c.batches[0]
	c.batches = c.batches[1:]
	return b, nil
}

func (c *fakeConsumer) Drain(_ context.Context) error {
	c.drained.Store(true)
	return nil
}

type fakeCHWriter struct {
	mu    sync.Mutex
	rows  []UserOperationLog
	failN int
	calls int
	err   error
}

func (w *fakeCHWriter) WriteUserOperationLogs(_ context.Context, rows []UserOperationLog) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.calls++
	if w.calls <= w.failN {
		return w.err
	}
	w.rows = append(w.rows, rows...)
	return nil
}

type fakeOpsSink struct {
	mu   sync.Mutex
	rows []UserOperationLog
}

func (s *fakeOpsSink) WriteOperationLogs(_ context.Context, rows []UserOperationLog) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rows = append(s.rows, rows...)
	return nil
}

func testLogger() *slog.Logger {
	return slog.New(slog.DiscardHandler)
}

func makeEnvelopeMsg(t *testing.T, id, subject string, logRow UserOperationLog) *fakeMsg {
	t.Helper()
	b, err := json.Marshal(logRow)
	if err != nil {
		t.Fatalf("marshal logRow: %v", err)
	}
	envBytes, err := envelope.Marshal(&internalpb.MessageEnvelope{
		MessageId:         id,
		ContentType:       "application/json",
		SchemaFingerprint: "0123456789abcdef",
		ProducedAtMs:      1700000000000,
		Payload:           b,
	})
	if err != nil {
		t.Fatalf("marshal envelope: %v", err)
	}
	return &fakeMsg{id: id, subject: subject, payload: envBytes}
}

func TestWorker_BatchFlushAndOpsRoutingAndDrain(t *testing.T) {
	m1 := makeEnvelopeMsg(t, "11111111-1111-1111-1111-111111111111", "audit.proposal.approve", UserOperationLog{
		UserID:           "admin-1",
		OperationType:    "approve_proposal",
		TargetEntityType: "proposal",
		TargetEntityID:   "prop-1",
	})
	m2 := makeEnvelopeMsg(t, "22222222-2222-2222-2222-222222222222", "audit.ui.view", UserOperationLog{
		UserID:           "user-1",
		OperationType:    "view_dashboard",
		TargetEntityType: "page",
		TargetEntityID:   "home",
	})
	// 未满批残余记录，由 Drain 强制刷出。
	m3 := makeEnvelopeMsg(t, "33333333-3333-3333-3333-333333333333", "audit.release.deploy", UserOperationLog{
		UserID:           "admin-1",
		OperationType:    "deploy_release",
		TargetEntityType: "release",
		TargetEntityID:   "rel-1",
	})

	consumer := &fakeConsumer{batches: [][]mq.Message{{m1, m2}, {m3}}}
	chW := &fakeCHWriter{}
	opsS := &fakeOpsSink{}

	cfg := DefaultConfig()
	cfg.BatchSize = 2
	cfg.FlushInterval = 5 * time.Second
	cfg.OpsEventTypes = []string{"approve_proposal", "deploy_release"}

	w, err := New(cfg, Deps{Consumer: consumer, CHWriter: chW, OpsSink: opsS}, testLogger())
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}

	if err = w.fetchOnce(context.Background(), context.Background()); err != nil {
		t.Fatalf("fetchOnce #1: %v", err)
	}
	if len(chW.rows) != 2 {
		t.Fatalf("expected batch flush of 2 rows, got %d", len(chW.rows))
	}
	if m1.acked.Load() != 1 || m2.acked.Load() != 1 {
		t.Fatalf("expected m1/m2 acked after successful flush")
	}

	if err = w.fetchOnce(context.Background(), context.Background()); err != nil {
		t.Fatalf("fetchOnce #2: %v", err)
	}
	if len(chW.rows) != 2 || m3.acked.Load() != 0 {
		t.Fatalf("expected m3 buffered before Drain, got chRows=%d acked=%d", len(chW.rows), m3.acked.Load())
	}

	if err = w.Drain(context.Background()); err != nil {
		t.Fatalf("Drain failed: %v", err)
	}
	if len(chW.rows) != 3 || m3.acked.Load() != 1 {
		t.Fatalf("expected m3 flushed and acked on Drain, got chRows=%d acked=%d", len(chW.rows), m3.acked.Load())
	}
	if !consumer.drained.Load() {
		t.Fatalf("expected consumer.Drain called")
	}
	if len(opsS.rows) != 2 {
		t.Fatalf("expected 2 rows routed to OpsSink, got %d", len(opsS.rows))
	}
	if opsS.rows[0].OperationType != "approve_proposal" || opsS.rows[1].OperationType != "deploy_release" {
		t.Fatalf("unexpected ops sink rows: %+v", opsS.rows)
	}
}

func TestWorker_FlushFailureDoesNotAck(t *testing.T) {
	m1 := makeEnvelopeMsg(t, "44444444-4444-4444-4444-444444444444", "audit.order.place", UserOperationLog{
		UserID:        "u-1",
		OperationType: "place_order",
	})
	consumer := &fakeConsumer{batches: [][]mq.Message{{m1}}}
	sentinel := errors.New("clickhouse down")
	chW := &fakeCHWriter{failN: 10, err: sentinel}

	cfg := DefaultConfig()
	cfg.BatchSize = 1
	cfg.MaxRetries = 2
	cfg.RetryBaseDelay = 2 * time.Millisecond

	w, err := New(cfg, Deps{Consumer: consumer, CHWriter: chW}, testLogger())
	if err != nil {
		t.Fatalf("New worker: %v", err)
	}

	flushErr := w.fetchOnce(context.Background(), context.Background())
	if !errors.Is(flushErr, sentinel) {
		t.Fatalf("expected wrapped sentinel error, got %v", flushErr)
	}
	if m1.acked.Load() != 0 {
		t.Fatalf("must NOT ack when CH flush fails")
	}
	if m1.naked.Load() != 1 {
		t.Fatalf("expected Nak called once on flush failure, got %d", m1.naked.Load())
	}
	if chW.calls != 3 {
		t.Fatalf("expected 3 attempts (1 + 2 retries), got %d", chW.calls)
	}
}

func TestParseAuditMessage_RawJSONAndDefaults(t *testing.T) {
	m := &fakeMsg{
		id:      "non-uuid-msg-id",
		subject: "audit.skill.switch",
		payload: []byte(`{"user_id":"admin","target_entity_id":"skill-1"}`),
	}
	row, hasUnknown, err := ParseAuditMessage(m, 1700000001234)
	if err != nil {
		t.Fatalf("ParseAuditMessage failed: %v", err)
	}
	if hasUnknown {
		t.Fatalf("unexpected unknown fields")
	}
	if row.OperationType != "skill_switch" {
		t.Fatalf("expected derived operation_type skill_switch, got %s", row.OperationType)
	}
	if row.Network != "mainnet" || row.BeforeStateJSON != "{}" || row.AfterStateJSON != "{}" || row.ContextJSON != "{}" {
		t.Fatalf("expected defaults filled, got %+v", row)
	}
	if row.EventTimeMs != 1700000001234 || row.IngestedAtMs != 1700000001234 {
		t.Fatalf("expected timestamps filled, got %+v", row)
	}
}
