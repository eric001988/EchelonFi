package radar_worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/internal/platform/metrics"
	"github.com/google/uuid"
)

// Worker 管理锦鲤筛选复算、atomic.Pointer 规则集热更新与双上下文优雅排水。
type Worker struct {
	cfg    Config
	deps   Deps
	logger *slog.Logger

	runtimeCfg atomic.Pointer[RuntimeConfig]

	draining  atomic.Bool
	rescoreMu sync.Mutex
	wg        sync.WaitGroup

	mRuns        *metrics.Counter
	mEvaluated   *metrics.Counter
	mWhitelisted *metrics.Counter
	mEliminated  *metrics.Counter
	mErrors      *metrics.Counter
	mReloads     *metrics.Counter
}

// New 创建可测试、可装配的 radar-worker Worker 实例。
func New(cfg Config, deps Deps, logger *slog.Logger) *Worker {
	cfg = cfg.withDefaults()
	if logger == nil {
		logger = slog.Default()
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}

	w := &Worker{
		cfg:    cfg,
		deps:   deps,
		logger: logger,
	}
	if deps.Metrics != nil {
		w.mRuns = deps.Metrics.Counter("radar_rescore_runs_total", "锦鲤雷达复算轮次总数")
		w.mEvaluated = deps.Metrics.Counter("radar_traders_evaluated_total", "锦鲤雷达累计评估账户数")
		w.mWhitelisted = deps.Metrics.Counter("radar_whales_whitelisted_total", "锦鲤雷达通过白名单账户数")
		w.mEliminated = deps.Metrics.Counter("radar_traders_eliminated_total", "锦鲤雷达淘汰账户数")
		w.mErrors = deps.Metrics.Counter("radar_rescore_errors_total", "锦鲤雷达复算异常次数")
		w.mReloads = deps.Metrics.Counter("radar_config_reloads_total", "锦鲤雷达热更新重载次数")
	}
	rs := DefaultRuleset()
	w.runtimeCfg.Store(&RuntimeConfig{
		Network:             cfg.Network,
		ConfigDigest:        computeRuntimeDigest(cfg.Network, rs, cfg.LookbackDays, cfg.RescoreInterval, cfg.MaxCandidatesPerRun, cfg.Concurrency),
		LookbackDays:        cfg.LookbackDays,
		RescoreInterval:     cfg.RescoreInterval,
		MaxCandidatesPerRun: cfg.MaxCandidatesPerRun,
		Concurrency:         cfg.Concurrency,
		Ruleset:             rs,
		LoadedAt:            deps.Now().UTC(),
	})
	return w
}

// CurrentConfig 返回当前不可变运行时快照（零锁原子读）。
func (w *Worker) CurrentConfig() *RuntimeConfig {
	return w.runtimeCfg.Load()
}

// SetRuntimeConfig 原子切换运行时配置快照。
func (w *Worker) SetRuntimeConfig(rc *RuntimeConfig) {
	if rc == nil {
		return
	}
	w.runtimeCfg.Store(rc)
	if w.mReloads != nil {
		w.mReloads.Inc()
	}
}

// ReloadConfig 从 PG 加载活跃 ruleset 与 ops.runtime_configs 并原子切换快照。
func (w *Worker) ReloadConfig(ctx context.Context) (*RuntimeConfig, error) {
	if w.deps.Store == nil {
		return w.runtimeCfg.Load(), nil
	}

	rs := DefaultRuleset()
	loadedRS, err := w.deps.Store.GetActiveFilterRuleset(ctx)
	if err != nil {
		return nil, fmt.Errorf("load active filter ruleset: %w", err)
	}
	if loadedRS != nil {
		rs = normalizeRuleset(*loadedRS)
	}

	lookbackDays := w.cfg.LookbackDays
	rescoreInterval := w.cfg.RescoreInterval
	maxCandidates := w.cfg.MaxCandidatesPerRun
	concurrency := w.cfg.Concurrency

	rawOverride, ovErr := w.deps.Store.GetActiveRuntimeConfigJSON(ctx, RuntimeConfigNamespace)
	if ovErr != nil {
		return nil, fmt.Errorf("load runtime config %s: %w", RuntimeConfigNamespace, ovErr)
	}
	if len(rawOverride) > 0 {
		var ov RuntimeConfigOverrides
		if jErr := json.Unmarshal(rawOverride, &ov); jErr != nil {
			return nil, fmt.Errorf("decode runtime config %s: %w", RuntimeConfigNamespace, jErr)
		}
		if ov.LookbackDays > 0 {
			lookbackDays = ov.LookbackDays
		}
		if ov.RescoreIntervalSec >= 30 {
			rescoreInterval = time.Duration(ov.RescoreIntervalSec) * time.Second
		}
		if ov.MaxCandidatesPerRun > 0 {
			maxCandidates = ov.MaxCandidatesPerRun
		}
		if ov.Concurrency > 0 {
			concurrency = min(ov.Concurrency, MaxBlindSimConcurrency)
		}
	}

	next := &RuntimeConfig{
		Network:             w.cfg.Network,
		ConfigDigest:        computeRuntimeDigest(w.cfg.Network, rs, lookbackDays, rescoreInterval, maxCandidates, concurrency),
		LookbackDays:        lookbackDays,
		RescoreInterval:     rescoreInterval,
		MaxCandidatesPerRun: maxCandidates,
		Concurrency:         concurrency,
		Ruleset:             rs,
		LoadedAt:            w.deps.Now().UTC(),
	}
	prev := w.runtimeCfg.Load()
	w.SetRuntimeConfig(next)
	if prev == nil || prev.ConfigDigest != next.ConfigDigest {
		w.logger.Info("radar runtime config reloaded",
			slog.String("config_digest", next.ConfigDigest),
			slog.String("ruleset_hash", next.Ruleset.RulesetHash),
			slog.Int("min_trades_7d", next.Ruleset.PreFilterConfig.MinTrades7d),
			slog.Int("lookback_days", next.LookbackDays),
			slog.Int("rescore_interval_sec", int(next.RescoreInterval.Seconds())),
			slog.Int("concurrency", next.Concurrency),
		)
	}
	return next, nil
}

// RescoreOnce 执行一轮锦鲤复算，持久化至 radar.{whales,trader_candidates,candidate_pool_daily_snapshots} 并发布 evt.radar.scored。
func (w *Worker) RescoreOnce(ctx context.Context, cmd RescoreCommand) (RescoreReport, error) {
	w.rescoreMu.Lock()
	defer w.rescoreMu.Unlock()
	if w.draining.Load() {
		return RescoreReport{}, model.ErrDraining
	}
	if err := ctx.Err(); err != nil {
		return RescoreReport{}, err
	}
	if w.mRuns != nil {
		w.mRuns.Inc()
	}

	startAt := time.Now()
	rc := w.runtimeCfg.Load()
	network := strings.TrimSpace(cmd.Network)
	if network == "" {
		network = rc.Network
	}
	asOfMs := cmd.AsOfMs
	if asOfMs <= 0 {
		asOfMs = w.deps.Now().UTC().UnixMilli()
	}
	fromMs := asOfMs - int64(rc.LookbackDays)*24*60*60*1000

	candidates, err := w.resolveCandidates(ctx, network, cmd.Addresses, rc.MaxCandidatesPerRun)
	if err != nil {
		if w.mErrors != nil {
			w.mErrors.Inc()
		}
		return RescoreReport{}, err
	}

	report := RescoreReport{RulesetHash: rc.Ruleset.RulesetHash}
	if len(candidates) == 0 {
		report.DurationMs = time.Since(startAt).Milliseconds()
		return report, nil
	}

	candleFromMs := asOfMs - int64(35*24*60*60*1000)

	var existingWhitelisted map[string]string
	if wlReader, ok := w.deps.Store.(WhitelistedReader); ok && wlReader != nil {
		var wErr error
		existingWhitelisted, wErr = wlReader.ListWhitelistedDirections(ctx)
		if wErr != nil {
			w.logger.Warn("load existing whitelisted directions failed, hysteresis fallback disabled for this round",
				slog.String("error", wErr.Error()),
			)
		}
	}

	var candlesByCoin map[string][]CandleBar
	if barReader, ok := w.deps.CHReader.(CandleBarReader); ok && barReader != nil {
		var cErr error
		candlesByCoin, cErr = barReader.QueryMarketCandles1hForRadar(ctx, network, candleFromMs, asOfMs)
		if cErr != nil {
			if w.mErrors != nil {
				w.mErrors.Inc()
			}
			return report, fmt.Errorf("load 1h candles for radar blind sim: %w", cErr)
		}
	}

	var fetch15m Fetch15mCandlesFn
	if c15mReader, ok := w.deps.CHReader.(Candle15mReader); ok && c15mReader != nil {
		var (
			c15mMu    sync.Mutex
			c15mCache = make(map[string][]CandleBar, 128)
		)
		fetch15m = func(coins []string) (map[string][]CandleBar, error) {
			if len(coins) == 0 {
				return nil, nil
			}
			c15mMu.Lock()
			defer c15mMu.Unlock()
			missing := make([]string, 0, len(coins))
			for _, c := range coins {
				if _, hit := c15mCache[c]; !hit {
					missing = append(missing, c)
				}
			}
			if len(missing) > 0 {
				const chunkSize = 24
				for s := 0; s < len(missing); s += chunkSize {
					e := min(s+chunkSize, len(missing))
					chunk := missing[s:e]
					loaded, lErr := c15mReader.QueryMarketCandles15mForCoins(ctx, network, chunk, candleFromMs, asOfMs)
					if lErr != nil {
						return nil, lErr
					}
					for _, c := range chunk {
						c15mCache[c] = loaded[c] // 空切片也缓存，避免反复查询缺数据币种
					}
				}
			}
			out := make(map[string][]CandleBar, len(coins))
			for _, c := range coins {
				if bars := c15mCache[c]; len(bars) > 0 {
					out[c] = bars
				}
			}
			return out, nil
		}
	}

	workerCount := rc.Concurrency
	if workerCount <= 0 {
		workerCount = DefaultBlindSimConcurrency
	}
	if workerCount > MaxBlindSimConcurrency {
		workerCount = MaxBlindSimConcurrency
	}
	if workerCount > len(candidates) {
		workerCount = len(candidates)
	}

	jobCh := make(chan TraderCandidate, len(candidates))
	for _, cand := range candidates {
		jobCh <- cand
	}
	close(jobCh)

	var (
		mu   sync.Mutex
		errs []error
		pwg  sync.WaitGroup
	)
	pwg.Add(workerCount)
	for range workerCount {
		go func() {
			defer pwg.Done()
			for cand := range jobCh {
				if ctx.Err() != nil {
					mu.Lock()
					errs = append(errs, fmt.Errorf("rescore interrupted: %w", ctx.Err()))
					mu.Unlock()
					return
				}
				existingDir := existingWhitelisted[strings.ToLower(strings.TrimSpace(cand.Address))]
				evalRes, evalErr := w.evaluateAndPersistOne(ctx, cand, network, fromMs, asOfMs, rc, candlesByCoin, fetch15m, existingDir)
				if evalErr != nil {
					if w.mErrors != nil {
						w.mErrors.Inc()
					}
					mu.Lock()
					report.Failed++
					errs = append(errs, fmt.Errorf("rescore %s: %w", cand.Address, evalErr))
					mu.Unlock()
					continue
				}
				mu.Lock()
				report.Evaluated++
				if evalRes.BlindTested {
					report.L3Passed++
				}
				if evalRes.Precision15mChecked {
					report.Precision15mChecked++
				}
				switch evalRes.Status {
				case WhaleStatusWhitelisted:
					report.Whitelisted++
					if evalRes.HysteresisRetained {
						report.Retained++
					}
					if evalRes.FollowDirection == FollowDirectionReverse {
						report.ReverseBeacon++
					} else if evalRes.FollowDirection == FollowDirectionForward {
						report.ForwardKoi++
					}
					if w.mWhitelisted != nil {
						w.mWhitelisted.Inc()
					}
				case WhaleStatusDemoted:
					report.Demoted++
					report.Eliminated++
					if w.mEliminated != nil {
						w.mEliminated.Inc()
					}
				case WhaleStatusEliminated:
					report.Eliminated++
					if w.mEliminated != nil {
						w.mEliminated.Inc()
					}
				default:
					report.Candidates++
				}
				mu.Unlock()
				if w.mEvaluated != nil {
					w.mEvaluated.Inc()
				}
			}
		}()
	}
	pwg.Wait()
	report.DurationMs = time.Since(startAt).Milliseconds()

	if report.Evaluated > 0 && w.deps.Publisher != nil {
		if pubErr := w.publishScoredEvent(ctx, network, rc, report, asOfMs); pubErr != nil {
			errs = append(errs, pubErr)
		}
	}
	return report, errors.Join(errs...)
}

func (w *Worker) resolveCandidates(ctx context.Context, network string, addresses []string, limit int) ([]TraderCandidate, error) {
	if len(addresses) > 0 {
		seen := make(map[string]struct{}, len(addresses))
		out := make([]TraderCandidate, 0, len(addresses))
		for _, raw := range addresses {
			addr := strings.ToLower(strings.TrimSpace(raw))
			if addr == "" {
				continue
			}
			if _, ok := seen[addr]; ok {
				continue
			}
			seen[addr] = struct{}{}
			out = append(out, TraderCandidate{
				Network:         network,
				Address:         addr,
				DiscoverySource: "manual",
			})
		}
		return out, nil
	}
	if w.deps.Store == nil {
		return nil, nil
	}
	cands, err := w.deps.Store.ListTraderCandidates(ctx, network, limit)
	if err != nil {
		return nil, fmt.Errorf("list trader candidates: %w", err)
	}
	return cands, nil
}

func (w *Worker) evaluateAndPersistOne(
	ctx context.Context,
	cand TraderCandidate,
	network string,
	fromMs, asOfMs int64,
	rc *RuntimeConfig,
	candles1h map[string][]CandleBar,
	fetch15m Fetch15mCandlesFn,
	existingDir string,
) (EvaluationResult, error) {
	var (
		fills     []TraderFill
		fundings  []FundingPayment
		snapshots []PositionSnapshot
		err       error
	)
	if w.deps.CHReader != nil {
		addr := strings.ToLower(strings.TrimSpace(cand.Address))
		fills, err = w.deps.CHReader.QueryTraderFillsDedup(ctx, network, addr, fromMs, asOfMs)
		if err != nil {
			return EvaluationResult{}, fmt.Errorf("query trader fills dedup: %w", err)
		}
		fundings, err = w.deps.CHReader.QueryTraderFundingDedup(ctx, network, addr, fromMs, asOfMs)
		if err != nil {
			return EvaluationResult{}, fmt.Errorf("query trader funding dedup: %w", err)
		}
		snapshots, err = w.deps.CHReader.QueryTraderSnapshotsDedup(ctx, network, addr, fromMs, asOfMs)
		if err != nil {
			return EvaluationResult{}, fmt.Errorf("query trader snapshots dedup: %w", err)
		}
	}

	evalRes := EvaluateTraderWithOptions(cand, fills, fundings, snapshots, candles1h, fetch15m, existingDir, rc, asOfMs)
	if w.deps.Store == nil {
		return evalRes, nil
	}

	persistFn := func(txCtx context.Context) error {
		if uErr := w.deps.Store.UpsertWhale(txCtx, evalRes.Whale); uErr != nil {
			return fmt.Errorf("upsert whale: %w", uErr)
		}
		if cErr := w.deps.Store.UpsertTraderCandidate(txCtx, evalRes.Candidate); cErr != nil {
			return fmt.Errorf("upsert trader candidate: %w", cErr)
		}
		if sErr := w.deps.Store.InsertCandidatePoolDailySnapshot(txCtx, evalRes.Snapshot); sErr != nil {
			return fmt.Errorf("insert daily snapshot: %w", sErr)
		}
		return nil
	}

	if w.deps.UnitOfWork != nil {
		if txErr := w.deps.UnitOfWork.RunInTx(ctx, persistFn); txErr != nil {
			return EvaluationResult{}, fmt.Errorf("persist radar evaluation tx: %w", txErr)
		}
		return evalRes, nil
	}
	if pErr := persistFn(ctx); pErr != nil {
		return EvaluationResult{}, pErr
	}
	return evalRes, nil
}

func (w *Worker) publishScoredEvent(ctx context.Context, network string, rc *RuntimeConfig, report RescoreReport, asOfMs int64) error {
	evt := RadarScoredEvent{
		Network:             network,
		RulesetHash:         rc.Ruleset.RulesetHash,
		ConfigDigest:        rc.ConfigDigest,
		Evaluated:           report.Evaluated,
		L3Passed:            report.L3Passed,
		Precision15mChecked: report.Precision15mChecked,
		Whitelisted:         report.Whitelisted,
		ForwardKoi:          report.ForwardKoi,
		ReverseBeacon:       report.ReverseBeacon,
		Retained:            report.Retained,
		Demoted:             report.Demoted,
		Candidates:          report.Candidates,
		Eliminated:          report.Eliminated,
		DurationMs:          report.DurationMs,
		ScoredAtMs:          asOfMs,
	}
	payload, err := json.Marshal(evt)
	if err != nil {
		return fmt.Errorf("marshal evt.radar.scored: %w", err)
	}
	eventID := uuid.NewSHA1(uuid.NameSpaceOID, []byte(fmt.Sprintf("%s|%s|%s|%d", SubjectEvtRadarScored, network, rc.Ruleset.RulesetHash, asOfMs))).String()
	envProto := (envelope.Envelope{
		MessageID:         eventID,
		ContentType:       "application/json",
		SchemaFingerprint: w.cfg.ContractDigest,
		ProducedAtMs:      asOfMs,
		ProducerBuildSHA:  w.cfg.ProducerBuildSHA,
		Payload:           payload,
	}).ToProto()
	wireBytes, err := envelope.Marshal(envProto)
	if err != nil {
		return fmt.Errorf("marshal envelope for evt.radar.scored: %w", err)
	}
	if pubErr := w.deps.Publisher.Publish(ctx, SubjectEvtRadarScored, eventID, wireBytes); pubErr != nil {
		return fmt.Errorf("publish evt.radar.scored: %w", pubErr)
	}
	return nil
}

// Drain 进入排水态，停止新拉取，等待在途复算协程结束并排空双消费者。
func (w *Worker) Drain(ctx context.Context) error {
	w.draining.Store(true)

	done := make(chan struct{})
	go func() {
		w.wg.Wait()
		close(done)
	}()

	var errs []error
	select {
	case <-done:
	case <-ctx.Done():
		errs = append(errs, fmt.Errorf("wait radar worker goroutines drain: %w", ctx.Err()))
	}
	if w.deps.CmdConsumer != nil {
		if err := w.deps.CmdConsumer.Drain(ctx); err != nil {
			errs = append(errs, fmt.Errorf("drain cmd consumer: %w", err))
		}
	}
	if w.deps.ConfigConsumer != nil {
		if err := w.deps.ConfigConsumer.Drain(ctx); err != nil {
			errs = append(errs, fmt.Errorf("drain config consumer: %w", err))
		}
	}
	return errors.Join(errs...)
}

func (w *Worker) runLoop(ctx context.Context) error {
	if _, err := w.ReloadConfig(ctx); err != nil {
		w.logger.Warn("initial radar config reload failed, running with default ruleset",
			slog.String("error", err.Error()),
		)
	}

	curInterval := w.cfg.RescoreInterval
	if rc := w.CurrentConfig(); rc != nil && rc.RescoreInterval >= 30*time.Second {
		curInterval = rc.RescoreInterval
	}
	w.logger.Info("worker started",
		slog.String("worker", "radar-worker"),
		slog.String("version", buildinfo.Version),
		slog.Duration("rescore_interval", curInterval),
		slog.Duration("config_reload_interval", w.cfg.ConfigReloadInterval),
		slog.Int("concurrency", w.CurrentConfig().Concurrency),
		slog.Int("hard_min_trades_7d", HardMinTrades7d),
	)

	if w.deps.CmdConsumer != nil {
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			w.consumeCmdLoop(ctx)
		}()
	}
	if w.deps.ConfigConsumer != nil {
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			w.consumeConfigLoop(ctx)
		}()
	}

	runScheduledRescore := func() {
		report, err := w.RescoreOnce(ctx, RescoreCommand{})
		if err != nil && !errors.Is(err, model.ErrDraining) && ctx.Err() == nil {
			w.logger.Warn("scheduled radar rescore completed with errors",
				slog.Int("evaluated", report.Evaluated),
				slog.Int("l3_passed", report.L3Passed),
				slog.Int("precision_15m_checked", report.Precision15mChecked),
				slog.Int("whitelisted", report.Whitelisted),
				slog.Int("forward_koi", report.ForwardKoi),
				slog.Int("reverse_beacon", report.ReverseBeacon),
				slog.Int("retained", report.Retained),
				slog.Int("demoted", report.Demoted),
				slog.Int("candidates", report.Candidates),
				slog.Int("eliminated", report.Eliminated),
				slog.Int("failed", report.Failed),
				slog.Int("concurrency", w.CurrentConfig().Concurrency),
				slog.Int64("duration_ms", report.DurationMs),
				slog.String("error", err.Error()),
			)
			return
		}
		if err == nil && ctx.Err() == nil {
			w.logger.Info("scheduled radar rescore completed",
				slog.Int("evaluated", report.Evaluated),
				slog.Int("l3_passed", report.L3Passed),
				slog.Int("precision_15m_checked", report.Precision15mChecked),
				slog.Int("whitelisted", report.Whitelisted),
				slog.Int("forward_koi", report.ForwardKoi),
				slog.Int("reverse_beacon", report.ReverseBeacon),
				slog.Int("retained", report.Retained),
				slog.Int("demoted", report.Demoted),
				slog.Int("candidates", report.Candidates),
				slog.Int("eliminated", report.Eliminated),
				slog.Int("failed", report.Failed),
				slog.Int("concurrency", w.CurrentConfig().Concurrency),
				slog.Int64("duration_ms", report.DurationMs),
				slog.String("ruleset_hash", report.RulesetHash),
			)
		}
	}

	// 启动后立即执行一次首轮复算，避免空等首个 rescoreTicker。
	runScheduledRescore()

	rescoreTicker := time.NewTicker(curInterval)
	defer rescoreTicker.Stop()
	reloadTicker := time.NewTicker(w.cfg.ConfigReloadInterval)
	defer reloadTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			defer cancel()
			drainErr := w.Drain(drainCtx)
			w.logger.Info("worker drained",
				slog.String("worker", "radar-worker"),
				slog.String("version", buildinfo.Version),
			)
			return drainErr
		case <-reloadTicker.C:
			next, err := w.ReloadConfig(ctx)
			if err != nil && ctx.Err() == nil {
				w.logger.Warn("periodic radar config reload failed", slog.String("error", err.Error()))
				continue
			}
			if next != nil && next.RescoreInterval >= 30*time.Second && next.RescoreInterval != curInterval {
				curInterval = next.RescoreInterval
				rescoreTicker.Reset(curInterval)
				w.logger.Info("radar rescore interval updated dynamically", slog.Duration("rescore_interval", curInterval))
			}
		case <-rescoreTicker.C:
			runScheduledRescore()
		}
	}
}

func (w *Worker) consumeCmdLoop(ctx context.Context) {
	for ctx.Err() == nil && !w.draining.Load() {
		msgs, err := w.deps.CmdConsumer.Fetch(ctx, 4)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || ctx.Err() != nil {
				return
			}
			w.logger.Warn("fetch cmd.radar.rescore failed", slog.String("error", err.Error()))
			sleepWithContext(ctx, 500*time.Millisecond)
			continue
		}
		for _, msg := range msgs {
			drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			cmd := decodeRescoreCommand(msg.Payload())
			_, scoreErr := w.RescoreOnce(drainCtx, cmd)
			if scoreErr != nil && !errors.Is(scoreErr, model.ErrDraining) {
				w.logger.Warn("cmd.radar.rescore execution failed",
					slog.String("msg_id", msg.ID()),
					slog.String("error", scoreErr.Error()),
				)
				if nakErr := msg.Nak(drainCtx); nakErr != nil {
					w.logger.Warn("nak cmd.radar.rescore failed", slog.String("error", nakErr.Error()))
				}
			} else if ackErr := msg.Ack(drainCtx); ackErr != nil {
				w.logger.Warn("ack cmd.radar.rescore failed", slog.String("error", ackErr.Error()))
			}
			cancel()
		}
	}
}

func (w *Worker) consumeConfigLoop(ctx context.Context) {
	for ctx.Err() == nil && !w.draining.Load() {
		msgs, err := w.deps.ConfigConsumer.Fetch(ctx, 8)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || ctx.Err() != nil {
				return
			}
			w.logger.Warn("fetch evt.config.updated failed", slog.String("error", err.Error()))
			sleepWithContext(ctx, 500*time.Millisecond)
			continue
		}
		if len(msgs) == 0 {
			continue
		}
		drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
		_, reloadErr := w.ReloadConfig(drainCtx)
		for _, msg := range msgs {
			if reloadErr != nil {
				w.logger.Warn("radar config reload on evt.config.updated failed",
					slog.String("msg_id", msg.ID()),
					slog.String("error", reloadErr.Error()),
				)
				if nakErr := msg.Nak(drainCtx); nakErr != nil {
					w.logger.Warn("nak evt.config.updated failed", slog.String("error", nakErr.Error()))
				}
			} else if ackErr := msg.Ack(drainCtx); ackErr != nil {
				w.logger.Warn("ack evt.config.updated failed", slog.String("error", ackErr.Error()))
			}
		}
		cancel()
	}
}

func decodeRescoreCommand(raw []byte) RescoreCommand {
	if len(raw) == 0 {
		return RescoreCommand{}
	}
	payload := raw
	if env, err := envelope.Unmarshal(raw); err == nil && len(env.GetPayload()) > 0 {
		payload = env.GetPayload()
	}
	var cmd RescoreCommand
	if err := json.Unmarshal(payload, &cmd); err != nil {
		return RescoreCommand{}
	}
	return cmd
}

func computeRuntimeDigest(network string, rs FilterRuleset, lookbackDays int, interval time.Duration, maxCandidates, concurrency int) string {
	raw := MarshalRawJSON(struct {
		Network       string `json:"network"`
		RulesetHash   string `json:"ruleset_hash"`
		LookbackDays  int    `json:"lookback_days"`
		IntervalSec   int    `json:"interval_sec"`
		MaxCandidates int    `json:"max_candidates"`
		Concurrency   int    `json:"concurrency"`
	}{
		Network:       network,
		RulesetHash:   rs.RulesetHash,
		LookbackDays:  lookbackDays,
		IntervalSec:   int(interval / time.Second),
		MaxCandidates: maxCandidates,
		Concurrency:   concurrency,
	})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

func sleepWithContext(ctx context.Context, d time.Duration) {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

// Run 启动 radar-worker 工作循环并在 ctx 取消时优雅排水退出（供独立进程与 worker-bundle 装配）。
func Run(ctx context.Context, cfg Config, deps Deps, logger *slog.Logger) error {
	return New(cfg, deps, logger).runLoop(ctx)
}
