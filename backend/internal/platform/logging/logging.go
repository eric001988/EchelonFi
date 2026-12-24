// Package logging 提供敏感字节值对象与全局脱敏 slog Handler。
package logging

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"regexp"
	"strings"
)

const (
	redactedText      = "[REDACTED]"
	redactedHex64Text = "[REDACTED_HEX64]"
	redactedJWTText   = "[REDACTED_JWT]"
	redactedAESText   = "aes256gcm:[REDACTED]"
	redactedTokenText = "[REDACTED_TOKEN]" //nolint:gosec // 脱敏占位常量
)

var (
	jwtPattern         = regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`)
	aesEnvelopePattern = regexp.MustCompile(`aes256gcm:[^\s"']+`)
	hexSecretPattern   = regexp.MustCompile(`(?i)\b0x[0-9a-f]{64}\b`)
	telegramBotPattern = regexp.MustCompile(`bot\d+:[A-Za-z0-9_-]{20,}`)
	uriCredsPattern    = regexp.MustCompile(`://[^:/@\s]+:[^@\s]+@`)
)

// nonSensitiveKeyAllowlist 豁免包含 "token" 子串但属于并发/计费元数据的非敏感键。
var nonSensitiveKeyAllowlist = map[string]struct{}{
	"fence_token":  {},
	"fee_token":    {},
	"token_count":  {},
	"input_tokens": {},
	"output_tokens": {},
	"max_tokens":   {},
}

var sensitiveKeyTokens = []string{
	"secret",
	"private",
	"privkey",
	"private_key",
	"privy_key",
	"password",
	"passwd",
	"token",
	"authorization",
	"cookie",
	"signature",
	"ciphertext",
	"encrypted_private_key",
	"mnemonic",
	"seed",
	"kek",
	"api_key",
	"apikey",
	"credential",
}

// SecretBytes 封装内存中的敏感字节，在所有日志与序列化出口恒返回 [REDACTED]。
type SecretBytes struct {
	data []byte
}

// NewSecretBytes 复制输入字节并构造 SecretBytes。
func NewSecretBytes(raw []byte) SecretBytes {
	buf := make([]byte, len(raw))
	copy(buf, raw)
	return SecretBytes{data: buf}
}

// Reveal 在受控回调内暴露底层敏感字节，避免调用方随意持有长生命周期引用。
func (s SecretBytes) Reveal(fn func(b []byte) error) error {
	if fn == nil {
		return nil
	}
	return fn(s.data)
}

// Bytes 返回底层字节切片（仅限加密/签名调用点读取）。
func (s SecretBytes) Bytes() []byte {
	return s.data
}

// Len 返回敏感字节长度。
func (s SecretBytes) Len() int {
	return len(s.data)
}

// Clear 使用内置 clear 擦除底层字节切片。
func (s *SecretBytes) Clear() {
	if s == nil || len(s.data) == 0 {
		return
	}
	clear(s.data)
	s.data = nil
}

// String 实现 fmt.Stringer，恒返回 [REDACTED]。
func (SecretBytes) String() string {
	return redactedText
}

// GoString 实现 fmt.GoStringer，恒返回 [REDACTED]。
func (SecretBytes) GoString() string {
	return redactedText
}

// MarshalJSON 实现 json.Marshaler，恒输出 "[REDACTED]"。
func (SecretBytes) MarshalJSON() ([]byte, error) {
	return []byte(`"` + redactedText + `"`), nil
}

// LogValue 实现 slog.LogValuer，恒返回 [REDACTED]。
func (SecretBytes) LogValue() slog.Value {
	return slog.StringValue(redactedText)
}

// RedactHandler 在委托给底层 slog.Handler 前执行敏感键名与正则脱敏。
type RedactHandler struct {
	next slog.Handler
}

// NewRedactHandler 包装任意 slog.Handler 以开启强制脱敏。
func NewRedactHandler(next slog.Handler) *RedactHandler {
	return &RedactHandler{next: next}
}

// Enabled 透传日志级别判定。
func (h *RedactHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

// Handle 脱敏记录消息与全部属性后交由底层 Handler 输出。
func (h *RedactHandler) Handle(ctx context.Context, rec slog.Record) error {
	clean := slog.NewRecord(rec.Time, rec.Level, redactString(rec.Message), rec.PC)
	rec.Attrs(func(attr slog.Attr) bool {
		clean.AddAttrs(redactAttr(attr))
		return true
	})
	if err := h.next.Handle(ctx, clean); err != nil {
		return fmt.Errorf("write redacted log record: %w", err)
	}
	return nil
}

// WithAttrs 对绑定属性执行脱敏后返回新 Handler。
func (h *RedactHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	clean := make([]slog.Attr, len(attrs))
	for i, attr := range attrs {
		clean[i] = redactAttr(attr)
	}
	return &RedactHandler{next: h.next.WithAttrs(clean)}
}

// WithGroup 透传分组名并保持脱敏包装。
func (h *RedactHandler) WithGroup(name string) slog.Handler {
	return &RedactHandler{next: h.next.WithGroup(name)}
}

// NewLogger 创建输出到 stdout 的 JSON 脱敏 Logger。
func NewLogger(service, level string) *slog.Logger {
	return NewLoggerWithWriter(os.Stdout, service, level)
}

// NewLoggerWithWriter 创建输出到指定 Writer 的 JSON 脱敏 Logger。
func NewLoggerWithWriter(w io.Writer, service, level string) *slog.Logger {
	opts := &slog.HandlerOptions{Level: parseLevel(level)}
	base := slog.NewJSONHandler(w, opts)
	return slog.New(NewRedactHandler(base)).With(slog.String("service", service))
}

func parseLevel(raw string) slog.Level {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}

func isSensitiveKey(key string) bool {
	lower := strings.ToLower(key)
	if _, ok := nonSensitiveKeyAllowlist[lower]; ok {
		return false
	}
	for _, token := range sensitiveKeyTokens {
		if strings.Contains(lower, token) {
			return true
		}
	}
	return false
}

func redactString(val string) string {
	out := jwtPattern.ReplaceAllString(val, redactedJWTText)
	out = aesEnvelopePattern.ReplaceAllString(out, redactedAESText)
	out = hexSecretPattern.ReplaceAllString(out, redactedHex64Text)
	out = telegramBotPattern.ReplaceAllString(out, "bot"+redactedTokenText)
	out = uriCredsPattern.ReplaceAllString(out, "://"+redactedText+"@")
	return out
}

func redactAttr(attr slog.Attr) slog.Attr {
	if attr.Value.Kind() == slog.KindGroup {
		if isSensitiveKey(attr.Key) {
			return slog.String(attr.Key, redactedText)
		}
		members := attr.Value.Group()
		clean := make([]slog.Attr, len(members))
		for i, m := range members {
			clean[i] = redactAttr(m)
		}
		return slog.Attr{Key: attr.Key, Value: slog.GroupValue(clean...)}
	}
	if isSensitiveKey(attr.Key) {
		return slog.String(attr.Key, redactedText)
	}
	return slog.Attr{Key: attr.Key, Value: redactValue(attr.Value)}
}

func redactValue(val slog.Value) slog.Value {
	resolved := val.Resolve()
	switch resolved.Kind() {
	case slog.KindString:
		return slog.StringValue(redactString(resolved.String()))
	case slog.KindGroup:
		members := resolved.Group()
		clean := make([]slog.Attr, len(members))
		for i, m := range members {
			clean[i] = redactAttr(m)
		}
		return slog.GroupValue(clean...)
	case slog.KindAny:
		switch typed := resolved.Any().(type) {
		case SecretBytes, *SecretBytes:
			return slog.StringValue(redactedText)
		case error:
			return slog.StringValue(redactString(typed.Error()))
		case string:
			return slog.StringValue(redactString(typed))
		default:
			return slog.StringValue(redactString(fmt.Sprint(typed)))
		}
	default:
		return resolved
	}
}
