package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/public"
	"echelonfi/gen/echelon/public/publicconnect"
	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
)

type authPublicHandler struct {
	gw *Gateway
}

var _ publicconnect.AuthServiceHandler = (*authPublicHandler)(nil)

func (h *authPublicHandler) IssueSiweNonce(ctx context.Context, req *connect.Request[public.IssueSiweNonceRequest]) (*connect.Response[public.IssueSiweNonceResponse], error) {
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.VaultIssueSiweNonce(ctx, connect.NewRequest(&internalpb.VaultIssueSiweNonceRequest{
		WalletAddress: req.Msg.GetWalletAddress(),
		Domain:        req.Msg.GetDomain(),
		ChainId:       req.Msg.GetChainId(),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault VaultIssueSiweNonce: %w", err)
	}
	return connect.NewResponse(&public.IssueSiweNonceResponse{
		Nonce:       resp.Msg.GetNonce(),
		Message:     resp.Msg.GetMessage(),
		ExpiresAtMs: resp.Msg.GetExpiresAtMs(),
	}), nil
}

func (h *authPublicHandler) VerifySiwe(ctx context.Context, req *connect.Request[public.VerifySiweRequest]) (*connect.Response[public.VerifySiweResponse], error) {
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.VerifySiweAndIssueToken(ctx, connect.NewRequest(&internalpb.VerifySiweAndIssueTokenRequest{
		Message:   req.Msg.GetMessage(),
		Signature: req.Msg.GetSignature(),
		RequestId: RequestIDFromContext(ctx),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault VerifySiweAndIssueToken: %w", err)
	}
	return connect.NewResponse(&public.VerifySiweResponse{
		AccessToken:   resp.Msg.GetAccessToken(),
		ExpiresAtMs:   resp.Msg.GetExpiresAtMs(),
		WalletAddress: resp.Msg.GetWalletAddress(),
		Roles:         resp.Msg.GetRoles(),
		SubjectId:     resp.Msg.GetSubjectId(),
		RefreshToken:  resp.Msg.GetRefreshToken(),
	}), nil
}

func (h *authPublicHandler) RefreshSession(ctx context.Context, req *connect.Request[public.RefreshSessionRequest]) (*connect.Response[public.RefreshSessionResponse], error) {
	rawRefresh := strings.TrimSpace(req.Msg.GetRefreshToken())
	if rawRefresh == "" {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "missing refresh token", false, RequestIDFromContext(ctx))
	}
	claims, tokenType, err := h.gw.verifier.VerifyWithType(ctx, rawRefresh)
	if err != nil {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_invalid", "invalid refresh token", false, RequestIDFromContext(ctx))
	}
	if tokenType != "refresh" {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_type_invalid", "refresh token required", false, RequestIDFromContext(ctx))
	}
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.IssueSessionToken(ctx, connect.NewRequest(&internalpb.IssueSessionTokenRequest{
		SubjectId:     claims.SubjectID,
		WalletAddress: claims.WalletAddress,
		Roles:         claims.Roles,
		TtlSeconds:    int64((15 * time.Minute).Seconds()),
		RequestId:     RequestIDFromContext(ctx),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault IssueSessionToken: %w", err)
	}
	roles := resp.Msg.GetRoles()
	if len(roles) == 0 {
		roles = claims.Roles
	}
	return connect.NewResponse(&public.RefreshSessionResponse{
		AccessToken: resp.Msg.GetAccessToken(),
		ExpiresAtMs: resp.Msg.GetExpiresAtMs(),
		Roles:       roles,
	}), nil
}

func (h *authPublicHandler) Logout(ctx context.Context, req *connect.Request[public.LogoutRequest]) (*connect.Response[public.LogoutResponse], error) {
	now := time.Now().UTC()
	revoked := false
	if h.gw.verifier != nil && h.gw.revoker != nil {
		rawAuth := strings.TrimSpace(req.Header().Get("Authorization"))
		if strings.HasPrefix(strings.ToLower(rawAuth), "bearer ") {
			token := strings.TrimSpace(rawAuth[len("bearer "):])
			if claims, err := h.gw.verifier.Verify(ctx, token); err == nil {
				if claims.JTI != "" {
					if revErr := h.gw.revoker.RevokeToken(ctx, claims.JTI, claims.ExpiresAt); revErr == nil {
						revoked = true
					}
				}
				if claims.SessionID != "" {
					if revErr := h.gw.revoker.RevokeToken(ctx, "sid:"+claims.SessionID, now.Add(7*24*time.Hour)); revErr == nil {
						revoked = true
					}
				}
			}
		}
	}
	return connect.NewResponse(&public.LogoutResponse{
		Revoked:     revoked,
		RevokedAtMs: now.UnixMilli(),
	}), nil
}

type radarPublicHandler struct {
	gw *Gateway
}

var _ publicconnect.RadarPublicServiceHandler = (*radarPublicHandler)(nil)

func (h *radarPublicHandler) ListLeaderboard(ctx context.Context, req *connect.Request[public.ListLeaderboardRequest]) (*connect.Response[public.ListLeaderboardResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 200)
	dirFilter := normalizeDirectionFilter(req.Msg.GetDirectionFilter())
	// 严禁把 eliminated 或不上不下的混子混入公开榜单。
	whales, err := h.gw.deps.PG.ListWhalesByStatusesFilter(ctx, []string{"whitelisted"}, req.Msg.GetTierFilter(), dirFilter, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	activeHash := ""
	if rs, rsErr := h.gw.deps.PG.GetActiveFilterRuleset(ctx); rsErr == nil {
		activeHash = rs.RulesetHash
	}
	entries := make([]*public.PublicLeaderboardEntry, 0, len(whales))
	for _, w := range whales {
		entries = append(entries, toPublicLeaderboardEntry(w))
	}
	return connect.NewResponse(&public.ListLeaderboardResponse{
		Entries: entries,
		Pagination: &common.PaginationMeta{
			NextCursor: nextCursor(offset, limit, len(entries)),
			HasMore:    len(entries) == int(limit),
		},
		ActiveRulesetHash: activeHash,
		ObservedAtMs:      time.Now().UTC().UnixMilli(),
	}), nil
}

func (h *radarPublicHandler) GetTraderPublicProfile(ctx context.Context, req *connect.Request[public.GetTraderPublicProfileRequest]) (*connect.Response[public.GetTraderPublicProfileResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	target := strings.TrimSpace(req.Msg.GetMaskedAddress())
	w, err := h.gw.deps.PG.GetWhale(ctx, target)
	if err != nil {
		if pg.IsNotFound(err) && strings.Contains(target, "...") {
			if rows, listErr := h.gw.deps.PG.ListWhalesByStatusesTier(ctx, []string{"whitelisted", "candidate"}, "", 500, 0); listErr == nil {
				for _, cand := range rows {
					if strings.EqualFold(maskAddress(cand.Address), target) {
						w = cand
						err = nil
						break
					}
				}
			}
		}
		if err != nil {
			return nil, MapError(ctx, err)
		}
	}
	snap := parseWhaleMetricsSnapshot(w.MetricsSnapshot)
	return connect.NewResponse(&public.GetTraderPublicProfileResponse{
		Summary:           toPublicLeaderboardEntry(w),
		WinRate:           formatFloatPtr(w.WinRate, 4),
		AvgHoldingSeconds: snap.AvgHoldingSeconds,
		ProfitFactor:      snap.ProfitFactor,
		ActiveCoinCount:   snap.ActiveCoinCount,
		UpdatedAtMs:       w.UpdatedAt.UTC().UnixMilli(),
	}), nil
}

func (h *radarPublicHandler) GetActiveRulesetSummary(ctx context.Context, _ *connect.Request[public.GetActiveRulesetSummaryRequest]) (*connect.Response[public.GetActiveRulesetSummaryResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	rs, err := h.gw.deps.PG.GetActiveFilterRuleset(ctx)
	if err != nil {
		if pg.IsNotFound(err) {
			return connect.NewResponse(&public.GetActiveRulesetSummaryResponse{}), nil
		}
		return nil, MapError(ctx, err)
	}
	var activatedMs int64
	if rs.ActivatedAt != nil {
		activatedMs = rs.ActivatedAt.UTC().UnixMilli()
	}
	return connect.NewResponse(&public.GetActiveRulesetSummaryResponse{
		RulesetHash:   rs.RulesetHash,
		Name:          rs.Name,
		Description:   rs.Description,
		ActivatedAtMs: activatedMs,
	}), nil
}

func (h *radarPublicHandler) GetSystemBanner(_ context.Context, _ *connect.Request[public.GetSystemBannerRequest]) (*connect.Response[public.GetSystemBannerResponse], error) {
	return connect.NewResponse(&public.GetSystemBannerResponse{
		StatusLevel:             "normal",
		Message:                 "EchelonFi operational",
		DefaultSignalNetwork:    stringToNetworkMode(h.gw.deps.DefaultSignalNetwork, common.NetworkMode_NETWORK_MODE_MAINNET),
		DefaultExecutionNetwork: stringToNetworkMode(h.gw.deps.DefaultExecutionNetwork, common.NetworkMode_NETWORK_MODE_TESTNET),
		UpdatedAtMs:             time.Now().UTC().UnixMilli(),
	}), nil
}

func stringToNetworkMode(raw string, fallback common.NetworkMode) common.NetworkMode {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "mainnet", "network_mode_mainnet":
		return common.NetworkMode_NETWORK_MODE_MAINNET
	case "testnet", "network_mode_testnet":
		return common.NetworkMode_NETWORK_MODE_TESTNET
	default:
		return fallback
	}
}

type intelPublicHandler struct {
	gw *Gateway
}

var _ publicconnect.IntelPublicServiceHandler = (*intelPublicHandler)(nil)

func (h *intelPublicHandler) ListMacroIndices(ctx context.Context, req *connect.Request[public.ListMacroIndicesRequest]) (*connect.Response[public.ListMacroIndicesResponse], error) {
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, _ := parsePagination(req.Msg.GetPagination(), 100)
	fromMs, toMs := extractTimeRange(req.Msg.GetTimeRange(), 30*24*time.Hour)
	keys := req.Msg.GetIndexKeys()
	if len(keys) == 0 {
		keys = []string{""}
	}
	var rows []ch.IntelMacroIndexRow
	for _, k := range keys {
		part, err := h.gw.deps.CH.ReadMacroIndicesPIT(ctx, k, fromMs, toMs, uint32(max(limit, 1)))
		if err != nil {
			return nil, MapError(ctx, err)
		}
		rows = append(rows, part...)
	}
	points := make([]*public.MacroIndexPoint, 0, len(rows))
	if len(req.Msg.GetIndexKeys()) == 0 {
		latestByKey := make(map[string]ch.IntelMacroIndexRow)
		prevByKey := make(map[string]ch.IntelMacroIndexRow)
		orderKeys := make([]string, 0)
		for _, r := range rows {
			if _, exists := latestByKey[r.IndexName]; !exists {
				latestByKey[r.IndexName] = r
				orderKeys = append(orderKeys, r.IndexName)
			} else if _, hasPrev := prevByKey[r.IndexName]; !hasPrev {
				prevByKey[r.IndexName] = r
			}
		}
		for _, k := range orderKeys {
			r := latestByKey[k]
			change := "0"
			if prev, ok := prevByKey[k]; ok {
				change = strconv.FormatFloat(r.ValueNum-prev.ValueNum, 'f', 2, 64)
			}
			display := r.IndexName
			if r.Classification != "" {
				display = r.IndexName + " (" + r.Classification + ")"
			}
			points = append(points, &public.MacroIndexPoint{
				IndexKey:               r.IndexName,
				DisplayName:            display,
				Value:                  strconv.FormatFloat(r.ValueNum, 'f', 2, 64),
				ChangeValue:            change,
				PublishedAtMs:          r.PublishedAtMs,
				EffectiveAvailableAtMs: r.EffectiveAvailableAtMs,
			})
		}
	} else {
		prevByKey := make(map[string]float64)
		for _, r := range rows {
			change := "0"
			if prev, ok := prevByKey[r.IndexName]; ok {
				change = strconv.FormatFloat(r.ValueNum-prev, 'f', 4, 64)
			}
			prevByKey[r.IndexName] = r.ValueNum
			display := r.IndexName
			if r.Classification != "" {
				display = r.IndexName + " (" + r.Classification + ")"
			}
			points = append(points, &public.MacroIndexPoint{
				IndexKey:               r.IndexName,
				DisplayName:            display,
				Value:                  strconv.FormatFloat(r.ValueNum, 'f', 4, 64),
				ChangeValue:            change,
				PublishedAtMs:          r.PublishedAtMs,
				EffectiveAvailableAtMs: r.EffectiveAvailableAtMs,
			})
		}
	}
	return connect.NewResponse(&public.ListMacroIndicesResponse{
		Points:     points,
		Pagination: &common.PaginationMeta{HasMore: len(points) >= int(limit), TotalCount: uint64(len(points))},
	}), nil
}

func (h *intelPublicHandler) ListAssetCategoryEvents(ctx context.Context, req *connect.Request[public.ListAssetCategoryEventsRequest]) (*connect.Response[public.ListAssetCategoryEventsResponse], error) {
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, _ := parsePagination(req.Msg.GetPagination(), 50)
	fromMs, toMs := extractTimeRange(req.Msg.GetTimeRange(), 24*time.Hour)
	catFilter := make(map[string]bool)
	includeNone := false
	for _, c := range req.Msg.GetCategories() {
		tc := strings.TrimSpace(c)
		if tc == "" {
			continue
		}
		catFilter[tc] = true
		if tc == "none" {
			includeNone = true
		}
	}
	sevFilter := strings.TrimSpace(req.Msg.GetSeverityFilter())
	fetchLimit := uint32(min(max(int(limit)*3, 100), 1000))
	queryCat := ""
	if len(catFilter) == 1 {
		for k := range catFilter {
			queryCat = k
		}
	}
	rows, err := h.gw.deps.CH.ReadIntelAssetCategoryEventsPIT(ctx, "", queryCat, fromMs, toMs, fetchLimit)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	events := make([]*public.AssetCategoryEventItem, 0, min(len(rows), int(limit)))
	idxByEventID := make(map[string]int, min(len(rows), int(limit)))
	for _, row := range rows {
		if !includeNone && row.EventCategory == "none" {
			continue
		}
		if len(catFilter) > 0 && !catFilter[row.EventCategory] {
			continue
		}
		sevStr := strconv.FormatUint(uint64(row.SeverityLevel), 10)
		if sevFilter != "" && sevStr != sevFilter {
			continue
		}
		riskWeight := strconv.FormatFloat(float64(row.SeverityLevel)*0.25, 'f', 2, 64)
		item := &public.AssetCategoryEventItem{
			EventId:                row.ItemID,
			EventCategory:          row.EventCategory,
			Severity:               sevStr,
			ImpactScope:            row.ImpactScope,
			AssetLabel:             row.AssetSymbol,
			RiskWeight:             riskWeight,
			Summary:                formatIntelCategorySummary(row.EventCategory, row.AssetSymbol),
			PublishedAtMs:          row.PublishedAtMs,
			EffectiveAvailableAtMs: row.EffectiveAvailableAtMs,
		}
		if pos, exists := idxByEventID[row.ItemID]; exists {
			if row.EffectiveAvailableAtMs >= events[pos].EffectiveAvailableAtMs {
				events[pos] = item
			}
			continue
		}
		if len(events) >= int(limit) {
			continue
		}
		idxByEventID[row.ItemID] = len(events)
		events = append(events, item)
	}
	return connect.NewResponse(&public.ListAssetCategoryEventsResponse{
		Events:     events,
		Pagination: &common.PaginationMeta{HasMore: len(events) == int(limit)},
	}), nil
}

func (h *intelPublicHandler) GetIntelSummary(ctx context.Context, req *connect.Request[public.GetIntelSummaryRequest]) (*connect.Response[public.GetIntelSummaryResponse], error) {
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	fromMs, toMs := extractTimeRange(req.Msg.GetTimeRange(), 24*time.Hour)
	rows, err := h.gw.deps.CH.ReadAnonymizedIntelPIT(ctx, ch.AnonymizedIntelPITQuery{
		FromMs:   fromMs,
		CutoffMs: toMs,
		Limit:    500,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	counts := make(map[string]*public.IntelCategoryCount)
	var latestMs int64
	for _, row := range rows {
		if row.PublishedAtMs > latestMs {
			latestMs = row.PublishedAtMs
		}
		c, ok := counts[row.EventCategory]
		if !ok {
			c = &public.IntelCategoryCount{EventCategory: row.EventCategory}
			counts[row.EventCategory] = c
		}
		c.Count++
		sev := strconv.FormatUint(uint64(row.SeverityLevel), 10)
		if sev > c.MaxSeverity {
			c.MaxSeverity = sev
		}
	}
	out := make([]*public.IntelCategoryCount, 0, len(counts))
	for _, v := range counts {
		out = append(out, v)
	}
	return connect.NewResponse(&public.GetIntelSummaryResponse{
		TotalEvents:         uint64(len(rows)),
		CategoryCounts:      out,
		LatestPublishedAtMs: latestMs,
		ObservedAtMs:        time.Now().UTC().UnixMilli(),
	}), nil
}

func (h *intelPublicHandler) ListCandles(ctx context.Context, req *connect.Request[public.ListCandlesRequest]) (*connect.Response[public.ListCandlesResponse], error) {
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	coin := strings.TrimSpace(req.Msg.GetCoin())
	if coin == "" {
		return nil, NewConnectError(connect.CodeInvalidArgument, "coin_required", "coin is required", false, RequestIDFromContext(ctx))
	}
	interval := strings.ToLower(strings.TrimSpace(req.Msg.GetInterval()))
	switch interval {
	case "1m", "5m", "15m", "30m", "1h", "4h", "1d":
	default:
		interval = "1h"
	}
	limit := req.Msg.GetLimit()
	if limit == 0 {
		limit = 500
	}
	if limit > 2000 {
		limit = 2000
	}
	fromMs, toMs := extractTimeRange(req.Msg.GetTimeRange(), 7*24*time.Hour)
	// 用户决策 2：全部历史行情/K 线统一来自 mainnet v_candles_dedup。
	rows, err := h.gw.deps.CH.ReadMarketCandlesPIT(ctx, ch.MarketCandlesPITQuery{
		Network:  "mainnet",
		Interval: interval,
		FromMs:   fromMs,
		CutoffMs: toMs,
		Coins:    []string{coin},
		Limit:    limit,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	out := make([]*public.MarketCandlePoint, 0, len(rows))
	for _, r := range rows {
		out = append(out, &public.MarketCandlePoint{
			OpenTimeMs:  r.OpenTimeMs,
			CloseTimeMs: r.CloseTimeMs,
			Open:        r.Open.String(),
			High:        r.High.String(),
			Low:         r.Low.String(),
			Close:       r.Close.String(),
			Volume:      r.Volume.String(),
		})
	}
	return connect.NewResponse(&public.ListCandlesResponse{
		Coin:     coin,
		Interval: interval,
		Network:  "mainnet",
		Candles:  out,
	}), nil
}

type wikiPublicHandler struct {
	gw *Gateway
}

var _ publicconnect.WikiPublicServiceHandler = (*wikiPublicHandler)(nil)

func (h *wikiPublicHandler) ListWikiPages(ctx context.Context, req *connect.Request[public.ListWikiPagesRequest]) (*connect.Response[public.ListWikiPagesResponse], error) {
	baseDir, err := filepath.Abs(h.gw.deps.WikiDir)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return connect.NewResponse(&public.ListWikiPagesResponse{Pagination: &common.PaginationMeta{}}), nil
		}
		return nil, MapError(ctx, err)
	}
	q := strings.ToLower(strings.TrimSpace(req.Msg.GetQuery()))
	pages := make([]*public.WikiPageSummary, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".md") {
			continue
		}
		slug := strings.TrimSuffix(entry.Name(), ".md")
		if q != "" && !strings.Contains(strings.ToLower(slug), q) {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			continue
		}
		fullPath := filepath.Join(baseDir, entry.Name())
		body, readErr := os.ReadFile(fullPath) //nolint:gosec // 路径已限定在 baseDir 目录项内
		digest := ""
		if readErr == nil {
			sum := sha256.Sum256(body)
			digest = hex.EncodeToString(sum[:8])
		}
		pages = append(pages, &public.WikiPageSummary{
			Slug:          slug,
			Title:         slug,
			Category:      "research",
			ContentDigest: digest,
			UpdatedAtMs:   info.ModTime().UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&public.ListWikiPagesResponse{
		Pages:      pages,
		Pagination: &common.PaginationMeta{TotalCount: uint64(len(pages))},
	}), nil
}

func (h *wikiPublicHandler) GetWikiPage(ctx context.Context, req *connect.Request[public.GetWikiPageRequest]) (*connect.Response[public.GetWikiPageResponse], error) {
	slug := strings.TrimSpace(req.Msg.GetSlug())
	if slug == "" || strings.ContainsAny(slug, `/\`) || strings.Contains(slug, "..") {
		return nil, MapError(ctx, fmt.Errorf("%w: invalid wiki slug", ErrInvalidArgument))
	}
	baseDir, err := filepath.Abs(h.gw.deps.WikiDir)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	target := filepath.Clean(filepath.Join(baseDir, slug+".md"))
	if !strings.HasPrefix(target, baseDir+string(filepath.Separator)) {
		return nil, MapError(ctx, ErrForbidden)
	}
	data, err := os.ReadFile(target) //nolint:gosec // 已做绝对路径前缀防遍历校验
	if err != nil {
		if os.IsNotExist(err) {
			return nil, NewConnectError(connect.CodeNotFound, "resource_not_found", "wiki page not found", false, RequestIDFromContext(ctx))
		}
		return nil, MapError(ctx, err)
	}
	sum := sha256.Sum256(data)
	return connect.NewResponse(&public.GetWikiPageResponse{
		Meta: &public.WikiPageSummary{
			Slug:          slug,
			Title:         slug,
			Category:      "research",
			ContentDigest: hex.EncodeToString(sum[:8]),
		},
		MarkdownBody: string(data),
	}), nil
}

func (h *wikiPublicHandler) ListExperimentReports(ctx context.Context, req *connect.Request[public.ListExperimentReportsRequest]) (*connect.Response[public.ListExperimentReportsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 20)
	rounds, err := h.gw.deps.PG.ListExperimentRounds(ctx, "completed", req.Msg.GetExperimentTypeFilter(), limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	reports := make([]*public.PublicExperimentSummary, 0, len(rounds))
	for _, r := range rounds {
		var completedMs int64
		if r.CompletedAt != nil {
			completedMs = r.CompletedAt.UTC().UnixMilli()
		}
		wikiSlug := strings.TrimSuffix(filepath.Base(strings.TrimSpace(r.WikiPagePath)), ".md")
		if wikiSlug == "." || wikiSlug == "/" {
			wikiSlug = ""
		}
		reports = append(reports, &public.PublicExperimentSummary{
			RoundCode:        r.RoundCode,
			ExperimentType:   r.ExperimentType,
			Conclusion:       r.Conclusion,
			DeltaSummaryJson: string(r.DeltaVsBlind),
			WikiSlug:         wikiSlug,
			CompletedAtMs:    completedMs,
		})
	}
	return connect.NewResponse(&public.ListExperimentReportsResponse{
		Reports:    reports,
		Pagination: &common.PaginationMeta{HasMore: len(reports) == int(limit)},
	}), nil
}

type whaleMetricsView struct {
	ReturnRatio       string
	ProfitFactor      string
	SampleTrades      uint64
	Trades7d          uint64
	Trades90d         uint64
	WinRate           string
	AvgHoldingSeconds uint64
	ActiveCoinCount   uint32
	ActiveCoins       []string
	FollowDirection   string
	ROIReliable       bool
	FillsTruncated    bool
	NetPnlUSDC        string
	AccountValueUSDC  string
}

func parseWhaleMetricsSnapshot(raw []byte) whaleMetricsView {
	var v whaleMetricsView
	if len(raw) == 0 {
		return v
	}
	var m struct {
		Trades7d          uint64   `json:"trades_7d"`
		Trades90d         uint64   `json:"trades_90d"`
		WinRate           *float64 `json:"win_rate"`
		ROIPct            *float64 `json:"roi_pct"`
		ROIReliable       *bool    `json:"roi_reliable"`
		FillsTruncated    bool     `json:"fills_truncated"`
		ProfitFactor      *float64 `json:"profit_factor"`
		AvgHoldingSeconds *uint64  `json:"avg_holding_seconds"`
		DistinctCoins     uint32   `json:"distinct_coins"`
		ActiveCoins       []string `json:"active_coins"`
		FollowDirection   string   `json:"follow_direction"`
		NetPnlUSDC        *float64 `json:"net_pnl_usdc"`
		AccountValueUSDC  *float64 `json:"account_value_usdc"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return v
	}
	v.Trades7d = m.Trades7d
	v.Trades90d = m.Trades90d
	v.ActiveCoins = m.ActiveCoins
	v.FollowDirection = m.FollowDirection
	if m.Trades7d > 0 {
		v.SampleTrades = m.Trades7d
	} else {
		v.SampleTrades = m.Trades90d
	}
	if m.WinRate != nil {
		v.WinRate = strconv.FormatFloat(*m.WinRate, 'f', 4, 64)
	}
	if m.ROIPct != nil {
		v.ReturnRatio = strconv.FormatFloat(*m.ROIPct/100.0, 'f', 4, 64)
	}
	if m.ROIReliable != nil {
		v.ROIReliable = *m.ROIReliable
	} else if m.ROIPct != nil {
		v.ROIReliable = true
	}
	v.FillsTruncated = m.FillsTruncated
	if m.ProfitFactor != nil {
		v.ProfitFactor = strconv.FormatFloat(*m.ProfitFactor, 'f', 4, 64)
	}
	if m.AvgHoldingSeconds != nil {
		v.AvgHoldingSeconds = *m.AvgHoldingSeconds
	}
	v.ActiveCoinCount = m.DistinctCoins
	if m.NetPnlUSDC != nil {
		v.NetPnlUSDC = strconv.FormatFloat(*m.NetPnlUSDC, 'f', 2, 64)
	}
	if m.AccountValueUSDC != nil {
		v.AccountValueUSDC = strconv.FormatFloat(*m.AccountValueUSDC, 'f', 2, 64)
	}
	return v
}

func formatIntelCategorySummary(category, asset string) string {
	a := strings.TrimSpace(asset)
	if a == "" {
		a = "全市场"
	}
	switch strings.ToLower(strings.TrimSpace(category)) {
	case "etf_or_institutional_flow":
		return a + " ETF 与机构资金流动"
	case "exchange_or_protocol_hack":
		return a + " 交易所或协议安全事件"
	case "regulatory_enforcement":
		return a + " 监管与政策执法动态"
	case "liquidation_cascade":
		return a + " 市场连环强平异动"
	case "macro_rate_cpi":
		return a + " 宏观利率与 CPI 风险事件"
	case "market_structure_other":
		return a + " 市场结构异动"
	case "stablecoin_depeg":
		return a + " 稳定币脱锚风险"
	case "listing_or_delisting":
		return a + " 币种上下架动态"
	default:
		return a + " 市场风险动态"
	}
}

func toPublicLeaderboardEntry(w pg.RadarWhale) *public.PublicLeaderboardEntry {
	tags := []string{}
	if w.StyleTag != "" {
		tags = append(tags, w.StyleTag)
	}
	snap := parseWhaleMetricsSnapshot(w.MetricsSnapshot)
	winRate := snap.WinRate
	if winRate == "" && w.WinRate != nil {
		winRate = formatFloatPtr(w.WinRate, 4)
	}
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
	return &public.PublicLeaderboardEntry{
		MaskedAddress:     maskAddress(w.Address),
		Tier:              w.Tier,
		CopyabilityScore:  formatFloatPtr(w.CopyabilityScore, 2),
		ReturnRatio:       snap.ReturnRatio,
		MaxDrawdownRatio:  formatFloatPtr(w.MaxDrawdown, 4),
		StyleTags:         tags,
		RulesetHash:       w.RulesetHash,
		SampleTrades:      snap.SampleTrades,
		WinRate:           winRate,
		ProfitFactor:      snap.ProfitFactor,
		Trades_7D:         snap.Trades7d,
		Trades_90D:        snap.Trades90d,
		DistinctCoins:     snap.ActiveCoinCount,
		AvgHoldingSeconds: snap.AvgHoldingSeconds,
		RoiReliable:       snap.ROIReliable,
		FillsTruncated:    snap.FillsTruncated,
		NetPnlUsdc:        snap.NetPnlUSDC,
		AccountValueUsdc:  snap.AccountValueUSDC,
		FollowDirection:   dir,
		ActiveCoins:       activeCoins,
	}
}

func normalizeDirectionFilter(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "forward":
		return "forward"
	case "reverse":
		return "reverse"
	default:
		return ""
	}
}

func maskAddress(addr string) string {
	trimmed := strings.TrimSpace(addr)
	if len(trimmed) <= 12 {
		return trimmed
	}
	return trimmed[:6] + "..." + trimmed[len(trimmed)-4:]
}

func formatFloatPtr(v *float64, prec int) string {
	if v == nil {
		return "0"
	}
	return strconv.FormatFloat(*v, 'f', prec, 64)
}

func parsePagination(p *common.PaginationRequest, defaultSize int32) (limit, offset int32) {
	limit = defaultSize
	if p != nil && p.GetPageSize() > 0 {
		limit = int32(min(p.GetPageSize(), 500))
	}
	if p != nil && p.GetCursor() != "" {
		if parsed, err := strconv.ParseInt(p.GetCursor(), 10, 32); err == nil && parsed > 0 {
			offset = int32(parsed)
		}
	}
	return limit, offset
}

func nextCursor(offset, limit int32, got int) string {
	if got < int(limit) {
		return ""
	}
	return strconv.Itoa(int(offset + limit))
}

func extractTimeRange(tr *common.TimeRange, defaultLookback time.Duration) (fromMs, toMs int64) {
	now := time.Now().UTC().UnixMilli()
	toMs = now
	fromMs = now - defaultLookback.Milliseconds()
	if tr != nil {
		if tr.GetStartMs() > 0 {
			fromMs = tr.GetStartMs()
		}
		if tr.GetEndMs() > 0 {
			toMs = tr.GetEndMs()
		}
	}
	return fromMs, toMs
}
