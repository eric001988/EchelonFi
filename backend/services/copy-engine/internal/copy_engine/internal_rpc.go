package copy_engine

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"connectrpc.com/connect"
	commonpb "echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/internal/platform/hmacauth"
	"echelonfi/internal/platform/lifecycle"
)

const defaultListRepairLimit int32 = 50

// InternalRPCHandler 完整实现 EngineInternalService 4 个内部控制面与只读诊断 RPC。
type InternalRPCHandler struct {
	serviceName  string
	instanceID   string
	configDigest string
	engine       *Engine
	fences       PositionFenceStore
	repairs      StopLossRepairStore
	lc           *lifecycle.Controller
	nowFn        func() time.Time
}

var _ internalpbconnect.EngineInternalServiceHandler = (*InternalRPCHandler)(nil)

// NewInternalRPCHandler 构造 EngineInternalService 处理器。
func NewInternalRPCHandler(
	serviceName, instanceID, configDigest string,
	engine *Engine,
	fences PositionFenceStore,
	repairs StopLossRepairStore,
	lc *lifecycle.Controller,
	nowFn func() time.Time,
) *InternalRPCHandler {
	if strings.TrimSpace(serviceName) == "" {
		serviceName = "copy-engine"
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &InternalRPCHandler{
		serviceName:  serviceName,
		instanceID:   instanceID,
		configDigest: configDigest,
		engine:       engine,
		fences:       fences,
		repairs:      repairs,
		lc:           lc,
		nowFn:        nowFn,
	}
}

// RegisterInternalRPC 将 EngineInternalService 挂载到 mux 并强制套用 hmacauth.Middleware。
// /livez /readyz /health /metrics 由外层 mux 独立挂载，保持免 HMAC。
func RegisterInternalRPC(mux *http.ServeMux, svc internalpbconnect.EngineInternalServiceHandler, hmacSecret []byte, nowFn func() time.Time) {
	path, handler := internalpbconnect.NewEngineInternalServiceHandler(svc)
	protected := hmacauth.Middleware(hmacSecret, nowFn, hmacauth.DefaultMaxSkew, handler)
	mux.Handle(path, protected)
}

// GetEngineHealth 返回引擎实例生命周期与构建摘要。
func (h *InternalRPCHandler) GetEngineHealth(
	_ context.Context,
	_ *connect.Request[internalpb.GetEngineHealthRequest],
) (*connect.Response[internalpb.GetEngineHealthResponse], error) {
	info := buildinfo.Snapshot(h.serviceName)
	return connect.NewResponse(&internalpb.GetEngineHealthResponse{
		ServiceName:  h.serviceName,
		InstanceId:   h.instanceID,
		State:        h.currentProtoState(),
		BuildSha:     info.GitSHA,
		ConfigDigest: h.configDigest,
		ObservedAtMs: h.nowFn().UnixMilli(),
	}), nil
}

// RequestDrain 触发引擎进入优雅排水态（立即停止拉取新消息，等待在途任务完成）。
func (h *InternalRPCHandler) RequestDrain(
	_ context.Context,
	req *connect.Request[internalpb.RequestDrainRequest],
) (*connect.Response[internalpb.RequestDrainResponse], error) {
	accepted := false
	if h.engine != nil {
		h.engine.RequestDrain(req.Msg.GetReason())
		accepted = true
	}
	if h.lc != nil && h.lc.State() != lifecycle.StateDraining && h.lc.State() != lifecycle.StateExited {
		if trErr := h.lc.Transition(lifecycle.StateDraining); trErr != nil {
			return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("transition to draining: %w", trErr)) //nolint:wrapcheck // Connect RPC 错误需直接返回
		}
	}
	return connect.NewResponse(&internalpb.RequestDrainResponse{
		Accepted: accepted,
		State:    internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_DRAINING,
	}), nil
}

// GetPositionEpochState 只读查询指定 (execution_network, account_addr, coin) 的资金栅栏状态。
func (h *InternalRPCHandler) GetPositionEpochState(
	ctx context.Context,
	req *connect.Request[internalpb.GetPositionEpochStateRequest],
) (*connect.Response[internalpb.GetPositionEpochStateResponse], error) {
	if h.fences == nil {
		return nil, connect.NewError(connect.CodeUnavailable, errors.New("position fence store unavailable")) //nolint:wrapcheck // Connect RPC 错误需直接返回
	}
	execNet, err := protoNetworkToDomain(req.Msg.GetExecutionNetwork())
	if err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, err) //nolint:wrapcheck // Connect RPC 错误需直接返回
	}
	acct := strings.ToLower(strings.TrimSpace(req.Msg.GetAccountAddr()))
	coin := strings.TrimSpace(req.Msg.GetCoin())
	if acct == "" || coin == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("account_addr and coin are required")) //nolint:wrapcheck // Connect RPC 错误需直接返回
	}
	state, err := h.fences.ReadObservedOpenEpoch(ctx, execNet, acct, coin)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("read position epoch state: %w", err)) //nolint:wrapcheck // Connect RPC 错误需直接返回
	}
	var leaseExpMs int64
	if !state.LeaseExpiresAt.IsZero() {
		leaseExpMs = state.LeaseExpiresAt.UnixMilli()
	}
	return connect.NewResponse(&internalpb.GetPositionEpochStateResponse{
		OpenEpoch:      uint64(max(state.OpenEpoch, 0)),
		PendingRiskCnt: uint32(max(state.PendingRiskCnt, 0)), //nolint:gosec // pending_risk_cnt 非负
		FenceToken:     uint64(max(state.FenceToken, 0)),
		LeaseOwner:     state.LeaseOwner,
		LeaseExpiresAtMs: leaseExpMs,
	}), nil
}

// ListPendingRepairTasks 只读查询待处理止损修复任务。
func (h *InternalRPCHandler) ListPendingRepairTasks(
	ctx context.Context,
	req *connect.Request[internalpb.ListPendingRepairTasksRequest],
) (*connect.Response[internalpb.ListPendingRepairTasksResponse], error) {
	if h.repairs == nil {
		return nil, connect.NewError(connect.CodeUnavailable, errors.New("stop loss repair store unavailable")) //nolint:wrapcheck // Connect RPC 错误需直接返回
	}
	limit := int32(req.Msg.GetLimit()) //nolint:gosec // proto 已校验 lte 200
	if limit <= 0 {
		limit = defaultListRepairLimit
	}
	if limit > 200 {
		limit = 200
	}
	tasks, err := h.repairs.ListPendingRepairTasks(ctx, limit)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("list pending repair tasks: %w", err)) //nolint:wrapcheck // Connect RPC 错误需直接返回
	}
	out := make([]*internalpb.RepairTaskSummary, 0, len(tasks))
	for _, t := range tasks {
		out = append(out, &internalpb.RepairTaskSummary{
			TaskId:         t.ID,
			SubscriptionId: t.SubscriptionID,
			AccountAddr:    t.AccountAddr,
			Coin:           t.Coin,
			RemainingSz:    t.RemainingSz.String(),
			TargetStopPx:   t.TargetStopPx.String(),
			Status:         string(t.Status),
			AttemptCount:   uint32(max(t.AttemptCount, 0)), //nolint:gosec // attempt_count 非负
		})
	}
	return connect.NewResponse(&internalpb.ListPendingRepairTasksResponse{Tasks: out}), nil
}

func (h *InternalRPCHandler) currentProtoState() internalpb.InternalServiceState {
	if h.engine != nil && h.engine.IsDraining() {
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_DRAINING
	}
	if h.lc == nil {
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_RUNNING
	}
	switch h.lc.State() {
	case lifecycle.StateStarting:
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_STARTING
	case lifecycle.StateReady:
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_READY
	case lifecycle.StateRunning:
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_RUNNING
	case lifecycle.StateDraining:
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_DRAINING
	case lifecycle.StateExited:
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_EXITED
	default:
		return internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_UNSPECIFIED
	}
}

func protoNetworkToDomain(net commonpb.NetworkMode) (Network, error) {
	switch net {
	case commonpb.NetworkMode_NETWORK_MODE_MAINNET:
		return NetworkMainnet, nil
	case commonpb.NetworkMode_NETWORK_MODE_TESTNET:
		return NetworkTestnet, nil
	case commonpb.NetworkMode_NETWORK_MODE_UNSPECIFIED:
		return "", ErrInvalidNetwork
	default:
		return "", fmt.Errorf("%w: %v", ErrInvalidNetwork, net)
	}
}
