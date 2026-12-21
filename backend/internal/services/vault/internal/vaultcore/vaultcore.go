// Package vaultcore 编译器级隔离金库核心密钥边界（Privy 主密钥、Key Quorum、RS256 私钥）。
package vaultcore

import "context"

// KeyBoundary 定义金库核心安全边界契约占位。
type KeyBoundary interface {
	HealthCheck(ctx context.Context) error
}
