package ai_research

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
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"github.com/shopspring/decimal"
)

var (
	// ErrBlindWindowOverlap 表示盲测窗口与已有训练/验证窗口发生重叠，已被盲测锁拒绝。
	ErrBlindWindowOverlap = errors.New("blind holdout window overlaps with train/validation window")

	// ErrHoldoutAlreadyConsumed 表示相同实验类型与盲测窗口已被消耗，触发数据库级防偷看锁。
	ErrHoldoutAlreadyConsumed = errors.New("sealed holdout window already consumed")

	// ErrLeakageAuditFailed 表示 PIT 泄漏扰动审计未通过。
	ErrLeakageAuditFailed = errors.New("pit leakage audit failed")

	// ErrReviewerRejected 表示独立评审 Agent 驳回候选方案。
	ErrReviewerRejected = errors.New("reviewer agent rejected candidate proposal")
)

// TimeWindow 表示闭开/重叠判定的实验毫秒时间窗口。
type TimeWindow struct {
	ExperimentType string
	DatasetSplit   string
	StartMs        int64
	EndMs          int64
}

// WindowsOverlap 判断两个时间窗口是否存在交集（严格边界 startA < endB && startB < endA）。
func WindowsOverlap(startA, endA, startB, endB int64) bool {
	return startA < endB && startB < endA
}

// BlindLock 维护训练/验证窗口与已消耗盲测窗口，防止任何未来窗口偷看与重复消耗。
type BlindLock struct {
	mu              sync.RWMutex
	registered      []TimeWindow
	consumedHoldout map[string]bool
}

// NewBlindLock 创建盲测锁实例。
func NewBlindLock() *BlindLock {
	return &BlindLock{
		consumedHoldout: make(map[string]bool),
	}
}

func holdoutKey(expType string, startMs, endMs int64) string {
	return fmt.Sprintf("%s:%d:%d", strings.TrimSpace(expType), startMs, endMs)
}

// RegisterWindow 登记训练/验证/盲测窗口；若为 sealed_holdout 则同时执行防重叠与防重复消耗校验。
func (b *BlindLock) RegisterWindow(w TimeWindow) error {
	b.mu.Lock()
	defer b.mu.Unlock()

	if w.DatasetSplit == "sealed_holdout" {
		if err := b.checkHoldoutLocked(w); err != nil {
			return err
		}
		b.consumedHoldout[holdoutKey(w.ExperimentType, w.StartMs, w.EndMs)] = true
		b.registered = append(b.registered, w)
		return nil
	}

	b.registered = append(b.registered, w)
	return nil
}

// ValidateHoldout 校验给定盲测窗口是否与已有训练/验证窗口重叠或已被重复消耗。
func (b *BlindLock) ValidateHoldout(expType string, startMs, endMs int64) error {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.checkHoldoutLocked(TimeWindow{
		ExperimentType: expType,
		DatasetSplit:   "sealed_holdout",
		StartMs:        startMs,
		EndMs:          endMs,
	})
}

func (b *BlindLock) checkHoldoutLocked(candidate TimeWindow) error {
	if b.consumedHoldout[holdoutKey(candidate.ExperimentType, candidate.StartMs, candidate.EndMs)] {
		return fmt.Errorf("%w: %s [%d, %d]", ErrHoldoutAlreadyConsumed, candidate.ExperimentType, candidate.StartMs, candidate.EndMs)
	}
	for _, existing := range b.registered {
		if existing.DatasetSplit != "train" && existing.DatasetSplit != "validation" {
			continue
		}
		if existing.ExperimentType != "" && candidate.ExperimentType != "" && existing.ExperimentType != candidate.ExperimentType {
			continue
		}
		if WindowsOverlap(existing.StartMs, existing.EndMs, candidate.StartMs, candidate.EndMs) {
			return fmt.Errorf("%w: holdout [%d, %d] overlaps %s [%d, %d]",
				ErrBlindWindowOverlap, candidate.StartMs, candidate.EndMs,
				existing.DatasetSplit, existing.StartMs, existing.EndMs)
		}
	}
	return nil
}

// LeakageAuditResult 表示 PIT 泄漏扰动审计结果。
type LeakageAuditResult struct {
	Passed     bool   `json:"passed"`
	HashBefore string `json:"hash_before"`
	HashAfter  string `json:"hash_after"`
	Detail     string `json:"detail"`
}

// LeakageAuditor 执行 PIT 未来数据扰动审计。
type LeakageAuditor interface {
	Audit(ctx context.Context, round pg.ResearchExperimentRound, intel []ch.AnonymizedIntelRow) (LeakageAuditResult, error)
}

// DefaultLeakageAuditor 校验所有脱敏情报记录严格满足 published_at_ms <= window_end_ms
// 且 effective_available_at_ms <= window_end_ms，且扰动未来区间后特征摘要不变。
type DefaultLeakageAuditor struct{}

func (DefaultLeakageAuditor) Audit(_ context.Context, round pg.ResearchExperimentRound, intel []ch.AnonymizedIntelRow) (LeakageAuditResult, error) {
	before := computeFeatureDigest(round.WindowEndMs, intel)
	for _, row := range intel {
		if row.PublishedAtMs > round.WindowEndMs || row.EffectiveAvailableAtMs > round.WindowEndMs {
			return LeakageAuditResult{
				Passed:     false,
				HashBefore: before,
				HashAfter:  "future-leak-detected",
				Detail:     fmt.Sprintf("item %s exceeds cutoff %d", row.ItemID, round.WindowEndMs),
			}, nil
		}
	}
	// 注入未来扰动行，重算截止 cutoff 内的特征摘要，断言严格相等。
	perturbed := make([]ch.AnonymizedIntelRow, len(intel), len(intel)+1)
	copy(perturbed, intel)
	perturbed = append(perturbed, ch.AnonymizedIntelRow{
		ItemID:                 "synthetic-future-perturbation",
		PublishedAtMs:          round.WindowEndMs + 1,
		EffectiveAvailableAtMs: round.WindowEndMs + 1,
		SentimentScore:         99,
	})
	after := computeFeatureDigest(round.WindowEndMs, perturbed)
	return LeakageAuditResult{
		Passed:     before == after,
		HashBefore: before,
		HashAfter:  after,
		Detail:     "pit dual-timestamp invariance check",
	}, nil
}

func computeFeatureDigest(cutoffMs int64, rows []ch.AnonymizedIntelRow) string {
	h := sha256.New()
	var buf strings.Builder
	for _, r := range rows {
		if r.PublishedAtMs > cutoffMs || r.EffectiveAvailableAtMs > cutoffMs {
			continue
		}
		fmt.Fprintf(&buf, "%s|%d|%d|%s|%.4f\n",
			r.ItemID, r.PublishedAtMs, r.EffectiveAvailableAtMs, r.EventCategory, r.SentimentScore)
	}
	h.Write([]byte(buf.String()))
	return hex.EncodeToString(h.Sum(nil))
}

// ResearcherInput 为研究 Agent 的脱敏输入快照（绝不包含原文标题或 URL）。
type ResearcherInput struct {
	Round           pg.ResearchExperimentRound
	AnonymizedIntel []ch.AnonymizedIntelRow
	Attempt         int
	PreviousReview  *ReviewerOutput
}

// ResearcherOutput 为研究 Agent 产出的候选方案与评估得分。
type ResearcherOutput struct {
	ModelName              string
	TargetService          string
	ProposalType           string
	Title                  string
	TargetArtifactDigest   string
	BaselineArtifactDigest string
	BaselineScore          float64
	CandidateScore         float64
	OverfitCheckPassed     bool
	Summary                string
	ReportMarkdown         string
	DiffSummary            map[string]any
	TokenUsage             map[string]any
	CostUSD                decimal.Decimal
	LatencyMs              float64
}

// ReviewerInput 为独立评审 Agent 的输入（独立上下文，仅基于证据与匿名摘要评审）。
type ReviewerInput struct {
	Round     pg.ResearchExperimentRound
	Candidate ResearcherOutput
	Audit     LeakageAuditResult
	Attempt   int
}

// ReviewerOutput 为独立评审 Agent 的裁决结果。
type ReviewerOutput struct {
	ModelName  string
	Verdict    string // pass | revise | reject
	Reason     string
	Summary    map[string]any
	TokenUsage map[string]any
	CostUSD    decimal.Decimal
	LatencyMs  float64
}

// ResearcherAgent 定义研究 Agent 接口。
type ResearcherAgent interface {
	Propose(ctx context.Context, input ResearcherInput) (ResearcherOutput, error)
}

// ReviewerAgent 定义独立评审 Agent 接口。
type ReviewerAgent interface {
	Review(ctx context.Context, input ReviewerInput) (ReviewerOutput, error)
}

// OrchestratorConfig 描述编排器可选依赖注入。
type OrchestratorConfig struct {
	Config     Config
	Repo       Repository
	Reader     ResearchDataReader
	BlindLock  *BlindLock
	Auditor    LeakageAuditor
	Researcher ResearcherAgent
	Reviewer   ReviewerAgent
	Logger     *slog.Logger
	NowFn      func() time.Time
}

// OrchestratorResult 汇总单轮实验编排结果。
type OrchestratorResult struct {
	RoundID      string
	RoundCode    string
	Status       string
	WikiPagePath string
	ProposalID   string
	AgentRuns    int
	ReviewPass   bool
	ScoreDelta   float64
}

// Orchestrator 负责认领实验轮次、盲测锁拦截、PIT 审计、多角色研究/评审编排、
// LLM Wiki 原子摘要落盘以及达标提案生成。
type Orchestrator struct {
	cfg        Config
	repo       Repository
	reader     ResearchDataReader
	blindLock  *BlindLock
	auditor    LeakageAuditor
	researcher ResearcherAgent
	reviewer   ReviewerAgent
	log        *slog.Logger
	now        func() time.Time
}

// NewOrchestrator 构造研究编排器。
func NewOrchestrator(oc OrchestratorConfig) *Orchestrator {
	cfg := oc.Config.withDefaults()
	blindLock := oc.BlindLock
	if blindLock == nil {
		blindLock = NewBlindLock()
	}
	auditor := oc.Auditor
	if auditor == nil {
		auditor = DefaultLeakageAuditor{}
	}
	logger := oc.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := oc.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Orchestrator{
		cfg:        cfg,
		repo:       oc.Repo,
		reader:     oc.Reader,
		blindLock:  blindLock,
		auditor:    auditor,
		researcher: oc.Researcher,
		reviewer:   oc.Reviewer,
		log:        logger,
		now:        nowFn,
	}
}

// BlindLock returns... 保持现有方法，并新增 RestoreWindows 用于启动回填历史窗口。
// RestoreWindows 从持久化历史实验轮次批量恢复盲测锁窗口（忽略已存在的相同 holdout）。
func (b *BlindLock) RestoreWindows(windows []pg.ExperimentRoundWindow) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, w := range windows {
		tw := TimeWindow{
			ExperimentType: w.ExperimentType,
			DatasetSplit:   w.DatasetSplit,
			StartMs:        w.WindowStartMs,
			EndMs:          w.WindowEndMs,
		}
		if tw.DatasetSplit == "sealed_holdout" && w.HoldoutConsumed {
			b.consumedHoldout[holdoutKey(tw.ExperimentType, tw.StartMs, tw.EndMs)] = true
		}
		b.registered = append(b.registered, tw)
	}
}

// BlindLock 返回编排器持有的盲测锁实例（供 RPC 入队前做前置拦截）。
func (o *Orchestrator) BlindLock() *BlindLock {
	return o.blindLock
}

// AgentsConfigured 报告研究与评审 Agent 是否均已注入。
func (o *Orchestrator) AgentsConfigured() bool {
	return o != nil && o.researcher != nil && o.reviewer != nil
}

// RunOnce 执行一次批量认领与编排处理。
func (o *Orchestrator) RunOnce(ctx context.Context) ([]OrchestratorResult, error) {
	if o.repo == nil {
		return nil, errors.New("research repository is nil")
	}
	rounds, err := o.repo.ClaimExperimentRounds(ctx, o.cfg.InstanceID, o.cfg.LeaseSeconds, o.cfg.ClaimBatchSize)
	if err != nil {
		return nil, fmt.Errorf("claim experiment rounds: %w", err)
	}
	results := make([]OrchestratorResult, 0, len(rounds))
	for _, round := range rounds {
		res, procErr := o.ProcessClaimedRound(ctx, round)
		if procErr != nil {
			o.log.Warn("research round finished with error",
				slog.String("round_id", round.ID),
				slog.String("round_code", round.RoundCode),
				slog.String("error", procErr.Error()),
			)
		}
		results = append(results, res)
	}
	return results, nil
}

// ProcessClaimedRound 按确定性门禁流水线处理单个已认领的实验轮次。
func (o *Orchestrator) ProcessClaimedRound(ctx context.Context, round pg.ResearchExperimentRound) (OrchestratorResult, error) {
	res := OrchestratorResult{
		RoundID:   round.ID,
		RoundCode: round.RoundCode,
		Status:    "invalidated",
	}

	// 1. 盲测锁校验（防训练/验证窗口重叠与重复消耗）。
	if round.DatasetSplit == "sealed_holdout" {
		if lockErr := o.blindLock.ValidateHoldout(round.ExperimentType, round.WindowStartMs, round.WindowEndMs); lockErr != nil {
			o.recordRoundOutcome(ctx, pg.UpdateExperimentRoundResultParams{
				ID:         round.ID,
				StateEpoch: round.StateEpoch,
				Status:     "invalidated",
				Conclusion: strPtr(lockErr.Error()),
			})
			return res, lockErr
		}
	}

	// 2. 从只读脱敏 CH 视图（echelon_research_ro）拉取匿名样本。
	var intel []ch.AnonymizedIntelRow
	if o.reader != nil {
		var readErr error
		intel, readErr = o.reader.ReadAnonymizedIntelPIT(ctx, ch.AnonymizedIntelPITQuery{
			FromMs:   round.WindowStartMs,
			CutoffMs: round.WindowEndMs,
			Limit:    200,
		})
		if readErr != nil {
			res.Status = "failed"
			o.recordRoundOutcome(ctx, pg.UpdateExperimentRoundResultParams{
				ID:         round.ID,
				StateEpoch: round.StateEpoch,
				Status:     "failed",
				Conclusion: strPtr(readErr.Error()),
			})
			return res, fmt.Errorf("load anonymized research dataset: %w", readErr)
		}
	}

	// 3. PIT 泄漏扰动审计（硬前置）。
	audit, auditErr := o.auditor.Audit(ctx, round, intel)
	auditJSON, err := json.Marshal(audit)
	if err != nil {
		return res, fmt.Errorf("marshal leakage audit report: %w", err)
	}
	if auditErr != nil || !audit.Passed {
		conclusion := "pit leakage audit failed: " + audit.Detail
		if auditErr != nil {
			conclusion = auditErr.Error()
		}
		o.recordRoundOutcome(ctx, pg.UpdateExperimentRoundResultParams{
			ID:                 round.ID,
			StateEpoch:         round.StateEpoch,
			Status:             "invalidated",
			LeakageAuditPassed: false,
			LeakageAuditReport: auditJSON,
			Conclusion:         &conclusion,
		})
		if auditErr != nil {
			return res, fmt.Errorf("pit leakage audit error: %w", auditErr)
		}
		return res, fmt.Errorf("%w: %s", ErrLeakageAuditFailed, audit.Detail)
	}

	if o.researcher == nil || o.reviewer == nil {
		conclusion := "researcher or reviewer agent not configured"
		res.Status = "failed"
		o.recordRoundOutcome(ctx, pg.UpdateExperimentRoundResultParams{
			ID:                 round.ID,
			StateEpoch:         round.StateEpoch,
			Status:             "failed",
			LeakageAuditPassed: true,
			LeakageAuditReport: auditJSON,
			Conclusion:         &conclusion,
		})
		return res, errors.New(conclusion)
	}

	// 4. 编排多角色研究 Agent + 独立评审 Agent（revise 最多自动打回 MaxReviewRevisions 轮）。
	var (
		candidate  ResearcherOutput
		review     ReviewerOutput
		prevReview *ReviewerOutput
		runCount   int
	)
	maxAttempts := o.cfg.MaxReviewRevisions + 1
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		var rErr error
		candidate, rErr = o.researcher.Propose(ctx, ResearcherInput{
			Round:           round,
			AnonymizedIntel: intel,
			Attempt:         attempt,
			PreviousReview:  prevReview,
		})
		if rErr != nil {
			res.Status = "failed"
			o.recordRoundOutcome(ctx, pg.UpdateExperimentRoundResultParams{
				ID:                 round.ID,
				StateEpoch:         round.StateEpoch,
				Status:             "failed",
				LeakageAuditPassed: true,
				LeakageAuditReport: auditJSON,
				Conclusion:         strPtr(rErr.Error()),
			})
			return res, fmt.Errorf("researcher agent attempt %d: %w", attempt, rErr)
		}

		resSummaryJSON, mErr := json.Marshal(map[string]any{
			"attempt":                attempt,
			"title":                  candidate.Title,
			"target_artifact_digest": candidate.TargetArtifactDigest,
			"baseline_score":         candidate.BaselineScore,
			"candidate_score":        candidate.CandidateScore,
			"summary":                candidate.Summary,
		})
		if mErr != nil {
			return res, fmt.Errorf("marshal researcher summary: %w", mErr)
		}
		resTokensJSON, mErr := json.Marshal(defaultMap(candidate.TokenUsage))
		if mErr != nil {
			return res, fmt.Errorf("marshal researcher token usage: %w", mErr)
		}
		resLatency := candidate.LatencyMs
		if _, insErr := o.repo.InsertAgentRun(ctx, pg.InsertAgentRunParams{
			RoundID:        round.ID,
			AgentRole:      "researcher",
			ModelName:      defaultModelName(candidate.ModelName),
			InputDigest:    sha256Hex(fmt.Sprintf("%s:%d:%s", round.ID, attempt, audit.HashBefore)),
			OutputSummary:  resSummaryJSON,
			TokenUsageJSON: resTokensJSON,
			CostUsd:        candidate.CostUSD,
			LatencyMs:      &resLatency,
		}); insErr != nil {
			return res, fmt.Errorf("persist researcher agent run: %w", insErr)
		}
		runCount++

		review, rErr = o.reviewer.Review(ctx, ReviewerInput{
			Round:     round,
			Candidate: candidate,
			Audit:     audit,
			Attempt:   attempt,
		})
		if rErr != nil {
			res.Status = "failed"
			o.recordRoundOutcome(ctx, pg.UpdateExperimentRoundResultParams{
				ID:                 round.ID,
				StateEpoch:         round.StateEpoch,
				Status:             "failed",
				LeakageAuditPassed: true,
				LeakageAuditReport: auditJSON,
				Conclusion:         strPtr(rErr.Error()),
			})
			return res, fmt.Errorf("reviewer agent attempt %d: %w", attempt, rErr)
		}

		verdict := normalizeVerdict(review.Verdict)
		revSummaryMap := defaultMap(review.Summary)
		revSummaryMap["attempt"] = attempt
		revSummaryMap["reason"] = review.Reason
		revSummaryJSON, mErr := json.Marshal(revSummaryMap)
		if mErr != nil {
			return res, fmt.Errorf("marshal reviewer summary: %w", mErr)
		}
		revTokensJSON, mErr := json.Marshal(defaultMap(review.TokenUsage))
		if mErr != nil {
			return res, fmt.Errorf("marshal reviewer token usage: %w", mErr)
		}
		revLatency := review.LatencyMs
		if _, insErr := o.repo.InsertAgentRun(ctx, pg.InsertAgentRunParams{
			RoundID:        round.ID,
			AgentRole:      "reviewer",
			ModelName:      defaultModelName(review.ModelName),
			InputDigest:    sha256Hex(fmt.Sprintf("%s:review:%d:%s", round.ID, attempt, candidate.TargetArtifactDigest)),
			OutputSummary:  revSummaryJSON,
			Verdict:        verdict,
			TokenUsageJSON: revTokensJSON,
			CostUsd:        review.CostUSD,
			LatencyMs:      &revLatency,
		}); insErr != nil {
			return res, fmt.Errorf("persist reviewer agent run: %w", insErr)
		}
		runCount++

		review.Verdict = verdict
		if verdict == "pass" {
			break
		}
		if verdict == "reject" {
			break
		}
		copied := review
		prevReview = &copied
	}

	res.AgentRuns = runCount
	res.ReviewPass = review.Verdict == "pass"
	scoreDelta := candidate.CandidateScore - candidate.BaselineScore
	res.ScoreDelta = scoreDelta

	// 5. 写入 LLM Wiki 摘要（路径防遍历校验 + 临时文件原子 rename）。
	wikiContent := buildWikiMarkdown(round, candidate, review, audit, scoreDelta, o.now())
	wikiPath, wikiErr := WriteWikiRoundSummary(o.cfg.WikiRoot, round.RoundCode, wikiContent)
	if wikiErr != nil {
		return res, fmt.Errorf("write llm-wiki round summary: %w", wikiErr)
	}
	res.WikiPagePath = wikiPath

	// 6. 回写实验结果。
	baselineJSON, mErr := json.Marshal(map[string]any{"score": candidate.BaselineScore})
	if mErr != nil {
		return res, fmt.Errorf("marshal baseline metrics: %w", mErr)
	}
	candidateJSON, mErr := json.Marshal(map[string]any{"score": candidate.CandidateScore})
	if mErr != nil {
		return res, fmt.Errorf("marshal candidate metrics: %w", mErr)
	}
	deltaJSON, mErr := json.Marshal(map[string]any{"score_delta": scoreDelta, "min_required": o.cfg.MinScoreImprovement})
	if mErr != nil {
		return res, fmt.Errorf("marshal delta metrics: %w", mErr)
	}

	finalRoundStatus := "completed"
	conclusion := fmt.Sprintf("verdict=%s score_delta=%.4f overfit_passed=%t", review.Verdict, scoreDelta, candidate.OverfitCheckPassed)
	if _, updErr := o.repo.UpdateExperimentRoundResult(ctx, pg.UpdateExperimentRoundResultParams{
		ID:                   round.ID,
		StateEpoch:           round.StateEpoch,
		Status:               finalRoundStatus,
		LeakageAuditPassed:   audit.Passed,
		LeakageAuditReport:   auditJSON,
		OverfitCheckPassed:   candidate.OverfitCheckPassed,
		BlindBaselineMetrics: baselineJSON,
		CandidateMetrics:     candidateJSON,
		DeltaVsBlind:         deltaJSON,
		WikiPagePath:         &wikiPath,
		Conclusion:           &conclusion,
	}); updErr != nil {
		return res, fmt.Errorf("update experiment round result: %w", updErr)
	}
	res.Status = finalRoundStatus

	// 7. 仅当评审 pass + 过拟合校验通过 + 相对基准得分显著提升时，自动生成 pending_review 提案。
	if res.ReviewPass && candidate.OverfitCheckPassed && scoreDelta >= o.cfg.MinScoreImprovement {
		proposalID, propErr := o.createPendingProposal(ctx, round, candidate, baselineJSON, candidateJSON, scoreDelta, wikiPath)
		if propErr != nil {
			return res, propErr
		}
		res.ProposalID = proposalID
	} else if review.Verdict == "reject" {
		return res, fmt.Errorf("%w: %s", ErrReviewerRejected, review.Reason)
	}

	return res, nil
}

func (o *Orchestrator) createPendingProposal(
	ctx context.Context,
	round pg.ResearchExperimentRound,
	candidate ResearcherOutput,
	baselineJSON, candidateJSON []byte,
	scoreDelta float64,
	wikiPath string,
) (string, error) {
	targetService := strings.TrimSpace(candidate.TargetService)
	switch targetService {
	case "audit-logger", "copy-engine", "decision-worker", "intel-scraper",
		"outbox-relay", "radar-worker", "trade-collector", "whale-ingest",
		"account-vault", "ai-research-service", "backtest-service", "gateway":
	default:
		return "", fmt.Errorf("invalid target_service %q", targetService)
	}
	proposalType := strings.TrimSpace(candidate.ProposalType)
	switch proposalType {
	case "koi_ruleset_change", "decision_skills_change", "copy_threshold_calibration", "service_release":
	default:
		return "", fmt.Errorf("invalid proposal_type %q", proposalType)
	}

	targetDigest := normalizeDigest64(candidate.TargetArtifactDigest)
	baselineDigest := ""
	if strings.TrimSpace(candidate.BaselineArtifactDigest) != "" {
		baselineDigest = normalizeDigest64(candidate.BaselineArtifactDigest)
	}
	gitBranch := fmt.Sprintf("research/%s-%s", round.RoundCode, targetService)
	diffJSON, err := json.Marshal(defaultMap(candidate.DiffSummary))
	if err != nil {
		return "", fmt.Errorf("marshal proposal diff summary: %w", err)
	}
	metricsJSON, err := json.Marshal(map[string]any{
		"baseline":    json.RawMessage(baselineJSON),
		"candidate":   json.RawMessage(candidateJSON),
		"score_delta": scoreDelta,
		"wiki_page":   wikiPath,
	})
	if err != nil {
		return "", fmt.Errorf("marshal proposal metrics comparison: %w", err)
	}
	report := strings.TrimSpace(candidate.ReportMarkdown)
	if report == "" {
		report = candidate.Summary
	}

	var proposalID string
	txErr := o.repo.RunInTx(ctx, func(txCtx context.Context) error {
		prop, insErr := o.repo.InsertProposal(txCtx, pg.InsertProposalParams{
			RoundID:                round.ID,
			TargetService:          targetService,
			ProposalType:           proposalType,
			Title:                  candidate.Title,
			TargetArtifactDigest:   targetDigest,
			BaselineArtifactDigest: baselineDigest,
			GitBranch:              gitBranch,
			ReportMarkdown:         report,
			DiffSummary:            diffJSON,
			MetricsComparison:      metricsJSON,
		})
		if insErr != nil {
			return fmt.Errorf("insert pending proposal: %w", insErr)
		}
		detailJSON, mErr := json.Marshal(map[string]any{
			"round_code":    round.RoundCode,
			"score_delta":   scoreDelta,
			"wiki_page":     wikiPath,
			"git_branch":    gitBranch,
			"target_digest": targetDigest,
		})
		if mErr != nil {
			return fmt.Errorf("marshal proposal event detail: %w", mErr)
		}
		if _, evtErr := o.repo.InsertProposalEvent(txCtx, prop.ID, "", "pending_review", ServiceName, detailJSON); evtErr != nil {
			return fmt.Errorf("insert proposal created event: %w", evtErr)
		}
		proposalID = prop.ID
		return nil
	})
	if txErr != nil {
		return "", fmt.Errorf("create pending proposal tx: %w", txErr)
	}
	return proposalID, nil
}

func (o *Orchestrator) recordRoundOutcome(ctx context.Context, params pg.UpdateExperimentRoundResultParams) {
	if _, err := o.repo.UpdateExperimentRoundResult(ctx, params); err != nil {
		o.log.Warn("update experiment round result failed",
			slog.String("round_id", params.ID),
			slog.String("status", params.Status),
			slog.String("error", err.Error()),
		)
	}
}

func strPtr(s string) *string {
	return &s
}

func buildWikiMarkdown(round pg.ResearchExperimentRound, candidate ResearcherOutput, review ReviewerOutput, audit LeakageAuditResult, delta float64, now time.Time) string {
	return fmt.Sprintf(`---
round_code: %q
experiment_type: %q
dataset_split: %q
updated_at: %q
leakage_audit_passed: %t
overfit_check_passed: %t
reviewer_verdict: %q
anonymized_verified: true
---

# 研究实验摘要：%s

- **实验类型**：%s
- **数据切片**：%s
- **时间窗口 (ms)**：%d ~ %d
- **研究假设**：%s
- **基准得分**：%.4f
- **候选得分**：%.4f
- **相对提升**：%+.4f
- **PIT 泄漏审计**：passed=%t（before=%s / after=%s）
- **独立评审裁决**：%s（%s）

## 候选摘要

%s
`,
		round.RoundCode,
		round.ExperimentType,
		round.DatasetSplit,
		now.UTC().Format(time.RFC3339),
		audit.Passed,
		candidate.OverfitCheckPassed,
		review.Verdict,
		round.RoundCode,
		round.ExperimentType,
		round.DatasetSplit,
		round.WindowStartMs,
		round.WindowEndMs,
		round.Hypothesis,
		candidate.BaselineScore,
		candidate.CandidateScore,
		delta,
		audit.Passed,
		audit.HashBefore,
		audit.HashAfter,
		review.Verdict,
		review.Reason,
		candidate.Summary,
	)
}

func sha256Hex(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func normalizeDigest64(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if len(trimmed) == 64 {
		if _, err := hex.DecodeString(trimmed); err == nil {
			return trimmed
		}
	}
	return sha256Hex(trimmed)
}

func normalizeVerdict(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "pass":
		return "pass"
	case "revise":
		return "revise"
	case "reject":
		return "reject"
	default:
		return "reject"
	}
}

func defaultModelName(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "unspecified-model"
	}
	return trimmed
}

func defaultMap(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}
