package controller

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/admin"
	"echelonfi/gen/echelon/admin/adminconnect"
	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/stream"
	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/buildinfo"
)

type radarAdminHandler struct {
	gw *Gateway
}

var _ adminconnect.RadarAdminServiceHandler = (*radarAdminHandler)(nil)

func (h *radarAdminHandler) ListFilterRulesets(ctx context.Context, req *connect.Request[admin.ListFilterRulesetsRequest]) (*connect.Response[admin.ListFilterRulesetsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	rows, err := h.gw.deps.PG.ListFilterRulesets(ctx, req.Msg.GetStatusFilter(), limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	out := make([]*admin.FilterRulesetItem, 0, len(rows))
	for _, rs := range rows {
		out = append(out, toProtoFilterRuleset(rs))
	}
	return connect.NewResponse(&admin.ListFilterRulesetsResponse{
		Rulesets:   out,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(out)), HasMore: len(out) == int(limit), TotalCount: uint64(len(out))},
	}), nil
}

func (h *radarAdminHandler) CreateFilterRuleset(ctx context.Context, req *connect.Request[admin.CreateFilterRulesetRequest]) (*connect.Response[admin.CreateFilterRulesetResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	combined, err := json.Marshal(map[string]json.RawMessage{
		"pre_filter_config":       json.RawMessage(req.Msg.GetPreFilterConfigJson()),
		"anti_cheat_thresholds":   json.RawMessage(req.Msg.GetAntiCheatThresholdsJson()),
		"copyability_weights":     json.RawMessage(req.Msg.GetCopyabilityWeightsJson()),
		"style_classifier_config": json.RawMessage(req.Msg.GetStyleClassifierConfigJson()),
	})
	if err != nil {
		return nil, MapError(ctx, fmt.Errorf("%w: invalid ruleset json", ErrInvalidArgument))
	}
	canonical, err := CanonicalizeJSON(combined)
	if err != nil {
		return nil, MapError(ctx, fmt.Errorf("%w: canonicalize ruleset json: %s", ErrInvalidArgument, err.Error()))
	}
	hash := sha256Hex(canonical)
	rs, err := h.gw.deps.PG.InsertFilterRuleset(ctx, pg.InsertFilterRulesetParams{
		RulesetHash:           hash,
		Name:                  req.Msg.GetName(),
		Description:           req.Msg.GetDescription(),
		Status:                "draft",
		PreFilterConfig:       []byte(req.Msg.GetPreFilterConfigJson()),
		AntiCheatThresholds:   []byte(req.Msg.GetAntiCheatThresholdsJson()),
		CopyabilityWeights:    []byte(req.Msg.GetCopyabilityWeightsJson()),
		StyleClassifierConfig: []byte(req.Msg.GetStyleClassifierConfigJson()),
		ParentHash:            req.Msg.GetParentHash(),
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, NewConnectError(connect.CodeAlreadyExists, "conflict", "filter ruleset with same digest already exists", false, RequestIDFromContext(ctx))
		}
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.CreateFilterRulesetResponse{Ruleset: toProtoFilterRuleset(rs)}), nil
}

func (h *radarAdminHandler) ActivateFilterRuleset(ctx context.Context, req *connect.Request[admin.ActivateFilterRulesetRequest]) (*connect.Response[admin.ActivateFilterRulesetResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	var (
		activated pg.RadarFilterRuleset
		res       AsyncSubmitResult
	)
	if err := h.gw.deps.PG.RunInTx(ctx, func(txCtx context.Context) error {
		if archErr := h.gw.deps.PG.ArchiveActiveFilterRuleset(txCtx); archErr != nil {
			return fmt.Errorf("archive active filter ruleset: %w", archErr)
		}
		var actErr error
		activated, actErr = h.gw.deps.PG.ActivateFilterRuleset(txCtx, req.Msg.GetRulesetHash())
		if actErr != nil {
			return fmt.Errorf("activate filter ruleset: %w", actErr)
		}
		var subErr error
		res, subErr = SubmitAsyncTask(txCtx, h.gw.deps.PG, AsyncSubmitRequest{
			Scope:          "radar_rescore",
			IdempotencyKey: fmt.Sprintf("activate:%s:%d", req.Msg.GetRulesetHash(), time.Now().UTC().UnixMilli()),
			StreamName:     mq.StreamCmdWork,
			Subject:        "cmd.radar.rescore",
			TraceID:        RequestIDFromContext(txCtx),
			Summary:        map[string]string{"ruleset_hash": req.Msg.GetRulesetHash(), "reason": req.Msg.GetReason()},
			PayloadMsg:     req.Msg,
		})
		return subErr
	}); err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.ActivateFilterRulesetResponse{
		Ruleset: toProtoFilterRuleset(activated),
		Receipt: res.Receipt,
	}), nil
}

func (h *radarAdminHandler) TriggerRadarRescore(ctx context.Context, req *connect.Request[admin.TriggerRadarRescoreRequest]) (*connect.Response[admin.TriggerRadarRescoreResponse], error) {
	res, err := SubmitAsyncTask(ctx, h.gw.deps.PG, AsyncSubmitRequest{
		Scope:          "radar_rescore",
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		StreamName:     mq.StreamCmdWork,
		Subject:        "cmd.radar.rescore",
		TraceID:        RequestIDFromContext(ctx),
		Summary: map[string]string{
			"signal_network": networkModeString(req.Msg.GetSignalNetwork()),
			"ruleset_hash":   req.Msg.GetRulesetHash(),
			"reason":         req.Msg.GetReason(),
		},
		PayloadMsg: req.Msg,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.TriggerRadarRescoreResponse{Receipt: res.Receipt}), nil
}

type intelAdminHandler struct {
	gw *Gateway
}

var _ adminconnect.IntelAdminServiceHandler = (*intelAdminHandler)(nil)

func (h *intelAdminHandler) ListIntelSources(ctx context.Context, req *connect.Request[admin.ListIntelSourcesRequest]) (*connect.Response[admin.ListIntelSourcesResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	rows, err := h.gw.deps.PG.ListIntelSources(ctx)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	sources := make([]*admin.IntelSourceItem, 0, len(rows))
	for _, r := range rows {
		if req.Msg.GetEnabledOnly() && !r.Enabled {
			continue
		}
		if req.Msg.GetCategoryFilter() != "" && r.SourceCategory != req.Msg.GetCategoryFilter() {
			continue
		}
		var fetchedMs int64
		if r.LastSuccessAt != nil {
			fetchedMs = r.LastSuccessAt.UTC().UnixMilli()
		}
		status := "ok"
		if r.ConsecutiveFailures > 0 {
			status = "degraded"
		}
		sources = append(sources, &admin.IntelSourceItem{
			SourceKey:       r.SourceKey,
			SourceCategory:  r.SourceCategory,
			Lang:            r.Lang,
			SourceUrl:       r.SourceURL,
			PollIntervalSec: uint32(max(r.PollIntervalSec, 0)),
			PubLagMs:        r.PubLagMs,
			Enabled:         r.Enabled,
			LastStatus:      status,
			LastFetchedAtMs: fetchedMs,
		})
	}
	return connect.NewResponse(&admin.ListIntelSourcesResponse{Sources: sources}), nil
}

func (h *intelAdminHandler) UpdateIntelSource(ctx context.Context, req *connect.Request[admin.UpdateIntelSourceRequest]) (*connect.Response[admin.UpdateIntelSourceResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	payload, err := json.Marshal(map[string]any{
		"source_key":        req.Msg.GetSourceKey(),
		"enabled":           req.Msg.GetEnabled(),
		"poll_interval_sec": req.Msg.GetPollIntervalSec(),
		"pub_lag_ms":        req.Msg.GetPubLagMs(),
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	saved, err := UpdateRuntimeConfigAtomic(ctx, h.gw.deps.PG, RuntimeConfigUpdateInput{
		Namespace:   "intel_scraper",
		ApplyMode:   "config_hot_reload",
		PayloadJSON: payload,
		Description: "update intel source " + req.Msg.GetSourceKey(),
		UpdatedBy:   claims.SubjectID,
		Reason:      req.Msg.GetReason(),
		TraceID:     RequestIDFromContext(ctx),
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.UpdateIntelSourceResponse{
		Source: &admin.IntelSourceItem{
			SourceKey:       req.Msg.GetSourceKey(),
			Enabled:         req.Msg.GetEnabled(),
			PollIntervalSec: req.Msg.GetPollIntervalSec(),
			PubLagMs:        req.Msg.GetPubLagMs(),
		},
		ConfigDigest: saved.ConfigDigest,
	}), nil
}

func (h *intelAdminHandler) ListIntelTaxonomy(ctx context.Context, _ *connect.Request[admin.ListIntelTaxonomyRequest]) (*connect.Response[admin.ListIntelTaxonomyResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	rows, err := h.gw.deps.PG.ListActiveIntelCategories(ctx)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.IntelTaxonomyItem, 0, len(rows))
	for _, r := range rows {
		items = append(items, &admin.IntelTaxonomyItem{
			EventCategory:      r.EventCategory,
			DefaultImpactScope: r.DefaultImpactScope,
			DefaultPubLagMs:    r.DefaultPubLagMs,
			RiskWeight:         r.RiskWeight.String(),
			DefaultSeverity:    strconv.FormatInt(int64(r.DefaultSeverity), 10),
			IsActive:           r.IsActive,
		})
	}
	return connect.NewResponse(&admin.ListIntelTaxonomyResponse{Items: items}), nil
}

func (h *intelAdminHandler) UpsertIntelTaxonomy(ctx context.Context, req *connect.Request[admin.UpsertIntelTaxonomyRequest]) (*connect.Response[admin.UpsertIntelTaxonomyResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	item := req.Msg.GetItem()
	payload, err := json.Marshal(item)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	saved, err := UpdateRuntimeConfigAtomic(ctx, h.gw.deps.PG, RuntimeConfigUpdateInput{
		Namespace:   "intel_taxonomy",
		ApplyMode:   "config_hot_reload",
		PayloadJSON: payload,
		Description: "upsert intel taxonomy " + item.GetEventCategory(),
		UpdatedBy:   claims.SubjectID,
		Reason:      req.Msg.GetReason(),
		TraceID:     RequestIDFromContext(ctx),
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.UpsertIntelTaxonomyResponse{
		Item:         item,
		ConfigDigest: saved.ConfigDigest,
	}), nil
}

func (h *intelAdminHandler) TriggerIntelScrape(ctx context.Context, req *connect.Request[admin.TriggerIntelScrapeRequest]) (*connect.Response[admin.TriggerIntelScrapeResponse], error) {
	res, err := SubmitAsyncTask(ctx, h.gw.deps.PG, AsyncSubmitRequest{
		Scope:          "intel_scrape",
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		StreamName:     mq.StreamCmdWork,
		Subject:        "cmd.intel.scrape",
		TraceID:        RequestIDFromContext(ctx),
		Summary:        map[string]any{"source_keys": req.Msg.GetSourceKeys(), "reason": req.Msg.GetReason()},
		PayloadMsg:     req.Msg,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.TriggerIntelScrapeResponse{Receipt: res.Receipt}), nil
}

type decisionAdminHandler struct {
	gw *Gateway
}

var _ adminconnect.DecisionAdminServiceHandler = (*decisionAdminHandler)(nil)

func (h *decisionAdminHandler) ListPromptSkills(ctx context.Context, req *connect.Request[admin.ListPromptSkillsRequest]) (*connect.Response[admin.ListPromptSkillsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 50)
	rows, err := h.gw.deps.PG.ListAllPromptSkills(ctx, req.Msg.GetActiveOnly(), limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.PromptSkillItem, 0, len(rows))
	for _, r := range rows {
		items = append(items, &admin.PromptSkillItem{
			SkillId:         r.SkillID,
			SkillDigest:     r.SkillDigest,
			Title:           r.Name,
			ContentMarkdown: r.PromptBlockEn,
			IsActive:        r.Status == "active",
			UpdatedAtMs:     r.UpdatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.ListPromptSkillsResponse{
		Skills:     items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: len(items) == int(limit), TotalCount: uint64(len(items))},
	}), nil
}

func (h *decisionAdminHandler) UpsertPromptSkill(ctx context.Context, req *connect.Request[admin.UpsertPromptSkillRequest]) (*connect.Response[admin.UpsertPromptSkillResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	digest := sha256Hex([]byte(req.Msg.GetContentMarkdown()))
	if len(digest) > 16 {
		digest = digest[:16]
	}
	status := "draft"
	if req.Msg.GetActivate() {
		status = "active"
	}
	var saved pg.DecisionPromptSkill
	err := h.gw.deps.PG.RunInTx(ctx, func(txCtx context.Context) error {
		if req.Msg.GetActivate() {
			if archErr := h.gw.deps.PG.ArchiveActivePromptSkill(txCtx, req.Msg.GetSkillId()); archErr != nil {
				return fmt.Errorf("archive previous active skill: %w", archErr)
			}
		}
		var insErr error
		saved, insErr = h.gw.deps.PG.InsertPromptSkill(txCtx, pg.InsertPromptSkillParams{
			SkillID:       req.Msg.GetSkillId(),
			SkillDigest:   digest,
			Name:          req.Msg.GetTitle(),
			Category:      "regime_filter",
			Status:        status,
			Priority:      100,
			PromptBlockEn: req.Msg.GetContentMarkdown(),
			MaxTokens:     300,
			ChangeNotes:   req.Msg.GetReason(),
		})
		return insErr
	})
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, NewConnectError(connect.CodeAlreadyExists, "conflict", "prompt skill with same digest already exists", false, RequestIDFromContext(ctx))
		}
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.UpsertPromptSkillResponse{
		Skill: &admin.PromptSkillItem{
			SkillId:         saved.SkillID,
			SkillDigest:     saved.SkillDigest,
			Title:           saved.Name,
			ContentMarkdown: saved.PromptBlockEn,
			IsActive:        saved.Status == "active",
			UpdatedAtMs:     saved.UpdatedAt.UTC().UnixMilli(),
		},
	}), nil
}

func (h *decisionAdminHandler) ListPromptCacheEntries(ctx context.Context, req *connect.Request[admin.ListPromptCacheEntriesRequest]) (*connect.Response[admin.ListPromptCacheEntriesResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	total, err := h.gw.deps.PG.CountPromptCache(ctx)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	rows, err := h.gw.deps.PG.ListPromptCacheEntries(ctx, req.Msg.GetModelNameFilter(), limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	qhFilter := strings.TrimSpace(req.Msg.GetQuestionsHashFilter())
	entries := make([]*admin.PromptCacheEntry, 0, len(rows))
	for _, r := range rows {
		if qhFilter != "" && r.QuestionsHash != qhFilter {
			continue
		}
		var lastHitMs int64
		if !r.LastHitAt.IsZero() && r.LastHitAt.Year() >= 2000 {
			lastHitMs = r.LastHitAt.UTC().UnixMilli()
		}
		entries = append(entries, &admin.PromptCacheEntry{
			PromptHash:    r.PromptHash,
			ModelName:     r.ModelName,
			QuestionsHash: r.QuestionsHash,
			HitCount:      uint64(max(r.HitCount, 0)),
			CachedAtMs:    r.CachedAt.UTC().UnixMilli(),
			LastHitAtMs:   lastHitMs,
		})
	}
	return connect.NewResponse(&admin.ListPromptCacheEntriesResponse{
		Entries:    entries,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(rows)), HasMore: len(rows) == int(limit), TotalCount: uint64(max(total, 0))},
	}), nil
}

func (h *decisionAdminHandler) TriggerDecisionEval(ctx context.Context, req *connect.Request[admin.TriggerDecisionEvalRequest]) (*connect.Response[admin.TriggerDecisionEvalResponse], error) {
	res, err := SubmitAsyncTask(ctx, h.gw.deps.PG, AsyncSubmitRequest{
		Scope:          "decision_eval",
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
		StreamName:     mq.StreamCmdWork,
		Subject:        "cmd.research.decision_eval",
		TraceID:        RequestIDFromContext(ctx),
		Summary:        map[string]any{"dataset_split": req.Msg.GetDatasetSplit(), "skill_digests": req.Msg.GetSkillDigests()},
		PayloadMsg:     req.Msg,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.TriggerDecisionEvalResponse{Receipt: res.Receipt}), nil
}

type opsAdminHandler struct {
	gw *Gateway
}

var _ adminconnect.OpsAdminServiceHandler = (*opsAdminHandler)(nil)

func (h *opsAdminHandler) ListExperimentRounds(ctx context.Context, req *connect.Request[admin.ListExperimentRoundsRequest]) (*connect.Response[admin.ListExperimentRoundsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	rows, err := h.gw.deps.PG.ListExperimentRounds(ctx, "", req.Msg.GetExperimentTypeFilter(), limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	splitFilter := strings.TrimSpace(req.Msg.GetDatasetSplitFilter())
	rounds := make([]*admin.ExperimentRoundItem, 0, len(rows))
	for _, r := range rows {
		if splitFilter != "" && r.DatasetSplit != splitFilter {
			continue
		}
		var completedMs int64
		if r.CompletedAt != nil {
			completedMs = r.CompletedAt.UTC().UnixMilli()
		}
		rounds = append(rounds, &admin.ExperimentRoundItem{
			RoundId:            r.ID,
			RoundCode:          r.RoundCode,
			ExperimentType:     r.ExperimentType,
			DatasetSplit:       r.DatasetSplit,
			HoldoutConsumed:    r.HoldoutConsumed,
			TimeRange:          &common.TimeRange{StartMs: r.WindowStartMs, EndMs: r.WindowEndMs},
			KoiRulesetHash:     r.KoiRulesetHash,
			Status:             r.Status,
			LeakageAuditPassed: r.LeakageAuditPassed,
			OverfitCheckPassed: r.OverfitCheckPassed,
			Hypothesis:         r.Hypothesis,
			Conclusion:         r.Conclusion,
			WikiPagePath:       r.WikiPagePath,
			CreatedAtMs:        r.CreatedAt.UTC().UnixMilli(),
			CompletedAtMs:      completedMs,
		})
	}
	return connect.NewResponse(&admin.ListExperimentRoundsResponse{
		Rounds:     rounds,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(rows)), HasMore: len(rows) == int(limit)},
	}), nil
}

func (h *opsAdminHandler) GetExperimentRound(ctx context.Context, req *connect.Request[admin.GetExperimentRoundRequest]) (*connect.Response[admin.GetExperimentRoundResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	r, err := h.gw.deps.PG.GetExperimentRound(ctx, req.Msg.GetRoundId())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	var completedMs int64
	if r.CompletedAt != nil {
		completedMs = r.CompletedAt.UTC().UnixMilli()
	}
	return connect.NewResponse(&admin.GetExperimentRoundResponse{
		Round: &admin.ExperimentRoundItem{
			RoundId:            r.ID,
			RoundCode:          r.RoundCode,
			ExperimentType:     r.ExperimentType,
			DatasetSplit:       r.DatasetSplit,
			HoldoutConsumed:    r.HoldoutConsumed,
			TimeRange:          &common.TimeRange{StartMs: r.WindowStartMs, EndMs: r.WindowEndMs},
			KoiRulesetHash:     r.KoiRulesetHash,
			Status:             r.Status,
			LeakageAuditPassed: r.LeakageAuditPassed,
			OverfitCheckPassed: r.OverfitCheckPassed,
			Hypothesis:         r.Hypothesis,
			Conclusion:         r.Conclusion,
			WikiPagePath:       r.WikiPagePath,
			CreatedAtMs:        r.CreatedAt.UTC().UnixMilli(),
			CompletedAtMs:      completedMs,
		},
		MetricsReportJson:      string(r.CandidateMetrics),
		LeakageAuditReportJson: string(r.LeakageAuditReport),
	}), nil
}

func (h *opsAdminHandler) TriggerResearchRound(ctx context.Context, req *connect.Request[admin.TriggerResearchRoundRequest]) (*connect.Response[admin.TriggerResearchRoundResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	if h.gw.deps.Clients.Research == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Research.TriggerResearchRoundInternal(ctx, connect.NewRequest(&internalpb.TriggerResearchRoundInternalRequest{
		ExperimentType: req.Msg.GetExperimentType(),
		DatasetSplit:   req.Msg.GetDatasetSplit(),
		TimeRange:      req.Msg.GetTimeRange(),
		Hypothesis:     req.Msg.GetHypothesis(),
		Actor:          claims.SubjectID,
		IdempotencyKey: req.Msg.GetIdempotencyKey(),
	}))
	if err != nil {
		return nil, fmt.Errorf("research TriggerResearchRoundInternal: %w", err)
	}
	return connect.NewResponse(&admin.TriggerResearchRoundResponse{
		RoundId: resp.Msg.GetRoundId(),
		Receipt: resp.Msg.GetReceipt(),
	}), nil
}

func (h *opsAdminHandler) ListProposals(ctx context.Context, req *connect.Request[admin.ListProposalsRequest]) (*connect.Response[admin.ListProposalsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 20)
	rows, err := h.gw.deps.PG.ListProposalsByStatus(ctx, req.Msg.GetStatusFilter(), limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.ProposalItem, 0, len(rows))
	for _, r := range rows {
		if req.Msg.GetTargetServiceFilter() != "" && r.TargetService != req.Msg.GetTargetServiceFilter() {
			continue
		}
		items = append(items, &admin.ProposalItem{
			ProposalId:             r.ID,
			RoundId:                r.RoundID,
			TargetService:          r.TargetService,
			ProposalType:           r.ProposalType,
			Title:                  r.Title,
			Status:                 r.Status,
			TargetArtifactDigest:   r.TargetArtifactDigest,
			BaselineArtifactDigest: r.BaselineArtifactDigest,
			GitBranch:              r.GitBranch,
			PrUrl:                  r.PrURL,
			GitCommitSha:           strings.TrimSpace(r.GitCommitSha),
			PrevCommitSha:          strings.TrimSpace(r.PrevCommitSha),
			DeployedImageTag:       r.DeployedImageTag,
			DiffSummaryJson:        string(r.DiffSummary),
			MetricsComparisonJson:  string(r.MetricsComparison),
			ReviewedBy:             r.ReviewedBy,
			ReviewComment:          r.ReviewComment,
			CreatedAtMs:            r.CreatedAt.UTC().UnixMilli(),
			UpdatedAtMs:            r.UpdatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.ListProposalsResponse{
		Proposals:  items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: len(items) == int(limit)},
	}), nil
}

var allowedReleaseServices = map[string]struct{}{
	"audit-logger":        {},
	"copy-engine":         {},
	"decision-worker":     {},
	"gateway":             {},
	"intel-scraper":       {},
	"outbox-relay":        {},
	"radar-worker":        {},
	"trade-collector":     {},
	"whale-ingest":        {},
	"account-vault":       {},
	"ai-research-service": {},
	"backtest-service":    {},
}

func (h *opsAdminHandler) SubmitReleaseProposal(ctx context.Context, req *connect.Request[admin.SubmitReleaseProposalRequest]) (*connect.Response[admin.SubmitReleaseProposalResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	targetService := strings.TrimSpace(req.Msg.GetTargetService())
	if _, ok := allowedReleaseServices[targetService]; !ok {
		return nil, NewConnectError(connect.CodeInvalidArgument, "invalid_target_service", "unsupported target_service: "+targetService, false, RequestIDFromContext(ctx))
	}
	targetVersion := strings.TrimSpace(req.Msg.GetTargetVersion())
	gitCommit := strings.ToLower(strings.TrimSpace(req.Msg.GetGitCommitSha()))
	prevCommit := strings.ToLower(strings.TrimSpace(req.Msg.GetPrevCommitSha()))
	title := strings.TrimSpace(req.Msg.GetTitle())
	summary := strings.TrimSpace(req.Msg.GetSummary())
	if targetVersion == "" || len(gitCommit) < 7 || title == "" {
		return nil, NewConnectError(connect.CodeInvalidArgument, "invalid_release_proposal", "target_version, git_commit_sha (>=7 chars) and title are required", false, RequestIDFromContext(ctx))
	}
	proposalType := strings.TrimSpace(req.Msg.GetProposalType())
	if proposalType == "" {
		proposalType = "service_release"
	}
	claims, _ := ClaimsFromContext(ctx)
	actor := claims.SubjectID
	if actor == "" {
		actor = "admin"
	}
	digest := sha256Hex([]byte(fmt.Sprintf("%s|%s|%s|%s|%s", targetService, targetVersion, gitCommit, title, summary)))
	baselineDigest := ""
	if prevCommit != "" {
		baselineDigest = sha256Hex([]byte(fmt.Sprintf("%s|%s", targetService, prevCommit)))
	}
	branch := strings.TrimSpace(req.Msg.GetGitBranch())
	if branch == "" {
		branch = fmt.Sprintf("release-%s-%s-%s", targetService, targetVersion, digest[:8])
	}
	diffJSON, err := json.Marshal(map[string]string{
		"target_service": targetService,
		"target_version": targetVersion,
		"git_commit_sha": gitCommit,
		"prev_commit":    prevCommit,
		"summary":        summary,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	nowMs := time.Now().UTC().UnixMilli()
	var created pg.ResearchProposal
	if err := h.gw.deps.PG.RunInTx(ctx, func(txCtx context.Context) error {
		round, rErr := h.gw.deps.PG.InsertExperimentRound(txCtx, pg.InsertExperimentRoundParams{
			RoundCode:      "REL-" + digest[:16],
			ExperimentType: "end_to_end_replay",
			DatasetSplit:   "validation",
			WindowStartMs:  nowMs - 60_000,
			WindowEndMs:    nowMs,
			GitCommitSha:   gitCommit,
			Hypothesis:     fmt.Sprintf("%s 发布至 %s：%s", targetService, targetVersion, title),
		})
		if rErr != nil {
			return fmt.Errorf("create release round: %w", rErr)
		}
		var pErr error
		created, pErr = h.gw.deps.PG.InsertProposal(txCtx, pg.InsertProposalParams{
			RoundID:                round.ID,
			TargetService:          targetService,
			ProposalType:           proposalType,
			Title:                  title,
			TargetArtifactDigest:   digest,
			BaselineArtifactDigest: baselineDigest,
			GitBranch:              branch,
			GitCommitSha:           gitCommit,
			PrevCommitSha:          prevCommit,
			DeployedImageTag:       targetVersion,
			ReportMarkdown:         fmt.Sprintf("# %s\n\n目标服务：`%s`\n目标版本：`%s`\n提交：`%s`\n基线：`%s`\n\n%s\n", title, targetService, targetVersion, gitCommit, prevCommit, summary),
			DiffSummary:            diffJSON,
			MetricsComparison:      []byte("{}"),
		})
		if pErr != nil {
			return fmt.Errorf("insert release proposal: %w", pErr)
		}
		if _, eErr := h.gw.deps.PG.InsertProposalEvent(txCtx, created.ID, "", "pending_review", actor, diffJSON); eErr != nil {
			return fmt.Errorf("insert release proposal event: %w", eErr)
		}
		return nil
	}); err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.SubmitReleaseProposalResponse{
		Proposal: &admin.ProposalItem{
			ProposalId:             created.ID,
			RoundId:                created.RoundID,
			TargetService:          created.TargetService,
			ProposalType:           created.ProposalType,
			Title:                  created.Title,
			Status:                 created.Status,
			TargetArtifactDigest:   created.TargetArtifactDigest,
			BaselineArtifactDigest: created.BaselineArtifactDigest,
			GitBranch:              created.GitBranch,
			PrUrl:                  created.PrURL,
			GitCommitSha:           strings.TrimSpace(created.GitCommitSha),
			PrevCommitSha:          strings.TrimSpace(created.PrevCommitSha),
			DeployedImageTag:       created.DeployedImageTag,
			DiffSummaryJson:        string(created.DiffSummary),
			MetricsComparisonJson:  string(created.MetricsComparison),
			ReviewedBy:             created.ReviewedBy,
			ReviewComment:          created.ReviewComment,
			CreatedAtMs:            created.CreatedAt.UTC().UnixMilli(),
			UpdatedAtMs:            created.UpdatedAt.UTC().UnixMilli(),
		},
	}), nil
}

func (h *opsAdminHandler) ApproveProposal(ctx context.Context, req *connect.Request[admin.ApproveProposalRequest]) (*connect.Response[admin.ApproveProposalResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	if h.gw.deps.Clients.Research == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	if req.Msg.GetDecision() == admin.ProposalDecision_PROPOSAL_DECISION_REJECT {
		_, err := h.gw.deps.Clients.Research.RejectProposalInternal(ctx, connect.NewRequest(&internalpb.RejectProposalInternalRequest{
			ProposalId: req.Msg.GetProposalId(),
			Actor:      claims.SubjectID,
			Reason:     req.Msg.GetReason(),
		}))
		if err != nil {
			return nil, fmt.Errorf("research RejectProposalInternal: %w", err)
		}
		return connect.NewResponse(&admin.ApproveProposalResponse{
			ProposalId: req.Msg.GetProposalId(),
			Decision:   admin.ProposalDecision_PROPOSAL_DECISION_REJECT,
		}), nil
	}
	resp, err := h.gw.deps.Clients.Research.ApproveProposalRelease(ctx, connect.NewRequest(&internalpb.ApproveProposalReleaseRequest{
		ProposalId:     req.Msg.GetProposalId(),
		ExpectedDigest: req.Msg.GetExpectedDigest(),
		Actor:          claims.SubjectID,
		Comment:        req.Msg.GetReason(),
	}))
	if err != nil {
		return nil, fmt.Errorf("research ApproveProposalRelease: %w", err)
	}
	return connect.NewResponse(&admin.ApproveProposalResponse{
		ProposalId: resp.Msg.GetProposalId(),
		Decision:   admin.ProposalDecision_PROPOSAL_DECISION_APPROVE,
		Receipt:    resp.Msg.GetReceipt(),
	}), nil
}

func (h *opsAdminHandler) RejectProposal(ctx context.Context, req *connect.Request[admin.RejectProposalRequest]) (*connect.Response[admin.RejectProposalResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	if h.gw.deps.Clients.Research == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Research.RejectProposalInternal(ctx, connect.NewRequest(&internalpb.RejectProposalInternalRequest{
		ProposalId: req.Msg.GetProposalId(),
		Actor:      claims.SubjectID,
		Reason:     req.Msg.GetReason(),
	}))
	if err != nil {
		return nil, fmt.Errorf("research RejectProposalInternal: %w", err)
	}
	return connect.NewResponse(&admin.RejectProposalResponse{
		ProposalId: resp.Msg.GetProposalId(),
		Status:     resp.Msg.GetStatus(),
	}), nil
}

func (h *opsAdminHandler) RollbackModel(ctx context.Context, req *connect.Request[admin.RollbackModelRequest]) (*connect.Response[admin.RollbackModelResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	if h.gw.deps.Clients.Research == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Research.RollbackProposal(ctx, connect.NewRequest(&internalpb.RollbackProposalRequest{
		ProposalId: req.Msg.GetProposalId(),
		Actor:      claims.SubjectID,
		Reason:     req.Msg.GetReason(),
	}))
	if err != nil {
		return nil, fmt.Errorf("research RollbackProposal: %w", err)
	}
	return connect.NewResponse(&admin.RollbackModelResponse{
		ProposalId:      resp.Msg.GetProposalId(),
		TargetCommitSha: resp.Msg.GetTargetCommitSha(),
		Receipt:         resp.Msg.GetReceipt(),
	}), nil
}

func (h *opsAdminHandler) ListDeadLetters(ctx context.Context, req *connect.Request[admin.ListDeadLettersRequest]) (*connect.Response[admin.ListDeadLettersResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	statusFilter := req.Msg.GetStatusFilter()
	streamFilter := req.Msg.GetStreamFilter()
	rows, err := h.gw.deps.PG.ListDeadLetterEventsFiltered(ctx, statusFilter, streamFilter, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	total, err := h.gw.deps.PG.CountDeadLetterEvents(ctx, statusFilter, streamFilter)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.DeadLetterItem, 0, len(rows))
	for _, r := range rows {
		var replayedMs int64
		if r.ReplayedAt != nil {
			replayedMs = r.ReplayedAt.UTC().UnixMilli()
		}
		items = append(items, &admin.DeadLetterItem{
			Id:                r.ID,
			EventId:           r.EventID,
			OriginalStream:    r.OriginalStream,
			OriginalSubject:   r.OriginalSubject,
			ConsumerName:      r.ConsumerName,
			ContractDigest:    r.ContractDigest,
			SchemaFingerprint: r.SchemaFingerprint,
			FailureReason:     r.FailureReason,
			DeliverCount:      uint32(max(r.DeliverCount, 0)),
			Status:            r.Status,
			ReplayedBy:        r.ReplayedBy,
			CreatedAtMs:       r.CreatedAt.UTC().UnixMilli(),
			ReplayedAtMs:      replayedMs,
		})
	}
	return connect.NewResponse(&admin.ListDeadLettersResponse{
		Items:      items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: int64(offset)+int64(len(items)) < total, TotalCount: uint64(max(total, 0))},
	}), nil
}

func (h *opsAdminHandler) ReplayDeadLetter(ctx context.Context, req *connect.Request[admin.ReplayDeadLetterRequest]) (*connect.Response[admin.ReplayDeadLetterResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	var res AsyncSubmitResult
	err := h.gw.deps.PG.RunInTx(ctx, func(txCtx context.Context) error {
		submitted, sErr := SubmitAsyncTask(txCtx, h.gw.deps.PG, AsyncSubmitRequest{
			Scope:          "dlq_replay",
			IdempotencyKey: "replay:" + req.Msg.GetIdempotencyKey(),
			StreamName:     mq.StreamCmdWork,
			Subject:        "cmd.dlq.replay",
			TraceID:        RequestIDFromContext(ctx),
			Summary:        map[string]string{"dead_letter_id": req.Msg.GetDeadLetterId(), "note": req.Msg.GetNote()},
			PayloadMsg:     req.Msg,
		})
		if sErr != nil {
			return sErr
		}
		if _, mErr := h.gw.deps.PG.MarkDeadLetterReplayed(txCtx, req.Msg.GetDeadLetterId(), claims.SubjectID, req.Msg.GetNote()); mErr != nil {
			return mErr
		}
		res = submitted
		return nil
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.ReplayDeadLetterResponse{
		DeadLetterId: req.Msg.GetDeadLetterId(),
		Receipt:      res.Receipt,
	}), nil
}

func (h *opsAdminHandler) GetDataCoverage(ctx context.Context, req *connect.Request[admin.GetDataCoverageRequest]) (*connect.Response[admin.GetDataCoverageResponse], error) {
	if h.gw.deps.CH == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	parts, err := h.gw.deps.CH.GetTableRowCounts(ctx, req.Msg.GetDatabaseFilter())
	if err != nil {
		return nil, MapError(ctx, err)
	}
	disks, err := getCachedDiskWatermarks(ctx, h.gw.deps.CH)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	dbName := strings.TrimSpace(req.Msg.GetDatabaseFilter())
	if dbName == "" {
		dbName = "echelonfi"
	}
	tables := make([]*admin.TableStorageStatusItem, 0, len(parts))
	for _, p := range parts {
		tables = append(tables, &admin.TableStorageStatusItem{
			Database:           dbName,
			TableName:          p.Table,
			ApproxRows:         p.ApproxRows,
			BytesOnDisk:        p.BytesOnDisk,
			BytesUncompressed:  p.BytesUncompressed,
			CompressRatio:      strconv.FormatFloat(p.CompressRatio, 'f', 2, 64),
			ActiveParts:        p.ActiveParts,
			MinPartitionTimeMs: p.MinPartitionTime.UTC().UnixMilli(),
			MaxPartitionTimeMs: p.MaxPartitionTime.UTC().UnixMilli(),
			LastModifiedAtMs:   p.LastModifiedAt.UTC().UnixMilli(),
		})
	}
	diskItems := make([]*admin.DiskWatermarkItem, 0, len(disks))
	for _, d := range disks {
		diskItems = append(diskItems, &admin.DiskWatermarkItem{
			DiskName:         d.Name,
			MountPath:        d.Path,
			TotalBytes:       d.TotalSpaceBytes,
			FreeBytes:        d.EffectiveFree,
			ChFreePct:        strconv.FormatFloat(d.FreePct, 'f', 2, 64),
			EffectiveFreePct: strconv.FormatFloat(d.FreePct, 'f', 2, 64),
			AlertLevel:       string(d.AlertLevel),
		})
	}
	return connect.NewResponse(&admin.GetDataCoverageResponse{
		Tables:       tables,
		Disks:        diskItems,
		ObservedAtMs: time.Now().UTC().UnixMilli(),
	}), nil
}

func (h *opsAdminHandler) GetSyncStatus(ctx context.Context, req *connect.Request[admin.GetSyncStatusRequest]) (*connect.Response[admin.GetSyncStatusResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	netFilter := ""
	switch req.Msg.GetNetworkFilter() {
	case common.NetworkMode_NETWORK_MODE_MAINNET:
		netFilter = "mainnet"
	case common.NetworkMode_NETWORK_MODE_TESTNET:
		netFilter = "testnet"
	case common.NetworkMode_NETWORK_MODE_UNSPECIFIED:
	}
	rows, err := h.gw.deps.PG.ListSyncWatermarks(ctx, strings.TrimSpace(req.Msg.GetTaskTypeFilter()), netFilter, "", 200, 0)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.SyncWatermarkItem, 0, len(rows))
	for _, r := range rows {
		var wmMs int64
		if r.LastSyncedTimeMs != nil {
			wmMs = *r.LastSyncedTimeMs
		}
		items = append(items, &admin.SyncWatermarkItem{
			TaskType:        r.TaskType,
			ShardId:         r.ScopeKey,
			Network:         parseNetworkMode(r.Network),
			WatermarkTimeMs: wmMs,
			UpdatedAtMs:     r.UpdatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.GetSyncStatusResponse{
		Watermarks:   items,
		ObservedAtMs: time.Now().UTC().UnixMilli(),
	}), nil
}

func (h *opsAdminHandler) ListAsyncTasks(ctx context.Context, req *connect.Request[admin.ListAsyncTasksRequest]) (*connect.Response[admin.ListAsyncTasksResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	scopeFilter := req.Msg.GetScopeFilter()
	statusFilter := asyncStatusFilterString(req.Msg.GetStatusFilter())
	subjectFilter := req.Msg.GetSubjectIdFilter()
	rows, err := h.gw.deps.PG.ListAsyncTasksFiltered(ctx, scopeFilter, statusFilter, subjectFilter, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	total, err := h.gw.deps.PG.CountAsyncTasks(ctx, scopeFilter, statusFilter, subjectFilter)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.AdminAsyncTaskItem, 0, len(rows))
	for _, r := range rows {
		items = append(items, &admin.AdminAsyncTaskItem{
			TaskId:          r.TaskID,
			Scope:           r.Scope,
			SubjectId:       r.UserID,
			Status:          mapAsyncTaskStatus(r.Status),
			ProgressPct:     uint32(max(r.ProgressPct, 0)),
			ProgressMessage: r.ProgressMessage,
			ErrorCode:       r.ErrorCode,
			ErrorMessage:    r.ErrorMessage,
			ConfigDigest:    r.ConfigDigest,
			CreatedAtMs:     r.CreatedAt.UTC().UnixMilli(),
			UpdatedAtMs:     r.UpdatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.ListAsyncTasksResponse{
		Tasks:      items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: int64(offset)+int64(len(items)) < total, TotalCount: uint64(max(total, 0))},
	}), nil
}

func (h *opsAdminHandler) CancelAsyncTask(ctx context.Context, req *connect.Request[admin.CancelAsyncTaskRequest]) (*connect.Response[admin.CancelAsyncTaskResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	code := "admin_cancelled"
	reason := req.Msg.GetReason()
	task, err := h.gw.deps.PG.UpdateAsyncTaskTerminal(ctx, pg.UpdateAsyncTaskTerminalParams{
		TaskID:       req.Msg.GetTaskId(),
		Status:       "cancelled",
		ErrorCode:    &code,
		ErrorMessage: &reason,
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.CancelAsyncTaskResponse{
		TaskId: task.TaskID,
		Status: mapAsyncTaskStatus(task.Status),
	}), nil
}

func (h *opsAdminHandler) ListRuntimeConfigs(ctx context.Context, req *connect.Request[admin.ListRuntimeConfigsRequest]) (*connect.Response[admin.ListRuntimeConfigsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	nsFilter := req.Msg.GetConfigNamespaceFilter()
	activeOnly := req.Msg.GetActiveOnly()
	rows, err := h.gw.deps.PG.ListRuntimeConfigsFiltered(ctx, nsFilter, activeOnly, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	total, err := h.gw.deps.PG.CountRuntimeConfigs(ctx, nsFilter, activeOnly)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.RuntimeConfigItem, 0, len(rows))
	for _, r := range rows {
		var activatedMs int64
		if r.ActivatedAt != nil {
			activatedMs = r.ActivatedAt.UTC().UnixMilli()
		}
		items = append(items, &admin.RuntimeConfigItem{
			ConfigNamespace: r.Namespace,
			ConfigDigest:    r.ConfigDigest,
			ApplyMode:       r.ApplyMode,
			PayloadJson:     string(r.ValueJSON),
			IsActive:        r.IsActive,
			Status:          r.Status,
			Description:     r.Description,
			UpdatedBy:       r.UpdatedBy,
			Reason:          r.Reason,
			ActivatedAtMs:   activatedMs,
			CreatedAtMs:     r.CreatedAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.ListRuntimeConfigsResponse{
		Configs:    items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: int64(offset)+int64(len(items)) < total, TotalCount: uint64(max(total, 0))},
	}), nil
}

func (h *opsAdminHandler) UpdateRuntimeConfig(ctx context.Context, req *connect.Request[admin.UpdateRuntimeConfigRequest]) (*connect.Response[admin.UpdateRuntimeConfigResponse], error) {
	if isBuilderFeeNamespace(req.Msg.GetConfigNamespace()) {
		return nil, NewConnectError(connect.CodeInvalidArgument, "use_dedicated_rpc", "Builder Fee 配置禁止通过通用热配置修改，请使用盈利与费率专区的高危变更向导", false, RequestIDFromContext(ctx))
	}
	claims, _ := ClaimsFromContext(ctx)
	saved, err := UpdateRuntimeConfigAtomic(ctx, h.gw.deps.PG, RuntimeConfigUpdateInput{
		Namespace:      req.Msg.GetConfigNamespace(),
		ExpectedDigest: req.Msg.GetExpectedConfigDigest(),
		ApplyMode:      req.Msg.GetApplyMode(),
		PayloadJSON:    []byte(req.Msg.GetPayloadJson()),
		UpdatedBy:      claims.SubjectID,
		Reason:         req.Msg.GetReason(),
		TraceID:        RequestIDFromContext(ctx),
	})
	if err != nil {
		return nil, MapError(ctx, err)
	}
	return connect.NewResponse(&admin.UpdateRuntimeConfigResponse{
		ConfigNamespace: saved.Namespace,
		ConfigDigest:    saved.ConfigDigest,
		UpdatedAtMs:     time.Now().UTC().UnixMilli(),
		Receipt: &common.AsyncTaskReceipt{
			TaskId:        saved.ConfigDigest,
			Scope:         "runtime_config",
			Status:        common.AsyncTaskStatus_ASYNC_TASK_STATUS_SUCCEEDED,
			AcceptedAtMs:  time.Now().UTC().UnixMilli(),
			CorrelationId: RequestIDFromContext(ctx),
		},
	}), nil
}

func (h *opsAdminHandler) ListAlertEvents(ctx context.Context, req *connect.Request[admin.ListAlertEventsRequest]) (*connect.Response[admin.ListAlertEventsResponse], error) {
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	limit, offset := parsePagination(req.Msg.GetPagination(), 30)
	statusFilter := req.Msg.GetStatusFilter()
	sevFilter := req.Msg.GetSeverityFilter()
	rows, err := h.gw.deps.PG.ListAlertEventsFiltered(ctx, statusFilter, sevFilter, limit, offset)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	total, err := h.gw.deps.PG.CountAlertEvents(ctx, statusFilter, sevFilter)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	items := make([]*admin.AlertEventItem, 0, len(rows))
	for _, r := range rows {
		items = append(items, &admin.AlertEventItem{
			AlertId:         r.ID,
			DedupKey:        r.DedupKey,
			Severity:        r.Severity,
			SourceService:   r.SourceService,
			Category:        r.Category,
			Title:           r.Title,
			Summary:         r.Summary,
			Status:          r.Status,
			OccurrenceCount: uint32(max(r.OccurrenceCount, 0)),
			SuppressedCount: uint32(max(r.SuppressedCount, 0)),
			AcknowledgedBy:  r.AcknowledgedBy,
			FirstSeenAtMs:   r.FirstSeenAt.UTC().UnixMilli(),
			LastSeenAtMs:    r.LastSeenAt.UTC().UnixMilli(),
		})
	}
	return connect.NewResponse(&admin.ListAlertEventsResponse{
		Alerts:     items,
		Pagination: &common.PaginationMeta{NextCursor: nextCursor(offset, limit, len(items)), HasMore: int64(offset)+int64(len(items)) < total, TotalCount: uint64(max(total, 0))},
	}), nil
}

func (h *opsAdminHandler) AckAlertEvent(ctx context.Context, req *connect.Request[admin.AckAlertEventRequest]) (*connect.Response[admin.AckAlertEventResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	if h.gw.deps.PG == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	ev, err := h.gw.deps.PG.AckAlertEvent(ctx, req.Msg.GetAlertId(), claims.SubjectID)
	if err != nil {
		return nil, MapError(ctx, err)
	}
	var ackMs int64
	if ev.AcknowledgedAt != nil {
		ackMs = ev.AcknowledgedAt.UTC().UnixMilli()
	}
	return connect.NewResponse(&admin.AckAlertEventResponse{
		AlertId:          ev.ID,
		Status:           ev.Status,
		AcknowledgedAtMs: ackMs,
	}), nil
}

func (h *opsAdminHandler) ForceRotateAgent(ctx context.Context, req *connect.Request[admin.ForceRotateAgentRequest]) (*connect.Response[admin.ForceRotateAgentResponse], error) {
	claims, _ := ClaimsFromContext(ctx)
	if h.gw.deps.Clients.Vault == nil {
		return nil, MapError(ctx, ErrDependencyUnavailable)
	}
	resp, err := h.gw.deps.Clients.Vault.VaultForceRotateAgent(ctx, connect.NewRequest(&internalpb.VaultForceRotateAgentRequest{
		AccountId:        req.Msg.GetAccountId(),
		ExecutionNetwork: req.Msg.GetExecutionNetwork(),
		Actor:            claims.SubjectID,
		Reason:           req.Msg.GetReason(),
		IdempotencyKey:   req.Msg.GetIdempotencyKey(),
	}))
	if err != nil {
		return nil, fmt.Errorf("vault VaultForceRotateAgent: %w", err)
	}
	return connect.NewResponse(&admin.ForceRotateAgentResponse{
		AccountId:  resp.Msg.GetAccountId(),
		RenewState: resp.Msg.GetRenewState(),
		Receipt:    resp.Msg.GetReceipt(),
	}), nil
}

func resolveDefaultServiceSlotsFile() string {
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".codex", "process-records", "echelonfi-service-slots.json")
	}
	return filepath.Join(".tmp-logs", "service-slots.json")
}

type serviceSlotEntry struct {
	Service    string `json:"service"`
	Slot       string `json:"slot"`
	PID        int    `json:"pid"`
	Port       int    `json:"port"`
	Version    string `json:"version"`
	GitSHA     string `json:"git_sha"`
	HealthURL  string `json:"health_url"`
	StartedAt  int64  `json:"started_at_ms"`
}

type probeHealthResp struct {
	Service string `json:"service"`
	Version string `json:"version"`
	GitSHA  string `json:"git_sha"`
	State   string `json:"state"`
}

var (
	slotProbeCacheMu   sync.Mutex
	slotProbeCacheAt   time.Time
	slotProbeCacheData []*admin.ServiceStatusItem

	diskCacheMu   sync.Mutex
	diskCacheAt   time.Time
	diskCacheData []ch.DiskWatermark
)

func getOptionalServicesSet() map[string]struct{} {
	raw := os.Getenv("ADMIN_OPTIONAL_SERVICES")
	if strings.TrimSpace(raw) == "" {
		raw = "ai-research-service"
	}
	out := make(map[string]struct{})
	for _, part := range strings.Split(raw, ",") {
		if s := strings.TrimSpace(part); s != "" {
			out[s] = struct{}{}
		}
	}
	return out
}

func getCachedDiskWatermarks(ctx context.Context, client *ch.Client) ([]ch.DiskWatermark, error) {
	diskCacheMu.Lock()
	if !diskCacheAt.IsZero() && time.Since(diskCacheAt) < 10*time.Second {
		cp := append([]ch.DiskWatermark(nil), diskCacheData...)
		diskCacheMu.Unlock()
		return cp, nil
	}
	diskCacheMu.Unlock()

	disks, err := client.GetDiskWatermarks(ctx)
	if err != nil {
		return nil, err
	}
	diskCacheMu.Lock()
	diskCacheData = append([]ch.DiskWatermark(nil), disks...)
	diskCacheAt = time.Now()
	diskCacheMu.Unlock()
	return disks, nil
}

func probeRegisteredServiceSlots(ctx context.Context) []*admin.ServiceStatusItem {
	slotProbeCacheMu.Lock()
	if !slotProbeCacheAt.IsZero() && time.Since(slotProbeCacheAt) < 3*time.Second {
		cp := append([]*admin.ServiceStatusItem(nil), slotProbeCacheData...)
		slotProbeCacheMu.Unlock()
		return cp
	}
	slotProbeCacheMu.Unlock()

	path := strings.TrimSpace(os.Getenv("SERVICE_SLOTS_FILE"))
	if path == "" {
		path = resolveDefaultServiceSlotsFile()
	}
	raw, err := os.ReadFile(filepath.Clean(path)) //nolint:gosec // 读取受控运维槽位文件
	if err != nil {
		return nil
	}
	var slots map[string]serviceSlotEntry
	if err := json.Unmarshal(raw, &slots); err != nil {
		return nil
	}
	optional := getOptionalServicesSet()
	client := &http.Client{Timeout: 500 * time.Millisecond}
	type indexedItem struct {
		item *admin.ServiceStatusItem
	}
	resCh := make(chan indexedItem, len(slots))
	var wg sync.WaitGroup
	for svc, entry := range slots {
		if _, skip := optional[svc]; skip {
			continue
		}
		wg.Add(1)
		go func(svc string, entry serviceSlotEntry) {
			defer wg.Done()
			item := &admin.ServiceStatusItem{
				ServiceName: svc,
				InstanceId:  fmt.Sprintf("%s-%s-%d", svc, entry.Slot, entry.Port),
				Status:      admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_UNAVAILABLE,
				BuildSha:    entry.GitSHA,
				Version:     entry.Version,
				StartedAtMs: entry.StartedAt,
			}
			if entry.HealthURL != "" {
				pCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
				req, rErr := http.NewRequestWithContext(pCtx, http.MethodGet, entry.HealthURL, nil)
				if rErr == nil {
					if resp, dErr := client.Do(req); dErr == nil {
						var payload probeHealthResp
						if json.NewDecoder(resp.Body).Decode(&payload) == nil {
							if payload.Version != "" {
								item.Version = payload.Version
							}
							if payload.GitSHA != "" {
								item.BuildSha = payload.GitSHA
							}
							switch payload.State {
							case "running", "ready":
								if resp.StatusCode == http.StatusOK {
									item.Status = admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_HEALTHY
								} else {
									item.Status = admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_DEGRADED
								}
							case "draining":
								item.Status = admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_DRAINING
							case "starting":
								item.Status = admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_DEGRADED
							default:
								item.Status = admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_UNAVAILABLE
							}
						}
						_ = resp.Body.Close()
					}
				}
				cancel()
			}
			resCh <- indexedItem{item: item}
		}(svc, entry)
	}
	wg.Wait()
	close(resCh)
	out := make([]*admin.ServiceStatusItem, 0, len(slots))
	for res := range resCh {
		out = append(out, res.item)
	}
	slotProbeCacheMu.Lock()
	slotProbeCacheData = append([]*admin.ServiceStatusItem(nil), out...)
	slotProbeCacheAt = time.Now()
	slotProbeCacheMu.Unlock()
	return out
}

func (h *opsAdminHandler) GetSystemStatus(ctx context.Context, req *connect.Request[admin.GetSystemStatusRequest]) (*connect.Response[admin.GetSystemStatusResponse], error) {
	nowMs := time.Now().UTC().UnixMilli()
	info := buildinfo.Snapshot("gateway")
	services := []*admin.ServiceStatusItem{
		{
			ServiceName: "gateway",
			Status:      admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_HEALTHY,
			BuildSha:    info.GitSHA,
			Version:     info.Version,
		},
	}
	if h.gw.deps.PG != nil {
		st := admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_HEALTHY
		if h.gw.deps.PG.Ping(ctx) != nil {
			st = admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_UNAVAILABLE
		}
		services = append(services, &admin.ServiceStatusItem{ServiceName: "postgres", Status: st})
	}
	if h.gw.deps.Valkey != nil {
		st := admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_HEALTHY
		if h.gw.deps.Valkey.Ping(ctx) != nil {
			st = admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_UNAVAILABLE
		}
		services = append(services, &admin.ServiceStatusItem{ServiceName: "valkey", Status: st})
	}
	seen := make(map[string]bool)
	for _, s := range services {
		seen[s.ServiceName] = true
	}
	if h.gw.deps.Clients.Engine != nil {
		if resp, err := h.gw.deps.Clients.Engine.GetEngineHealth(ctx, connect.NewRequest(&internalpb.GetEngineHealthRequest{})); err == nil {
			name := resp.Msg.GetServiceName()
			if name == "" {
				name = "copy-engine"
			}
			services = append(services, &admin.ServiceStatusItem{
				ServiceName:  name,
				InstanceId:   resp.Msg.GetInstanceId(),
				Status:       admin.ServiceHealthStatus_SERVICE_HEALTH_STATUS_HEALTHY,
				BuildSha:     resp.Msg.GetBuildSha(),
				ConfigDigest: resp.Msg.GetConfigDigest(),
			})
			seen[name] = true
		}
	}
	for _, item := range probeRegisteredServiceSlots(ctx) {
		if seen[item.ServiceName] {
			continue
		}
		services = append(services, item)
		seen[item.ServiceName] = true
	}
	if filter := req.Msg.GetServiceNames(); len(filter) > 0 {
		allow := make(map[string]bool, len(filter))
		for _, n := range filter {
			allow[strings.TrimSpace(n)] = true
		}
		filtered := make([]*admin.ServiceStatusItem, 0, len(services))
		for _, s := range services {
			if allow[s.ServiceName] {
				filtered = append(filtered, s)
			}
		}
		services = filtered
	}
	diskItems := make([]*admin.DiskWatermarkItem, 0)
	if h.gw.deps.CH != nil {
		if disks, err := getCachedDiskWatermarks(ctx, h.gw.deps.CH); err == nil {
			for _, d := range disks {
				diskItems = append(diskItems, &admin.DiskWatermarkItem{
					DiskName:         d.Name,
					MountPath:        d.Path,
					TotalBytes:       d.TotalSpaceBytes,
					FreeBytes:        d.EffectiveFree,
					ChFreePct:        strconv.FormatFloat(d.FreePct, 'f', 2, 64),
					EffectiveFreePct: strconv.FormatFloat(d.FreePct, 'f', 2, 64),
					AlertLevel:       string(d.AlertLevel),
				})
			}
		}
	}
	return connect.NewResponse(&admin.GetSystemStatusResponse{
		Services:     services,
		Disks:        diskItems,
		ObservedAtMs: nowMs,
	}), nil
}

func (h *opsAdminHandler) WatchJobLogs(ctx context.Context, req *connect.Request[admin.WatchJobLogsRequest], srv *connect.ServerStream[admin.WatchJobLogsResponse]) error {
	claims, ok := ClaimsFromContext(ctx)
	if !ok {
		return NewConnectError(connect.CodeUnauthenticated, "token_missing", "authentication required", false, RequestIDFromContext(ctx))
	}
	topic := "ops.task." + req.Msg.GetTaskId()
	if err := h.gw.hub.Serve(ctx, claims, []string{topic}, req.Msg.GetLastEventId(), func(env *stream.StreamEnvelope) error {
		return srv.Send(&admin.WatchJobLogsResponse{Envelope: env})
	}); err != nil {
		return fmt.Errorf("watch job logs stream: %w", err)
	}
	return nil
}

func toProtoFilterRuleset(rs pg.RadarFilterRuleset) *admin.FilterRulesetItem {
	var actMs int64
	if rs.ActivatedAt != nil {
		actMs = rs.ActivatedAt.UTC().UnixMilli()
	}
	return &admin.FilterRulesetItem{
		RulesetHash:               rs.RulesetHash,
		Name:                      rs.Name,
		Description:               rs.Description,
		Status:                    rs.Status,
		PreFilterConfigJson:       string(rs.PreFilterConfig),
		AntiCheatThresholdsJson:   string(rs.AntiCheatThresholds),
		CopyabilityWeightsJson:    string(rs.CopyabilityWeights),
		StyleClassifierConfigJson: string(rs.StyleClassifierConfig),
		OosValidationSummaryJson:  string(rs.OosValidationSummary),
		ParentHash:                rs.ParentHash,
		ActivatedAtMs:             actMs,
		CreatedAtMs:               rs.CreatedAt.UTC().UnixMilli(),
	}
}

func asyncStatusFilterString(s common.AsyncTaskStatus) string {
	switch s {
	case common.AsyncTaskStatus_ASYNC_TASK_STATUS_PENDING:
		return "accepted"
	case common.AsyncTaskStatus_ASYNC_TASK_STATUS_RUNNING:
		return "running"
	case common.AsyncTaskStatus_ASYNC_TASK_STATUS_PAUSED:
		return "paused"
	case common.AsyncTaskStatus_ASYNC_TASK_STATUS_SUCCEEDED:
		return "succeeded"
	case common.AsyncTaskStatus_ASYNC_TASK_STATUS_FAILED:
		return "failed"
	case common.AsyncTaskStatus_ASYNC_TASK_STATUS_CANCELLED:
		return "cancelled"
	case common.AsyncTaskStatus_ASYNC_TASK_STATUS_UNSPECIFIED:
		return ""
	default:
		return ""
	}
}
