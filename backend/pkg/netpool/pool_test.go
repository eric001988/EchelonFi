package netpool

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestLoadFromEnv_AndSummaryRedaction(t *testing.T) {
	t.Setenv("TEST_POOL", "")
	t.Setenv(FallbackEnvKey, "")
	cfg, err := LoadFromEnv("TEST_POOL")
	if err != nil {
		t.Fatalf("empty LoadFromEnv: %v", err)
	}
	if cfg.Enabled() || cfg.Summary() != "direct" {
		t.Fatalf("expected direct empty config, got %+v", cfg)
	}

	t.Setenv("TEST_POOL", "http://alice:s3cr3t@127.0.0.1:8080, socks5://127.0.0.1:1080, direct, direct")
	t.Setenv(CooldownEnvKey, "45s")
	cfg, err = LoadFromEnv("TEST_POOL")
	if err != nil {
		t.Fatalf("valid LoadFromEnv: %v", err)
	}
	if len(cfg.Endpoints) != 3 {
		t.Fatalf("expected 3 deduplicated endpoints, got %d (%v)", len(cfg.Endpoints), cfg.Endpoints)
	}
	if cfg.Cooldown != 45*time.Second {
		t.Fatalf("expected 45s cooldown, got %v", cfg.Cooldown)
	}
	summary := cfg.Summary()
	if strings.Contains(summary, "s3cr3t") || strings.Contains(summary, "alice") {
		t.Fatalf("summary leaked proxy credentials: %s", summary)
	}
	if !strings.Contains(summary, "pool(3):") {
		t.Fatalf("unexpected summary format: %s", summary)
	}

	t.Setenv("TEST_POOL", "ftp://127.0.0.1:21")
	if _, err = LoadFromEnv("TEST_POOL"); err == nil {
		t.Fatalf("expected error for unsupported proxy scheme")
	}
}

func TestTransport_RoundRobinAnd429Cooldown(t *testing.T) {
	var hitsA, hitsB atomic.Int32
	var return429A atomic.Bool

	proxyA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitsA.Add(1)
		if return429A.Load() {
			w.Header().Set("Retry-After", "10")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte("rate limited"))
			return
		}
		_, _ = w.Write([]byte("A"))
	}))
	defer proxyA.Close()

	proxyB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitsB.Add(1)
		_, _ = w.Write([]byte("B"))
	}))
	defer proxyB.Close()

	tr, err := NewTransport(Config{
		Endpoints: []string{proxyA.URL, proxyB.URL},
		Cooldown:  2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	now := time.Now()
	tr.nowFn = func() time.Time { return now }

	cli := &http.Client{Transport: tr, Timeout: 5 * time.Second}
	doReq := func() (int, string) {
		t.Helper()
		resp, reqErr := cli.Get("http://example.invalid/ping")
		if reqErr != nil {
			t.Fatalf("GET failed: %v", reqErr)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(body)
	}

	// 1. 正常 Round-Robin 轮询两个代理。
	_, b1 := doReq()
	_, b2 := doReq()
	if b1 != "A" || b2 != "B" {
		t.Fatalf("expected A then B, got %q, %q", b1, b2)
	}

	// 2. A 返回 429 后进入冷却，后续请求应连续命中健康出口 B。
	return429A.Store(true)
	code, _ := doReq()
	if code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 from A, got %d", code)
	}
	for range 3 {
		c, b := doReq()
		if c != http.StatusOK || b != "B" {
			t.Fatalf("expected cooled-down traffic routed to B, got code=%d body=%q", c, b)
		}
	}
	if hitsA.Load() != 2 || hitsB.Load() != 4 {
		t.Fatalf("unexpected hit counts A=%d B=%d", hitsA.Load(), hitsB.Load())
	}

	// 3. 冷却时间（Retry-After=10s）过后自动恢复 A。
	return429A.Store(false)
	now = now.Add(11 * time.Second)
	var sawA bool
	for range 2 {
		_, b := doReq()
		if b == "A" {
			sawA = true
		}
	}
	if !sawA {
		t.Fatalf("expected proxy A recovered after cooldown")
	}
}
