// Package netpool 提供纯标准库实现的轻量可选 HTTP 出口代理池（Round-Robin 轮询与 429/网络错误冷却）。
// 未配置任何代理时默认直连，零额外开销。
package netpool

import (
	"fmt"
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
	Endpoints []string
	Cooldown  time.Duration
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
}

// Transport 实现支持 Round-Robin 与 429/网络错误冷却的 http.RoundTripper。
type Transport struct {
	endpoints []*poolEndpoint
	cooldown  time.Duration
	counter   atomic.Uint64
	nowFn     func() time.Time
	mu        sync.RWMutex
}

// NewTransport 根据配置创建出口代理池 Transport。
func NewTransport(cfg Config) (*Transport, error) {
	if len(cfg.Endpoints) == 0 {
		return nil, fmt.Errorf("netpool: empty endpoints")
	}
	cd := cfg.Cooldown
	if cd <= 0 {
		cd = DefaultCooldown
	}
	eps := make([]*poolEndpoint, 0, len(cfg.Endpoints))
	for _, raw := range cfg.Endpoints {
		if strings.EqualFold(strings.TrimSpace(raw), "direct") {
			tr := http.DefaultTransport.(*http.Transport).Clone()
			tr.Proxy = nil
			tr.MaxIdleConnsPerHost = 8
			tr.IdleConnTimeout = 60 * time.Second
			eps = append(eps, &poolEndpoint{label: "direct", rt: tr})
			continue
		}
		u, err := parseEndpointURL(strings.TrimSpace(raw))
		if err != nil {
			return nil, err
		}
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.Proxy = http.ProxyURL(u)
		tr.MaxIdleConnsPerHost = 8
		tr.IdleConnTimeout = 60 * time.Second
		eps = append(eps, &poolEndpoint{label: redactEndpointLabel(u), rt: tr})
	}
	return &Transport{
		endpoints: eps,
		cooldown:  min(cd, MaxCooldown),
		nowFn:     time.Now,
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

// RoundTrip 按轮询选择首个未冷却出口发起单次请求；命中 429 或传输错误时更新冷却窗口。
// 不替上层静默重试，保持请求幂等性边界清晰。
func (t *Transport) RoundTrip(req *http.Request) (*http.Response, error) {
	ep := t.pick()
	resp, err := ep.rt.RoundTrip(req)
	if err != nil {
		t.markCooldown(ep, t.cooldown)
		return nil, err
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		cd := t.cooldown
		if ra := parseRetryAfter(resp.Header.Get("Retry-After")); ra > cd {
			cd = min(ra, MaxCooldown)
		}
		t.markCooldown(ep, cd)
	}
	return resp, nil
}

func (t *Transport) pick() *poolEndpoint {
	n := len(t.endpoints)
	start := int(t.counter.Add(1)-1) % n
	nowMs := t.nowFn().UnixMilli()

	var earliest *poolEndpoint
	var earliestUntil int64
	for offset := range n {
		cand := t.endpoints[(start+offset)%n]
		until := cand.cooldownUntil.Load()
		if until <= nowMs {
			return cand
		}
		if earliest == nil || until < earliestUntil {
			earliest = cand
			earliestUntil = until
		}
	}
	// 所有出口均在冷却中时，兜底返回最快恢复的出口避免请求饿死。
	return earliest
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

// NewHTTPClient 构造带可选代理池的 HTTP 客户端；配置为空时返回标准直连客户端。
func NewHTTPClient(timeout time.Duration, cfg Config) (*http.Client, error) {
	if !cfg.Enabled() {
		return &http.Client{Timeout: timeout}, nil
	}
	tr, err := NewTransport(cfg)
	if err != nil {
		return nil, err
	}
	return &http.Client{Timeout: timeout, Transport: tr}, nil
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
