package logging

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
)

func TestSecretBytesRedactedRevealAndCleared(t *testing.T) {
	raw := []byte("0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	sec := NewSecretBytes(raw)

	if sec.String() != "[REDACTED]" {
		t.Fatalf("String() = %q, want [REDACTED]", sec.String())
	}
	if sec.GoString() != "[REDACTED]" {
		t.Fatalf("GoString() = %q, want [REDACTED]", sec.GoString())
	}
	if fmt.Sprintf("%s %#v", sec, sec) != "[REDACTED] [REDACTED]" {
		t.Fatalf("fmt output leaked secret")
	}
	data, err := json.Marshal(sec)
	if err != nil {
		t.Fatalf("MarshalJSON error: %v", err)
	}
	if string(data) != `"[REDACTED]"` {
		t.Fatalf("MarshalJSON = %s, want %q", data, "[REDACTED]")
	}
	if sec.LogValue().String() != "[REDACTED]" {
		t.Fatalf("LogValue() = %q, want [REDACTED]", sec.LogValue().String())
	}

	var revealed []byte
	if err := sec.Reveal(func(b []byte) error {
		revealed = append([]byte(nil), b...)
		return nil
	}); err != nil {
		t.Fatalf("Reveal error: %v", err)
	}
	if !bytes.Equal(revealed, raw) {
		t.Fatalf("Reveal mismatch")
	}

	sentinel := errors.New("boom")
	if err := sec.Reveal(func(_ []byte) error { return sentinel }); !errors.Is(err, sentinel) {
		t.Fatalf("Reveal error propagation = %v, want %v", err, sentinel)
	}
	if err := sec.Reveal(nil); err != nil {
		t.Fatalf("Reveal(nil) error: %v", err)
	}

	backing := sec.Bytes()
	sec.Clear()
	if sec.Len() != 0 {
		t.Fatalf("Len() after Clear = %d, want 0", sec.Len())
	}
	for i, b := range backing {
		if b != 0 {
			t.Fatalf("backing byte %d not zeroed: %d", i, b)
		}
	}
}

func TestRedactHandlerMasksKeysAndPatterns(t *testing.T) {
	var buf bytes.Buffer
	logger := NewLoggerWithWriter(&buf, "vault-test", "info")

	fakePriv := "0xABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	fakeJWT := "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c" // gitleaks:allow
	fakeAES := "aes256gcm:key-active:dGhpcy1pcy1hLXNlY3JldC1jaXBoZXJ0ZXh0"                                                // gitleaks:allow
	sec := NewSecretBytes([]byte("super-secret-value"))
	var nilSec *SecretBytes

	logger.Info("loaded key "+fakePriv+" jwt="+fakeJWT+" enc="+fakeAES,
		slog.String("api_key", "plain-api-key"),
		slog.String("Authorization", "Bearer "+fakeJWT),
		slog.String("cookie", "session=abc"),
		slog.String("ciphertext", "raw-cipher"),
		slog.String("privy_key", "p256-priv"),
		slog.String("encrypted_private_key", "enc-priv"),
		slog.String("detail", "leaked="+fakePriv),
		slog.Any("err", errors.New("failed with "+fakeJWT+" and "+fakeAES)),
		slog.Any("secret_bytes", sec),
		slog.Any("nil_secret", nilSec),
		slog.Group("nested",
			slog.String("private_key", "hidden"),
			slog.String("ok_field", "visible"),
		),
	)

	out := buf.String()
	for _, forbidden := range []string{
		fakePriv,
		fakeJWT,
		"dGhpcy1pcy1hLXNlY3JldC1jaXBoZXJ0ZXh0",
		"plain-api-key",
		"session=abc",
		"raw-cipher",
		"p256-priv",
		"enc-priv",
		"super-secret-value",
		"hidden",
	} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("log output leaked %q: %s", forbidden, out)
		}
	}
	for _, marker := range []string{"visible", "[REDACTED]", "[REDACTED_HEX64]", "[REDACTED_JWT]", "aes256gcm:[REDACTED]"} {
		if !strings.Contains(out, marker) {
			t.Fatalf("expected marker %q in log output: %s", marker, out)
		}
	}
}

func TestRedact_AllowsFenceTokenAndRedactsTelegramAndURI(t *testing.T) {
	var buf bytes.Buffer
	logger := NewLoggerWithWriter(&buf, "test-round1", "info")
	tgToken := "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"
	logger.Info("webhook failed https://api.telegram.org/bot"+tgToken+"/sendMessage dsn=postgres://user:superpass@127.0.0.1:25432/db",
		slog.Int64("fence_token", 42),
		slog.Int("max_tokens", 500),
		slog.String("access_token", "should-be-hidden"),
	)
	out := buf.String()
	if !strings.Contains(out, `"fence_token":42`) {
		t.Fatalf("fence_token should not be redacted: %s", out)
	}
	if !strings.Contains(out, `"max_tokens":500`) {
		t.Fatalf("max_tokens should not be redacted: %s", out)
	}
	for _, forbidden := range []string{tgToken, "superpass", "should-be-hidden"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("log leaked secret %q: %s", forbidden, out)
		}
	}
}
