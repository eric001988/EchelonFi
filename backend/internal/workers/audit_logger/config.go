// Package audit_logger 消费 NATS AUDIT_LOG（audit.>）并按显式列名批量写入 ClickHouse echelonfi.user_operation_logs。
package audit_logger

import (
	"fmt"
	"os"
	"strings"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/config"
)

const (
	// DefaultStream 为审计日志 JetStream 流名。
	DefaultStream = mq.StreamAuditLog
	// DefaultDurable 为 Durable Pull 消费者名。
	DefaultDurable = "audit-logger"
	// DefaultFilterSubject 为订阅主题通配符。
	DefaultFilterSubject = "audit.>"
	// DefaultBatchSize 为触发批刷的条数阈值。
	DefaultBatchSize = 500
	// DefaultBufferCap 为内存缓冲上限。
	DefaultBufferCap = 4096
	// DefaultFlushInterval 为定时刷盘间隔。
	DefaultFlushInterval = 250 * time.Millisecond
	// DefaultFlushTimeout 为单批刷盘超时上限。
	DefaultFlushTimeout = 10 * time.Second
	// DefaultMaxRetries 为单批写入失败最大重试次数。
	DefaultMaxRetries = 3
	// DefaultRetryBaseDelay 为重试初始退避间隔。
	DefaultRetryBaseDelay = 100 * time.Millisecond
	// DefaultDrainTimeout 为停机优雅排水超时上限。
	DefaultDrainTimeout = 30 * time.Second
)

// Config 描述 audit-logger 运行配置。
type Config struct {
	Stream         string
	Durable        string
	FilterSubject  string
	BatchSize      int
	BufferCap      int
	FlushInterval  time.Duration
	FlushTimeout   time.Duration
	MaxRetries     int
	RetryBaseDelay time.Duration
	DrainTimeout   time.Duration
	// OpsEventTypes 指定需额外同步写入 OpsSink（如 ops.user_operation_logs）的 operation_type 集合。
	OpsEventTypes []string
}

// DefaultConfig 返回默认配置。
func DefaultConfig() Config {
	return Config{
		Stream:         DefaultStream,
		Durable:        DefaultDurable,
		FilterSubject:  DefaultFilterSubject,
		BatchSize:      DefaultBatchSize,
		BufferCap:      DefaultBufferCap,
		FlushInterval:  DefaultFlushInterval,
		FlushTimeout:   DefaultFlushTimeout,
		MaxRetries:     DefaultMaxRetries,
		RetryBaseDelay: DefaultRetryBaseDelay,
		DrainTimeout:   DefaultDrainTimeout,
	}
}

// LoadConfigFromEnv 从环境变量加载 audit-logger 配置。
func LoadConfigFromEnv() (Config, error) {
	cfg := DefaultConfig()
	cfg.Stream = config.String("AUDIT_LOGGER_STREAM", cfg.Stream)
	cfg.Durable = config.String("AUDIT_LOGGER_DURABLE", cfg.Durable)
	cfg.FilterSubject = config.String("AUDIT_LOGGER_FILTER_SUBJECT", cfg.FilterSubject)

	var err error
	if cfg.BatchSize, err = config.Int("AUDIT_LOGGER_BATCH_SIZE", cfg.BatchSize); err != nil {
		return Config{}, fmt.Errorf("load audit_logger batch size: %w", err)
	}
	if cfg.BufferCap, err = config.Int("AUDIT_LOGGER_BUFFER_CAP", cfg.BufferCap); err != nil {
		return Config{}, fmt.Errorf("load audit_logger buffer cap: %w", err)
	}
	if cfg.MaxRetries, err = config.Int("AUDIT_LOGGER_MAX_RETRIES", cfg.MaxRetries); err != nil {
		return Config{}, fmt.Errorf("load audit_logger max retries: %w", err)
	}
	if cfg.FlushInterval, err = config.Duration("AUDIT_LOGGER_FLUSH_INTERVAL", cfg.FlushInterval); err != nil {
		return Config{}, fmt.Errorf("load audit_logger flush interval: %w", err)
	}
	if cfg.FlushTimeout, err = config.Duration("AUDIT_LOGGER_FLUSH_TIMEOUT", cfg.FlushTimeout); err != nil {
		return Config{}, fmt.Errorf("load audit_logger flush timeout: %w", err)
	}
	if cfg.RetryBaseDelay, err = config.Duration("AUDIT_LOGGER_RETRY_BASE_DELAY", cfg.RetryBaseDelay); err != nil {
		return Config{}, fmt.Errorf("load audit_logger retry base delay: %w", err)
	}
	if cfg.DrainTimeout, err = config.Duration("AUDIT_LOGGER_DRAIN_TIMEOUT", cfg.DrainTimeout); err != nil {
		return Config{}, fmt.Errorf("load audit_logger drain timeout: %w", err)
	}
	if raw := strings.TrimSpace(os.Getenv("AUDIT_LOGGER_OPS_EVENT_TYPES")); raw != "" {
		for _, item := range strings.Split(raw, ",") {
			if t := strings.TrimSpace(item); t != "" {
				cfg.OpsEventTypes = append(cfg.OpsEventTypes, t)
			}
		}
	}
	return cfg.normalized(), nil
}

func (c Config) normalized() Config {
	def := DefaultConfig()
	if strings.TrimSpace(c.Stream) == "" {
		c.Stream = def.Stream
	}
	if strings.TrimSpace(c.Durable) == "" {
		c.Durable = def.Durable
	}
	if strings.TrimSpace(c.FilterSubject) == "" {
		c.FilterSubject = def.FilterSubject
	}
	if c.BatchSize <= 0 {
		c.BatchSize = def.BatchSize
	}
	if c.BufferCap < c.BatchSize {
		c.BufferCap = c.BatchSize
	}
	if c.FlushInterval <= 0 {
		c.FlushInterval = def.FlushInterval
	}
	if c.FlushTimeout <= 0 {
		c.FlushTimeout = def.FlushTimeout
	}
	if c.MaxRetries < 0 {
		c.MaxRetries = def.MaxRetries
	}
	if c.RetryBaseDelay <= 0 {
		c.RetryBaseDelay = def.RetryBaseDelay
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = def.DrainTimeout
	}
	return c
}
