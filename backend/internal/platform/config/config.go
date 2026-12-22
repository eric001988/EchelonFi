// Package config 提供通用环境变量读取与默认开发端口定义。
package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// 默认开发监听端口（与旧实例隔离）。
const (
	DefaultGatewayPort           = 4200
	DefaultGatewayInternalPort   = 4205
	DefaultGatewayMetricsPort    = 14200
	DefaultWhaleIngestPort       = 4201
	DefaultAccountVaultPort      = 4202
	DefaultRadarWorkerPort       = 4203
	DefaultIntelScraperPort      = 4204
	DefaultDecisionWorkerPort    = 4212
	DefaultCopyEnginePort        = 4206
	DefaultBacktestServicePort   = 4207
	DefaultResearchBundlePort    = 4207
	DefaultTradeCollectorPort    = 4208
	DefaultAIResearchServicePort = 4209
	DefaultAuditLoggerPort       = 4210
	DefaultOutboxRelayPort       = 4211
	DefaultWorkerBundlePort      = 4218
)

// ServiceConfig 描述薄启动器所需的通用运行配置。
type ServiceConfig struct {
	Name         string
	Addr         string
	InternalAddr string
	MetricsAddr  string
	DrainTimeout time.Duration
	LogLevel     string
}

// String 读取字符串环境变量；未设置或空白时返回默认值。
func String(key, fallback string) string {
	val, ok := os.LookupEnv(key)
	if !ok {
		return fallback
	}
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return fallback
	}
	return trimmed
}

// Int 读取整数环境变量；解析失败时返回默认值并给出显式错误供入口决定是否中止。
func Int(key string, fallback int) (int, error) {
	val, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(val) == "" {
		return fallback, nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(val))
	if err != nil {
		return fallback, fmt.Errorf("parse env %s as int: %w", key, err)
	}
	return n, nil
}

// Bool 读取布尔环境变量。
func Bool(key string, fallback bool) (bool, error) {
	val, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(val) == "" {
		return fallback, nil
	}
	b, err := strconv.ParseBool(strings.TrimSpace(val))
	if err != nil {
		return fallback, fmt.Errorf("parse env %s as bool: %w", key, err)
	}
	return b, nil
}

// Duration 读取时间间隔环境变量。
func Duration(key string, fallback time.Duration) (time.Duration, error) {
	val, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(val) == "" {
		return fallback, nil
	}
	d, err := time.ParseDuration(strings.TrimSpace(val))
	if err != nil {
		return fallback, fmt.Errorf("parse env %s as duration: %w", key, err)
	}
	return d, nil
}

// LoadServiceConfig 加载服务通用运行配置。
// 环境变量前缀为服务名转大写且将 '-' 替换为 '_'，例如 copy-engine -> COPY_ENGINE_ADDR。
func LoadServiceConfig(serviceName string, defaultPort int, defaultDrain time.Duration) (ServiceConfig, error) {
	LoadDotEnvOnce()
	prefix := strings.ToUpper(strings.ReplaceAll(serviceName, "-", "_"))
	defaultAddr := fmt.Sprintf("127.0.0.1:%d", defaultPort)
	addr := String(prefix+"_ADDR", String("LISTEN_ADDR", defaultAddr))

	drain, err := Duration(prefix+"_DRAIN_TIMEOUT", defaultDrain)
	if err != nil {
		return ServiceConfig{}, fmt.Errorf("load drain timeout for %s: %w", serviceName, err)
	}

	return ServiceConfig{
		Name:         serviceName,
		Addr:         addr,
		InternalAddr: String(prefix+"_INTERNAL_ADDR", ""),
		MetricsAddr:  String(prefix+"_METRICS_ADDR", ""),
		DrainTimeout: drain,
		LogLevel:     String("LOG_LEVEL", "info"),
	}, nil
}
