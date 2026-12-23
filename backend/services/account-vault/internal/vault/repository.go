package vault

import (
	"context"
	"errors"
	"time"

	"github.com/shopspring/decimal"
)

// RenewPhase 表示 180d Agent 自动续签状态机阶段，与 PG vault.agent_renew_leases.phase 严格一致。
type RenewPhase string

const (
	RenewPhaseIdle      RenewPhase = "idle"
	RenewPhaseStaged    RenewPhase = "staged"
	RenewPhaseApproving RenewPhase = "approving"
	RenewPhaseVerifying RenewPhase = "verifying"
	RenewPhaseSucceeded RenewPhase = "succeeded"
	RenewPhaseFailed    RenewPhase = "failed"
)

// Agent 与账户标准状态常量（对齐 20261221100002_vault_schema.sql）。
const (
	AccountTypeFunding      = "funding"
	AccountTypeCopyIsolated = "copy_isolated"
	AccountStatusActive     = "active"

	TransferTypeWithdraw = "withdraw"
	TransferTypeInternal = "internal_transfer"
	TransferStatusPend   = "pending"
	TransferStatusSubmit = "submitted"
	TransferStatusFail   = "failed"

	AgentStatusActive     = "active"
	AgentStatusSuperseded = "superseded"

	NetworkMainnet = "mainnet"
	NetworkTestnet = "testnet"
)

var (
	// ErrNotFound 表示目标记录不存在。
	ErrNotFound = errors.New("vault record not found")
	// ErrNonceInvalid 表示 SIWE nonce 不存在、地址不匹配、已过期或已核销。
	ErrNonceInvalid = errors.New("siwe nonce invalid or already consumed")
	// ErrStaleFence 表示租约 fence_token 已过期，拒绝写入或替换 active Agent。
	ErrStaleFence = errors.New("stale renew lease fence_token")
	// ErrLeaseBusy 表示目标账户续签租约正由其他实例持有且未过期。
	ErrLeaseBusy = errors.New("renew lease is held by another owner")
	// ErrAlreadyExists 表示唯一约束冲突。
	ErrAlreadyExists = errors.New("vault record already exists")
	// ErrRepositoryUnavailable 表示尚未注入 VaultRepository 实现。
	ErrRepositoryUnavailable = errors.New("vault repository is not configured")
)

// User 对应 vault.users 行。
type User struct {
	ID           string
	LoginAddress string
	PrivyUserID  string
	Role         string
	Status       string
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

// SiweNonce 对应 vault.siwe_nonces 行。
type SiweNonce struct {
	Nonce      string
	Address    string
	ChainID    uint64
	ExpiresAt  time.Time
	ConsumedAt *time.Time
	CreatedAt  time.Time
}

// Account 对应 vault.accounts 行。
type Account struct {
	ID              string
	UserID          string
	AccountType     string
	Address         string
	PrivyWalletID   string
	DerivationIndex int
	Network         string
	Status          string
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Transfer 对应 vault.transfers 行。
type Transfer struct {
	ID             string
	UserID         string
	IdempotencyKey string
	TransferType   string
	FromAddress    string
	ToAddress      string
	AmountUSDC     decimal.Decimal
	Network        string
	Status         string
	TxHash         string
	ErrorMessage   string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

// AgentKey 对应 vault.agent_keys 行。
type AgentKey struct {
	ID                  string
	AccountID           string
	AccountAddress      string
	Network             string
	AgentAddress        string
	AgentName           string
	KeyID               string
	EncryptedPrivateKey string
	ValidUntil          time.Time
	Status              string
	FenceToken          int64
	RotatedFromID       string
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// AgentRenewLease 对应 vault.agent_renew_leases 行。
type AgentRenewLease struct {
	AccountID           string
	Network             string
	Phase               RenewPhase
	FenceToken          int64
	LeaseOwner          string
	LeaseExpiresAt      *time.Time
	IdempotencyKey      string
	PendingAgentAddress string
	PendingAgentName    string
	PendingKeyID        string
	PendingCiphertext   string
	PendingValidUntil   *time.Time
	Attempts            int
	NextRetryAt         *time.Time
	LastError           string
	AlertTriggered      bool
	UpdatedAt           time.Time
}

// SaveStagedRenewParams 描述在调用外部 ApproveAgent 前持久化 pending_* 的参数。
type SaveStagedRenewParams struct {
	AccountID           string
	Network             string
	LeaseOwner          string
	FenceToken          int64
	IdempotencyKey      string
	PendingAgentAddress string
	PendingAgentName    string
	PendingKeyID        string
	PendingCiphertext   string
	PendingValidUntil   time.Time
	Now                 time.Time
}

// ReplaceActiveAgentParams 描述单事务原子替换 active Agent 的参数。
type ReplaceActiveAgentParams struct {
	AccountID           string
	AccountAddress      string
	Network             string
	LeaseOwner          string
	FenceToken          int64
	NewAgentAddress     string
	NewAgentName        string
	NewKeyID            string
	NewEncryptedPrivKey string
	NewValidUntil       time.Time
	Now                 time.Time
}

// VaultRepository 定义 vault 服务所需的最小持久化契约（后续直接接线 internal/model/pg）。
type VaultRepository interface {
	CreateSiweNonce(ctx context.Context, nonce SiweNonce) error
	ConsumeSiweNonce(ctx context.Context, nonce, address string, now time.Time) (*SiweNonce, error)

	GetOrCreateUserByAddress(ctx context.Context, loginAddress, privyUserID string, now time.Time) (User, error)
	GetUserByID(ctx context.Context, userID string) (User, error)

	GetAccountsByUserAndNetwork(ctx context.Context, userID, network string) ([]Account, error)
	GetAccountByID(ctx context.Context, accountID string) (Account, error)
	UpsertAccount(ctx context.Context, acc Account) (Account, bool, error)
	NextIsolatedDerivationIndex(ctx context.Context, userID, network string) (int, error)

	GetActiveAgentKey(ctx context.Context, accountID, network string) (*AgentKey, error)
	InsertInitialAgentKey(ctx context.Context, key AgentKey) (AgentKey, error)

	CreateOrGetTransfer(ctx context.Context, tr Transfer) (Transfer, bool, error)
	UpdateTransferResult(ctx context.Context, transferID, status, txHash, errMsg string, now time.Time) error

	// 以下方法服务于 30d Agent 自动续签与崩溃恢复状态机。
	ListExpiringActiveAgents(ctx context.Context, expireBefore time.Time, limit int) ([]AgentKey, error)
	GetRenewLease(ctx context.Context, accountID string) (*AgentRenewLease, error)
	AcquireRenewLease(ctx context.Context, accountID, network, owner string, now, leaseUntil time.Time) (AgentRenewLease, bool, error)
	RenewLeaseHeartbeat(ctx context.Context, accountID, owner string, fenceToken int64, leaseUntil time.Time) error
	SaveStagedRenew(ctx context.Context, params SaveStagedRenewParams) (AgentRenewLease, error)
	UpdateRenewPhase(ctx context.Context, accountID, owner string, fenceToken int64, phase RenewPhase, now time.Time) error
	ReplaceActiveAgent(ctx context.Context, params ReplaceActiveAgentParams) (AgentKey, error)
	MarkRenewFailed(ctx context.Context, accountID, owner string, fenceToken int64, attempts int, nextRetryAt time.Time, lastErr string, alertTriggered bool, now time.Time) error
}
