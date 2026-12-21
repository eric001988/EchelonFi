package backtest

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
	"google.golang.org/protobuf/proto"

	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/hmacauth"
)

var _ internalpbconnect.BacktestInternalServiceHandler = (*Service)(nil)

// ServiceOptions 描述构造 BacktestInternalService 所需的依赖。
type ServiceOptions struct {
	Jobs   JobRepository
	Runner *Runner
	NowFn  func() time.Time
	Logger *slog.Logger
}

// Service 实现 BacktestInternalService 全部 6 个内部 HMAC ConnectRPC 方法。
type Service struct {
	jobs      JobRepository
	runner    *Runner
	validator protovalidate.Validator
	now       func() time.Time
	log       *slog.Logger
}

// NewService 构造 BacktestInternalService 实现。
func NewService(opts ServiceOptions) (*Service, error) {
	if opts.Jobs == nil {
		return nil, errors.New("backtest job repository is required")
	}
	validator, err := protovalidate.New()
	if err != nil {
		return nil, fmt.Errorf("init protovalidate validator: %w", err)
	}
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		jobs:      opts.Jobs,
		runner:    opts.Runner,
		validator: validator,
		now:       nowFn,
		log:       logger,
	}, nil
}

// RegisterInternalRPC 将 BacktestInternalService 挂载到 mux 并强制套用 HMAC 校验中间件。
// 健康探针 (/livez /readyz /health /metrics) 由外层直接挂载，免 HMAC。
func RegisterInternalRPC(mux *http.ServeMux, svc *Service, hmacSecret []byte, nowFn func() time.Time) (string, error) {
	if mux == nil {
		return "", errors.New("http mux is required")
	}
	if svc == nil {
		return "", errors.New("backtest service is required")
	}
	if len(hmacSecret) == 0 {
		return "", errors.New("backtest internal hmac secret is required")
	}
	path, handler := internalpbconnect.NewBacktestInternalServiceHandler(svc)
	protected := hmacauth.Middleware(hmacSecret, nowFn, hmacauth.DefaultMaxSkew, handler)
	mux.Handle(path, protected)
	return path, nil
}

// RunService 启动外置 PG 状态机调度循环，并在 ctx 取消时完成优雅排水。
func RunService(ctx context.Context, runner *Runner, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	if runner == nil {
		logger.Warn("backtest runner is nil, running idle until shutdown")
		<-ctx.Done()
		return nil
	}
	return runner.Run(ctx)
}

// Run 保留兼容签名，供旧调用入口或 research-bundle 渐进挂载。
func Run(ctx context.Context, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	rt, err := BuildRuntimeFromEnv(ctx, logger)
	if err != nil {
		logger.Warn("backtest runtime unavailable, running idle until shutdown",
			slog.String("error", err.Error()),
		)
		<-ctx.Done()
		logger.Info("service worker drained", slog.String("service", "backtest-service"))
		return nil
	}
	defer rt.Close()
	return RunService(ctx, rt.Runner, logger)
}

func rpcError(code connect.Code, err error) error {
	return connect.NewError(code, err) //nolint:wrapcheck // ConnectRPC Handler 须直接返回 *connect.Error 保留状态码
}

func (s *Service) validate(msg proto.Message) error {
	if err := s.validator.Validate(msg); err != nil {
		return rpcError(connect.CodeInvalidArgument, fmt.Errorf("validation failed: %w", err))
	}
	return nil
}

// SubmitBacktestJobInternal 幂等提交并持久化回测任务。
func (s *Service) SubmitBacktestJobInternal(
	ctx context.Context,
	req *connect.Request[internalpb.SubmitBacktestJobInternalRequest],
) (*connect.Response[internalpb.SubmitBacktestJobInternalResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	tr := req.Msg.GetTimeRange()
	if tr == nil || tr.GetEndMs() <= tr.GetStartMs() {
		return nil, rpcError(connect.CodeInvalidArgument, errors.New("time_range.end_ms must be greater than start_ms"))
	}
	datasetSplit := strings.TrimSpace(req.Msg.GetDatasetSplit())
	switch datasetSplit {
	case "train", "validation", "sealed_holdout":
	default:
		return nil, rpcError(connect.CodeInvalidArgument, fmt.Errorf("unsupported dataset_split %q", datasetSplit))
	}
	rawCfg := []byte(req.Msg.GetConfigSnapshotJson())
	if _, err := ParseJobConfig(rawCfg); err != nil {
		return nil, rpcError(connect.CodeInvalidArgument, err)
	}
	netName := networkModeToString(req.Msg.GetNetwork())

	job, err := s.jobs.InsertBacktestJobOrGet(ctx, pg.InsertBacktestJobParams{
		UserID:         req.Msg.GetSubjectId(),
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		Name:           req.Msg.GetName(),
		Network:        netName,
		DatasetSplit:   datasetSplit,
		WindowStartMs:  tr.GetStartMs(),
		WindowEndMs:    tr.GetEndMs(),
		ConfigSnapshot: rawCfg,
	})
	if err != nil {
		if !isNotFound(err) {
			return nil, rpcError(connect.CodeInternal, fmt.Errorf("insert backtest job: %w", err))
		}
		existing, findErr := s.findByIdempotencyKey(ctx, req.Msg.GetSubjectId(), req.Msg.GetIdempotencyKey())
		if findErr != nil {
			return nil, rpcError(connect.CodeAlreadyExists, fmt.Errorf("lookup existing backtest job: %w", findErr))
		}
		job = existing
	} else {
		payload, mErr := json.Marshal(map[string]string{"from": "", "to": job.Status})
		if mErr == nil {
			if _, evErr := s.jobs.InsertBacktestJobEvent(ctx, job.ID, "state_changed", payload); evErr != nil {
				s.log.Warn("append submit state_changed event failed", slog.String("job_id", job.ID), slog.String("error", evErr.Error()))
			}
		}
	}

	return connect.NewResponse(&internalpb.SubmitBacktestJobInternalResponse{
		JobId:      job.ID,
		StateEpoch: uint64(max(job.StateEpoch, 0)),
		Receipt: &common.AsyncTaskReceipt{
			TaskId:       job.ID,
			Scope:        "backtest",
			Status:       mapJobStatusToAsync(job.Status),
			AcceptedAtMs: s.now().UTC().UnixMilli(),
		},
	}), nil
}

// PauseBacktestJobInternal 暂停运行中或待执行的回测任务并触发本机断点刷写。
func (s *Service) PauseBacktestJobInternal(
	ctx context.Context,
	req *connect.Request[internalpb.PauseBacktestJobInternalRequest],
) (*connect.Response[internalpb.PauseBacktestJobInternalResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	job, err := s.jobs.GetBacktestJob(ctx, req.Msg.GetJobId())
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeNotFound, ErrJobNotFound)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("get backtest job: %w", err))
	}
	if job.UserID != req.Msg.GetSubjectId() {
		return nil, rpcError(connect.CodePermissionDenied, ErrPermissionDenied)
	}
	if job.Status == "paused" {
		return connect.NewResponse(&internalpb.PauseBacktestJobInternalResponse{
			JobId:      job.ID,
			Status:     job.Status,
			StateEpoch: uint64(max(job.StateEpoch, 0)),
		}), nil
	}
	if job.Status != "running" && job.Status != "created" {
		return nil, rpcError(connect.CodeFailedPrecondition, fmt.Errorf("%w: cannot pause from %s", ErrInvalidStateTransition, job.Status))
	}

	var reasonPtr *string
	if reason := strings.TrimSpace(req.Msg.GetReason()); reason != "" {
		reasonPtr = &reason
	}
	updated, err := s.jobs.UpdateBacktestJobTerminal(ctx, pg.UpdateBacktestJobTerminalParams{
		ID:           job.ID,
		StateEpoch:   job.StateEpoch,
		Status:       "paused",
		ErrorMessage: reasonPtr,
	})
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeAborted, ErrStaleEpoch)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("pause backtest job: %w", err))
	}
	if s.runner != nil {
		s.runner.CancelLocal(job.ID)
	}
	s.recordStateChanged(ctx, job.ID, job.Status, "paused", req.Msg.GetReason())

	return connect.NewResponse(&internalpb.PauseBacktestJobInternalResponse{
		JobId:      updated.ID,
		Status:     updated.Status,
		StateEpoch: uint64(max(updated.StateEpoch, 0)),
	}), nil
}

// ResumeBacktestJobInternal 恢复已暂停的回测任务，置为 running 无租约等待认领续跑。
func (s *Service) ResumeBacktestJobInternal(
	ctx context.Context,
	req *connect.Request[internalpb.ResumeBacktestJobInternalRequest],
) (*connect.Response[internalpb.ResumeBacktestJobInternalResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	job, err := s.jobs.GetBacktestJob(ctx, req.Msg.GetJobId())
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeNotFound, ErrJobNotFound)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("get backtest job: %w", err))
	}
	if job.UserID != req.Msg.GetSubjectId() {
		return nil, rpcError(connect.CodePermissionDenied, ErrPermissionDenied)
	}
	if job.Status == "running" {
		return connect.NewResponse(&internalpb.ResumeBacktestJobInternalResponse{
			JobId:      job.ID,
			Status:     job.Status,
			StateEpoch: uint64(max(job.StateEpoch, 0)),
		}), nil
	}
	if job.Status != "paused" {
		return nil, rpcError(connect.CodeFailedPrecondition, fmt.Errorf("%w: cannot resume from %s", ErrInvalidStateTransition, job.Status))
	}

	// UpdateBacktestJobTerminal 清空 owner_instance_id 与 lease_expires_at，使 ClaimBacktestJobs 立即重新接管续跑。
	updated, err := s.jobs.UpdateBacktestJobTerminal(ctx, pg.UpdateBacktestJobTerminalParams{
		ID:         job.ID,
		StateEpoch: job.StateEpoch,
		Status:     "running",
	})
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeAborted, ErrStaleEpoch)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("resume backtest job: %w", err))
	}
	s.recordStateChanged(ctx, job.ID, job.Status, "running", "resumed from checkpoint")

	return connect.NewResponse(&internalpb.ResumeBacktestJobInternalResponse{
		JobId:      updated.ID,
		Status:     updated.Status,
		StateEpoch: uint64(max(updated.StateEpoch, 0)),
	}), nil
}

// CancelBacktestJobInternal 取消回测任务并终止本机执行协程。
func (s *Service) CancelBacktestJobInternal(
	ctx context.Context,
	req *connect.Request[internalpb.CancelBacktestJobInternalRequest],
) (*connect.Response[internalpb.CancelBacktestJobInternalResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	job, err := s.jobs.GetBacktestJob(ctx, req.Msg.GetJobId())
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeNotFound, ErrJobNotFound)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("get backtest job: %w", err))
	}
	if job.UserID != req.Msg.GetSubjectId() {
		return nil, rpcError(connect.CodePermissionDenied, ErrPermissionDenied)
	}
	if job.Status == "cancelled" {
		return connect.NewResponse(&internalpb.CancelBacktestJobInternalResponse{
			JobId:      job.ID,
			Status:     job.Status,
			StateEpoch: uint64(max(job.StateEpoch, 0)),
		}), nil
	}
	if job.Status == "completed" || job.Status == "failed" {
		return nil, rpcError(connect.CodeFailedPrecondition, fmt.Errorf("%w: cannot cancel terminal status %s", ErrInvalidStateTransition, job.Status))
	}

	var reasonPtr *string
	if reason := strings.TrimSpace(req.Msg.GetReason()); reason != "" {
		reasonPtr = &reason
	}
	updated, err := s.jobs.UpdateBacktestJobTerminal(ctx, pg.UpdateBacktestJobTerminalParams{
		ID:           job.ID,
		StateEpoch:   job.StateEpoch,
		Status:       "cancelled",
		ErrorMessage: reasonPtr,
	})
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeAborted, ErrStaleEpoch)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("cancel backtest job: %w", err))
	}
	if s.runner != nil {
		s.runner.CancelLocal(job.ID)
	}
	s.recordStateChanged(ctx, job.ID, job.Status, "cancelled", req.Msg.GetReason())

	return connect.NewResponse(&internalpb.CancelBacktestJobInternalResponse{
		JobId:      updated.ID,
		Status:     updated.Status,
		StateEpoch: uint64(max(updated.StateEpoch, 0)),
	}), nil
}

// GetBacktestJobStatus 只读查询回测任务状态与进度。
func (s *Service) GetBacktestJobStatus(
	ctx context.Context,
	req *connect.Request[internalpb.GetBacktestJobStatusRequest],
) (*connect.Response[internalpb.GetBacktestJobStatusResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	job, err := s.jobs.GetBacktestJob(ctx, req.Msg.GetJobId())
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeNotFound, ErrJobNotFound)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("get backtest job status: %w", err))
	}
	return connect.NewResponse(&internalpb.GetBacktestJobStatusResponse{
		JobId:           job.ID,
		Status:          job.Status,
		ProgressPct:     job.ProgressPct.StringFixed(2),
		ProcessedEvents: uint64(max(job.ProcessedEvents, 0)),
		StateEpoch:      uint64(max(job.StateEpoch, 0)),
		OwnerInstanceId: job.OwnerInstanceID,
		ArtifactPath:    job.ArtifactPath,
		ErrorMessage:    job.ErrorMessage,
	}), nil
}

// GetBacktestCheckpoint 只读查询回测任务最新断点快照。
func (s *Service) GetBacktestCheckpoint(
	ctx context.Context,
	req *connect.Request[internalpb.GetBacktestCheckpointRequest],
) (*connect.Response[internalpb.GetBacktestCheckpointResponse], error) {
	if err := s.validate(req.Msg); err != nil {
		return nil, err
	}
	cp, err := s.jobs.GetBacktestCheckpoint(ctx, req.Msg.GetJobId())
	if err != nil {
		if isNotFound(err) {
			return nil, rpcError(connect.CodeNotFound, ErrCheckpointNotFound)
		}
		return nil, rpcError(connect.CodeInternal, fmt.Errorf("get backtest checkpoint: %w", err))
	}
	return connect.NewResponse(&internalpb.GetBacktestCheckpointResponse{
		JobId:              cp.JobID,
		StateEpoch:         uint64(max(cp.StateEpoch, 0)),
		CursorTimeMs:       cp.CursorTimeMs,
		CursorSignalId:     cp.CursorSignalID,
		ProcessedEvents:    uint64(max(cp.ProcessedEvents, 0)),
		PortfolioStateJson: string(cp.PortfolioState),
	}), nil
}

func (s *Service) findByIdempotencyKey(ctx context.Context, userID, key string) (pg.BacktestJob, error) {
	const pageSize int32 = 100
	for offset := int32(0); offset < 1000; offset += pageSize {
		list, err := s.jobs.ListBacktestJobsByUser(ctx, userID, pageSize, offset)
		if err != nil {
			return pg.BacktestJob{}, fmt.Errorf("list backtest jobs for idempotency lookup: %w", err)
		}
		for i := range list {
			if list[i].IdempotencyKey == key {
				return list[i], nil
			}
		}
		if len(list) < int(pageSize) {
			break
		}
	}
	return pg.BacktestJob{}, ErrJobNotFound
}

func (s *Service) recordStateChanged(ctx context.Context, jobID, from, to, reason string) {
	payload, err := json.Marshal(map[string]string{
		"from":   from,
		"to":     to,
		"reason": reason,
	})
	if err != nil {
		return
	}
	if _, evErr := s.jobs.InsertBacktestJobEvent(ctx, jobID, "state_changed", payload); evErr != nil {
		s.log.Warn("append state_changed event failed",
			slog.String("job_id", jobID),
			slog.String("error", evErr.Error()),
		)
	}
}

func networkModeToString(mode common.NetworkMode) string {
	switch mode {
	case common.NetworkMode_NETWORK_MODE_TESTNET:
		return "testnet"
	case common.NetworkMode_NETWORK_MODE_MAINNET, common.NetworkMode_NETWORK_MODE_UNSPECIFIED:
		return "mainnet"
	default:
		return "mainnet"
	}
}

func mapJobStatusToAsync(status string) common.AsyncTaskStatus {
	switch status {
	case "created":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_PENDING
	case "running":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_RUNNING
	case "paused":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_PAUSED
	case "completed":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_SUCCEEDED
	case "cancelled":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_CANCELLED
	case "failed":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_FAILED
	default:
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_UNSPECIFIED
	}
}
