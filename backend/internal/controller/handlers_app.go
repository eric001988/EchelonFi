package controller

import (
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/app"
	"echelonfi/gen/echelon/app/appconnect"
	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/stream"
	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"github.com/shopspring/decimal"
)

const backtestLockTTL = 30 * time.Minute

type accountAppHandler struct {
	gw *Gateway
}

var _ appconnect.AccountServiceHandler = (*accountAppHandler)(nil)

func (h *accountAppHandler) GetMyProfile(ctx context.Context, _ *connect.Request[app.GetMyProfileRequest]) (*connect.Response[app.GetMyProfileResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	accounts, err := h.gw.deps.PG.ListAccountsByUser(ctx, claims.SubjectID, "testnet")
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.TradingAccountSummary, 0, len(accounts))
	fundingAddr := ""
	for _, acc := range accounts {
		if acc.AccountType == "funding" && fundingAddr == "" {
			fundingAddr = acc.Address
		}
		items = append(items, &app.TradingAccountSummary{
			AccountId:        acc.ID,
			Role:             acc.AccountType,
			Address:          acc.Address,
			ExecutionNetwork: parseNetworkMode(acc.Network),
			Status:           acc.Status,
		})
	}
	return connect.NewResponse(&app.GetMyProfileResponse{
		SubjectId:                  claims.SubjectID,
		WalletAddress:              claims.WalletAddress,
		Roles:                      claims.Roles,
		FundingAddress:             fundingAddr,
		Accounts:                   items,
		DefaultMaxSingleMarginRatio: "0.2000",
		HardMaxSingleMarginRatio:    "0.5000",
		DefaultMaxOpenSlippageBps:   50,
	}), nil
}

func (h *accountAppHandler) EnsureTradingAccounts(ctx context.Context, req *connect.Request[app.EnsureTradingAccountsRequest]) (*connect.Response[app.EnsureTradingAccountsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.EnsureTradingAccounts(ctx, connect.NewRequest(&internalpb.EnsureTradingAccountsRequest{
		SubjectId:        claims.SubjectID,
		WalletAddress:    claims.WalletAddress,
		ExecutionNetwork: req.Msg.GetExecutionNetwork(),
		IdempotencyKey:   req.Msg.GetIdempotencyKey(),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault EnsureTradingAccounts: %w", err)
	}
	return connect.NewResponse(&app.EnsureTradingAccountsResponse{
		FundingAccount: &app.TradingAccountSummary{
			AccountId:        resp.Msg.GetFundingAccountId(),
			Role:             "funding",
			Address:          resp.Msg.GetFundingAddress(),
			ExecutionNetwork: req.Msg.GetExecutionNetwork(),
		},
		PrimaryCopyAccount: &app.TradingAccountSummary{
			AccountId:        resp.Msg.GetPrimaryCopyAccountId(),
			Role:             "primary_copy",
			Address:          resp.Msg.GetPrimaryCopyAddress(),
			ExecutionNetwork: req.Msg.GetExecutionNetwork(),
		},
		AgentAddress:      resp.Msg.GetAgentAddress(),
		AgentValidUntilMs: resp.Msg.GetAgentValidUntilMs(),
		Created:           resp.Msg.GetCreated(),
	}), nil
}

func (h *accountAppHandler) ListMyTransfers(ctx context.Context, req *connect.Request[app.ListMyTransfersRequest]) (*connect.Response[app.ListMyTransfersResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 20)
	rows, err := h.gw.deps.PG.ListTransfersByUser(ctx, claims.SubjectID, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.TransferRecord, 0, len(rows))
	for _, r := range rows {
		items = append(items, &app.TransferRecord{
			TransferId:         r.ID,
			ExecutionNetwork:   parseNetworkMode(r.Network),
			SourceAddress:      r.FromAddress,
			DestinationAddress: r.ToAddress,
			AmountUsdc:         r.AmountUsdc.String(),
			Status:             r.Status,
			TxHash:             r.TxHash,
			CreatedAtMs:        r.CreatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&app.ListMyTransfersResponse{
		Transfers: items,
		Pagination: &common.PaginationMeta{
			NextCursor: nextCursor(offset, limit, len(items)),
			HasMore:    len(items) == int(limit),
		},
	}), nil
}

func (h *accountAppHandler) RequestInternalTransfer(ctx context.Context, req *connect.Request[app.RequestInternalTransferRequest]) (*connect.Response[app.RequestInternalTransferResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	res, err := SubmitAsyncTask(ctx, h.gw.deps.PG, AsyncSubmitRequest{
		Scope:          "internal_transfer",
		UserID:         claims.SubjectID,
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		StreamName:     mq.StreamCmdWork,
		Subject:        "cmd.vault.transfer",
		TraceID:        RequestIDFromContext(ctx),
		Summary: map[string]string{
			"source_account_id":      req.Msg.GetSourceAccountId(),
			"destination_account_id": req.Msg.GetDestinationAccountId(),
			"amount_usdc":            req.Msg.GetAmountUsdc(),
			"execution_network":      networkModeString(req.Msg.GetExecutionNetwork()),
		},
		PayloadMsg: req.Msg,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&app.RequestInternalTransferResponse{
		Receipt: res.Receipt,
	}), nil
}

func (h *accountAppHandler) SubmitWithdraw(ctx context.Context, req *connect.Request[app.SubmitWithdrawRequest]) (*connect.Response[app.SubmitWithdrawResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.ExecuteWithdraw(ctx, connect.NewRequest(&internalpb.ExecuteWithdrawRequest{
		SubjectId:          claims.SubjectID,
		ExecutionNetwork:   req.Msg.GetExecutionNetwork(),
		AmountUsdc:         req.Msg.GetAmountUsdc(),
		DestinationAddress: req.Msg.GetDestinationAddress(),
		OwnerSignature:     req.Msg.GetOwnerSignature(),
		IdempotencyKey:     req.Msg.GetIdempotencyKey(),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault ExecuteWithdraw: %w", err)
	}
	return connect.NewResponse(&app.SubmitWithdrawResponse{
		Transfer: &app.TransferRecord{
			TransferId:         resp.Msg.GetTransferId(),
			Kind:               app.TransferKind_TRANSFER_KIND_WITHDRAW,
			ExecutionNetwork:   req.Msg.GetExecutionNetwork(),
			DestinationAddress: req.Msg.GetDestinationAddress(),
			AmountUsdc:         req.Msg.GetAmountUsdc(),
			Status:             resp.Msg.GetStatus(),
			TxHash:             resp.Msg.GetTxHash(),
			CreatedAtMs:        resp.Msg.GetSubmittedAtMs(),
		},
	}), nil
}

func (h *accountAppHandler) GetAgentHealth(ctx context.Context, req *connect.Request[app.GetAgentHealthRequest]) (*connect.Response[app.GetAgentHealthResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.VaultGetAgentHealth(ctx, connect.NewRequest(&internalpb.VaultGetAgentHealthRequest{
		SubjectId:        claims.SubjectID,
		AccountId:        req.Msg.GetAccountId(),
		ExecutionNetwork: req.Msg.GetExecutionNetwork(),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault VaultGetAgentHealth: %w", err)
	}
	remaining := (resp.Msg.GetValidUntilMs() - time.Now().UTC().UnixMilli()) / 1000
	if remaining < 0 {
		remaining = 0
	}
	return connect.NewResponse(&app.GetAgentHealthResponse{
		AccountId:        resp.Msg.GetAccountId(),
		AgentAddress:     resp.Msg.GetAgentAddress(),
		Status:           resp.Msg.GetStatus(),
		ValidUntilMs:     resp.Msg.GetValidUntilMs(),
		RenewState:       resp.Msg.GetRenewState(),
		RemainingSeconds: remaining,
	}), nil
}

func (h *accountAppHandler) RequestAgentRenewal(ctx context.Context, req *connect.Request[app.RequestAgentRenewalRequest]) (*connect.Response[app.RequestAgentRenewalResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.VaultForceRotateAgent(ctx, connect.NewRequest(&internalpb.VaultForceRotateAgentRequest{
		AccountId:        req.Msg.GetAccountId(),
		ExecutionNetwork: req.Msg.GetExecutionNetwork(),
		Actor:            claims.SubjectID,
		Reason:           "user_requested_renewal",
		IdempotencyKey:   req.Msg.GetIdempotencyKey(),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault VaultForceRotateAgent: %w", err)
	}
	return connect.NewResponse(&app.RequestAgentRenewalResponse{
		AccountId:  resp.Msg.GetAccountId(),
		RenewState: resp.Msg.GetRenewState(),
		Receipt:    resp.Msg.GetReceipt(),
	}), nil
}

type radarAppHandler struct {
	gw *Gateway
}

var _ appconnect.RadarAppServiceHandler = (*radarAppHandler)(nil)

func (h *radarAppHandler) ListWatchedTraders(ctx context.Context, req *connect.Request[app.ListWatchedTradersRequest]) (*connect.Response[app.ListWatchedTradersResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, _ := parsePagination(req.Msg.GetPagination(), 20)
	net := networkModeString(req.Msg.GetSignalNetwork())
	if net == "" {
		net = "mainnet"
	}
	rows, err := h.gw.deps.PG.ListTraderCandidatesByQueue(ctx, net, "completed", limit)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	out := make([]*app.RadarCandidateItem, 0, len(rows))
	for _, r := range rows {
		out = append(out, &app.RadarCandidateItem{
			TraderAddress:    r.Address,
			SignalNetwork:    parseNetworkMode(r.Network),
			CopyabilityScore: formatFloatPtr(r.CopyabilityScore, 2),
			StyleTags:        nonEmptySlice(r.StyleTag),
			AntiCheatPassed:  r.AntiCheatStatus == "passed",
			RulesetHash:      r.RulesetHash,
			UpdatedAtMs:      r.UpdatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&app.ListWatchedTradersResponse{
		Candidates: out,
		Pagination: &common.PaginationMeta{HasMore: len(out) == int(limit)},
	}), nil
}

func (h *radarAppHandler) GetCandidateDetail(ctx context.Context, req *connect.Request[app.GetCandidateDetailRequest]) (*connect.Response[app.GetCandidateDetailResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	w, err := h.gw.deps.PG.GetWhale(ctx, req.Msg.GetTraderAddress())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&app.GetCandidateDetailResponse{
		Candidate: &app.RadarCandidateItem{
			TraderAddress:    w.Address,
			SignalNetwork:    req.Msg.GetSignalNetwork(),
			Tier:             w.Tier,
			CopyabilityScore: formatFloatPtr(w.CopyabilityScore, 2),
			WinRate:          formatFloatPtr(w.WinRate, 4),
			MaxDrawdownRatio: formatFloatPtr(w.MaxDrawdown, 4),
			StyleTags:        nonEmptySlice(w.StyleTag),
			AntiCheatPassed:  w.AntiCheatStatus == "passed",
			RulesetHash:      w.RulesetHash,
			UpdatedAtMs:      w.UpdatedAt.UTC().UnixMilli(),
		},
		MetricsBreakdownJson: string(w.MetricsSnapshot),
	}), nil
}

func (h *radarAppHandler) ToggleTraderWatchlist(_ context.Context, req *connect.Request[app.ToggleTraderWatchlistRequest]) (*connect.Response[app.ToggleTraderWatchlistResponse], error) {
	return connect.NewResponse(&app.ToggleTraderWatchlistResponse{
		TraderAddress: req.Msg.GetTraderAddress(),
		Watched:       req.Msg.GetWatched(),
		UpdatedAtMs:   time.Now().UTC().UnixMilli(),
	}), nil
}

type copyAppHandler struct {
	gw *Gateway
}

var _ appconnect.CopyServiceHandler = (*copyAppHandler)(nil)

func (h *copyAppHandler) CreateSubscription(ctx context.Context, req *connect.Request[app.CreateSubscriptionRequest]) (*connect.Response[app.CreateSubscriptionResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	execNet := networkModeString(req.Msg.GetExecutionNetwork())
	accounts, err := h.gw.deps.PG.ListAccountsByUser(ctx, claims.SubjectID, execNet)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if len(accounts) == 0 {
		return nil, NewConnectError(connect.CodeFailedPrecondition, "account_missing", "trading account not initialized", false, RequestIDFromContext(ctx))
	}
	chosen := accounts[0]
	for _, acc := range accounts {
		if acc.AccountType == "primary_copy" {
			chosen = acc
			break
		}
	}
	fixedMargin := parseDecimalOrZero(req.Msg.GetFixedMarginUsdc())
	propRatio := parseDecimalOrZero(req.Msg.GetProportionalRatio())
	maxMarginRatio := parseDecimalOrDefault(req.Msg.GetMaxSingleMarginRatio(), decimal.NewFromFloat(0.2))
	stopLoss := parseDecimalOrDefault(req.Msg.GetStopLossPct(), decimal.NewFromFloat(0.05))
	dailyLoss := parseDecimalOrDefault(req.Msg.GetDailyMaxLossPct(), decimal.NewFromFloat(0.1))

	sub, err := h.gw.deps.PG.CreateSubscription(ctx, pg.CreateSubscriptionParams{
		UserID:               claims.SubjectID,
		CopyAccountID:        chosen.ID,
		CopyAccountAddress:   chosen.Address,
		WhaleAddress:         strings.ToLower(req.Msg.GetTargetTraderAddress()),
		SignalNetwork:        networkModeString(req.Msg.GetSignalNetwork()),
		ExecutionNetwork:     execNet,
		CopyMode:             copyModeString(req.Msg.GetCopyMode()),
		FixedMarginUsdc:      fixedMargin,
		ProportionalRatio:    propRatio,
		MaxLeverage:          int32(min(req.Msg.GetMaxLeverage(), 50)),
		MaxSingleMarginRatio: maxMarginRatio,
		MaxOpenSlippageBps:   int32(min(req.Msg.GetMaxOpenSlippageBps(), 150)),
		AntiKnifeFloorBps:    int32(min(req.Msg.GetAntiKnifeFloorBps(), 1000)),
		StopLossPct:          stopLoss,
		DailyMaxLossPct:      dailyLoss,
		RiskPreference:       "balanced",
		DecisionEnabled:      req.Msg.GetDecisionEnabled(),
		ConfigDigest:         DefaultContractDigest,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&app.CreateSubscriptionResponse{
		Subscription: toProtoSubscription(sub),
	}), nil
}

func (h *copyAppHandler) ListSubscriptions(ctx context.Context, _ *connect.Request[app.ListSubscriptionsRequest]) (*connect.Response[app.ListSubscriptionsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	subs, err := h.gw.deps.PG.ListSubscriptionsByUser(ctx, claims.SubjectID)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	out := make([]*app.Subscription, 0, len(subs))
	for _, s := range subs {
		out = append(out, toProtoSubscription(s))
	}
	return connect.NewResponse(&app.ListSubscriptionsResponse{
		Subscriptions: out,
		Pagination:    &common.PaginationMeta{TotalCount: uint64(len(out))},
	}), nil
}

func (h *copyAppHandler) UpdateSubscriptionRisk(ctx context.Context, req *connect.Request[app.UpdateSubscriptionRiskRequest]) (*connect.Response[app.UpdateSubscriptionRiskResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	sub, err := h.gw.deps.PG.UpdateSubscriptionRisk(ctx, pg.UpdateSubscriptionRiskParams{
		ID:                   req.Msg.GetSubscriptionId(),
		UserID:               claims.SubjectID,
		MaxLeverage:          int32(min(req.Msg.GetMaxLeverage(), 50)),
		MaxSingleMarginRatio: parseDecimalOrDefault(req.Msg.GetMaxSingleMarginRatio(), decimal.NewFromFloat(0.2)),
		MaxOpenSlippageBps:   int32(min(req.Msg.GetMaxOpenSlippageBps(), 150)),
		AntiKnifeFloorBps:    int32(min(req.Msg.GetAntiKnifeFloorBps(), 1000)),
		StopLossPct:          parseDecimalOrDefault(req.Msg.GetStopLossPct(), decimal.NewFromFloat(0.05)),
		DailyMaxLossPct:      parseDecimalOrDefault(req.Msg.GetDailyMaxLossPct(), decimal.NewFromFloat(0.1)),
		RiskPreference:       "balanced",
		DecisionEnabled:      req.Msg.GetDecisionEnabled(),
		ConfigDigest:         DefaultContractDigest,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&app.UpdateSubscriptionRiskResponse{
		Subscription: toProtoSubscription(sub),
	}), nil
}

func (h *copyAppHandler) PauseSubscription(ctx context.Context, req *connect.Request[app.PauseSubscriptionRequest]) (*connect.Response[app.PauseSubscriptionResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	if _, err := h.gw.deps.PG.UpdateSubscriptionStatus(ctx, req.Msg.GetSubscriptionId(), claims.SubjectID, "paused"); err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&app.PauseSubscriptionResponse{
		Status: app.SubscriptionStatus_SUBSCRIPTION_STATUS_PAUSED,
	}), nil
}

func (h *copyAppHandler) StopSubscription(ctx context.Context, req *connect.Request[app.StopSubscriptionRequest]) (*connect.Response[app.StopSubscriptionResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	if _, err := h.gw.deps.PG.GetSubscriptionByID(ctx, req.Msg.GetSubscriptionId()); err != nil {
		return nil, MapError(ctx, err)
	}
	// 停跟单必须走独立快轨 EXEC_FAST / fast.copy.urgent，严禁混入 CMD_WORK。
	res, err := SubmitAsyncTask(ctx, h.gw.deps.PG, AsyncSubmitRequest{
		Scope:          "copy_stop",
		UserID:         claims.SubjectID,
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		StreamName:     mq.StreamExecFast,
		Subject:        "fast.copy.urgent",
		TraceID:        RequestIDFromContext(ctx),
		Summary: map[string]any{
			"subscription_id":      req.Msg.GetSubscriptionId(),
			"close_open_positions": req.Msg.GetCloseOpenPositions(),
		},
		PayloadMsg: req.Msg,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if _, statusErr := h.gw.deps.PG.UpdateSubscriptionStatus(ctx, req.Msg.GetSubscriptionId(), claims.SubjectID, "stopping"); statusErr != nil {
		return nil, MapError(ctx, statusErr)
	}
	return connect.NewResponse(&app.StopSubscriptionResponse{
		Receipt: res.Receipt,
		Status:  app.SubscriptionStatus_SUBSCRIPTION_STATUS_STOPPING,
	}), nil
}

func (h *copyAppHandler) ListSignals(ctx context.Context, req *connect.Request[app.ListSignalsRequest]) (*connect.Response[app.ListSignalsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	sub, err := h.ownedSubscription(ctx, claims.SubjectID, req.Msg.GetSubscriptionId())
	if err != nil {
		return nil, err
	}
	limit, _ := parsePagination(req.Msg.GetPagination(), 30)
	rows, err := h.gw.deps.PG.ListRecentSignalsByWhale(ctx, sub.SignalNetwork, sub.WhaleAddress, limit)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.SignalItem, 0, len(rows))
	for _, r := range rows {
		items = append(items, &app.SignalItem{
			SignalId:       r.ID,
			SignalNetwork:  parseNetworkMode(r.SignalNetwork),
			WhaleAddress:   r.WhaleAddress,
			Coin:           r.Coin,
			SignalKind:     r.SignalKind,
			Side:           parseOrderSide(r.Side),
			WhalePx:        r.WhalePx.String(),
			WhaleSz:        r.WhaleSz.String(),
			ClosedPnlUsdc:  r.ClosedPnlUsdc.String(),
			DispatchLane:   r.DispatchLane,
			DispatchStatus: r.DispatchStatus,
			SignalTimeMs:   r.SignalTimeMs,
			IngestedAtMs:   r.IngestedAtMs,
		})
	}
	return connect.NewResponse(&app.ListSignalsResponse{
		Signals:    items,
		Pagination: &common.PaginationMeta{HasMore: len(items) == int(limit)},
	}), nil
}

func (h *copyAppHandler) ListOrders(ctx context.Context, req *connect.Request[app.ListOrdersRequest]) (*connect.Response[app.ListOrdersResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	sub, err := h.ownedSubscription(ctx, claims.SubjectID, req.Msg.GetSubscriptionId())
	if err != nil {
		return nil, err
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	rows, err := h.gw.deps.PG.ListOrdersBySubscription(ctx, sub.ID, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.OrderItem, 0, len(rows))
	for _, r := range rows {
		var effSlip uint32
		if r.EffectiveSlippageBps != nil && *r.EffectiveSlippageBps > 0 {
			effSlip = uint32(*r.EffectiveSlippageBps)
		}
		avgPx := ""
		if r.AvgFillPx != nil {
			avgPx = r.AvgFillPx.String()
		}
		items = append(items, &app.OrderItem{
			OrderId:              r.ID,
			SubscriptionId:       r.SubscriptionID,
			SignalId:             r.SignalID,
			ExecutionNetwork:     parseNetworkMode(r.ExecutionNetwork),
			AccountAddr:          r.AccountAddr,
			Coin:                 r.Coin,
			Leg:                  r.Leg,
			Side:                 parseOrderSide(r.Side),
			ReduceOnly:           r.ReduceOnly,
			Cloid:                r.Cloid,
			EffectiveSlippageBps: effSlip,
			SlippageSource:       r.SlippageSource,
			LimitPx:              r.LimitPx.String(),
			RequestedSz:          r.RequestedSz.String(),
			FilledSz:             r.FilledSz.String(),
			AvgFillPx:            avgPx,
			Status:               parseOrderStatus(r.Status),
			ErrorCode:            r.ErrorCode,
			ErrorMessage:         r.ErrorMessage,
			DecisionId:           r.DecisionID,
			CreatedAtMs:          r.CreatedAt.UTC().UnixMilli(),
			UpdatedAtMs:          r.UpdatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&app.ListOrdersResponse{
		Orders:     items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: len(items) == int(limit)},
	}), nil
}

func (h *copyAppHandler) ListExecutions(ctx context.Context, req *connect.Request[app.ListExecutionsRequest]) (*connect.Response[app.ListExecutionsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	sub, err := h.ownedSubscription(ctx, claims.SubjectID, req.Msg.GetSubscriptionId())
	if err != nil {
		return nil, err
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	rows, err := h.gw.deps.PG.ListExecutionsBySubscription(ctx, sub.ID, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.ExecutionItem, 0, len(rows))
	for _, r := range rows {
		items = append(items, &app.ExecutionItem{
			ExecutionId:      r.ID,
			OrderId:          r.OrderID,
			SubscriptionId:   r.SubscriptionID,
			ExecutionNetwork: parseNetworkMode(r.ExecutionNetwork),
			AccountAddr:      r.AccountAddr,
			Coin:             r.Coin,
			Side:             parseOrderSide(r.Side),
			Px:               r.Px.String(),
			Sz:               r.Sz.String(),
			FeeUsdc:          r.FeeUsdc.String(),
			BuilderFeeUsdc:   r.BuilderFeeUsdc.String(),
			HlTid:            r.HlTid,
			ExecutedAtMs:     r.ExecutedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&app.ListExecutionsResponse{
		Executions: items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: len(items) == int(limit)},
	}), nil
}

func (h *copyAppHandler) ListPositionAllocations(ctx context.Context, req *connect.Request[app.ListPositionAllocationsRequest]) (*connect.Response[app.ListPositionAllocationsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	subs, err := h.gw.deps.PG.ListSubscriptionsByUser(ctx, claims.SubjectID)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	ownedSubs := make(map[string]bool, len(subs))
	accountsSeen := make(map[string]string)
	for _, s := range subs {
		ownedSubs[s.ID] = true
		accountsSeen[s.CopyAccountAddress] = s.ExecutionNetwork
	}
	items := make([]*app.PositionAllocationItem, 0)
	for addr, net := range accountsSeen {
		rows, listErr := h.gw.deps.PG.ListOpenAllocationsByAccount(ctx, net, addr)
		if listErr != nil {
			continue
		}
		for _, r := range rows {
			if !ownedSubs[r.SubscriptionID] {
				continue
			}
			if req.Msg.GetSubscriptionId() != "" && r.SubscriptionID != req.Msg.GetSubscriptionId() {
				continue
			}
			slPx := ""
			if r.StopLossTriggerPx != nil {
				slPx = r.StopLossTriggerPx.String()
			}
			items = append(items, &app.PositionAllocationItem{
				ExecutionNetwork:    parseNetworkMode(r.ExecutionNetwork),
				AccountAddr:         r.AccountAddr,
				Coin:                r.Coin,
				SubscriptionId:      r.SubscriptionID,
				IsolatedAccountId:   r.IsolatedAccountID,
				AllocatedSzi:        r.AllocatedSzi.String(),
				AvgEntryPx:          r.AvgEntryPx.String(),
				RealizedPnlUsdc:     r.RealizedPnlUsdc.String(),
				ActiveStopLossCloid: r.ActiveStopLossCloid,
				StopLossTriggerPx:   slPx,
				LastReconciledAtMs:  r.LastReconciledAt.UTC().UnixMilli(),
				UpdatedAtMs:         r.UpdatedAt.UTC().UnixMilli(),
			})
		}
	}
	return connect.NewResponse(&app.ListPositionAllocationsResponse{
		Allocations: items,
		Pagination:  &common.PaginationMeta{TotalCount: uint64(len(items))},
	}), nil
}

func (h *copyAppHandler) ownedSubscription(ctx context.Context, userID, subID string) (pg.EngineSubscription, error) {
	if h.gw.deps.PG == nil {
		return pg.EngineSubscription{}, MapError(ctx, ErrDependencyUnavailable)
	}
	if strings.TrimSpace(subID) != "" {
		sub, err := h.gw.deps.PG.GetSubscriptionByID(ctx, subID)
		if err != nil {
			return pg.EngineSubscription{}, MapError(ctx, err)
		}
		if sub.UserID != userID {
			return pg.EngineSubscription{}, MapError(ctx, ErrForbidden)
		}
		return sub, nil
	}
	subs, err := h.gw.deps.PG.ListSubscriptionsByUser(ctx, userID)
	if err != nil {
		return pg.EngineSubscription{}, MapError(ctx, err)
	}
	if len(subs) == 0 {
		return pg.EngineSubscription{}, NewConnectError(connect.CodeNotFound, "resource_not_found", "no subscriptions found", false, RequestIDFromContext(ctx))
	}
	return subs[0], nil
}

type decisionAppHandler struct {
	gw *Gateway
}

var _ appconnect.DecisionAppServiceHandler = (*decisionAppHandler)(nil)

func (h *decisionAppHandler) ListMyDecisions(ctx context.Context, req *connect.Request[app.ListMyDecisionsRequest]) (*connect.Response[app.ListMyDecisionsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	fromMs, toMs := extractTimeRange(req.Msg.GetTimeRange(), 7*24*time.Hour)
	limit, _ := parsePagination(req.Msg.GetPagination(), 30)
	rows, err := h.gw.deps.CH.ReadDecisionLogsBySubject(ctx, ch.DecisionLogsQuery{
		Mode:           "live",
		UserID:         claims.SubjectID,
		SubscriptionID: req.Msg.GetSubscriptionId(),
		Coin:           req.Msg.GetCoinFilter(),
		FromMs:         fromMs,
		ToMs:           toMs,
		Limit:          uint32(max(limit, 1)),
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.DecisionRecordItem, 0, len(rows))
	for _, r := range rows {
		var maxSlip uint32
		if r.MaxOpenSlippageBps != nil {
			maxSlip = uint32(*r.MaxOpenSlippageBps)
		}
		items = append(items, &app.DecisionRecordItem{
			DecisionId:          r.DecisionID,
			SignalId:            r.SignalID,
			SubscriptionId:      r.SubscriptionID,
			Coin:                r.Coin,
			Action:              r.FinalAction,
			MaxOpenSlippageBps:  maxSlip,
			DegradedToRuleLayer: r.ModelStatus != "ok",
			QuestionsHash:       r.QuestionsHash,
			DecidedAtMs:         r.AsOfMs,
		})
	}
	return connect.NewResponse(&app.ListMyDecisionsResponse{
		Decisions:  items,
		Pagination: &common.PaginationMeta{HasMore: len(items) == int(limit)},
	}), nil
}

func (h *decisionAppHandler) GetDecisionDetail(ctx context.Context, req *connect.Request[app.GetDecisionDetailRequest]) (*connect.Response[app.GetDecisionDetailResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	nowMs := time.Now().UTC().UnixMilli()
	rows, err := h.gw.deps.CH.ReadDecisionLogsBySubject(ctx, ch.DecisionLogsQuery{
		Mode:   "live",
		UserID: claims.SubjectID,
		FromMs: nowMs - 90*24*time.Hour.Milliseconds(),
		ToMs:   nowMs,
		Limit:  50,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	for _, r := range rows {
		if r.DecisionID == req.Msg.GetDecisionId() {
			return connect.NewResponse(&app.GetDecisionDetailResponse{
				Summary: &app.DecisionRecordItem{
					DecisionId:          r.DecisionID,
					SignalId:            r.SignalID,
					SubscriptionId:      r.SubscriptionID,
					Coin:                r.Coin,
					Action:              r.FinalAction,
					MaxOpenSlippageBps:  uint16PtrToUint32(r.MaxOpenSlippageBps),
					DegradedToRuleLayer: r.ModelStatus != "ok",
					QuestionsHash:       r.QuestionsHash,
					DecidedAtMs:         r.AsOfMs,
				},
				AnswersJson:     r.ResponseJSON,
				AttributionJson: r.FeaturesJSON,
			}), nil
		}
	}
	return nil, NewConnectError(connect.CodeNotFound, "resource_not_found", "decision not found", false, RequestIDFromContext(ctx))
}

func (h *decisionAppHandler) GetMyDailyQuota(ctx context.Context, _ *connect.Request[app.GetMyDailyQuotaRequest]) (*connect.Response[app.GetMyDailyQuotaResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	nowUTC := time.Now().UTC()
	limit := h.gw.deps.DailyQuota
	used := int64(0)
	remaining := limit
	if h.gw.deps.Valkey != nil {
		// 仅只读查询当前用量（cacheHit=true 绝不扣减配额）。
		q, err := h.gw.deps.Valkey.ConsumeQuota(ctx, claims.SubjectID, nowUTC, limit, true)
		if err != nil {
			return nil, MapError(ctx, err)
		}
		used = q.Used
		remaining = q.Remaining
	}
	return connect.NewResponse(&app.GetMyDailyQuotaResponse{
		UtcDate:        nowUTC.Format("2006-01-02"),
		DailyLimit:     uint32(min(max(limit, 0), 1000000)),     //nolint:gosec // 已夹紧非负范围
		UsedCount:      uint32(min(max(used, 0), 1000000)),      //nolint:gosec // 已夹紧非负范围
		RemainingCount: uint32(min(max(remaining, 0), 1000000)), //nolint:gosec // 已夹紧非负范围
	}), nil
}

type backtestAppHandler struct {
	gw *Gateway
}

var _ appconnect.BacktestServiceHandler = (*backtestAppHandler)(nil)

func (h *backtestAppHandler) CreateBacktestJob(ctx context.Context, req *connect.Request[app.CreateBacktestJobRequest]) (*connect.Response[app.CreateBacktestJobResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	// 单用户回测并发锁（Valkey SET NX PX 30m，提交失败 defer 安全释放 Lua）。
	lockKey := "backtest:lock:" + claims.SubjectID
	lockOwner := req.Msg.GetIdempotencyKey()
	locked := false
	if h.gw.deps.Valkey != nil {
		acquired, err := h.gw.deps.Valkey.TryLock(ctx, lockKey, lockOwner, backtestLockTTL)
		if err != nil {
			return nil, MapError(ctx, err)
		}
		if !acquired {
			return nil, MapError(ctx, ErrBacktestLockBusy)
		}
		locked = true
	}
	releaseOnError := true
	defer func() {
		if locked && releaseOnError && h.gw.deps.Valkey != nil {
			if unlockErr := h.gw.deps.Valkey.Unlock(context.WithoutCancel(ctx), lockKey, lockOwner); unlockErr != nil {
				h.gw.deps.Logger.Warn("release backtest lock failed", slog.String("error", unlockErr.Error()))
			}
		}
	}()

	// 入口仅做 UTC 自然日配额预检，绝不提前扣减（命中 prompt_cache 零扣减）。
	if h.gw.deps.Valkey != nil {
		q, err := h.gw.deps.Valkey.ConsumeQuota(ctx, claims.SubjectID, time.Now().UTC(), h.gw.deps.DailyQuota, true)
		if err == nil && q.Used >= q.Limit {
			return nil, MapError(ctx, ErrDailyQuotaExceeded)
		}
	}

	if h.gw.deps.Clients.Backtest != nil {
		cfgJSON := req.Msg.GetConfigSnapshotJson()
		if strings.TrimSpace(cfgJSON) == "" {
			cfgJSON = "{}"
		}
		resp, err := h.gw.deps.Clients.Backtest.SubmitBacktestJobInternal(ctx, connect.NewRequest(&internalpb.SubmitBacktestJobInternalRequest{
			SubjectId:          claims.SubjectID,
			IdempotencyKey:     req.Msg.GetIdempotencyKey(),
			Name:               req.Msg.GetName(),
			Network:            req.Msg.GetNetwork(),
			DatasetSplit:       req.Msg.GetDatasetSplit(),
			TimeRange:          req.Msg.GetTimeRange(),
			ConfigSnapshotJson: cfgJSON,
		}))
		if err != nil {
			return nil, fmt.Errorf("backtest SubmitBacktestJobInternal: %w", err)
		}
		releaseOnError = false
		return connect.NewResponse(&app.CreateBacktestJobResponse{
			Job: &app.BacktestJob{
				JobId:        resp.Msg.GetJobId(),
				Name:         req.Msg.GetName(),
				Network:      req.Msg.GetNetwork(),
				DatasetSplit: req.Msg.GetDatasetSplit(),
				Status:       app.BacktestJobStatus_BACKTEST_JOB_STATUS_CREATED,
				StateEpoch:   resp.Msg.GetStateEpoch(),
			},
			Receipt: resp.Msg.GetReceipt(),
		}), nil
	}

	res, err := SubmitAsyncTask(ctx, h.gw.deps.PG, AsyncSubmitRequest{
		Scope:          "backtest",
		UserID:         claims.SubjectID,
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		StreamName:     mq.StreamCmdWork,
		Subject:        "cmd.backtest.submit",
		TraceID:        RequestIDFromContext(ctx),
		Summary: map[string]any{
			"name":                  req.Msg.GetName(),
			"dataset_split":         req.Msg.GetDatasetSplit(),
			"max_open_slippage_bps": req.Msg.GetMaxOpenSlippageBps(),
		},
		PayloadMsg: req.Msg,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	releaseOnError = false
	return connect.NewResponse(&app.CreateBacktestJobResponse{
		Receipt: res.Receipt,
	}), nil
}

func (h *backtestAppHandler) GetBacktestJob(ctx context.Context, req *connect.Request[app.GetBacktestJobRequest]) (*connect.Response[app.GetBacktestJobResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	job, err := h.gw.deps.PG.GetBacktestJob(ctx, req.Msg.GetJobId())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if job.UserID != claims.SubjectID && !claims.IsAdmin() {
		return nil, MapError(ctx, ErrForbidden)
	}
	return connect.NewResponse(&app.GetBacktestJobResponse{Job: toProtoBacktestJob(job)}), nil
}

func (h *backtestAppHandler) ListBacktestJobs(ctx context.Context, req *connect.Request[app.ListBacktestJobsRequest]) (*connect.Response[app.ListBacktestJobsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 20)
	jobs, err := h.gw.deps.PG.ListBacktestJobsByUser(ctx, claims.SubjectID, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.BacktestJob, 0, len(jobs))
	for _, j := range jobs {
		items = append(items, toProtoBacktestJob(j))
	}
	return connect.NewResponse(&app.ListBacktestJobsResponse{
		Jobs:       items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: len(items) == int(limit)},
	}), nil
}

func (h *backtestAppHandler) PauseBacktestJob(ctx context.Context, req *connect.Request[app.PauseBacktestJobRequest]) (*connect.Response[app.PauseBacktestJobResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Backtest == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Backtest.PauseBacktestJobInternal(ctx, connect.NewRequest(&internalpb.PauseBacktestJobInternalRequest{
		JobId:     req.Msg.GetJobId(),
		SubjectId: claims.SubjectID,
		Reason:    "user_pause",
	}))
	if err != nil {
		return nil, fmt.Errorf("backtest PauseBacktestJobInternal: %w", err)
	}
	return connect.NewResponse(&app.PauseBacktestJobResponse{
		Status:     parseBacktestStatus(resp.Msg.GetStatus()),
		StateEpoch: resp.Msg.GetStateEpoch(),
	}), nil
}

func (h *backtestAppHandler) ResumeBacktestJob(ctx context.Context, req *connect.Request[app.ResumeBacktestJobRequest]) (*connect.Response[app.ResumeBacktestJobResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Backtest == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Backtest.ResumeBacktestJobInternal(ctx, connect.NewRequest(&internalpb.ResumeBacktestJobInternalRequest{
		JobId:     req.Msg.GetJobId(),
		SubjectId: claims.SubjectID,
	}))
	if err != nil {
		return nil, fmt.Errorf("backtest ResumeBacktestJobInternal: %w", err)
	}
	return connect.NewResponse(&app.ResumeBacktestJobResponse{
		Status:     parseBacktestStatus(resp.Msg.GetStatus()),
		StateEpoch: resp.Msg.GetStateEpoch(),
	}), nil
}

func (h *backtestAppHandler) CancelBacktestJob(ctx context.Context, req *connect.Request[app.CancelBacktestJobRequest]) (*connect.Response[app.CancelBacktestJobResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Backtest == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Backtest.CancelBacktestJobInternal(ctx, connect.NewRequest(&internalpb.CancelBacktestJobInternalRequest{
		JobId:     req.Msg.GetJobId(),
		SubjectId: claims.SubjectID,
		Reason:    req.Msg.GetReason(),
	}))
	if err != nil {
		return nil, fmt.Errorf("backtest CancelBacktestJobInternal: %w", err)
	}
	return connect.NewResponse(&app.CancelBacktestJobResponse{
		Status:     parseBacktestStatus(resp.Msg.GetStatus()),
		StateEpoch: resp.Msg.GetStateEpoch(),
	}), nil
}

func (h *backtestAppHandler) ListBacktestOperations(ctx context.Context, req *connect.Request[app.ListBacktestOperationsRequest]) (*connect.Response[app.ListBacktestOperationsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	job, err := h.gw.deps.PG.GetBacktestJob(ctx, req.Msg.GetJobId())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if job.UserID != claims.SubjectID && !claims.IsAdmin() {
		return nil, MapError(ctx, ErrForbidden)
	}
	limit, _ := parsePagination(req.Msg.GetPagination(), 50)
	events, err := h.gw.deps.PG.ListBacktestJobEventsAfter(ctx, job.ID, 0, limit)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.BacktestOperationItem, 0, len(events))
	for _, ev := range events {
		items = append(items, &app.BacktestOperationItem{
			Seq:         ev.Seq,
			EventType:   ev.EventType,
			PayloadJson: string(ev.PayloadJSON),
			CreatedAtMs: ev.CreatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&app.ListBacktestOperationsResponse{
		Operations: items,
		Pagination: &common.PaginationMeta{HasMore: len(items) == int(limit)},
	}), nil
}

func (h *backtestAppHandler) WatchBacktestJob(ctx context.Context, req *connect.Request[app.WatchBacktestJobRequest], srv *connect.ServerStream[app.WatchBacktestJobResponse]) error {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG != nil {
		job, err := h.gw.deps.PG.GetBacktestJob(ctx, req.Msg.GetJobId())
		if err != nil {
			return MapError(ctx, err)
		}
		if job.UserID != claims.SubjectID && !claims.IsAdmin() {
			return MapError(ctx, ErrForbidden)
		}
	}
	topic := "backtest." + req.Msg.GetJobId()
	if err := h.gw.hub.Serve(ctx, claims, []string{topic}, req.Msg.GetLastEventId(), func(env *stream.StreamEnvelope) error {
		return srv.Send(&app.WatchBacktestJobResponse{Envelope: env})
	}); err != nil {
		return fmt.Errorf("watch backtest job stream: %w", err)
	}
	return nil
}

type streamTicketAppHandler struct {
	gw *Gateway
}

var _ appconnect.StreamTicketServiceHandler = (*streamTicketAppHandler)(nil)

func (h *streamTicketAppHandler) IssueStreamTicket(ctx context.Context, req *connect.Request[app.IssueStreamTicketRequest]) (*connect.Response[app.IssueStreamTicketResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	ticket, expiresAt, accepted, err := h.gw.hub.IssueTicket(ctx, claims, req.Msg.GetTopics(), valkey.DefaultStreamTicketTTL)
	if err != nil {
		return nil, NewConnectError(connect.CodePermissionDenied, "forbidden_topic", err.Error(), false, RequestIDFromContext(ctx))
	}
	return connect.NewResponse(&app.IssueStreamTicketResponse{
		Ticket:         ticket,
		ExpiresAtMs:    expiresAt.UTC().UnixMilli(),
		AcceptedTopics: accepted,
	}), nil
}

func (h *streamTicketAppHandler) GetMyTask(ctx context.Context, req *connect.Request[app.GetMyTaskRequest]) (*connect.Response[app.GetMyTaskResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	task, err := h.gw.deps.PG.GetAsyncTaskByID(ctx, req.Msg.GetTaskId())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if task.UserID != claims.SubjectID && !claims.IsAdmin() {
		return nil, MapError(ctx, ErrForbidden)
	}
	var errDetail *common.ErrorDetail
	if task.ErrorCode != "" || task.ErrorMessage != "" {
		errDetail = &common.ErrorDetail{Code: task.ErrorCode, Message: task.ErrorMessage, TraceId: task.TraceID}
	}
	return connect.NewResponse(&app.GetMyTaskResponse{
		TaskId:            task.TaskID,
		Scope:             task.Scope,
		Status:            mapAsyncTaskStatus(task.Status),
		ProgressPct:       uint32(max(task.ProgressPct, 0)),
		ProgressMessage:   task.ProgressMessage,
		ResultSummaryJson: string(task.ResultSummaryJSON),
		Error:             errDetail,
		CreatedAtMs:       task.CreatedAt.UTC().UnixMilli(),
		UpdatedAtMs:       task.UpdatedAt.UTC().UnixMilli(),
	}), nil
}

func (h *streamTicketAppHandler) WatchMyEvents(ctx context.Context, req *connect.Request[app.WatchMyEventsRequest], srv *connect.ServerStream[app.WatchMyEventsResponse]) error {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if err := h.gw.hub.Serve(ctx, claims, req.Msg.GetTopics(), req.Msg.GetLastEventId(), func(env *stream.StreamEnvelope) error {
		return srv.Send(&app.WatchMyEventsResponse{Envelope: env})
	}); err != nil {
		return fmt.Errorf("watch my events stream: %w", err)
	}
	return nil
}

func toProtoSubscription(s pg.EngineSubscription) *app.Subscription {
	tp := ""
	if s.TakeProfitPct != nil {
		tp = s.TakeProfitPct.String()
	}
	return &app.Subscription{
		SubscriptionId:       s.ID,
		CopyAccountId:        s.CopyAccountID,
		CopyAccountAddress:   s.CopyAccountAddress,
		TargetTraderAddress:  s.WhaleAddress,
		SignalNetwork:        parseNetworkMode(s.SignalNetwork),
		ExecutionNetwork:     parseNetworkMode(s.ExecutionNetwork),
		CopyMode:             parseCopyMode(s.CopyMode),
		FixedMarginUsdc:      s.FixedMarginUsdc.String(),
		ProportionalRatio:    s.ProportionalRatio.String(),
		MaxLeverage:          uint32(max(s.MaxLeverage, 0)),
		MaxSingleMarginRatio: s.MaxSingleMarginRatio.String(),
		MaxOpenSlippageBps:   uint32(max(s.MaxOpenSlippageBps, 0)),
		AntiKnifeFloorBps:    uint32(max(s.AntiKnifeFloorBps, 0)),
		StopLossPct:          s.StopLossPct.String(),
		TakeProfitPct:        tp,
		DailyMaxLossPct:      s.DailyMaxLossPct.String(),
		DecisionEnabled:      s.DecisionEnabled,
		Status:               parseSubscriptionStatus(s.Status),
		ConfigDigest:         s.ConfigDigest,
		CreatedAtMs:          s.CreatedAt.UTC().UnixMilli(),
		UpdatedAtMs:          s.UpdatedAt.UTC().UnixMilli(),
	}
}

func toProtoBacktestJob(j pg.BacktestJob) *app.BacktestJob {
	var totalEst uint64
	if j.TotalEventsEst != nil && *j.TotalEventsEst > 0 {
		totalEst = uint64(*j.TotalEventsEst)
	}
	var startedMs, completedMs int64
	if j.StartedAt != nil {
		startedMs = j.StartedAt.UTC().UnixMilli()
	}
	if j.CompletedAt != nil {
		completedMs = j.CompletedAt.UTC().UnixMilli()
	}
	return &app.BacktestJob{
		JobId:              j.ID,
		Name:               j.Name,
		Network:            parseNetworkMode(j.Network),
		DatasetSplit:       j.DatasetSplit,
		Status:             parseBacktestStatus(j.Status),
		TimeRange:          &common.TimeRange{StartMs: j.WindowStartMs, EndMs: j.WindowEndMs},
		ConfigSnapshotJson: string(j.ConfigSnapshot),
		ProgressPct:        j.ProgressPct.String(),
		ProcessedEvents:    uint64(max(j.ProcessedEvents, 0)),
		TotalEventsEst:     totalEst,
		StateEpoch:         uint64(max(j.StateEpoch, 0)),
		ArtifactPath:       j.ArtifactPath,
		SummaryMetricsJson: string(j.SummaryMetrics),
		ErrorMessage:       j.ErrorMessage,
		StartedAtMs:        startedMs,
		CompletedAtMs:      completedMs,
		CreatedAtMs:        j.CreatedAt.UTC().UnixMilli(),
		UpdatedAtMs:        j.UpdatedAt.UTC().UnixMilli(),
	}
}

func parseNetworkMode(raw string) common.NetworkMode {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "mainnet":
		return common.NetworkMode_NETWORK_MODE_MAINNET
	case "testnet":
		return common.NetworkMode_NETWORK_MODE_TESTNET
	default:
		return common.NetworkMode_NETWORK_MODE_UNSPECIFIED
	}
}

func networkModeString(m common.NetworkMode) string {
	switch m {
	case common.NetworkMode_NETWORK_MODE_MAINNET:
		return "mainnet"
	case common.NetworkMode_NETWORK_MODE_TESTNET:
		return "testnet"
	case common.NetworkMode_NETWORK_MODE_UNSPECIFIED:
		return ""
	default:
		return ""
	}
}

func copyModeString(m app.CopyMode) string {
	switch m {
	case app.CopyMode_COPY_MODE_FIXED_AMOUNT:
		return "fixed_amount"
	case app.CopyMode_COPY_MODE_PROPORTIONAL:
		return "proportional"
	case app.CopyMode_COPY_MODE_UNSPECIFIED:
		return "fixed_amount"
	default:
		return "fixed_amount"
	}
}

func parseCopyMode(raw string) app.CopyMode {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "proportional":
		return app.CopyMode_COPY_MODE_PROPORTIONAL
	case "fixed_amount":
		return app.CopyMode_COPY_MODE_FIXED_AMOUNT
	default:
		return app.CopyMode_COPY_MODE_UNSPECIFIED
	}
}

func parseSubscriptionStatus(raw string) app.SubscriptionStatus {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "active":
		return app.SubscriptionStatus_SUBSCRIPTION_STATUS_ACTIVE
	case "pausing":
		return app.SubscriptionStatus_SUBSCRIPTION_STATUS_PAUSING
	case "paused":
		return app.SubscriptionStatus_SUBSCRIPTION_STATUS_PAUSED
	case "stopping":
		return app.SubscriptionStatus_SUBSCRIPTION_STATUS_STOPPING
	case "stopped":
		return app.SubscriptionStatus_SUBSCRIPTION_STATUS_STOPPED
	case "circuit_broken":
		return app.SubscriptionStatus_SUBSCRIPTION_STATUS_CIRCUIT_BROKEN
	default:
		return app.SubscriptionStatus_SUBSCRIPTION_STATUS_UNSPECIFIED
	}
}

func parseOrderSide(raw string) common.OrderSide {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "B", "BUY":
		return common.OrderSide_ORDER_SIDE_BUY
	case "A", "S", "SELL":
		return common.OrderSide_ORDER_SIDE_SELL
	default:
		return common.OrderSide_ORDER_SIDE_UNSPECIFIED
	}
}

func parseOrderStatus(raw string) app.OrderStatus {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "received":
		return app.OrderStatus_ORDER_STATUS_RECEIVED
	case "evaluating":
		return app.OrderStatus_ORDER_STATUS_EVALUATING
	case "ready_to_submit":
		return app.OrderStatus_ORDER_STATUS_READY_TO_SUBMIT
	case "submitting":
		return app.OrderStatus_ORDER_STATUS_SUBMITTING
	case "submitted_pending_verify":
		return app.OrderStatus_ORDER_STATUS_SUBMITTED_PENDING_VERIFY
	case "filled":
		return app.OrderStatus_ORDER_STATUS_FILLED
	case "partial":
		return app.OrderStatus_ORDER_STATUS_PARTIAL
	case "canceled", "cancelled":
		return app.OrderStatus_ORDER_STATUS_CANCELED
	case "expired_safe":
		return app.OrderStatus_ORDER_STATUS_EXPIRED_SAFE
	case "rejected":
		return app.OrderStatus_ORDER_STATUS_REJECTED
	case "aborted_superseded":
		return app.OrderStatus_ORDER_STATUS_ABORTED_SUPERSEDED
	default:
		return app.OrderStatus_ORDER_STATUS_UNSPECIFIED
	}
}

func parseBacktestStatus(raw string) app.BacktestJobStatus {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "created", "accepted", "pending":
		return app.BacktestJobStatus_BACKTEST_JOB_STATUS_CREATED
	case "running":
		return app.BacktestJobStatus_BACKTEST_JOB_STATUS_RUNNING
	case "paused":
		return app.BacktestJobStatus_BACKTEST_JOB_STATUS_PAUSED
	case "completed", "succeeded":
		return app.BacktestJobStatus_BACKTEST_JOB_STATUS_COMPLETED
	case "cancelled", "canceled":
		return app.BacktestJobStatus_BACKTEST_JOB_STATUS_CANCELLED
	case "failed":
		return app.BacktestJobStatus_BACKTEST_JOB_STATUS_FAILED
	default:
		return app.BacktestJobStatus_BACKTEST_JOB_STATUS_UNSPECIFIED
	}
}

func parseDecimalOrZero(raw string) decimal.Decimal {
	d, err := decimal.NewFromString(strings.TrimSpace(raw))
	if err != nil {
		return decimal.Zero
	}
	return d
}

func parseDecimalOrDefault(raw string, def decimal.Decimal) decimal.Decimal {
	if strings.TrimSpace(raw) == "" {
		return def
	}
	d, err := decimal.NewFromString(strings.TrimSpace(raw))
	if err != nil {
		return def
	}
	return d
}

func uint16PtrToUint32(v *uint16) uint32 {
	if v == nil {
		return 0
	}
	return uint32(*v)
}

func nonEmptySlice(val string) []string {
	if strings.TrimSpace(val) == "" {
		return []string{}
	}
	return []string{val}
}

var _ = strconv.Itoa
