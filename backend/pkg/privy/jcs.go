package privy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

var (
	// ErrNonFiniteNumber 表示输入包含 IEEE 754 NaN 或 Inf，RFC 8785 JCS 严禁序列化。
	ErrNonFiniteNumber = errors.New("privy/jcs: non-finite number is not allowed")
	// ErrInvalidJSON 表示输入无法解码为合法 JSON 值。
	ErrInvalidJSON = errors.New("privy/jcs: invalid JSON value")
)

// MarshalJCS 将任意可 JSON 序列化的值编码为 RFC 8785 JSON Canonicalization Scheme (JCS) 字节串。
// 遵循：对象键按 UTF-16 code unit 字典序递归排序、无多余空白、数字按 ES6/IEEE 754 最短规范格式表示。
func MarshalJCS(value any) ([]byte, error) {
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidJSON, err)
	}
	return CanonicalizeJSON(raw)
}

// CanonicalizeJSON 将原始 JSON 字节串规范化为 RFC 8785 JCS 字节串。
func CanonicalizeJSON(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var parsed any
	if err := dec.Decode(&parsed); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidJSON, err)
	}
	var buf bytes.Buffer
	if err := writeJCSValue(&buf, parsed); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeJCSValue(buf *bytes.Buffer, v any) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case string:
		writeJCSString(buf, val)
	case json.Number:
		s, err := formatJCSNumberString(val.String())
		if err != nil {
			return err
		}
		buf.WriteString(s)
	case float64:
		s, err := formatJCSFloat64(val)
		if err != nil {
			return err
		}
		buf.WriteString(s)
	case []any:
		buf.WriteByte('[')
		for i, item := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeJCSValue(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			return lessUTF16(keys[i], keys[j])
		})
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeJCSString(buf, k)
			buf.WriteByte(':')
			if err := writeJCSValue(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return fmt.Errorf("%w: unsupported decoded type %T", ErrInvalidJSON, v)
	}
	return nil
}

// lessUTF16 按 RFC 8785 §3.2.3 规则比较 UTF-16 code unit 序列。
func lessUTF16(a, b string) bool {
	if a == b {
		return false
	}
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	minLen := len(ua)
	if len(ub) < minLen {
		minLen = len(ub)
	}
	for i := range minLen {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// writeJCSString 按 RFC 8785 §3.2.2.2 序列化 JSON 字符串（不转义 /、<、>、&）。
func writeJCSString(buf *bytes.Buffer, s string) {
	const hexDigits = "0123456789abcdef"
	buf.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r >= 0 && r < 0x20 {
				buf.WriteString(`\u00`)
				buf.WriteByte(hexDigits[byte(r)>>4])
				buf.WriteByte(hexDigits[byte(r)&0x0f])
			} else {
				buf.WriteRune(r)
			}
		}
	}
	buf.WriteByte('"')
}

func formatJCSNumberString(raw string) (string, error) {
	f, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		// 处理极端数字下溢为 0 或上溢为 Inf 的情况。
		if errors.Is(err, strconv.ErrRange) && math.IsInf(f, 0) {
			return "", fmt.Errorf("%w: %q", ErrNonFiniteNumber, raw)
		}
		if !errors.Is(err, strconv.ErrRange) {
			return "", fmt.Errorf("%w: invalid number %q: %w", ErrInvalidJSON, raw, err)
		}
	}
	return formatJCSFloat64(f)
}

// formatJCSFloat64 按 ECMA-262 Number::toString(10) / RFC 8785 §3.2.2.3 格式化 IEEE 754 float64。
func formatJCSFloat64(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", fmt.Errorf("%w: %v", ErrNonFiniteNumber, f)
	}
	if f == 0 {
		// 含 -0.0，统一规范化为 "0"。
		return "0", nil
	}

	var out strings.Builder
	if f < 0 {
		out.WriteByte('-')
		f = -f
	}

	// strconv.FormatFloat(f, 'e', -1, 64) 输出最短精确往返科学计数法：d[.ddd]e[+-]dd。
	sci := strconv.FormatFloat(f, 'e', -1, 64)
	eIdx := strings.IndexByte(sci, 'e')
	mantissa := sci[:eIdx]
	exp, err := strconv.Atoi(sci[eIdx+1:])
	if err != nil {
		return "", fmt.Errorf("%w: parse exponent %q: %w", ErrInvalidJSON, sci, err)
	}

	// 提取纯有效数字串 digits（无小数点、无末尾零）。
	digits := strings.ReplaceAll(mantissa, ".", "")
	digits = strings.TrimRight(digits, "0")
	k := len(digits)
	n := exp + 1

	switch {
	case k <= n && n <= 21:
		out.WriteString(digits)
		for range n - k {
			out.WriteByte('0')
		}
	case 0 < n && n <= 21:
		out.WriteString(digits[:n])
		out.WriteByte('.')
		out.WriteString(digits[n:])
	case -6 < n && n <= 0:
		out.WriteString("0.")
		for range -n {
			out.WriteByte('0')
		}
		out.WriteString(digits)
	default:
		if k == 1 {
			out.WriteString(digits)
		} else {
			out.WriteByte(digits[0])
			out.WriteByte('.')
			out.WriteString(digits[1:])
		}
		out.WriteByte('e')
		if n-1 >= 0 {
			out.WriteByte('+')
			out.WriteString(strconv.Itoa(n - 1))
		} else {
			out.WriteString(strconv.Itoa(n - 1))
		}
	}
	return out.String(), nil
}
