package streamcore

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"echelonfi/gen/echelon/stream"
	"echelonfi/internal/model/valkey"
	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
)

type memTicketStore struct {
	mu      sync.Mutex
	entries map[string][]byte
}

func newMemTicketStore() *memTicketStore {
	return &memTicketStore{entries: make(map[string][]byte)}
}

func (m *memTicketStore) IssueStreamTicket(_ context.Context, payload []byte, _ time.Duration) (string, time.Time, error) {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	ticket := base64.RawURLEncoding.EncodeToString(raw)
	m.mu.Lock()
	m.entries[ticket] = append([]byte(nil), payload...)
	m.mu.Unlock()
	return ticket, time.Now().UTC().Add(30 * time.Second), nil
}

func (m *memTicketStore) ConsumeStreamTicket(_ context.Context, ticket string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	data, ok := m.entries[ticket]
	if !ok {
		return nil, valkey.ErrTicketNotFound
	}
	delete(m.entries, ticket) // 模拟 Valkey GETDEL 原子核销。
	return data, nil
}

func TestWebSocketRejectsURLToken(t *testing.T) {
	hub := NewHub(Config{Tickets: newMemTicketStore()})
	srv := httptest.NewServer(http.HandlerFunc(hub.ServeWebSocket))
	defer srv.Close()

	for _, query := range []string{"?token=eyJhbGciOiJSUzI1NiJ9.a.b", "?jwt=secret"} { // gitleaks:allow
		resp, err := http.Get(srv.URL + "/ws/stream" + query)
		if err != nil {
			t.Fatalf("http get failed: %v", err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", query, resp.StatusCode)
		}
	}
}

func TestStreamTicketOneTimeReplayProtection(t *testing.T) {
	tickets := newMemTicketStore()
	hub := NewHub(Config{Tickets: tickets})
	claims := AuthClaims{SubjectID: "user-1", Roles: []string{"user"}}

	ticket, _, accepted, err := hub.IssueTicket(context.Background(), claims, []string{"user.user-1.orders"}, 30*time.Second)
	if err != nil {
		t.Fatalf("IssueTicket failed: %v", err)
	}
	if len(accepted) != 1 || accepted[0] != "user.user-1.orders" {
		t.Fatalf("unexpected accepted topics: %v", accepted)
	}

	sub, err := hub.ValidateStreamAccess(context.Background(), ticket)
	if err != nil || sub != "user-1" {
		t.Fatalf("first ValidateStreamAccess failed: sub=%q err=%v", sub, err)
	}
	if _, err := hub.ValidateStreamAccess(context.Background(), ticket); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on replay, got %v", err)
	}

	// 普通用户不得签发 ops.* 主题 ticket。
	if _, _, _, err := hub.IssueTicket(context.Background(), claims, []string{"ops.alerts"}, 30*time.Second); !errors.Is(err, ErrForbiddenTopic) {
		t.Fatalf("expected ErrForbiddenTopic for ops.alerts, got %v", err)
	}
}

func TestWebSocketAuthFrameTimeoutReturns4401(t *testing.T) {
	hub := NewHub(Config{
		Tickets:     newMemTicketStore(),
		AuthTimeout: 80 * time.Millisecond,
	})
	srv := httptest.NewServer(http.HandlerFunc(hub.ServeWebSocket))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/stream"
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, resp, err := websocket.Dial(ctx, wsURL, nil)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer conn.CloseNow()

	_, _, readErr := conn.Read(ctx)
	if readErr == nil {
		t.Fatal("expected close error after auth timeout")
	}
	if status := websocket.CloseStatus(readErr); status != CloseCodeUnauthorized {
		t.Fatalf("expected close code %d, got %d (err=%v)", CloseCodeUnauthorized, status, readErr)
	}
}

func TestWebSocketAuthFrameReplayAndDrainNotification(t *testing.T) {
	tickets := newMemTicketStore()
	hub := NewHub(Config{
		Tickets:           tickets,
		HeartbeatInterval: 5 * time.Second,
		RingCapacity:      8,
	})
	claims := AuthClaims{SubjectID: "user-1", Roles: []string{"user"}}

	// 预先写入 3 条历史事件（seq=1,2,3）。
	hub.Publish(Event{Topic: "user.user-1.orders", Payload: []byte("m1"), TargetSubjectID: "user-1"})
	hub.Publish(Event{Topic: "user.user-1.orders", Payload: []byte("m2"), TargetSubjectID: "user-1"})
	hub.Publish(Event{Topic: "user.user-1.orders", Payload: []byte("m3"), TargetSubjectID: "user-1"})
	// 注入一条其他用户的消息，断言严禁跨用户泄漏。
	hub.Publish(Event{Topic: "user.user-1.orders", Payload: []byte("leak"), TargetSubjectID: "user-2"})

	ticket, _, _, err := hub.IssueTicket(context.Background(), claims, []string{"user.user-1.orders"}, 30*time.Second)
	if err != nil {
		t.Fatalf("IssueTicket failed: %v", err)
	}

	srv := httptest.NewServer(http.HandlerFunc(hub.ServeWebSocket))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/stream"
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, resp, err := websocket.Dial(ctx, wsURL, nil)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer conn.CloseNow()

	authFrame := &stream.ClientStreamFrame{
		Body: &stream.ClientStreamFrame_Auth{
			Auth: &stream.AuthFrame{
				Credential:  &stream.AuthFrame_StreamTicket{StreamTicket: ticket},
				LastEventId: "user.user-1.orders:1",
				Topics:      []string{"user.user-1.orders"},
			},
		},
	}
	raw, _ := proto.Marshal(authFrame)
	if err := conn.Write(ctx, websocket.MessageBinary, raw); err != nil {
		t.Fatalf("write auth frame failed: %v", err)
	}

	readEnv := func() *stream.StreamEnvelope {
		t.Helper()
		_, data, rErr := conn.Read(ctx)
		if rErr != nil {
			t.Fatalf("read frame failed: %v", rErr)
		}
		var env stream.StreamEnvelope
		if uErr := proto.Unmarshal(data, &env); uErr != nil {
			t.Fatalf("unmarshal envelope failed: %v", uErr)
		}
		return &env
	}

	ack := readEnv()
	if ack.GetAuthAck() == nil {
		t.Fatalf("expected AuthAck, got %v", ack.GetEvent())
	}
	m2 := readEnv()
	if string(m2.GetPayload()) != "m2" || m2.GetSeq() != 2 {
		t.Fatalf("expected replay m2 seq=2, got payload=%q seq=%d", string(m2.GetPayload()), m2.GetSeq())
	}
	m3 := readEnv()
	if string(m3.GetPayload()) != "m3" || m3.GetSeq() != 3 {
		t.Fatalf("expected replay m3 seq=3, got payload=%q seq=%d", string(m3.GetPayload()), m3.GetSeq())
	}

	// 实时广播一条管理员消息 + 一条本人消息，只应收到本人消息。
	hub.Publish(Event{Topic: "user.user-1.orders", Payload: []byte("admin_only"), AdminOnly: true})
	hub.Publish(Event{Topic: "user.user-1.orders", Payload: []byte("m5"), TargetSubjectID: "user-1"})
	m5 := readEnv()
	if string(m5.GetPayload()) != "m5" {
		t.Fatalf("expected live m5 (without admin/cross-user leak), got %q", string(m5.GetPayload()))
	}

	// 触发 SIGTERM 排水通知，断言收到 ReconnectSoon。
	hub.NotifyDraining(1500 * time.Millisecond)
	drainEnv := readEnv()
	if drainEnv.GetReconnectSoon() == nil || drainEnv.GetReconnectSoon().GetReason() != "draining" {
		t.Fatalf("expected ReconnectSoon(draining), got %v", drainEnv.GetEvent())
	}
}

func TestReplayCursorExpiredSendsResyncRequired(t *testing.T) {
	hub := NewHub(Config{RingCapacity: 2})
	claims := AuthClaims{SubjectID: "u1", Roles: []string{"user"}}
	hub.Publish(Event{Topic: "task.1", Payload: []byte("1")})
	hub.Publish(Event{Topic: "task.1", Payload: []byte("2")})
	hub.Publish(Event{Topic: "task.1", Payload: []byte("3")})
	hub.Publish(Event{Topic: "task.1", Payload: []byte("4")})

	var got []*stream.StreamEnvelope
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_ = hub.Serve(ctx, claims, []string{"task.1"}, "task.1:1", func(env *stream.StreamEnvelope) error {
		got = append(got, env)
		return nil
	})
	if len(got) == 0 || got[0].GetResyncRequired() == nil || got[0].GetResyncRequired().GetReason() != "cursor_expired" {
		t.Fatalf("expected ResyncRequired(cursor_expired), got %+v", got)
	}
}
