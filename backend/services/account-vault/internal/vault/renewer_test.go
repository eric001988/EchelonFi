package vault

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/shopspring/decimal"

	"echelonfi/services/account-vault/internal/vault/internal/vaultcore"
)

type memoryRepo struct {
	mu           sync.Mutex
	users        map[string]User
	usersByAddr  map[string]string
	nonces       map[string]*SiweNonce
	accounts     map[string]Account
	transfers    map[string]Transfer
	transferKey  map[string]string
	activeAgents map[string]AgentKey
	allAgents    []AgentKey
	leases       map[string]AgentRenewLease
}

func newMemoryRepo() *memoryRepo {
	return &memoryRepo{
		users:        make(map[string]User),
		usersByAddr:  make(map[string]string),
		nonces:       make(map[string]*SiweNonce),
		accounts:     make(map[string]Account),
		transfers:    make(map[string]Transfer),
		transferKey:  make(map[string]string),
		activeAgents: make(map[string]AgentKey),
		leases:       make(map[string]AgentRenewLease),
	}
}

func agentMapKey(accountID, network string) string { return accountID + "|" + network }

func (m *memoryRepo) CreateSiweNonce(_ context.Context, nonce SiweNonce) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := nonce
	m.nonces[nonce.Nonce] = &cp
	return nil
}

func (m *memoryRepo) ConsumeSiweNonce(_ context.Context, nonce, address string, now time.Time) (*SiweNonce, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, ok := m.nonces[nonce]
	if !ok || n.ConsumedAt != nil || !strings.EqualFold(n.Address, address) || now.After(n.ExpiresAt) {
		return nil, ErrNonceInvalid
	}
	t := now.UTC()
	n.ConsumedAt = &t
	cp := *n
	return &cp, nil
}

func (m *memoryRepo) GetOrCreateUserByAddress(_ context.Context, loginAddress, privyUserID string, now time.Time) (User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	addr := strings.ToLower(loginAddress)
	if uid, ok := m.usersByAddr[addr]; ok {
		return m.users[uid], nil
	}
	u := User{
		ID:           uuid.NewString(),
		LoginAddress: addr,
		PrivyUserID:  privyUserID,
		Role:         "user",
		Status:       "active",
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	m.users[u.ID] = u
	m.usersByAddr[addr] = u.ID
	return u, nil
}

func (m *memoryRepo) GetUserByID(_ context.Context, userID string) (User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	u, ok := m.users[userID]
	if !ok {
		return User{}, ErrNotFound
	}
	return u, nil
}

func (m *memoryRepo) GetAccountsByUserAndNetwork(_ context.Context, userID, network string) ([]Account, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Account
	for _, acc := range m.accounts {
		if acc.UserID == userID && acc.Network == network {
			out = append(out, acc)
		}
	}
	return out, nil
}

func (m *memoryRepo) GetAccountByID(_ context.Context, accountID string) (Account, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	acc, ok := m.accounts[accountID]
	if !ok {
		return Account{}, ErrNotFound
	}
	return acc, nil
}

func (m *memoryRepo) UpsertAccount(_ context.Context, acc Account) (Account, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, existing := range m.accounts {
		if existing.UserID == acc.UserID && existing.AccountType == acc.AccountType && existing.DerivationIndex == acc.DerivationIndex && existing.Network == acc.Network {
			return existing, false, nil
		}
	}
	m.accounts[acc.ID] = acc
	return acc, true, nil
}

func (m *memoryRepo) NextIsolatedDerivationIndex(_ context.Context, userID, network string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	maxIdx := 0
	for _, acc := range m.accounts {
		if acc.UserID == userID && acc.Network == network && acc.AccountType == AccountTypeCopyIsolated && acc.DerivationIndex > maxIdx {
			maxIdx = acc.DerivationIndex
		}
	}
	return maxIdx + 1, nil
}

func (m *memoryRepo) GetActiveAgentKey(_ context.Context, accountID, network string) (*AgentKey, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k, ok := m.activeAgents[agentMapKey(accountID, network)]
	if !ok {
		return nil, ErrNotFound
	}
	cp := k
	return &cp, nil
}

func (m *memoryRepo) InsertInitialAgentKey(_ context.Context, key AgentKey) (AgentKey, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.activeAgents[agentMapKey(key.AccountID, key.Network)] = key
	m.allAgents = append(m.allAgents, key)
	return key, nil
}

func (m *memoryRepo) CreateOrGetTransfer(_ context.Context, tr Transfer) (Transfer, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k := tr.UserID + "|" + tr.IdempotencyKey
	if id, ok := m.transferKey[k]; ok {
		return m.transfers[id], false, nil
	}
	m.transfers[tr.ID] = tr
	m.transferKey[k] = tr.ID
	return tr, true, nil
}

func (m *memoryRepo) UpdateTransferResult(_ context.Context, transferID, status, txHash, errMsg string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	tr, ok := m.transfers[transferID]
	if !ok {
		return ErrNotFound
	}
	tr.Status = status
	tr.TxHash = txHash
	tr.ErrorMessage = errMsg
	tr.UpdatedAt = now
	m.transfers[transferID] = tr
	return nil
}

func (m *memoryRepo) ListExpiringActiveAgents(_ context.Context, expireBefore time.Time, limit int) ([]AgentKey, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []AgentKey
	for _, k := range m.activeAgents {
		if k.Status == AgentStatusActive && k.ValidUntil.Before(expireBefore) {
			out = append(out, k)
			if len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (m *memoryRepo) GetRenewLease(_ context.Context, accountID string) (*AgentRenewLease, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[accountID]
	if !ok {
		return nil, ErrNotFound
	}
	cp := l
	return &cp, nil
}

func (m *memoryRepo) AcquireRenewLease(_ context.Context, accountID, network, owner string, now, leaseUntil time.Time) (AgentRenewLease, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[accountID]
	if ok && l.LeaseExpiresAt != nil && l.LeaseExpiresAt.After(now) && l.LeaseOwner != owner {
		return AgentRenewLease{}, false, nil
	}
	if ok && l.Phase == RenewPhaseFailed && l.NextRetryAt != nil && l.NextRetryAt.After(now) {
		return AgentRenewLease{}, false, nil
	}
	if !ok {
		l = AgentRenewLease{AccountID: accountID, Network: network, Phase: RenewPhaseIdle}
	}
	l.FenceToken++
	l.LeaseOwner = owner
	lu := leaseUntil.UTC()
	l.LeaseExpiresAt = &lu
	l.UpdatedAt = now.UTC()
	m.leases[accountID] = l
	return l, true, nil
}

func (m *memoryRepo) RenewLeaseHeartbeat(_ context.Context, accountID, owner string, fenceToken int64, leaseUntil time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[accountID]
	if !ok || l.LeaseOwner != owner || l.FenceToken != fenceToken {
		return ErrStaleFence
	}
	lu := leaseUntil.UTC()
	l.LeaseExpiresAt = &lu
	m.leases[accountID] = l
	return nil
}

func (m *memoryRepo) SaveStagedRenew(_ context.Context, p SaveStagedRenewParams) (AgentRenewLease, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[p.AccountID]
	if !ok || l.LeaseOwner != p.LeaseOwner || l.FenceToken != p.FenceToken {
		return AgentRenewLease{}, ErrStaleFence
	}
	vu := p.PendingValidUntil.UTC()
	l.Phase = RenewPhaseStaged
	l.IdempotencyKey = p.IdempotencyKey
	l.PendingAgentAddress = p.PendingAgentAddress
	l.PendingAgentName = p.PendingAgentName
	l.PendingKeyID = p.PendingKeyID
	l.PendingCiphertext = p.PendingCiphertext
	l.PendingValidUntil = &vu
	l.UpdatedAt = p.Now.UTC()
	m.leases[p.AccountID] = l
	return l, nil
}

func (m *memoryRepo) UpdateRenewPhase(_ context.Context, accountID, owner string, fenceToken int64, phase RenewPhase, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[accountID]
	if !ok || l.LeaseOwner != owner || l.FenceToken != fenceToken {
		return ErrStaleFence
	}
	l.Phase = phase
	l.UpdatedAt = now.UTC()
	m.leases[accountID] = l
	return nil
}

func (m *memoryRepo) ReplaceActiveAgent(_ context.Context, p ReplaceActiveAgentParams) (AgentKey, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[p.AccountID]
	if !ok || l.LeaseOwner != p.LeaseOwner || l.FenceToken != p.FenceToken {
		return AgentKey{}, ErrStaleFence
	}
	mk := agentMapKey(p.AccountID, p.Network)
	oldFence := int64(0)
	rotatedFrom := ""
	if old, exists := m.activeAgents[mk]; exists {
		old.Status = AgentStatusSuperseded
		oldFence = old.FenceToken
		rotatedFrom = old.ID
		m.allAgents = append(m.allAgents, old)
	}
	newKey := AgentKey{
		ID:                  uuid.NewString(),
		AccountID:           p.AccountID,
		AccountAddress:      p.AccountAddress,
		Network:             p.Network,
		AgentAddress:        p.NewAgentAddress,
		AgentName:           p.NewAgentName,
		KeyID:               p.NewKeyID,
		EncryptedPrivateKey: p.NewEncryptedPrivKey,
		ValidUntil:          p.NewValidUntil.UTC(),
		Status:              AgentStatusActive,
		FenceToken:          oldFence + 1,
		RotatedFromID:       rotatedFrom,
		CreatedAt:           p.Now.UTC(),
		UpdatedAt:           p.Now.UTC(),
	}
	m.activeAgents[mk] = newKey
	m.allAgents = append(m.allAgents, newKey)

	l.Phase = RenewPhaseSucceeded
	l.PendingAgentAddress = ""
	l.PendingAgentName = ""
	l.PendingKeyID = ""
	l.PendingCiphertext = ""
	l.PendingValidUntil = nil
	l.IdempotencyKey = ""
	l.Attempts = 0
	l.NextRetryAt = nil
	l.LastError = ""
	l.AlertTriggered = false
	l.LeaseExpiresAt = nil
	l.UpdatedAt = p.Now.UTC()
	m.leases[p.AccountID] = l
	return newKey, nil
}

func (m *memoryRepo) MarkRenewFailed(_ context.Context, accountID, owner string, fenceToken int64, attempts int, nextRetryAt time.Time, lastErr string, alertTriggered bool, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[accountID]
	if !ok || l.LeaseOwner != owner || l.FenceToken != fenceToken {
		return ErrStaleFence
	}
	nr := nextRetryAt.UTC()
	l.Phase = RenewPhaseFailed
	l.Attempts = attempts
	l.NextRetryAt = &nr
	l.LastError = lastErr
	l.AlertTriggered = alertTriggered
	l.LeaseExpiresAt = nil
	l.UpdatedAt = now.UTC()
	m.leases[accountID] = l
	return nil
}

type fakePrivyBridge struct {
	mu           sync.Mutex
	approveCalls []vaultcore.ApproveAgentRequest
	approveErr   error
	reclaimRes   vaultcore.ReclaimFundsResult
	withdrawHash string
	onApprove    func(req vaultcore.ApproveAgentRequest)
}

func (f *fakePrivyBridge) EnsureUserAndWallet(_ context.Context, _, _ string, _ string, policy vaultcore.WithdrawDenyPolicy) (vaultcore.PrivyWallet, error) {
	if err := policy.Validate(); err != nil {
		return vaultcore.PrivyWallet{}, err
	}
	return vaultcore.PrivyWallet{
		PrivyUserID: "privy-u1",
		WalletID:    "wallet-funding-1",
		Address:     "0x1111111111111111111111111111111111111111",
	}, nil
}

func (f *fakePrivyBridge) ProvisionIsolatedWallet(_ context.Context, _, _ string, _ string, derivIdx int, policy vaultcore.WithdrawDenyPolicy) (vaultcore.PrivyWallet, error) {
	if err := policy.Validate(); err != nil {
		return vaultcore.PrivyWallet{}, err
	}
	return vaultcore.PrivyWallet{
		PrivyUserID: "privy-u1",
		WalletID:    "wallet-iso-1",
		Address:     "0x222222222222222222222222222222222222222" + string(rune('0'+derivIdx)),
	}, nil
}

func (f *fakePrivyBridge) ApproveAgent(_ context.Context, req vaultcore.ApproveAgentRequest) error {
	f.mu.Lock()
	f.approveCalls = append(f.approveCalls, req)
	err := f.approveErr
	cb := f.onApprove
	f.mu.Unlock()
	if cb != nil {
		cb(req)
	}
	return err
}

func (f *fakePrivyBridge) ReclaimFunds(_ context.Context, _ vaultcore.ReclaimFundsRequest) (vaultcore.ReclaimFundsResult, error) {
	return f.reclaimRes, nil
}

func (f *fakePrivyBridge) ExecuteWithdraw(_ context.Context, _ vaultcore.WithdrawRequest) (string, error) {
	return f.withdrawHash, nil
}

type fakeChainReader struct {
	mu     sync.Mutex
	agents map[string]bool
	err    error
}

func (c *fakeChainReader) HasExtraAgent(_ context.Context, _, agentAddr, _ string) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return false, c.err
	}
	return c.agents[strings.ToLower(agentAddr)], nil
}

func newTestVaultCore(t *testing.T, privy vaultcore.PrivyBridge, chain vaultcore.ChainAgentReader) *vaultcore.VaultCore {
	t.Helper()
	mk := make([]byte, vaultcore.AES256KeySize)
	ak := make([]byte, vaultcore.AES256KeySize)
	_, _ = rand.Read(mk)
	_, _ = rand.Read(ak)
	kr, err := vaultcore.NewKeyring(vaultcore.KeyringConfig{
		MasterActiveKeyID: "m1",
		MasterKeys:        map[string][]byte{"m1": mk},
		AgentActiveKeyID:  "a1",
		AgentKeys:         map[string][]byte{"a1": ak},
	})
	if err != nil {
		t.Fatalf("new keyring: %v", err)
	}
	kNew, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa key: %v", err)
	}
	kOld, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa key old: %v", err)
	}
	signer, err := vaultcore.NewJWTSigner(
		"echelonfi-vault",
		"echelonfi-gw",
		vaultcore.RSAKeyEntry{KeyID: "kid-active", PrivateKey: kNew},
		[]vaultcore.RSAKeyEntry{{KeyID: "kid-prev", PrivateKey: kOld}},
	)
	if err != nil {
		t.Fatalf("new jwt signer: %v", err)
	}
	core, err := vaultcore.NewVaultCore(vaultcore.Options{
		Keyring: kr,
		JWT:     signer,
		Privy:   privy,
		Chain:   chain,
		Policy:  vaultcore.DefaultWithdrawDenyPolicy(),
	})
	if err != nil {
		t.Fatalf("new vaultcore: %v", err)
	}
	return core
}

func seedAccountAndExpiringAgent(t *testing.T, repo *memoryRepo, core *vaultcore.VaultCore, now time.Time) Account {
	t.Helper()
	acc := Account{
		ID:            "acc-100",
		UserID:        "user-100",
		AccountType:   AccountTypeFunding,
		Address:       "0x1111111111111111111111111111111111111111",
		PrivyWalletID: "wallet-100",
		Network:       NetworkTestnet,
		Status:        AccountStatusActive,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	repo.accounts[acc.ID] = acc
	oldAddr := "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	kid, enc, err := core.Keyring().EncryptAgentKey(acc.ID, oldAddr, acc.Network, []byte("0x0001"))
	if err != nil {
		t.Fatalf("encrypt initial agent: %v", err)
	}
	repo.activeAgents[agentMapKey(acc.ID, acc.Network)] = AgentKey{
		ID:                  "agent-old-1",
		AccountID:           acc.ID,
		AccountAddress:      acc.Address,
		Network:             acc.Network,
		AgentAddress:        oldAddr,
		AgentName:           "init",
		KeyID:               kid,
		EncryptedPrivateKey: enc,
		ValidUntil:          now.Add(24 * time.Hour),
		Status:              AgentStatusActive,
		FenceToken:          1,
		CreatedAt:           now,
		UpdatedAt:           now,
	}
	return acc
}

func TestRenewerNormalLifecycle(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	repo := newMemoryRepo()
	chain := &fakeChainReader{agents: map[string]bool{}}
	privy := &fakePrivyBridge{
		onApprove: func(req vaultcore.ApproveAgentRequest) {
			chain.mu.Lock()
			chain.agents[strings.ToLower(req.AgentAddress)] = true
			chain.mu.Unlock()
		},
	}
	core := newTestVaultCore(t, privy, chain)
	acc := seedAccountAndExpiringAgent(t, repo, core, now)

	renewer := NewRenewer(core, repo, RenewerConfig{
		OwnerID: "inst-1",
		NowFn:   func() time.Time { return now },
	})
	if err := renewer.ScanOnce(context.Background()); err != nil {
		t.Fatalf("scan once: %v", err)
	}
	if len(privy.approveCalls) != 1 {
		t.Fatalf("expected 1 approve call, got %d", len(privy.approveCalls))
	}

	active, err := repo.GetActiveAgentKey(context.Background(), acc.ID, acc.Network)
	if err != nil {
		t.Fatalf("get active agent: %v", err)
	}
	if active.AgentAddress != privy.approveCalls[0].AgentAddress {
		t.Fatalf("active agent mismatch: got %s want %s", active.AgentAddress, privy.approveCalls[0].AgentAddress)
	}
	if active.FenceToken != 2 || active.RotatedFromID != "agent-old-1" {
		t.Fatalf("unexpected fence/rotation: fence=%d from=%s", active.FenceToken, active.RotatedFromID)
	}
	lease, _ := repo.GetRenewLease(context.Background(), acc.ID)
	if lease.Phase != RenewPhaseSucceeded || lease.PendingAgentAddress != "" {
		t.Fatalf("expected succeeded cleared lease, got %+v", lease)
	}
}

func TestRenewerCrashRecoveryZeroRemint(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	repo := newMemoryRepo()
	chain := &fakeChainReader{agents: map[string]bool{}}
	privy := &fakePrivyBridge{
		onApprove: func(req vaultcore.ApproveAgentRequest) {
			chain.mu.Lock()
			chain.agents[strings.ToLower(req.AgentAddress)] = true
			chain.mu.Unlock()
		},
	}
	core := newTestVaultCore(t, privy, chain)
	acc := seedAccountAndExpiringAgent(t, repo, core, now)

	// 模拟实例 inst-dead 在 approving 期间被强杀，租约已过期但链上 pending Agent 已生效。
	pendingAddr := "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	kid, pendingCipher, err := core.Keyring().EncryptAgentKey(acc.ID, pendingAddr, acc.Network, []byte("0x0002"))
	if err != nil {
		t.Fatalf("encrypt pending agent: %v", err)
	}
	expired := now.Add(-10 * time.Second)
	validUntil := now.Add(30 * 24 * time.Hour)
	idempKey := DeterministicRenewIdempotencyKey(acc.ID, acc.Network, "agent-old-1", now)
	repo.leases[acc.ID] = AgentRenewLease{
		AccountID:           acc.ID,
		Network:             acc.Network,
		Phase:               RenewPhaseApproving,
		FenceToken:          5,
		LeaseOwner:          "inst-dead",
		LeaseExpiresAt:      &expired,
		IdempotencyKey:      idempKey,
		PendingAgentAddress: pendingAddr,
		PendingAgentName:    "echelon-testnet-20261221",
		PendingKeyID:        kid,
		PendingCiphertext:   pendingCipher,
		PendingValidUntil:   &validUntil,
	}
	chain.agents[pendingAddr] = true

	renewer := NewRenewer(core, repo, RenewerConfig{
		OwnerID: "inst-new",
		NowFn:   func() time.Time { return now },
	})
	res, err := renewer.RenewAccount(context.Background(), acc.ID, acc.Network)
	if err != nil {
		t.Fatalf("recover renew (already on chain): %v", err)
	}
	if !res.Recovered || res.AgentAddress != pendingAddr {
		t.Fatalf("unexpected recovery result: %+v", res)
	}
	if len(privy.approveCalls) != 0 {
		t.Fatalf("expected ZERO approve calls when pending agent already on chain, got %d", len(privy.approveCalls))
	}

	// 场景 B：链上不存在时必须复用完全相同的 pending_agent_address 与 idempotency_key。
	delete(chain.agents, pendingAddr)
	repo.leases[acc.ID] = AgentRenewLease{
		AccountID:           acc.ID,
		Network:             acc.Network,
		Phase:               RenewPhaseApproving,
		FenceToken:          6,
		LeaseOwner:          "inst-dead",
		LeaseExpiresAt:      &expired,
		IdempotencyKey:      idempKey,
		PendingAgentAddress: pendingAddr,
		PendingAgentName:    "echelon-testnet-20261221",
		PendingKeyID:        kid,
		PendingCiphertext:   pendingCipher,
		PendingValidUntil:   &validUntil,
	}
	res2, err := renewer.RenewAccount(context.Background(), acc.ID, acc.Network)
	if err != nil {
		t.Fatalf("recover renew (absent on chain): %v", err)
	}
	if !res2.Recovered || len(privy.approveCalls) != 1 {
		t.Fatalf("expected 1 reused approve call, got %d", len(privy.approveCalls))
	}
	if privy.approveCalls[0].AgentAddress != pendingAddr || privy.approveCalls[0].IdempotencyKey != idempKey {
		t.Fatalf("crash recovery did not reuse pending agent/idempotency_key: %+v", privy.approveCalls[0])
	}
}

func TestRenewerStaleFenceRejected(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	repo := newMemoryRepo()
	repo.leases["acc-1"] = AgentRenewLease{
		AccountID:  "acc-1",
		Network:    NetworkTestnet,
		Phase:      RenewPhaseVerifying,
		FenceToken: 10,
		LeaseOwner: "new-owner",
	}
	_, err := repo.ReplaceActiveAgent(context.Background(), ReplaceActiveAgentParams{
		AccountID:           "acc-1",
		AccountAddress:      "0x1111111111111111111111111111111111111111",
		Network:             NetworkTestnet,
		LeaseOwner:          "old-owner",
		FenceToken:          9,
		NewAgentAddress:     "0xcccccccccccccccccccccccccccccccccccccccc",
		NewAgentName:        "stale",
		NewKeyID:            "a1",
		NewEncryptedPrivKey: "aes256gcm:a1:xyz",
		NewValidUntil:       now.Add(24 * time.Hour),
		Now:                 now,
	})
	if !errors.Is(err, ErrStaleFence) {
		t.Fatalf("expected ErrStaleFence, got %v", err)
	}
}

func TestRenewerBackoffAndAlertAfterFiveFailures(t *testing.T) {
	expected := []struct {
		attempts int
		want     time.Duration
	}{
		{1, 1 * time.Minute},
		{2, 5 * time.Minute},
		{3, 15 * time.Minute},
		{4, 1 * time.Hour},
		{6, 1 * time.Hour},
	}
	for _, tc := range expected {
		if got := BackoffDuration(tc.attempts); got != tc.want {
			t.Fatalf("attempts=%d: got %s want %s", tc.attempts, got, tc.want)
		}
	}

	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	repo := newMemoryRepo()
	chain := &fakeChainReader{agents: map[string]bool{}}
	privy := &fakePrivyBridge{approveErr: errors.New("upstream unavailable")}
	core := newTestVaultCore(t, privy, chain)
	acc := seedAccountAndExpiringAgent(t, repo, core, now)
	repo.leases[acc.ID] = AgentRenewLease{
		AccountID: acc.ID,
		Network:   acc.Network,
		Phase:     RenewPhaseFailed,
		Attempts:  5,
	}

	renewer := NewRenewer(core, repo, RenewerConfig{
		OwnerID: "inst-alert",
		NowFn:   func() time.Time { return now },
	})
	if _, err := renewer.RenewAccount(context.Background(), acc.ID, acc.Network); err == nil {
		t.Fatalf("expected error on upstream failure")
	}
	lease, _ := repo.GetRenewLease(context.Background(), acc.ID)
	if lease.Attempts != 6 || !lease.AlertTriggered {
		t.Fatalf("expected attempts=6 and AlertTriggered=true, got %+v", lease)
	}
	if !decimal.NewFromInt(1).IsPositive() {
		t.Fatalf("sanity decimal check")
	}
}

func TestRenewerApproveTimeoutButOnChainSucceeds(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	repo := newMemoryRepo()
	chain := &fakeChainReader{agents: map[string]bool{}}
	privy := &fakePrivyBridge{
		approveErr: context.DeadlineExceeded,
		onApprove: func(req vaultcore.ApproveAgentRequest) {
			chain.mu.Lock()
			chain.agents[strings.ToLower(req.AgentAddress)] = true
			chain.mu.Unlock()
		},
	}
	core := newTestVaultCore(t, privy, chain)
	acc := seedAccountAndExpiringAgent(t, repo, core, now)

	renewer := NewRenewer(core, repo, RenewerConfig{
		OwnerID: "inst-timeout",
		NowFn:   func() time.Time { return now },
	})
	res, err := renewer.RenewAccount(context.Background(), acc.ID, acc.Network)
	if err != nil {
		t.Fatalf("expected renew success when chain confirmed despite approve timeout, got %v", err)
	}
	if res.Phase != RenewPhaseSucceeded {
		t.Fatalf("expected succeeded phase, got %s", res.Phase)
	}
}
