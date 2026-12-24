package backtest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model/pg"
	"github.com/shopspring/decimal"
)

// Runner 驱动外置 PG 状态机、租约续期、state_epoch 栅栏、checkpoint 刷盘与优雅排水。
type Runner struct {
	deps      Dependencies
	cfg       Config
	engine    *Engine
	evaluator *CachedDecisionEvaluator

	draining atomic.Bool

	mu     sync.Mutex
	active map[string]context.CancelFunc
	wg     sync.WaitGroup
}

// NewRunner 构造回测调度器实例。
func NewRunner(deps Dependencies, cfg Config) *Runner {
	cfg = cfg.withDefaults()
	evaluator := NewCachedDecisionEvaluator(
		cfg.ModelName,
		deps.PromptCache,
		deps.Quota,
		deps.Model,
		cfg.ModelConcurrency,
		cfg.DailyQuotaLimit,
		cfg.NowFn,
	)
	engine := NewEngine(deps.Market, deps.Backfiller, evaluator, cfg.Logger)
	return &Runner{
		deps:      deps,
		cfg:       cfg,
		engine:    engine,
		evaluator: evaluator,
		active:    make(map[string]context.CancelFunc),
	}
}

// CancelLocal 中断本机正在执行的指定回测任务（用于 Pause / Cancel RPC 立即响应）。
func (r *Runner) CancelLocal(jobID string) bool {
	r.mu.Lock()
	cancel, ok := r.active[jobID]
	r.mu.Unlock()
	if ok {
		cancel()
		return true
	}
	return false
}

// Run 启动周期认领循环，并在 ctx 取消时优雅排水（保持 running 状态并释放租约供新实例接管）。
func (r *Runner) Run(ctx context.Context) error {
	r.cfg.Logger.Info("backtest runner started",
		slog.String("owner_instance_id", r.cfg.OwnerInstanceID),
		slog.Int64("lease_seconds", int64(r.cfg.LeaseSeconds)),
		slog.Duration("renew_interval", r.cfg.RenewInterval),
		slog.Duration("claim_interval", r.cfg.ClaimInterval),
	)

	// 启动即刻尝试认领一次，避免等待首个 tick。
	if err := r.ClaimOnce(ctx); err != nil && ctx.Err() == nil {
		r.cfg.Logger.Warn("initial backtest claim failed", slog.String("error", err.Error()))
	}

	ticker := time.NewTicker(r.cfg.ClaimInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			r.draining.Store(true)
			r.cfg.Logger.Info("backtest runner draining active jobs",
				slog.String("owner_instance_id", r.cfg.OwnerInstanceID),
			)
			r.wg.Wait()
			r.cfg.Logger.Info("backtest runner drained cleanly",
				slog.String("owner_instance_id", r.cfg.OwnerInstanceID),
			)
			return nil
		case <-ticker.C:
			if r.draining.Load() {
				continue
			}
			if err := r.ClaimOnce(ctx); err != nil && ctx.Err() == nil {
				r.cfg.Logger.Warn("backtest claim tick failed", slog.String("error", err.Error()))
			}
		}
	}
}

// ClaimOnce 执行单轮 PG 认领并为每个任务启动独立协程（导出供单测精确控制）。
func (r *Runner) ClaimOnce(ctx context.Context) error {
	if r.draining.Load() {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("claim context done: %w", err)
	}
	r.mu.Lock()
	inFlight := len(r.active)
	r.mu.Unlock()
	limit := int(max(r.cfg.MaxClaimBatch, int32(1)))
	if inFlight >= limit {
		return nil
	}
	avail := int32(limit - inFlight) //nolint:gosec // limit 来自 int32 且 inFlight >= 0
	jobs, err := r.deps.Jobs.ClaimBacktestJobs(ctx, r.cfg.OwnerInstanceID, r.cfg.LeaseSeconds, avail)
	if err != nil {
		return fmt.Errorf("claim backtest jobs: %w", err)
	}
	for i := range jobs {
		job := jobs[i]
		jobCtx, cancel := context.WithCancel(ctx)
		r.mu.Lock()
		r.active[job.ID] = cancel
		r.mu.Unlock()

		r.wg.Add(1)
		go func() {
			defer r.wg.Done()
			defer func() {
				cancel()
				r.mu.Lock()
				delete(r.active, job.ID)
				r.mu.Unlock()
			}()
			r.executeClaimedJob(jobCtx, job)
		}()
	}
	return nil
}

// Wait 等待所有本机在途任务协程结束。
func (r *Runner) Wait() {
	r.wg.Wait()
}

func (r *Runner) executeClaimedJob(ctx context.Context, job pg.BacktestJob) {
	logger := r.cfg.Logger.With(
		slog.String("job_id", job.ID),
		slog.Int64("state_epoch", job.StateEpoch),
		slog.String("owner", r.cfg.OwnerInstanceID),
	)

	jobCfg, err := ParseJobConfig(job.ConfigSnapshot)
	if err != nil {
		logger.Error("invalid backtest config snapshot", slog.String("error", err.Error()))
		r.markFailed(job, err.Error())
		return
	}

	// 读取已有断点以支持暂停恢复或崩溃重启接管。
	var resume *InitialState
	cp, cpErr := r.deps.Jobs.GetBacktestCheckpoint(ctx, job.ID)
	if cpErr == nil {
		var p PortfolioCheckpoint
		var m MetricsAccumulator
		if uErr := json.Unmarshal(cp.PortfolioState, &p); uErr == nil {
			if mErr := json.Unmarshal(cp.MetricsAcc, &m); mErr != nil {
				m = MetricsAccumulator{}
			}
			resume = &InitialState{
				CursorTimeMs:    cp.CursorTimeMs,
				CursorSignalID:  cp.CursorSignalID,
				ProcessedEvents: cp.ProcessedEvents,
				Portfolio:       p,
				Metrics:         m,
			}
			logger.Info("resuming backtest job from checkpoint",
				slog.Int64("cursor_time_ms", cp.CursorTimeMs),
				slog.String("cursor_signal_id", cp.CursorSignalID),
				slog.Int64("processed_events", cp.ProcessedEvents),
			)
		}
	} else if !isNotFound(cpErr) {
		logger.Warn("load backtest checkpoint failed, starting fresh", slog.String("error", cpErr.Error()))
	}

	// 启动 3s 租约续期协程 + 任务级最大运行时间（30m）超时熔断（防止任务无限卡死占锁）。
	runCtx, cancelRun := context.WithTimeout(ctx, 30*time.Minute)
	defer cancelRun()
	var leaseLost atomic.Bool
	var renewWG sync.WaitGroup
	renewWG.Add(1)
	go func() {
		defer renewWG.Done()
		ticker := time.NewTicker(r.cfg.RenewInterval)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				_, renewErr := r.deps.Jobs.RenewBacktestJobLease(runCtx, job.ID, r.cfg.OwnerInstanceID, job.StateEpoch, r.cfg.LeaseSeconds)
				if renewErr != nil {
					if runCtx.Err() != nil {
						return
					}
					leaseLost.Store(true)
					logger.Warn("backtest lease renewal failed, aborting local execution",
						slog.String("error", renewErr.Error()),
					)
					cancelRun()
					return
				}
			}
		}
	}()

	var eventsSinceCP int64
	lastCPAt := r.cfg.NowFn()
	var lastSnap EngineSnapshot

	persistCheckpoint := func(pCtx context.Context, snap EngineSnapshot) error {
		if leaseLost.Load() {
			return ErrStaleEpoch
		}
		pBytes, mErr := json.Marshal(snap.Portfolio)
		if mErr != nil {
			return fmt.Errorf("marshal portfolio checkpoint: %w", mErr)
		}
		mBytes, aErr := json.Marshal(snap.Metrics)
		if aErr != nil {
			return fmt.Errorf("marshal metrics checkpoint: %w", aErr)
		}
		pct := decimal.Zero
		if snap.TotalEvents > 0 {
			pct = decimal.NewFromInt(snap.ProcessedEvents).
				Div(decimal.NewFromInt(snap.TotalEvents)).
				Mul(decimal.NewFromInt(100)).
				Round(2)
		}
		if pct.GreaterThan(decimal.NewFromInt(100)) {
			pct = decimal.NewFromInt(100)
		}
		totalEst := snap.TotalEvents
		doWrite := func(wCtx context.Context) error {
			if _, upErr := r.deps.Jobs.UpsertBacktestCheckpoint(wCtx, pg.UpsertBacktestCheckpointParams{
				JobID:           job.ID,
				StateEpoch:      job.StateEpoch,
				CursorTimeMs:    snap.CursorTimeMs,
				CursorSignalID:  snap.CursorSignalID,
				ProcessedEvents: snap.ProcessedEvents,
				PortfolioState:  pBytes,
				MetricsAcc:      mBytes,
			}); upErr != nil {
				if isNotFound(upErr) {
					return ErrStaleEpoch
				}
				return fmt.Errorf("upsert checkpoint: %w", upErr)
			}
			if _, prErr := r.deps.Jobs.UpdateBacktestJobProgress(wCtx, pg.UpdateBacktestJobProgressParams{
				ID:              job.ID,
				StateEpoch:      job.StateEpoch,
				ProgressPct:     pct,
				ProcessedEvents: snap.ProcessedEvents,
				TotalEventsEst:  &totalEst,
			}); prErr != nil {
				if isNotFound(prErr) {
					return ErrStaleEpoch
				}
				return fmt.Errorf("update job progress: %w", prErr)
			}
			return nil
		}

		if r.deps.Tx != nil {
			return r.deps.Tx.RunInTx(pCtx, doWrite)
		}
		return doWrite(pCtx)
	}

	var lastPubMs int64
	hooks := EngineHooks{
		OnTradeEvent: func(eCtx context.Context, ev TradeEventRecord, snap EngineSnapshot) error {
			lastSnap = snap
			payload, pErr := json.Marshal(ev)
			if pErr != nil {
				return fmt.Errorf("marshal trade event: %w", pErr)
			}
			if _, insErr := r.deps.Jobs.InsertBacktestJobEvent(eCtx, job.ID, "trade_simulated", payload); insErr != nil {
				return fmt.Errorf("insert backtest trade event: %w", insErr)
			}
			nowPub := time.Now().UnixMilli()
			if snap.ProcessedEvents == snap.TotalEvents || nowPub-lastPubMs >= 500 {
				lastPubMs = nowPub
				r.publishProgress(eCtx, job.ID, job.UserID, job.StateEpoch, snap)
			}
			return nil
		},
		OnCheckpoint: func(cCtx context.Context, snap EngineSnapshot, force bool) error {
			lastSnap = snap
			eventsSinceCP++
			now := r.cfg.NowFn()
			if !force && eventsSinceCP < r.cfg.CheckpointEveryEvents && now.Sub(lastCPAt) < r.cfg.CheckpointInterval {
				return nil
			}
			if cpWriteErr := persistCheckpoint(cCtx, snap); cpWriteErr != nil {
				if errors.Is(cpWriteErr, ErrStaleEpoch) {
					leaseLost.Store(true)
				}
				return cpWriteErr
			}
			eventsSinceCP = 0
			lastCPAt = now
			return nil
		},
	}

	result, runErr := r.engine.Run(runCtx, EngineInput{
		JobID:         job.ID,
		UserID:        job.UserID,
		Network:       job.Network,
		WindowStartMs: job.WindowStartMs,
		WindowEndMs:   job.WindowEndMs,
		Config:        jobCfg,
		Resume:        resume,
	}, hooks)

	cancelRun()
	renewWG.Wait()

	if runErr != nil {
		if leaseLost.Load() || errors.Is(runErr, ErrStaleEpoch) {
			logger.Info("backtest job stopped due to lost lease or superseded epoch")
			return
		}
		if ctx.Err() != nil || errors.Is(runErr, context.Canceled) {
			// 优雅排水或外部暂停/取消：先强刷断点，仅当本机处于排水态时释放租约并保持 running。
			cleanCtx, cancelClean := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancelClean()
			if lastSnap.ProcessedEvents > 0 {
				if flErr := persistCheckpoint(cleanCtx, lastSnap); flErr != nil && !errors.Is(flErr, ErrStaleEpoch) {
					logger.Warn("flush checkpoint on drain/cancel failed", slog.String("error", flErr.Error()))
				}
			}
			if r.draining.Load() {
				if relErr := r.deps.Jobs.ReleaseBacktestJobOnDrain(cleanCtx, job.ID, r.cfg.OwnerInstanceID, job.StateEpoch); relErr != nil {
					logger.Warn("release backtest job lease on drain failed", slog.String("error", relErr.Error()))
				} else {
					logger.Info("released backtest job lease on drain; status remains running")
				}
			}
			return
		}
		logger.Error("backtest job failed", slog.String("error", runErr.Error()))
		r.markFailed(job, runErr.Error())
		return
	}

	// 原子写出结果产物并推进至 completed。
	cleanCtx, cancelClean := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelClean()
	artifactPath, artErr := WriteArtifactAtomic(r.cfg.ArtifactDir, job.ID, result)
	if artErr != nil {
		logger.Error("write backtest artifact failed", slog.String("error", artErr.Error()))
		r.markFailed(job, artErr.Error())
		return
	}
	sumBytes, err := json.Marshal(result.Summary)
	if err != nil {
		r.markFailed(job, err.Error())
		return
	}
	if _, termErr := r.deps.Jobs.UpdateBacktestJobTerminal(cleanCtx, pg.UpdateBacktestJobTerminalParams{
		ID:             job.ID,
		StateEpoch:     job.StateEpoch,
		Status:         "completed",
		ArtifactPath:   &artifactPath,
		SummaryMetrics: sumBytes,
	}); termErr != nil {
		logger.Warn("mark backtest job completed failed (possibly superseded)", slog.String("error", termErr.Error()))
		return
	}
	if _, evErr := r.deps.Jobs.InsertBacktestJobEvent(cleanCtx, job.ID, "completed", sumBytes); evErr != nil {
		logger.Warn("append completed event failed", slog.String("error", evErr.Error()))
	}
	r.publishProgress(cleanCtx, job.ID, job.UserID, job.StateEpoch, result.Final)
	logger.Info("backtest job completed",
		slog.Int64("processed_events", result.Summary.ProcessedEvents),
		slog.String("blind_final_equity", result.Summary.Blind.FinalEquityUSDC.String()),
		slog.String("model_final_equity", result.Summary.Model.FinalEquityUSDC.String()),
		slog.String("alpha_equity", result.Summary.AlphaEquityUSDC.String()),
		slog.String("artifact_path", artifactPath),
	)
}

func (r *Runner) markFailed(job pg.BacktestJob, errMsg string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	msg := errMsg
	if _, err := r.deps.Jobs.UpdateBacktestJobTerminal(ctx, pg.UpdateBacktestJobTerminalParams{
		ID:           job.ID,
		StateEpoch:   job.StateEpoch,
		Status:       "failed",
		ErrorMessage: &msg,
	}); err != nil {
		r.cfg.Logger.Warn("mark backtest job failed error",
			slog.String("job_id", job.ID),
			slog.String("error", err.Error()),
		)
		return
	}
	payload, mErr := json.Marshal(map[string]string{"error": msg})
	if mErr == nil {
		if _, evErr := r.deps.Jobs.InsertBacktestJobEvent(ctx, job.ID, "failed", payload); evErr != nil {
			r.cfg.Logger.Warn("insert failed backtest event error",
				slog.String("job_id", job.ID),
				slog.String("error", evErr.Error()),
			)
		}
	}
}

func (r *Runner) publishProgress(ctx context.Context, jobID, userID string, stateEpoch int64, snap EngineSnapshot) {
	if r.deps.Events == nil {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"job_id":           jobID,
		"user_id":          userID,
		"state_epoch":      stateEpoch,
		"processed_events": snap.ProcessedEvents,
		"total_events":     snap.TotalEvents,
		"cursor_time_ms":   snap.CursorTimeMs,
		"cursor_signal_id": snap.CursorSignalID,
		"blind_equity":     snap.Portfolio.Blind.Equity().Round(6).String(),
		"model_equity":     snap.Portfolio.Model.Equity().Round(6).String(),
		"cache_hits":       snap.Metrics.CacheHits,
		"model_calls":      snap.Metrics.ModelCalls,
	})
	if err != nil {
		return
	}
	msgID := fmt.Sprintf("backtest:%s:%d:%d", jobID, stateEpoch, snap.ProcessedEvents)
	if pubErr := r.deps.Events.Publish(ctx, r.cfg.ProgressSubject, msgID, payload); pubErr != nil {
		r.cfg.Logger.Warn("publish backtest progress event failed",
			slog.String("job_id", jobID),
			slog.String("error", pubErr.Error()),
		)
	}
}
