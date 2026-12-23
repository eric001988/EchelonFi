// Package whale_ingest 实现巨鲸 userFills 多 WS 连接池监听、启动恢复、30s 增量对账、
// 窄窗 REST 回补与单 PG 事务同写 engine.signals + ops.msg_outbox。
// 编译期彻底零 ClickHouse 依赖，严禁写入 market_trades_slice；物理隔离 signal_network 与 execution_network。
package whale_ingest

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"echelonfi/internal/platform/config"
	"echelonfi/pkg/hlsdk"
)

const (
	// ServiceName 为 collector.shard_leases 中的 service_name 枚举值。
	ServiceName = "whale_ingest"
	// WatermarkTaskType 为 collector.sync_watermarks 的 task_type 枚举值。
	WatermarkTaskType = "whale_signal_ingest"

	// MaxWhalesPerWSConn 为 Hyperliquid 单条 WS 连接 userFills 硬上限。
	MaxWhalesPerWSConn = 10
	// TargetWhalesPerShard 为单连接目标负载（预留 2 个热新增槽位减少抖动）。
	TargetWhalesPerShard = 8
	// MaxWSConnsPerProcess 为单实例 WS 连接上限。
	MaxWSConnsPerProcess = 64

	// DefaultReconcileInterval 为增量对账周期。
	DefaultReconcileInterval = 30 * time.Second
	// DefaultMaxOpenSignalAge 为开/加仓信号时效阈值（超龄标记 skipped_stale 不发 EXEC_FAST）。
	DefaultMaxOpenSignalAge = 30 * time.Second
	// DefaultBackfillMaxLookback 为冷启动/断线窄窗回补最大回溯窗口。
	DefaultBackfillMaxLookback = 15 * time.Minute
	// DefaultBackfillOverlap 为回补窗口相对水位线的向前重叠缓冲。
	DefaultBackfillOverlap = 5 * time.Second
	// DefaultBackfillRateLimitRPS 为 REST userFillsByTime 令牌桶默认限流。
	DefaultBackfillRateLimitRPS = 4
	// DefaultSnapshotSkewGrace 为实时 WS 过滤订阅前历史成交的时钟容差。
	DefaultSnapshotSkewGrace = 10 * time.Second
	// DefaultIdleConnTTL 为空置 WS 连接回收超时。
	DefaultIdleConnTTL = 60 * time.Second
	// DefaultLeaseTTL 为分片租约过期时长。
	DefaultLeaseTTL = 10 * time.Second
	// DefaultRenewInterval 为分片租约续期周期。
	DefaultRenewInterval = 3 * time.Second
	// DefaultDrainTimeout 为停机排水超时。
	DefaultDrainTimeout = 35 * time.Second
	// DefaultContractDigest 为默认 16 位占位契约摘要（生产由构建/schema 摘要注入）。
	DefaultContractDigest = "0000000000000000"
)

// ErrInvalidSignalNetwork 表示 signal_network 非法或未指定（仅允许 mainnet / testnet）。
var ErrInvalidSignalNetwork = errors.New("whale_ingest: signal_network must be mainnet or testnet")

// Config 描述 whale_ingest 运行参数（物理不含 execution_network，严禁跨网混用）。
type Config struct {
	InstanceID           string
	SignalNetwork        Network
	ShardIndex           int
	ShardCount           int
	MaxWhalesPerWSConn   int
	TargetWhalesPerShard int
	MaxWSConnsPerProcess int
	ReconcileInterval    time.Duration
	MaxOpenSignalAge     time.Duration
	BackfillMaxLookback  time.Duration
	BackfillOverlap      time.Duration
	BackfillRateLimitRPS int
	SnapshotSkewGrace    time.Duration
	IdleConnTTL          time.Duration
	LeaseTTL             time.Duration
	RenewInterval        time.Duration
	DrainTimeout         time.Duration
	ContractDigest       string
	SchemaFingerprint    string
	StaticWhales         []string
	WSURL                string
	APIURL               string
}

// DefaultConfig 返回默认主网信号接入配置。
func DefaultConfig() Config {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "local"
	}
	netCfg := hlsdk.GetNetworkConfig(hlsdk.NetworkMainnet)
	return Config{
		InstanceID:           fmt.Sprintf("whale-ingest-%s-%d", host, os.Getpid()),
		SignalNetwork:        NetworkMainnet,
		ShardIndex:           0,
		ShardCount:           1,
		MaxWhalesPerWSConn:   MaxWhalesPerWSConn,
		TargetWhalesPerShard: TargetWhalesPerShard,
		MaxWSConnsPerProcess: MaxWSConnsPerProcess,
		ReconcileInterval:    DefaultReconcileInterval,
		MaxOpenSignalAge:     DefaultMaxOpenSignalAge,
		BackfillMaxLookback:  DefaultBackfillMaxLookback,
		BackfillOverlap:      DefaultBackfillOverlap,
		BackfillRateLimitRPS: DefaultBackfillRateLimitRPS,
		SnapshotSkewGrace:    DefaultSnapshotSkewGrace,
		IdleConnTTL:          DefaultIdleConnTTL,
		LeaseTTL:             DefaultLeaseTTL,
		RenewInterval:        DefaultRenewInterval,
		DrainTimeout:         DefaultDrainTimeout,
		ContractDigest:       DefaultContractDigest,
		SchemaFingerprint:    DefaultContractDigest,
		WSURL:                netCfg.WSURL,
		APIURL:               netCfg.APIURL,
	}
}

// LoadConfigFromEnv 从环境变量加载 whale_ingest 配置。
// 严格仅读取 WHALE_INGEST_SIGNAL_NETWORK / SIGNAL_NETWORK，绝不读取 EXECUTION_NETWORK。
func LoadConfigFromEnv() (Config, error) {
	cfg := DefaultConfig()
	cfg.InstanceID = config.String("WHALE_INGEST_INSTANCE_ID", cfg.InstanceID)
	rawNet := config.String("WHALE_INGEST_SIGNAL_NETWORK", config.String("SIGNAL_NETWORK", string(NetworkMainnet)))
	netVal, err := ParseNetwork(rawNet)
	if err != nil {
		return Config{}, err
	}
	cfg.SignalNetwork = netVal

	hlMode := hlsdk.NetworkMainnet
	if cfg.SignalNetwork == NetworkTestnet {
		hlMode = hlsdk.NetworkTestnet
	}
	netCfg := hlsdk.GetNetworkConfig(hlMode)
	cfg.WSURL = config.String("WHALE_INGEST_WS_URL", netCfg.WSURL)
	cfg.APIURL = config.String("WHALE_INGEST_API_URL", netCfg.APIURL)
	cfg.ContractDigest = config.String("WHALE_INGEST_CONTRACT_DIGEST", cfg.ContractDigest)
	cfg.SchemaFingerprint = config.String("WHALE_INGEST_SCHEMA_FINGERPRINT", cfg.SchemaFingerprint)

	if cfg.ShardIndex, err = config.Int("WHALE_INGEST_SHARD_INDEX", cfg.ShardIndex); err != nil {
		return Config{}, fmt.Errorf("load shard index: %w", err)
	}
	if cfg.ShardCount, err = config.Int("WHALE_INGEST_SHARD_COUNT", cfg.ShardCount); err != nil {
		return Config{}, fmt.Errorf("load shard count: %w", err)
	}
	if cfg.BackfillRateLimitRPS, err = config.Int("WHALE_INGEST_BACKFILL_RPS", cfg.BackfillRateLimitRPS); err != nil {
		return Config{}, fmt.Errorf("load backfill rps: %w", err)
	}
	if cfg.ReconcileInterval, err = config.Duration("WHALE_INGEST_RECONCILE_INTERVAL", cfg.ReconcileInterval); err != nil {
		return Config{}, fmt.Errorf("load reconcile interval: %w", err)
	}
	if cfg.MaxOpenSignalAge, err = config.Duration("WHALE_INGEST_MAX_OPEN_SIGNAL_AGE", cfg.MaxOpenSignalAge); err != nil {
		return Config{}, fmt.Errorf("load max open signal age: %w", err)
	}
	if cfg.BackfillMaxLookback, err = config.Duration("WHALE_INGEST_BACKFILL_MAX_LOOKBACK", cfg.BackfillMaxLookback); err != nil {
		return Config{}, fmt.Errorf("load backfill max lookback: %w", err)
	}
	if cfg.DrainTimeout, err = config.Duration("WHALE_INGEST_DRAIN_TIMEOUT", cfg.DrainTimeout); err != nil {
		return Config{}, fmt.Errorf("load drain timeout: %w", err)
	}
	if rawWhales := strings.TrimSpace(os.Getenv("WHALE_INGEST_STATIC_WHALES")); rawWhales != "" {
		for _, item := range strings.Split(rawWhales, ",") {
			if addr := strings.TrimSpace(item); addr != "" {
				cfg.StaticWhales = append(cfg.StaticWhales, addr)
			}
		}
	}
	return cfg.normalized()
}

func (c Config) normalized() (Config, error) {
	def := DefaultConfig()
	if strings.TrimSpace(c.InstanceID) == "" {
		c.InstanceID = def.InstanceID
	}
	netVal, err := ParseNetwork(string(c.SignalNetwork))
	if err != nil {
		return Config{}, err
	}
	c.SignalNetwork = netVal
	if c.ShardCount < 1 || c.ShardCount > 64 {
		return Config{}, fmt.Errorf("whale_ingest: invalid shard_count %d", c.ShardCount)
	}
	if c.ShardIndex < 0 || c.ShardIndex >= c.ShardCount {
		return Config{}, fmt.Errorf("whale_ingest: invalid shard_index %d for shard_count %d", c.ShardIndex, c.ShardCount)
	}
	if c.MaxWhalesPerWSConn <= 0 || c.MaxWhalesPerWSConn > MaxWhalesPerWSConn {
		c.MaxWhalesPerWSConn = MaxWhalesPerWSConn
	}
	if c.TargetWhalesPerShard <= 0 || c.TargetWhalesPerShard > c.MaxWhalesPerWSConn {
		c.TargetWhalesPerShard = min(TargetWhalesPerShard, c.MaxWhalesPerWSConn)
	}
	if c.MaxWSConnsPerProcess <= 0 {
		c.MaxWSConnsPerProcess = MaxWSConnsPerProcess
	}
	if c.ReconcileInterval <= 0 {
		c.ReconcileInterval = def.ReconcileInterval
	}
	if c.MaxOpenSignalAge <= 0 {
		c.MaxOpenSignalAge = def.MaxOpenSignalAge
	}
	if c.BackfillMaxLookback <= 0 {
		c.BackfillMaxLookback = def.BackfillMaxLookback
	}
	if c.BackfillOverlap <= 0 {
		c.BackfillOverlap = def.BackfillOverlap
	}
	if c.BackfillRateLimitRPS <= 0 {
		c.BackfillRateLimitRPS = def.BackfillRateLimitRPS
	}
	if c.SnapshotSkewGrace < 0 {
		c.SnapshotSkewGrace = def.SnapshotSkewGrace
	}
	if c.IdleConnTTL <= 0 {
		c.IdleConnTTL = def.IdleConnTTL
	}
	if c.LeaseTTL <= 0 {
		c.LeaseTTL = def.LeaseTTL
	}
	if c.RenewInterval <= 0 {
		c.RenewInterval = def.RenewInterval
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = def.DrainTimeout
	}
	c.ContractDigest = ensureDigest16(c.ContractDigest)
	c.SchemaFingerprint = ensureDigest16(c.SchemaFingerprint)
	return c, nil
}

func ensureDigest16(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == 16 {
		return trimmed
	}
	return DefaultContractDigest
}

// ParseNetwork 校验 signal_network 枚举，严禁接受空串或未知网络。
func ParseNetwork(raw string) (Network, error) {
	switch Network(strings.ToLower(strings.TrimSpace(raw))) {
	case NetworkMainnet:
		return NetworkMainnet, nil
	case NetworkTestnet:
		return NetworkTestnet, nil
	default:
		return "", fmt.Errorf("%w: got %q", ErrInvalidSignalNetwork, raw)
	}
}
