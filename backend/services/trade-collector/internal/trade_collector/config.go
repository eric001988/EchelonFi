// Package trade_collector 实现全量（原生 + HIP-3 371+ 币种）行情切片与已收盘 K 线采集。
// 彻底无 TRADE_STREAM：经显式列名批写器直刷 ClickHouse echelonfi.market_trades_slice 与 echelonfi.candles。
package trade_collector

import (
	"fmt"
	"os"
	"strings"
	"time"

	"echelonfi/internal/platform/config"
	"echelonfi/pkg/hlsdk"
	"echelonfi/pkg/marketcandles"
	"echelonfi/pkg/netpool"
)

const (
	// ServiceName 为 collector.shard_leases 中的 service_name 枚举值。
	ServiceName = "trade_collector"
	// TaskTradesSlice 为全量成交切片水位 task_type。
	TaskTradesSlice = "hl_trades_slice"
	// TaskCandles 为 K 线水位 task_type。
	TaskCandles = "hl_candles"

	// DefaultNetwork 为默认采集网络。
	DefaultNetwork = string(hlsdk.NetworkMainnet)
	// DefaultShardCount 为默认分片数（4~8）。
	DefaultShardCount = 4
	// DefaultLeaseTTL 为分片租约过期时长。
	DefaultLeaseTTL = 10 * time.Second
	// DefaultRenewInterval 为分片租约续期周期。
	DefaultRenewInterval = 3 * time.Second
	// DefaultWarmupDuration 为步骤 1 WS 预热稳定时长。
	DefaultWarmupDuration = 2 * time.Second
	// DefaultOverlapDuration 为步骤 3 双活重叠时长（3~5s）。
	DefaultOverlapDuration = 3 * time.Second
	// DefaultFlushInterval 为 CH 批刷定时周期（拉长至 3s 降低小批写入风暴）。
	DefaultFlushInterval = 3 * time.Second
	// DefaultMaxBatchRows 为 CH 单批最大行数。
	DefaultMaxBatchRows = 5000
	// DefaultRingBufferCap 为内存环形缓冲上限。
	DefaultRingBufferCap = 50000
	// DefaultFlushTimeout 为单批刷盘超时上限。
	DefaultFlushTimeout = 10 * time.Second
	// DefaultMaxRetries 为末次刷盘重试上限。
	DefaultMaxRetries = 3
	// DefaultRetryBaseDelay 为刷盘重试初始退避。
	DefaultRetryBaseDelay = 200 * time.Millisecond
	// DefaultCandleSyncInterval 为已收盘 K 线轮询周期。
	DefaultCandleSyncInterval = 60 * time.Second
	// DefaultBackfillLookbackMs 为窄窗回补默认向前重叠毫秒数（5s）。
	DefaultBackfillLookbackMs int64 = 5000
	// DefaultDrainTimeout 为停机排水超时上限。
	DefaultDrainTimeout = 35 * time.Second
	// DefaultCandleConcurrency 为 K 线同步与历史回补的受控并发协程数。
	DefaultCandleConcurrency = 6
	// DefaultHistoryBackfillDays 为历史 K 线深度滚动回补目标天数（0 表示关闭）。
	DefaultHistoryBackfillDays = 180
	// DefaultHistoryBackfillCoinsPerCycle 为每轮滚动历史回补的最大任务数。
	DefaultHistoryBackfillCoinsPerCycle = 10
	// DefaultCandleWriteBatchRows 为 ClickHouse candles 单批写入最大行数（控制内存峰值）。
	DefaultCandleWriteBatchRows = 200
)

// Config 描述 trade_collector 运行参数。
type Config struct {
	InstanceID         string
	Network            string
	ShardIndex         int
	ShardCount         int
	LeaseTTL           time.Duration
	RenewInterval      time.Duration
	WarmupDuration     time.Duration
	OverlapDuration    time.Duration
	FlushInterval      time.Duration
	MaxBatchRows       int
	RingBufferCap      int
	FlushTimeout       time.Duration
	MaxRetries         int
	RetryBaseDelay     time.Duration
	CandleIntervals              []string
	CandleSyncInterval           time.Duration
	CandleConcurrency            int
	HistoryBackfillDays          int
	HistoryBackfillCoinsPerCycle int
	CandleWriteBatchRows         int
	FallbackCandles              marketcandles.Config
	ProxyPool                    netpool.Config
	BackfillLookbackMs           int64
	DrainTimeout                 time.Duration
	WSURL                        string
	APIURL                       string
}

// DefaultConfig 返回默认配置。
func DefaultConfig() Config {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "local"
	}
	netCfg := hlsdk.GetNetworkConfig(hlsdk.NetworkMainnet)
	return Config{
		InstanceID:         fmt.Sprintf("trade-collector-%s-%d", host, os.Getpid()),
		Network:            DefaultNetwork,
		ShardIndex:         0,
		ShardCount:         DefaultShardCount,
		LeaseTTL:           DefaultLeaseTTL,
		RenewInterval:      DefaultRenewInterval,
		WarmupDuration:     DefaultWarmupDuration,
		OverlapDuration:    DefaultOverlapDuration,
		FlushInterval:      DefaultFlushInterval,
		MaxBatchRows:       DefaultMaxBatchRows,
		RingBufferCap:      DefaultRingBufferCap,
		FlushTimeout:       DefaultFlushTimeout,
		MaxRetries:         DefaultMaxRetries,
		RetryBaseDelay:     DefaultRetryBaseDelay,
		CandleIntervals:              []string{"15m", "1h", "4h"},
		CandleSyncInterval:           DefaultCandleSyncInterval,
		CandleConcurrency:            DefaultCandleConcurrency,
		HistoryBackfillDays:          DefaultHistoryBackfillDays,
		HistoryBackfillCoinsPerCycle: DefaultHistoryBackfillCoinsPerCycle,
		CandleWriteBatchRows:         DefaultCandleWriteBatchRows,
		FallbackCandles:              marketcandles.DefaultConfig(),
		BackfillLookbackMs:           DefaultBackfillLookbackMs,
		DrainTimeout:                 DefaultDrainTimeout,
		WSURL:                        netCfg.WSURL,
		APIURL:                       netCfg.APIURL,
	}
}

// LoadConfigFromEnv 从环境变量加载 trade_collector 配置。
func LoadConfigFromEnv() (Config, error) {
	cfg := DefaultConfig()
	cfg.InstanceID = config.String("TRADE_COLLECTOR_INSTANCE_ID", cfg.InstanceID)
	cfg.Network = strings.ToLower(config.String("TRADE_COLLECTOR_NETWORK", config.String("SIGNAL_NETWORK", cfg.Network)))

	netMode := hlsdk.NetworkMainnet
	if cfg.Network == string(hlsdk.NetworkTestnet) {
		netMode = hlsdk.NetworkTestnet
	}
	netCfg := hlsdk.GetNetworkConfig(netMode)
	cfg.WSURL = config.String("TRADE_COLLECTOR_WS_URL", netCfg.WSURL)
	cfg.APIURL = config.String("TRADE_COLLECTOR_API_URL", netCfg.APIURL)

	var err error
	if cfg.ShardIndex, err = config.Int("TRADE_COLLECTOR_SHARD_INDEX", cfg.ShardIndex); err != nil {
		return Config{}, fmt.Errorf("load shard index: %w", err)
	}
	if cfg.ShardCount, err = config.Int("TRADE_COLLECTOR_SHARD_COUNT", cfg.ShardCount); err != nil {
		return Config{}, fmt.Errorf("load shard count: %w", err)
	}
	if cfg.MaxBatchRows, err = config.Int("TRADE_COLLECTOR_MAX_BATCH_ROWS", cfg.MaxBatchRows); err != nil {
		return Config{}, fmt.Errorf("load max batch rows: %w", err)
	}
	if cfg.RingBufferCap, err = config.Int("TRADE_COLLECTOR_RING_BUFFER_CAP", cfg.RingBufferCap); err != nil {
		return Config{}, fmt.Errorf("load ring buffer cap: %w", err)
	}
	if cfg.LeaseTTL, err = config.Duration("TRADE_COLLECTOR_LEASE_TTL", cfg.LeaseTTL); err != nil {
		return Config{}, fmt.Errorf("load lease ttl: %w", err)
	}
	if cfg.RenewInterval, err = config.Duration("TRADE_COLLECTOR_RENEW_INTERVAL", cfg.RenewInterval); err != nil {
		return Config{}, fmt.Errorf("load renew interval: %w", err)
	}
	if cfg.WarmupDuration, err = config.Duration("TRADE_COLLECTOR_WARMUP_DURATION", cfg.WarmupDuration); err != nil {
		return Config{}, fmt.Errorf("load warmup duration: %w", err)
	}
	if cfg.OverlapDuration, err = config.Duration("TRADE_COLLECTOR_OVERLAP_DURATION", cfg.OverlapDuration); err != nil {
		return Config{}, fmt.Errorf("load overlap duration: %w", err)
	}
	if cfg.FlushInterval, err = config.Duration("TRADE_COLLECTOR_FLUSH_INTERVAL", cfg.FlushInterval); err != nil {
		return Config{}, fmt.Errorf("load flush interval: %w", err)
	}
	if cfg.CandleSyncInterval, err = config.Duration("TRADE_COLLECTOR_CANDLE_SYNC_INTERVAL", cfg.CandleSyncInterval); err != nil {
		return Config{}, fmt.Errorf("load candle sync interval: %w", err)
	}
	if cfg.DrainTimeout, err = config.Duration("TRADE_COLLECTOR_DRAIN_TIMEOUT", cfg.DrainTimeout); err != nil {
		return Config{}, fmt.Errorf("load drain timeout: %w", err)
	}
	if cfg.CandleConcurrency, err = config.Int("TRADE_COLLECTOR_CANDLE_CONCURRENCY", cfg.CandleConcurrency); err != nil {
		return Config{}, fmt.Errorf("load candle concurrency: %w", err)
	}
	if cfg.HistoryBackfillDays, err = config.Int("TRADE_COLLECTOR_HISTORY_BACKFILL_DAYS", cfg.HistoryBackfillDays); err != nil {
		return Config{}, fmt.Errorf("load history backfill days: %w", err)
	}
	if cfg.HistoryBackfillCoinsPerCycle, err = config.Int("TRADE_COLLECTOR_HISTORY_BACKFILL_COINS_PER_CYCLE", cfg.HistoryBackfillCoinsPerCycle); err != nil {
		return Config{}, fmt.Errorf("load history backfill coins per cycle: %w", err)
	}
	if cfg.CandleWriteBatchRows, err = config.Int("TRADE_COLLECTOR_CANDLE_WRITE_BATCH_ROWS", cfg.CandleWriteBatchRows); err != nil {
		return Config{}, fmt.Errorf("load candle write batch rows: %w", err)
	}
	if cfg.FallbackCandles, err = marketcandles.LoadConfigFromEnv("TRADE_COLLECTOR"); err != nil {
		return Config{}, fmt.Errorf("load fallback candle config: %w", err)
	}
	if cfg.ProxyPool, err = netpool.LoadFromEnv("TRADE_COLLECTOR_HTTP_PROXY_POOL"); err != nil {
		return Config{}, fmt.Errorf("load proxy pool config: %w", err)
	}
	if raw := strings.TrimSpace(os.Getenv("TRADE_COLLECTOR_CANDLE_INTERVALS")); raw != "" {
		intervals := make([]string, 0)
		for _, part := range strings.Split(raw, ",") {
			if iv := strings.TrimSpace(part); iv != "" {
				intervals = append(intervals, iv)
			}
		}
		if len(intervals) > 0 {
			cfg.CandleIntervals = intervals
		}
	}
	return cfg.normalized()
}

func (c Config) normalized() (Config, error) {
	def := DefaultConfig()
	if strings.TrimSpace(c.InstanceID) == "" {
		c.InstanceID = def.InstanceID
	}
	c.Network = strings.ToLower(strings.TrimSpace(c.Network))
	if c.Network == "" {
		c.Network = def.Network
	}
	if c.Network != string(hlsdk.NetworkMainnet) && c.Network != string(hlsdk.NetworkTestnet) {
		return Config{}, fmt.Errorf("trade_collector: invalid network %q (must be mainnet or testnet)", c.Network)
	}
	if c.ShardCount < 1 || c.ShardCount > 64 {
		return Config{}, fmt.Errorf("trade_collector: invalid shard_count %d (must be 1..64)", c.ShardCount)
	}
	if c.ShardIndex < 0 || c.ShardIndex >= c.ShardCount {
		return Config{}, fmt.Errorf("trade_collector: invalid shard_index %d for shard_count %d", c.ShardIndex, c.ShardCount)
	}
	if c.LeaseTTL <= 0 {
		c.LeaseTTL = def.LeaseTTL
	}
	if c.RenewInterval <= 0 {
		c.RenewInterval = def.RenewInterval
	}
	if c.WarmupDuration < 0 {
		c.WarmupDuration = def.WarmupDuration
	}
	if c.OverlapDuration < 0 {
		c.OverlapDuration = def.OverlapDuration
	}
	if c.FlushInterval <= 0 {
		c.FlushInterval = def.FlushInterval
	}
	if c.MaxBatchRows <= 0 {
		c.MaxBatchRows = def.MaxBatchRows
	}
	if c.RingBufferCap < c.MaxBatchRows {
		c.RingBufferCap = c.MaxBatchRows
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
	if len(c.CandleIntervals) == 0 {
		c.CandleIntervals = def.CandleIntervals
	}
	if c.CandleSyncInterval <= 0 {
		c.CandleSyncInterval = def.CandleSyncInterval
	}
	if c.BackfillLookbackMs <= 0 {
		c.BackfillLookbackMs = def.BackfillLookbackMs
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = def.DrainTimeout
	}
	if c.CandleConcurrency < 1 {
		c.CandleConcurrency = def.CandleConcurrency
	} else if c.CandleConcurrency > 32 {
		c.CandleConcurrency = 32
	}
	if c.HistoryBackfillDays < 0 {
		c.HistoryBackfillDays = 0
	}
	if c.HistoryBackfillCoinsPerCycle < 0 {
		c.HistoryBackfillCoinsPerCycle = 0
	}
	if c.CandleWriteBatchRows <= 0 {
		c.CandleWriteBatchRows = def.CandleWriteBatchRows
	}
	fbNorm, err := c.FallbackCandles.Normalized()
	if err != nil {
		return Config{}, err
	}
	c.FallbackCandles = fbNorm
	return c, nil
}

// ShardID 返回符合 collector.shard_leases 主键规范的租约标识。
func (c Config) ShardID() string {
	return fmt.Sprintf("%s:%s:%d", ServiceName, c.Network, c.ShardIndex)
}

// ShardScopeKey 返回 collector.sync_watermarks 的分片 scope_key。
func (c Config) ShardScopeKey() string {
	return fmt.Sprintf("shard:%d", c.ShardIndex)
}
