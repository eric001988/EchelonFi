package pg

import (
	"context"
	"fmt"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
	"github.com/shopspring/decimal"
)

// VaultUser 为 vault.users 的纯 Go 领域模型。
type VaultUser struct {
	ID           string
	LoginAddress string
	PrivyUserID  string
	Role         string
	Status       string
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

// VaultSiweNonce 为 vault.siwe_nonces 的纯 Go 领域模型。
type VaultSiweNonce struct {
	Nonce      string
	Address    string
	ChainID    int32
	ExpiresAt  time.Time
	ConsumedAt *time.Time
	CreatedAt  time.Time
}

// VaultAccount 为 vault.accounts 的纯 Go 领域模型。
type VaultAccount struct {
	ID              string
	UserID          string
	AccountType     string
	Address         string
	PrivyWalletID   string
	DerivationIndex int32
	Network         string
	Status          string
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// VaultTransfer 为 vault.transfers 的纯 Go 领域模型。
type VaultTransfer struct {
	ID             string
	UserID         string
	IdempotencyKey string
	TransferType   string
	FromAddress    string
	ToAddress      string
	AmountUsdc     decimal.Decimal
	Network        string
	Status         string
	TxHash         string
	ErrorMessage   string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

// VaultAgentKey 为 vault.agent_keys 的纯 Go 领域模型。
type VaultAgentKey struct {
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

// ActiveAgentKey 为 vault.v_active_agent_keys 视图的纯 Go 领域模型。
type ActiveAgentKey struct {
	AgentKeyID          string
	AccountID           string
	AccountAddress      string
	Network             string
	AgentAddress        string
	KeyID               string
	EncryptedPrivateKey string
	ValidUntil          time.Time
	FenceToken          int64
	UpdatedAt           time.Time
}

// VaultAgentRenewLease 为 vault.agent_renew_leases 的纯 Go 领域模型。
type VaultAgentRenewLease struct {
	AccountID           string
	Network             string
	Phase               string
	FenceToken          int64
	LeaseOwner          string
	LeaseExpiresAt      *time.Time
	IdempotencyKey      string
	PendingAgentAddress string
	PendingAgentName    string
	PendingKeyID        string
	PendingCiphertext   string
	PendingValidUntil   *time.Time
	Attempts            int32
	NextRetryAt         *time.Time
	LastError           string
	UpdatedAt           time.Time
}

// CreateUserParams 创建或更新用户的参数。
type CreateUserParams struct {
	LoginAddress string
	Role         string
	PrivyUserID  string
}

// InsertSiweNonceParams 写入 SIWE nonce 的参数。
type InsertSiweNonceParams struct {
	Nonce     string
	Address   string
	ChainID   int32
	ExpiresAt time.Time
}

// UpsertAccountParams 写入或更新账户的参数。
type UpsertAccountParams struct {
	UserID          string
	AccountType     string
	Address         string
	DerivationIndex int32
	Network         string
	PrivyWalletID   string
}

// InsertTransferParams 幂等创建划转记录的参数。
type InsertTransferParams struct {
	UserID         string
	IdempotencyKey string
	TransferType   string
	FromAddress    string
	ToAddress      string
	AmountUsdc     decimal.Decimal
	Network        string
	Status         string
	TxHash         string
	ErrorMessage   string
}

// InsertActiveAgentKeyParams 插入新活跃 Agent Key 的参数。
type InsertActiveAgentKeyParams struct {
	AccountID           string
	AccountAddress      string
	Network             string
	AgentAddress        string
	AgentName           string
	KeyID               string
	EncryptedPrivateKey string
	ValidUntil          time.Time
	FenceToken          int64
	RotatedFromID       string
}

// ClaimAgentRenewLeaseParams 抢占 Agent 续签租约的参数。
type ClaimAgentRenewLeaseParams struct {
	AccountID  string
	Network    string
	LeaseOwner string
	LeaseSecs  int32
}

// StageAgentRenewPendingParams 暂存待激活 Agent 凭证的参数。
type StageAgentRenewPendingParams struct {
	AccountID           string
	FenceToken          int64
	IdempotencyKey      string
	PendingAgentAddress string
	PendingAgentName    string
	PendingKeyID        string
	PendingCiphertext   string
	PendingValidUntil   *time.Time
	LeaseSecs           int32
}

// CreateUser 创建或幂等更新用户（自动感知 txCtx）。
func (s *Store) CreateUser(ctx context.Context, arg CreateUserParams) (VaultUser, error) {
	row, err := s.Queries(ctx).CreateUser(ctx, sqlcdb.CreateUserParams{
		Lower:       arg.LoginAddress,
		Role:        arg.Role,
		PrivyUserID: OptionalText(arg.PrivyUserID),
	})
	if err != nil {
		return VaultUser{}, fmt.Errorf("create vault user: %w", err)
	}
	return toVaultUser(row), nil
}

// GetUserByID 按 UUID 查询用户（自动感知 txCtx）。
func (s *Store) GetUserByID(ctx context.Context, id string) (VaultUser, error) {
	uid, err := parseRequiredUUID("user_id", id)
	if err != nil {
		return VaultUser{}, err
	}
	row, err := s.Queries(ctx).GetUserByID(ctx, uid)
	if err != nil {
		return VaultUser{}, fmt.Errorf("get vault user by id: %w", err)
	}
	return toVaultUser(row), nil
}

// GetUserByLoginAddress 按登录地址（忽略大小写）查询用户（自动感知 txCtx）。
func (s *Store) GetUserByLoginAddress(ctx context.Context, addr string) (VaultUser, error) {
	row, err := s.Queries(ctx).GetUserByLoginAddress(ctx, addr)
	if err != nil {
		return VaultUser{}, fmt.Errorf("get vault user by login address: %w", err)
	}
	return toVaultUser(row), nil
}

// UpdateUserRole 更新指定用户的角色（自动感知 txCtx）。
func (s *Store) UpdateUserRole(ctx context.Context, id, role string) (VaultUser, error) {
	uid, err := parseRequiredUUID("user_id", id)
	if err != nil {
		return VaultUser{}, err
	}
	row, err := s.Queries(ctx).UpdateUserRole(ctx, sqlcdb.UpdateUserRoleParams{
		ID:   uid,
		Role: role,
	})
	if err != nil {
		return VaultUser{}, fmt.Errorf("update vault user role: %w", err)
	}
	return toVaultUser(row), nil
}

// SyncAdminWallets 按声明式管理员钱包列表同步 vault.users 的 role（自动感知 txCtx）。
func (s *Store) SyncAdminWallets(ctx context.Context, lowerAddresses []string) error {
	if lowerAddresses == nil {
		lowerAddresses = []string{}
	}
	if err := s.Queries(ctx).SyncAdminWallets(ctx, lowerAddresses); err != nil {
		return fmt.Errorf("sync admin wallets: %w", err)
	}
	return nil
}

// InsertSiweNonce 写入 SIWE nonce（自动感知 txCtx）。
func (s *Store) InsertSiweNonce(ctx context.Context, arg InsertSiweNonceParams) (VaultSiweNonce, error) {
	row, err := s.Queries(ctx).InsertSiweNonce(ctx, sqlcdb.InsertSiweNonceParams{
		Nonce:     arg.Nonce,
		Lower:     arg.Address,
		ChainID:   arg.ChainID,
		ExpiresAt: TimestamptzFromTime(arg.ExpiresAt),
	})
	if err != nil {
		return VaultSiweNonce{}, fmt.Errorf("insert siwe nonce: %w", err)
	}
	return toVaultSiweNonce(row), nil
}

// ConsumeSiweNonce 原子消费未过期且未使用的 SIWE nonce（自动感知 txCtx）。
func (s *Store) ConsumeSiweNonce(ctx context.Context, nonce, address string) (VaultSiweNonce, error) {
	row, err := s.Queries(ctx).ConsumeSiweNonce(ctx, sqlcdb.ConsumeSiweNonceParams{
		Nonce: nonce,
		Lower: address,
	})
	if err != nil {
		return VaultSiweNonce{}, fmt.Errorf("consume siwe nonce: %w", err)
	}
	return toVaultSiweNonce(row), nil
}

// UpsertAccount 创建或更新用户链上账户（自动感知 txCtx）。
func (s *Store) UpsertAccount(ctx context.Context, arg UpsertAccountParams) (VaultAccount, error) {
	uid, err := parseRequiredUUID("user_id", arg.UserID)
	if err != nil {
		return VaultAccount{}, err
	}
	row, err := s.Queries(ctx).UpsertAccount(ctx, sqlcdb.UpsertAccountParams{
		UserID:          uid,
		AccountType:     arg.AccountType,
		Lower:           arg.Address,
		DerivationIndex: arg.DerivationIndex,
		Network:         arg.Network,
		PrivyWalletID:   OptionalText(arg.PrivyWalletID),
	})
	if err != nil {
		return VaultAccount{}, fmt.Errorf("upsert vault account: %w", err)
	}
	return toVaultAccount(row), nil
}

// ListAccountsByUser 按用户与网络列出全部账户（自动感知 txCtx）。
func (s *Store) ListAccountsByUser(ctx context.Context, userID, network string) ([]VaultAccount, error) {
	uid, err := parseRequiredUUID("user_id", userID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListAccountsByUser(ctx, sqlcdb.ListAccountsByUserParams{
		UserID:  uid,
		Network: network,
	})
	if err != nil {
		return nil, fmt.Errorf("list vault accounts by user: %w", err)
	}
	out := make([]VaultAccount, len(rows))
	for i := range rows {
		out[i] = toVaultAccount(rows[i])
	}
	return out, nil
}

// InsertTransferOrGet 按 (user_id, idempotency_key) 幂等插入划转记录（冲突时返回 IsNotFound 错误）（自动感知 txCtx）。
func (s *Store) InsertTransferOrGet(ctx context.Context, arg InsertTransferParams) (VaultTransfer, error) {
	uid, err := parseRequiredUUID("user_id", arg.UserID)
	if err != nil {
		return VaultTransfer{}, err
	}
	row, err := s.Queries(ctx).InsertTransferOrGet(ctx, sqlcdb.InsertTransferOrGetParams{
		UserID:         uid,
		IdempotencyKey: arg.IdempotencyKey,
		TransferType:   arg.TransferType,
		Lower:          arg.FromAddress,
		Lower_2:        arg.ToAddress,
		AmountUsdc:     arg.AmountUsdc,
		Network:        arg.Network,
		Status:         arg.Status,
		TxHash:         OptionalText(arg.TxHash),
		ErrorMessage:   OptionalText(arg.ErrorMessage),
	})
	if err != nil {
		return VaultTransfer{}, fmt.Errorf("insert vault transfer: %w", err)
	}
	return toVaultTransfer(row), nil
}

// ListTransfersByUser 分页列出用户划转记录（自动感知 txCtx）。
func (s *Store) ListTransfersByUser(ctx context.Context, userID string, limit, offset int32) ([]VaultTransfer, error) {
	uid, err := parseRequiredUUID("user_id", userID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListTransfersByUser(ctx, sqlcdb.ListTransfersByUserParams{
		UserID: uid,
		Limit:  limit,
		Offset: offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list vault transfers by user: %w", err)
	}
	out := make([]VaultTransfer, len(rows))
	for i := range rows {
		out[i] = toVaultTransfer(rows[i])
	}
	return out, nil
}

// ListActiveAgentKeysView 从 vault.v_active_agent_keys 视图读取当前有效 Agent Key（自动感知 txCtx）。
func (s *Store) ListActiveAgentKeysView(ctx context.Context, network, accountAddress string) ([]ActiveAgentKey, error) {
	rows, err := s.Queries(ctx).ListActiveAgentKeysView(ctx, sqlcdb.ListActiveAgentKeysViewParams{
		Network: network,
		Lower:   accountAddress,
	})
	if err != nil {
		return nil, fmt.Errorf("list active agent keys view: %w", err)
	}
	out := make([]ActiveAgentKey, len(rows))
	for i := range rows {
		out[i] = ActiveAgentKey{
			AgentKeyID:          uuidPtrToString(rows[i].AgentKeyID),
			AccountID:           uuidPtrToString(rows[i].AccountID),
			AccountAddress:      rows[i].AccountAddress,
			Network:             rows[i].Network,
			AgentAddress:        rows[i].AgentAddress,
			KeyID:               rows[i].KeyID,
			EncryptedPrivateKey: rows[i].EncryptedPrivateKey,
			ValidUntil:          timeToTime(rows[i].ValidUntil),
			FenceToken:          rows[i].FenceToken,
			UpdatedAt:           timeToTime(rows[i].UpdatedAt),
		}
	}
	return out, nil
}

// ListExpiringActiveAgentKeys 列出早于 expireBefore 的活跃 Agent Key（自动感知 txCtx）。
func (s *Store) ListExpiringActiveAgentKeys(ctx context.Context, expireBefore time.Time, limit int32) ([]VaultAgentKey, error) {
	rows, err := s.Queries(ctx).ListExpiringActiveAgentKeys(ctx, sqlcdb.ListExpiringActiveAgentKeysParams{
		ValidUntil: TimestamptzFromTime(expireBefore),
		Limit:      limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list expiring active agent keys: %w", err)
	}
	out := make([]VaultAgentKey, len(rows))
	for i := range rows {
		out[i] = toVaultAgentKey(rows[i])
	}
	return out, nil
}

// SupersedeActiveAgentKey 将指定账户与网络的活跃 Agent Key 原子置为 superseded（自动感知 txCtx）。
func (s *Store) SupersedeActiveAgentKey(ctx context.Context, accountID, network string) error {
	aid, err := parseRequiredUUID("account_id", accountID)
	if err != nil {
		return err
	}
	if err := s.Queries(ctx).SupersedeActiveAgentKey(ctx, sqlcdb.SupersedeActiveAgentKeyParams{
		AccountID: aid,
		Network:   network,
	}); err != nil {
		return fmt.Errorf("supersede active agent key: %w", err)
	}
	return nil
}

// InsertActiveAgentKey 插入新活跃 Agent Key（自动感知 txCtx）。
func (s *Store) InsertActiveAgentKey(ctx context.Context, arg InsertActiveAgentKeyParams) (VaultAgentKey, error) {
	aid, err := parseRequiredUUID("account_id", arg.AccountID)
	if err != nil {
		return VaultAgentKey{}, err
	}
	rotatedFrom, err := parseOptionalUUID("rotated_from_id", arg.RotatedFromID)
	if err != nil {
		return VaultAgentKey{}, err
	}
	row, err := s.Queries(ctx).InsertActiveAgentKey(ctx, sqlcdb.InsertActiveAgentKeyParams{
		AccountID:           aid,
		Lower:               arg.AccountAddress,
		Network:             arg.Network,
		Lower_2:             arg.AgentAddress,
		AgentName:           arg.AgentName,
		KeyID:               arg.KeyID,
		EncryptedPrivateKey: arg.EncryptedPrivateKey,
		ValidUntil:          TimestamptzFromTime(arg.ValidUntil),
		FenceToken:          arg.FenceToken,
		RotatedFromID:       rotatedFrom,
	})
	if err != nil {
		return VaultAgentKey{}, fmt.Errorf("insert active agent key: %w", err)
	}
	return toVaultAgentKey(row), nil
}

// ReplaceActiveAgentKey 在单一事务边界内将旧活跃 Agent Key 置为 superseded 并写入新 Key。
func (s *Store) ReplaceActiveAgentKey(ctx context.Context, arg InsertActiveAgentKeyParams) (VaultAgentKey, error) {
	var created VaultAgentKey
	err := s.RunInTx(ctx, func(txCtx context.Context) error {
		if err := s.SupersedeActiveAgentKey(txCtx, arg.AccountID, arg.Network); err != nil {
			return err
		}
		var insErr error
		created, insErr = s.InsertActiveAgentKey(txCtx, arg)
		return insErr
	})
	if err != nil {
		return VaultAgentKey{}, fmt.Errorf("replace active agent key: %w", err)
	}
	return created, nil
}

// ClaimAgentRenewLease 抢占或续期 Agent 续签租约（自动感知 txCtx）。
func (s *Store) ClaimAgentRenewLease(ctx context.Context, arg ClaimAgentRenewLeaseParams) (VaultAgentRenewLease, error) {
	aid, err := parseRequiredUUID("account_id", arg.AccountID)
	if err != nil {
		return VaultAgentRenewLease{}, err
	}
	row, err := s.Queries(ctx).ClaimAgentRenewLease(ctx, sqlcdb.ClaimAgentRenewLeaseParams{
		AccountID:  aid,
		Network:    arg.Network,
		LeaseOwner: OptionalText(arg.LeaseOwner),
		Column4:    arg.LeaseSecs,
	})
	if err != nil {
		return VaultAgentRenewLease{}, fmt.Errorf("claim agent renew lease: %w", err)
	}
	return toVaultAgentRenewLease(row), nil
}

// StageAgentRenewPending 暂存待审批/待激活的新 Agent Key 信息（自动感知 txCtx）。
func (s *Store) StageAgentRenewPending(ctx context.Context, arg StageAgentRenewPendingParams) (VaultAgentRenewLease, error) {
	aid, err := parseRequiredUUID("account_id", arg.AccountID)
	if err != nil {
		return VaultAgentRenewLease{}, err
	}
	row, err := s.Queries(ctx).StageAgentRenewPending(ctx, sqlcdb.StageAgentRenewPendingParams{
		AccountID:         aid,
		FenceToken:        arg.FenceToken,
		IdempotencyKey:    OptionalText(arg.IdempotencyKey),
		Lower:             arg.PendingAgentAddress,
		PendingAgentName:  OptionalText(arg.PendingAgentName),
		PendingKeyID:      OptionalText(arg.PendingKeyID),
		PendingCiphertext: OptionalText(arg.PendingCiphertext),
		PendingValidUntil: timeFromPtr(arg.PendingValidUntil),
		Column9:           arg.LeaseSecs,
	})
	if err != nil {
		return VaultAgentRenewLease{}, fmt.Errorf("stage agent renew pending: %w", err)
	}
	return toVaultAgentRenewLease(row), nil
}

// FinishAgentRenewLease 完结 Agent 续签租约并清空暂存凭证（自动感知 txCtx）。
func (s *Store) FinishAgentRenewLease(ctx context.Context, accountID string, fenceToken int64) (VaultAgentRenewLease, error) {
	aid, err := parseRequiredUUID("account_id", accountID)
	if err != nil {
		return VaultAgentRenewLease{}, err
	}
	row, err := s.Queries(ctx).FinishAgentRenewLease(ctx, sqlcdb.FinishAgentRenewLeaseParams{
		AccountID:  aid,
		FenceToken: fenceToken,
	})
	if err != nil {
		return VaultAgentRenewLease{}, fmt.Errorf("finish agent renew lease: %w", err)
	}
	return toVaultAgentRenewLease(row), nil
}

// ListDueAgentRenewLeases 列出待恢复/重试的 Agent 续签租约（自动感知 txCtx）。
func (s *Store) ListDueAgentRenewLeases(ctx context.Context, limit int32) ([]VaultAgentRenewLease, error) {
	rows, err := s.Queries(ctx).ListDueAgentRenewLeases(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("list due agent renew leases: %w", err)
	}
	out := make([]VaultAgentRenewLease, len(rows))
	for i := range rows {
		out[i] = toVaultAgentRenewLease(rows[i])
	}
	return out, nil
}

// GetAccountByID 按账户 UUID 查询 vault.accounts 行（自动感知 txCtx）。
func (s *Store) GetAccountByID(ctx context.Context, accountID string) (VaultAccount, error) {
	aid, err := parseRequiredUUID("account_id", accountID)
	if err != nil {
		return VaultAccount{}, err
	}
	row, err := s.Queries(ctx).GetAccountByID(ctx, aid)
	if err != nil {
		return VaultAccount{}, fmt.Errorf("get vault account by id: %w", err)
	}
	return toVaultAccount(row), nil
}

// UpdateTransferResultParams 更新划转结果的参数。
type UpdateTransferResultParams struct {
	TransferID   string
	Status       string
	TxHash       string
	ErrorMessage string
	UpdatedAt    time.Time
}

// UpdateTransferResult 更新划转终态、链上哈希与错误信息（自动感知 txCtx）。
func (s *Store) UpdateTransferResult(ctx context.Context, arg UpdateTransferResultParams) (VaultTransfer, error) {
	tid, err := parseRequiredUUID("transfer_id", arg.TransferID)
	if err != nil {
		return VaultTransfer{}, err
	}
	updatedAt := arg.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}
	row, err := s.Queries(ctx).UpdateTransferResult(ctx, sqlcdb.UpdateTransferResultParams{
		ID:           tid,
		Status:       arg.Status,
		UpdatedAt:    TimestamptzFromTime(updatedAt),
		TxHash:       OptionalText(arg.TxHash),
		ErrorMessage: OptionalText(arg.ErrorMessage),
	})
	if err != nil {
		return VaultTransfer{}, fmt.Errorf("update vault transfer result: %w", err)
	}
	return toVaultTransfer(row), nil
}

// GetRenewLease 按账户 UUID 查询 Agent 续签租约（自动感知 txCtx）。
func (s *Store) GetRenewLease(ctx context.Context, accountID string) (VaultAgentRenewLease, error) {
	aid, err := parseRequiredUUID("account_id", accountID)
	if err != nil {
		return VaultAgentRenewLease{}, err
	}
	row, err := s.Queries(ctx).GetRenewLease(ctx, aid)
	if err != nil {
		return VaultAgentRenewLease{}, fmt.Errorf("get agent renew lease: %w", err)
	}
	return toVaultAgentRenewLease(row), nil
}

// RenewLeaseHeartbeat 仅在 owner 与 fence_token 匹配时续期 Agent 续签租约（自动感知 txCtx）。
func (s *Store) RenewLeaseHeartbeat(ctx context.Context, accountID, owner string, fenceToken int64, leaseUntil time.Time) (VaultAgentRenewLease, error) {
	aid, err := parseRequiredUUID("account_id", accountID)
	if err != nil {
		return VaultAgentRenewLease{}, err
	}
	row, err := s.Queries(ctx).RenewLeaseHeartbeat(ctx, sqlcdb.RenewLeaseHeartbeatParams{
		AccountID:      aid,
		LeaseOwner:     OptionalText(owner),
		FenceToken:     fenceToken,
		LeaseExpiresAt: TimestamptzFromTime(leaseUntil),
	})
	if err != nil {
		return VaultAgentRenewLease{}, fmt.Errorf("renew agent lease heartbeat: %w", err)
	}
	return toVaultAgentRenewLease(row), nil
}

// UpdateRenewPhase 仅在 owner 与 fence_token 匹配时推进续签状态机阶段（自动感知 txCtx）。
func (s *Store) UpdateRenewPhase(ctx context.Context, accountID, owner string, fenceToken int64, phase string, updatedAt time.Time) (VaultAgentRenewLease, error) {
	aid, err := parseRequiredUUID("account_id", accountID)
	if err != nil {
		return VaultAgentRenewLease{}, err
	}
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}
	row, err := s.Queries(ctx).UpdateRenewPhase(ctx, sqlcdb.UpdateRenewPhaseParams{
		AccountID:  aid,
		LeaseOwner: OptionalText(owner),
		FenceToken: fenceToken,
		Phase:      phase,
		UpdatedAt:  TimestamptzFromTime(updatedAt),
	})
	if err != nil {
		return VaultAgentRenewLease{}, fmt.Errorf("update agent renew phase: %w", err)
	}
	return toVaultAgentRenewLease(row), nil
}

// MarkRenewFailedParams 标记续签失败并调度退避重试的参数。
type MarkRenewFailedParams struct {
	AccountID   string
	LeaseOwner  string
	FenceToken  int64
	Attempts    int32
	NextRetryAt time.Time
	LastError   string
	UpdatedAt   time.Time
}

// MarkRenewFailed 仅在 owner 与 fence_token 匹配时将租约置为 failed 并释放持有权（自动感知 txCtx）。
func (s *Store) MarkRenewFailed(ctx context.Context, arg MarkRenewFailedParams) (VaultAgentRenewLease, error) {
	aid, err := parseRequiredUUID("account_id", arg.AccountID)
	if err != nil {
		return VaultAgentRenewLease{}, err
	}
	updatedAt := arg.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}
	row, err := s.Queries(ctx).MarkRenewFailed(ctx, sqlcdb.MarkRenewFailedParams{
		AccountID:   aid,
		LeaseOwner:  OptionalText(arg.LeaseOwner),
		FenceToken:  arg.FenceToken,
		Attempts:    arg.Attempts,
		NextRetryAt: TimestamptzFromTime(arg.NextRetryAt),
		LastError:   OptionalText(arg.LastError),
		UpdatedAt:   TimestamptzFromTime(updatedAt),
	})
	if err != nil {
		return VaultAgentRenewLease{}, fmt.Errorf("mark agent renew failed: %w", err)
	}
	return toVaultAgentRenewLease(row), nil
}

func toVaultUser(r sqlcdb.VaultUser) VaultUser {
	return VaultUser{
		ID:           uuidPtrToString(r.ID),
		LoginAddress: r.LoginAddress,
		PrivyUserID:  textToString(r.PrivyUserID),
		Role:         r.Role,
		Status:       r.Status,
		CreatedAt:    timeToTime(r.CreatedAt),
		UpdatedAt:    timeToTime(r.UpdatedAt),
	}
}

func toVaultSiweNonce(r sqlcdb.VaultSiweNonce) VaultSiweNonce {
	return VaultSiweNonce{
		Nonce:      r.Nonce,
		Address:    r.Address,
		ChainID:    r.ChainID,
		ExpiresAt:  timeToTime(r.ExpiresAt),
		ConsumedAt: timeToPtr(r.ConsumedAt),
		CreatedAt:  timeToTime(r.CreatedAt),
	}
}

func toVaultAccount(r sqlcdb.VaultAccount) VaultAccount {
	return VaultAccount{
		ID:              uuidPtrToString(r.ID),
		UserID:          uuidPtrToString(r.UserID),
		AccountType:     r.AccountType,
		Address:         r.Address,
		PrivyWalletID:   textToString(r.PrivyWalletID),
		DerivationIndex: r.DerivationIndex,
		Network:         r.Network,
		Status:          r.Status,
		CreatedAt:       timeToTime(r.CreatedAt),
		UpdatedAt:       timeToTime(r.UpdatedAt),
	}
}

func toVaultTransfer(r sqlcdb.VaultTransfer) VaultTransfer {
	return VaultTransfer{
		ID:             uuidPtrToString(r.ID),
		UserID:         uuidPtrToString(r.UserID),
		IdempotencyKey: r.IdempotencyKey,
		TransferType:   r.TransferType,
		FromAddress:    r.FromAddress,
		ToAddress:      r.ToAddress,
		AmountUsdc:     r.AmountUsdc,
		Network:        r.Network,
		Status:         r.Status,
		TxHash:         textToString(r.TxHash),
		ErrorMessage:   textToString(r.ErrorMessage),
		CreatedAt:      timeToTime(r.CreatedAt),
		UpdatedAt:      timeToTime(r.UpdatedAt),
	}
}

func toVaultAgentKey(r sqlcdb.VaultAgentKey) VaultAgentKey {
	return VaultAgentKey{
		ID:                  uuidPtrToString(r.ID),
		AccountID:           uuidPtrToString(r.AccountID),
		AccountAddress:      r.AccountAddress,
		Network:             r.Network,
		AgentAddress:        r.AgentAddress,
		AgentName:           r.AgentName,
		KeyID:               r.KeyID,
		EncryptedPrivateKey: r.EncryptedPrivateKey,
		ValidUntil:          timeToTime(r.ValidUntil),
		Status:              r.Status,
		FenceToken:          r.FenceToken,
		RotatedFromID:       uuidPtrToString(r.RotatedFromID),
		CreatedAt:           timeToTime(r.CreatedAt),
		UpdatedAt:           timeToTime(r.UpdatedAt),
	}
}

func toVaultAgentRenewLease(r sqlcdb.VaultAgentRenewLease) VaultAgentRenewLease {
	return VaultAgentRenewLease{
		AccountID:           uuidPtrToString(r.AccountID),
		Network:             r.Network,
		Phase:               r.Phase,
		FenceToken:          r.FenceToken,
		LeaseOwner:          textToString(r.LeaseOwner),
		LeaseExpiresAt:      timeToPtr(r.LeaseExpiresAt),
		IdempotencyKey:      textToString(r.IdempotencyKey),
		PendingAgentAddress: textToString(r.PendingAgentAddress),
		PendingAgentName:    textToString(r.PendingAgentName),
		PendingKeyID:        textToString(r.PendingKeyID),
		PendingCiphertext:   textToString(r.PendingCiphertext),
		PendingValidUntil:   timeToPtr(r.PendingValidUntil),
		Attempts:            r.Attempts,
		NextRetryAt:         timeToPtr(r.NextRetryAt),
		LastError:           textToString(r.LastError),
		UpdatedAt:           timeToTime(r.UpdatedAt),
	}
}
