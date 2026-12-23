// Package vaultcore 编译器级隔离金库核心密钥边界（Privy 主密钥、Key Quorum、RS256 私钥与 KEK 信封加密）。
package vaultcore

import (
	"context"
	"errors"
	"fmt"
	"sync"
)

// KeyBoundary 定义金库核心安全边界契约。
type KeyBoundary interface {
	HealthCheck(ctx context.Context) error
}

// ErrVaultClosed 表示金库核心已被擦除并关闭。
var ErrVaultClosed = errors.New("vaultcore is closed and keys cleared")

// VaultCore 聚合编译器级隔离的金库全部敏感材料与外部桥接依赖。
type VaultCore struct {
	mu      sync.RWMutex
	closed  bool
	keyring *Keyring
	jwt     *JWTSigner
	privy   PrivyBridge
	chain   ChainAgentReader
	policy  WithdrawDenyPolicy
}

// Options 描述构建 VaultCore 所需的参数。
type Options struct {
	Keyring *Keyring
	JWT     *JWTSigner
	Privy   PrivyBridge
	Chain   ChainAgentReader
	Policy  WithdrawDenyPolicy
}

// NewVaultCore 校验并创建 VaultCore 实例。
func NewVaultCore(opts Options) (*VaultCore, error) {
	if opts.Keyring == nil {
		return nil, errors.New("vaultcore keyring is required")
	}
	if opts.JWT == nil {
		return nil, errors.New("vaultcore jwt signer is required")
	}
	policy := opts.Policy
	if policy.Action == "" {
		policy = DefaultWithdrawDenyPolicy()
	}
	if err := policy.Validate(); err != nil {
		return nil, fmt.Errorf("validate withdraw deny policy: %w", err)
	}
	if err := opts.Keyring.HealthCheck(context.Background()); err != nil {
		return nil, fmt.Errorf("keyring startup self-check: %w", err)
	}
	return &VaultCore{
		keyring: opts.Keyring,
		jwt:     opts.JWT,
		privy:   opts.Privy,
		chain:   opts.Chain,
		policy:  policy,
	}, nil
}

// Keyring 返回受隔离的 KEK 管理器。
func (v *VaultCore) Keyring() *Keyring {
	return v.keyring
}

// JWTSigner 返回 RS256 签发器。
func (v *VaultCore) JWTSigner() *JWTSigner {
	return v.jwt
}

// Privy 返回 Privy 桥接实例（可能为 nil，表示未启用外部 Privy 调用）。
func (v *VaultCore) Privy() PrivyBridge {
	return v.privy
}

// Chain 返回链上 Agent 只读查询器（可能为 nil）。
func (v *VaultCore) Chain() ChainAgentReader {
	return v.chain
}

// Policy 返回强制生效的 Withdraw Deny Policy。
func (v *VaultCore) Policy() WithdrawDenyPolicy {
	return v.policy
}

// HealthCheck 校验金库核心未关闭且 KEK 隔离约束持续有效。
func (v *VaultCore) HealthCheck(ctx context.Context) error {
	v.mu.RLock()
	closed := v.closed
	v.mu.RUnlock()
	if closed {
		return ErrVaultClosed
	}
	if err := v.keyring.HealthCheck(ctx); err != nil {
		return fmt.Errorf("keyring health check: %w", err)
	}
	if err := v.policy.Validate(); err != nil {
		return fmt.Errorf("policy health check: %w", err)
	}
	return nil
}

// Clear 擦除金库内存中的全部敏感密钥材料（KEK 与 RS256 私钥）。
func (v *VaultCore) Clear() {
	v.mu.Lock()
	if v.closed {
		v.mu.Unlock()
		return
	}
	v.closed = true
	v.mu.Unlock()

	if v.keyring != nil {
		v.keyring.Clear()
	}
	if v.jwt != nil {
		v.jwt.Clear()
	}
}
