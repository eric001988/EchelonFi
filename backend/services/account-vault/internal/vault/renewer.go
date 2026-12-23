package vault

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"echelonfi/services/account-vault/internal/vault/internal/vaultcore"
)

const (
	// DefaultRenewScanInterval 默认巡检周期。
	DefaultRenewScanInterval = 15 * time.Minute
	// DefaultRenewThreshold 提前触发续签的到期窗口（<72h）。
	DefaultRenewThreshold = 72 * time.Hour
	// DefaultAgentTTL 默认 Agent 有效期（180d，对齐 Hyperliquid 官方建议上限）。
	DefaultAgentTTL = 180 * 24 * time.Hour
	// DefaultLeaseTTL 默认租约超时时间。
	DefaultLeaseTTL = 60 * time.Second
	// DefaultScanBatchLimit 单轮扫描上限。
	DefaultScanBatchLimit = 100
	// MaxAttemptsBeforeAlert 超过该重试次数触发 P1 告警标记。
	MaxAttemptsBeforeAlert = 5
)

var defaultBackoffSchedule = []time.Duration{
	1 * time.Minute,
	5 * time.Minute,
	15 * time.Minute,
	1 * time.Hour,
}

// RenewerConfig 配置 180d Agent 自动续签调度器。
type RenewerConfig struct {
	OwnerID      string
	ScanInterval time.Duration
	Threshold    time.Duration
	AgentTTL     time.Duration
	LeaseTTL     time.Duration
	BatchLimit   int
	NowFn        func() time.Time
	Logger       *slog.Logger
}

// RenewResult 描述单账户续签执行结果。
type RenewResult struct {
	AccountID    string
	Network      string
	Phase        RenewPhase
	FenceToken   int64
	AgentAddress string
	ValidUntil   time.Time
	Recovered    bool
	AlertRaised  bool
}

// Renewer 实现 <72h 巡检、租约栅栏抢占、先落暂存后上链与崩溃接管零重复铸造状态机。
type Renewer struct {
	core *vaultcore.VaultCore
	repo VaultRepository
	cfg  RenewerConfig
	now  func() time.Time
	log  *slog.Logger
}

// NewRenewer 构造自动续签调度器。
func NewRenewer(core *vaultcore.VaultCore, repo VaultRepository, cfg RenewerConfig) *Renewer {
	if strings.TrimSpace(cfg.OwnerID) == "" {
		cfg.OwnerID = "account-vault"
	}
	if cfg.ScanInterval <= 0 {
		cfg.ScanInterval = DefaultRenewScanInterval
	}
	if cfg.Threshold <= 0 {
		cfg.Threshold = DefaultRenewThreshold
	}
	if cfg.AgentTTL <= 0 {
		cfg.AgentTTL = DefaultAgentTTL
	}
	if cfg.LeaseTTL <= 0 {
		cfg.LeaseTTL = DefaultLeaseTTL
	}
	if cfg.BatchLimit <= 0 {
		cfg.BatchLimit = DefaultScanBatchLimit
	}
	nowFn := cfg.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Renewer{
		core: core,
		repo: repo,
		cfg:  cfg,
		now:  nowFn,
		log:  logger,
	}
}

// DeterministicRenewIdempotencyKey 生成确定性续签幂等键：
// sha256(account_id || ":" || network || ":" || old_agent_key_id || ":" || date_bucket)。
func DeterministicRenewIdempotencyKey(accountID, network, oldAgentKeyID string, now time.Time) string {
	dateBucket := now.UTC().Format("20060102")
	raw := strings.Join([]string{
		strings.TrimSpace(accountID),
		strings.ToLower(strings.TrimSpace(network)),
		strings.TrimSpace(oldAgentKeyID),
		dateBucket,
	}, ":")
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// BackoffDuration 按失败次数返回退避间隔：1m / 5m / 15m / 1h。
func BackoffDuration(attempts int) time.Duration {
	if attempts <= 1 {
		return defaultBackoffSchedule[0]
	}
	idx := attempts - 1
	if idx >= len(defaultBackoffSchedule) {
		idx = len(defaultBackoffSchedule) - 1
	}
	return defaultBackoffSchedule[idx]
}

// Run 启动周期巡检循环并在 ctx 取消时等待在途续签安全结束。
func (r *Renewer) Run(ctx context.Context) error {
	if r.repo == nil {
		r.log.Warn("agent renewer disabled because repository is not configured")
		<-ctx.Done()
		return nil
	}
	if r.core.Chain() == nil {
		r.log.Warn("agent renewer disabled because chain agent reader is not configured")
		<-ctx.Done()
		return nil
	}
	if r.core.Privy() == nil {
		r.log.Info("agent renewer running in non-custodial expiry monitor mode (no Privy auto-sign)",
			slog.String("owner", r.cfg.OwnerID),
			slog.String("interval", r.cfg.ScanInterval.String()),
		)
	} else {
		r.log.Info("agent renewer started",
			slog.String("owner", r.cfg.OwnerID),
			slog.String("interval", r.cfg.ScanInterval.String()),
			slog.String("threshold", r.cfg.Threshold.String()),
		)
	}
	ticker := time.NewTicker(r.cfg.ScanInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			r.log.Info("agent renewer drained", slog.String("owner", r.cfg.OwnerID))
			return nil
		case <-ticker.C:
			if err := r.ScanOnce(ctx); err != nil && !errors.Is(err, context.Canceled) {
				r.log.Error("agent renew scan failed", slog.String("error", err.Error()))
			}
		}
	}
}

// ScanOnce 扫描所有即将在 Threshold 内过期的 active Agent 并逐个推进续签状态机。
func (r *Renewer) ScanOnce(ctx context.Context) error {
	if r.repo == nil {
		return ErrRepositoryUnavailable
	}
	if r.core.Chain() == nil {
		return nil
	}
	// 纯非托管模式：仅巡检即将过期（< 7 天）的 Agent 并记录提醒，绝不尝试后端代签续期。
	if r.core.Privy() == nil {
		now := r.now().UTC()
		expiring, err := r.repo.ListExpiringActiveAgents(ctx, now.Add(7*24*time.Hour), r.cfg.BatchLimit)
		if err != nil {
			return fmt.Errorf("list expiring active agents: %w", err)
		}
		if len(expiring) > 0 {
			r.log.Info("non-custodial agents expiring within 7d; awaiting user wallet re-approval",
				slog.Int("count", len(expiring)),
			)
		}
		return nil
	}
	now := r.now().UTC()
	expiring, err := r.repo.ListExpiringActiveAgents(ctx, now.Add(r.cfg.Threshold), r.cfg.BatchLimit)
	if err != nil {
		return fmt.Errorf("list expiring active agents: %w", err)
	}
	for _, agent := range expiring {
		if ctx.Err() != nil {
			return fmt.Errorf("scan interrupted: %w", ctx.Err())
		}
		if _, err = r.RenewAccount(ctx, agent.AccountID, agent.Network); err != nil {
			if errors.Is(err, ErrLeaseBusy) {
				continue
			}
			r.log.Error("renew account failed",
				slog.String("account_id", agent.AccountID),
				slog.String("network", agent.Network),
				slog.String("error", err.Error()),
			)
		}
	}
	return nil
}

// ForceRotate 强制对指定账户发起单账户安全续签（复用完全相同的租约与栅栏协议）。
func (r *Renewer) ForceRotate(ctx context.Context, accountID, network string) (RenewResult, error) {
	return r.RenewAccount(ctx, accountID, network)
}

// RenewAccount 执行单账户续签完整状态机：idle -> staged -> approving -> verifying -> succeeded/failed。
func (r *Renewer) RenewAccount(ctx context.Context, accountID, network string) (RenewResult, error) {
	if r.repo == nil {
		return RenewResult{}, ErrRepositoryUnavailable
	}
	if r.core.Privy() == nil || r.core.Chain() == nil {
		return RenewResult{}, errors.New("privy bridge and chain agent reader are required for renewal")
	}

	now := r.now().UTC()
	leaseUntil := now.Add(r.cfg.LeaseTTL)
	lease, acquired, err := r.repo.AcquireRenewLease(ctx, accountID, network, r.cfg.OwnerID, now, leaseUntil)
	if err != nil {
		return RenewResult{}, fmt.Errorf("acquire renew lease: %w", err)
	}
	if !acquired {
		return RenewResult{}, ErrLeaseBusy
	}

	// 启动租约续期心跳，防止外部上链耗时超过 LeaseTTL 导致脑裂。
	hbCtx, stopHB := context.WithCancel(ctx)
	var hbWG sync.WaitGroup
	hbInterval := r.cfg.LeaseTTL / 4
	if hbInterval < 50*time.Millisecond {
		hbInterval = 50 * time.Millisecond
	}
	hbWG.Add(1)
	go func() {
		defer hbWG.Done()
		t := time.NewTicker(hbInterval)
		defer t.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-t.C:
				_ = r.repo.RenewLeaseHeartbeat(hbCtx, accountID, r.cfg.OwnerID, lease.FenceToken, r.now().UTC().Add(r.cfg.LeaseTTL)) //nolint:errcheck // 心跳失败将由后续 fence_token 校验兜底
			}
		}
	}()
	defer func() {
		stopHB()
		hbWG.Wait()
	}()

	account, err := r.repo.GetAccountByID(ctx, accountID)
	if err != nil {
		return RenewResult{}, r.failLease(ctx, lease, fmt.Errorf("load account: %w", err))
	}
	activeAgent, err := r.repo.GetActiveAgentKey(ctx, accountID, network)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return RenewResult{}, r.failLease(ctx, lease, fmt.Errorf("load active agent key: %w", err))
	}

	// 崩溃接管零重复铸造：若租约已有 pending_agent_address，严禁重新生成新私钥覆盖暂存。
	recovered := false
	needApprove := true
	if lease.PendingAgentAddress != "" && lease.PendingCiphertext != "" {
		recovered = true
		existsOnChain, chainErr := r.core.Chain().HasExtraAgent(ctx, account.Address, lease.PendingAgentAddress, network)
		if chainErr != nil {
			return RenewResult{}, r.failLease(ctx, lease, fmt.Errorf("check pending agent on chain: %w", chainErr))
		}
		if existsOnChain {
			needApprove = false
			r.log.Info("recovered pending agent already active on chain",
				slog.String("account_id", accountID),
				slog.String("agent_address", lease.PendingAgentAddress),
				slog.Int64("fence_token", lease.FenceToken),
			)
		} else {
			r.log.Info("reusing staged pending agent after crash recovery",
				slog.String("account_id", accountID),
				slog.String("agent_address", lease.PendingAgentAddress),
				slog.Int64("fence_token", lease.FenceToken),
			)
		}
	} else {
		oldKeyID := "initial"
		if activeAgent != nil && activeAgent.ID != "" {
			oldKeyID = activeAgent.ID
		}
		staged, stageErr := r.stageNewAgent(ctx, lease, accountID, network, oldKeyID, now)
		if stageErr != nil {
			return RenewResult{}, r.failLease(ctx, lease, stageErr)
		}
		lease = staged
	}

	validUntil := now.Add(r.cfg.AgentTTL)
	if lease.PendingValidUntil != nil {
		validUntil = lease.PendingValidUntil.UTC()
	}

	if needApprove {
		if err = r.repo.UpdateRenewPhase(ctx, accountID, r.cfg.OwnerID, lease.FenceToken, RenewPhaseApproving, r.now().UTC()); err != nil {
			return RenewResult{}, fmt.Errorf("transition lease to approving: %w", err)
		}
		approveErr := r.core.Privy().ApproveAgent(ctx, vaultcore.ApproveAgentRequest{
			IdempotencyKey: lease.IdempotencyKey,
			WalletID:       account.PrivyWalletID,
			AccountAddress: account.Address,
			AgentAddress:   lease.PendingAgentAddress,
			AgentName:      lease.PendingAgentName,
			Network:        network,
			ValidUntil:     validUntil,
		})

		// 无论上游返回成功、超时还是网络不确定，均先进入 verifying 核查链上是否已生效。
		if err = r.repo.UpdateRenewPhase(ctx, accountID, r.cfg.OwnerID, lease.FenceToken, RenewPhaseVerifying, r.now().UTC()); err != nil {
			return RenewResult{}, fmt.Errorf("transition lease to verifying: %w", err)
		}
		existsOnChain, chainErr := r.core.Chain().HasExtraAgent(ctx, account.Address, lease.PendingAgentAddress, network)
		if chainErr != nil {
			return RenewResult{}, r.failLease(ctx, lease, fmt.Errorf("verify agent on chain: %w", chainErr))
		}
		if !existsOnChain {
			if approveErr != nil {
				return RenewResult{}, r.failLease(ctx, lease, fmt.Errorf("approve agent failed and absent on chain: %w", approveErr))
			}
			return RenewResult{}, r.failLease(ctx, lease, errors.New("agent not yet visible in extraAgents on chain"))
		}
	} else {
		if err = r.repo.UpdateRenewPhase(ctx, accountID, r.cfg.OwnerID, lease.FenceToken, RenewPhaseVerifying, r.now().UTC()); err != nil {
			return RenewResult{}, fmt.Errorf("transition recovered lease to verifying: %w", err)
		}
	}

	// 单事务原子替换（WHERE fence_token = $tok）。
	replaced, err := r.repo.ReplaceActiveAgent(ctx, ReplaceActiveAgentParams{
		AccountID:           accountID,
		AccountAddress:      account.Address,
		Network:             network,
		LeaseOwner:          r.cfg.OwnerID,
		FenceToken:          lease.FenceToken,
		NewAgentAddress:     lease.PendingAgentAddress,
		NewAgentName:        lease.PendingAgentName,
		NewKeyID:            lease.PendingKeyID,
		NewEncryptedPrivKey: lease.PendingCiphertext,
		NewValidUntil:       validUntil,
		Now:                 r.now().UTC(),
	})
	if err != nil {
		if errors.Is(err, ErrStaleFence) {
			return RenewResult{}, fmt.Errorf("replace active agent: %w", err)
		}
		return RenewResult{}, r.failLease(ctx, lease, fmt.Errorf("replace active agent: %w", err))
	}

	return RenewResult{
		AccountID:    accountID,
		Network:      network,
		Phase:        RenewPhaseSucceeded,
		FenceToken:   replaced.FenceToken,
		AgentAddress: replaced.AgentAddress,
		ValidUntil:   replaced.ValidUntil,
		Recovered:    recovered,
	}, nil
}

func (r *Renewer) stageNewAgent(
	ctx context.Context,
	lease AgentRenewLease,
	accountID string,
	network string,
	oldKeyID string,
	now time.Time,
) (AgentRenewLease, error) {
	agentAddr, privKeyHex, err := vaultcore.GenerateAgentKeyPair()
	if err != nil {
		return AgentRenewLease{}, fmt.Errorf("generate agent key pair: %w", err)
	}
	defer clear(privKeyHex)

	keyID, ciphertext, err := r.core.Keyring().EncryptAgentKey(accountID, agentAddr, network, privKeyHex)
	if err != nil {
		return AgentRenewLease{}, fmt.Errorf("encrypt pending agent key: %w", err)
	}

	validUntil := now.Add(r.cfg.AgentTTL)
	idempKey := DeterministicRenewIdempotencyKey(accountID, network, oldKeyID, now)
	agentName := buildShortAgentName(network, agentAddr)

	staged, err := r.repo.SaveStagedRenew(ctx, SaveStagedRenewParams{
		AccountID:           accountID,
		Network:             network,
		LeaseOwner:          r.cfg.OwnerID,
		FenceToken:          lease.FenceToken,
		IdempotencyKey:      idempKey,
		PendingAgentAddress: agentAddr,
		PendingAgentName:    agentName,
		PendingKeyID:        keyID,
		PendingCiphertext:   ciphertext,
		PendingValidUntil:   validUntil,
		Now:                 now,
	})
	if err != nil {
		return AgentRenewLease{}, fmt.Errorf("save staged renew lease: %w", err)
	}
	return staged, nil
}

func (r *Renewer) failLease(ctx context.Context, lease AgentRenewLease, cause error) error {
	nextAttempts := lease.Attempts + 1
	backoff := BackoffDuration(nextAttempts)
	now := r.now().UTC()
	nextRetry := now.Add(backoff)
	alertFlag := nextAttempts > MaxAttemptsBeforeAlert

	if alertFlag {
		r.log.Error("agent renew exceeded retry threshold",
			slog.Bool("alert", true),
			slog.String("severity", "P1"),
			slog.String("account_id", lease.AccountID),
			slog.String("network", lease.Network),
			slog.Int("attempts", nextAttempts),
			slog.String("next_retry_at", nextRetry.Format(time.RFC3339)),
			slog.String("error", cause.Error()),
		)
	} else {
		r.log.Warn("agent renew attempt failed, scheduled retry",
			slog.String("account_id", lease.AccountID),
			slog.String("network", lease.Network),
			slog.Int("attempts", nextAttempts),
			slog.String("backoff", backoff.String()),
			slog.String("error", cause.Error()),
		)
	}

	if markErr := r.repo.MarkRenewFailed(ctx, lease.AccountID, r.cfg.OwnerID, lease.FenceToken, nextAttempts, nextRetry, cause.Error(), alertFlag, now); markErr != nil {
		return fmt.Errorf("mark renew failed (%w): %w", markErr, cause)
	}
	return cause
}
