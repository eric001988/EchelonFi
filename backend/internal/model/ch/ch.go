// Package ch 提供 ClickHouse 原生连接、显式列名批量写入与元数据状态查询封装。
// 所有业务查询禁止对 ReplacingMergeTree 基表使用 FINAL，须走 LIMIT 1 BY 分区裁剪视图。
package ch

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
)

const (
	// DefaultNativeAddr 为 0.0.2 独立 ClickHouse 原生 TCP 端口。
	DefaultNativeAddr = "127.0.0.1:29000"
	// DefaultDatabase 为默认主数据库名。
	DefaultDatabase = "echelonfi"
	// DefaultUser 为默认连接账号名。
	DefaultUser = "default"
	// DefaultMaxOpenConns 约束 ClickHouse 连接池最大并发连接数。
	DefaultMaxOpenConns = 8
	// DefaultMaxIdleConns 约束 ClickHouse 连接池空闲连接数。
	DefaultMaxIdleConns = 4
	// DefaultDialTimeout 为原生 TCP 建连超时。
	DefaultDialTimeout = 5 * time.Second
	// DefaultReadTimeout 为单次查询读取超时。
	DefaultReadTimeout = 30 * time.Second

	// DiskWarningFreePctThreshold 为磁盘可用率预警阈值（Yellow < 25%）。
	DiskWarningFreePctThreshold = 25.0
	// DiskLowFreePctThreshold 为磁盘可用率 P1 低水位告警阈值（Orange < 15%）。
	DiskLowFreePctThreshold = 15.0
	// DiskEmergencyFreePctThreshold 为磁盘可用率 P0 熔断阈值（Red < 8%）。
	DiskEmergencyFreePctThreshold = 8.0
)

// DiskAlertLevel 表示磁盘空间水位告警级别。
type DiskAlertLevel string

const (
	// DiskAlertOK 表示可用率 >= 25%。
	DiskAlertOK DiskAlertLevel = "ok"
	// DiskAlertWarning 表示可用率处于 [15%, 25%)。
	DiskAlertWarning DiskAlertLevel = "warning"
	// DiskAlertCritical 表示可用率处于 [8%, 15%)，触发 LowDiskAlert。
	DiskAlertCritical DiskAlertLevel = "critical"
	// DiskAlertEmergency 表示可用率 < 8%，触发 LowDiskAlert 与熔断。
	DiskAlertEmergency DiskAlertLevel = "emergency"
)

// ErrEmptyNativeAddr 表示未配置 ClickHouse 原生 TCP 地址。
var ErrEmptyNativeAddr = errors.New("clickhouse native address is empty")

// BatchWriter 定义显式列名批量写入契约。
type BatchWriter interface {
	Flush(ctx context.Context) error
}

// Config 定义 ClickHouse 原生 TCP 客户端配置。
type Config struct {
	NativeAddr   string
	Database     string
	User         string
	Password     string
	MaxOpenConns int
	MaxIdleConns int
	DialTimeout  time.Duration
	ReadTimeout  time.Duration
}

// LoadConfigFromEnv 从环境变量加载 ClickHouse 原生连接配置。
// 支持 CH_NATIVE_ADDR、CH_DATABASE、CH_USER、CH_PASSWORD。
func LoadConfigFromEnv() Config {
	addr := strings.TrimSpace(os.Getenv("CH_NATIVE_ADDR"))
	if addr == "" {
		addr = DefaultNativeAddr
	}
	db := strings.TrimSpace(os.Getenv("CH_DATABASE"))
	if db == "" {
		db = DefaultDatabase
	}
	user := strings.TrimSpace(os.Getenv("CH_USER"))
	if user == "" {
		user = DefaultUser
	}

	maxOpen := parseEnvPositiveInt("CH_MAX_OPEN_CONNS", DefaultMaxOpenConns)
	maxIdle := parseEnvPositiveInt("CH_MAX_IDLE_CONNS", DefaultMaxIdleConns)
	if maxIdle > maxOpen {
		maxIdle = maxOpen
	}

	return Config{
		NativeAddr:   addr,
		Database:     db,
		User:         user,
		Password:     os.Getenv("CH_PASSWORD"),
		MaxOpenConns: maxOpen,
		MaxIdleConns: maxIdle,
		DialTimeout:  DefaultDialTimeout,
		ReadTimeout:  DefaultReadTimeout,
	}
}

func parseEnvPositiveInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	val, err := strconv.Atoi(raw)
	if err != nil || val <= 0 {
		return fallback
	}
	return val
}

func (c Config) withDefaults() Config {
	if c.Database == "" {
		c.Database = DefaultDatabase
	}
	if c.User == "" {
		c.User = DefaultUser
	}
	if c.MaxOpenConns <= 0 {
		c.MaxOpenConns = DefaultMaxOpenConns
	}
	if c.MaxIdleConns <= 0 {
		c.MaxIdleConns = DefaultMaxIdleConns
	}
	if c.MaxIdleConns > c.MaxOpenConns {
		c.MaxIdleConns = c.MaxOpenConns
	}
	if c.DialTimeout <= 0 {
		c.DialTimeout = DefaultDialTimeout
	}
	if c.ReadTimeout <= 0 {
		c.ReadTimeout = DefaultReadTimeout
	}
	return c
}

// Client 封装 ClickHouse 原生 TCP（LZ4 压缩）连接池与只读元数据查询。
type Client struct {
	conn driver.Conn
	cfg  Config
}

// Open 建立并探活 ClickHouse 原生 TCP 连接池（LZ4 压缩、MaxOpenConns=8、MaxIdleConns=4）。
func Open(ctx context.Context, cfg Config) (*Client, error) {
	cfg = cfg.withDefaults()
	cfg.NativeAddr = strings.TrimSpace(cfg.NativeAddr)
	if cfg.NativeAddr == "" {
		return nil, ErrEmptyNativeAddr
	}

	conn, err := clickhouse.Open(&clickhouse.Options{
		Addr: []string{cfg.NativeAddr},
		Auth: clickhouse.Auth{
			Database: cfg.Database,
			Username: cfg.User,
			Password: cfg.Password,
		},
		Compression: &clickhouse.Compression{
			Method: clickhouse.CompressionLZ4,
		},
		DialTimeout:     cfg.DialTimeout,
		ReadTimeout:     cfg.ReadTimeout,
		MaxOpenConns:    cfg.MaxOpenConns,
		MaxIdleConns:    cfg.MaxIdleConns,
		ConnMaxLifetime: 30 * time.Minute,
	})
	if err != nil {
		return nil, fmt.Errorf("open clickhouse native conn: %w", err)
	}

	if pingErr := conn.Ping(ctx); pingErr != nil {
		if closeErr := conn.Close(); closeErr != nil {
			return nil, fmt.Errorf("ping clickhouse %s: %w (close: %w)", cfg.NativeAddr, pingErr, closeErr)
		}
		return nil, fmt.Errorf("ping clickhouse %s: %w", cfg.NativeAddr, pingErr)
	}

	return &Client{conn: conn, cfg: cfg}, nil
}

// Conn 返回底层原生驱动连接，供 L5 内部构建批写器与视图查询。
func (c *Client) Conn() driver.Conn {
	return c.conn
}

// Ping 执行轻量连通性探测。
func (c *Client) Ping(ctx context.Context) error {
	if err := c.conn.Ping(ctx); err != nil {
		return fmt.Errorf("clickhouse ping: %w", err)
	}
	return nil
}

// Close 关闭 ClickHouse 原生连接池。
func (c *Client) Close() error {
	if err := c.conn.Close(); err != nil {
		return fmt.Errorf("clickhouse close: %w", err)
	}
	return nil
}

// TableRowCount 表示基于 system.parts 元数据的毫秒级近似行数与压缩统计。
type TableRowCount struct {
	Table             string
	ApproxRows        uint64
	BytesOnDisk       uint64
	BytesUncompressed uint64
	CompressRatio     float64
	ActiveParts       uint64
	MinPartitionTime  time.Time
	MaxPartitionTime  time.Time
	LastModifiedAt    time.Time
}

const queryTableRowCountsSQL = `
SELECT
    table,
    sum(rows) AS approx_rows,
    sum(bytes_on_disk) AS total_bytes_on_disk,
    sum(data_uncompressed_bytes) AS total_bytes_uncompressed,
    coalesce(round(total_bytes_uncompressed / nullIf(total_bytes_on_disk, 0), 2), 0.0) AS compress_ratio,
    count() AS active_parts,
    min(min_time) AS min_partition_time,
    max(max_time) AS max_partition_time,
    max(modification_time) AS last_modified_at
FROM system.parts
WHERE active = 1
  AND database = @database
GROUP BY table
ORDER BY total_bytes_on_disk DESC`

// GetTableRowCounts 通过 system.parts 毫秒级获取指定库各表近似行数与磁盘占用（零全表扫）。
func (c *Client) GetTableRowCounts(ctx context.Context, database string) (result []TableRowCount, retErr error) {
	db := strings.TrimSpace(database)
	if db == "" {
		db = c.cfg.Database
	}

	rows, err := c.conn.Query(ctx, queryTableRowCountsSQL, clickhouse.Named("database", db))
	if err != nil {
		return nil, fmt.Errorf("query system.parts for %s: %w", db, err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close system.parts rows: %w", closeErr)
		}
	}()

	result = make([]TableRowCount, 0)
	for rows.Next() {
		var item TableRowCount
		if scanErr := rows.Scan(
			&item.Table,
			&item.ApproxRows,
			&item.BytesOnDisk,
			&item.BytesUncompressed,
			&item.CompressRatio,
			&item.ActiveParts,
			&item.MinPartitionTime,
			&item.MaxPartitionTime,
			&item.LastModifiedAt,
		); scanErr != nil {
			return nil, fmt.Errorf("scan system.parts row: %w", scanErr)
		}
		result = append(result, item)
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate system.parts rows: %w", iterErr)
	}
	return result, nil
}

// DiskWatermark 表示 system.disks 单盘容量、使用率与低水位告警状态。
type DiskWatermark struct {
	Name            string
	Path            string
	TotalSpaceBytes uint64
	FreeSpaceBytes  uint64
	UnreservedBytes uint64
	EffectiveFree   uint64
	FreePct         float64
	UsedPct         float64
	LowDiskAlert    bool
	AlertLevel      DiskAlertLevel
}

// ComputeDiskWatermark 按 least(free_space, unreserved_space) 口径计算磁盘使用率与告警标记。
func ComputeDiskWatermark(name, path string, totalSpace, freeSpace, unreservedSpace uint64) DiskWatermark {
	effectiveFree := min(freeSpace, unreservedSpace)
	if effectiveFree > totalSpace {
		effectiveFree = totalSpace
	}

	var freePct float64
	var usedPct float64
	if totalSpace > 0 {
		freePct = float64(effectiveFree) * 100.0 / float64(totalSpace)
		usedPct = 100.0 - freePct
	}

	level := DiskAlertOK
	if totalSpace > 0 {
		switch {
		case freePct < DiskEmergencyFreePctThreshold:
			level = DiskAlertEmergency
		case freePct < DiskLowFreePctThreshold:
			level = DiskAlertCritical
		case freePct < DiskWarningFreePctThreshold:
			level = DiskAlertWarning
		}
	}

	return DiskWatermark{
		Name:            name,
		Path:            path,
		TotalSpaceBytes: totalSpace,
		FreeSpaceBytes:  freeSpace,
		UnreservedBytes: unreservedSpace,
		EffectiveFree:   effectiveFree,
		FreePct:         freePct,
		UsedPct:         usedPct,
		LowDiskAlert:    totalSpace > 0 && freePct < DiskLowFreePctThreshold,
		AlertLevel:      level,
	}
}

const queryDiskWatermarksSQL = `
SELECT
    name,
    path,
    total_space,
    free_space,
    unreserved_space
FROM system.disks
ORDER BY name`

// GetDiskWatermarks 读取 system.disks 并返回各挂载盘总/可用/使用率与 <15% 低水位告警标记。
func (c *Client) GetDiskWatermarks(ctx context.Context) (result []DiskWatermark, retErr error) {
	rows, err := c.conn.Query(ctx, queryDiskWatermarksSQL)
	if err != nil {
		return nil, fmt.Errorf("query system.disks: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close system.disks rows: %w", closeErr)
		}
	}()

	result = make([]DiskWatermark, 0)
	for rows.Next() {
		var name, path string
		var totalSpace, freeSpace, unreservedSpace uint64
		if scanErr := rows.Scan(&name, &path, &totalSpace, &freeSpace, &unreservedSpace); scanErr != nil {
			return nil, fmt.Errorf("scan system.disks row: %w", scanErr)
		}
		result = append(result, ComputeDiskWatermark(name, path, totalSpace, freeSpace, unreservedSpace))
	}
	if iterErr := rows.Err(); iterErr != nil {
		return nil, fmt.Errorf("iterate system.disks rows: %w", iterErr)
	}
	return result, nil
}
