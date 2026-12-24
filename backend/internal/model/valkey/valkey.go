// Package valkey 提供缓存、固定窗口限流、UTC 日配额、告警防风暴与非资金分布式锁封装。
// Valkey 严禁充当资金 Fencing Token。
package valkey

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	vk "github.com/valkey-io/valkey-go"
)

const (
	// DefaultAddr 为 0.0.2 独立 Valkey 开发地址。
	DefaultAddr = "127.0.0.1:26379"
	// DefaultDialTimeout 为连接超时。
	DefaultDialTimeout = 5 * time.Second
	// DefaultStreamTicketTTL 为一次性 WS StreamTicket 默认有效期。
	DefaultStreamTicketTTL = 30 * time.Second

	streamTicketKeyPrefix = "stream:ticket:"
	alertDedupKeyPrefix   = "alert:cool:"
	quotaKeyPrefix        = "quota:gemini:"
	taskHeartbeatPrefix   = "ops:task_hb:"
	taskHeartbeatIndexKey = "ops:task_hb:index"
)

// TaskHeartbeat 为常驻微服务写入 Valkey 的秒级实时心跳快照（零 PG WAL 膨胀）。
type TaskHeartbeat struct {
	Service             string  `json:"service"`
	TaskKey             string  `json:"task_key"`
	State               string  `json:"state"`
	CurrentBatch        string  `json:"current_batch,omitempty"`
	ProgressDone        int64   `json:"progress_done"`
	ProgressTotal       *int64  `json:"progress_total,omitempty"`
	RatePerMin          float64 `json:"rate_per_min"`
	Backlog             int64   `json:"backlog"`
	LastHeartbeatMs     int64   `json:"last_heartbeat_ms"`
	LastSuccessMs       int64   `json:"last_success_ms,omitempty"`
	LastError           string  `json:"last_error,omitempty"`
	RetryBackoffUntilMs int64   `json:"retry_backoff_until_ms,omitempty"`
}

var (
	// ErrEmptyAddr 表示未配置 Valkey 地址。
	ErrEmptyAddr = errors.New("valkey address is empty")
	// ErrInvalidArgument 表示锁/配额/限流参数非法。
	ErrInvalidArgument = errors.New("invalid valkey argument")
	// ErrTicketNotFound 表示 StreamTicket 不存在、已消费或已过期。
	ErrTicketNotFound = errors.New("stream ticket not found or expired")
)

var (
	renewLockScript = vk.NewLuaScript(`
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0`)

	unlockScript = vk.NewLuaScript(`
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0`)

	consumeQuotaScript = vk.NewLuaScript(`
local cur = tonumber(redis.call("GET", KEYS[1]) or "0")
if cur >= tonumber(ARGV[1]) then
  return -1
end
local next_val = redis.call("INCR", KEYS[1])
if next_val == 1 then
  redis.call("EXPIREAT", KEYS[1], tonumber(ARGV[2]))
end
return next_val`)

	refundQuotaScript = vk.NewLuaScript(`
local cur = tonumber(redis.call("GET", KEYS[1]) or "0")
if cur <= 0 then
  return 0
end
return redis.call("DECR", KEYS[1])`)

	fixedWindowRateLimitScript = vk.NewLuaScript(`
local cur = tonumber(redis.call("GET", KEYS[1]) or "0")
if cur >= tonumber(ARGV[1]) then
  return {0, cur}
end
local next_val = redis.call("INCR", KEYS[1])
if next_val == 1 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return {1, next_val}`)
)

// Locker 定义非资金任务分布式锁契约（如单用户回测并发锁）。
type Locker interface {
	TryLock(ctx context.Context, key, owner string, ttl time.Duration) (bool, error)
	Renew(ctx context.Context, key, owner string, ttl time.Duration) (bool, error)
	Unlock(ctx context.Context, key, owner string) error
}

// Config 定义 Valkey 客户端配置。
type Config struct {
	Addr        string
	Password    string
	DB          int
	DialTimeout time.Duration
}

// LoadConfigFromEnv 从环境变量加载 Valkey 配置。
// 支持 VALKEY_ADDR、VALKEY_PASSWORD、VALKEY_DB。
func LoadConfigFromEnv() Config {
	addr := strings.TrimSpace(os.Getenv("VALKEY_ADDR"))
	if addr == "" {
		addr = DefaultAddr
	}
	db := 0
	if raw := strings.TrimSpace(os.Getenv("VALKEY_DB")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 {
			db = parsed
		}
	}
	return Config{
		Addr:        addr,
		Password:    os.Getenv("VALKEY_PASSWORD"),
		DB:          db,
		DialTimeout: DefaultDialTimeout,
	}
}

// QuotaResult 表示 Gemini UTC 自然日配额扣减/查询结果。
type QuotaResult struct {
	Allowed    bool
	Used       int64
	Remaining  int64
	Limit      int64
	RetryAfter time.Duration
}

// Client 封装 Valkey 连接与全部原子业务原语。
type Client struct {
	raw vk.Client
	cfg Config
}

var _ Locker = (*Client)(nil)

// Open 创建 Valkey 连接并执行 PING 探活。
// 默认关闭客户端缓存，保证锁、配额与一次性 GETDEL 票据强一致。
func Open(ctx context.Context, cfg Config) (*Client, error) {
	cfg.Addr = strings.TrimSpace(cfg.Addr)
	if cfg.Addr == "" {
		return nil, ErrEmptyAddr
	}
	if cfg.DialTimeout <= 0 {
		cfg.DialTimeout = DefaultDialTimeout
	}

	raw, err := vk.NewClient(vk.ClientOption{
		InitAddress:  []string{cfg.Addr},
		Password:     cfg.Password,
		SelectDB:     cfg.DB,
		DisableCache: true,
		Dialer:       vk.ClientOption{}.Dialer,
	})
	if err != nil {
		return nil, fmt.Errorf("open valkey client: %w", err)
	}
	c := &Client{raw: raw, cfg: cfg}
	if pingErr := c.Ping(ctx); pingErr != nil {
		raw.Close()
		return nil, fmt.Errorf("ping valkey %s: %w", cfg.Addr, pingErr)
	}
	return c, nil
}

// Ping 执行连通性探测。
func (c *Client) Ping(ctx context.Context) error {
	if err := c.raw.Do(ctx, c.raw.B().Ping().Build()).Error(); err != nil {
		return fmt.Errorf("valkey ping: %w", err)
	}
	return nil
}

// Close 关闭底层 Valkey 连接。
func (c *Client) Close() {
	c.raw.Close()
}

// Delete 删除指定键（供补偿或测试清理）。
func (c *Client) Delete(ctx context.Context, keys ...string) error {
	if len(keys) == 0 {
		return nil
	}
	if err := c.raw.Do(ctx, c.raw.B().Del().Key(keys...).Build()).Error(); err != nil {
		return fmt.Errorf("valkey del: %w", err)
	}
	return nil
}

// TryLock 执行 SET key owner NX PX ttl 抢占非资金分布式锁。
func (c *Client) TryLock(ctx context.Context, key, owner string, ttl time.Duration) (bool, error) {
	if key == "" || owner == "" || ttl <= 0 {
		return false, ErrInvalidArgument
	}
	cmd := c.raw.B().Set().Key(key).Value(owner).Nx().Px(ttl).Build()
	err := c.raw.Do(ctx, cmd).Error()
	if vk.IsValkeyNil(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("valkey trylock %s: %w", key, err)
	}
	return true, nil
}

// Renew 仅当锁当前值等于 owner 时原子续租。
func (c *Client) Renew(ctx context.Context, key, owner string, ttl time.Duration) (bool, error) {
	if key == "" || owner == "" || ttl <= 0 {
		return false, ErrInvalidArgument
	}
	ms := max(ttl.Milliseconds(), 1)
	res, err := renewLockScript.Exec(ctx, c.raw, []string{key}, []string{owner, strconv.FormatInt(ms, 10)}).AsInt64()
	if err != nil {
		return false, fmt.Errorf("valkey renew %s: %w", key, err)
	}
	return res == 1, nil
}

// Unlock 仅当锁当前值等于 owner 时原子释放（幂等，owner 不匹配不误删）。
func (c *Client) Unlock(ctx context.Context, key, owner string) error {
	if key == "" || owner == "" {
		return ErrInvalidArgument
	}
	if err := unlockScript.Exec(ctx, c.raw, []string{key}, []string{owner}).Error(); err != nil {
		return fmt.Errorf("valkey unlock %s: %w", key, err)
	}
	return nil
}

// QuotaKey 构造 Gemini UTC 自然日配额键。
func QuotaKey(userID string, utcNow time.Time) string {
	return quotaKeyPrefix + userID + ":" + utcNow.UTC().Format("20060102")
}

func nextUTCDayWindow(utcNow time.Time) (expireAtUnix int64, retryAfter time.Duration) {
	now := utcNow.UTC()
	nextMidnight := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
	expireAt := nextMidnight.Add(5 * time.Minute)
	return expireAt.Unix(), max(time.Until(nextMidnight), 0)
}

// ConsumeQuota 扣减 Gemini UTC 自然日配额。
// 当 cacheHit 为 true（命中 decision.prompt_cache）时仅读取现状，严禁扣减配额。
func (c *Client) ConsumeQuota(ctx context.Context, userID string, utcNow time.Time, limit int64, cacheHit bool) (QuotaResult, error) {
	if strings.TrimSpace(userID) == "" || limit <= 0 {
		return QuotaResult{}, ErrInvalidArgument
	}
	key := QuotaKey(userID, utcNow)
	expireAt, retryAfter := nextUTCDayWindow(utcNow)

	if cacheHit {
		used, err := c.getInt64OrZero(ctx, key)
		if err != nil {
			return QuotaResult{}, err
		}
		return QuotaResult{
			Allowed:   true,
			Used:      used,
			Remaining: max(limit-used, 0),
			Limit:     limit,
		}, nil
	}

	val, err := consumeQuotaScript.Exec(
		ctx,
		c.raw,
		[]string{key},
		[]string{strconv.FormatInt(limit, 10), strconv.FormatInt(expireAt, 10)},
	).AsInt64()
	if err != nil {
		return QuotaResult{}, fmt.Errorf("valkey consume quota %s: %w", key, err)
	}
	if val < 0 {
		return QuotaResult{
			Allowed:    false,
			Used:       limit,
			Remaining:  0,
			Limit:      limit,
			RetryAfter: retryAfter,
		}, nil
	}
	return QuotaResult{
		Allowed:   true,
		Used:      val,
		Remaining: max(limit-val, 0),
		Limit:     limit,
	}, nil
}

// RefundQuota 回退一次 Gemini UTC 自然日配额（最小夹紧至 0）。
func (c *Client) RefundQuota(ctx context.Context, userID string, utcNow time.Time) (int64, error) {
	if strings.TrimSpace(userID) == "" {
		return 0, ErrInvalidArgument
	}
	key := QuotaKey(userID, utcNow)
	val, err := refundQuotaScript.Exec(ctx, c.raw, []string{key}, nil).AsInt64()
	if err != nil {
		return 0, fmt.Errorf("valkey refund quota %s: %w", key, err)
	}
	return val, nil
}

func (c *Client) getInt64OrZero(ctx context.Context, key string) (int64, error) {
	val, err := c.raw.Do(ctx, c.raw.B().Get().Key(key).Build()).AsInt64()
	if vk.IsValkeyNil(err) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("valkey get %s: %w", key, err)
	}
	return val, nil
}

// AlertDedupKey 构造告警冷却抑制键。
func AlertDedupKey(dedupKey string) string {
	return alertDedupKeyPrefix + dedupKey
}

// AllowAlertDedup 判断给定 dedupKey 是否可发送告警（冷却窗内仅首条返回 true）。
func (c *Client) AllowAlertDedup(ctx context.Context, dedupKey string, cooldown time.Duration) (bool, error) {
	if strings.TrimSpace(dedupKey) == "" || cooldown <= 0 {
		return false, ErrInvalidArgument
	}
	cmd := c.raw.B().Set().Key(AlertDedupKey(dedupKey)).Value("1").Nx().Px(cooldown).Build()
	err := c.raw.Do(ctx, cmd).Error()
	if vk.IsValkeyNil(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("valkey alert dedup %s: %w", dedupKey, err)
	}
	return true, nil
}

// AllowRateLimit 执行固定窗口原子限流，返回是否放行与当前窗口计数。
func (c *Client) AllowRateLimit(ctx context.Context, bucket string, limit int64, window time.Duration) (bool, int64, error) {
	if strings.TrimSpace(bucket) == "" || limit <= 0 || window <= 0 {
		return false, 0, ErrInvalidArgument
	}
	ms := max(window.Milliseconds(), 1)
	arr, err := fixedWindowRateLimitScript.Exec(
		ctx,
		c.raw,
		[]string{bucket},
		[]string{strconv.FormatInt(limit, 10), strconv.FormatInt(ms, 10)},
	).AsIntSlice()
	if err != nil {
		return false, 0, fmt.Errorf("valkey rate limit %s: %w", bucket, err)
	}
	if len(arr) != 2 {
		return false, 0, fmt.Errorf("valkey rate limit %s: unexpected reply length %d", bucket, len(arr))
	}
	return arr[0] == 1, arr[1], nil
}

// StreamTicketKey 返回 ticket 哈希后的 Valkey 存储键，避免明文落入键空间。
func StreamTicketKey(ticket string) string {
	sum := sha256.Sum256([]byte(ticket))
	return streamTicketKeyPrefix + hex.EncodeToString(sum[:])
}

// IssueStreamTicket 签发 30s（或指定 TTL）一次性 WS 握手票据。
func (c *Client) IssueStreamTicket(ctx context.Context, payload []byte, ttl time.Duration) (string, time.Time, error) {
	if len(payload) == 0 {
		return "", time.Time{}, ErrInvalidArgument
	}
	if ttl <= 0 {
		ttl = DefaultStreamTicketTTL
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", time.Time{}, fmt.Errorf("generate stream ticket entropy: %w", err)
	}
	ticket := base64.RawURLEncoding.EncodeToString(raw)
	key := StreamTicketKey(ticket)
	cmd := c.raw.B().Set().Key(key).Value(string(payload)).Nx().Px(ttl).Build()
	if err := c.raw.Do(ctx, cmd).Error(); err != nil {
		return "", time.Time{}, fmt.Errorf("store stream ticket: %w", err)
	}
	return ticket, time.Now().UTC().Add(ttl), nil
}

// ConsumeStreamTicket 使用原子 GETDEL 核销一次性 WS 握手票据。
func (c *Client) ConsumeStreamTicket(ctx context.Context, ticket string) ([]byte, error) {
	if strings.TrimSpace(ticket) == "" {
		return nil, ErrTicketNotFound
	}
	key := StreamTicketKey(ticket)
	data, err := c.raw.Do(ctx, c.raw.B().Getdel().Key(key).Build()).AsBytes()
	if vk.IsValkeyNil(err) {
		return nil, ErrTicketNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("consume stream ticket: %w", err)
	}
	return data, nil
}

// RevokeToken 将已注销的 jti 或会话键写入 Valkey 吊销表直至自然过期（支撑多副本共享）。
func (c *Client) RevokeToken(ctx context.Context, jti string, expiresAt time.Time) error {
	trimmed := strings.TrimSpace(jti)
	if trimmed == "" {
		return nil
	}
	ttl := time.Until(expiresAt.UTC())
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	key := "rev:" + trimmed
	if err := c.raw.Do(ctx, c.raw.B().Set().Key(key).Value("1").Px(ttl).Build()).Error(); err != nil {
		return fmt.Errorf("valkey revoke token %s: %w", trimmed, err)
	}
	return nil
}

// IsTokenRevoked 查询 jti 或会话键是否在 Valkey 吊销期内。
func (c *Client) IsTokenRevoked(ctx context.Context, jti string) (bool, error) {
	trimmed := strings.TrimSpace(jti)
	if trimmed == "" {
		return false, nil
	}
	n, err := c.raw.Do(ctx, c.raw.B().Exists().Key("rev:"+trimmed).Build()).AsInt64()
	if err != nil {
		return false, fmt.Errorf("valkey check token revocation %s: %w", trimmed, err)
	}
	return n > 0, nil
}

// SetOnceNX 执行带过期时间的原子 SET NX，用于高危签名一次性防重放核销。
func (c *Client) SetOnceNX(ctx context.Context, key string, ttl time.Duration) (bool, error) {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" || ttl <= 0 {
		return false, ErrInvalidArgument
	}
	err := c.raw.Do(ctx, c.raw.B().Set().Key(trimmed).Value("1").Nx().Px(ttl).Build()).Error()
	if vk.IsValkeyNil(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("valkey set nx %s: %w", trimmed, err)
	}
	return true, nil
}

// SetTaskHeartbeat 将常驻任务秒级心跳写入 Valkey（默认 TTL 60s）并登记索引集合。
func (c *Client) SetTaskHeartbeat(ctx context.Context, hb TaskHeartbeat, ttl time.Duration) error {
	svc := strings.TrimSpace(hb.Service)
	tk := strings.TrimSpace(hb.TaskKey)
	if svc == "" || tk == "" {
		return ErrInvalidArgument
	}
	if ttl <= 0 {
		ttl = 60 * time.Second
	}
	if hb.LastHeartbeatMs <= 0 {
		hb.LastHeartbeatMs = time.Now().UTC().UnixMilli()
	}
	if strings.TrimSpace(hb.State) == "" {
		hb.State = "idle"
	}
	raw, err := json.Marshal(hb)
	if err != nil {
		return fmt.Errorf("marshal task heartbeat: %w", err)
	}
	key := taskHeartbeatPrefix + svc + ":" + tk
	if err := c.raw.Do(ctx, c.raw.B().Set().Key(key).Value(string(raw)).Px(ttl).Build()).Error(); err != nil {
		return fmt.Errorf("set task heartbeat %s: %w", key, err)
	}
	_ = c.raw.Do(ctx, c.raw.B().Sadd().Key(taskHeartbeatIndexKey).Member(key).Build()).Error()
	return nil
}

// ListTaskHeartbeats 批量读取所有未过期的常驻任务心跳并惰性清理失效索引项。
func (c *Client) ListTaskHeartbeats(ctx context.Context) ([]TaskHeartbeat, error) {
	keys, err := c.raw.Do(ctx, c.raw.B().Smembers().Key(taskHeartbeatIndexKey).Build()).AsStrSlice()
	if vk.IsValkeyNil(err) || len(keys) == 0 {
		return []TaskHeartbeat{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("list task heartbeat index: %w", err)
	}
	vals, err := c.raw.Do(ctx, c.raw.B().Mget().Key(keys...).Build()).AsStrSlice()
	if err != nil {
		return nil, fmt.Errorf("mget task heartbeats: %w", err)
	}
	out := make([]TaskHeartbeat, 0, len(vals))
	var expired []string
	for i, v := range vals {
		if v == "" {
			if i < len(keys) {
				expired = append(expired, keys[i])
			}
			continue
		}
		var hb TaskHeartbeat
		if json.Unmarshal([]byte(v), &hb) == nil {
			out = append(out, hb)
		}
	}
	if len(expired) > 0 {
		_ = c.raw.Do(ctx, c.raw.B().Srem().Key(taskHeartbeatIndexKey).Member(expired...).Build()).Error()
	}
	return out, nil
}

// StartHeartbeatLoop 在后台定时上报当前服务任务心跳至 Valkey（连接失败静默降级，不阻塞主业务）。
func StartHeartbeatLoop(ctx context.Context, service, taskKey string, interval time.Duration, build func() TaskHeartbeat) {
	if interval <= 0 {
		interval = 15 * time.Second
	}
	go func() {
		client, err := Open(ctx, LoadConfigFromEnv())
		if err != nil {
			return
		}
		defer client.Close()

		push := func() {
			hb := build()
			hb.Service = service
			hb.TaskKey = taskKey
			hb.LastHeartbeatMs = time.Now().UTC().UnixMilli()
			pCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			_ = client.SetTaskHeartbeat(pCtx, hb, 60*time.Second)
			cancel()
		}
		push()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				push()
			}
		}
	}()
}
