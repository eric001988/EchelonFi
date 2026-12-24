package copy_engine

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/metrics"
	"echelonfi/pkg/copymath"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
	"golang.org/x/sync/errgroup"
)

// Config 定义 copy-engine 运行配置。
type Config struct {
	InstanceID                 string
	ConfigDigest               string
	UrgentBatchSize            int
	OpenBatchSize              int
	UrgentPoolSize             int
	OpenPoolSize               int
	FanoutConcurrency          int
	LeaseTTL                   time.Duration
	LeaseRenewInterval         time.Duration
	DrainTimeout               time.Duration
	RepairPollInterval         time.Duration
	ReclaimPollInterval        time.Duration
	HeartbeatIntervalUrgent    time.Duration
	HeartbeatIntervalOpen      time.Duration
	EmergencyCloseOnSLFailure  bool
	StartupPendingTargets      []PendingTarget
	DustThreshold              decimal.Decimal
	MinReclaimUSDC             decimal.Decimal
}

func (c Config) withDefaults() Config {
	if c.InstanceID == "" {
		c.InstanceID = "copy-engine-local"
	}
	if c.UrgentBatchSize <= 0 {
		c.UrgentBatchSize = 8
	}
	if c.OpenBatchSize <= 0 {
		c.OpenBatchSize = 4
	}
	if c.UrgentPoolSize <= 0 {
		c.UrgentPoolSize = 16
	}
	if c.OpenPoolSize <= 0 {
		c.OpenPoolSize = 8
	}
	if c.FanoutConcurrency <= 0 {
		c.FanoutConcurrency = 16
	}
	if c.LeaseTTL <= 0 {
		c.LeaseTTL = DefaultLeaseTTL
	}
	if c.LeaseRenewInterval <= 0 {
		c.LeaseRenewInterval = DefaultLeaseRenewInterval
	}
	if c.DrainTimeout <= 0 {
		c.DrainTimeout = 30 * time.Second
	}
	if c.RepairPollInterval <= 0 {
		c.RepairPollInterval = 3 * time.Second
	}
	if c.ReclaimPollInterval <= 0 {
		c.ReclaimPollInterval = 15 * time.Second
	}
	if c.HeartbeatIntervalUrgent <= 0 {
		c.HeartbeatIntervalUrgent = 5 * time.Second
	}
	if c.HeartbeatIntervalOpen <= 0 {
		c.HeartbeatIntervalOpen = 8 * time.Second
	}
	if c.DustThreshold.LessThanOrEqual(decimal.Zero) {
		c.DustThreshold = decimal.RequireFromString(DefaultDustThreshold)
	}
	if c.MinReclaimUSDC.LessThanOrEqual(decimal.Zero) {
		c.MinReclaimUSDC = decimal.RequireFromString(DefaultMinReclaimUSDC)
	}
	return c
}

// Dependencies 聚合 copy-engine 运行所需的外部抽象依赖（严禁包含任何 account-vault RPC 客户端）。
type Dependencies struct {
	UoW            pg.UnitOfWork
	Epochs         PositionFenceStore
	Orders         OrderStore
	Subscriptions  SubscriptionStore
	Allocations    AllocationStore
	Repairs        StopLossRepairStore
	Reclaims       ReclaimStore
	Outbox         OutboxEmitter
	Signer         LocalAgentSigner
	Prices         MidPriceProvider
	Features       SignalFeatureBuilder
	Decision       DecisionEvaluator
	CloseVeto      CloseVetoPolicy
	VetoCounter    CloseVetoCounterStore
	BuilderFee     BuilderFeeProvider
	Executions     ExecutionRecorder
	UrgentConsumer mq.PullConsumer
	OpenConsumer   mq.PullConsumer
	Metrics        *metrics.Registry
	Now            func() time.Time
}

// Engine 是无锁、双轨、双上下文排水的跟单执行引擎核心实例。
// 严禁维护内存 followerPositions Map、pendingCloses 队列、seenSignals Map 或进程内资金 Mutex。
type Engine struct {
	cfg      Config
	deps     Dependencies
	logger   *slog.Logger
	executor *Executor
	repair   *RepairService
	nowFn    func() time.Time

	draining     atomic.Bool
	drainOnce    sync.Once
	cancelFetch  atomic.Pointer[context.CancelFunc]

	urgentProcessed *metrics.Counter
	openProcessed   *metrics.Counter
	openAborted     *metrics.Counter
	invalidSignals  *metrics.Counter
	drainTriggered  *metrics.Counter
}

// NewEngine 构造 copy-engine 执行引擎实例。
func NewEngine(cfg Config, deps Dependencies, logger *slog.Logger) *Engine {
	cfg = cfg.withDefaults()
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	reg := deps.Metrics
	if reg == nil {
		reg = metrics.NewRegistry("copy-engine")
	}
	repairSvc := NewRepairService(
		RepairConfig{
			OwnerID:                   cfg.InstanceID,
			DustThreshold:             cfg.DustThreshold,
			MinReclaimUSDC:            cfg.MinReclaimUSDC,
			EmergencyCloseOnSLFailure: cfg.EmergencyCloseOnSLFailure,
		},
		deps.Epochs,
		deps.Orders,
		deps.Allocations,
		deps.Repairs,
		deps.Reclaims,
		deps.Subscriptions,
		deps.Outbox,
		deps.Signer,
		deps.Prices,
		logger,
		nowFn,
	)
	exec := NewExecutor(
		ExecutorConfig{
			OwnerID:       cfg.InstanceID,
			DustThreshold: cfg.DustThreshold,
			LeaseTTL:      cfg.LeaseTTL,
		},
		ExecutorDeps{
			UoW:         deps.UoW,
			Fences:      deps.Epochs,
			Orders:      deps.Orders,
			Allocations: deps.Allocations,
			Repairs:     deps.Repairs,
			RepairSvc:   repairSvc,
			Outbox:      deps.Outbox,
			Signer:      deps.Signer,
			Prices:      deps.Prices,
			CloseVeto:   deps.CloseVeto,
			VetoCounter: deps.VetoCounter,
			BuilderFee:  deps.BuilderFee,
			Executions:  deps.Executions,
			Logger:      logger,
			Now:         nowFn,
		},
	)
	return &Engine{
		cfg:             cfg,
		deps:            deps,
		logger:          logger,
		executor:        exec,
		repair:          repairSvc,
		nowFn:           nowFn,
		urgentProcessed: reg.Counter("echelon_copy_urgent_processed_total", "紧急快轨信号处理总数"),
		openProcessed:   reg.Counter("echelon_copy_open_processed_total", "开仓轨信号处理总数"),
		openAborted:     reg.Counter("echelon_copy_open_aborted_total", "开仓轨放弃下单总数"),
		invalidSignals:  reg.Counter("echelon_copy_invalid_signals_total", "无效或错轨信号总数"),
		drainTriggered:  reg.Counter("echelon_copy_drain_triggered_total", "触发优雅排水次数"),
	}
}

// Executor 返回底层订单执行器（便于测试与接线）。
func (e *Engine) Executor() *Executor { return e.executor }

// RepairService 返回底层止损修复/对账/回收服务（便于测试与接线）。
func (e *Engine) RepairService() *RepairService { return e.repair }

// IsDraining 报告引擎是否已进入排水态。
func (e *Engine) IsDraining() bool { return e.draining.Load() }

// RequestDrain 触发双上下文排水：立即取消 fetchCtx 停止拉取新消息，保留 drainCtx 排空在途任务。
func (e *Engine) RequestDrain(reason string) {
	e.drainOnce.Do(func() {
		e.draining.Store(true)
		e.drainTriggered.Inc()
		e.logger.Info("copy-engine entering draining state", slog.String("reason", reason))
		if fnPtr := e.cancelFetch.Load(); fnPtr != nil && *fnPtr != nil {
			(*fnPtr)()
		}
	})
}

// Run 使用父 ctx 派生 fetchCtx 与 drainCtx 启动快慢双轨消费循环、启动接管恢复与后台修复/回收巡检。
// 暴露清晰签名 Run(ctx, cfg, deps, logger) error 供 Phase 3B cmd/worker-bundle 统一挂载。
func Run(ctx context.Context, cfg Config, deps Dependencies, logger *slog.Logger) error {
	eng := NewEngine(cfg, deps, logger)
	return eng.Run(ctx)
}

// Run 启动引擎工作循环，直到 ctx 取消或触发 RequestDrain，并等待在途消息按 drainCtx 排空后退出。
func (e *Engine) Run(ctx context.Context) error {
	e.logger.Info("worker started",
		slog.String("worker", "copy-engine"),
		slog.String("instance_id", e.cfg.InstanceID),
		slog.Int("urgent_pool", e.cfg.UrgentPoolSize),
		slog.Int("open_pool", e.cfg.OpenPoolSize),
	)

	// 启动接管：扫描预置或外部发现的 SUBMITTING / SUBMITTED_PENDING_VERIFY 目标执行先查再核销。
	for _, target := range e.cfg.StartupPendingTargets {
		if _, err := e.executor.RecoverTarget(ctx, target); err != nil {
			e.logger.Warn("startup pending_verify recovery failed",
				slog.String("execution_network", string(target.ExecutionNetwork)),
				slog.String("account_addr", target.AccountAddr),
				slog.String("coin", target.Coin),
				slog.String("error", err.Error()),
			)
		}
	}

	fetchCtx, cancelFetch := context.WithCancel(ctx)
	e.cancelFetch.Store(&cancelFetch)
	defer cancelFetch()

	// 独立 drainCtx：父 ctx 取消（SIGTERM）后依然有 DrainTimeout 保护已进入 SUBMITTING/平仓/修复的在途任务。
	drainCtx, cancelDrain := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelDrain()

	var loopsWG sync.WaitGroup
	if e.deps.UrgentConsumer != nil {
		loopsWG.Add(1)
		go func() {
			defer loopsWG.Done()
			e.runUrgentLoop(fetchCtx, drainCtx)
		}()
	}
	if e.deps.OpenConsumer != nil {
		loopsWG.Add(1)
		go func() {
			defer loopsWG.Done()
			e.runOpenLoop(fetchCtx, drainCtx)
		}()
	}
	if e.deps.Repairs != nil {
		loopsWG.Add(1)
		go func() {
			defer loopsWG.Done()
			e.runPeriodicLoop(fetchCtx, e.cfg.RepairPollInterval, func(runCtx context.Context) {
				if _, err := e.repair.RunStopLossRepairOnce(runCtx); err != nil {
					e.logger.Warn("stop loss repair poll failed", slog.String("error", err.Error()))
				}
			})
		}()
	}
	if e.deps.Reclaims != nil {
		loopsWG.Add(1)
		go func() {
			defer loopsWG.Done()
			e.runPeriodicLoop(fetchCtx, e.cfg.ReclaimPollInterval, func(runCtx context.Context) {
				if _, err := e.repair.RunReclaimOnce(runCtx); err != nil {
					e.logger.Warn("reclaim poll failed", slog.String("error", err.Error()))
				}
			})
		}()
	}

	// 若未接消费者且也未在独立退出信号中，阻塞等待 ctx.Done() 或 RequestDrain。
	<-fetchCtx.Done()
	e.draining.Store(true)

	// 停拉后开启有界 drainCtx 排空窗口。
	drainDeadlineCtx, cancelDeadline := context.WithTimeout(drainCtx, e.cfg.DrainTimeout)
	defer cancelDeadline()

	done := make(chan struct{})
	go func() {
		loopsWG.Wait()
		close(done)
	}()

	var drainErr error
	select {
	case <-done:
	case <-drainDeadlineCtx.Done():
		cancelDrain()
		drainErr = fmt.Errorf("copy-engine drain timeout after %s: %w", e.cfg.DrainTimeout, drainDeadlineCtx.Err())
	}

	if e.deps.UrgentConsumer != nil {
		if err := e.deps.UrgentConsumer.Drain(drainDeadlineCtx); err != nil && drainErr == nil {
			drainErr = fmt.Errorf("drain urgent consumer: %w", err)
		}
	}
	if e.deps.OpenConsumer != nil {
		if err := e.deps.OpenConsumer.Drain(drainDeadlineCtx); err != nil && drainErr == nil {
			drainErr = fmt.Errorf("drain open consumer: %w", err)
		}
	}

	e.logger.Info("worker drained", slog.String("worker", "copy-engine"))
	return drainErr
}

// runUrgentLoop 驱动紧急快轨 Consumer：独立 goroutine 池（16），永不与开仓轨共享。
func (e *Engine) runUrgentLoop(fetchCtx, drainCtx context.Context) {
	sem := make(chan struct{}, e.cfg.UrgentPoolSize)
	var wg sync.WaitGroup
	for fetchCtx.Err() == nil && !e.draining.Load() {
		msgs, err := e.deps.UrgentConsumer.Fetch(fetchCtx, e.cfg.UrgentBatchSize)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || fetchCtx.Err() != nil {
				break
			}
			e.logger.Warn("fetch urgent batch failed", slog.String("error", err.Error()))
			continue
		}
		for _, msg := range msgs {
			if fetchCtx.Err() != nil || e.draining.Load() {
				e.safeNak(drainCtx, msg)
				continue
			}
			wg.Add(1)
			sem <- struct{}{}
			go func(m mq.Message) {
				defer wg.Done()
				defer func() { <-sem }()
				e.handleUrgentMessage(drainCtx, m)
			}(msg)
		}
	}
	wg.Wait()
}

// runOpenLoop 驱动开仓慢轨 Consumer：独立 goroutine 池（8），允许在 EVALUATING 阶段被 fetchCtx 立即中断并 Nak。
func (e *Engine) runOpenLoop(fetchCtx, drainCtx context.Context) {
	sem := make(chan struct{}, e.cfg.OpenPoolSize)
	var wg sync.WaitGroup
	for fetchCtx.Err() == nil && !e.draining.Load() {
		msgs, err := e.deps.OpenConsumer.Fetch(fetchCtx, e.cfg.OpenBatchSize)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || fetchCtx.Err() != nil {
				break
			}
			e.logger.Warn("fetch open batch failed", slog.String("error", err.Error()))
			continue
		}
		for _, msg := range msgs {
			if fetchCtx.Err() != nil || e.draining.Load() {
				e.safeNak(drainCtx, msg)
				continue
			}
			wg.Add(1)
			sem <- struct{}{}
			go func(m mq.Message) {
				defer wg.Done()
				defer func() { <-sem }()
				e.handleOpenMessage(fetchCtx, drainCtx, m)
			}(msg)
		}
	}
	wg.Wait()
}

func (e *Engine) handleUrgentMessage(drainCtx context.Context, msg mq.Message) {
	stopHB := startMsgHeartbeat(drainCtx, msg, e.cfg.HeartbeatIntervalUrgent)
	defer stopHB()

	sig, err := DecodeUrgentSignal(msg.Payload())
	if err != nil {
		e.invalidSignals.Inc()
		e.logger.Error("invalid urgent signal payload dropped (dead-lettered)",
			slog.String("lane", LaneUrgent),
			slog.String("msg_id", msg.ID()),
			slog.Int("payload_bytes", len(msg.Payload())),
			slog.String("error", err.Error()),
		)
		// 错误轨道或坏包 Ack 以免阻塞快轨重试风暴，已计入指标并记录完整定位字段。
		e.safeAck(drainCtx, msg)
		return
	}
	if err = e.processUrgentSignal(drainCtx, sig); err != nil {
		e.logger.Warn("process urgent signal failed, naking for retry",
			slog.String("signal_id", sig.SignalID),
			slog.String("coin", sig.Coin),
			slog.String("error", err.Error()),
		)
		e.safeNak(drainCtx, msg)
		return
	}
	e.urgentProcessed.Inc()
	e.safeAck(drainCtx, msg)
}

func (e *Engine) handleOpenMessage(fetchCtx, drainCtx context.Context, msg mq.Message) {
	stopHB := startMsgHeartbeat(drainCtx, msg, e.cfg.HeartbeatIntervalOpen)
	defer stopHB()

	sig, err := DecodeOpenSignal(msg.Payload())
	if err != nil {
		e.invalidSignals.Inc()
		e.logger.Error("invalid open signal payload dropped (dead-lettered)",
			slog.String("lane", LaneOpen),
			slog.String("msg_id", msg.ID()),
			slog.Int("payload_bytes", len(msg.Payload())),
			slog.String("error", err.Error()),
		)
		e.safeAck(drainCtx, msg)
		return
	}
	if err = e.processOpenSignal(fetchCtx, drainCtx, sig); err != nil {
		if errors.Is(err, context.Canceled) && fetchCtx.Err() != nil {
			// SIGTERM 时仍处于 EVALUATING 阶段未发单：立即 Nak 回吐交给新容器。
			e.safeNak(drainCtx, msg)
			return
		}
		e.logger.Warn("process open signal failed, naking for retry",
			slog.String("signal_id", sig.SignalID),
			slog.String("coin", sig.Coin),
			slog.String("error", err.Error()),
		)
		e.safeNak(drainCtx, msg)
		return
	}
	e.openProcessed.Inc()
	e.safeAck(drainCtx, msg)
}

func (e *Engine) safeAck(ctx context.Context, msg mq.Message) {
	if err := msg.Ack(ctx); err != nil {
		e.logger.Warn("ack message failed", slog.String("msg_id", msg.ID()), slog.String("error", err.Error()))
	}
}

func (e *Engine) safeNak(ctx context.Context, msg mq.Message) {
	if err := msg.Nak(ctx); err != nil {
		e.logger.Warn("nak message failed", slog.String("msg_id", msg.ID()), slog.String("error", err.Error()))
	}
}

// processUrgentSignal 严格只接收 RiskReducingSignal：
// - 若携带 TargetSubscriptionID（如 manual_close），严禁按鲸鱼全网扇出，仅精确平仓目标订阅（允许 paused/stopped/circuit_broken）；
// - 否则按鲸鱼查询 active/paused/circuit_broken 订阅保障逃命平仓不漏人；
// - 扇出采用独立错误收集，绝不因单一订阅失败取消其他健康用户。
func (e *Engine) processUrgentSignal(ctx context.Context, sig RiskReducingSignal) error {
	if e.deps.Subscriptions == nil || e.deps.Epochs == nil {
		return errors.New("copy_engine: subscriptions or epochs store unavailable")
	}
	var subs []SubscriptionView
	var err error
	if sig.TargetSubscriptionID != "" {
		sub, found, getErr := e.deps.Subscriptions.GetSubscriptionByID(ctx, sig.TargetSubscriptionID)
		if getErr != nil {
			return fmt.Errorf("get target subscription for urgent signal: %w", getErr)
		}
		if !found {
			return nil
		}
		if sub.SignalNetwork != sig.SignalNetwork || !strings.EqualFold(sub.WhaleAddress, sig.WhaleAddress) {
			e.logger.Warn("urgent signal target subscription mismatch ignored",
				slog.String("subscription_id", sig.TargetSubscriptionID),
				slog.String("whale_address", sig.WhaleAddress),
			)
			return nil
		}
		subs = []SubscriptionView{sub}
	} else {
		subs, err = e.deps.Subscriptions.ListRiskReducingSubscriptionsBySignalWhale(ctx, sig.SignalNetwork, sig.WhaleAddress)
		if err != nil {
			return fmt.Errorf("list risk reducing subscriptions for urgent signal: %w", err)
		}
	}
	if len(subs) == 0 {
		return nil
	}
	shuffled := shuffleSubscriptions(subs)
	var (
		mu   sync.Mutex
		errs []error
	)
	g := new(errgroup.Group)
	g.SetLimit(e.cfg.FanoutConcurrency)
	for _, sub := range shuffled {
		s := sub
		g.Go(func() error {
			_, execAddr, _ := s.ResolveExecutionAccount(sig.Coin)
			leaseOwner := uniqueLeaseOwner(e.cfg.InstanceID)
			lease, acqErr := e.deps.Epochs.AcquireRiskReducingFence(ctx, s.ExecutionNetwork, execAddr, sig.Coin, leaseOwner, e.cfg.LeaseTTL)
			if acqErr != nil {
				mu.Lock()
				errs = append(errs, fmt.Errorf("sub %s acquire risk reducing fence: %w", s.ID, acqErr))
				mu.Unlock()
				return nil
			}
			lease.InitExpiry(lease.ExpiresAt)
			releasedWithDec := false
			defer func() {
				if releasedWithDec {
					return
				}
				if relErr := e.deps.Epochs.ReleaseEpochLease(context.WithoutCancel(ctx), lease, true); relErr != nil {
					if decErr := e.deps.Epochs.DecrementPendingRiskCount(context.WithoutCancel(ctx), s.ExecutionNetwork, execAddr, sig.Coin); decErr != nil {
						e.logger.Error("decrement pending_risk_cnt failed on defer", slog.String("coin", sig.Coin), slog.String("error", decErr.Error()))
					}
				}
			}()

			stopRenew := e.startLeaseRenewer(ctx, &lease)
			outcome, execErr := e.executor.ExecuteRiskReducing(ctx, sig, s, lease)
			stopRenew()
			if relErr := e.deps.Epochs.ReleaseEpochLease(context.WithoutCancel(ctx), lease, true); relErr != nil {
				if decErr := e.deps.Epochs.DecrementPendingRiskCount(context.WithoutCancel(ctx), s.ExecutionNetwork, execAddr, sig.Coin); decErr != nil {
					e.logger.Error("decrement pending_risk_cnt failed", slog.String("coin", sig.Coin), slog.String("error", decErr.Error()))
				}
			}
			releasedWithDec = true
			if execErr != nil {
				mu.Lock()
				errs = append(errs, fmt.Errorf("sub %s urgent exec: %w", s.ID, execErr))
				mu.Unlock()
				return nil
			}
			// 穷举处理密封接口 CloseOutcome。
			switch out := outcome.(type) {
			case FullyClosed:
				e.logger.Info("position fully closed",
					slog.String("order_id", out.OrderID()),
					slog.String("coin", out.Coin),
					slog.String("account_addr", out.AccountAddr),
				)
			case StopLossRestored:
				e.logger.Info("remaining position stop loss restored",
					slog.String("order_id", out.OrderID()),
					slog.String("sl_cloid", out.StopLossCloid),
					slog.String("remaining_sz", out.RemainingSz.String()),
				)
			case RepairQueued:
				e.logger.Warn("stop loss repair queued after partial close",
					slog.String("order_id", out.OrderID()),
					slog.String("repair_task_id", out.RepairTaskID),
					slog.String("remaining_sz", out.RemainingSz.String()),
				)
			case CloseDeferred:
				e.logger.Info("close deferred under veto policy",
					slog.String("order_id", out.OrderID()),
					slog.Int("consecutive_veto", out.ConsecutiveVeto),
					slog.String("reason", out.Reason),
				)
				mu.Lock()
				errs = append(errs, fmt.Errorf("sub %s close deferred: %s", s.ID, out.Reason))
				mu.Unlock()
			default:
				mu.Lock()
				errs = append(errs, fmt.Errorf("unexpected close outcome type: %T", out))
				mu.Unlock()
			}
			return nil
		})
	}
	_ = g.Wait()
	if len(errs) > 0 {
		return fmt.Errorf("urgent signal fanout failed: %w", errors.Join(errs...))
	}
	return nil
}

// processOpenSignal 严格只接收 OpenSignal：
// 1. 信号级客观特征包只构建一次并只读共享；
// 2. 两阶段无锁评估：短读 observed_open_epoch -> 无锁调用 DecisionEvaluator (受 fetchCtx 控制可中断) ->
//    AcquireOpenFenceIfFresh 条件更新；若返回 ok=false 则零上链并标 ABORTED_SUPERSEDED！
func (e *Engine) processOpenSignal(fetchCtx, drainCtx context.Context, sig OpenSignal) error {
	if e.deps.Subscriptions == nil || e.deps.Epochs == nil {
		return errors.New("copy_engine: subscriptions or epochs store unavailable")
	}
	subs, err := e.deps.Subscriptions.ListActiveSubscriptionsBySignalWhale(fetchCtx, sig.SignalNetwork, sig.WhaleAddress)
	if err != nil {
		return fmt.Errorf("list active subscriptions for open signal: %w", err)
	}
	if len(subs) == 0 {
		return nil
	}

	var bundle *SignalFeatureBundle
	if e.deps.Features != nil {
		b, bErr := e.deps.Features.Build(fetchCtx, sig)
		if bErr != nil {
			return fmt.Errorf("build signal feature bundle: %w", bErr)
		}
		bundle = b
	}

	shuffled := shuffleSubscriptions(subs)
	var (
		mu   sync.Mutex
		errs []error
	)
	g := new(errgroup.Group)
	g.SetLimit(e.cfg.FanoutConcurrency)
	for _, sub := range shuffled {
		s := sub
		g.Go(func() error {
			if execErr := e.executeOpenForSubscription(fetchCtx, drainCtx, sig, s, bundle); execErr != nil {
				mu.Lock()
				errs = append(errs, fmt.Errorf("sub %s open exec: %w", s.ID, execErr))
				mu.Unlock()
			}
			return nil
		})
	}
	_ = g.Wait()
	if len(errs) > 0 {
		return fmt.Errorf("open signal fanout failed: %w", errors.Join(errs...))
	}
	return nil
}

func (e *Engine) executeOpenForSubscription(
	fetchCtx, drainCtx context.Context,
	sig OpenSignal,
	sub SubscriptionView,
	bundle *SignalFeatureBundle,
) error {
	_, execAddr, _ := sub.ResolveExecutionAccount(sig.Coin)

	// 阶段 1：短事务确保行存在并读取 observed_open_epoch，随后立即释放数据库连接。
	epochRow, err := e.deps.Epochs.EnsurePositionEpochRow(fetchCtx, sub.ExecutionNetwork, execAddr, sig.Coin)
	if err != nil {
		return fmt.Errorf("ensure position epoch row: %w", err)
	}
	observedEpoch := epochRow.OpenEpoch

	// 阶段 1.5（用户需求 #3）：零成本前置硬门禁短路决策模型。
	// 若币种未上架、账户无可用资金、或已有同币反向冲突仓位（明显无法跟单），直接跳过，绝不调用大模型！
	if sub.DecisionEnabled && sig.Decision == nil && e.deps.Decision != nil && e.deps.Prices != nil && e.deps.Signer != nil {
		if _, found, rErr := e.deps.Prices.ResolveAsset(fetchCtx, sub.ExecutionNetwork, sig.Coin); rErr == nil && !found {
			e.logger.Info("precheck skipped before decision model: coin unlisted on execution network",
				slog.String("subscription_id", sub.ID), slog.String("coin", sig.Coin))
			return nil
		}
		if liveMid, midFound, mErr := e.deps.Prices.MidPrice(fetchCtx, sub.ExecutionNetwork, sig.Coin); mErr == nil && !midFound {
			e.logger.Info("precheck skipped before decision model: mid price missing",
				slog.String("subscription_id", sub.ID), slog.String("coin", sig.Coin))
			return nil
		} else if mErr == nil && midFound {
			if snap, sErr := e.deps.Signer.FetchClearinghouseState(fetchCtx, sub.ExecutionNetwork, execAddr); sErr == nil {
				avail := snap.Withdrawable
				if avail.LessThanOrEqual(decimal.Zero) {
					avail = snap.AccountValue
				}
				if avail.LessThanOrEqual(decimal.Zero) {
					e.logger.Info("precheck skipped before decision model: insufficient balance",
						slog.String("subscription_id", sub.ID), slog.String("coin", sig.Coin))
					return nil
				}
				effSide := EffectiveOrderSide(sig.WhaleSide, sub.FollowDirection)
				isBuy := effSide == SideBuy
				for _, pos := range snap.PositionsByCoin {
					if !strings.EqualFold(pos.Coin, sig.Coin) || pos.Szi.IsZero() {
						continue
					}
					if (isBuy && pos.Szi.IsNegative()) || (!isBuy && pos.Szi.IsPositive()) {
						e.logger.Info("precheck skipped before decision model: opposite coin conflict",
							slog.String("subscription_id", sub.ID), slog.String("coin", sig.Coin))
						return nil
					}
				}
				if strings.EqualFold(sub.CopyMode, "fixed_amount") || strings.EqualFold(sub.CopyMode, "fixed_margin") {
					estNotional := sub.FixedMarginUSDC.Mul(decimal.NewFromInt(int64(max(sub.MaxLeverage, 1))))
					if estNotional.LessThan(decimal.NewFromInt(10)) || sub.FixedMarginUSDC.GreaterThan(avail) {
						e.logger.Info("precheck skipped before decision model: fixed margin below min notional or exceeds balance",
							slog.String("subscription_id", sub.ID), slog.String("coin", sig.Coin), slog.String("available", avail.String()), slog.String("fixed_margin", sub.FixedMarginUSDC.String()))
						return nil
					}
				}
				_ = liveMid
			}
		}
	}

	// 阶段 2：无锁决策评估（受 fetchCtx 控制，收到 SIGTERM 立即中断取消 LLM 并回吐）。
	userCap, err := copymath.NewValidatedSlippageBps(sub.MaxOpenSlippageBps)
	if err != nil {
		return fmt.Errorf("invalid subscription slippage cap: %w", err)
	}
	effectiveCap := userCap
	slippageSrc := SlippageSourceUserCapRuleFallback
	sizeFactor := decimal.NewFromInt(1)
	decisionID := ""

	var dec *OpenDecisionResult
	if sig.Decision != nil {
		dec = sig.Decision
	} else if sub.DecisionEnabled && e.deps.Decision != nil {
		if fetchCtx.Err() != nil {
			return context.Canceled
		}
		evalSig := sig
		evalSig.WhaleSide = EffectiveOrderSide(sig.WhaleSide, sub.FollowDirection)
		res, decErr := e.deps.Decision.EvaluateOpen(fetchCtx, evalSig, bundle, SubRiskProfile{
			SubscriptionID:     sub.ID,
			RiskPreference:     sub.RiskPreference,
			MaxLeverage:        sub.MaxLeverage,
			MaxOpenSlippageBps: sub.MaxOpenSlippageBps,
			MaxSingleMarginRat: sub.MaxSingleMarginRatio,
			DecisionEnabled:    sub.DecisionEnabled,
		})
		if decErr != nil {
			if fetchCtx.Err() != nil {
				return context.Canceled
			}
			// 决策超时或异常：显式标记 rule fallback 并严格使用用户自身已校验上限，绝不静默编造！
			e.logger.Warn("decision evaluator failed, falling back to user cap",
				slog.String("signal_id", sig.SignalID),
				slog.String("sub_id", sub.ID),
				slog.String("error", decErr.Error()),
			)
		} else {
			dec = &res
		}
	}

	if dec != nil {
		decisionID = dec.DecisionID
		if !dec.Follow {
			e.openAborted.Inc()
			return nil
		}
		if dec.PositionSizeFactor.GreaterThan(decimal.Zero) {
			sizeFactor = dec.PositionSizeFactor
		}
		if !dec.DegradedToRuleLayer && dec.HasModelSlippageCap {
			effectiveCap = copymath.EffectiveOpenSlippageBps(dec.ModelSlippageCap, userCap)
			slippageSrc = SlippageSourceModelBandCapped
		}
	}

	if fetchCtx.Err() != nil {
		// 尚未申请租约、未落盘 cloid、未上链，直接取消并 Nak 回吐新容器。
		return context.Canceled
	}

	// 阶段 3：原子条件抢占资金栅栏（open_epoch 未变 && pending_risk_cnt == 0 && 租约空闲/过期）。
	// 从此进入 SUBMITTING 关键区，切换 drainCtx 护航收尾。
	leaseOwner := uniqueLeaseOwner(e.cfg.InstanceID)
	lease, ok, err := e.deps.Epochs.AcquireOpenFenceIfFresh(drainCtx, sub.ExecutionNetwork, execAddr, sig.Coin, leaseOwner, observedEpoch, e.cfg.LeaseTTL)
	if err != nil {
		return fmt.Errorf("acquire open fence if fresh: %w", err)
	}
	if !ok {
		// 已被新平仓/减仓超车或被其他执行者持锁：零上链直接放弃！
		e.openAborted.Inc()
		e.logger.Info("open aborted due to superseded epoch or active risk fence",
			slog.String("signal_id", sig.SignalID),
			slog.String("sub_id", sub.ID),
			slog.String("coin", sig.Coin),
			slog.Int64("observed_open_epoch", observedEpoch),
		)
		return nil
	}
	lease.InitExpiry(lease.ExpiresAt)
	defer func() {
		if relErr := e.deps.Epochs.ReleaseEpochLease(context.WithoutCancel(drainCtx), lease, false); relErr != nil {
			e.logger.Warn("release open fence lease failed",
				slog.String("coin", sig.Coin),
				slog.String("error", relErr.Error()),
			)
		}
	}()

	stopRenew := e.startLeaseRenewer(drainCtx, &lease)
	outcome, execErr := e.executor.ExecuteOpen(drainCtx, sig, sub, bundle, effectiveCap, slippageSrc, sizeFactor, decisionID, observedEpoch, lease)
	stopRenew()
	if execErr != nil {
		return execErr
	}
	if outcome.Status == OrderStatusAbortedSuperseded {
		e.openAborted.Inc()
	}
	return nil
}

func (e *Engine) startLeaseRenewer(ctx context.Context, lease *LeaseHandle) func() {
	if e.deps.Epochs == nil || e.cfg.LeaseRenewInterval <= 0 || lease == nil {
		return func() {}
	}
	hbCtx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(e.cfg.LeaseRenewInterval)
		defer ticker.Stop()
		cur := *lease
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-ticker.C:
				renewed, err := e.deps.Epochs.RenewEpochLease(hbCtx, cur, e.cfg.LeaseTTL)
				if err != nil {
					return
				}
				lease.InitExpiry(renewed.ExpiresAt)
				cur = renewed
			}
		}
	}()
	return func() {
		cancel()
		wg.Wait()
	}
}

func (e *Engine) runPeriodicLoop(ctx context.Context, interval time.Duration, fn func(context.Context)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			fn(ctx)
		}
	}
}

func startMsgHeartbeat(ctx context.Context, msg mq.Message, interval time.Duration) func() {
	if interval <= 0 {
		return func() {}
	}
	hbCtx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-ticker.C:
				if err := msg.InProgress(hbCtx); err != nil && hbCtx.Err() != nil {
					return
				}
			}
		}
	}()
	return func() {
		cancel()
		wg.Wait()
	}
}

// uniqueLeaseOwner 为单次栅栏抢占生成实例+任务级唯一持有者标识，防止同进程多 goroutine 互相顶掉租约。
func uniqueLeaseOwner(instanceID string) string {
	return instanceID + ":" + uuid.NewString()[:8]
}

// shuffleSubscriptions 使用 crypto/rand 执行 Fisher-Yates 洗牌，避免固定顺序偏袒前排订阅。
func shuffleSubscriptions(in []SubscriptionView) []SubscriptionView {
	out := make([]SubscriptionView, len(in))
	copy(out, in)
	for i := len(out) - 1; i > 0; i-- {
		nBig, err := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		if err != nil {
			continue
		}
		j := int(nBig.Int64())
		out[i], out[j] = out[j], out[i]
	}
	return out
}
