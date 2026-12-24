package decision_worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/internal/model"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/pkg/copymath"
	"echelonfi/pkg/decisionproto"
	"github.com/google/uuid"
)

const (
	recentSignalTTL     = 10 * time.Minute
	recentSignalMaxSize = 2048
)

type cachedSignalDecision struct {
	result    EvalResult
	logRec    DecisionLogRecord
	expiresAt time.Time
}

// Worker 实现异步决策评估、PIT 特征组装、prompt_cache 优先复用、配额扣退与双上下文优雅排水。
type Worker struct {
	cfg       Config
	deps      Deps
	logger    *slog.Logger
	skills    *SkillRegistry
	assembler *PITFeatureAssembler
	gemini    GeminiCaller
	now       func() time.Time
	schemaFP  string

	draining atomic.Bool
	wg       sync.WaitGroup

	dedupMu    sync.Mutex
	recentEval map[string]cachedSignalDecision
}

// New 创建并校验 decision-worker 实例。
func New(cfg Config, deps Deps, logger *slog.Logger) (*Worker, error) {
	cfg = cfg.withDefaults()
	if logger == nil {
		logger = slog.Default()
	}
	now := deps.Now
	if now == nil {
		now = time.Now
	}
	geminiCaller := deps.Gemini
	if geminiCaller == nil && cfg.GeminiAPIKey.Len() > 0 {
		geminiCaller = NewGeminiHTTPClient(cfg, nil)
	}
	schemaFP := strings.TrimSpace(deps.SchemaFingerprint)
	if schemaFP == "" {
		fp, err := envelope.MessageSchemaFingerprint(&internalpb.MessageEnvelope{})
		if err != nil {
			return nil, fmt.Errorf("compute schema fingerprint: %w", err)
		}
		schemaFP = fp
	}
	return &Worker{
		cfg:       cfg,
		deps:      deps,
		logger:    logger,
		skills:    NewSkillRegistry(deps.Skills, now),
		assembler: NewPITFeatureAssembler(deps.Features, cfg),
		gemini:    geminiCaller,
		now:       now,
		schemaFP:   schemaFP,
		recentEval: make(map[string]cachedSignalDecision),
	}, nil
}

// Skills 返回动态 Skill 注册表指针（供测试或监控读取）。
func (w *Worker) Skills() *SkillRegistry {
	return w.skills
}

// Run 为供 Phase 3B cmd/worker-bundle 直接挂载的统一入口。
// ctx 取消后停止拉取新消息，并按 cfg.DrainTimeout 优雅等待全部在途任务收尾。
func Run(ctx context.Context, cfg Config, deps Deps, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	worker, err := New(cfg, deps, logger)
	if err != nil {
		return err
	}

	logger.Info("worker started",
		slog.String("worker", WorkerName),
		slog.String("version", buildinfo.Version),
		slog.String("model", worker.cfg.ModelName),
		slog.Bool("gemini_key_configured", worker.cfg.GeminiAPIKey.Len() > 0),
	)

	if deps.Skills != nil {
		if _, reloadErr := worker.skills.Reload(ctx); reloadErr != nil {
			logger.Warn("initial skill reload failed, using empty snapshot",
				slog.String("error", reloadErr.Error()),
			)
		} else if deps.Metrics != nil {
			deps.Metrics.SkillReloadTotal.Inc()
		}
	}

	if deps.Consumer == nil {
		logger.Warn("decision consumer not wired, idling until shutdown",
			slog.String("worker", WorkerName),
		)
		<-ctx.Done()
		logger.Info("worker drained",
			slog.String("worker", WorkerName),
			slog.String("version", buildinfo.Version),
		)
		return nil
	}

	return worker.RunLoops(ctx, context.WithoutCancel(ctx))
}

// RunLoops 启动主评估消费循环与可选配置热更新监听循环。
func (w *Worker) RunLoops(fetchCtx, baseDrainCtx context.Context) error {
	var loopWG sync.WaitGroup
	if w.deps.ConfigConsumer != nil {
		loopWG.Add(1)
		go func() {
			defer loopWG.Done()
			w.runConfigLoop(fetchCtx, baseDrainCtx)
		}()
	}

	w.runEvalLoop(fetchCtx, baseDrainCtx)
	loopWG.Wait()
	drainCtx, cancelDrain := context.WithTimeout(context.WithoutCancel(baseDrainCtx), w.cfg.DrainTimeout)
	defer cancelDrain()
	return w.Drain(drainCtx)
}

// Drain 标记排水状态并等待全部在途评估任务与底层消费者排空完成。
func (w *Worker) Drain(ctx context.Context) error {
	w.draining.Store(true)
	done := make(chan struct{})
	go func() {
		w.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		return fmt.Errorf("decision worker drain timeout: %w", ctx.Err())
	}

	if w.deps.Consumer != nil {
		if err := w.deps.Consumer.Drain(ctx); err != nil {
			return fmt.Errorf("decision consumer drain: %w", err)
		}
	}
	if w.deps.ConfigConsumer != nil {
		if err := w.deps.ConfigConsumer.Drain(ctx); err != nil {
			return fmt.Errorf("config consumer drain: %w", err)
		}
	}
	w.logger.Info("worker drained",
		slog.String("worker", WorkerName),
		slog.String("version", buildinfo.Version),
	)
	return nil
}

func (w *Worker) runConfigLoop(fetchCtx, drainCtx context.Context) {
	for fetchCtx.Err() == nil && !w.draining.Load() {
		msgs, err := w.deps.ConfigConsumer.Fetch(fetchCtx, 4)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || fetchCtx.Err() != nil {
				return
			}
			w.logger.Warn("fetch config update message failed", slog.String("error", err.Error()))
			if !sleepWithCtx(fetchCtx, 500*time.Millisecond) {
				return
			}
			continue
		}
		for _, msg := range msgs {
			if fetchCtx.Err() != nil || w.draining.Load() {
				if nakErr := msg.Nak(drainCtx); nakErr != nil {
					w.logger.Warn("nak config message during drain failed", slog.String("error", nakErr.Error()))
				}
				continue
			}
			w.handleConfigMessage(drainCtx, msg)
		}
	}
}

func (w *Worker) handleConfigMessage(ctx context.Context, msg mq.Message) {
	if _, err := w.skills.Reload(ctx); err != nil {
		w.logger.Error("hot reload active skills failed",
			slog.String("subject", msg.Subject()),
			slog.String("error", err.Error()),
		)
		if nakErr := msg.Nak(ctx); nakErr != nil {
			w.logger.Warn("nak failed config message error", slog.String("error", nakErr.Error()))
		}
		return
	}
	if w.deps.Metrics != nil {
		w.deps.Metrics.SkillReloadTotal.Inc()
	}
	w.logger.Info("active skills hot reloaded",
		slog.String("digest", w.skills.Snapshot().Digest),
		slog.Int("skill_count", len(w.skills.Snapshot().Skills)),
	)
	if ackErr := msg.Ack(ctx); ackErr != nil {
		w.logger.Warn("ack config message failed", slog.String("error", ackErr.Error()))
	}
}

func (w *Worker) runEvalLoop(fetchCtx, drainCtx context.Context) {
	sem := make(chan struct{}, w.cfg.Concurrency)
	for fetchCtx.Err() == nil && !w.draining.Load() {
		msgs, fetchErr := w.deps.Consumer.Fetch(fetchCtx, w.cfg.ConsumerBatchSize)
		if fetchErr != nil {
			if errors.Is(fetchErr, model.ErrDraining) || errors.Is(fetchErr, context.Canceled) || errors.Is(fetchErr, context.DeadlineExceeded) || fetchCtx.Err() != nil {
				break
			}
			w.logger.Error("fetch decision evaluate messages failed", slog.String("error", fetchErr.Error()))
			if !sleepWithCtx(fetchCtx, 500*time.Millisecond) {
				break
			}
			continue
		}
		for _, msg := range msgs {
			if fetchCtx.Err() != nil || w.draining.Load() {
				// 竞态窗口刚取到但尚未启动的消息，立即回吐给新实例接管。
				if nakErr := msg.Nak(drainCtx); nakErr != nil {
					w.logger.Warn("nak prefetched decision message failed", slog.String("error", nakErr.Error()))
				}
				continue
			}

			select {
			case sem <- struct{}{}:
			case <-fetchCtx.Done():
				if nakErr := msg.Nak(drainCtx); nakErr != nil {
					w.logger.Warn("nak decision message on stop failed", slog.String("error", nakErr.Error()))
				}
				return
			}

			w.wg.Add(1)
			go func(m mq.Message) {
				defer w.wg.Done()
				defer func() { <-sem }()
				w.handleEvalMessage(drainCtx, m)
			}(msg)
		}
	}
}

func (w *Worker) handleEvalMessage(drainCtx context.Context, msg mq.Message) {
	if w.deps.Metrics != nil {
		w.deps.Metrics.InFlight.Set(w.deps.Metrics.InFlight.Load() + 1)
		defer w.deps.Metrics.InFlight.Set(w.deps.Metrics.InFlight.Load() - 1)
	}

	req, err := decodeEvalRequest(msg.Payload())
	if err != nil {
		w.logger.Error("decode cmd.decision.evaluate payload failed",
			slog.String("msg_id", msg.ID()),
			slog.String("error", err.Error()),
		)
		if ackErr := msg.Ack(drainCtx); ackErr != nil {
			w.logger.Warn("ack malformed decision message failed", slog.String("error", ackErr.Error()))
		}
		return
	}

	if _, evalErr := w.EvaluateOne(drainCtx, req); evalErr != nil {
		w.logger.Error("evaluate decision failed",
			slog.String("signal_id", req.SignalID),
			slog.String("user_id", req.UserID),
			slog.String("error", evalErr.Error()),
		)
		if nakErr := msg.Nak(drainCtx); nakErr != nil {
			w.logger.Warn("nak failed decision message error", slog.String("error", nakErr.Error()))
		}
		return
	}
	if ackErr := msg.Ack(drainCtx); ackErr != nil {
		w.logger.Warn("ack decision message failed", slog.String("error", ackErr.Error()))
	}
}

func decodeEvalRequest(data []byte) (EvalRequest, error) {
	var req EvalRequest
	// 先尝试按 protobuf MessageEnvelope 解包；若无有效 Payload，则视为直接 JSON 载荷。
	envMsg, envErr := envelope.Unmarshal(data)
	if envErr == nil && len(envMsg.GetPayload()) > 0 {
		if err := json.Unmarshal(envMsg.GetPayload(), &req); err != nil {
			return EvalRequest{}, fmt.Errorf("unmarshal envelope json payload: %w", err)
		}
		return req, nil
	}
	if err := json.Unmarshal(data, &req); err != nil {
		return EvalRequest{}, fmt.Errorf("unmarshal eval request json: %w", err)
	}
	return req, nil
}

// EvaluateOne 执行完整的单条信号决策评估流水线：
// PIT 特征组装 -> Skill 快照与提示词生成 -> prompt_cache 优先 -> 未命中扣 Valkey 日配额调 Gemini（失败退配额） -> CH 留痕 -> Outbox 回流 fast.copy.open。
func (w *Worker) EvaluateOne(ctx context.Context, req EvalRequest) (EvalResult, error) {
	userCap, err := req.Validate()
	if err != nil {
		return EvalResult{}, err
	}
	if req.ExecutionNetwork == "" {
		req.ExecutionNetwork = req.SignalNetwork
	}
	if req.Mode == "" {
		req.Mode = DecisionModeLive
	}
	if req.AssetClass == "" {
		req.AssetClass = "crypto"
	}
	decisionID := strings.TrimSpace(req.DecisionID)
	if decisionID == "" {
		decisionID = uuid.NewString()
	}
	nowUTC := w.now().UTC()

	// 0. 短期 signal_id:subscription_id 去重：防止多用户同信号串单，并防重试重复扣配额与重复调 Gemini。
	dedupKey := evalDedupKey(req.SignalID, req.SubscriptionID)
	if cached, ok := w.lookupRecentEval(dedupKey, nowUTC); ok {
		result := cached.result
		logRec := cached.logRec
		if w.deps.DecisionLogs != nil {
			if logErr := w.deps.DecisionLogs.WriteDecisionLog(ctx, logRec); logErr != nil {
				return result, fmt.Errorf("write model_decisions log: %w", logErr)
			}
		}
		if w.deps.Outbox != nil {
			if outboxErr := w.publishOutbox(ctx, req, nowUTC, &result, &logRec); outboxErr != nil {
				return result, fmt.Errorf("publish decision outbox: %w", outboxErr)
			}
		}
		w.deleteRecentEval(dedupKey)
		return result, nil
	}

	// 1. 严格 PIT 特征组装（SQL + 代码层双重 <= signal_time_ms）。
	features, err := w.assembler.Assemble(ctx, req)
	if err != nil {
		return EvalResult{}, fmt.Errorf("assemble pit features: %w", err)
	}
	if features.FilteredCount > 0 && w.deps.Metrics != nil {
		w.deps.Metrics.PITFilteredTotal.Add(uint64(features.FilteredCount))
	}

	// 2. 读取 atomic.Pointer 活跃 Skill 快照并生成确定性提示词与哈希。
	snap := w.skills.Snapshot()
	assembled := BuildDecisionPrompt(req, features, snap.Skills)

	quotaLimit := req.DailyQuotaLimit
	if quotaLimit <= 0 {
		quotaLimit = w.cfg.DailyQuotaLimit
	}

	result := EvalResult{
		DecisionID:       decisionID,
		SignalID:         req.SignalID,
		FinalAction:      ActionSkip,
		SlippageOption:   SlippageOptionD,
		SlippageBand:     SlippageBandReject,
		PITFilteredCount: features.FilteredCount,
		HardVetoReasons:  []string{},
	}

	logRec := DecisionLogRecord{
		DecisionID:           decisionID,
		SignalID:             req.SignalID,
		UserID:               req.UserID,
		SubscriptionID:       req.SubscriptionID,
		Network:              req.SignalNetwork,
		Mode:                 req.Mode,
		ExperimentRoundID:    req.ExperimentRoundID,
		AsOfMs:               req.SignalTimeMs,
		TraderAddress:        strings.ToLower(req.WhaleAddress),
		Coin:                 req.Coin,
		AssetClass:           req.AssetClass,
		Side:                 req.Side,
		SignalAction:         req.SignalAction,
		RiskPreference:       req.RiskPreference,
		ModelName:            w.cfg.ModelName,
		AssemblerHash:        assembled.AssemblerHash,
		QuestionsHash:        assembled.QuestionsHash,
		MatchedSkillIDs:      assembled.MatchedSkillIDs,
		SkillDigests:         assembled.SkillDigests,
		PromptHash:           assembled.PromptHash,
		FeaturesJSON:         assembled.FeaturesJSON,
		AssembledPromptInput: assembled.PromptText,
		QuestionsJSON:        assembled.QuestionsJSON,
		ResponseJSON:         "{}",
		FinalAction:          ActionSkip,
		CreatedAtMs:          nowUTC.UnixMilli(),
	}

	// 3. 先查 PG decision.prompt_cache（命中则严禁扣减 Valkey 日配额）。
	cacheHit := false
	var cachedEntry PromptCacheEntry
	if w.deps.Cache != nil {
		entry, found, cacheErr := w.deps.Cache.Get(ctx, assembled.PromptHash, w.cfg.ModelName, assembled.QuestionsHash)
		if cacheErr != nil {
			w.logger.Warn("lookup prompt_cache failed, proceeding without cache",
				slog.String("prompt_hash", assembled.PromptHash),
				slog.String("error", cacheErr.Error()),
			)
		} else if found {
			cacheHit = true
			cachedEntry = entry
		}
	}

	if cacheHit {
		w.handleCacheHit(ctx, req, nowUTC, quotaLimit, userCap, assembled, cachedEntry, &result, &logRec)
	} else {
		w.handleCacheMiss(ctx, req, nowUTC, quotaLimit, userCap, assembled, &result, &logRec)
	}

	// 缓存成功评估结果供下游临时失败 Nak 重试复用（避免重复扣费）。
	if result.ModelStatus == ModelStatusOK {
		w.saveRecentEval(dedupKey, result, logRec, nowUTC)
	}

	// 4. 完整留痕至 ClickHouse echelonfi.model_decisions。
	if w.deps.DecisionLogs != nil {
		if logErr := w.deps.DecisionLogs.WriteDecisionLog(ctx, logRec); logErr != nil {
			return result, fmt.Errorf("write model_decisions log: %w", logErr)
		}
	}

	// 5. 单 PG 事务回流 ops.msg_outbox（放行开/加仓投递 fast.copy.open + 可选 evt.decision.recorded）。
	if w.deps.Outbox != nil {
		if outboxErr := w.publishOutbox(ctx, req, nowUTC, &result, &logRec); outboxErr != nil {
			return result, fmt.Errorf("publish decision outbox: %w", outboxErr)
		}
	}
	w.deleteRecentEval(dedupKey)

	if w.deps.Metrics != nil {
		w.deps.Metrics.EvaluatedTotal.Inc()
		if result.FinalAction == ActionSkip {
			w.deps.Metrics.RejectedTotal.Inc()
		} else {
			w.deps.Metrics.ApprovedTotal.Inc()
		}
	}
	return result, nil
}

func evalDedupKey(signalID, subscriptionID string) string {
	return strings.TrimSpace(signalID) + ":" + strings.TrimSpace(subscriptionID)
}

func (w *Worker) lookupRecentEval(signalID string, now time.Time) (cachedSignalDecision, bool) {
	w.dedupMu.Lock()
	defer w.dedupMu.Unlock()
	if len(w.recentEval) == 0 {
		return cachedSignalDecision{}, false
	}
	entry, ok := w.recentEval[signalID]
	if !ok || now.After(entry.expiresAt) {
		if ok {
			delete(w.recentEval, signalID)
		}
		return cachedSignalDecision{}, false
	}
	return entry, true
}

func (w *Worker) saveRecentEval(signalID string, result EvalResult, logRec DecisionLogRecord, now time.Time) {
	w.dedupMu.Lock()
	defer w.dedupMu.Unlock()
	if w.recentEval == nil {
		w.recentEval = make(map[string]cachedSignalDecision)
	}
	if len(w.recentEval) >= recentSignalMaxSize {
		for k, v := range w.recentEval {
			if now.After(v.expiresAt) {
				delete(w.recentEval, k)
			}
		}
		if len(w.recentEval) >= recentSignalMaxSize {
			for k := range w.recentEval {
				delete(w.recentEval, k)
				break
			}
		}
	}
	w.recentEval[signalID] = cachedSignalDecision{
		result:    result,
		logRec:    logRec,
		expiresAt: now.Add(recentSignalTTL),
	}
}

func (w *Worker) deleteRecentEval(signalID string) {
	w.dedupMu.Lock()
	delete(w.recentEval, signalID)
	w.dedupMu.Unlock()
}

func applyPolicyGuard(req EvalRequest, parsed *StructuredDecision, userCap copymath.ValidatedSlippageBps, input decisionproto.PITInput, logRec *DecisionLogRecord) {
	if !parsed.HasTailRisk {
		return
	}
	pol := decisionproto.DefaultPolicyConfig().EvaluatePolicy(req.RiskPreference, parsed.TailLossRisk, input)
	if pol.Skip {
		parsed.FinalAction = ActionSkip
		parsed.Option = SlippageOptionD
		parsed.Band = SlippageBandReject
		parsed.SizeMultiplier = 0
		parsed.HasEffectiveCap = false
		parsed.Reasoning = pol.Reason
		logRec.HardVetoReasons = append(logRec.HardVetoReasons, pol.Reason)
		return
	}
	if pol.SizeMultiplier < parsed.SizeMultiplier {
		parsed.SizeMultiplier = pol.SizeMultiplier
		if parsed.SizeMultiplier < 1.0 && parsed.FinalAction == ActionFollow {
			parsed.FinalAction = ActionReduce
		}
	}
	if parsed.Band != pol.SlippageBand {
		if polCap, err := copymath.ValidatedSlippageFromBand(pol.SlippageBand); err == nil {
			eff := copymath.EffectiveOpenSlippageBps(polCap, userCap)
			parsed.Option = pol.SlippageOption
			parsed.Band = pol.SlippageBand
			parsed.ModelCap = polCap
			parsed.HasModelCap = true
			parsed.EffectiveCap = eff
			parsed.HasEffectiveCap = true
		}
	}
	parsed.Reasoning = pol.Reason
}

func (w *Worker) handleCacheHit(
	ctx context.Context,
	req EvalRequest,
	nowUTC time.Time,
	quotaLimit int64,
	userCap copymath.ValidatedSlippageBps,
	assembled AssembledPrompt,
	entry PromptCacheEntry,
	result *EvalResult,
	logRec *DecisionLogRecord,
) {
	if w.deps.Metrics != nil {
		w.deps.Metrics.CacheHitTotal.Inc()
	}
	result.CacheHit = true
	result.LatencyMs = entry.LatencyMs
	result.DecisionBasis = "cache_hit"

	logRec.LatencyMs = entry.LatencyMs
	logRec.ResponseJSON = string(entry.ResponseJSON)
	logRec.DecisionBasis = "cache_hit"

	if recErr := w.deps.Cache.RecordHit(ctx, entry.PromptHash, entry.ModelName, entry.QuestionsHash); recErr != nil {
		w.logger.Warn("record prompt_cache hit failed", slog.String("error", recErr.Error()))
	}
	// 显式以 cacheHit=true 调用配额接口（契约保障严禁扣减）。
	if w.deps.Quota != nil {
		if _, qErr := w.deps.Quota.ConsumeQuota(ctx, req.UserID, nowUTC, quotaLimit, true); qErr != nil {
			w.logger.Warn("read quota on cache hit failed", slog.String("error", qErr.Error()))
		}
	}

	parsed, parseErr := ParseDecisionResponseJSON(entry.ResponseJSON, userCap)
	if parseErr != nil {
		logRec.ModelStatus = ModelStatusParseError
		logRec.ErrorMessage = parseErr.Error()
		result.ModelStatus = ModelStatusParseError
		w.applyFallback(userCap, "cache_parse_error", result, logRec)
		return
	}

	applyPolicyGuard(req, &parsed, userCap, assembled.Input, logRec)
	logRec.ModelStatus = ModelStatusOK
	result.ModelStatus = ModelStatusOK
	applyStructuredDecision(parsed, "model_band_capped", result, logRec)
}

func (w *Worker) handleCacheMiss(
	ctx context.Context,
	req EvalRequest,
	nowUTC time.Time,
	quotaLimit int64,
	userCap copymath.ValidatedSlippageBps,
	assembled AssembledPrompt,
	result *EvalResult,
	logRec *DecisionLogRecord,
) {
	if w.deps.Metrics != nil {
		w.deps.Metrics.CacheMissTotal.Inc()
	}

	if w.gemini == nil {
		logRec.ModelStatus = ModelStatusNoAPIKey
		logRec.ErrorMessage = ErrEmptyAPIKey.Error()
		result.ModelStatus = ModelStatusNoAPIKey
		w.applyFallback(userCap, "no_api_key", result, logRec)
		return
	}

	// 扣减 Valkey UTC 日配额（未命中缓存才扣减）。
	if w.deps.Quota != nil {
		qRes, qErr := w.deps.Quota.ConsumeQuota(ctx, req.UserID, nowUTC, quotaLimit, false)
		if qErr != nil {
			logRec.ModelStatus = ModelStatusError
			logRec.ErrorMessage = qErr.Error()
			result.ModelStatus = ModelStatusError
			w.applyFallback(userCap, "quota_backend_error", result, logRec)
			return
		}
		if !qRes.Allowed {
			if w.deps.Metrics != nil {
				w.deps.Metrics.QuotaDeniedTotal.Inc()
			}
			logRec.ModelStatus = ModelStatusQuotaExceeded
			logRec.DecisionBasis = "quota_exceeded"
			logRec.FinalAction = ActionSkip
			logRec.HardVetoReasons = []string{"daily_quota_exceeded"}
			result.ModelStatus = ModelStatusQuotaExceeded
			result.DecisionBasis = "quota_exceeded"
			result.FinalAction = ActionSkip
			result.HardVetoReasons = []string{"daily_quota_exceeded"}
			return
		}
		result.QuotaConsumed = true
	}

	callCtx, cancel := context.WithTimeout(ctx, w.cfg.RequestTimeout)
	defer cancel()

	gResp, gErr := w.gemini.Evaluate(callCtx, GeminiRequest{
		Prompt:        assembled.PromptText,
		QuestionsJSON: assembled.QuestionsJSON,
	})
	if gErr != nil {
		w.refundQuotaBestEffort(ctx, req.UserID, nowUTC, result)
		if w.deps.Metrics != nil {
			w.deps.Metrics.GeminiErrorTotal.Inc()
		}
		status := ModelStatusError
		if errors.Is(gErr, ErrRateLimitedGemini) {
			status = ModelStatusRateLimited
		} else if errors.Is(gErr, context.DeadlineExceeded) || errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			status = ModelStatusHangGuard
		}
		logRec.ModelStatus = status
		logRec.ErrorMessage = gErr.Error()
		result.ModelStatus = status
		w.applyFallback(userCap, "gemini_call_failed", result, logRec)
		return
	}

	result.LatencyMs = gResp.LatencyMs
	logRec.LatencyMs = gResp.LatencyMs
	logRec.ResponseJSON = string(gResp.ResponseJSON)

	parsed, parseErr := ParseDecisionResponseJSON(gResp.ResponseJSON, userCap)
	if parseErr != nil {
		w.refundQuotaBestEffort(ctx, req.UserID, nowUTC, result)
		if w.deps.Metrics != nil {
			w.deps.Metrics.GeminiErrorTotal.Inc()
		}
		logRec.ModelStatus = ModelStatusParseError
		logRec.ErrorMessage = parseErr.Error()
		result.ModelStatus = ModelStatusParseError
		w.applyFallback(userCap, "gemini_parse_error", result, logRec)
		return
	}

	// 新响应写回 decision.prompt_cache 供回测与实盘共享复用。
	if w.deps.Cache != nil {
		if _, insErr := w.deps.Cache.InsertDoNothing(ctx, PromptCacheEntry{
			PromptHash:    assembled.PromptHash,
			ModelName:     w.cfg.ModelName,
			QuestionsHash: assembled.QuestionsHash,
			ResponseJSON:  gResp.ResponseJSON,
			LatencyMs:     gResp.LatencyMs,
			CachedAt:      nowUTC,
		}); insErr != nil {
			w.logger.Warn("insert prompt_cache failed",
				slog.String("prompt_hash", assembled.PromptHash),
				slog.String("error", insErr.Error()),
			)
		}
	}

	applyPolicyGuard(req, &parsed, userCap, assembled.Input, logRec)
	logRec.ModelStatus = ModelStatusOK
	logRec.DecisionBasis = "gemini_live"
	result.ModelStatus = ModelStatusOK
	result.DecisionBasis = "gemini_live"
	applyStructuredDecision(parsed, "model_band_capped", result, logRec)
}

func (w *Worker) refundQuotaBestEffort(ctx context.Context, userID string, nowUTC time.Time, result *EvalResult) {
	if !result.QuotaConsumed || w.deps.Quota == nil {
		return
	}
	if _, err := w.deps.Quota.RefundQuota(ctx, userID, nowUTC); err != nil {
		w.logger.Error("refund gemini daily quota failed",
			slog.String("user_id", userID),
			slog.String("error", err.Error()),
		)
		return
	}
	result.QuotaRefunded = true
	if w.deps.Metrics != nil {
		w.deps.Metrics.QuotaRefundTotal.Inc()
	}
}

func (w *Worker) applyFallback(userCap copymath.ValidatedSlippageBps, reason string, result *EvalResult, logRec *DecisionLogRecord) {
	if w.cfg.FallbackPolicy == FallbackPolicyUserCap {
		bps := safeSlippageUint16(userCap)
		result.FinalAction = ActionFollow
		result.DecisionBasis = "user_cap_rule_fallback"
		result.DegradedToRuleLayer = true
		result.SlippageBand = bandFromBps(userCap.Uint32())
		result.SlippageOption = optionFromBand(result.SlippageBand)
		result.ValidatedSlippage = userCap
		result.HasSlippage = true
		result.SlippageSource = "user_cap_rule_fallback"
		result.SizeMultiplier = 1.0
		result.HardVetoReasons = []string{}

		logRec.FinalAction = ActionFollow
		logRec.DecisionBasis = "user_cap_rule_fallback"
		logRec.MaxOpenSlippageBps = &bps
		logRec.FinalSizeMultiplier = 1.0
		logRec.HardVetoReasons = []string{reason}
		return
	}

	result.FinalAction = ActionSkip
	result.DecisionBasis = "conservative_reject"
	result.SlippageOption = SlippageOptionD
	result.SlippageBand = SlippageBandReject
	result.SizeMultiplier = 0
	result.HardVetoReasons = []string{reason}

	logRec.FinalAction = ActionSkip
	logRec.DecisionBasis = "conservative_reject"
	logRec.MaxOpenSlippageBps = nil
	logRec.FinalSizeMultiplier = 0
	logRec.HardVetoReasons = []string{reason}
}

func applyStructuredDecision(parsed StructuredDecision, source string, result *EvalResult, logRec *DecisionLogRecord) {
	result.SlippageOption = parsed.Option
	result.SlippageBand = parsed.Band
	result.FinalAction = parsed.FinalAction
	result.SizeMultiplier = parsed.SizeMultiplier
	result.SlippageSource = source

	logRec.FinalAction = parsed.FinalAction
	logRec.FinalSizeMultiplier = parsed.SizeMultiplier
	logRec.FollowProbability = parsed.Confidence
	logRec.RiskScore1To5 = parsed.RiskScore1To5
	logRec.RawExpectedMultiplier = parsed.RawExpectedMultiplier
	if parsed.IsBoosted {
		logRec.IsBoosted = 1
	}

	if parsed.FinalAction == ActionSkip || !parsed.HasEffectiveCap {
		logRec.MaxOpenSlippageBps = nil
		result.HasSlippage = false
		return
	}

	bps := safeSlippageUint16(parsed.EffectiveCap)
	logRec.MaxOpenSlippageBps = &bps
	result.ValidatedSlippage = parsed.EffectiveCap
	result.HasSlippage = true
}

// safeSlippageUint16 将已校验的 1..150 bps 滑点上限安全转为 ClickHouse Nullable(UInt16)。
func safeSlippageUint16(v copymath.ValidatedSlippageBps) uint16 {
	bps := v.Uint32()
	if bps > copymath.SlippageBpsExtended {
		return uint16(copymath.SlippageBpsExtended)
	}
	return uint16(bps) //nolint:gosec // ValidatedSlippageBps 入口已约束 1..150，且上面显式上界保护
}

func (w *Worker) publishOutbox(
	ctx context.Context,
	req EvalRequest,
	nowUTC time.Time,
	result *EvalResult,
	logRec *DecisionLogRecord,
) error {
	writeFn := func(txCtx context.Context) error {
		if result.FinalAction != ActionSkip && result.HasSlippage {
			openEvt := OpenCopyOrderEvent{
				DecisionID:           result.DecisionID,
				SignalID:             req.SignalID,
				SourceTID:            req.SourceTID,
				LegSeq:               req.LegSeq,
				UserID:               req.UserID,
				SubscriptionID:       req.SubscriptionID,
				SignalNetwork:        req.SignalNetwork,
				ExecutionNetwork:     req.ExecutionNetwork,
				WhaleAddress:         strings.ToLower(req.WhaleAddress),
				Coin:                 req.Coin,
				Side:                 req.Side,
				SignalKind:           req.SignalAction,
				SignalAction:         req.SignalAction,
				SignalTimeMs:         req.SignalTimeMs,
				WhalePx:              req.WhalePx,
				WhaleSz:              req.WhaleSz,
				ObservedOpenEpoch:    req.ObservedOpenEpoch,
				FinalAction:          result.FinalAction,
				SlippageOption:       result.SlippageOption,
				SlippageBand:         result.SlippageBand,
				ValidatedSlippageBps: result.ValidatedSlippage,
				MaxOpenSlippageBps:   result.ValidatedSlippage.Uint32(),
				SlippageSource:       result.SlippageSource,
				SizeMultiplier:       result.SizeMultiplier,
				DegradedToRuleLayer:  result.DegradedToRuleLayer,
				CacheHit:             result.CacheHit,
				ConfigDigest:         req.ConfigDigest,
				ContractDigest:       w.cfg.ContractDigest,
				DecidedAtMs:          nowUTC.UnixMilli(),
				Decision: &OpenDecisionWire{
					DecisionID:          result.DecisionID,
					Action:              result.FinalAction,
					SlippageBand:        result.SlippageBand,
					MaxOpenSlippageBps:  result.ValidatedSlippage.Uint32(),
					PositionSizeFactor:  fmt.Sprintf("%.4f", result.SizeMultiplier),
					DegradedToRuleLayer: result.DegradedToRuleLayer,
					Reason:              result.DecisionBasis,
				},
			}
			rec, err := w.buildOutboxRecord(StreamExecFast, SubjectFastCopyOpen, openEvt, nowUTC)
			if err != nil {
				return err
			}
			if err := w.deps.Outbox.InsertOutbox(txCtx, rec); err != nil {
				return fmt.Errorf("insert fast.copy.open outbox: %w", err)
			}
			result.OutboxPublished = true
		}

		if w.cfg.PublishRecorded {
			recordedEvt := DecisionRecordedEvent{
				DecisionID:         result.DecisionID,
				SignalID:           req.SignalID,
				UserID:             req.UserID,
				SubscriptionID:     req.SubscriptionID,
				Coin:               req.Coin,
				FinalAction:        result.FinalAction,
				ModelStatus:        result.ModelStatus,
				DecisionBasis:      result.DecisionBasis,
				CacheHit:           result.CacheHit,
				LatencyMs:          result.LatencyMs,
				SlippageOption:     result.SlippageOption,
				SlippageBand:       result.SlippageBand,
				MaxOpenSlippageBps: logRec.MaxOpenSlippageBps,
				SizeMultiplier:     result.SizeMultiplier,
				DecidedAtMs:        nowUTC.UnixMilli(),
			}
			rec, err := w.buildOutboxRecord(StreamEvtDomain, SubjectDecisionRecorded, recordedEvt, nowUTC)
			if err != nil {
				return err
			}
			if err := w.deps.Outbox.InsertOutbox(txCtx, rec); err != nil {
				return fmt.Errorf("insert evt.decision.recorded outbox: %w", err)
			}
		}
		return nil
	}

	if w.deps.UoW != nil {
		if err := w.deps.UoW.RunInTx(ctx, writeFn); err != nil {
			return fmt.Errorf("run outbox tx: %w", err)
		}
		return nil
	}
	return writeFn(ctx)
}

func (w *Worker) buildOutboxRecord(stream, subject string, payload any, nowUTC time.Time) (OutboxRecord, error) {
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return OutboxRecord{}, fmt.Errorf("marshal outbox payload for %s: %w", subject, err)
	}
	eventID := uuid.NewString()
	envBytes, err := envelope.Marshal(envelope.Envelope{
		MessageID:         eventID,
		ContentType:       "application/json",
		SchemaFingerprint: w.schemaFP,
		ProducedAtMs:      nowUTC.UnixMilli(),
		Payload:           payloadBytes,
	}.ToProto())
	if err != nil {
		return OutboxRecord{}, fmt.Errorf("marshal envelope for %s: %w", subject, err)
	}
	headersBytes, err := json.Marshal(map[string]string{
		"subject":         subject,
		"contract_digest": w.cfg.ContractDigest,
	})
	if err != nil {
		return OutboxRecord{}, fmt.Errorf("marshal headers for %s: %w", subject, err)
	}
	return OutboxRecord{
		EventID:           eventID,
		StreamName:        stream,
		Subject:           subject,
		ContractDigest:    w.cfg.ContractDigest,
		SchemaFingerprint: w.schemaFP,
		ContentType:       "application/x-protobuf",
		HeadersJSON:       headersBytes,
		PayloadPB:         envBytes,
	}, nil
}

func bandFromBps(bps uint32) string {
	switch {
	case bps <= copymath.SlippageBpsNormal:
		return SlippageBandStrict50
	case bps <= copymath.SlippageBpsWide:
		return SlippageBandNormal100
	default:
		return SlippageBandLoose150
	}
}

func optionFromBand(band string) string {
	switch band {
	case SlippageBandStrict50:
		return SlippageOptionA
	case SlippageBandNormal100:
		return SlippageOptionB
	case SlippageBandLoose150:
		return SlippageOptionC
	default:
		return SlippageOptionD
	}
}

func sleepWithCtx(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
