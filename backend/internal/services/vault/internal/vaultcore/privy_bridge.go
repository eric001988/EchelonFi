package vaultcore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ErrWithdrawDenyPolicyViolation 表示尝试绕过或放开 Withdraw Deny Policy 边界。
var ErrWithdrawDenyPolicyViolation = errors.New("withdraw deny policy violation")

// WithdrawDenyPolicy 声明 Privy 托管钱包服务端强绑定的提现拒绝策略。
// 严禁在 API/Agent 通道放行非用户显式主钱包签名的提现与资金转出。
type WithdrawDenyPolicy struct {
	Name        string   `json:"name"`
	Action      string   `json:"action"`
	DeniedOps   []string `json:"denied_ops"`
	AllowedOps  []string `json:"allowed_ops"`
	KeyQuorumID string   `json:"key_quorum_id,omitempty"`
}

// DefaultWithdrawDenyPolicy 返回默认的不可降级提现拒绝策略。
func DefaultWithdrawDenyPolicy() WithdrawDenyPolicy {
	return WithdrawDenyPolicy{
		Name:   "echelon-withdraw-deny-policy",
		Action: "DENY",
		DeniedOps: []string{
			"withdraw3",
			"usdSend",
			"spotSend",
			"sendAsset",
		},
		AllowedOps: []string{
			"approveAgent",
			"order",
			"cancel",
			"updateLeverage",
		},
	}
}

// Validate 校验策略必须显式 DENY 且包含所有受保护的提现与资产转出操作。
func (p WithdrawDenyPolicy) Validate() error {
	if strings.ToUpper(strings.TrimSpace(p.Action)) != "DENY" {
		return fmt.Errorf("%w: action must be DENY", ErrWithdrawDenyPolicyViolation)
	}
	deniedSet := make(map[string]struct{}, len(p.DeniedOps))
	for _, op := range p.DeniedOps {
		deniedSet[strings.TrimSpace(op)] = struct{}{}
	}
	requiredDenied := []string{"withdraw3", "usdSend", "spotSend", "sendAsset"}
	for _, op := range requiredDenied {
		if _, ok := deniedSet[op]; !ok {
			return fmt.Errorf("%w: missing required denied op %q", ErrWithdrawDenyPolicyViolation, op)
		}
	}
	for _, allowed := range p.AllowedOps {
		if _, conflict := deniedSet[strings.TrimSpace(allowed)]; conflict {
			return fmt.Errorf("%w: op %q cannot be both allowed and denied", ErrWithdrawDenyPolicyViolation, allowed)
		}
	}
	return nil
}

// Digest 返回规范化策略的 SHA-256 摘要（用于审计与配置比对）。
func (p WithdrawDenyPolicy) Digest() (string, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return "", fmt.Errorf("marshal withdraw deny policy: %w", err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

// PrivyWallet 描述 Privy 创建或查询得到的托管钱包结果。
type PrivyWallet struct {
	PrivyUserID string
	WalletID    string
	Address     string
}

// ApproveAgentRequest 描述经 Privy 签发批准 30d Hyperliquid API Agent 的请求。
type ApproveAgentRequest struct {
	IdempotencyKey string
	WalletID       string
	AccountAddress string
	AgentAddress   string
	AgentName      string
	Network        string
	ValidUntil     time.Time
}

// ReclaimFundsRequest 描述将隔离子账户资金归集回主资金账户的请求。
type ReclaimFundsRequest struct {
	IdempotencyKey       string
	SourceWalletID       string
	SourceAccountAddress string
	TargetFundingAddress string
	Network              string
}

// ReclaimFundsResult 描述回收归集执行结果。
type ReclaimFundsResult struct {
	AmountUSDC string
	TxHash     string
}

// WithdrawRequest 描述经主钱包显式签名校验后执行的提现请求。
type WithdrawRequest struct {
	IdempotencyKey     string
	SubjectID          string
	WalletID           string
	SourceAddress      string
	DestinationAddress string
	AmountUSDC         string
	Network            string
	OwnerSignature     string
	PolicyDigest       string
}

// PrivyBridge 定义 vaultcore 所需的最小 Privy/HL 外部桥接契约。
// 后续可直接接入 pkg/privy 与 pkg/hlsdk 的真实实现。
type PrivyBridge interface {
	EnsureUserAndWallet(ctx context.Context, idempotencyKey, loginAddress, network string, policy WithdrawDenyPolicy) (PrivyWallet, error)
	ProvisionIsolatedWallet(ctx context.Context, idempotencyKey, privyUserID, network string, derivationIndex int, policy WithdrawDenyPolicy) (PrivyWallet, error)
	ApproveAgent(ctx context.Context, req ApproveAgentRequest) error
	ReclaimFunds(ctx context.Context, req ReclaimFundsRequest) (ReclaimFundsResult, error)
	ExecuteWithdraw(ctx context.Context, req WithdrawRequest) (string, error)
}

// ChainAgentReader 定义只读查询 Hyperliquid 链上 extraAgents 的最小契约。
type ChainAgentReader interface {
	HasExtraAgent(ctx context.Context, accountAddress, agentAddress, network string) (bool, error)
}
