package hmacauth

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

func TestSignAndVerify(t *testing.T) {
	secret := []byte("shared-internal-hmac-secret")
	now := time.Unix(1700000100, 0).UTC()
	body := []byte(`{"account":"0xabc"}`)
	ts := strconv.FormatInt(now.Unix(), 10)
	sig := Sign(secret, now.Unix(), http.MethodPost, "/internal/vault/sign", body)

	if err := Verify(secret, ts, sig, http.MethodPost, "/internal/vault/sign", body, now, DefaultMaxSkew); err != nil {
		t.Fatalf("expected valid signature, got error: %v", err)
	}

	// body 篡改拒绝。
	if err := Verify(secret, ts, sig, http.MethodPost, "/internal/vault/sign", []byte(`{"account":"0xdef"}`), now, DefaultMaxSkew); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("tampered body: got %v, want ErrInvalidSignature", err)
	}

	// path 篡改拒绝。
	if err := Verify(secret, ts, sig, http.MethodPost, "/internal/vault/other", body, now, DefaultMaxSkew); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("tampered path: got %v, want ErrInvalidSignature", err)
	}

	// 时间戳过去过期拒绝（+31s）。
	if err := Verify(secret, ts, sig, http.MethodPost, "/internal/vault/sign", body, now.Add(31*time.Second), DefaultMaxSkew); !errors.Is(err, ErrTimestampExpired) {
		t.Fatalf("past timestamp: got %v, want ErrTimestampExpired", err)
	}

	// 时间戳未来超窗拒绝（-31s）。
	if err := Verify(secret, ts, sig, http.MethodPost, "/internal/vault/sign", body, now.Add(-31*time.Second), DefaultMaxSkew); !errors.Is(err, ErrTimestampExpired) {
		t.Fatalf("future timestamp: got %v, want ErrTimestampExpired", err)
	}

	// 缺少请求头拒绝。
	if err := Verify(secret, "", sig, http.MethodPost, "/internal/vault/sign", body, now, DefaultMaxSkew); !errors.Is(err, ErrMissingHeaders) {
		t.Fatalf("missing header: got %v, want ErrMissingHeaders", err)
	}
}

func TestMiddlewareRejectsTamperedRequest(t *testing.T) {
	secret := []byte("mw-secret")
	now := time.Unix(1700000200, 0).UTC()
	handler := Middleware(secret, func() time.Time { return now }, DefaultMaxSkew, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodPost, "/internal/ping", nil)
	SignRequest(req, secret, nil, now)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid request status = %d, want 200", rec.Code)
	}

	badReq := httptest.NewRequest(http.MethodPost, "/internal/ping", nil)
	SignRequest(badReq, secret, nil, now.Add(-45*time.Second))
	badRec := httptest.NewRecorder()
	handler.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusUnauthorized {
		t.Fatalf("expired request status = %d, want 401", badRec.Code)
	}
}
