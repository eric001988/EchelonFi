package pg

import (
	"context"
	"fmt"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
	"github.com/shopspring/decimal"
)

// BacktestJob 为 backtest.jobs 的纯 Go 领域模型。
type BacktestJob struct {
	ID              string
	UserID          string
	IdempotencyKey  string
	Name            string
	Network         string
	DatasetSplit    string
	Status          string
	WindowStartMs   int64
	WindowEndMs     int64
	ConfigSnapshot  []byte
	ProgressPct     decimal.Decimal
	ProcessedEvents int64
	TotalEventsEst  *int64
	OwnerInstanceID string
	LeaseExpiresAt  *time.Time
	StateEpoch      int64
	ArtifactPath    string
	SummaryMetrics  []byte
	ErrorMessage    string
	StartedAt       *time.Time
	CompletedAt     *time.Time
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// BacktestJobCheckpoint 为 backtest.job_checkpoints 的纯 Go 领域模型。
type BacktestJobCheckpoint struct {
	JobID           string
	StateEpoch      int64
	CursorTimeMs    int64
	CursorSignalID  string
	ProcessedEvents int64
	PortfolioState  []byte
	MetricsAcc      []byte
	UpdatedAt       time.Time
}

// BacktestJobEvent 为 backtest.job_events 的纯 Go 领域模型。
type BacktestJobEvent struct {
	Seq         int64
	JobID       string
	EventType   string
	PayloadJSON []byte
	CreatedAt   time.Time
}

// ResearchExperimentRound 为 research.experiment_rounds 的纯 Go 领域模型。
type ResearchExperimentRound struct {
	ID                      string
	RoundCode               string
	ExperimentType          string
	DatasetSplit            string
	HoldoutConsumed         bool
	WindowStartMs           int64
	WindowEndMs             int64
	KoiRulesetHash          string
	AssemblerHash           string
	QuestionsHash           string
	SkillDigests            []byte
	GitCommitSha            string
	SizingFormulaParams     []byte
	Hypothesis              string
	Status                  string
	BlindBaselineMetrics    []byte
	CandidateMetrics        []byte
	DeltaVsBlind            []byte
	ErrorAttributionSummary []byte
	LeakageAuditPassed      bool
	LeakageAuditReport      []byte
	OverfitCheckPassed      bool
	ArtifactManifestPath    string
	WikiPagePath            string
	Conclusion              string
	OwnerInstanceID         string
	LeaseExpiresAt          *time.Time
	StateEpoch              int64
	StartedAt               *time.Time
	CompletedAt             *time.Time
	CreatedAt               time.Time
}

// ResearchAgentRun 为 research.agent_runs 的纯 Go 领域模型。
type ResearchAgentRun struct {
	ID             string
	RoundID        string
	AgentRole      string
	ModelName      string
	InputDigest    string
	OutputSummary  []byte
	Verdict        string
	TokenUsageJSON []byte
	CostUsd        decimal.Decimal
	LatencyMs      *float64
	CreatedAt      time.Time
}

// ResearchProposal 为 research.proposals 的纯 Go 领域模型。
type ResearchProposal struct {
	ID                     string
	RoundID                string
	TargetService          string
	ProposalType           string
	Title                  string
	Status                 string
	TargetArtifactDigest   string
	BaselineArtifactDigest string
	GitBranch              string
	PrURL                  string
	PrNumber               *int32
	GitCommitSha           string
	PrevCommitSha          string
	DeployedImageTag       string
	ReportMarkdown         string
	DiffSummary            []byte
	MetricsComparison      []byte
	ReviewedBy             string
	ReviewComment          string
	ReviewedAt             *time.Time
	DeployedAt             *time.Time
	RolledBackAt           *time.Time
	RollbackReason         string
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// ResearchProposalEvent 为 research.proposal_events 的纯 Go 领域模型。
type ResearchProposalEvent struct {
	Seq        int64
	ProposalID string
	FromStatus string
	ToStatus   string
	Actor      string
	DetailJSON []byte
	CreatedAt  time.Time
}

// InsertBacktestJobParams 创建回测任务参数。
type InsertBacktestJobParams struct {
	UserID         string
	IdempotencyKey string
	Name           string
	Network        string
	DatasetSplit   string
	WindowStartMs  int64
	WindowEndMs    int64
	ConfigSnapshot []byte
}

// UpdateBacktestJobProgressParams 更新回测任务进度参数。
type UpdateBacktestJobProgressParams struct {
	ID              string
	StateEpoch      int64
	ProgressPct     decimal.Decimal
	ProcessedEvents int64
	TotalEventsEst  *int64
}

// UpdateBacktestJobTerminalParams 更新回测任务终态参数。
type UpdateBacktestJobTerminalParams struct {
	ID             string
	StateEpoch     int64
	Status         string
	ArtifactPath   *string
	SummaryMetrics []byte
	ErrorMessage   *string
}

// UpsertBacktestCheckpointParams 更新回测检查点参数。
type UpsertBacktestCheckpointParams struct {
	JobID           string
	StateEpoch      int64
	CursorTimeMs    int64
	CursorSignalID  string
	ProcessedEvents int64
	PortfolioState  []byte
	MetricsAcc      []byte
}

// InsertExperimentRoundParams 创建实验轮次参数。
type InsertExperimentRoundParams struct {
	RoundCode           string
	ExperimentType      string
	DatasetSplit        string
	HoldoutConsumed     bool
	WindowStartMs       int64
	WindowEndMs         int64
	KoiRulesetHash      string
	AssemblerHash       string
	QuestionsHash       string
	SkillDigests        []byte
	GitCommitSha        string
	SizingFormulaParams []byte
	Hypothesis          string
}

// UpdateExperimentRoundResultParams 回写实验轮次结果参数。
type UpdateExperimentRoundResultParams struct {
	ID                      string
	StateEpoch              int64
	Status                  string
	LeakageAuditPassed      bool
	OverfitCheckPassed      bool
	BlindBaselineMetrics    []byte
	CandidateMetrics        []byte
	DeltaVsBlind            []byte
	ErrorAttributionSummary []byte
	LeakageAuditReport      []byte
	ArtifactManifestPath    *string
	WikiPagePath            *string
	Conclusion              *string
}

// InsertAgentRunParams 记录研究 Agent 调用参数。
type InsertAgentRunParams struct {
	RoundID        string
	AgentRole      string
	ModelName      string
	InputDigest    string
	OutputSummary  []byte
	Verdict        string
	TokenUsageJSON []byte
	CostUsd        decimal.Decimal
	LatencyMs      *float64
}

// InsertProposalParams 创建研究变更提案参数。
type InsertProposalParams struct {
	RoundID                string
	TargetService          string
	ProposalType           string
	Title                  string
	TargetArtifactDigest   string
	BaselineArtifactDigest string
	GitBranch              string
	PrURL                  string
	PrNumber               *int32
	GitCommitSha           string
	PrevCommitSha          string
	DeployedImageTag       string
	ReportMarkdown         string
	DiffSummary            []byte
	MetricsComparison      []byte
}

// AdvanceProposalStatusCASParams CAS 推进提案状态参数。
type AdvanceProposalStatusCASParams struct {
	ID               string
	ExpectedStatus   string
	TargetStatus     string
	ReviewedBy       *string
	ReviewComment    *string
	GitCommitSha     *string
	PrevCommitSha    *string
	DeployedImageTag *string
	RollbackReason   *string
}

// InsertBacktestJobOrGet 幂等创建回测任务（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertBacktestJobOrGet(ctx context.Context, arg InsertBacktestJobParams) (BacktestJob, error) {
	row, err := s.Queries(ctx).InsertBacktestJobOrGet(ctx, sqlcdb.InsertBacktestJobOrGetParams{
		UserID:         arg.UserID,
		IdempotencyKey: arg.IdempotencyKey,
		Name:           arg.Name,
		Network:        arg.Network,
		DatasetSplit:   arg.DatasetSplit,
		WindowStartMs:  arg.WindowStartMs,
		WindowEndMs:    arg.WindowEndMs,
		ConfigSnapshot: normalizeJSON(arg.ConfigSnapshot, "{}"),
	})
	if err != nil {
		return BacktestJob{}, fmt.Errorf("insert backtest job: %w", err)
	}
	return toBacktestJob(row), nil
}

// GetBacktestJob 按 UUID 获取回测任务（自动感知 txCtx）。
func (s *Store) GetBacktestJob(ctx context.Context, id string) (BacktestJob, error) {
	jid, err := parseRequiredUUID("backtest_job_id", id)
	if err != nil {
		return BacktestJob{}, err
	}
	row, err := s.Queries(ctx).GetBacktestJob(ctx, jid)
	if err != nil {
		return BacktestJob{}, fmt.Errorf("get backtest job: %w", err)
	}
	return toBacktestJob(row), nil
}

// GetBacktestJobByUserAndIdempotencyKey 按 (user_id, idempotency_key) 精确查询回测任务（自动感知 txCtx）。
func (s *Store) GetBacktestJobByUserAndIdempotencyKey(ctx context.Context, userID, idempotencyKey string) (BacktestJob, error) {
	row, err := s.Queries(ctx).GetBacktestJobByUserAndIdempotencyKey(ctx, sqlcdb.GetBacktestJobByUserAndIdempotencyKeyParams{
		UserID:         userID,
		IdempotencyKey: idempotencyKey,
	})
	if err != nil {
		return BacktestJob{}, fmt.Errorf("get backtest job by user and idempotency key: %w", err)
	}
	return toBacktestJob(row), nil
}

// ListBacktestJobsByUser 分页列出用户的回测任务（自动感知 txCtx）。
func (s *Store) ListBacktestJobsByUser(ctx context.Context, userID string, limit, offset int32) ([]BacktestJob, error) {
	rows, err := s.Queries(ctx).ListBacktestJobsByUser(ctx, sqlcdb.ListBacktestJobsByUserParams{
		UserID: userID,
		Limit:  limit,
		Offset: offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list backtest jobs by user: %w", err)
	}
	out := make([]BacktestJob, len(rows))
	for i := range rows {
		out[i] = toBacktestJob(rows[i])
	}
	return out, nil
}

// ClaimBacktestJobs 批量抢占可执行回测任务并递增 state_epoch（自动感知 txCtx）。
func (s *Store) ClaimBacktestJobs(ctx context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]BacktestJob, error) {
	rows, err := s.Queries(ctx).ClaimBacktestJobs(ctx, sqlcdb.ClaimBacktestJobsParams{
		OwnerInstanceID: OptionalText(ownerInstanceID),
		Column2:         leaseSecs,
		Limit:           limit,
	})
	if err != nil {
		return nil, fmt.Errorf("claim backtest jobs: %w", err)
	}
	out := make([]BacktestJob, len(rows))
	for i := range rows {
		out[i] = toBacktestJob(rows[i])
	}
	return out, nil
}

// RenewBacktestJobLease 续期回测任务执行租约（自动感知 txCtx）。
func (s *Store) RenewBacktestJobLease(ctx context.Context, id, ownerInstanceID string, stateEpoch int64, leaseSecs int32) (BacktestJob, error) {
	jid, err := parseRequiredUUID("backtest_job_id", id)
	if err != nil {
		return BacktestJob{}, err
	}
	row, err := s.Queries(ctx).RenewBacktestJobLease(ctx, sqlcdb.RenewBacktestJobLeaseParams{
		ID:              jid,
		OwnerInstanceID: OptionalText(ownerInstanceID),
		StateEpoch:      stateEpoch,
		Column4:         leaseSecs,
	})
	if err != nil {
		return BacktestJob{}, fmt.Errorf("renew backtest job lease: %w", err)
	}
	return toBacktestJob(row), nil
}

// ReleaseBacktestJobOnDrain 在进程优雅停机时释放任务租约（自动感知 txCtx）。
func (s *Store) ReleaseBacktestJobOnDrain(ctx context.Context, id, ownerInstanceID string, stateEpoch int64) error {
	jid, err := parseRequiredUUID("backtest_job_id", id)
	if err != nil {
		return err
	}
	if err := s.Queries(ctx).ReleaseBacktestJobOnDrain(ctx, sqlcdb.ReleaseBacktestJobOnDrainParams{
		ID:              jid,
		OwnerInstanceID: OptionalText(ownerInstanceID),
		StateEpoch:      stateEpoch,
	}); err != nil {
		return fmt.Errorf("release backtest job on drain: %w", err)
	}
	return nil
}

// UpdateBacktestJobProgress 按 state_epoch 栅栏更新回测任务进度（自动感知 txCtx）。
func (s *Store) UpdateBacktestJobProgress(ctx context.Context, arg UpdateBacktestJobProgressParams) (BacktestJob, error) {
	jid, err := parseRequiredUUID("backtest_job_id", arg.ID)
	if err != nil {
		return BacktestJob{}, err
	}
	row, err := s.Queries(ctx).UpdateBacktestJobProgress(ctx, sqlcdb.UpdateBacktestJobProgressParams{
		ID:              jid,
		StateEpoch:      arg.StateEpoch,
		ProgressPct:     arg.ProgressPct,
		ProcessedEvents: arg.ProcessedEvents,
		TotalEventsEst:  int8FromPtr(arg.TotalEventsEst),
	})
	if err != nil {
		return BacktestJob{}, fmt.Errorf("update backtest job progress: %w", err)
	}
	return toBacktestJob(row), nil
}

// UpdateBacktestJobTerminal 按 state_epoch 栅栏将回测任务推进至终态（自动感知 txCtx）。
func (s *Store) UpdateBacktestJobTerminal(ctx context.Context, arg UpdateBacktestJobTerminalParams) (BacktestJob, error) {
	jid, err := parseRequiredUUID("backtest_job_id", arg.ID)
	if err != nil {
		return BacktestJob{}, err
	}
	row, err := s.Queries(ctx).UpdateBacktestJobTerminal(ctx, sqlcdb.UpdateBacktestJobTerminalParams{
		ID:             jid,
		StateEpoch:     arg.StateEpoch,
		Status:         arg.Status,
		ArtifactPath:   textFromPtr(arg.ArtifactPath),
		SummaryMetrics: arg.SummaryMetrics,
		ErrorMessage:   textFromPtr(arg.ErrorMessage),
	})
	if err != nil {
		return BacktestJob{}, fmt.Errorf("update backtest job terminal: %w", err)
	}
	return toBacktestJob(row), nil
}

// UpsertBacktestCheckpoint 幂等更新回测断点（仅允许 >= 已有 state_epoch）（自动感知 txCtx）。
func (s *Store) UpsertBacktestCheckpoint(ctx context.Context, arg UpsertBacktestCheckpointParams) (BacktestJobCheckpoint, error) {
	jid, err := parseRequiredUUID("backtest_job_id", arg.JobID)
	if err != nil {
		return BacktestJobCheckpoint{}, err
	}
	row, err := s.Queries(ctx).UpsertBacktestCheckpoint(ctx, sqlcdb.UpsertBacktestCheckpointParams{
		JobID:           jid,
		StateEpoch:      arg.StateEpoch,
		CursorTimeMs:    arg.CursorTimeMs,
		CursorSignalID:  arg.CursorSignalID,
		ProcessedEvents: arg.ProcessedEvents,
		PortfolioState:  normalizeJSON(arg.PortfolioState, "{}"),
		MetricsAcc:      normalizeJSON(arg.MetricsAcc, "{}"),
	})
	if err != nil {
		return BacktestJobCheckpoint{}, fmt.Errorf("upsert backtest checkpoint: %w", err)
	}
	return toBacktestJobCheckpoint(row), nil
}

// GetBacktestCheckpoint 读取回测任务最新断点（自动感知 txCtx）。
func (s *Store) GetBacktestCheckpoint(ctx context.Context, jobID string) (BacktestJobCheckpoint, error) {
	jid, err := parseRequiredUUID("backtest_job_id", jobID)
	if err != nil {
		return BacktestJobCheckpoint{}, err
	}
	row, err := s.Queries(ctx).GetBacktestCheckpoint(ctx, jid)
	if err != nil {
		return BacktestJobCheckpoint{}, fmt.Errorf("get backtest checkpoint: %w", err)
	}
	return toBacktestJobCheckpoint(row), nil
}

// InsertBacktestJobEvent 追加回测任务事件日志（自动感知 txCtx）。
func (s *Store) InsertBacktestJobEvent(ctx context.Context, jobID, eventType string, payloadJSON []byte) (BacktestJobEvent, error) {
	jid, err := parseRequiredUUID("backtest_job_id", jobID)
	if err != nil {
		return BacktestJobEvent{}, err
	}
	row, err := s.Queries(ctx).InsertBacktestJobEvent(ctx, sqlcdb.InsertBacktestJobEventParams{
		JobID:       jid,
		EventType:   eventType,
		PayloadJson: normalizeJSON(payloadJSON, "{}"),
	})
	if err != nil {
		return BacktestJobEvent{}, fmt.Errorf("insert backtest job event: %w", err)
	}
	return toBacktestJobEvent(row), nil
}

// ListBacktestJobEventsAfter 增量拉取回测任务事件流（seq > afterSeq）（自动感知 txCtx）。
func (s *Store) ListBacktestJobEventsAfter(ctx context.Context, jobID string, afterSeq int64, limit int32) ([]BacktestJobEvent, error) {
	jid, err := parseRequiredUUID("backtest_job_id", jobID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListBacktestJobEventsAfter(ctx, sqlcdb.ListBacktestJobEventsAfterParams{
		JobID: jid,
		Seq:   afterSeq,
		Limit: limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list backtest job events after: %w", err)
	}
	out := make([]BacktestJobEvent, len(rows))
	for i := range rows {
		out[i] = toBacktestJobEvent(rows[i])
	}
	return out, nil
}

// GetBacktestTradeEventBySignalID 按 job_id 与 signal_id 查询单笔模拟交易事件（含 prompt_text / raw_response）（自动感知 txCtx）。
func (s *Store) GetBacktestTradeEventBySignalID(ctx context.Context, jobID, signalID string) (BacktestJobEvent, error) {
	jid, err := parseRequiredUUID("backtest_job_id", jobID)
	if err != nil {
		return BacktestJobEvent{}, err
	}
	row, err := s.Queries(ctx).GetBacktestTradeEventBySignalID(ctx, sqlcdb.GetBacktestTradeEventBySignalIDParams{
		JobID:    jid,
		SignalID: signalID,
	})
	if err != nil {
		return BacktestJobEvent{}, fmt.Errorf("get backtest trade event by signal id: %w", err)
	}
	return toBacktestJobEvent(row), nil
}

// InsertExperimentRound 创建研究实验轮次（自动感知 txCtx）。
func (s *Store) InsertExperimentRound(ctx context.Context, arg InsertExperimentRoundParams) (ResearchExperimentRound, error) {
	row, err := s.Queries(ctx).InsertExperimentRound(ctx, sqlcdb.InsertExperimentRoundParams{
		RoundCode:           arg.RoundCode,
		ExperimentType:      arg.ExperimentType,
		DatasetSplit:        arg.DatasetSplit,
		HoldoutConsumed:     arg.HoldoutConsumed,
		WindowStartMs:       arg.WindowStartMs,
		WindowEndMs:         arg.WindowEndMs,
		SkillDigests:        normalizeJSON(arg.SkillDigests, "[]"),
		SizingFormulaParams: normalizeJSON(arg.SizingFormulaParams, "{}"),
		Hypothesis:          arg.Hypothesis,
		KoiRulesetHash:      OptionalText(arg.KoiRulesetHash),
		AssemblerHash:       OptionalText(arg.AssemblerHash),
		QuestionsHash:       OptionalText(arg.QuestionsHash),
		GitCommitSha:        OptionalText(arg.GitCommitSha),
	})
	if err != nil {
		return ResearchExperimentRound{}, fmt.Errorf("insert experiment round: %w", err)
	}
	return toResearchExperimentRound(row), nil
}

// GetExperimentRound 按 UUID 获取研究实验轮次（自动感知 txCtx）。
func (s *Store) GetExperimentRound(ctx context.Context, id string) (ResearchExperimentRound, error) {
	rid, err := parseRequiredUUID("round_id", id)
	if err != nil {
		return ResearchExperimentRound{}, err
	}
	row, err := s.Queries(ctx).GetExperimentRound(ctx, rid)
	if err != nil {
		return ResearchExperimentRound{}, fmt.Errorf("get experiment round: %w", err)
	}
	return toResearchExperimentRound(row), nil
}

// ListExperimentRounds 按可选 status 与 experimentType 分页列出实验轮次（自动感知 txCtx）。
func (s *Store) ListExperimentRounds(ctx context.Context, status, experimentType string, limit, offset int32) ([]ResearchExperimentRound, error) {
	rows, err := s.Queries(ctx).ListExperimentRounds(ctx, sqlcdb.ListExperimentRoundsParams{
		Column1: status,
		Column2: experimentType,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list experiment rounds: %w", err)
	}
	out := make([]ResearchExperimentRound, len(rows))
	for i := range rows {
		out[i] = toResearchExperimentRound(rows[i])
	}
	return out, nil
}

// ExperimentRoundWindow 描述用于盲测锁启动回填的历史实验窗口。
type ExperimentRoundWindow struct {
	ExperimentType  string
	DatasetSplit    string
	WindowStartMs   int64
	WindowEndMs     int64
	HoldoutConsumed bool
}

// ListExperimentRoundWindows 列出全部历史实验窗口，供 BlindLock 启动恢复（自动感知 txCtx）。
func (s *Store) ListExperimentRoundWindows(ctx context.Context) ([]ExperimentRoundWindow, error) {
	rows, err := s.Queries(ctx).ListExperimentRoundWindows(ctx)
	if err != nil {
		return nil, fmt.Errorf("list experiment round windows: %w", err)
	}
	out := make([]ExperimentRoundWindow, len(rows))
	for i := range rows {
		out[i] = ExperimentRoundWindow{
			ExperimentType:  rows[i].ExperimentType,
			DatasetSplit:    rows[i].DatasetSplit,
			WindowStartMs:   rows[i].WindowStartMs,
			WindowEndMs:     rows[i].WindowEndMs,
			HoldoutConsumed: rows[i].HoldoutConsumed,
		}
	}
	return out, nil
}

// ClaimExperimentRounds 批量抢占可执行实验轮次（自动感知 txCtx）。
func (s *Store) ClaimExperimentRounds(ctx context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]ResearchExperimentRound, error) {
	rows, err := s.Queries(ctx).ClaimExperimentRounds(ctx, sqlcdb.ClaimExperimentRoundsParams{
		OwnerInstanceID: OptionalText(ownerInstanceID),
		Column2:         leaseSecs,
		Limit:           limit,
	})
	if err != nil {
		return nil, fmt.Errorf("claim experiment rounds: %w", err)
	}
	out := make([]ResearchExperimentRound, len(rows))
	for i := range rows {
		out[i] = toResearchExperimentRound(rows[i])
	}
	return out, nil
}

// UpdateExperimentRoundResult 按 state_epoch 栅栏回写实验结果（自动感知 txCtx）。
func (s *Store) UpdateExperimentRoundResult(ctx context.Context, arg UpdateExperimentRoundResultParams) (ResearchExperimentRound, error) {
	rid, err := parseRequiredUUID("round_id", arg.ID)
	if err != nil {
		return ResearchExperimentRound{}, err
	}
	row, err := s.Queries(ctx).UpdateExperimentRoundResult(ctx, sqlcdb.UpdateExperimentRoundResultParams{
		ID:                      rid,
		StateEpoch:              arg.StateEpoch,
		Status:                  arg.Status,
		LeakageAuditPassed:      arg.LeakageAuditPassed,
		OverfitCheckPassed:      arg.OverfitCheckPassed,
		BlindBaselineMetrics:    arg.BlindBaselineMetrics,
		CandidateMetrics:        arg.CandidateMetrics,
		DeltaVsBlind:            arg.DeltaVsBlind,
		ErrorAttributionSummary: arg.ErrorAttributionSummary,
		LeakageAuditReport:      arg.LeakageAuditReport,
		ArtifactManifestPath:    textFromPtr(arg.ArtifactManifestPath),
		WikiPagePath:            textFromPtr(arg.WikiPagePath),
		Conclusion:              textFromPtr(arg.Conclusion),
	})
	if err != nil {
		return ResearchExperimentRound{}, fmt.Errorf("update experiment round result: %w", err)
	}
	return toResearchExperimentRound(row), nil
}

// InsertAgentRun 记录研究 Agent 单次运行成本与裁决（自动感知 txCtx）。
func (s *Store) InsertAgentRun(ctx context.Context, arg InsertAgentRunParams) (ResearchAgentRun, error) {
	rid, err := parseRequiredUUID("round_id", arg.RoundID)
	if err != nil {
		return ResearchAgentRun{}, err
	}
	row, err := s.Queries(ctx).InsertAgentRun(ctx, sqlcdb.InsertAgentRunParams{
		RoundID:        rid,
		AgentRole:      arg.AgentRole,
		ModelName:      arg.ModelName,
		InputDigest:    arg.InputDigest,
		TokenUsageJson: normalizeJSON(arg.TokenUsageJSON, "{}"),
		CostUsd:        arg.CostUsd,
		OutputSummary:  normalizeJSON(arg.OutputSummary, "{}"),
		Verdict:        OptionalText(arg.Verdict),
		LatencyMs:      float8FromPtr(arg.LatencyMs),
	})
	if err != nil {
		return ResearchAgentRun{}, fmt.Errorf("insert agent run: %w", err)
	}
	return toResearchAgentRun(row), nil
}

// ListAgentRunsByRound 按轮次列出全部 Agent 运行记录（自动感知 txCtx）。
func (s *Store) ListAgentRunsByRound(ctx context.Context, roundID string) ([]ResearchAgentRun, error) {
	rid, err := parseRequiredUUID("round_id", roundID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListAgentRunsByRound(ctx, rid)
	if err != nil {
		return nil, fmt.Errorf("list agent runs by round: %w", err)
	}
	out := make([]ResearchAgentRun, len(rows))
	for i := range rows {
		out[i] = toResearchAgentRun(rows[i])
	}
	return out, nil
}

// InsertProposal 创建待审批研究变更提案（自动感知 txCtx）。
func (s *Store) InsertProposal(ctx context.Context, arg InsertProposalParams) (ResearchProposal, error) {
	rid, err := parseRequiredUUID("round_id", arg.RoundID)
	if err != nil {
		return ResearchProposal{}, err
	}
	row, err := s.Queries(ctx).InsertProposal(ctx, sqlcdb.InsertProposalParams{
		RoundID:                rid,
		TargetService:          arg.TargetService,
		ProposalType:           arg.ProposalType,
		Title:                  arg.Title,
		TargetArtifactDigest:   arg.TargetArtifactDigest,
		GitBranch:              arg.GitBranch,
		ReportMarkdown:         arg.ReportMarkdown,
		DiffSummary:            normalizeJSON(arg.DiffSummary, "{}"),
		MetricsComparison:      normalizeJSON(arg.MetricsComparison, "{}"),
		BaselineArtifactDigest: OptionalText(arg.BaselineArtifactDigest),
		PrUrl:                  OptionalText(arg.PrURL),
		PrNumber:               int4FromPtr(arg.PrNumber),
		GitCommitSha:           OptionalText(arg.GitCommitSha),
		PrevCommitSha:          OptionalText(arg.PrevCommitSha),
		DeployedImageTag:       OptionalText(arg.DeployedImageTag),
	})
	if err != nil {
		return ResearchProposal{}, fmt.Errorf("insert proposal: %w", err)
	}
	return toResearchProposal(row), nil
}

// GetProposal 按 UUID 获取研究变更提案（自动感知 txCtx）。
func (s *Store) GetProposal(ctx context.Context, id string) (ResearchProposal, error) {
	pid, err := parseRequiredUUID("proposal_id", id)
	if err != nil {
		return ResearchProposal{}, err
	}
	row, err := s.Queries(ctx).GetProposal(ctx, pid)
	if err != nil {
		return ResearchProposal{}, fmt.Errorf("get proposal: %w", err)
	}
	return toResearchProposal(row), nil
}

// ListProposalsByStatus 按可选状态分页列出研究变更提案（自动感知 txCtx）。
func (s *Store) ListProposalsByStatus(ctx context.Context, status string, limit, offset int32) ([]ResearchProposal, error) {
	rows, err := s.Queries(ctx).ListProposalsByStatus(ctx, sqlcdb.ListProposalsByStatusParams{
		Column1: status,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list proposals by status: %w", err)
	}
	out := make([]ResearchProposal, len(rows))
	for i := range rows {
		out[i] = toResearchProposal(rows[i])
	}
	return out, nil
}

// AdvanceProposalStatusCAS CAS 推进提案状态（自动感知 txCtx）。
func (s *Store) AdvanceProposalStatusCAS(ctx context.Context, arg AdvanceProposalStatusCASParams) (ResearchProposal, error) {
	pid, err := parseRequiredUUID("proposal_id", arg.ID)
	if err != nil {
		return ResearchProposal{}, err
	}
	row, err := s.Queries(ctx).AdvanceProposalStatusCAS(ctx, sqlcdb.AdvanceProposalStatusCASParams{
		ID:               pid,
		Status:           arg.ExpectedStatus,
		Status_2:         arg.TargetStatus,
		ReviewedBy:       textFromPtr(arg.ReviewedBy),
		ReviewComment:    textFromPtr(arg.ReviewComment),
		GitCommitSha:     textFromPtr(arg.GitCommitSha),
		PrevCommitSha:    textFromPtr(arg.PrevCommitSha),
		DeployedImageTag: textFromPtr(arg.DeployedImageTag),
		RollbackReason:   textFromPtr(arg.RollbackReason),
	})
	if err != nil {
		return ResearchProposal{}, fmt.Errorf("advance proposal status cas: %w", err)
	}
	return toResearchProposal(row), nil
}

// InsertProposalEvent 追加提案状态机审计事件（自动感知 txCtx）。
func (s *Store) InsertProposalEvent(ctx context.Context, proposalID, fromStatus, toStatus, actor string, detailJSON []byte) (ResearchProposalEvent, error) {
	pid, err := parseRequiredUUID("proposal_id", proposalID)
	if err != nil {
		return ResearchProposalEvent{}, err
	}
	row, err := s.Queries(ctx).InsertProposalEvent(ctx, sqlcdb.InsertProposalEventParams{
		ProposalID: pid,
		FromStatus: OptionalText(fromStatus),
		ToStatus:   toStatus,
		Actor:      actor,
		DetailJson: normalizeJSON(detailJSON, "{}"),
	})
	if err != nil {
		return ResearchProposalEvent{}, fmt.Errorf("insert proposal event: %w", err)
	}
	return toResearchProposalEvent(row), nil
}

// ListProposalEvents 列出提案全部状态变更事件（自动感知 txCtx）。
func (s *Store) ListProposalEvents(ctx context.Context, proposalID string) ([]ResearchProposalEvent, error) {
	pid, err := parseRequiredUUID("proposal_id", proposalID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries(ctx).ListProposalEvents(ctx, pid)
	if err != nil {
		return nil, fmt.Errorf("list proposal events: %w", err)
	}
	out := make([]ResearchProposalEvent, len(rows))
	for i := range rows {
		out[i] = toResearchProposalEvent(rows[i])
	}
	return out, nil
}

func toBacktestJob(r sqlcdb.BacktestJob) BacktestJob {
	return BacktestJob{
		ID:              uuidPtrToString(r.ID),
		UserID:          r.UserID,
		IdempotencyKey:  r.IdempotencyKey,
		Name:            r.Name,
		Network:         r.Network,
		DatasetSplit:    r.DatasetSplit,
		Status:          r.Status,
		WindowStartMs:   r.WindowStartMs,
		WindowEndMs:     r.WindowEndMs,
		ConfigSnapshot:  cloneBytes(r.ConfigSnapshot),
		ProgressPct:     r.ProgressPct,
		ProcessedEvents: r.ProcessedEvents,
		TotalEventsEst:  int8ToPtr(r.TotalEventsEst),
		OwnerInstanceID: textToString(r.OwnerInstanceID),
		LeaseExpiresAt:  timeToPtr(r.LeaseExpiresAt),
		StateEpoch:      r.StateEpoch,
		ArtifactPath:    textToString(r.ArtifactPath),
		SummaryMetrics:  cloneBytes(r.SummaryMetrics),
		ErrorMessage:    textToString(r.ErrorMessage),
		StartedAt:       timeToPtr(r.StartedAt),
		CompletedAt:     timeToPtr(r.CompletedAt),
		CreatedAt:       timeToTime(r.CreatedAt),
		UpdatedAt:       timeToTime(r.UpdatedAt),
	}
}

func toBacktestJobCheckpoint(r sqlcdb.BacktestJobCheckpoint) BacktestJobCheckpoint {
	return BacktestJobCheckpoint{
		JobID:           uuidPtrToString(r.JobID),
		StateEpoch:      r.StateEpoch,
		CursorTimeMs:    r.CursorTimeMs,
		CursorSignalID:  r.CursorSignalID,
		ProcessedEvents: r.ProcessedEvents,
		PortfolioState:  cloneBytes(r.PortfolioState),
		MetricsAcc:      cloneBytes(r.MetricsAcc),
		UpdatedAt:       timeToTime(r.UpdatedAt),
	}
}

func toBacktestJobEvent(r sqlcdb.BacktestJobEvent) BacktestJobEvent {
	return BacktestJobEvent{
		Seq:         r.Seq,
		JobID:       uuidPtrToString(r.JobID),
		EventType:   r.EventType,
		PayloadJSON: cloneBytes(r.PayloadJson),
		CreatedAt:   timeToTime(r.CreatedAt),
	}
}

func toResearchExperimentRound(r sqlcdb.ResearchExperimentRound) ResearchExperimentRound {
	return ResearchExperimentRound{
		ID:                      uuidPtrToString(r.ID),
		RoundCode:               r.RoundCode,
		ExperimentType:          r.ExperimentType,
		DatasetSplit:            r.DatasetSplit,
		HoldoutConsumed:         r.HoldoutConsumed,
		WindowStartMs:           r.WindowStartMs,
		WindowEndMs:             r.WindowEndMs,
		KoiRulesetHash:          textToString(r.KoiRulesetHash),
		AssemblerHash:           textToString(r.AssemblerHash),
		QuestionsHash:           textToString(r.QuestionsHash),
		SkillDigests:            cloneBytes(r.SkillDigests),
		GitCommitSha:            textToString(r.GitCommitSha),
		SizingFormulaParams:     cloneBytes(r.SizingFormulaParams),
		Hypothesis:              r.Hypothesis,
		Status:                  r.Status,
		BlindBaselineMetrics:    cloneBytes(r.BlindBaselineMetrics),
		CandidateMetrics:        cloneBytes(r.CandidateMetrics),
		DeltaVsBlind:            cloneBytes(r.DeltaVsBlind),
		ErrorAttributionSummary: cloneBytes(r.ErrorAttributionSummary),
		LeakageAuditPassed:      r.LeakageAuditPassed,
		LeakageAuditReport:      cloneBytes(r.LeakageAuditReport),
		OverfitCheckPassed:      r.OverfitCheckPassed,
		ArtifactManifestPath:    textToString(r.ArtifactManifestPath),
		WikiPagePath:            textToString(r.WikiPagePath),
		Conclusion:              textToString(r.Conclusion),
		OwnerInstanceID:         textToString(r.OwnerInstanceID),
		LeaseExpiresAt:          timeToPtr(r.LeaseExpiresAt),
		StateEpoch:              r.StateEpoch,
		StartedAt:               timeToPtr(r.StartedAt),
		CompletedAt:             timeToPtr(r.CompletedAt),
		CreatedAt:               timeToTime(r.CreatedAt),
	}
}

func toResearchAgentRun(r sqlcdb.ResearchAgentRun) ResearchAgentRun {
	return ResearchAgentRun{
		ID:             uuidPtrToString(r.ID),
		RoundID:        uuidPtrToString(r.RoundID),
		AgentRole:      r.AgentRole,
		ModelName:      r.ModelName,
		InputDigest:    r.InputDigest,
		OutputSummary:  cloneBytes(r.OutputSummary),
		Verdict:        textToString(r.Verdict),
		TokenUsageJSON: cloneBytes(r.TokenUsageJson),
		CostUsd:        r.CostUsd,
		LatencyMs:      float8ToPtr(r.LatencyMs),
		CreatedAt:      timeToTime(r.CreatedAt),
	}
}

func toResearchProposal(r sqlcdb.ResearchProposal) ResearchProposal {
	return ResearchProposal{
		ID:                     uuidPtrToString(r.ID),
		RoundID:                uuidPtrToString(r.RoundID),
		TargetService:          r.TargetService,
		ProposalType:           r.ProposalType,
		Title:                  r.Title,
		Status:                 r.Status,
		TargetArtifactDigest:   r.TargetArtifactDigest,
		BaselineArtifactDigest: textToString(r.BaselineArtifactDigest),
		GitBranch:              r.GitBranch,
		PrURL:                  textToString(r.PrUrl),
		PrNumber:               int4ToPtr(r.PrNumber),
		GitCommitSha:           textToString(r.GitCommitSha),
		PrevCommitSha:          textToString(r.PrevCommitSha),
		DeployedImageTag:       textToString(r.DeployedImageTag),
		ReportMarkdown:         r.ReportMarkdown,
		DiffSummary:            cloneBytes(r.DiffSummary),
		MetricsComparison:      cloneBytes(r.MetricsComparison),
		ReviewedBy:             textToString(r.ReviewedBy),
		ReviewComment:          textToString(r.ReviewComment),
		ReviewedAt:             timeToPtr(r.ReviewedAt),
		DeployedAt:             timeToPtr(r.DeployedAt),
		RolledBackAt:           timeToPtr(r.RolledBackAt),
		RollbackReason:         textToString(r.RollbackReason),
		CreatedAt:              timeToTime(r.CreatedAt),
		UpdatedAt:              timeToTime(r.UpdatedAt),
	}
}

func toResearchProposalEvent(r sqlcdb.ResearchProposalEvent) ResearchProposalEvent {
	return ResearchProposalEvent{
		Seq:        r.Seq,
		ProposalID: uuidPtrToString(r.ProposalID),
		FromStatus: textToString(r.FromStatus),
		ToStatus:   r.ToStatus,
		Actor:      r.Actor,
		DetailJSON: cloneBytes(r.DetailJson),
		CreatedAt:  timeToTime(r.CreatedAt),
	}
}
