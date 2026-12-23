// Package outbox_relay 实现全系统唯一的 ops.msg_outbox 中继投递器。
// 严禁其他业务进程自轮询 Outbox 表。
package outbox_relay

import (
	"fmt"
	"os"
	"strings"
	"time"

	"echelonfi/internal/platform/config"
)

const (
	// DefaultPollInterval 为空轮询间隔。
	DefaultPollInterval = 200 * time.Millisecond
	// DefaultBatchSize 为单次 SKIP LOCKED 抢占批量。
	DefaultBatchSize int32 = 32
	// DefaultMaxAttempts 为最大发布尝试次数，超限标 dead 并投 dlq.<subject>。
	DefaultMaxAttempts int32 = 5
	// DefaultBaseBackoff 为失败重试初始指数退避时长。
	DefaultBaseBackoff = 2 * time.Second
	// DefaultMaxBackoff 为失败重试指数退避上限。
	DefaultMaxBackoff = 60 * time.Second
	// DefaultSendTimeout 为单条消息发布至 NATS JetStream 的超时上限。
	DefaultSendTimeout = 5 * time.Second
	// DefaultDrainTimeout 为优雅停机排水超时。
	DefaultDrainTimeout = 30 * time.Second
	// DefaultDLQPrefix 为死信主题前缀。
	DefaultDLQPrefix = "dlq."
)

// Config 描述 outbox-relay 运行参数。
type Config struct {
	InstanceID      string
	PollInterval    time.Duration
	BatchSize       int32
	MaxAttempts     int32
	BaseBackoff     time.Duration
	MaxBackoff      time.Duration
	SendTimeout     time.Duration
	DrainTimeout    time.Duration
	DLQPrefix       string
	ContractDigests []string
}

// DefaultConfig 返回默认配置。
func DefaultConfig() Config {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "local"
	}
	return Config{
		InstanceID:   fmt.Sprintf("outbox-relay-%s-%d", host, os.Getpid()),
		PollInterval: DefaultPollInterval,
		BatchSize:    DefaultBatchSize,
		MaxAttempts:  DefaultMaxAttempts,
		BaseBackoff:  DefaultBaseBackoff,
		MaxBackoff:   DefaultMaxBackoff,
		SendTimeout:  DefaultSendTimeout,
		DrainTimeout: DefaultDrainTimeout,
		DLQPrefix:    DefaultDLQPrefix,
	}
}

// LoadConfigFromEnv 从环境变量加载 outbox-relay 配置。
func LoadConfigFromEnv() (Config, error) {
	cfg := DefaultConfig()
	cfg.InstanceID = config.String("OUTBOX_RELAY_INSTANCE_ID", cfg.InstanceID)
	cfg.DLQPrefix = config.String("OUTBOX_RELAY_DLQ_PREFIX", cfg.DLQPrefix)

	var err error
	if cfg.PollInterval, err = config.Duration("OUTBOX_RELAY_POLL_INTERVAL", cfg.PollInterval); err != nil {
		return Config{}, fmt.Errorf("load outbox_relay poll interval: %w", err)
	}
	if cfg.BaseBackoff, err = config.Duration("OUTBOX_RELAY_BASE_BACKOFF", cfg.BaseBackoff); err != nil {
		return Config{}, fmt.Errorf("load outbox_relay base backoff: %w", err)
	}
	if cfg.MaxBackoff, err = config.Duration("OUTBOX_RELAY_MAX_BACKOFF", cfg.MaxBackoff); err != nil {
		return Config{}, fmt.Errorf("load outbox_relay max backoff: %w", err)
	}
	if cfg.SendTimeout, err = config.Duration("OUTBOX_RELAY_SEND_TIMEOUT", cfg.SendTimeout); err != nil {
		return Config{}, fmt.Errorf("load outbox_relay send timeout: %w", err)
	}
	if cfg.DrainTimeout, err = config.Duration("OUTBOX_RELAY_DRAIN_TIMEOUT", cfg.DrainTimeout); err != nil {
		return Config{}, fmt.Errorf("load outbox_relay drain timeout: %w", err)
	}
	batchSize, err := config.Int("OUTBOX_RELAY_BATCH_SIZE", int(cfg.BatchSize))
	if err != nil {
		return Config{}, fmt.Errorf("load outbox_relay batch size: %w", err)
	}
	cfg.BatchSize = int32(batchSize) //nolint:gosec // 配置校验限制正整数范围
	maxAttempts, err := config.Int("OUTBOX_RELAY_MAX_ATTEMPTS", int(cfg.MaxAttempts))
	if err != nil {
		return Config{}, fmt.Errorf("load outbox_relay max attempts: %w", err)
	}
	cfg.MaxAttempts = int32(maxAttempts) //nolint:gosec // 配置校验限制正整数范围

	if raw := strings.TrimSpace(os.Getenv("OUTBOX_RELAY_CONTRACT_DIGESTS")); raw != "" {
		parts := strings.Split(raw, ",")
		digests := make([]string, 0, len(parts))
		for _, p := range parts {
			if d := strings.TrimSpace(p); d != "" {
				digests = append(digests, d)
			}
		}
		cfg.ContractDigests = digests
	}
	return cfg.normalized(), nil
}

func (c Config) normalized() Config {
	def := DefaultConfig()
	if strings.TrimSpace(c.InstanceID) == "" {
		c.InstanceID = def.InstanceID
	}
	if c.PollInterval <= 0 {
		c.PollInterval = def.PollInterval
	}
	if c.BatchSize <= 0 {
		c.BatchSize = def.BatchSize
	}
	if c.MaxAttempts <= 0 {
		c.MaxAttempts = def.MaxAttempts
	}
	if c.BaseBackoff <= 0 {
		c.BaseBackoff = def.BaseBackoff
	}
	if c.MaxBackoff < c.BaseBackoff {
		c.MaxBackoff = c.BaseBackoff
	}
	if c.SendTimeout <= 0 {
		c.SendTimeout = def.SendTimeout
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = def.DrainTimeout
	}
	if strings.TrimSpace(c.DLQPrefix) == "" {
		c.DLQPrefix = def.DLQPrefix
	}
	return c
}
