// Package netpool 提供纯标准库实现的轻量可选 HTTP 出口代理池（Round-Robin 轮询与 429/网络错误冷却）。
// 未配置任何代理时默认直连，零额外开销。
package netpool

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// DefaultCooldown 为出口命中 HTTP 429 或传输层错误后的默认冷却时间。
	DefaultCooldown = 60 * time.Second
	// MaxCooldown 为 Retry-After 覆盖冷却时间的上限。
	MaxCooldown = 5 * time.Minute
	// FallbackEnvKey 为共享采集出口代理池环境变量名。
	FallbackEnvKey = "COLLECTOR_HTTP_PROXY_POOL"
	// CooldownEnvKey 为代理出口冷却时长环境变量名。
	CooldownEnvKey = "COLLECTOR_HTTP_PROXY_COOLDOWN"
)

// Config 描述出口代理池配置。
type Config struct {
	Endpoints     []string
	Cooldown      time.Duration
	WeightPerSec  float64
	WeightBurst   float64
	DialContext   func(ctx context.Context, network, addr string) (net.Conn, error)
	CheckRedirect func(req *http.Request, via []*http.Request) error
}

type requestWeightKey struct{}
type pickedEndpointKey struct{}

func newBaseTransport(
	dialCtx func(ctx context.Context, network, addr string) (net.Conn, error),
	proxyFn func(*http.Request) (*url.URL, error),
) *http.Transport {
	if dialCtx == nil {
		dialCtx = (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	}
	return &http.Transport{
		Proxy:                 proxyFn,
		DialContext:           dialCtx,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       25 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}

// WithRequestWeight 将本次请求的限流权重写入 context，供 netpool.Transport 按出口独立加权扣减。
func WithRequestWeight(ctx context.Context, weight float64) context.Context {
	if weight <= 0 {
		weight = 1.0
	}
	return context.WithValue(ctx, requestWeightKey{}, weight)
}

// RequestWeight 从 context 读取请求限流权重（未设置或 <= 0 时默认 1.0）。
func RequestWeight(ctx context.Context) float64 {
	if ctx == nil {
		return 1.0
	}
	if w, ok := ctx.Value(requestWeightKey{}).(float64); ok && w > 0 {
		return w
	}
	return 1.0
}

// Enabled 返回是否配置了至少一个代理出口。
func (c Config) Enabled() bool {
	return len(c.Endpoints) > 0
}

// LoadFromEnv 按优先顺序从环境变量加载代理池配置。
// 若 envKey 与 COLLECTOR_HTTP_PROXY_POOL 均为空，则返回空配置（默认直连）。
func LoadFromEnv(envKey string) (Config, error) {
	raw := strings.TrimSpace(os.Getenv(envKey))
	if raw == "" && envKey != FallbackEnvKey {
		raw = strings.TrimSpace(os.Getenv(FallbackEnvKey))
	}
	cooldown := DefaultCooldown
	if cdRaw := strings.TrimSpace(os.Getenv(CooldownEnvKey)); cdRaw != "" {
		d, err := time.ParseDuration(cdRaw)
		if err != nil {
			return Config{}, fmt.Errorf("netpool: parse %s: %w", CooldownEnvKey, err)
		}
		if d > 0 {
			cooldown = min(d, MaxCooldown)
		}
	}
	if raw == "" {
		return Config{Cooldown: cooldown}, nil
	}

	parts := strings.Split(raw, ",")
	endpoints := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for _, part := range parts {
		ep := strings.TrimSpace(part)
		if ep == "" {
			continue
		}
		if strings.EqualFold(ep, "direct") {
			ep = "direct"
		} else {
			u, err := parseEndpointURL(ep)
			if err != nil {
				return Config{}, err
			}
			ep = u.String()
		}
		if _, dup := seen[ep]; dup {
			continue
		}
		seen[ep] = struct{}{}
		endpoints = append(endpoints, ep)
	}
	return Config{Endpoints: endpoints, Cooldown: cooldown}, nil
}

func parseEndpointURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("netpool: invalid proxy url")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, fmt.Errorf("netpool: unsupported proxy scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("netpool: proxy host is empty for %s", u.Redacted())
	}
	return u, nil
}

type poolEndpoint struct {
	label         string
	rt            *http.Transport
	cooldownUntil atomic.Int64

	rlMu       sync.Mutex
	tokens     float64
	lastRefill time.Time
}

// Transport 实现支持 Round-Robin、每出口独立加权令牌桶与 429/网络错误冷却的 http.RoundTripper。
type Transport struct {
	endpoints    []*poolEndpoint
	cooldown     time.Duration
	weightPerSec float64
	weightBurst  float64
	counter      atomic.Uint64
	nowFn        func() time.Time
	mu           sync.RWMutex
}

// NewTransport 根据配置创建出口代理池 Transport。
// 当未显式配置代理出口但设置了 WeightPerSec > 0 时，自动创建单 direct 出口以复用每出口独立加权限速与冷却。
func NewTransport(cfg Config) (*Transport, error) {
	rawEndpoints := cfg.Endpoints
	if len(rawEndpoints) == 0 {
		if cfg.WeightPerSec <= 0 {
			return nil, fmt.Errorf("netpool: empty endpoints")
		}
		rawEndpoints = []string{"direct"}
	}
	cd := cfg.Cooldown
	if cd <= 0 {
		cd = DefaultCooldown
	}
	var wps, burst float64
	if cfg.WeightPerSec > 0 {
		wps = cfg.WeightPerSec
		if cfg.WeightBurst > 0 {
			burst = cfg.WeightBurst
		} else {
			burst = max(wps, 1.0)
		}
	}
	now := time.Now()
	eps := make([]*poolEndpoint, 0, len(rawEndpoints))
	for _, raw := range rawEndpoints {
		if strings.EqualFold(strings.TrimSpace(raw), "direct") {
			eps = append(eps, &poolEndpoint{
				label:      "direct",
				rt:         newBaseTransport(cfg.DialContext, nil),
				tokens:     burst,
				lastRefill: now,
			})
			continue
		}
		u, err := parseEndpointURL(strings.TrimSpace(raw))
		if err != nil {
			return nil, err
		}
		eps = append(eps, &poolEndpoint{
			label:      redactEndpointLabel(u),
			rt:         newBaseTransport(nil, http.ProxyURL(u)),
			tokens:     burst,
			lastRefill: now,
		})
	}
	return &Transport{
		endpoints:    eps,
		cooldown:     min(cd, MaxCooldown),
		weightPerSec: wps,
		weightBurst:  burst,
		nowFn:        time.Now,
	}, nil
}

// Size 返回池中出口数量。
func (t *Transport) Size() int {
	if t == nil {
		return 0
	}
	return len(t.endpoints)
}

// Enabled 返回代理池是否启用。
func (t *Transport) Enabled() bool {
	return t != nil && len(t.endpoints) > 0
}

// Summary 返回脱敏后的出口摘要字符串（绝不泄露账密）。
func (t *Transport) Summary() string {
	if !t.Enabled() {
		return "direct"
	}
	labels := make([]string, len(t.endpoints))
	for i, ep := range t.endpoints {
		labels[i] = ep.label
	}
	return fmt.Sprintf("pool(%d):%s", len(labels), strings.Join(labels, ","))
}

// AllInCooldown 返回池内是否全部出口均处于冷却窗口中。
func (t *Transport) AllInCooldown() bool {
	if t == nil || len(t.endpoints) == 0 {
		return false
	}
	nowMs := t.nowFn().UnixMilli()
	for _, ep := range t.endpoints {
		if ep.cooldownUntil.Load() <= nowMs {
			return false
		}
	}
	return true
}

// Acquire 在外层长生命周期 ctx 上完成出口挑选与加权令牌预占位，避免排队耗时被 http.Client.Timeout 截断。
func (t *Transport) Acquire(ctx context.Context, weight float64) (context.Context, error) {
	if t == nil || len(t.endpoints) == 0 {
		return ctx, nil
	}
	if t.weightPerSec > 0 {
		idx, err := t.acquireEndpointIndex(ctx, weight)
		if err != nil {
			return nil, err
		}
		return context.WithValue(ctx, pickedEndpointKey{}, idx), nil
	}
	idx := t.pickIndex()
	return context.WithValue(ctx, pickedEndpointKey{}, idx), nil
}

// RoundTrip 按轮询选择首个未冷却（且开启权重限速时令牌充足）的出口发起单次请求；
// 若已通过 Acquire 在外层 ctx 预选出口则立即发包。多出口模式下故障/429 仅冷却该出口；
// 单出口模式下普通网络错误不触发冷却，429 冷却夹紧至 <= 15s（尊重更长的 Retry-After）。
func (t *Transport) RoundTrip(req *http.Request) (*http.Response, error) {
	var ep *poolEndpoint
	if idx, ok := req.Context().Value(pickedEndpointKey{}).(int); ok && idx >= 0 && idx < len(t.endpoints) {
		ep = t.endpoints[idx]
	} else if t.weightPerSec > 0 {
		pickedIdx, err := t.acquireEndpointIndex(req.Context(), RequestWeight(req.Context()))
		if err != nil {
			return nil, err
		}
		ep = t.endpoints[pickedIdx]
	} else {
		ep = t.endpoints[t.pickIndex()]
	}
	singleEndpoint := len(t.endpoints) == 1
	resp, err := ep.rt.RoundTrip(req)
	if err != nil {
		if !singleEndpoint && !errors.Is(err, context.Canceled) {
			t.markCooldown(ep, t.cooldown)
		}
		return nil, err
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		cd := t.cooldown
		ra := parseRetryAfter(resp.Header.Get("Retry-After"))
		if singleEndpoint {
			cd = min(cd, 15*time.Second)
		}
		if ra > cd {
			cd = min(ra, MaxCooldown)
		}
		t.markCooldown(ep, cd)
	}
	return resp, nil
}

func (t *Transport) acquireEndpointIndex(ctx context.Context, weight float64) (int, error) {
	if weight <= 0 {
		weight = 1.0
	}
	if weight > t.weightBurst {
		weight = t.weightBurst
	}
	n := len(t.endpoints)
	for {
		if err := ctx.Err(); err != nil {
			return 0, fmt.Errorf("netpool: acquire endpoint cancelled: %w", err)
		}
		now := t.nowFn()
		nowMs := now.UnixMilli()
		start := int((t.counter.Add(1) - 1) % uint64(n)) //nolint:gosec // 取模后严格 < len(t.endpoints)
		minWait := time.Duration(0)
		hasWait := false

		for offset := range n {
			idx := (start + offset) % n
			cand := t.endpoints[idx]
			cdUntil := cand.cooldownUntil.Load()
			if cdUntil > nowMs {
				wait := time.Duration(cdUntil-nowMs) * time.Millisecond
				if !hasWait || wait < minWait {
					minWait = wait
					hasWait = true
				}
				continue
			}
			cand.rlMu.Lock()
			elapsed := now.Sub(cand.lastRefill).Seconds()
			if elapsed > 0 {
				cand.tokens = min(t.weightBurst, cand.tokens+elapsed*t.weightPerSec)
				cand.lastRefill = now
			}
			if cand.tokens >= weight {
				cand.tokens -= weight
				cand.rlMu.Unlock()
				return idx, nil
			}
			deficit := weight - cand.tokens
			wait := time.Duration(deficit / t.weightPerSec * float64(time.Second))
			if wait < time.Millisecond {
				wait = time.Millisecond
			}
			cand.rlMu.Unlock()
			if !hasWait || wait < minWait {
				minWait = wait
				hasWait = true
			}
		}

		if !hasWait || minWait < time.Millisecond {
			minWait = time.Millisecond
		}
		timer := time.NewTimer(minWait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return 0, fmt.Errorf("netpool: rate limit wait cancelled: %w", ctx.Err())
		case <-timer.C:
		}
	}
}

func (t *Transport) pickIndex() int {
	n := len(t.endpoints)
	start := int((t.counter.Add(1) - 1) % uint64(n)) //nolint:gosec // 取模后严格 < len(t.endpoints)
	nowMs := t.nowFn().UnixMilli()

	earliestIdx := start
	var earliestUntil int64
	hasEarliest := false
	for offset := range n {
		idx := (start + offset) % n
		cand := t.endpoints[idx]
		until := cand.cooldownUntil.Load()
		if until <= nowMs {
			return idx
		}
		if !hasEarliest || until < earliestUntil {
			earliestIdx = idx
			earliestUntil = until
			hasEarliest = true
		}
	}
	// 所有出口均在冷却中时，兜底返回最快恢复的出口避免请求饿死。
	return earliestIdx
}

func (t *Transport) markCooldown(ep *poolEndpoint, d time.Duration) {
	t.mu.Lock()
	until := t.nowFn().Add(min(d, MaxCooldown)).UnixMilli()
	if until > ep.cooldownUntil.Load() {
		ep.cooldownUntil.Store(until)
	}
	t.mu.Unlock()
}

func redactEndpointLabel(u *url.URL) string {
	return u.Scheme + "://" + u.Host
}

func parseRetryAfter(header string) time.Duration {
	v := strings.TrimSpace(header)
	if v == "" {
		return 0
	}
	if secs, err := strconv.Atoi(v); err == nil && secs > 0 {
		return time.Duration(secs) * time.Second
	}
	return 0
}

// NewHTTPClient 构造带可选代理池（或独立加权令牌桶限速）的 HTTP 客户端；
// 统一使用全新构建的 HTTP/2 Transport，避免 Clone DefaultTransport 引发 TLS/ALPN 与 TLSNextProto 失配。
func NewHTTPClient(timeout time.Duration, cfg Config) (*http.Client, error) {
	if !cfg.Enabled() && cfg.WeightPerSec <= 0 {
		return &http.Client{
			Timeout:       timeout,
			Transport:     newBaseTransport(cfg.DialContext, http.ProxyFromEnvironment),
			CheckRedirect: cfg.CheckRedirect,
		}, nil
	}
	tr, err := NewTransport(cfg)
	if err != nil {
		return nil, err
	}
	return &http.Client{Timeout: timeout, Transport: tr, CheckRedirect: cfg.CheckRedirect}, nil
}

// Summary 返回配置级的脱敏摘要（仅输出数量与脱敏地址，绝不泄露密码）。
func (c Config) Summary() string {
	if !c.Enabled() {
		return "direct"
	}
	labels := make([]string, 0, len(c.Endpoints))
	for _, raw := range c.Endpoints {
		if strings.EqualFold(strings.TrimSpace(raw), "direct") {
			labels = append(labels, "direct")
			continue
		}
		if u, err := url.Parse(strings.TrimSpace(raw)); err == nil {
			labels = append(labels, redactEndpointLabel(u))
		} else {
			labels = append(labels, "invalid")
		}
	}
	return fmt.Sprintf("pool(%d):%s", len(labels), strings.Join(labels, ","))
}
