package netpool

import (
	"context"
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

func TestTransport_PerEndpointWeightedTokensAndIsolated429(t *testing.T) {
	var hitsA, hitsB atomic.Int32
	var return429A atomic.Bool

	proxyA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitsA.Add(1)
		if return429A.Load() {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte("limited"))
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
		Endpoints:    []string{proxyA.URL, proxyB.URL},
		Cooldown:     5 * time.Second,
		WeightPerSec: 100, // 足够快以便验证单出口消耗/冷却
		WeightBurst:  40,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	cli := &http.Client{Transport: tr, Timeout: 5 * time.Second}

	doWeighted := func(w float64) (int, string) {
		t.Helper()
		req, reqErr := http.NewRequestWithContext(WithRequestWeight(context.Background(), w), http.MethodGet, "http://example.invalid/info", nil)
		if reqErr != nil {
			t.Fatalf("NewRequest: %v", reqErr)
		}
		resp, doErr := cli.Do(req)
		if doErr != nil {
			t.Fatalf("Do: %v", doErr)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(body)
	}

	// 单出口 A 命中 429 后，AllInCooldown 应为 false，且健康出口 B 继续放行。
	return429A.Store(true)
	code, _ := doWeighted(20)
	if code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 from A, got %d", code)
	}
	if tr.AllInCooldown() {
		t.Fatalf("expected AllInCooldown() == false when B is still healthy")
	}
	for range 3 {
		c, b := doWeighted(20)
		if c != http.StatusOK || b != "B" {
			t.Fatalf("expected traffic routed to healthy B, got code=%d body=%q", c, b)
		}
	}
	if hitsA.Load() != 1 || hitsB.Load() != 3 {
		t.Fatalf("unexpected hit counts A=%d B=%d", hitsA.Load(), hitsB.Load())
	}

	// 单 direct 出口模式：未配置 Endpoints 但配置 WeightPerSec > 0。
	directTr, err := NewTransport(Config{WeightPerSec: 1000, WeightBurst: 20})
	if err != nil {
		t.Fatalf("NewTransport direct weighted: %v", err)
	}
	if directTr.Size() != 1 || directTr.Summary() != "pool(1):direct" {
		t.Fatalf("unexpected direct weighted transport: size=%d summary=%s", directTr.Size(), directTr.Summary())
	}
}

func TestTransport_AcquireOutsideHTTPTimeoutAndSingleEndpointPolicy(t *testing.T) {
	var failNet atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failNet.Load() {
			hj, ok := w.(http.Hijacker)
			if ok {
				conn, _, err := hj.Hijack()
				if err == nil {
					_ = conn.Close()
					return
				}
			}
		}
		_, _ = w.Write([]byte("ok"))
	}))
	defer srv.Close()

	// 1. 验证 Acquire 排队耗时（> 80ms）不会被 http.Client{Timeout: 50ms} 截断。
	tr, err := NewTransport(Config{
		Endpoints:    []string{srv.URL},
		Cooldown:     60 * time.Second,
		WeightPerSec: 100, // 补 20 weight 需 200ms
		WeightBurst:  20,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	cli := &http.Client{Transport: tr, Timeout: 60 * time.Millisecond}

	doWithAcquire := func() error {
		ctx, acqErr := tr.Acquire(context.Background(), 20)
		if acqErr != nil {
			return acqErr
		}
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, "http://example.invalid/ping", nil)
		if reqErr != nil {
			return reqErr
		}
		resp, doErr := cli.Do(req)
		if doErr != nil {
			return doErr
		}
		_ = resp.Body.Close()
		return nil
	}

	if err = doWithAcquire(); err != nil {
		t.Fatalf("first acquire request failed: %v", err)
	}
	// 第二次需在外层等待约 200ms，远超 Client.Timeout=60ms，仍须成功！
	if err = doWithAcquire(); err != nil {
		t.Fatalf("second acquire request should not hit Client.Timeout while waiting for tokens: %v", err)
	}

	// 2. 单出口网络错误绝不进入冷却。
	failNet.Store(true)
	_ = doWithAcquire()
	if tr.AllInCooldown() {
		t.Fatalf("single endpoint must not cool down on transient network error")
	}

	// 3. NewHTTPClient 直连构造必须保持 HTTP/2 配置干净一致（无 Clone 失配）。
	directCli, err := NewHTTPClient(5*time.Second, Config{})
	if err != nil {
		t.Fatalf("NewHTTPClient: %v", err)
	}
	ht, ok := directCli.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("expected *http.Transport, got %T", directCli.Transport)
	}
	if !ht.ForceAttemptHTTP2 || ht.TLSClientConfig != nil || ht.TLSNextProto != nil {
		t.Fatalf("unexpected transport TLS/H2 state: ForceAttemptHTTP2=%v TLSClientConfig=%v TLSNextProto=%v",
			ht.ForceAttemptHTTP2, ht.TLSClientConfig, ht.TLSNextProto)
	}
}
