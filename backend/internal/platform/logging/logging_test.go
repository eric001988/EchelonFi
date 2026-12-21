package logging

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
)

func TestSecretBytesRedactedAndCleared(t *testing.T) {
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

func TestRedactHandlerMasksKeysAndHexSecrets(t *testing.T) {
	var buf bytes.Buffer
	logger := NewLoggerWithWriter(&buf, "vault-test", "info")

	fakePriv := "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	sec := NewSecretBytes([]byte("super-secret-value"))

	logger.Info("loaded key "+fakePriv,
		slog.String("api_key", "plain-api-key"),
		slog.String("Authorization", "Bearer abc.def.ghi"),
		slog.String("detail", "leaked="+fakePriv),
		slog.Any("secret_bytes", sec),
		slog.Group("nested",
			slog.String("private_key", "hidden"),
			slog.String("ok_field", "visible"),
		),
	)

	out := buf.String()
	for _, forbidden := range []string{fakePriv, "plain-api-key", "Bearer abc.def.ghi", "super-secret-value", "hidden"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("log output leaked %q: %s", forbidden, out)
		}
	}
	if !strings.Contains(out, "visible") {
		t.Fatalf("non-sensitive field missing: %s", out)
	}
	if !strings.Contains(out, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] marker in log output: %s", out)
	}
}
