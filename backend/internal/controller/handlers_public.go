package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	rawRefresh := strings.TrimSpace(req.Msg.GetRefreshToken())
	if rawRefresh == "" {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_missing", "missing refresh token", false, RequestIDFromContext(ctx))
	}
	claims, err := h.gw.verifier.Verify(ctx, rawRefresh)
	if err != nil {
		return nil, NewConnectError(connect.CodeUnauthenticated, "token_invalid", "invalid refresh token", false, RequestIDFromContext(ctx))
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
	return connect.NewResponse(&public.RefreshSessionResponse{
		AccessToken: resp.Msg.GetAccessToken(),
		ExpiresAtMs: resp.Msg.GetExpiresAtMs(),
		Roles:       claims.Roles,
	}), nil
}

func (h *authPublicHandler) Logout(_ context.Context, _ *connect.Request[public.LogoutRequest]) (*connect.Response[public.LogoutResponse], error) {
	return connect.NewResponse(&public.LogoutResponse{
		Revoked:     true,
		RevokedAtMs: time.Now().UTC().UnixMilli(),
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
	limit, offset := parsePagination(req.Msg.GetPagination(), 20)
	whales, err := h.gw.deps.PG.ListWhalesByStatusTier(ctx, "active", req.Msg.GetTierFilter(), limit, offset)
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
	w, err := h.gw.deps.PG.GetWhale(ctx, req.Msg.GetMaskedAddress())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&public.GetTraderPublicProfileResponse{
		Summary:     toPublicLeaderboardEntry(w),
		WinRate:     formatFloatPtr(w.WinRate, 4),
		UpdatedAtMs: w.UpdatedAt.UTC().UnixMilli(),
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
		DefaultSignalNetwork:    common.NetworkMode_NETWORK_MODE_MAINNET,
		DefaultExecutionNetwork: common.NetworkMode_NETWORK_MODE_TESTNET,
		UpdatedAtMs:             time.Now().UTC().UnixMilli(),
	}), nil
}

type intelPublicHandler struct {
	gw *Gateway
}

var _ publicconnect.IntelPublicServiceHandler = (*intelPublicHandler)(nil)

func (h *intelPublicHandler) ListMacroIndices(_ context.Context, _ *connect.Request[public.ListMacroIndicesRequest]) (*connect.Response[public.ListMacroIndicesResponse], error) {
	return connect.NewResponse(&public.ListMacroIndicesResponse{
		Points:     []*public.MacroIndexPoint{},
		Pagination: &common.PaginationMeta{},
	}), nil
}

func (h *intelPublicHandler) ListAssetCategoryEvents(ctx context.Context, req *connect.Request[public.ListAssetCategoryEventsRequest]) (*connect.Response[public.ListAssetCategoryEventsResponse], error) {
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, _ := parsePagination(req.Msg.GetPagination(), 50)
	fromMs, toMs := extractTimeRange(req.Msg.GetTimeRange(), 24*time.Hour)
	category := ""
	if cats := req.Msg.GetCategories(); len(cats) > 0 {
		category = cats[0]
	}
	rows, err := h.gw.deps.CH.ReadAnonymizedIntelPIT(ctx, ch.AnonymizedIntelPITQuery{
		FromMs:        fromMs,
		CutoffMs:      toMs,
		EventCategory: category,
		Limit:         uint32(max(limit, 1)),
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	events := make([]*public.AssetCategoryEventItem, 0, len(rows))
	for _, row := range rows {
		events = append(events, &public.AssetCategoryEventItem{
			EventId:                row.ItemID,
			EventCategory:          row.EventCategory,
			Severity:               strconv.FormatUint(uint64(row.SeverityLevel), 10),
			ImpactScope:            row.ImpactScope,
			AssetLabel:             row.PrimaryAsset,
			PublishedAtMs:          row.PublishedAtMs,
			EffectiveAvailableAtMs: row.EffectiveAvailableAtMs,
		})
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

type wikiPublicHandler struct {
	gw *Gateway
}

var _ publicconnect.WikiPublicServiceHandler = (*wikiPublicHandler)(nil)

func (h *wikiPublicHandler) ListWikiPages(_ context.Context, req *connect.Request[public.ListWikiPagesRequest]) (*connect.Response[public.ListWikiPagesResponse], error) {
	baseDir, err := filepath.Abs(h.gw.deps.WikiDir)
	if err != nil {
		return nil, MapError(context.Background(), err)
	}
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return connect.NewResponse(&public.ListWikiPagesResponse{Pagination: &common.PaginationMeta{}}), nil
		}
		return nil, MapError(context.Background(), err)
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
	if slug == "" || strings.ContainsAny(slug, `/\..`) {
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
	proposals, err := h.gw.deps.PG.ListProposalsByStatus(ctx, "deployed", limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	reports := make([]*public.PublicExperimentSummary, 0, len(proposals))
	for _, p := range proposals {
		var completedMs int64
		if p.DeployedAt != nil {
			completedMs = p.DeployedAt.UTC().UnixMilli()
		}
		reports = append(reports, &public.PublicExperimentSummary{
			RoundCode:        p.Title,
			ExperimentType:   p.ProposalType,
			Conclusion:       p.Status,
			DeltaSummaryJson: string(p.MetricsComparison),
			CompletedAtMs:    completedMs,
		})
	}
	return connect.NewResponse(&public.ListExperimentReportsResponse{
		Reports:    reports,
		Pagination: &common.PaginationMeta{HasMore: len(reports) == int(limit)},
	}), nil
}

func toPublicLeaderboardEntry(w pg.RadarWhale) *public.PublicLeaderboardEntry {
	tags := []string{}
	if w.StyleTag != "" {
		tags = append(tags, w.StyleTag)
	}
	return &public.PublicLeaderboardEntry{
		MaskedAddress:    maskAddress(w.Address),
		Tier:             w.Tier,
		CopyabilityScore: formatFloatPtr(w.CopyabilityScore, 2),
		MaxDrawdownRatio: formatFloatPtr(w.MaxDrawdown, 4),
		StyleTags:        tags,
		RulesetHash:      w.RulesetHash,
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
		limit = int32(min(p.GetPageSize(), 100))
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
