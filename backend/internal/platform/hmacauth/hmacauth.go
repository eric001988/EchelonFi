// Package hmacauth 提供内部服务间 RPC 的 HMAC-SHA256 签名与防重放校验。
package hmacauth

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// HeaderTimestamp 携带 Unix 秒级时间戳。
	HeaderTimestamp = "X-Internal-Timestamp"
	// HeaderSignature 携带十六进制 HMAC-SHA256 签名。
	HeaderSignature = "X-Internal-Signature"
	// DefaultMaxSkew 允许的最大时钟偏差。
	DefaultMaxSkew = 30 * time.Second
)

var (
	// ErrMissingHeaders 表示缺少时间戳或签名请求头。
	ErrMissingHeaders = errors.New("missing internal auth headers")
	// ErrInvalidTimestamp 表示时间戳格式非法。
	ErrInvalidTimestamp = errors.New("invalid internal timestamp")
	// ErrTimestampExpired 表示时间戳超出 ±30s 允许窗口。
	ErrTimestampExpired = errors.New("internal timestamp outside allowed window")
	// ErrInvalidSignature 表示 HMAC 签名校验失败。
	ErrInvalidSignature = errors.New("invalid internal signature")
)

// Sign 使用共享密钥对请求方法、路径、时间戳与请求体生成 HMAC-SHA256 十六进制签名。
func Sign(secret []byte, timestampUnix int64, method, path string, body []byte) string {
	bodySum := sha256.Sum256(body)
	canonical := fmt.Sprintf("%d\n%s\n%s\n%s",
		timestampUnix,
		strings.ToUpper(method),
		path,
		hex.EncodeToString(bodySum[:]),
	)
	mac := hmac.New(sha256.New, secret)
	if _, err := mac.Write([]byte(canonical)); err != nil {
		panic(fmt.Sprintf("hmac write failed: %v", err))
	}
	return hex.EncodeToString(mac.Sum(nil))
}

// SignRequest 为出站 HTTP 请求写入 X-Internal-Timestamp 与 X-Internal-Signature 头。
func SignRequest(req *http.Request, secret []byte, body []byte, now time.Time) {
	ts := now.UTC().Unix()
	sig := Sign(secret, ts, req.Method, req.URL.Path, body)
	req.Header.Set(HeaderTimestamp, strconv.FormatInt(ts, 10))
	req.Header.Set(HeaderSignature, sig)
}

// Verify 校验入站请求的 ±30s 时间戳窗口与常量时间 HMAC 签名。
func Verify(secret []byte, timestampRaw, signatureRaw, method, path string, body []byte, now time.Time, maxSkew time.Duration) error {
	if maxSkew <= 0 {
		maxSkew = DefaultMaxSkew
	}
	tsStr := strings.TrimSpace(timestampRaw)
	sigStr := strings.TrimSpace(signatureRaw)
	if tsStr == "" || sigStr == "" {
		return ErrMissingHeaders
	}

	tsUnix, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return fmt.Errorf("%w: %s", ErrInvalidTimestamp, err.Error())
	}

	diff := now.UTC().Sub(time.Unix(tsUnix, 0).UTC())
	if diff > maxSkew || diff < -maxSkew {
		return fmt.Errorf("%w: skew=%s", ErrTimestampExpired, diff.Truncate(time.Second))
	}

	expectedHex := Sign(secret, tsUnix, method, path, body)
	expectedBytes, err := hex.DecodeString(expectedHex)
	if err != nil {
		return fmt.Errorf("decode expected signature: %w", err)
	}
	providedBytes, err := hex.DecodeString(sigStr)
	if err != nil {
		return ErrInvalidSignature
	}
	if !hmac.Equal(expectedBytes, providedBytes) {
		return ErrInvalidSignature
	}
	return nil
}

// Middleware 返回强制校验 HMAC 签名的 HTTP 中间件。
func Middleware(secret []byte, nowFn func() time.Time, maxSkew time.Duration, next http.Handler) http.Handler {
	if nowFn == nil {
		nowFn = time.Now
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "read request body failed", http.StatusBadRequest)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))

		verifyErr := Verify(
			secret,
			r.Header.Get(HeaderTimestamp),
			r.Header.Get(HeaderSignature),
			r.Method,
			r.URL.Path,
			body,
			nowFn(),
			maxSkew,
		)
		if verifyErr != nil {
			http.Error(w, verifyErr.Error(), http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}
