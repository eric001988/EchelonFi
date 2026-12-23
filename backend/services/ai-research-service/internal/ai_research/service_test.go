package ai_research

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"

	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/hmacauth"
)

type memRepo struct {
	mu             sync.Mutex
	rounds         map[string]pg.ResearchExperimentRound
	roundByCode    map[string]string
	holdoutKeys    map[string]bool
	agentRuns      []pg.ResearchAgentRun
	proposals      map[string]pg.ResearchProposal
	proposalBranch map[string]string
	events         []pg.ResearchProposalEvent
}

func newMemRepo() *memRepo {
	return &memRepo{
		rounds:         make(map[string]pg.ResearchExperimentRound),
		roundByCode:    make(map[string]string),
		holdoutKeys:    make(map[string]bool),
		proposals:      make(map[string]pg.ResearchProposal),
		proposalBranch: make(map[string]string),
	}
}

func (m *memRepo) RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	return fn(ctx)
}

func (m *memRepo) InsertExperimentRound(_ context.Context, arg pg.InsertExperimentRoundParams) (pg.ResearchExperimentRound, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.roundByCode[arg.RoundCode]; exists {
		return pg.ResearchExperimentRound{}, fmt.Errorf("duplicate round_code %s: %w", arg.RoundCode, ErrUniqueConflict)
	}
	if arg.DatasetSplit == "sealed_holdout" && arg.HoldoutConsumed {
		key := holdoutKey(arg.ExperimentType, arg.WindowStartMs, arg.WindowEndMs)
		if m.holdoutKeys[key] {
			return pg.ResearchExperimentRound{}, fmt.Errorf("duplicate holdout %s: %w", key, ErrUniqueConflict)
		}
		m.holdoutKeys[key] = true
	}
	id := uuid.NewString()
	row := pg.ResearchExperimentRound{
		ID:              id,
		RoundCode:       arg.RoundCode,
		ExperimentType:  arg.ExperimentType,
		DatasetSplit:    arg.DatasetSplit,
		HoldoutConsumed: arg.HoldoutConsumed,
		WindowStartMs:   arg.WindowStartMs,
		WindowEndMs:     arg.WindowEndMs,
		Hypothesis:      arg.Hypothesis,
		Status:          "pending",
		CreatedAt:       time.Now().UTC(),
	}
	m.rounds[id] = row
	m.roundByCode[arg.RoundCode] = id
	return row, nil
}

func (m *memRepo) GetExperimentRound(_ context.Context, id string) (pg.ResearchExperimentRound, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.rounds[id]
	if !ok {
		return pg.ResearchExperimentRound{}, errMemNotFound
	}
	return row, nil
}

func (m *memRepo) ListExperimentRoundWindows(_ context.Context) ([]pg.ExperimentRoundWindow, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]pg.ExperimentRoundWindow, 0, len(m.rounds))
	for _, r := range m.rounds {
		out = append(out, pg.ExperimentRoundWindow{
			ExperimentType:  r.ExperimentType,
			DatasetSplit:    r.DatasetSplit,
			WindowStartMs:   r.WindowStartMs,
			WindowEndMs:     r.WindowEndMs,
			HoldoutConsumed: r.HoldoutConsumed,
		})
	}
	return out, nil
}

func (m *memRepo) ClaimExperimentRounds(_ context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]pg.ResearchExperimentRound, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]pg.ResearchExperimentRound, 0)
	exp := time.Now().UTC().Add(time.Duration(leaseSecs) * time.Second)
	for id, row := range m.rounds {
		if int32(len(out)) >= limit {
			break
		}
		if row.Status != "pending" {
			continue
		}
		row.Status = "running"
		row.OwnerInstanceID = ownerInstanceID
		row.LeaseExpiresAt = &exp
		row.StateEpoch++
		m.rounds[id] = row
		out = append(out, row)
	}
	return out, nil
}

func (m *memRepo) UpdateExperimentRoundResult(_ context.Context, arg pg.UpdateExperimentRoundResultParams) (pg.ResearchExperimentRound, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.rounds[arg.ID]
	if !ok {
		return pg.ResearchExperimentRound{}, errMemNotFound
	}
	if row.StateEpoch != arg.StateEpoch {
		return pg.ResearchExperimentRound{}, errors.New("state_epoch conflict")
	}
	row.Status = arg.Status
	row.LeakageAuditPassed = arg.LeakageAuditPassed
	row.OverfitCheckPassed = arg.OverfitCheckPassed
	row.BlindBaselineMetrics = arg.BlindBaselineMetrics
	row.CandidateMetrics = arg.CandidateMetrics
	row.DeltaVsBlind = arg.DeltaVsBlind
	row.LeakageAuditReport = arg.LeakageAuditReport
	if arg.WikiPagePath != nil {
		row.WikiPagePath = *arg.WikiPagePath
	}
	if arg.Conclusion != nil {
		row.Conclusion = *arg.Conclusion
	}
	m.rounds[arg.ID] = row
	return row, nil
}

func (m *memRepo) InsertAgentRun(_ context.Context, arg pg.InsertAgentRunParams) (pg.ResearchAgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row := pg.ResearchAgentRun{
		ID:             uuid.NewString(),
		RoundID:        arg.RoundID,
		AgentRole:      arg.AgentRole,
		ModelName:      arg.ModelName,
		InputDigest:    arg.InputDigest,
		OutputSummary:  arg.OutputSummary,
		Verdict:        arg.Verdict,
		TokenUsageJSON: arg.TokenUsageJSON,
		CostUsd:        arg.CostUsd,
		LatencyMs:      arg.LatencyMs,
		CreatedAt:      time.Now().UTC(),
	}
	m.agentRuns = append(m.agentRuns, row)
	return row, nil
}

func (m *memRepo) ListAgentRunsByRound(_ context.Context, roundID string) ([]pg.ResearchAgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]pg.ResearchAgentRun, 0)
	for _, r := range m.agentRuns {
		if r.RoundID == roundID {
			out = append(out, r)
		}
	}
	return out, nil
}

func (m *memRepo) InsertProposal(_ context.Context, arg pg.InsertProposalParams) (pg.ResearchProposal, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.proposalBranch[arg.GitBranch]; exists {
		return pg.ResearchProposal{}, fmt.Errorf("duplicate git_branch %s", arg.GitBranch)
	}
	id := uuid.NewString()
	now := time.Now().UTC()
	row := pg.ResearchProposal{
		ID:                     id,
		RoundID:                arg.RoundID,
		TargetService:          arg.TargetService,
		ProposalType:           arg.ProposalType,
		Title:                  arg.Title,
		Status:                 "pending_review",
		TargetArtifactDigest:   arg.TargetArtifactDigest,
		BaselineArtifactDigest: arg.BaselineArtifactDigest,
		GitBranch:              arg.GitBranch,
		ReportMarkdown:         arg.ReportMarkdown,
		DiffSummary:            arg.DiffSummary,
		MetricsComparison:      arg.MetricsComparison,
		CreatedAt:              now,
		UpdatedAt:              now,
	}
	m.proposals[id] = row
	m.proposalBranch[arg.GitBranch] = id
	return row, nil
}

func (m *memRepo) GetProposal(_ context.Context, id string) (pg.ResearchProposal, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.proposals[id]
	if !ok {
		return pg.ResearchProposal{}, errMemNotFound
	}
	return row, nil
}

func (m *memRepo) ListProposalsByStatus(_ context.Context, status string, limit, offset int32) ([]pg.ResearchProposal, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]pg.ResearchProposal, 0)
	for _, p := range m.proposals {
		if status == "" || p.Status == status {
			out = append(out, p)
		}
	}
	start := int(offset)
	if start >= len(out) {
		return nil, nil
	}
	end := start + int(limit)
	if limit <= 0 || end > len(out) {
		end = len(out)
	}
	return out[start:end], nil
}

func (m *memRepo) AdvanceProposalStatusCAS(_ context.Context, arg pg.AdvanceProposalStatusCASParams) (pg.ResearchProposal, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.proposals[arg.ID]
	if !ok {
		return pg.ResearchProposal{}, errMemNotFound
	}
	if row.Status != arg.ExpectedStatus {
		return pg.ResearchProposal{}, errMemNotFound
	}
	row.Status = arg.TargetStatus
	if arg.ReviewedBy != nil {
		row.ReviewedBy = *arg.ReviewedBy
	}
	if arg.ReviewComment != nil {
		row.ReviewComment = *arg.ReviewComment
	}
	if arg.GitCommitSha != nil {
		row.GitCommitSha = *arg.GitCommitSha
	}
	if arg.PrevCommitSha != nil {
		row.PrevCommitSha = *arg.PrevCommitSha
	}
	if arg.DeployedImageTag != nil {
		row.DeployedImageTag = *arg.DeployedImageTag
	}
	if arg.RollbackReason != nil {
		row.RollbackReason = *arg.RollbackReason
	}
	row.UpdatedAt = time.Now().UTC()
	m.proposals[arg.ID] = row
	return row, nil
}

func (m *memRepo) InsertProposalEvent(_ context.Context, proposalID, fromStatus, toStatus, actor string, detailJSON []byte) (pg.ResearchProposalEvent, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	evt := pg.ResearchProposalEvent{
		Seq:        int64(len(m.events) + 1),
		ProposalID: proposalID,
		FromStatus: fromStatus,
		ToStatus:   toStatus,
		Actor:      actor,
		DetailJSON: detailJSON,
		CreatedAt:  time.Now().UTC(),
	}
	m.events = append(m.events, evt)
	return evt, nil
}

func (m *memRepo) ListProposalEvents(_ context.Context, proposalID string) ([]pg.ResearchProposalEvent, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]pg.ResearchProposalEvent, 0)
	for _, e := range m.events {
		if e.ProposalID == proposalID {
			out = append(out, e)
		}
	}
	return out, nil
}

var errMemNotFound = ErrNotFound

type stubReader struct {
	intel []ch.AnonymizedIntelRow
}

func (s stubReader) ReadAnonymizedIntelPIT(_ context.Context, _ ch.AnonymizedIntelPITQuery) ([]ch.AnonymizedIntelRow, error) {
	return s.intel, nil
}

func (s stubReader) ReadWhaleFillsPIT(_ context.Context, _ ch.WhaleFillsPITQuery) ([]ch.TraderFillRow, error) {
	return nil, nil
}

func (s stubReader) ReadWhaleStatsWindow(_ context.Context, _, _ string, _, _ int64) (ch.WhaleStatsWindow, error) {
	return ch.WhaleStatsWindow{}, nil
}

type stubResearcher struct {
	calls int
	fn    func(in ResearcherInput) (ResearcherOutput, error)
}

func (r *stubResearcher) Propose(_ context.Context, in ResearcherInput) (ResearcherOutput, error) {
	r.calls++
	return r.fn(in)
}

type stubReviewer struct {
	calls int
	fn    func(in ReviewerInput) (ReviewerOutput, error)
}

func (r *stubReviewer) Review(_ context.Context, in ReviewerInput) (ReviewerOutput, error) {
	r.calls++
	return r.fn(in)
}

type signingTransport struct {
	base   http.RoundTripper
	secret []byte
	now    time.Time
}

func (t signingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		b, err := io.ReadAll(req.Body)
		if err != nil {
			return nil, err
		}
		body = b
		req.Body = io.NopCloser(strings.NewReader(string(b)))
	}
	cloned := req.Clone(req.Context())
	hmacauth.SignRequest(cloned, t.secret, body, t.now)
	return t.base.RoundTrip(cloned)
}

func TestConfigClickHouseReadonlyUserEnforcement(t *testing.T) {
	t.Run("default user is echelon_research_ro", func(t *testing.T) {
		t.Setenv("CH_USER", "")
		t.Setenv("RESEARCH_CH_USER", "")
		cfg := DefaultConfig()
		if cfg.CHUser != RequiredClickHouseUser {
			t.Fatalf("expected %s, got %s", RequiredClickHouseUser, cfg.CHUser)
		}
		if err := cfg.Validate(); err != nil {
			t.Fatalf("expected valid default config, got %v", err)
		}
	})

	for _, badUser := range []string{"", "default", "admin", "root", "echelon_rw"} {
		t.Run("reject unsafe user "+badUser, func(t *testing.T) {
			t.Setenv("CH_USER", badUser)
			t.Setenv("RESEARCH_CH_USER", "")
			_, err := LoadConfigFromEnv()
			if !errors.Is(err, ErrUnsafeClickHouseUser) {
				t.Fatalf("expected ErrUnsafeClickHouseUser for %q, got %v", badUser, err)
			}
		})
	}

	t.Run("allow custom user only when explicitly enabled", func(t *testing.T) {
		cfg := DefaultConfig()
		cfg.CHUser = "test_reader"
		cfg.AllowCustomClickHouseUser = true
		if err := cfg.Validate(); err != nil {
			t.Fatalf("expected custom user allowed when flag enabled, got %v", err)
		}
	})

	t.Run("RESEARCH_CH_USER overrides CH_USER", func(t *testing.T) {
		t.Setenv("CH_USER", "default")
		t.Setenv("RESEARCH_CH_USER", RequiredClickHouseUser)
		cfg, err := LoadConfigFromEnv()
		if err != nil {
			t.Fatalf("expected valid config, got %v", err)
		}
		if cfg.CHUser != RequiredClickHouseUser {
			t.Fatalf("expected %s, got %s", RequiredClickHouseUser, cfg.CHUser)
		}
	})
}

func TestWriteWikiRoundSummarySecurityAndAtomicity(t *testing.T) {
	wikiRoot := t.TempDir()

	// 合法写入并校验无残留 tmp 文件。
	rel, err := WriteWikiRoundSummary(wikiRoot, "R-0123abcd_test", "# summary\n")
	if err != nil {
		t.Fatalf("unexpected wiki write error: %v", err)
	}
	if !strings.HasSuffix(rel, "experiments/R-0123abcd_test.md") {
		t.Fatalf("unexpected wiki path: %s", rel)
	}
	entries, err := os.ReadDir(filepath.Join(wikiRoot, "experiments"))
	if err != nil {
		t.Fatalf("read experiments dir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "R-0123abcd_test.md" {
		t.Fatalf("expected only target file without temp leftovers, got %v", entries)
	}

	// 路径遍历拒绝。
	for _, bad := range []string{"", "../escape", "a/b", `a\b`, "..", "round\x00bad"} {
		if _, badErr := WriteWikiRoundSummary(wikiRoot, bad, "x"); !errors.Is(badErr, ErrInvalidWikiPath) {
			t.Fatalf("expected ErrInvalidWikiPath for %q, got %v", bad, badErr)
		}
	}

	// 符号链接目标拒绝。
	outside := filepath.Join(t.TempDir(), "outside.md")
	os.WriteFile(outside, []byte("secret"), 0o600)
	symlinkTarget := filepath.Join(wikiRoot, "experiments", "symround.md")
	if symErr := os.Symlink(outside, symlinkTarget); symErr != nil {
		t.Fatalf("create symlink: %v", symErr)
	}
	if _, badErr := WriteWikiRoundSummary(wikiRoot, "symround", "overwrite"); !errors.Is(badErr, ErrInvalidWikiPath) {
		t.Fatalf("expected ErrInvalidWikiPath for symlink target, got %v", badErr)
	}
}

func TestOrchestratorPipelineAndBlindLock(t *testing.T) {
	ctx := context.Background()
	wikiRoot := t.TempDir()
	repo := newMemRepo()
	cfg := DefaultConfig()
	cfg.WikiRoot = wikiRoot
	cfg.MinScoreImprovement = 0.05

	blind := NewBlindLock()
	if err := blind.RegisterWindow(TimeWindow{
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "train",
		StartMs:        1000,
		EndMs:          2000,
	}); err != nil {
		t.Fatalf("register train window: %v", err)
	}

	// 盲测窗口重叠必须拒锁。
	overlapRound, err := repo.InsertExperimentRound(ctx, pg.InsertExperimentRoundParams{
		RoundCode:       "R-overlap",
		ExperimentType:  "koi_ruleset_oos",
		DatasetSplit:    "sealed_holdout",
		HoldoutConsumed: true,
		WindowStartMs:   1500,
		WindowEndMs:     2500,
		Hypothesis:      "overlap check",
	})
	if err != nil {
		t.Fatalf("insert overlap round: %v", err)
	}
	claimed, err := repo.ClaimExperimentRounds(ctx, "inst-1", 60, 1)
	if err != nil || len(claimed) != 1 {
		t.Fatalf("claim overlap round failed: len=%d err=%v", len(claimed), err)
	}
	orchOverlap := NewOrchestrator(OrchestratorConfig{
		Config:    cfg,
		Repo:      repo,
		BlindLock: blind,
	})
	if _, procErr := orchOverlap.ProcessClaimedRound(ctx, claimed[0]); !errors.Is(procErr, ErrBlindWindowOverlap) {
		t.Fatalf("expected ErrBlindWindowOverlap, got %v", procErr)
	}
	gotOverlap, _ := repo.GetExperimentRound(ctx, overlapRound.ID)
	if gotOverlap.Status != "invalidated" {
		t.Fatalf("expected overlap round invalidated, got %s", gotOverlap.Status)
	}

	// 正常多角色编排：revise 1 次后 pass -> 4 条 agent_runs -> Wiki 落盘 -> 生成 pending_review 提案。
	goodRound, err := repo.InsertExperimentRound(ctx, pg.InsertExperimentRoundParams{
		RoundCode:      "R-good-001",
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "validation",
		WindowStartMs:  3000,
		WindowEndMs:    4000,
		Hypothesis:     "filter low liquidity makers",
	})
	if err != nil {
		t.Fatalf("insert good round: %v", err)
	}
	claimedGood, err := repo.ClaimExperimentRounds(ctx, "inst-1", 60, 1)
	if err != nil || len(claimedGood) != 1 {
		t.Fatalf("claim good round failed: %v", err)
	}

	resStub := &stubResearcher{
		fn: func(in ResearcherInput) (ResearcherOutput, error) {
			score := 0.62
			if in.Attempt == 2 {
				score = 0.72
			}
			return ResearcherOutput{
				ModelName:            "gemini-research",
				TargetService:        "radar-worker",
				ProposalType:         "koi_ruleset_change",
				Title:                "Tighten anti-wash threshold",
				TargetArtifactDigest: strings.Repeat("a", 64),
				BaselineScore:        0.55,
				CandidateScore:       score,
				OverfitCheckPassed:   true,
				Summary:              "anonymized candidate summary",
				CostUSD:              decimal.NewFromFloat(0.0125),
				LatencyMs:            120,
			}, nil
		},
	}
	revStub := &stubReviewer{
		fn: func(in ReviewerInput) (ReviewerOutput, error) {
			if in.Attempt == 1 {
				return ReviewerOutput{
					ModelName: "gemini-reviewer",
					Verdict:   "revise",
					Reason:    "need stronger margin vs baseline",
					CostUSD:   decimal.NewFromFloat(0.005),
					LatencyMs: 80,
				}, nil
			}
			return ReviewerOutput{
				ModelName: "gemini-reviewer",
				Verdict:   "pass",
				Reason:    "checks passed",
				CostUSD:   decimal.NewFromFloat(0.005),
				LatencyMs: 75,
			}, nil
		},
	}
	orch := NewOrchestrator(OrchestratorConfig{
		Config:     cfg,
		Repo:       repo,
		Reader:     stubReader{intel: []ch.AnonymizedIntelRow{{ItemID: "i1", PublishedAtMs: 3200, EffectiveAvailableAtMs: 3250, EventCategory: "macro", SentimentScore: 0.2}}},
		BlindLock:  blind,
		Researcher: resStub,
		Reviewer:   revStub,
	})
	res, err := orch.ProcessClaimedRound(ctx, claimedGood[0])
	if err != nil {
		t.Fatalf("unexpected orchestrator error: %v", err)
	}
	if res.AgentRuns != 4 || !res.ReviewPass || res.ProposalID == "" {
		t.Fatalf("unexpected result: %+v", res)
	}
	runs, _ := repo.ListAgentRunsByRound(ctx, goodRound.ID)
	if len(runs) != 4 {
		t.Fatalf("expected 4 agent runs persisted, got %d", len(runs))
	}
	prop, _ := repo.GetProposal(ctx, res.ProposalID)
	if prop.Status != "pending_review" {
		t.Fatalf("expected pending_review proposal, got %s", prop.Status)
	}
	if _, statErr := os.Stat(filepath.Join(wikiRoot, "experiments", "R-good-001.md")); statErr != nil {
		t.Fatalf("expected wiki markdown persisted: %v", statErr)
	}

	// PIT 未来数据泄漏拦截测试。
	leakRound, _ := repo.InsertExperimentRound(ctx, pg.InsertExperimentRoundParams{
		RoundCode:      "R-leak-001",
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "validation",
		WindowStartMs:  5000,
		WindowEndMs:    6000,
		Hypothesis:     "leak test",
	})
	claimedLeak, _ := repo.ClaimExperimentRounds(ctx, "inst-1", 60, 1)
	orchLeak := NewOrchestrator(OrchestratorConfig{
		Config: cfg,
		Repo:   repo,
		Reader: stubReader{intel: []ch.AnonymizedIntelRow{{ItemID: "future", PublishedAtMs: 5900, EffectiveAvailableAtMs: 6500}}},
	})
	if _, leakErr := orchLeak.ProcessClaimedRound(ctx, claimedLeak[0]); !errors.Is(leakErr, ErrLeakageAuditFailed) {
		t.Fatalf("expected ErrLeakageAuditFailed, got %v", leakErr)
	}
	gotLeak, _ := repo.GetExperimentRound(ctx, leakRound.ID)
	if gotLeak.Status != "invalidated" || gotLeak.LeakageAuditPassed {
		t.Fatalf("expected leak round invalidated with audit=false, got %+v", gotLeak)
	}

	// 得分提升不足阈值时，不自动生成提案。
	smallDeltaRound, _ := repo.InsertExperimentRound(ctx, pg.InsertExperimentRoundParams{
		RoundCode:      "R-small-delta",
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "validation",
		WindowStartMs:  7000,
		WindowEndMs:    8000,
		Hypothesis:     "marginal change",
	})
	claimedSmall, _ := repo.ClaimExperimentRounds(ctx, "inst-1", 60, 1)
	orchSmall := NewOrchestrator(OrchestratorConfig{
		Config: cfg,
		Repo:   repo,
		Researcher: &stubResearcher{fn: func(_ ResearcherInput) (ResearcherOutput, error) {
			return ResearcherOutput{
				ModelName:            "gemini-research",
				TargetService:        "radar-worker",
				ProposalType:         "koi_ruleset_change",
				Title:                "Marginal tweak",
				TargetArtifactDigest: strings.Repeat("f", 64),
				BaselineScore:        0.60,
				CandidateScore:       0.61,
				OverfitCheckPassed:   true,
				Summary:              "too small",
			}, nil
		}},
		Reviewer: &stubReviewer{fn: func(_ ReviewerInput) (ReviewerOutput, error) {
			return ReviewerOutput{ModelName: "gemini-reviewer", Verdict: "pass", Reason: "ok"}, nil
		}},
	})
	smallRes, smallErr := orchSmall.ProcessClaimedRound(ctx, claimedSmall[0])
	if smallErr != nil || smallRes.ProposalID != "" || smallRes.Status != "completed" {
		t.Fatalf("expected completed without proposal on small delta, got res=%+v err=%v", smallRes, smallErr)
	}
	if smallRes.RoundID != smallDeltaRound.ID {
		t.Fatalf("round id mismatch")
	}

	// 盲测窗口不重叠允许 1 次，重复消耗必拒。
	if err := blind.RegisterWindow(TimeWindow{
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "sealed_holdout",
		StartMs:        9000,
		EndMs:          10000,
	}); err != nil {
		t.Fatalf("first non-overlapping holdout should succeed: %v", err)
	}
	if err := blind.RegisterWindow(TimeWindow{
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "sealed_holdout",
		StartMs:        9000,
		EndMs:          10000,
	}); !errors.Is(err, ErrHoldoutAlreadyConsumed) {
		t.Fatalf("expected ErrHoldoutAlreadyConsumed, got %v", err)
	}
}

func TestResearchInternalServiceRPCsAndHMAC(t *testing.T) {
	ctx := context.Background()
	repo := newMemRepo()
	secret := []byte("test-research-hmac-secret")
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

	var (
		webhookMu       sync.Mutex
		receivedPayloads []ReleaseTriggerPayload
		webhookSigValid  bool
	)
	webhookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		err := hmacauth.Verify(secret, r.Header.Get(hmacauth.HeaderTimestamp), r.Header.Get(hmacauth.HeaderSignature), r.Method, r.URL.Path, body, now, hmacauth.DefaultMaxSkew)
		var p ReleaseTriggerPayload
		_ = json.Unmarshal(body, &p)
		webhookMu.Lock()
		webhookSigValid = err == nil
		receivedPayloads = append(receivedPayloads, p)
		webhookMu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	defer webhookSrv.Close()

	cfg := DefaultConfig()
	cfg.HMACSecret = secret
	cfg.CIWebhookURL = webhookSrv.URL
	cfg.CIWebhookSecret = secret
	cfg.WikiRoot = t.TempDir()

	svc, err := NewService(cfg, repo, nil, nil,
		WithNowFunc(func() time.Time { return now }),
		WithReleaseDispatcher(NewWebhookDispatcher(cfg, nil, webhookSrv.Client(), func() time.Time { return now })),
	)
	if err != nil {
		t.Fatalf("new service: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /livez", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	if _, err = RegisterInternalRPC(mux, svc, secret, func() time.Time { return now }); err != nil {
		t.Fatalf("register internal rpc: %v", err)
	}
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// 探针与 metrics 免 HMAC。
	for _, probe := range []string{"/livez", "/readyz", "/health", "/metrics"} {
		resp, getErr := srv.Client().Get(srv.URL + probe)
		if getErr != nil {
			t.Fatalf("probe %s failed: %v", probe, getErr)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 on %s without hmac, got %d", probe, resp.StatusCode)
		}
	}

	// 未签名 RPC 必须被 401 拒绝。
	unsignedClient := internalpbconnect.NewResearchInternalServiceClient(srv.Client(), srv.URL)
	if _, uErr := unsignedClient.TriggerResearchRoundInternal(ctx, connect.NewRequest(&internalpb.TriggerResearchRoundInternalRequest{
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "train",
		TimeRange:      &common.TimeRange{StartMs: 1000, EndMs: 2000},
		Hypothesis:     "unsigned",
		Actor:          "admin",
		IdempotencyKey: "k-unsigned",
	})); uErr == nil {
		t.Fatalf("expected unsigned RPC call to fail")
	}

	signedHTTP := &http.Client{
		Transport: signingTransport{base: srv.Client().Transport, secret: secret, now: now},
	}
	if signedHTTP.Transport.(signingTransport).base == nil {
		signedHTTP.Transport = signingTransport{base: http.DefaultTransport, secret: secret, now: now}
	}
	client := internalpbconnect.NewResearchInternalServiceClient(signedHTTP, srv.URL)

	// 1. TriggerResearchRoundInternal + 幂等冲突。
	trigResp, err := client.TriggerResearchRoundInternal(ctx, connect.NewRequest(&internalpb.TriggerResearchRoundInternalRequest{
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "train",
		TimeRange:      &common.TimeRange{StartMs: 1000, EndMs: 2000},
		Hypothesis:     "baseline train",
		Actor:          "admin-1",
		IdempotencyKey: "idem-001",
	}))
	if err != nil {
		t.Fatalf("trigger round: %v", err)
	}
	if trigResp.Msg.GetRoundId() == "" || trigResp.Msg.GetReceipt() == nil {
		t.Fatalf("unexpected trigger response: %+v", trigResp.Msg)
	}
	if _, dupErr := client.TriggerResearchRoundInternal(ctx, connect.NewRequest(&internalpb.TriggerResearchRoundInternalRequest{
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "train",
		TimeRange:      &common.TimeRange{StartMs: 1000, EndMs: 2000},
		Hypothesis:     "dup",
		Actor:          "admin-1",
		IdempotencyKey: "idem-001",
	})); connect.CodeOf(dupErr) != connect.CodeAlreadyExists {
		t.Fatalf("expected CodeAlreadyExists for duplicate idempotency key, got %v", dupErr)
	}

	// 重叠盲测拒绝。
	if _, overlapErr := client.TriggerResearchRoundInternal(ctx, connect.NewRequest(&internalpb.TriggerResearchRoundInternalRequest{
		ExperimentType: "koi_ruleset_oos",
		DatasetSplit:   "sealed_holdout",
		TimeRange:      &common.TimeRange{StartMs: 1500, EndMs: 2500},
		Hypothesis:     "overlap holdout",
		Actor:          "admin-1",
		IdempotencyKey: "idem-overlap",
	})); connect.CodeOf(overlapErr) != connect.CodeFailedPrecondition {
		t.Fatalf("expected CodeFailedPrecondition for overlapping holdout, got %v", overlapErr)
	}

	// 准备提案。
	digest := strings.Repeat("b", 64)
	prop, err := repo.InsertProposal(ctx, pg.InsertProposalParams{
		RoundID:              trigResp.Msg.GetRoundId(),
		TargetService:        "radar-worker",
		ProposalType:         "koi_ruleset_change",
		Title:                "Candidate ruleset",
		TargetArtifactDigest: digest,
		GitBranch:            "research/prop-1-radar-worker",
		ReportMarkdown:       "report",
	})
	if err != nil {
		t.Fatalf("insert proposal: %v", err)
	}

	// 2. ApproveProposalRelease：expected_digest 不匹配必拒。
	if _, badDigestErr := client.ApproveProposalRelease(ctx, connect.NewRequest(&internalpb.ApproveProposalReleaseRequest{
		ProposalId:     prop.ID,
		ExpectedDigest: strings.Repeat("c", 64),
		Actor:          "admin-1",
		Comment:        "wrong digest",
	})); connect.CodeOf(badDigestErr) != connect.CodeFailedPrecondition {
		t.Fatalf("expected CodeFailedPrecondition on digest mismatch, got %v", badDigestErr)
	}

	// 匹配 digest -> releasing + 审计事件 + HMAC CI Webhook。
	appResp, err := client.ApproveProposalRelease(ctx, connect.NewRequest(&internalpb.ApproveProposalReleaseRequest{
		ProposalId:     prop.ID,
		ExpectedDigest: digest,
		Actor:          "admin-1",
		Comment:        "lgtm",
	}))
	if err != nil {
		t.Fatalf("approve proposal: %v", err)
	}
	if appResp.Msg.GetStatus() != "releasing" {
		t.Fatalf("expected releasing, got %s", appResp.Msg.GetStatus())
	}
	webhookMu.Lock()
	if len(receivedPayloads) != 1 || !webhookSigValid || receivedPayloads[0].EventType != "release" {
		webhookMu.Unlock()
		t.Fatalf("expected signed release webhook, got count=%d sigValid=%t", len(receivedPayloads), webhookSigValid)
	}
	webhookMu.Unlock()

	// 3. NotifyRolloutResult：部署成功 + 幂等重放。
	notifyResp, err := client.NotifyRolloutResult(ctx, connect.NewRequest(&internalpb.NotifyRolloutResultRequest{
		ProposalId:       prop.ID,
		Outcome:          "deployed",
		GitCommitSha:     strings.Repeat("1", 40),
		PrevCommitSha:    strings.Repeat("0", 40),
		DeployedImageTag: "radar-worker:sha-1111111",
	}))
	if err != nil || !notifyResp.Msg.GetAccepted() || notifyResp.Msg.GetStatus() != "deployed" {
		t.Fatalf("notify deployed failed: resp=%+v err=%v", notifyResp, err)
	}
	dupNotify, err := client.NotifyRolloutResult(ctx, connect.NewRequest(&internalpb.NotifyRolloutResultRequest{
		ProposalId:       prop.ID,
		Outcome:          "deployed",
		GitCommitSha:     strings.Repeat("1", 40),
		PrevCommitSha:    strings.Repeat("0", 40),
		DeployedImageTag: "radar-worker:sha-1111111",
	}))
	if err != nil || !dupNotify.Msg.GetAccepted() {
		t.Fatalf("idempotent notify failed: %v", err)
	}

	// 4. RollbackProposal：回滚并携带 prev_commit_sha。
	rbResp, err := client.RollbackProposal(ctx, connect.NewRequest(&internalpb.RollbackProposalRequest{
		ProposalId: prop.ID,
		Actor:      "admin-1",
		Reason:     "high latency",
	}))
	if err != nil {
		t.Fatalf("rollback proposal: %v", err)
	}
	if rbResp.Msg.GetStatus() != "rolled_back" || rbResp.Msg.GetTargetCommitSha() != strings.Repeat("0", 40) {
		t.Fatalf("unexpected rollback resp: %+v", rbResp.Msg)
	}

	evts, _ := repo.ListProposalEvents(ctx, prop.ID)
	if len(evts) < 4 {
		t.Fatalf("expected at least 4 audit events (approved/releasing/deployed/rolled_back), got %d", len(evts))
	}

	// 5. RejectProposalInternal：独立提案驳回。
	prop2, _ := repo.InsertProposal(ctx, pg.InsertProposalParams{
		RoundID:              trigResp.Msg.GetRoundId(),
		TargetService:        "decision-worker",
		ProposalType:         "decision_skills_change",
		Title:                "Reject candidate",
		TargetArtifactDigest: strings.Repeat("d", 64),
		GitBranch:            "research/prop-2-decision-worker",
		ReportMarkdown:       "report",
	})
	rejResp, err := client.RejectProposalInternal(ctx, connect.NewRequest(&internalpb.RejectProposalInternalRequest{
		ProposalId: prop2.ID,
		Actor:      "admin-2",
		Reason:     "insufficient sample",
	}))
	if err != nil || rejResp.Msg.GetStatus() != "rejected" {
		t.Fatalf("reject proposal failed: resp=%+v err=%v", rejResp, err)
	}

	// NotifyRolloutResult 记录 rolled_back 原因。
	prop3, _ := repo.InsertProposal(ctx, pg.InsertProposalParams{
		RoundID:              trigResp.Msg.GetRoundId(),
		TargetService:        "decision-worker",
		ProposalType:         "decision_skills_change",
		Title:                "Rollout fail candidate",
		TargetArtifactDigest: strings.Repeat("e", 64),
		GitBranch:            "research/prop-3-decision-worker",
		ReportMarkdown:       "report",
	})
	if _, err = client.ApproveProposalRelease(ctx, connect.NewRequest(&internalpb.ApproveProposalReleaseRequest{
		ProposalId:     prop3.ID,
		ExpectedDigest: strings.Repeat("e", 64),
		Actor:          "admin-1",
	})); err != nil {
		t.Fatalf("approve prop3: %v", err)
	}
	rbNotify, err := client.NotifyRolloutResult(ctx, connect.NewRequest(&internalpb.NotifyRolloutResultRequest{
		ProposalId:     prop3.ID,
		Outcome:        "rolled_back",
		PrevCommitSha:  strings.Repeat("2", 40),
		RollbackReason: "readyz timeout",
	}))
	if err != nil || rbNotify.Msg.GetStatus() != "rolled_back" {
		t.Fatalf("notify rolled_back failed: resp=%+v err=%v", rbNotify, err)
	}
	got3, _ := repo.GetProposal(ctx, prop3.ID)
	if got3.RollbackReason != "readyz timeout" {
		t.Fatalf("expected rollback reason recorded, got %q", got3.RollbackReason)
	}
}
