package ai_research

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"buf.build/go/protovalidate"
	"connectrpc.com/connect"
	"github.com/google/uuid"

	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/hmacauth"
)

var (
	// ErrDigestMismatch 表示审批请求携带的 expected_digest 与提案实际 target_artifact_digest 不一致。
	ErrDigestMismatch = errors.New("proposal expected_digest mismatch")

	// ErrInvalidStatusTransition 表示提案当前状态不允许执行目标迁移。
	ErrInvalidStatusTransition = errors.New("invalid proposal status transition")
)

var _ internalpbconnect.ResearchInternalServiceHandler = (*Service)(nil)

// Run 保留历史兼容签名，启动 ai-research-service 调度循环并在 ctx 取消时优雅退出。
func Run(ctx context.Context, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	logger.Info("service worker started", slog.String("service", ServiceName))
	<-ctx.Done()
	logger.Info("service worker drained", slog.String("service", ServiceName))
	return nil
}

// ServiceOption 为 NewService 可选注入项。
type ServiceOption func(*Service)

// WithReleaseDispatcher 注入自定义发布通知器（CI Webhook / MQ 事件）。
func WithReleaseDispatcher(d ReleaseDispatcher) ServiceOption {
	return func(s *Service) {
		s.dispatcher = d
	}
}

// WithNowFunc 注入自定义时钟（便于确定性单测）。
func WithNowFunc(fn func() time.Time) ServiceOption {
	return func(s *Service) {
		if fn != nil {
			s.now = fn
		}
	}
}

// Service 实现 ResearchInternalService 全部 5 个 HMAC 内部 RPC。
type Service struct {
	cfg        Config
	repo       Repository
	orch       *Orchestrator
	dispatcher ReleaseDispatcher
	validator  protovalidate.Validator
	log        *slog.Logger
	now        func() time.Time
}

// NewService 构造 AI 研究服务实例并强制校验配置安全性（含 CH 只读账号约束）。
func NewService(cfg Config, repo Repository, orch *Orchestrator, logger *slog.Logger, opts ...ServiceOption) (*Service, error) {
	cfg = cfg.withDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	validator, err := protovalidate.New()
	if err != nil {
		return nil, fmt.Errorf("init protovalidate validator: %w", err)
	}
	if logger == nil {
		logger = slog.Default()
	}
	if orch == nil {
		orch = NewOrchestrator(OrchestratorConfig{
			Config: cfg,
			Repo:   repo,
			Logger: logger,
		})
	}
	svc := &Service{
		cfg:        cfg,
		repo:       repo,
		orch:       orch,
		dispatcher: NewWebhookDispatcher(cfg, nil, nil, time.Now),
		validator:  validator,
		log:        logger,
		now:        time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(svc)
		}
	}
	return svc, nil
}

// RegisterInternalRPC 在给定 ServeMux 上挂载受 hmacauth.Middleware 保护的 ResearchInternalService 路由。
// 注意：/livez /readyz /health /metrics 须由外层 mux 独立注册，不套用本 HMAC 中间件。
func RegisterInternalRPC(mux *http.ServeMux, svc *Service, hmacSecret []byte, nowFn func() time.Time) (string, error) {
	if svc == nil {
		return "", errors.New("research service is required")
	}
	if len(hmacSecret) == 0 {
		return "", ErrMissingHMACSecret
	}
	path, handler := internalpbconnect.NewResearchInternalServiceHandler(svc)
	protected := hmacauth.Middleware(hmacSecret, nowFn, hmacauth.DefaultMaxSkew, handler)
	mux.Handle(path, protected)
	return path, nil
}

// RunService 运行 AI 研究服务后台实验轮次轮询调度循环，直至 ctx 取消。
// 若未配置 Researcher 或 Reviewer Agent，则优雅停用自动认领，避免空转将待办轮次刷成 failed。
func RunService(ctx context.Context, cfg Config, svc *Service, logger *slog.Logger) error {
	cfg = cfg.withDefaults()
	if logger == nil {
		logger = slog.Default()
	}
	if svc == nil || svc.orch == nil || svc.repo == nil || !svc.orch.AgentsConfigured() {
		logger.Info("research auto-claim paused: researcher or reviewer agent not configured",
			slog.String("ch_user", cfg.CHUser),
		)
		<-ctx.Done()
		logger.Info("service worker drained")
		return nil
	}
	logger.Info("service worker started",
		slog.String("ch_user", cfg.CHUser),
		slog.Duration("poll_interval", cfg.PollInterval),
	)

	ticker := time.NewTicker(cfg.PollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			logger.Info("service worker drained")
			return nil
		case <-ticker.C:
			results, err := svc.orch.RunOnce(ctx)
			if err != nil {
				if ctx.Err() != nil {
					logger.Info("service worker drained")
					return nil
				}
				logger.Warn("research poll cycle failed", slog.String("error", err.Error()))
				continue
			}
			for _, r := range results {
				logger.Info("research round processed",
					slog.String("round_id", r.RoundID),
					slog.String("round_code", r.RoundCode),
					slog.String("status", r.Status),
					slog.Int("agent_runs", r.AgentRuns),
					slog.Bool("review_pass", r.ReviewPass),
					slog.String("proposal_id", r.ProposalID),
				)
			}
		}
	}
}

// TriggerResearchRoundInternal 提交实验轮次并绑定确定性幂等键 round_code。
func (s *Service) TriggerResearchRoundInternal(
	ctx context.Context,
	req *connect.Request[internalpb.TriggerResearchRoundInternalRequest],
) (*connect.Response[internalpb.TriggerResearchRoundInternalResponse], error) {
	if err := s.validator.Validate(req.Msg); err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("research repository unavailable"))
	}

	expType := strings.TrimSpace(req.Msg.GetExperimentType())
	switch expType {
	case "koi_ruleset_oos", "decision_skills_tuning", "decision_holdout_eval", "end_to_end_replay":
	default:
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("unsupported experiment_type %q", expType))
	}

	split := strings.TrimSpace(req.Msg.GetDatasetSplit())
	switch split {
	case "train", "validation", "sealed_holdout":
	default:
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("unsupported dataset_split %q", split))
	}
	if split == "sealed_holdout" && expType != "decision_holdout_eval" && expType != "koi_ruleset_oos" {
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("sealed_holdout not allowed for experiment_type %q", expType))
	}

	tr := req.Msg.GetTimeRange()
	if tr == nil || tr.GetEndMs() <= tr.GetStartMs() {
		return nil, rpcError(connect.CodeInvalidArgument, errors.New("time_range with end_ms > start_ms is required"))
	}

	// 基于内容摘要生成确定性 round_code（零业务版本号）。
	roundCode := "R-" + sha256Hex(strings.TrimSpace(req.Msg.GetIdempotencyKey()))[:16]

	// 盲测锁前置校验：防止 sealed_holdout 与训练/验证窗口重叠或重复消耗。
	if err := s.orch.BlindLock().ValidateHoldout(expType, tr.GetStartMs(), tr.GetEndMs()); err != nil && split == "sealed_holdout" {
		return nil, rpcError(connect.CodeFailedPrecondition, err)
	}

	round, err := s.repo.InsertExperimentRound(ctx, pg.InsertExperimentRoundParams{
		RoundCode:       roundCode,
		ExperimentType:  expType,
		DatasetSplit:    split,
		HoldoutConsumed: split == "sealed_holdout",
		WindowStartMs:   tr.GetStartMs(),
		WindowEndMs:     tr.GetEndMs(),
		Hypothesis:      strings.TrimSpace(req.Msg.GetHypothesis()),
	})
	if err != nil {
		if errors.Is(err, ErrUniqueConflict) || pg.IsUniqueViolation(err) {
			return nil, rpcError(connect.CodeAlreadyExists, fmt.Errorf("experiment round conflict for code %s: %w", roundCode, err))
		}
		return nil, rpcError(connect.CodeInternal, err)
	}

	// 入库成功后登记窗口至盲测锁，防止后续重叠盲测请求穿透。
	if lockErr := s.orch.BlindLock().RegisterWindow(TimeWindow{
		ExperimentType: expType,
		DatasetSplit:   split,
		StartMs:        tr.GetStartMs(),
		EndMs:          tr.GetEndMs(),
	}); lockErr != nil {
		s.log.Warn("register window into blind lock failed",
			slog.String("round_code", roundCode),
			slog.String("error", lockErr.Error()),
		)
	}

	s.log.Info("research round triggered",
		slog.String("round_id", round.ID),
		slog.String("round_code", round.RoundCode),
		slog.String("experiment_type", expType),
		slog.String("dataset_split", split),
		slog.String("actor", strings.TrimSpace(req.Msg.GetActor())),
	)

	return connect.NewResponse(&internalpb.TriggerResearchRoundInternalResponse{
		RoundId:   round.ID,
		RoundCode: round.RoundCode,
		Receipt:   s.newReceipt("research_round", round.ID),
	}), nil
}

// ApproveProposalRelease 强校验 expected_digest，CAS 将提案置为 releasing，落审计事件并触发 CI Webhook/安全事件。
func (s *Service) ApproveProposalRelease(
	ctx context.Context,
	req *connect.Request[internalpb.ApproveProposalReleaseRequest],
) (*connect.Response[internalpb.ApproveProposalReleaseResponse], error) {
	if err := s.validator.Validate(req.Msg); err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("research repository unavailable"))
	}

	proposalID := strings.TrimSpace(req.Msg.GetProposalId())
	expectedDigest := strings.ToLower(strings.TrimSpace(req.Msg.GetExpectedDigest()))
	actor := strings.TrimSpace(req.Msg.GetActor())
	comment := strings.TrimSpace(req.Msg.GetComment())

	current, err := s.repo.GetProposal(ctx, proposalID)
	if err != nil {
		if errors.Is(err, ErrNotFound) || pg.IsNotFound(err) {
			return nil, rpcError(connect.CodeNotFound, err)
		}
		return nil, rpcError(connect.CodeInternal, err)
	}

	// 强校验 expected_digest，防审批界面与底层产物摘要漂移。
	actualDigest := strings.ToLower(strings.TrimSpace(current.TargetArtifactDigest))
	if actualDigest != expectedDigest {
		return nil, rpcError(connect.CodeFailedPrecondition,
			fmt.Errorf("%w: expected %s, got %s", ErrDigestMismatch, expectedDigest, actualDigest))
	}

	canDispatch := s.dispatcher != nil
	if checker, ok := s.dispatcher.(interface{ Enabled() bool }); ok {
		canDispatch = checker.Enabled()
	}

	var updated pg.ResearchProposal
	txErr := s.repo.RunInTx(ctx, func(txCtx context.Context) error {
		switch current.Status {
		case "pending_review":
			var approveErr error
			updated, approveErr = s.repo.AdvanceProposalStatusCAS(txCtx, pg.AdvanceProposalStatusCASParams{
				ID:             proposalID,
				ExpectedStatus: "pending_review",
				TargetStatus:   "approved",
				ReviewedBy:     &actor,
				ReviewComment:  &comment,
			})
			if approveErr != nil {
				return fmt.Errorf("cas pending_review->approved: %w", approveErr)
			}
			approvedDetail, mErr := json.Marshal(map[string]any{
				"expected_digest": expectedDigest,
				"comment":         comment,
			})
			if mErr != nil {
				return fmt.Errorf("marshal approved event detail: %w", mErr)
			}
			if _, evtErr := s.repo.InsertProposalEvent(txCtx, proposalID, "pending_review", "approved", actor, approvedDetail); evtErr != nil {
				return fmt.Errorf("insert approved event: %w", evtErr)
			}
			// 若未配置任何发布通道（CI Webhook / MQ），停留在 approved 避免卡死 releasing。
			if !canDispatch {
				return nil
			}
			var relErr error
			updated, relErr = s.repo.AdvanceProposalStatusCAS(txCtx, pg.AdvanceProposalStatusCASParams{
				ID:             proposalID,
				ExpectedStatus: "approved",
				TargetStatus:   "releasing",
				ReviewedBy:     &actor,
				ReviewComment:  &comment,
			})
			if relErr != nil {
				return fmt.Errorf("cas approved->releasing: %w", relErr)
			}
			releasingDetail, mErr := json.Marshal(map[string]any{
				"expected_digest": expectedDigest,
				"git_branch":      updated.GitBranch,
				"comment":         comment,
			})
			if mErr != nil {
				return fmt.Errorf("marshal releasing event detail: %w", mErr)
			}
			if _, evtErr := s.repo.InsertProposalEvent(txCtx, proposalID, "approved", "releasing", actor, releasingDetail); evtErr != nil {
				return fmt.Errorf("insert releasing event: %w", evtErr)
			}
			return nil
		case "approved":
			if !canDispatch {
				updated = current
				return nil
			}
			var relErr error
			updated, relErr = s.repo.AdvanceProposalStatusCAS(txCtx, pg.AdvanceProposalStatusCASParams{
				ID:             proposalID,
				ExpectedStatus: "approved",
				TargetStatus:   "releasing",
				ReviewedBy:     &actor,
				ReviewComment:  &comment,
			})
			if relErr != nil {
				return fmt.Errorf("cas approved->releasing: %w", relErr)
			}
			releasingDetail, mErr := json.Marshal(map[string]any{
				"expected_digest": expectedDigest,
				"git_branch":      updated.GitBranch,
				"comment":         comment,
			})
			if mErr != nil {
				return fmt.Errorf("marshal releasing event detail: %w", mErr)
			}
			if _, evtErr := s.repo.InsertProposalEvent(txCtx, proposalID, "approved", "releasing", actor, releasingDetail); evtErr != nil {
				return fmt.Errorf("insert releasing event: %w", evtErr)
			}
			return nil
		default:
			return fmt.Errorf("%w: cannot approve proposal in status %q", ErrInvalidStatusTransition, current.Status)
		}
	})
	if txErr != nil {
		if errors.Is(txErr, ErrNotFound) || pg.IsNotFound(txErr) || errors.Is(txErr, ErrInvalidStatusTransition) {
			return nil, rpcError(connect.CodeFailedPrecondition, txErr)
		}
		return nil, rpcError(connect.CodeInternal, txErr)
	}

	// 事务提交后再发送签名 CI Webhook 或安全 MQ 事件（严禁直推主干、严禁调 Docker Socket）。
	if canDispatch {
		dispatchErr := s.dispatcher.Dispatch(ctx, ReleaseTriggerPayload{
			EventType:            "release",
			ProposalID:           updated.ID,
			RoundID:              updated.RoundID,
			TargetService:        updated.TargetService,
			ProposalType:         updated.ProposalType,
			TargetArtifactDigest: updated.TargetArtifactDigest,
			GitBranch:            updated.GitBranch,
			TargetCommitSHA:      strings.TrimSpace(updated.GitCommitSha),
			PrevCommitSHA:        strings.TrimSpace(updated.PrevCommitSha),
			DeployedImageTag:     strings.TrimSpace(updated.DeployedImageTag),
			Actor:                actor,
			Reason:               comment,
			TriggeredAtMs:        s.now().UTC().UnixMilli(),
		})
		if dispatchErr != nil {
			s.log.Warn("ci release dispatch failed; reverting proposal to approved for retry",
				slog.String("proposal_id", updated.ID),
				slog.String("error", dispatchErr.Error()),
			)
			warnDetail, mErr := json.Marshal(map[string]any{"webhook_error": dispatchErr.Error()})
			if rbErr := s.repo.RunInTx(ctx, func(txCtx context.Context) error {
				if _, casErr := s.repo.AdvanceProposalStatusCAS(txCtx, pg.AdvanceProposalStatusCASParams{
					ID:             updated.ID,
					ExpectedStatus: "releasing",
					TargetStatus:   "approved",
					ReviewedBy:     &actor,
					ReviewComment:  &comment,
				}); casErr != nil {
					return casErr
				}
				if mErr == nil {
					_, evtErr := s.repo.InsertProposalEvent(txCtx, updated.ID, "releasing", "approved", ServiceName, warnDetail)
					return evtErr
				}
				return nil
			}); rbErr != nil {
				s.log.Warn("revert proposal status after dispatch error failed",
					slog.String("proposal_id", updated.ID),
					slog.String("error", rbErr.Error()),
				)
			}
			return nil, rpcError(connect.CodeUnavailable, fmt.Errorf("release dispatch failed (reverted to approved for retry): %w", dispatchErr))
		}
	}

	return connect.NewResponse(&internalpb.ApproveProposalReleaseResponse{
		ProposalId: updated.ID,
		Status:     updated.Status,
		GitBranch:  updated.GitBranch,
		Receipt:    s.newReceipt("proposal_release", updated.ID),
	}), nil
}

// RejectProposalInternal 驳回提案并写入审计事件。
func (s *Service) RejectProposalInternal(
	ctx context.Context,
	req *connect.Request[internalpb.RejectProposalInternalRequest],
) (*connect.Response[internalpb.RejectProposalInternalResponse], error) {
	if err := s.validator.Validate(req.Msg); err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("research repository unavailable"))
	}

	proposalID := strings.TrimSpace(req.Msg.GetProposalId())
	actor := strings.TrimSpace(req.Msg.GetActor())
	reason := strings.TrimSpace(req.Msg.GetReason())

	var updated pg.ResearchProposal
	txErr := s.repo.RunInTx(ctx, func(txCtx context.Context) error {
		cur, err := s.repo.GetProposal(txCtx, proposalID)
		if err != nil {
			return fmt.Errorf("get proposal: %w", err)
		}
		if cur.Status != "pending_review" && cur.Status != "approved" {
			return fmt.Errorf("%w: cannot reject proposal in status %q", ErrInvalidStatusTransition, cur.Status)
		}
		updated, err = s.repo.AdvanceProposalStatusCAS(txCtx, pg.AdvanceProposalStatusCASParams{
			ID:             proposalID,
			ExpectedStatus: cur.Status,
			TargetStatus:   "rejected",
			ReviewedBy:     &actor,
			ReviewComment:  &reason,
		})
		if err != nil {
			return fmt.Errorf("cas %s->rejected: %w", cur.Status, err)
		}
		detail, mErr := json.Marshal(map[string]any{"reason": reason})
		if mErr != nil {
			return fmt.Errorf("marshal rejected event detail: %w", mErr)
		}
		if _, err = s.repo.InsertProposalEvent(txCtx, proposalID, cur.Status, "rejected", actor, detail); err != nil {
			return fmt.Errorf("insert rejected event: %w", err)
		}
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, ErrNotFound) || pg.IsNotFound(txErr) {
			return nil, rpcError(connect.CodeNotFound, txErr)
		}
		if errors.Is(txErr, ErrInvalidStatusTransition) {
			return nil, rpcError(connect.CodeFailedPrecondition, txErr)
		}
		return nil, rpcError(connect.CodeInternal, txErr)
	}

	return connect.NewResponse(&internalpb.RejectProposalInternalResponse{
		ProposalId: updated.ID,
		Status:     updated.Status,
	}), nil
}

// RollbackProposal 发起提案回滚，CAS 更新为 rolled_back 并触发安全回滚通知。
func (s *Service) RollbackProposal(
	ctx context.Context,
	req *connect.Request[internalpb.RollbackProposalRequest],
) (*connect.Response[internalpb.RollbackProposalResponse], error) {
	if err := s.validator.Validate(req.Msg); err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("research repository unavailable"))
	}

	proposalID := strings.TrimSpace(req.Msg.GetProposalId())
	actor := strings.TrimSpace(req.Msg.GetActor())
	reason := strings.TrimSpace(req.Msg.GetReason())

	var updated pg.ResearchProposal
	txErr := s.repo.RunInTx(ctx, func(txCtx context.Context) error {
		cur, err := s.repo.GetProposal(txCtx, proposalID)
		if err != nil {
			return fmt.Errorf("get proposal: %w", err)
		}
		if cur.Status != "deployed" && cur.Status != "releasing" {
			return fmt.Errorf("%w: cannot rollback proposal in status %q", ErrInvalidStatusTransition, cur.Status)
		}
		updated, err = s.repo.AdvanceProposalStatusCAS(txCtx, pg.AdvanceProposalStatusCASParams{
			ID:             proposalID,
			ExpectedStatus: cur.Status,
			TargetStatus:   "rolled_back",
			ReviewedBy:     &actor,
			RollbackReason: &reason,
		})
		if err != nil {
			return fmt.Errorf("cas %s->rolled_back: %w", cur.Status, err)
		}
		detail, mErr := json.Marshal(map[string]any{
			"reason":            reason,
			"target_commit_sha": updated.PrevCommitSha,
		})
		if mErr != nil {
			return fmt.Errorf("marshal rolled_back event detail: %w", mErr)
		}
		if _, err = s.repo.InsertProposalEvent(txCtx, proposalID, cur.Status, "rolled_back", actor, detail); err != nil {
			return fmt.Errorf("insert rolled_back event: %w", err)
		}
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, ErrNotFound) || pg.IsNotFound(txErr) {
			return nil, rpcError(connect.CodeNotFound, txErr)
		}
		if errors.Is(txErr, ErrInvalidStatusTransition) {
			return nil, rpcError(connect.CodeFailedPrecondition, txErr)
		}
		return nil, rpcError(connect.CodeInternal, txErr)
	}

	if s.dispatcher != nil {
		if dispatchErr := s.dispatcher.Dispatch(ctx, ReleaseTriggerPayload{
			EventType:            "rollback",
			ProposalID:           updated.ID,
			RoundID:              updated.RoundID,
			TargetService:        updated.TargetService,
			ProposalType:         updated.ProposalType,
			TargetArtifactDigest: updated.TargetArtifactDigest,
			GitBranch:            updated.GitBranch,
			TargetCommitSHA:      updated.PrevCommitSha,
			Actor:                actor,
			Reason:               reason,
			TriggeredAtMs:        s.now().UTC().UnixMilli(),
		}); dispatchErr != nil {
			s.log.Warn("ci rollback dispatch failed",
				slog.String("proposal_id", updated.ID),
				slog.String("error", dispatchErr.Error()),
			)
		}
	}

	return connect.NewResponse(&internalpb.RollbackProposalResponse{
		ProposalId:      updated.ID,
		TargetCommitSha: updated.PrevCommitSha,
		Status:          updated.Status,
		Receipt:         s.newReceipt("proposal_rollback", updated.ID),
	}), nil
}

// NotifyRolloutResult 接收部署器 HMAC 回调，记录 deployed / rolled_back 终态与回滚原因。
func (s *Service) NotifyRolloutResult(
	ctx context.Context,
	req *connect.Request[internalpb.NotifyRolloutResultRequest],
) (*connect.Response[internalpb.NotifyRolloutResultResponse], error) {
	if err := s.validator.Validate(req.Msg); err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	if s.repo == nil {
		return nil, rpcError(connect.CodeUnavailable, errors.New("research repository unavailable"))
	}

	proposalID := strings.TrimSpace(req.Msg.GetProposalId())
	outcome := strings.TrimSpace(req.Msg.GetOutcome())
	if outcome != "deployed" && outcome != "rolled_back" {
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("invalid outcome %q", outcome))
	}

	gitCommit := optionalStrPtr(req.Msg.GetGitCommitSha())
	prevCommit := optionalStrPtr(req.Msg.GetPrevCommitSha())
	imageTag := optionalStrPtr(req.Msg.GetDeployedImageTag())
	rollbackReason := optionalStrPtr(req.Msg.GetRollbackReason())

	var updated pg.ResearchProposal
	txErr := s.repo.RunInTx(ctx, func(txCtx context.Context) error {
		cur, err := s.repo.GetProposal(txCtx, proposalID)
		if err != nil {
			return fmt.Errorf("get proposal: %w", err)
		}
		// 幂等重复回调：已在目标终态时直接接受。
		if cur.Status == outcome {
			updated = cur
			return nil
		}
		allowed := cur.Status == "releasing" || (outcome == "rolled_back" && cur.Status == "deployed")
		if !allowed {
			return fmt.Errorf("%w: cannot apply rollout outcome %q from status %q", ErrInvalidStatusTransition, outcome, cur.Status)
		}
		updated, err = s.repo.AdvanceProposalStatusCAS(txCtx, pg.AdvanceProposalStatusCASParams{
			ID:               proposalID,
			ExpectedStatus:   cur.Status,
			TargetStatus:     outcome,
			GitCommitSha:     gitCommit,
			PrevCommitSha:    prevCommit,
			DeployedImageTag: imageTag,
			RollbackReason:   rollbackReason,
		})
		if err != nil {
			return fmt.Errorf("cas %s->%s: %w", cur.Status, outcome, err)
		}
		detail, mErr := json.Marshal(map[string]any{
			"outcome":            outcome,
			"git_commit_sha":     strings.TrimSpace(req.Msg.GetGitCommitSha()),
			"prev_commit_sha":    strings.TrimSpace(req.Msg.GetPrevCommitSha()),
			"deployed_image_tag": strings.TrimSpace(req.Msg.GetDeployedImageTag()),
			"rollback_reason":    strings.TrimSpace(req.Msg.GetRollbackReason()),
		})
		if mErr != nil {
			return fmt.Errorf("marshal rollout result event detail: %w", mErr)
		}
		if _, err = s.repo.InsertProposalEvent(txCtx, proposalID, cur.Status, outcome, "deployer", detail); err != nil {
			return fmt.Errorf("insert rollout result event: %w", err)
		}
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, ErrNotFound) || pg.IsNotFound(txErr) {
			return nil, rpcError(connect.CodeNotFound, txErr)
		}
		if errors.Is(txErr, ErrInvalidStatusTransition) {
			return nil, rpcError(connect.CodeFailedPrecondition, txErr)
		}
		return nil, rpcError(connect.CodeInternal, txErr)
	}

	return connect.NewResponse(&internalpb.NotifyRolloutResultResponse{
		Accepted: true,
		Status:   updated.Status,
	}), nil
}

func (s *Service) newReceipt(scope, correlationID string) *common.AsyncTaskReceipt {
	return &common.AsyncTaskReceipt{
		TaskId:        uuid.NewString(),
		Scope:         scope,
		Status:        common.AsyncTaskStatus_ASYNC_TASK_STATUS_PENDING,
		AcceptedAtMs:  s.now().UTC().UnixMilli(),
		CorrelationId: correlationID,
	}
}

func optionalStrPtr(raw string) *string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

func rpcError(code connect.Code, err error) error {
	return connect.NewError(code, err) //nolint:wrapcheck // ConnectRPC Handler 需直接返回 *connect.Error 保留状态码
}
