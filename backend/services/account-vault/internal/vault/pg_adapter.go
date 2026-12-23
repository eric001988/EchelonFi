package vault

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"echelonfi/internal/model/pg"
)

const (
	defaultRoleUser      = "user"
	transferLookupPageSz = 200
)

// PGRepository 基于 internal/model/pg 公开门面实现 VaultRepository（零直引 pgx/v5）。
type PGRepository struct {
	store *pg.Store
}

var _ VaultRepository = (*PGRepository)(nil)

// NewPGRepository 构造绑定真实 PG Store 的 VaultRepository。
func NewPGRepository(store *pg.Store) (*PGRepository, error) {
	if store == nil {
		return nil, errors.New("pg store is required")
	}
	return &PGRepository{store: store}, nil
}

// CreateSiweNonce 写入一次性 SIWE nonce。
func (r *PGRepository) CreateSiweNonce(ctx context.Context, nonce SiweNonce) error {
	if nonce.ChainID > math.MaxInt32 {
		return fmt.Errorf("chain_id %d overflows int32", nonce.ChainID)
	}
	_, err := r.store.InsertSiweNonce(ctx, pg.InsertSiweNonceParams{
		Nonce:     nonce.Nonce,
		Address:   strings.ToLower(strings.TrimSpace(nonce.Address)),
		ChainID:   int32(nonce.ChainID), //nolint:gosec // 上方已校验 <= math.MaxInt32
		ExpiresAt: nonce.ExpiresAt.UTC(),
	})
	if err != nil {
		if pg.IsUniqueViolation(err) {
			return fmt.Errorf("%w: siwe nonce", ErrAlreadyExists)
		}
		return fmt.Errorf("create siwe nonce: %w", err)
	}
	return nil
}

// ConsumeSiweNonce 原子核销未过期且未使用的 SIWE nonce。
func (r *PGRepository) ConsumeSiweNonce(ctx context.Context, nonce, address string, _ time.Time) (*SiweNonce, error) {
	row, err := r.store.ConsumeSiweNonce(ctx, nonce, strings.ToLower(strings.TrimSpace(address)))
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, ErrNonceInvalid
		}
		return nil, fmt.Errorf("consume siwe nonce: %w", err)
	}
	out := &SiweNonce{
		Nonce:      row.Nonce,
		Address:    row.Address,
		ChainID:    uint64(max(row.ChainID, 0)),
		ExpiresAt:  row.ExpiresAt,
		ConsumedAt: row.ConsumedAt,
		CreatedAt:  row.CreatedAt,
	}
	return out, nil
}

// GetOrCreateUserByAddress 按登录地址幂等获取或创建用户。
func (r *PGRepository) GetOrCreateUserByAddress(ctx context.Context, loginAddress, privyUserID string, _ time.Time) (User, error) {
	row, err := r.store.CreateUser(ctx, pg.CreateUserParams{
		LoginAddress: strings.ToLower(strings.TrimSpace(loginAddress)),
		Role:         defaultRoleUser,
		PrivyUserID:  strings.TrimSpace(privyUserID),
	})
	if err != nil {
		return User{}, fmt.Errorf("get or create vault user: %w", err)
	}
	return fromPGUser(row), nil
}

// GetUserByID 按 UUID 查询用户。
func (r *PGRepository) GetUserByID(ctx context.Context, userID string) (User, error) {
	row, err := r.store.GetUserByID(ctx, userID)
	if err != nil {
		if pg.IsNotFound(err) {
			return User{}, ErrNotFound
		}
		return User{}, fmt.Errorf("get vault user by id: %w", err)
	}
	return fromPGUser(row), nil
}

// UpdateUserRole 更新用户角色。
func (r *PGRepository) UpdateUserRole(ctx context.Context, userID, role string) (User, error) {
	row, err := r.store.UpdateUserRole(ctx, userID, role)
	if err != nil {
		return User{}, fmt.Errorf("update vault user role: %w", err)
	}
	return fromPGUser(row), nil
}

// SyncAdminWallets 按声明式管理员钱包列表同步 vault.users 角色。
func (r *PGRepository) SyncAdminWallets(ctx context.Context, lowerAddresses []string) error {
	if err := r.store.SyncAdminWallets(ctx, lowerAddresses); err != nil {
		return fmt.Errorf("sync admin wallets: %w", err)
	}
	return nil
}

// GetAccountsByUserAndNetwork 查询用户在指定网络下的全部账户。
func (r *PGRepository) GetAccountsByUserAndNetwork(ctx context.Context, userID, network string) ([]Account, error) {
	rows, err := r.store.ListAccountsByUser(ctx, userID, network)
	if err != nil {
		return nil, fmt.Errorf("list vault accounts: %w", err)
	}
	out := make([]Account, len(rows))
	for i := range rows {
		out[i] = fromPGAccount(rows[i])
	}
	return out, nil
}

// GetAccountByID 按账户 UUID 查询账户。
func (r *PGRepository) GetAccountByID(ctx context.Context, accountID string) (Account, error) {
	row, err := r.store.GetAccountByID(ctx, accountID)
	if err != nil {
		if pg.IsNotFound(err) {
			return Account{}, ErrNotFound
		}
		return Account{}, fmt.Errorf("get vault account by id: %w", err)
	}
	return fromPGAccount(row), nil
}

// UpsertAccount 写入或更新账户记录，并返回是否首次创建。
func (r *PGRepository) UpsertAccount(ctx context.Context, acc Account) (Account, bool, error) {
	if acc.DerivationIndex < 0 || acc.DerivationIndex > math.MaxInt32 {
		return Account{}, false, fmt.Errorf("derivation_index %d out of range", acc.DerivationIndex)
	}
	existing, listErr := r.store.ListAccountsByUser(ctx, acc.UserID, acc.Network)
	existed := false
	addrLower := strings.ToLower(strings.TrimSpace(acc.Address))
	if listErr == nil {
		for i := range existing {
			if strings.EqualFold(existing[i].Address, addrLower) {
				existed = true
				break
			}
		}
	}
	row, err := r.store.UpsertAccount(ctx, pg.UpsertAccountParams{
		UserID:          acc.UserID,
		AccountType:     acc.AccountType,
		Address:         addrLower,
		DerivationIndex: int32(acc.DerivationIndex), //nolint:gosec // 上方已校验范围
		Network:         acc.Network,
		PrivyWalletID:   strings.TrimSpace(acc.PrivyWalletID),
	})
	if err != nil {
		return Account{}, false, fmt.Errorf("upsert vault account: %w", err)
	}
	return fromPGAccount(row), !existed, nil
}

// NextIsolatedDerivationIndex 计算用户指定网络下下一个可用的 copy_isolated 派生索引。
func (r *PGRepository) NextIsolatedDerivationIndex(ctx context.Context, userID, network string) (int, error) {
	rows, err := r.store.ListAccountsByUser(ctx, userID, network)
	if err != nil {
		return 0, fmt.Errorf("compute next derivation index: %w", err)
	}
	nextIdx := 0
	for i := range rows {
		if rows[i].AccountType == AccountTypeCopyIsolated && int(rows[i].DerivationIndex) >= nextIdx {
			nextIdx = int(rows[i].DerivationIndex) + 1
		}
	}
	return nextIdx, nil
}

// GetActiveAgentKey 通过只读视图 vault.v_active_agent_keys 查询账户当前有效的 Agent 密钥。
func (r *PGRepository) GetActiveAgentKey(ctx context.Context, accountID, network string) (*AgentKey, error) {
	acc, err := r.store.GetAccountByID(ctx, accountID)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("load account for active agent key: %w", err)
	}
	views, err := r.store.ListActiveAgentKeysView(ctx, network, strings.ToLower(acc.Address))
	if err != nil {
		return nil, fmt.Errorf("list active agent keys view: %w", err)
	}
	if len(views) == 0 {
		return nil, ErrNotFound
	}
	v := views[0]
	return &AgentKey{
		ID:                  v.AgentKeyID,
		AccountID:           v.AccountID,
		AccountAddress:      v.AccountAddress,
		Network:             v.Network,
		AgentAddress:        v.AgentAddress,
		KeyID:               v.KeyID,
		EncryptedPrivateKey: v.EncryptedPrivateKey,
		ValidUntil:          v.ValidUntil,
		Status:              AgentStatusActive,
		FenceToken:          v.FenceToken,
		UpdatedAt:           v.UpdatedAt,
	}, nil
}

// InsertInitialAgentKey 写入账户首个活跃 Agent 密钥。
func (r *PGRepository) InsertInitialAgentKey(ctx context.Context, key AgentKey) (AgentKey, error) {
	fence := key.FenceToken
	if fence <= 0 {
		fence = 1
	}
	row, err := r.store.InsertActiveAgentKey(ctx, pg.InsertActiveAgentKeyParams{
		AccountID:           key.AccountID,
		AccountAddress:      strings.ToLower(strings.TrimSpace(key.AccountAddress)),
		Network:             key.Network,
		AgentAddress:        strings.ToLower(strings.TrimSpace(key.AgentAddress)),
		AgentName:           key.AgentName,
		KeyID:               key.KeyID,
		EncryptedPrivateKey: key.EncryptedPrivateKey,
		ValidUntil:          key.ValidUntil.UTC(),
		FenceToken:          fence,
		RotatedFromID:       key.RotatedFromID,
	})
	if err != nil {
		if pg.IsUniqueViolation(err) {
			return AgentKey{}, fmt.Errorf("%w: agent key", ErrAlreadyExists)
		}
		return AgentKey{}, fmt.Errorf("insert initial agent key: %w", err)
	}
	return fromPGAgentKey(row), nil
}

// CreateOrGetTransfer 按 (user_id, idempotency_key) 幂等创建划转记录，返回 (记录, 是否新建, 错误)。
func (r *PGRepository) CreateOrGetTransfer(ctx context.Context, tr Transfer) (Transfer, bool, error) {
	row, err := r.store.InsertTransferOrGet(ctx, pg.InsertTransferParams{
		UserID:         tr.UserID,
		IdempotencyKey: tr.IdempotencyKey,
		TransferType:   tr.TransferType,
		FromAddress:    strings.ToLower(strings.TrimSpace(tr.FromAddress)),
		ToAddress:      strings.ToLower(strings.TrimSpace(tr.ToAddress)),
		AmountUsdc:     tr.AmountUSDC,
		Network:        tr.Network,
		Status:         tr.Status,
		TxHash:         tr.TxHash,
		ErrorMessage:   tr.ErrorMessage,
	})
	if err == nil {
		return fromPGTransfer(row), true, nil
	}
	if !pg.IsNotFound(err) {
		return Transfer{}, false, fmt.Errorf("insert vault transfer: %w", err)
	}
	// 发生唯一键冲突（ON CONFLICT DO NOTHING 无 RETURNING 行），回查已存在的幂等记录。
	for offset := int32(0); ; offset += transferLookupPageSz {
		page, listErr := r.store.ListTransfersByUser(ctx, tr.UserID, transferLookupPageSz, offset)
		if listErr != nil {
			return Transfer{}, false, fmt.Errorf("lookup existing transfer: %w", listErr)
		}
		for i := range page {
			if page[i].IdempotencyKey == tr.IdempotencyKey {
				return fromPGTransfer(page[i]), false, nil
			}
		}
		if len(page) < transferLookupPageSz {
			break
		}
	}
	return Transfer{}, false, ErrNotFound
}

// UpdateTransferResult 更新划转状态、交易哈希与错误信息。
func (r *PGRepository) UpdateTransferResult(ctx context.Context, transferID, status, txHash, errMsg string, now time.Time) error {
	_, err := r.store.UpdateTransferResult(ctx, pg.UpdateTransferResultParams{
		TransferID:   transferID,
		Status:       status,
		TxHash:       txHash,
		ErrorMessage: errMsg,
		UpdatedAt:    now.UTC(),
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return ErrNotFound
		}
		return fmt.Errorf("update transfer result: %w", err)
	}
	return nil
}

// ListExpiringActiveAgents 列出早于 expireBefore 过期的活跃 Agent 密钥。
func (r *PGRepository) ListExpiringActiveAgents(ctx context.Context, expireBefore time.Time, limit int) ([]AgentKey, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > math.MaxInt32 {
		limit = math.MaxInt32
	}
	rows, err := r.store.ListExpiringActiveAgentKeys(ctx, expireBefore.UTC(), int32(limit)) //nolint:gosec // 上方已夹紧至 int32 范围
	if err != nil {
		return nil, fmt.Errorf("list expiring active agents: %w", err)
	}
	out := make([]AgentKey, len(rows))
	for i := range rows {
		out[i] = fromPGAgentKey(rows[i])
	}
	return out, nil
}

// GetRenewLease 查询账户当前的续签租约状态。
func (r *PGRepository) GetRenewLease(ctx context.Context, accountID string) (*AgentRenewLease, error) {
	row, err := r.store.GetRenewLease(ctx, accountID)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("get renew lease: %w", err)
	}
	out := fromPGAgentRenewLease(row)
	return &out, nil
}

// AcquireRenewLease 原子抢占或续期账户的续签租约，返回 (租约, 是否抢占成功, 错误)。
func (r *PGRepository) AcquireRenewLease(ctx context.Context, accountID, network, owner string, now, leaseUntil time.Time) (AgentRenewLease, bool, error) {
	leaseSecs := durationSecsCeil(leaseUntil.Sub(now))
	row, err := r.store.ClaimAgentRenewLease(ctx, pg.ClaimAgentRenewLeaseParams{
		AccountID:  accountID,
		Network:    network,
		LeaseOwner: owner,
		LeaseSecs:  leaseSecs,
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return AgentRenewLease{}, false, nil
		}
		return AgentRenewLease{}, false, fmt.Errorf("acquire renew lease: %w", err)
	}
	return fromPGAgentRenewLease(row), true, nil
}

// RenewLeaseHeartbeat 仅在 owner 与 fence_token 匹配时续期租约。
func (r *PGRepository) RenewLeaseHeartbeat(ctx context.Context, accountID, owner string, fenceToken int64, leaseUntil time.Time) error {
	_, err := r.store.RenewLeaseHeartbeat(ctx, accountID, owner, fenceToken, leaseUntil.UTC())
	if err != nil {
		if pg.IsNotFound(err) {
			return ErrStaleFence
		}
		return fmt.Errorf("renew lease heartbeat: %w", err)
	}
	return nil
}

// SaveStagedRenew 校验 owner 与 fence_token 后持久化待审批 Agent 密文。
func (r *PGRepository) SaveStagedRenew(ctx context.Context, params SaveStagedRenewParams) (AgentRenewLease, error) {
	var out AgentRenewLease
	err := r.store.RunInTx(ctx, func(txCtx context.Context) error {
		cur, gErr := r.store.GetRenewLease(txCtx, params.AccountID)
		if gErr != nil {
			if pg.IsNotFound(gErr) {
				return ErrStaleFence
			}
			return fmt.Errorf("load renew lease: %w", gErr)
		}
		if cur.LeaseOwner != params.LeaseOwner || cur.FenceToken != params.FenceToken {
			return ErrStaleFence
		}
		validUntil := params.PendingValidUntil.UTC()
		staged, sErr := r.store.StageAgentRenewPending(txCtx, pg.StageAgentRenewPendingParams{
			AccountID:           params.AccountID,
			FenceToken:          params.FenceToken,
			IdempotencyKey:      params.IdempotencyKey,
			PendingAgentAddress: strings.ToLower(strings.TrimSpace(params.PendingAgentAddress)),
			PendingAgentName:    params.PendingAgentName,
			PendingKeyID:        params.PendingKeyID,
			PendingCiphertext:   params.PendingCiphertext,
			PendingValidUntil:   &validUntil,
			LeaseSecs:           60,
		})
		if sErr != nil {
			if pg.IsNotFound(sErr) {
				return ErrStaleFence
			}
			return fmt.Errorf("stage renew pending: %w", sErr)
		}
		out = fromPGAgentRenewLease(staged)
		return nil
	})
	if err != nil {
		return AgentRenewLease{}, fmt.Errorf("save staged renew: %w", err)
	}
	return out, nil
}

// UpdateRenewPhase 仅在 owner 与 fence_token 匹配时推进续签阶段。
func (r *PGRepository) UpdateRenewPhase(ctx context.Context, accountID, owner string, fenceToken int64, phase RenewPhase, now time.Time) error {
	_, err := r.store.UpdateRenewPhase(ctx, accountID, owner, fenceToken, string(phase), now.UTC())
	if err != nil {
		if pg.IsNotFound(err) {
			return ErrStaleFence
		}
		return fmt.Errorf("update renew phase: %w", err)
	}
	return nil
}

// ReplaceActiveAgent 在单事务内强校验 fence_token，将旧活跃 Agent 置为 superseded、插入新 Agent 并完结租约。
func (r *PGRepository) ReplaceActiveAgent(ctx context.Context, params ReplaceActiveAgentParams) (AgentKey, error) {
	var created AgentKey
	err := r.store.RunInTx(ctx, func(txCtx context.Context) error {
		cur, gErr := r.store.GetRenewLease(txCtx, params.AccountID)
		if gErr != nil {
			if pg.IsNotFound(gErr) {
				return ErrStaleFence
			}
			return fmt.Errorf("load renew lease: %w", gErr)
		}
		if cur.LeaseOwner != params.LeaseOwner || cur.FenceToken != params.FenceToken {
			return ErrStaleFence
		}

		var rotatedFromID string
		existing, eErr := r.store.ListActiveAgentKeysView(txCtx, params.Network, strings.ToLower(strings.TrimSpace(params.AccountAddress)))
		if eErr != nil {
			return fmt.Errorf("list active agent keys view: %w", eErr)
		}
		if len(existing) > 0 {
			rotatedFromID = existing[0].AgentKeyID
		}

		if sErr := r.store.SupersedeActiveAgentKey(txCtx, params.AccountID, params.Network); sErr != nil {
			return fmt.Errorf("supersede active agent key: %w", sErr)
		}
		inserted, iErr := r.store.InsertActiveAgentKey(txCtx, pg.InsertActiveAgentKeyParams{
			AccountID:           params.AccountID,
			AccountAddress:      strings.ToLower(strings.TrimSpace(params.AccountAddress)),
			Network:             params.Network,
			AgentAddress:        strings.ToLower(strings.TrimSpace(params.NewAgentAddress)),
			AgentName:           params.NewAgentName,
			KeyID:               params.NewKeyID,
			EncryptedPrivateKey: params.NewEncryptedPrivKey,
			ValidUntil:          params.NewValidUntil.UTC(),
			FenceToken:          params.FenceToken,
			RotatedFromID:       rotatedFromID,
		})
		if iErr != nil {
			return fmt.Errorf("insert active agent key: %w", iErr)
		}
		if _, fErr := r.store.FinishAgentRenewLease(txCtx, params.AccountID, params.FenceToken); fErr != nil {
			if pg.IsNotFound(fErr) {
				return ErrStaleFence
			}
			return fmt.Errorf("finish renew lease: %w", fErr)
		}
		created = fromPGAgentKey(inserted)
		return nil
	})
	if err != nil {
		return AgentKey{}, fmt.Errorf("replace active agent: %w", err)
	}
	return created, nil
}

// MarkRenewFailed 仅在 owner 与 fence_token 匹配时标记续签失败并释放租约。
func (r *PGRepository) MarkRenewFailed(ctx context.Context, accountID, owner string, fenceToken int64, attempts int, nextRetryAt time.Time, lastErr string, _ bool, now time.Time) error {
	if attempts < 0 {
		attempts = 0
	}
	if attempts > math.MaxInt32 {
		attempts = math.MaxInt32
	}
	_, err := r.store.MarkRenewFailed(ctx, pg.MarkRenewFailedParams{
		AccountID:   accountID,
		LeaseOwner:  owner,
		FenceToken:  fenceToken,
		Attempts:    int32(attempts), //nolint:gosec // 上方已夹紧至非负 int32
		NextRetryAt: nextRetryAt.UTC(),
		LastError:   lastErr,
		UpdatedAt:   now.UTC(),
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return ErrStaleFence
		}
		return fmt.Errorf("mark renew failed: %w", err)
	}
	return nil
}

func durationSecsCeil(d time.Duration) int32 {
	if d <= 0 {
		return 1
	}
	secs := int64(d / time.Second)
	if d%time.Second != 0 {
		secs++
	}
	if secs < 1 {
		secs = 1
	}
	if secs > math.MaxInt32 {
		return math.MaxInt32
	}
	return int32(secs)
}

func fromPGUser(u pg.VaultUser) User {
	return User{
		ID:           u.ID,
		LoginAddress: u.LoginAddress,
		PrivyUserID:  u.PrivyUserID,
		Role:         u.Role,
		Status:       u.Status,
		CreatedAt:    u.CreatedAt,
		UpdatedAt:    u.UpdatedAt,
	}
}

func fromPGAccount(a pg.VaultAccount) Account {
	return Account{
		ID:              a.ID,
		UserID:          a.UserID,
		AccountType:     a.AccountType,
		Address:         a.Address,
		PrivyWalletID:   a.PrivyWalletID,
		DerivationIndex: int(a.DerivationIndex),
		Network:         a.Network,
		Status:          a.Status,
		CreatedAt:       a.CreatedAt,
		UpdatedAt:       a.UpdatedAt,
	}
}

func fromPGTransfer(t pg.VaultTransfer) Transfer {
	return Transfer{
		ID:             t.ID,
		UserID:         t.UserID,
		IdempotencyKey: t.IdempotencyKey,
		TransferType:   t.TransferType,
		FromAddress:    t.FromAddress,
		ToAddress:      t.ToAddress,
		AmountUSDC:     t.AmountUsdc,
		Network:        t.Network,
		Status:         t.Status,
		TxHash:         t.TxHash,
		ErrorMessage:   t.ErrorMessage,
		CreatedAt:      t.CreatedAt,
		UpdatedAt:      t.UpdatedAt,
	}
}

func fromPGAgentKey(k pg.VaultAgentKey) AgentKey {
	return AgentKey{
		ID:                  k.ID,
		AccountID:           k.AccountID,
		AccountAddress:      k.AccountAddress,
		Network:             k.Network,
		AgentAddress:        k.AgentAddress,
		AgentName:           k.AgentName,
		KeyID:               k.KeyID,
		EncryptedPrivateKey: k.EncryptedPrivateKey,
		ValidUntil:          k.ValidUntil,
		Status:              k.Status,
		FenceToken:          k.FenceToken,
		RotatedFromID:       k.RotatedFromID,
		CreatedAt:           k.CreatedAt,
		UpdatedAt:           k.UpdatedAt,
	}
}

func fromPGAgentRenewLease(l pg.VaultAgentRenewLease) AgentRenewLease {
	return AgentRenewLease{
		AccountID:           l.AccountID,
		Network:             l.Network,
		Phase:               RenewPhase(l.Phase),
		FenceToken:          l.FenceToken,
		LeaseOwner:          l.LeaseOwner,
		LeaseExpiresAt:      l.LeaseExpiresAt,
		IdempotencyKey:      l.IdempotencyKey,
		PendingAgentAddress: l.PendingAgentAddress,
		PendingAgentName:    l.PendingAgentName,
		PendingKeyID:        l.PendingKeyID,
		PendingCiphertext:   l.PendingCiphertext,
		PendingValidUntil:   l.PendingValidUntil,
		Attempts:            int(l.Attempts),
		NextRetryAt:         l.NextRetryAt,
		LastError:           l.LastError,
		UpdatedAt:           l.UpdatedAt,
	}
}
