package controller

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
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
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/pkg/hlsdk"
	"github.com/google/uuid"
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
	var accounts []pg.VaultAccount
	for _, net := range []string{"testnet", "mainnet"} {
		list, err := h.gw.deps.PG.ListAccountsByUser(ctx, claims.SubjectID, net)
		if err != nil {
			return nil, MapError(ctx, err)
		}
		accounts = append(accounts, list...)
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
	type builderFeeCfg struct {
		Enabled       bool   `json:"enabled"`
		ActiveAddress string `json:"active_address"`
		FeeTenthsBps  uint32 `json:"fee_tenths_bps"`
	}
	loadBF := func(net string) (builderFeeCfg, bool, uint64) {
		var cfg builderFeeCfg
		row, rErr := h.gw.deps.PG.GetActiveRuntimeConfig(ctx, "engine.builder_fee."+net)
		if rErr != nil {
			return cfg, false, 0
		}
		if json.Unmarshal(row.ValueJSON, &cfg) != nil || !cfg.Enabled || strings.TrimSpace(cfg.ActiveAddress) == "" {
			return cfg, false, 0
		}
		apiURL := hlsdk.MainnetAPIURL
		if net == "testnet" {
			apiURL = hlsdk.TestnetAPIURL
		}
		client := hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: apiURL, HTTPClient: &http.Client{Timeout: 1500 * time.Millisecond}})
		if strings.TrimSpace(claims.WalletAddress) == "" {
			return cfg, false, 0
		}
		qCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		defer cancel()
		maxFee, mErr := client.MaxBuilderFee(qCtx, strings.ToLower(claims.WalletAddress), strings.ToLower(strings.TrimSpace(cfg.ActiveAddress)))
		if mErr != nil {
			return cfg, false, 0
		}
		return cfg, maxFee >= uint64(cfg.FeeTenthsBps), maxFee
	}
	mnBF, mnApproved, mnMaxFee := loadBF("mainnet")
	tnBF, tnApproved, tnMaxFee := loadBF("testnet")
	return connect.NewResponse(&app.GetMyProfileResponse{
		SubjectId:                     claims.SubjectID,
		WalletAddress:                 claims.WalletAddress,
		Roles:                         claims.Roles,
		FundingAddress:                fundingAddr,
		Accounts:                      items,
		DefaultMaxSingleMarginRatio:   "0.2000",
		HardMaxSingleMarginRatio:      "0.5000",
		DefaultMaxOpenSlippageBps:     50,
		BuilderFeeEnabled:             mnBF.Enabled,
		BuilderAddress:                mnBF.ActiveAddress,
		BuilderFeeTenthsBps:           mnBF.FeeTenthsBps,
		BuilderFeeApproved:            mnApproved,
		ApprovedBuilderMaxFee:         mnMaxFee,
		TestnetBuilderFeeEnabled:      tnBF.Enabled,
		TestnetBuilderAddress:         tnBF.ActiveAddress,
		TestnetBuilderFeeTenthsBps:    tnBF.FeeTenthsBps,
		TestnetBuilderFeeApproved:     tnApproved,
		TestnetApprovedBuilderMaxFee:  tnMaxFee,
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
	netFilter := networkModeString(req.Msg.GetExecutionNetworkFilter())
	kindFilter := req.Msg.GetKindFilter()
	items := make([]*app.TransferRecord, 0, len(rows))
	for _, r := range rows {
		if netFilter != "" && r.Network != netFilter {
			continue
		}
		kind := parseTransferKind(r.TransferType)
		if kindFilter != app.TransferKind_TRANSFER_KIND_UNSPECIFIED && kind != kindFilter {
			continue
		}
		items = append(items, &app.TransferRecord{
			TransferId:         r.ID,
			Kind:               kind,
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

func (h *accountAppHandler) RequestInternalTransfer(ctx context.Context, _ *connect.Request[app.RequestInternalTransferRequest]) (*connect.Response[app.RequestInternalTransferResponse], error) {
	if _, ok := ClaimsFromContext(ctx); !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	return nil, NewConnectError(
		connect.CodeFailedPrecondition,
		"non_custodial_mode",
		"当前为纯非托管架构，平台不托管资金；资金全程保留在您自己的 Hyperliquid 钱包中，无需内部划转。",
		false,
		RequestIDFromContext(ctx),
	)
}

func (h *accountAppHandler) SubmitWithdraw(ctx context.Context, _ *connect.Request[app.SubmitWithdrawRequest]) (*connect.Response[app.SubmitWithdrawResponse], error) {
	if _, ok := ClaimsFromContext(ctx); !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	return nil, NewConnectError(
		connect.CodeFailedPrecondition,
		"non_custodial_mode",
		"当前为纯非托管架构，平台不支持后端代签提现；提币请直接在前端使用您的钱包直连 Hyperliquid 提交 withdraw3。",
		false,
		RequestIDFromContext(ctx),
	)
}

func (h *accountAppHandler) GetAgentHealth(ctx context.Context, req *connect.Request[app.GetAgentHealthRequest]) (*connect.Response[app.GetAgentHealthResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.PG != nil {
		acc, err := h.gw.deps.PG.GetAccountByID(ctx, req.Msg.GetAccountId())
		if err != nil {
			return nil, MapError(ctx, err)
		}
		if acc.UserID != claims.SubjectID && !claims.IsAdmin() {
			return nil, MapError(ctx, ErrForbidden)
		}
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
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	acc, err := h.gw.deps.PG.GetAccountByID(ctx, req.Msg.GetAccountId())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if acc.UserID != claims.SubjectID && !claims.IsAdmin() {
		return nil, MapError(ctx, ErrForbidden)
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
	limit, offset := parsePagination(req.Msg.GetPagination(), 200)
	dirFilter := normalizeDirectionFilter(req.Msg.GetDirectionFilter())
	net := networkModeString(req.Msg.GetSignalNetwork())
	if net == "" {
		net = strings.ToLower(strings.TrimSpace(h.gw.deps.DefaultSignalNetwork))
		if net == "" {
			net = "mainnet"
		}
	}
	out := make([]*app.RadarCandidateItem, 0, int(limit))
	seen := make(map[string]bool, int(limit))

	// 严禁把 eliminated 或不上不下的混子混入已登录锦鲤池。
	whales, err := h.gw.deps.PG.ListWhalesByStatusesFilter(ctx, []string{"whitelisted"}, "", dirFilter, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	for _, w := range whales {
		addr := strings.ToLower(strings.TrimSpace(w.Address))
		if addr == "" || seen[addr] {
			continue
		}
		seen[addr] = true
		snap := parseWhaleMetricsSnapshot(w.MetricsSnapshot)
		dir := strings.ToLower(strings.TrimSpace(w.FollowDirection))
		if dir != "reverse" {
			if snap.FollowDirection == "reverse" {
				dir = "reverse"
			} else {
				dir = "forward"
			}
		}
		activeCoins := snap.ActiveCoins
		if activeCoins == nil {
			activeCoins = []string{}
		}
		out = append(out, &app.RadarCandidateItem{
			TraderAddress:    w.Address,
			SignalNetwork:    parseNetworkMode(net),
			Tier:             w.Tier,
			CopyabilityScore: formatFloatPtr(w.CopyabilityScore, 2),
			ReturnRatio:      snap.ReturnRatio,
			MaxDrawdownRatio: formatFloatPtr(w.MaxDrawdown, 4),
			WinRate:          formatFloatPtr(w.WinRate, 4),
			ProfitFactor:     snap.ProfitFactor,
			StyleTags:        nonEmptySlice(w.StyleTag),
			AntiCheatPassed:  w.AntiCheatStatus == "passed",
			RulesetHash:      w.RulesetHash,
			UpdatedAtMs:      w.UpdatedAt.UTC().UnixMilli(),
			Trades_7D:        snap.Trades7d,
			Trades_90D:       snap.Trades90d,
			SampleTrades:     snap.SampleTrades,
			DistinctCoins:    snap.ActiveCoinCount,
			NetPnlUsdc:       snap.NetPnlUSDC,
			AccountValueUsdc: snap.AccountValueUSDC,
			RoiReliable:      snap.ROIReliable,
			FillsTruncated:   snap.FillsTruncated,
			FollowDirection:  dir,
			ActiveCoins:      activeCoins,
		})
	}
	return connect.NewResponse(&app.ListWatchedTradersResponse{
		Candidates: out,
		Pagination: &common.PaginationMeta{
			NextCursor: nextCursor(offset, limit, len(whales)),
			HasMore:    len(whales) == int(limit),
			TotalCount: uint64(len(out)),
		},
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
	if execNet == "" {
		execNet = strings.ToLower(strings.TrimSpace(h.gw.deps.DefaultExecutionNetwork))
		if execNet == "" {
			execNet = "testnet"
		}
	}
	sigNet := networkModeString(req.Msg.GetSignalNetwork())
	if sigNet == "" {
		sigNet = strings.ToLower(strings.TrimSpace(h.gw.deps.DefaultSignalNetwork))
		if sigNet == "" {
			sigNet = "mainnet"
		}
	}
	accounts, err := h.gw.deps.PG.ListAccountsByUser(ctx, claims.SubjectID, execNet)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if len(accounts) == 0 {
		return nil, NewConnectError(connect.CodeFailedPrecondition, "account_missing", "trading account not initialized", false, RequestIDFromContext(ctx))
	}
	chosen := accounts[0]
	foundPreferred := false
	for _, acc := range accounts {
		if acc.AccountType == "primary_copy" {
			chosen = acc
			foundPreferred = true
			break
		}
	}
	if !foundPreferred {
		for _, acc := range accounts {
			if acc.AccountType == "funding" {
				chosen = acc
				break
			}
		}
	}
	fixedMargin := parseDecimalOrZero(req.Msg.GetFixedMarginUsdc())
	propRatio := parseDecimalOrZero(req.Msg.GetProportionalRatio())
	maxMarginRatio := parseDecimalOrDefault(req.Msg.GetMaxSingleMarginRatio(), decimal.NewFromFloat(0.2))
	stopLoss := parseDecimalOrDefault(req.Msg.GetStopLossPct(), decimal.NewFromFloat(0.05))
	dailyLoss := parseDecimalOrDefault(req.Msg.GetDailyMaxLossPct(), decimal.NewFromFloat(0.1))

	maxSlipBps := int32(min(req.Msg.GetMaxOpenSlippageBps(), 150))
	if maxSlipBps <= 0 {
		maxSlipBps = 50
	}
	followDir := normalizeDirectionFilter(req.Msg.GetFollowDirection())
	targetAddr := strings.ToLower(strings.TrimSpace(req.Msg.GetTargetTraderAddress()))
	// 硬护栏：明灯必须强制反向跟单，锦鲤必须正向跟单（以雷达库真源为准）。
	if w, wErr := h.gw.deps.PG.GetWhale(ctx, targetAddr); wErr == nil {
		if dbDir := normalizeDirectionFilter(w.FollowDirection); dbDir != "" {
			followDir = dbDir
		}
	}
	if followDir == "" {
		followDir = "forward"
	}
	// 硬护栏：同一跟单执行账户严禁同时混用锦鲤（正向）与明灯（反向）活跃订阅。
	if existingSubs, sErr := h.gw.deps.PG.ListSubscriptionsByUser(ctx, claims.SubjectID); sErr == nil {
		for _, es := range existingSubs {
			if es.Status != "active" || es.CopyAccountID != chosen.ID || !strings.EqualFold(es.ExecutionNetwork, execNet) {
				continue
			}
			esDir := normalizeDirectionFilter(es.FollowDirection)
			if esDir == "" {
				esDir = "forward"
			}
			if esDir != followDir {
				return nil, NewConnectError(
					connect.CodeFailedPrecondition,
					"mixed_koi_beacon_subscription_not_allowed",
					"同一跟单账户不能同时混用锦鲤（正向）与明灯（反向）订阅，请先停止现有异向订阅后再切换",
					false,
					RequestIDFromContext(ctx),
				)
			}
		}
	}
	sub, err := h.gw.deps.PG.CreateSubscription(ctx, pg.CreateSubscriptionParams{
		UserID:               claims.SubjectID,
		CopyAccountID:        chosen.ID,
		CopyAccountAddress:   chosen.Address,
		WhaleAddress:         targetAddr,
		SignalNetwork:        sigNet,
		ExecutionNetwork:     execNet,
		CopyMode:             copyModeString(req.Msg.GetCopyMode()),
		FollowDirection:      followDir,
		FixedMarginUsdc:      fixedMargin,
		ProportionalRatio:    propRatio,
		MaxLeverage:          int32(min(max(req.Msg.GetMaxLeverage(), 1), 50)),
		MaxSingleMarginRatio: maxMarginRatio,
		MaxOpenSlippageBps:   maxSlipBps,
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
	sub, err := h.ownedSubscription(ctx, claims.SubjectID, req.Msg.GetSubscriptionId())
	if err != nil {
		return nil, err
	}
	// 停跟单必须在单一 PG 事务内更新为 DB 合法状态（paused/stopped）并投递 EXEC_FAST 合法 JSON 载荷。
	targetStatus := "paused"
	protoStatus := app.SubscriptionStatus_SUBSCRIPTION_STATUS_PAUSED
	if req.Msg.GetCloseOpenPositions() {
		targetStatus = "stopped"
		protoStatus = app.SubscriptionStatus_SUBSCRIPTION_STATUS_STOPPED
	}
	taskID := uuid.NewString()
	nowMs := time.Now().UTC().UnixMilli()
	reqID := RequestIDFromContext(ctx)
	coinsToClose := []string{}
	if req.Msg.GetCloseOpenPositions() {
		if allocs, aErr := h.gw.deps.PG.ListOpenAllocationsByAccount(ctx, sub.ExecutionNetwork, sub.CopyAccountAddress); aErr == nil {
			seenCoin := make(map[string]struct{}, len(allocs))
			for _, a := range allocs {
				if a.SubscriptionID != sub.ID {
					continue
				}
				c := strings.TrimSpace(a.Coin)
				if c == "" {
					continue
				}
				key := strings.ToUpper(c)
				if _, dup := seenCoin[key]; !dup {
					seenCoin[key] = struct{}{}
					coinsToClose = append(coinsToClose, c)
				}
			}
		}
	}
	// 仅在 close_open_positions=true 时向 fast.copy.urgent 投递带 subscription_id 的精准 manual_close 信号；
	// 严禁在仅暂停不开仓时向紧急轨投递 coin="ALL" 垃圾信号。
	summaryJSON, marshalErr := json.Marshal(map[string]any{
		"subscription_id":      sub.ID,
		"close_open_positions": req.Msg.GetCloseOpenPositions(),
		"coins_to_close":       coinsToClose,
	})
	if marshalErr != nil {
		return nil, MapError(ctx, marshalErr)
	}
	info := buildinfo.Snapshot("gateway")
	type closeOutboxMsg struct {
		eventID  string
		envBytes []byte
	}
	outboxMsgs := make([]closeOutboxMsg, 0, len(coinsToClose))
	for i, coin := range coinsToClose {
		evID := taskID
		if i > 0 {
			evID = uuid.NewString()
		}
		wireJSON, mErr := json.Marshal(map[string]any{
			"signal_id":       evID,
			"signal_network":  sub.SignalNetwork,
			"whale_address":   sub.WhaleAddress,
			"coin":            coin,
			"signal_kind":     "manual_close",
			"side":            "sell",
			"whale_px":        "1",
			"whale_sz":        "1",
			"signal_time_ms":  nowMs,
			"contract_digest": DefaultContractDigest,
			"subscription_id": sub.ID,
			"close_positions": req.Msg.GetCloseOpenPositions(),
		})
		if mErr != nil {
			return nil, MapError(ctx, mErr)
		}
		eb, envErr := envelope.Marshal(&internalpb.MessageEnvelope{
			MessageId:         evID,
			ContentType:       "application/json",
			SchemaFingerprint: DefaultContractDigest,
			ProducedAtMs:      nowMs,
			ProducerBuildSha:  info.GitSHA,
			Payload:           wireJSON,
		})
		if envErr != nil {
			return nil, MapError(ctx, envErr)
		}
		outboxMsgs = append(outboxMsgs, closeOutboxMsg{eventID: evID, envBytes: eb})
	}
	var receipt *common.AsyncTaskReceipt
	txErr := h.gw.deps.PG.RunInTx(ctx, func(txCtx context.Context) error {
		if _, statusErr := h.gw.deps.PG.UpdateSubscriptionStatus(txCtx, sub.ID, claims.SubjectID, targetStatus); statusErr != nil {
			return fmt.Errorf("update subscription status: %w", statusErr)
		}
		task, insErr := h.gw.deps.PG.InsertAsyncTask(txCtx, pg.InsertAsyncTaskParams{
			TaskID:             taskID,
			Scope:              "copy_stop",
			UserID:             claims.SubjectID,
			IdempotencyKey:     strings.TrimSpace(req.Msg.GetIdempotencyKey()),
			PayloadSha256:      sha256Hex(summaryJSON),
			RequestSummaryJSON: summaryJSON,
			ConfigDigest:       sub.ConfigDigest,
			ContractDigest:     DefaultContractDigest,
			TraceID:            reqID,
		})
		if insErr != nil {
			if !pg.IsNotFound(insErr) && !pg.IsUniqueViolation(insErr) {
				return fmt.Errorf("insert copy_stop task: %w", insErr)
			}
			existing, getErr := h.gw.deps.PG.GetUserAsyncTaskByIdempotency(txCtx, "copy_stop", claims.SubjectID, strings.TrimSpace(req.Msg.GetIdempotencyKey()))
			if getErr != nil {
				return fmt.Errorf("fetch dedup copy_stop task: %w", getErr)
			}
			receipt = taskToReceipt(existing, reqID)
			return nil
		}
		headersJSON, _ := json.Marshal(map[string]string{
			"trace_id": reqID,
			"scope":    "copy_stop",
		})
		for _, msg := range outboxMsgs {
			if _, outErr := h.gw.deps.PG.InsertMsgOutbox(txCtx, pg.InsertMsgOutboxParams{
				EventID:           msg.eventID,
				StreamName:        mq.StreamExecFast,
				Subject:           "fast.copy.urgent",
				ContractDigest:    DefaultContractDigest,
				SchemaFingerprint: DefaultContractDigest,
				ContentType:       contentTypeProtobuf,
				HeadersJSON:       headersJSON,
				PayloadPB:         msg.envBytes,
			}); outErr != nil && !pg.IsNotFound(outErr) {
				return fmt.Errorf("insert copy_stop outbox: %w", outErr)
			}
		}
		receipt = taskToReceipt(task, reqID)
		return nil
	})
	if txErr != nil {
		return nil, MapError(ctx, txErr)
	}
	return connect.NewResponse(&app.StopSubscriptionResponse{
		Receipt: receipt,
		Status:  protoStatus,
	}), nil
}

func (h *copyAppHandler) ListSignals(ctx context.Context, req *connect.Request[app.ListSignalsRequest]) (*connect.Response[app.ListSignalsResponse], error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	if strings.TrimSpace(req.Msg.GetSubscriptionId()) == "" {
		return connect.NewResponse(&app.ListSignalsResponse{
			Signals:    []*app.SignalItem{},
			Pagination: &common.PaginationMeta{},
		}), nil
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
	if strings.TrimSpace(req.Msg.GetSubscriptionId()) == "" {
		return connect.NewResponse(&app.ListOrdersResponse{
			Orders:     []*app.OrderItem{},
			Pagination: &common.PaginationMeta{},
		}), nil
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
	if strings.TrimSpace(req.Msg.GetSubscriptionId()) == "" {
		return connect.NewResponse(&app.ListExecutionsResponse{
			Executions: []*app.ExecutionItem{},
			Pagination: &common.PaginationMeta{},
		}), nil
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
	type netAcctKey struct {
		net  string
		addr string
	}
	accountsSeen := make(map[netAcctKey]struct{})
	for _, s := range subs {
		ownedSubs[s.ID] = true
		accountsSeen[netAcctKey{net: s.ExecutionNetwork, addr: strings.ToLower(s.CopyAccountAddress)}] = struct{}{}
	}
	items := make([]*app.PositionAllocationItem, 0)
	for key := range accountsSeen {
		rows, listErr := h.gw.deps.PG.ListOpenAllocationsByAccount(ctx, key.net, key.addr)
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
	decisionID := strings.TrimSpace(req.Msg.GetDecisionId())
	// 支持回测单笔详情复合键 "bt:<job_id>:<signal_id>"、"backtest:<job_id>:<signal_id>" 或 "<job_id>:<signal_id>"
	if idx := strings.IndexByte(decisionID, ':'); idx > 0 {
		trimmed := strings.TrimPrefix(decisionID, "backtest:")
		trimmed = strings.TrimPrefix(trimmed, "bt:")
		parts := strings.SplitN(trimmed, ":", 2)
		if len(parts) == 2 && h.gw.deps.PG != nil {
			job, jErr := h.gw.deps.PG.GetBacktestJob(ctx, parts[0])
			if jErr == nil {
				if job.UserID != claims.SubjectID && !claims.IsAdmin() {
					return nil, MapError(ctx, ErrForbidden)
				}
				ev, eErr := h.gw.deps.PG.GetBacktestTradeEventBySignalID(ctx, parts[0], parts[1])
				if eErr == nil {
					var tr struct {
						SignalID      string `json:"signal_id"`
						TimestampMs   int64  `json:"timestamp_ms"`
						Coin          string `json:"coin"`
						ModelName     string `json:"model_name"`
						LatencyMs     int64  `json:"latency_ms"`
						ModelAction   string `json:"model_action"`
						ModelSlippage string `json:"model_slippage_band"`
						ModelDegraded bool   `json:"model_degraded"`
						QuestionsHash string `json:"questions_hash"`
						CacheHit      bool   `json:"cache_hit"`
						RawResponse   string `json:"raw_response"`
						PromptText    string `json:"prompt_text"`
					}
					_ = json.Unmarshal(ev.PayloadJSON, &tr)
					answers, _ := json.Marshal(map[string]any{
						"raw_response": tr.RawResponse,
						"model_name":   tr.ModelName,
						"latency_ms":   tr.LatencyMs,
						"cache_hit":    tr.CacheHit,
					})
					attr, _ := json.Marshal(map[string]any{
						"prompt_text":  tr.PromptText,
						"raw_response": tr.RawResponse,
						"model_name":   tr.ModelName,
						"latency_ms":   tr.LatencyMs,
						"event":        json.RawMessage(ev.PayloadJSON),
					})
					return connect.NewResponse(&app.GetDecisionDetailResponse{
						Summary: &app.DecisionRecordItem{
							DecisionId:          decisionID,
							SignalId:            tr.SignalID,
							Coin:                tr.Coin,
							Action:              tr.ModelAction,
							SlippageBand:        parseSlippageBand(tr.ModelSlippage),
							DegradedToRuleLayer: tr.ModelDegraded,
							QuestionsHash:       tr.QuestionsHash,
							CacheHit:            tr.CacheHit,
							DecidedAtMs:         tr.TimestampMs,
						},
						AnswersJson:     string(answers),
						AttributionJson: string(attr),
					}), nil
				}
			}
		}
	}
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	r, found, err := h.gw.deps.CH.ReadModelDecisionByID(ctx, decisionID)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	if !found {
		return nil, NewConnectError(connect.CodeNotFound, "resource_not_found", "decision not found", false, RequestIDFromContext(ctx))
	}
	if r.UserID != claims.SubjectID && !claims.IsAdmin() {
		return nil, MapError(ctx, ErrForbidden)
	}
	answers, _ := json.Marshal(map[string]any{
		"raw_response": r.ResponseJSON,
		"model_name":   r.ModelName,
		"latency_ms":   r.LatencyMs,
	})
	featuresRaw := json.RawMessage("{}")
	if strings.TrimSpace(r.FeaturesJSON) != "" && json.Valid([]byte(r.FeaturesJSON)) {
		featuresRaw = json.RawMessage(r.FeaturesJSON)
	}
	attr, _ := json.Marshal(map[string]any{
		"prompt_text":  r.AssembledPromptInput,
		"raw_response": r.ResponseJSON,
		"model_name":   r.ModelName,
		"latency_ms":   r.LatencyMs,
		"features":     featuresRaw,
	})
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
			ConfigDigest:        r.AssemblerHash,
			DecidedAtMs:         r.AsOfMs,
		},
		AnswersJson:     string(answers),
		AttributionJson: string(attr),
	}), nil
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
	// 入口硬护栏（在抢并发锁之前执行）：严禁混组锦鲤与明灯，且明灯强制锁定反向操作。
	enforcedCfgJSON, dirErr := validateAndLockBacktestDirection(ctx, h.gw.deps.PG, req.Msg)
	if dirErr != nil {
		return nil, dirErr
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
			// 检查是否存在因任务已完成/失败而残留的 stale 锁，确认无活跃任务后自动释放并重抢。
			hasActive := false
			if h.gw.deps.PG != nil {
				jobs, listErr := h.gw.deps.PG.ListBacktestJobsByUser(ctx, claims.SubjectID, 20, 0)
				if listErr == nil {
					for _, j := range jobs {
						st := strings.ToLower(strings.TrimSpace(j.Status))
						if st == "created" || st == "accepted" || st == "pending" || st == "running" {
							hasActive = true
							break
						}
					}
					if !hasActive {
						_ = h.gw.deps.Valkey.Delete(ctx, lockKey)
						acquired, err = h.gw.deps.Valkey.TryLock(ctx, lockKey, lockOwner, backtestLockTTL)
						if err != nil {
							return nil, MapError(ctx, err)
						}
					}
				}
			}
			if !acquired {
				return nil, MapError(ctx, ErrBacktestLockBusy)
			}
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

	// 入口使用独立回测配额键（bt:<userID>）与更大默认配额，绝不与实盘决策配额混淆或跑 1 次就 429。
	if h.gw.deps.Valkey != nil {
		btQuota := int64(50)
		if h.gw.deps.DailyQuota > btQuota {
			btQuota = h.gw.deps.DailyQuota
		}
		q, err := h.gw.deps.Valkey.ConsumeQuota(ctx, "bt:"+claims.SubjectID, time.Now().UTC(), btQuota, true)
		if err == nil && q.Used >= q.Limit {
			return nil, MapError(ctx, ErrDailyQuotaExceeded)
		}
	}

	if h.gw.deps.Clients.Backtest != nil {
		// 用户决策 2：全部历史回测数据统一来自主网，同时在快照里保留执行目标网。
		signalNetEnum := stringToNetworkMode(h.gw.deps.DefaultSignalNetwork, common.NetworkMode_NETWORK_MODE_MAINNET)
		cfgJSON := enforcedCfgJSON
		resp, err := h.gw.deps.Clients.Backtest.SubmitBacktestJobInternal(ctx, connect.NewRequest(&internalpb.SubmitBacktestJobInternalRequest{
			SubjectId:          claims.SubjectID,
			IdempotencyKey:     req.Msg.GetIdempotencyKey(),
			Name:               req.Msg.GetName(),
			Network:            signalNetEnum,
			DatasetSplit:       req.Msg.GetDatasetSplit(),
			TimeRange:          req.Msg.GetTimeRange(),
			ConfigSnapshotJson: cfgJSON,
		}))
		if err != nil {
			return nil, fmt.Errorf("backtest SubmitBacktestJobInternal: %w", err)
		}
		releaseOnError = false
		jobStatus := app.BacktestJobStatus_BACKTEST_JOB_STATUS_CREATED
		if resp.Msg.GetReceipt() != nil {
			switch resp.Msg.GetReceipt().GetStatus() {
			case common.AsyncTaskStatus_ASYNC_TASK_STATUS_RUNNING:
				jobStatus = app.BacktestJobStatus_BACKTEST_JOB_STATUS_RUNNING
			case common.AsyncTaskStatus_ASYNC_TASK_STATUS_PAUSED:
				jobStatus = app.BacktestJobStatus_BACKTEST_JOB_STATUS_PAUSED
			case common.AsyncTaskStatus_ASYNC_TASK_STATUS_SUCCEEDED:
				jobStatus = app.BacktestJobStatus_BACKTEST_JOB_STATUS_COMPLETED
			case common.AsyncTaskStatus_ASYNC_TASK_STATUS_FAILED:
				jobStatus = app.BacktestJobStatus_BACKTEST_JOB_STATUS_FAILED
			case common.AsyncTaskStatus_ASYNC_TASK_STATUS_CANCELLED:
				jobStatus = app.BacktestJobStatus_BACKTEST_JOB_STATUS_CANCELLED
			case common.AsyncTaskStatus_ASYNC_TASK_STATUS_UNSPECIFIED, common.AsyncTaskStatus_ASYNC_TASK_STATUS_PENDING:
			}
		}
		return connect.NewResponse(&app.CreateBacktestJobResponse{
			Job: &app.BacktestJob{
				JobId:        resp.Msg.GetJobId(),
				Name:         req.Msg.GetName(),
				Network:      req.Msg.GetNetwork(),
				DatasetSplit: req.Msg.GetDatasetSplit(),
				Status:       jobStatus,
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
	if h.gw.deps.Valkey != nil {
		st := strings.ToLower(strings.TrimSpace(job.Status))
		if st == "completed" || st == "succeeded" || st == "failed" || st == "cancelled" || st == "canceled" {
			hasActive := false
			if jobs, listErr := h.gw.deps.PG.ListBacktestJobsByUser(ctx, job.UserID, 20, 0); listErr == nil {
				for _, j := range jobs {
					jst := strings.ToLower(strings.TrimSpace(j.Status))
					if jst == "created" || jst == "accepted" || jst == "pending" || jst == "running" {
						hasActive = true
						break
					}
				}
				if !hasActive {
					_ = h.gw.deps.Valkey.Delete(ctx, "backtest:lock:"+job.UserID)
				}
			}
		}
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
	if h.gw.deps.Valkey != nil {
		_ = h.gw.deps.Valkey.Delete(ctx, "backtest:lock:"+claims.SubjectID)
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
	var afterSeq int64
	if cur := strings.TrimSpace(req.Msg.GetPagination().GetCursor()); cur != "" {
		if parsed, pErr := strconv.ParseInt(cur, 10, 64); pErr == nil && parsed > 0 {
			afterSeq = parsed
		}
	}
	events, err := h.gw.deps.PG.ListBacktestJobEventsAfter(ctx, job.ID, afterSeq, limit)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*app.BacktestOperationItem, 0, len(events))
	var lastSeq int64
	for _, ev := range events {
		lastSeq = ev.Seq
		item := &app.BacktestOperationItem{
			Seq:         ev.Seq,
			EventType:   ev.EventType,
			PayloadJson: string(ev.PayloadJSON),
			CreatedAtMs: ev.CreatedAt.UTC().UnixMilli(),
		}
		var tr struct {
			Coin          string          `json:"coin"`
			Dir           string          `json:"dir"`
			ModelAction   string          `json:"model_action"`
			ModelExecPx   decimal.Decimal `json:"model_exec_px"`
			ModelPosSz    decimal.Decimal `json:"model_position_size"`
			ModelTradePnl decimal.Decimal `json:"model_trade_pnl_usdc"`
		}
		if json.Unmarshal(ev.PayloadJSON, &tr) == nil {
			item.Coin = tr.Coin
			if tr.ModelAction != "" {
				item.Action = tr.ModelAction
			} else {
				item.Action = tr.Dir
			}
			if !tr.ModelExecPx.IsZero() {
				item.Px = tr.ModelExecPx.String()
			}
			if !tr.ModelPosSz.IsZero() {
				item.Sz = tr.ModelPosSz.String()
			}
			if !tr.ModelTradePnl.IsZero() {
				item.RealizedPnlUsdc = tr.ModelTradePnl.String()
			}
		}
		items = append(items, item)
	}
	nextCur := ""
	if len(items) == int(limit) && lastSeq > 0 {
		nextCur = strconv.FormatInt(lastSeq, 10)
	}
	return connect.NewResponse(&app.ListBacktestOperationsResponse{
		Operations: items,
		Pagination: &common.PaginationMeta{NextCursor: nextCur, HasMore: len(items) == int(limit)},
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
		SlippageBand:         slippageBandFromBps(s.MaxOpenSlippageBps),
		AntiKnifeFloorBps:    uint32(max(s.AntiKnifeFloorBps, 0)),
		StopLossPct:          s.StopLossPct.String(),
		TakeProfitPct:        tp,
		DailyMaxLossPct:      s.DailyMaxLossPct.String(),
		DecisionEnabled:      s.DecisionEnabled,
		Status:               parseSubscriptionStatus(s.Status),
		ConfigDigest:         s.ConfigDigest,
		CreatedAtMs:          s.CreatedAt.UTC().UnixMilli(),
		UpdatedAtMs:          s.UpdatedAt.UTC().UnixMilli(),
		FollowDirection:      s.FollowDirection,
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

func parseTransferKind(raw string) app.TransferKind {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "deposit":
		return app.TransferKind_TRANSFER_KIND_DEPOSIT
	case "internal_to_copy":
		return app.TransferKind_TRANSFER_KIND_INTERNAL_TO_COPY
	case "internal_to_funding":
		return app.TransferKind_TRANSFER_KIND_INTERNAL_TO_FUNDING
	case "reclaim_isolated":
		return app.TransferKind_TRANSFER_KIND_RECLAIM_ISOLATED
	case "withdraw":
		return app.TransferKind_TRANSFER_KIND_WITHDRAW
	default:
		return app.TransferKind_TRANSFER_KIND_UNSPECIFIED
	}
}

func parseSlippageBand(raw string) common.OpenSlippageBand {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "tight", "open_slippage_band_tight":
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_TIGHT
	case "normal", "open_slippage_band_normal":
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_NORMAL
	case "wide", "open_slippage_band_wide":
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_WIDE
	case "extended", "open_slippage_band_extended":
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_EXTENDED
	case "reject", "open_slippage_band_reject":
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_REJECT
	default:
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_UNSPECIFIED
	}
}

func slippageBandFromBps(bps int32) common.OpenSlippageBand {
	switch {
	case bps <= 0:
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_UNSPECIFIED
	case bps <= 30:
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_TIGHT
	case bps <= 50:
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_NORMAL
	case bps <= 100:
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_WIDE
	default:
		return common.OpenSlippageBand_OPEN_SLIPPAGE_BAND_EXTENDED
	}
}

func validateAndLockBacktestDirection(ctx context.Context, store *pg.Store, req *app.CreateBacktestJobRequest) (string, error) {
	merged := mergeBacktestConfigSnapshot(req)
	m := make(map[string]any)
	if uErr := json.Unmarshal([]byte(merged), &m); uErr != nil {
		return "", NewConnectError(
			connect.CodeInvalidArgument,
			"invalid_config_snapshot",
			"回测配置 JSON 格式不合法",
			false,
			RequestIDFromContext(ctx),
		)
	}
	rawAddrs, ok := m["whale_addresses"].([]any)
	if !ok || len(rawAddrs) == 0 {
		return merged, nil
	}
	reqDirs := make(map[string]string)
	if dm, ok := m["whale_directions"].(map[string]any); ok {
		for k, v := range dm {
			if s, ok := v.(string); ok {
				if d := normalizeDirectionFilter(s); d != "" {
					reqDirs[strings.ToLower(strings.TrimSpace(k))] = d
				}
			}
		}
	}
	lockedDirs := make(map[string]string, len(rawAddrs))
	hasForward := false
	hasReverse := false
	for _, item := range rawAddrs {
		s, ok := item.(string)
		if !ok {
			continue
		}
		addr := strings.ToLower(strings.TrimSpace(s))
		if addr == "" {
			continue
		}
		dir := ""
		if store != nil {
			if w, wErr := store.GetWhale(ctx, addr); wErr == nil {
				dir = normalizeDirectionFilter(w.FollowDirection)
			}
		}
		if dir == "" {
			dir = reqDirs[addr]
		}
		if dir == "" {
			dir = "forward"
		}
		lockedDirs[addr] = dir
		if dir == "reverse" {
			hasReverse = true
		} else {
			hasForward = true
		}
	}
	if hasForward && hasReverse {
		return "", NewConnectError(
			connect.CodeInvalidArgument,
			"mixed_koi_beacon_not_allowed",
			"锦鲤（正向）与明灯（反向）不可混在同一组合中进行历史回测，请分开建组",
			false,
			RequestIDFromContext(ctx),
		)
	}
	groupDir := "forward"
	if hasReverse {
		groupDir = "reverse"
	}
	m["follow_direction"] = groupDir
	m["whale_directions"] = lockedDirs
	if out, mErr := json.Marshal(m); mErr == nil {
		return string(out), nil
	}
	return merged, nil
}

func mergeBacktestConfigSnapshot(req *app.CreateBacktestJobRequest) string {
	raw := strings.TrimSpace(req.GetConfigSnapshotJson())
	if raw == "" {
		raw = "{}"
	}
	m := make(map[string]any)
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return raw
	}
	if _, ok := m["initial_equity_usdc"]; !ok && strings.TrimSpace(req.GetInitialEquityUsdc()) != "" {
		m["initial_equity_usdc"] = strings.TrimSpace(req.GetInitialEquityUsdc())
	}
	if _, ok := m["max_single_margin_ratio"]; !ok && strings.TrimSpace(req.GetMaxSingleMarginRatio()) != "" {
		m["max_single_margin_ratio"] = strings.TrimSpace(req.GetMaxSingleMarginRatio())
	}
	if _, ok := m["user_max_slippage_bps"]; !ok && req.GetMaxOpenSlippageBps() > 0 {
		m["user_max_slippage_bps"] = req.GetMaxOpenSlippageBps()
	}
	out, err := json.Marshal(m)
	if err != nil {
		return raw
	}
	return string(out)
}

var _ = strconv.Itoa
