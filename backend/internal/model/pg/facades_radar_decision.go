package pg

import (
	"context"
	"fmt"
	"slices"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
	"github.com/shopspring/decimal"
)

// RadarWhale 为 radar.whales 的纯 Go 领域模型。
type RadarWhale struct {
	Address          string
	Source           string
	Status           string
	Tier             string
	FollowDirection  string
	StyleTag         string
	Score            *float64
	CopyabilityScore *float64
	AntiCheatStatus  string
	Pnl90dUsdc       *decimal.Decimal
	WinRate          *float64
	RetentionRate60s *float64
	MaxDrawdown      *float64
	AvgLeverage      *float64
	RulesetHash      string
	DemotionReason   string
	MetricsSnapshot  []byte
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// RadarTraderCandidate 为 radar.trader_candidates 的纯 Go 领域模型。
type RadarTraderCandidate struct {
	Network                      string
	Address                      string
	DiscoverySource              string
	FirstSeenMs                  int64
	LastSeenMs                   int64
	StreamFillCount24h           int32
	StreamActiveMinutes24h       int32
	StreamDistinctCoins24h       int32
	StreamNotionalUsd24h         decimal.Decimal
	StreamMaxSingleNtlUsd        decimal.Decimal
	StreamTakerRatio             *float64
	PriorityScore                float64
	BackfillStatus               string
	BackfillAttempts             int32
	FillsEarliestMs              *int64
	FillsLatestMs                *int64
	FillsCount90d                int32
	FillsTruncated               bool
	AntiCheatStatus              string
	AntiCheatReasons             []byte
	CopyabilityScore             *float64
	NetCopyExpectancy15sRawBps   *float64
	NetCopyExpectancy15sAllInBps *float64
	NetCopyExpectancy30sRawBps   *float64
	NetCopyExpectancy30sAllInBps *float64
	StyleTag                     string
	RulesetHash                  string
	MetricsSnapshot              []byte
	LastEvaluatedAt              *time.Time
	CreatedAt                    time.Time
	UpdatedAt                    time.Time
}

// RadarFilterRuleset 为 radar.filter_rulesets 的纯 Go 领域模型。
type RadarFilterRuleset struct {
	RulesetHash           string
	Name                  string
	Description           string
	Status                string
	PreFilterConfig       []byte
	AntiCheatThresholds   []byte
	CopyabilityWeights    []byte
	StyleClassifierConfig []byte
	OosValidationSummary  []byte
	ParentHash            string
	CreatedByRoundID      string
	ActivatedAt           *time.Time
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

// DecisionPromptCache 为 decision.prompt_cache 的纯 Go 领域模型。
type DecisionPromptCache struct {
	PromptHash    string
	ModelName     string
	QuestionsHash string
	ResponseJSON  []byte
	LatencyMs     float64
	HitCount      int64
	CachedAt      time.Time
	LastHitAt     time.Time
}

// DecisionPromptSkill 为 decision.prompt_skills 的纯 Go 领域模型。
type DecisionPromptSkill struct {
	ID                 string
	SkillID            string
	SkillDigest        string
	Name               string
	Category           string
	Status             string
	Priority           int32
	TriggerDSL         []byte
	PromptBlockEn      string
	CounterExamplesEn  string
	IncompatibleSkills []string
	MaxTokens          int32
	ParentDigest       string
	CreatedByRoundID   string
	ChangeNotes        string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// UpsertWhaleParams 写入或更新鲸鱼画像参数。
type UpsertWhaleParams struct {
	Address          string
	Source           string
	Status           string
	Tier             string
	FollowDirection  string
	StyleTag         string
	Score            *float64
	CopyabilityScore *float64
	AntiCheatStatus  string
	Pnl90dUsdc       *decimal.Decimal
	WinRate          *float64
	RetentionRate60s *float64
	MaxDrawdown      *float64
	AvgLeverage      *float64
	RulesetHash      string
	DemotionReason   string
	MetricsSnapshot  []byte
}

// UpsertTraderCandidateParams 写入或更新候选交易者参数。
type UpsertTraderCandidateParams struct {
	Network                string
	Address                string
	DiscoverySource        string
	FirstSeenMs            int64
	LastSeenMs             int64
	StreamFillCount24h     int32
	StreamActiveMinutes24h int32
	StreamDistinctCoins24h int32
	StreamNotionalUsd24h   decimal.Decimal
	StreamMaxSingleNtlUsd  decimal.Decimal
	StreamTakerRatio       *float64
	PriorityScore          float64
	BackfillStatus         string
}

// InsertCandidatePoolDailySnapshotParams 写入每日候选池快照参数。
type InsertCandidatePoolDailySnapshotParams struct {
	SnapshotDate   time.Time
	Network        string
	Address        string
	FirstSeenMs    int64
	BackfillStatus string
	RulesetHash    string
}

// InsertFilterRulesetParams 写入筛鲸规则集快照参数。
type InsertFilterRulesetParams struct {
	RulesetHash           string
	Name                  string
	Description           string
	Status                string
	PreFilterConfig       []byte
	AntiCheatThresholds   []byte
	CopyabilityWeights    []byte
	StyleClassifierConfig []byte
	OosValidationSummary  []byte
	ParentHash            string
	CreatedByRoundID      string
}

// InsertPromptCacheParams 写入决策 Prompt 缓存参数。
type InsertPromptCacheParams struct {
	PromptHash    string
	ModelName     string
	QuestionsHash string
	ResponseJSON  []byte
	LatencyMs     float64
	CachedAt      time.Time
}

// InsertPromptSkillParams 写入决策 Prompt Skill 摘要条目参数。
type InsertPromptSkillParams struct {
	SkillID            string
	SkillDigest        string
	Name               string
	Category           string
	Status             string
	Priority           int32
	TriggerDSL         []byte
	PromptBlockEn      string
	CounterExamplesEn  string
	IncompatibleSkills []string
	MaxTokens          int32
	ParentDigest       string
	CreatedByRoundID   string
	ChangeNotes        string
}

// UpsertWhale 写入或更新鲸鱼画像（自动感知 txCtx）。
func (s *Store) UpsertWhale(ctx context.Context, arg UpsertWhaleParams) (RadarWhale, error) {
	dir := arg.FollowDirection
	if dir == "" {
		dir = "forward"
	}
	row, err := s.Queries(ctx).UpsertWhale(ctx, sqlcdb.UpsertWhaleParams{
		Lower:            arg.Address,
		Source:           arg.Source,
		Status:           arg.Status,
		Tier:             arg.Tier,
		FollowDirection:  dir,
		AntiCheatStatus:  arg.AntiCheatStatus,
		MetricsSnapshot:  normalizeJSON(arg.MetricsSnapshot, "{}"),
		StyleTag:         OptionalText(arg.StyleTag),
		Score:            float8FromPtr(arg.Score),
		CopyabilityScore: float8FromPtr(arg.CopyabilityScore),
		Pnl90dUsdc:       nullDecimalFromPtr(arg.Pnl90dUsdc),
		WinRate:          float8FromPtr(arg.WinRate),
		RetentionRate60s: float8FromPtr(arg.RetentionRate60s),
		MaxDrawdown:      float8FromPtr(arg.MaxDrawdown),
		AvgLeverage:      float8FromPtr(arg.AvgLeverage),
		RulesetHash:      OptionalText(arg.RulesetHash),
		DemotionReason:   OptionalText(arg.DemotionReason),
	})
	if err != nil {
		return RadarWhale{}, fmt.Errorf("upsert whale: %w", err)
	}
	return toRadarWhale(row), nil
}

// GetWhale 按地址（忽略大小写）查询鲸鱼画像（自动感知 txCtx）。
func (s *Store) GetWhale(ctx context.Context, address string) (RadarWhale, error) {
	row, err := s.Queries(ctx).GetWhale(ctx, address)
	if err != nil {
		return RadarWhale{}, fmt.Errorf("get whale: %w", err)
	}
	return toRadarWhale(row), nil
}

// ListWhalesByStatusTier 按可选 status 与 tier 分页列出鲸鱼（自动感知 txCtx）。
func (s *Store) ListWhalesByStatusTier(ctx context.Context, status, tier string, limit, offset int32) ([]RadarWhale, error) {
	rows, err := s.Queries(ctx).ListWhalesByStatusTier(ctx, sqlcdb.ListWhalesByStatusTierParams{
		Column1: status,
		Column2: tier,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list whales by status tier: %w", err)
	}
	out := make([]RadarWhale, len(rows))
	for i := range rows {
		out[i] = toRadarWhale(rows[i])
	}
	return out, nil
}

// ListWhalesByStatusesTier 按多状态白名单（空切片表示不限）与可选 tier 分页列出鲸鱼（自动感知 txCtx）。
func (s *Store) ListWhalesByStatusesTier(ctx context.Context, statuses []string, tier string, limit, offset int32) ([]RadarWhale, error) {
	return s.ListWhalesByStatusesFilter(ctx, statuses, tier, "", limit, offset)
}

// ListWhalesByStatusesFilter 按多状态白名单、可选 tier 与 follow_direction 分页列出鲸鱼（自动感知 txCtx）。
func (s *Store) ListWhalesByStatusesFilter(ctx context.Context, statuses []string, tier, followDirection string, limit, offset int32) ([]RadarWhale, error) {
	if statuses == nil {
		statuses = []string{}
	}
	rows, err := s.Queries(ctx).ListWhalesByStatusesFilter(ctx, sqlcdb.ListWhalesByStatusesFilterParams{
		Column1: statuses,
		Column2: tier,
		Column3: followDirection,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list whales by statuses filter: %w", err)
	}
	out := make([]RadarWhale, len(rows))
	for i := range rows {
		out[i] = toRadarWhale(rows[i])
	}
	return out, nil
}

// ListFilterRulesets 按可选 status 分页列出筛鲸规则集历史（自动感知 txCtx）。
func (s *Store) ListFilterRulesets(ctx context.Context, status string, limit, offset int32) ([]RadarFilterRuleset, error) {
	rows, err := s.Queries(ctx).ListFilterRulesets(ctx, sqlcdb.ListFilterRulesetsParams{
		Column1: status,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list filter rulesets: %w", err)
	}
	out := make([]RadarFilterRuleset, len(rows))
	for i := range rows {
		out[i] = toRadarFilterRuleset(rows[i])
	}
	return out, nil
}

func boolFromPtr(v *bool) Bool {
	if v == nil {
		return Bool{}
	}
	return Bool{Bool: *v, Valid: true}
}

// UpdateTraderCandidateEvaluationParams 回写候选交易者雷达评估结果参数。
type UpdateTraderCandidateEvaluationParams struct {
	Network                      string
	Address                      string
	BackfillStatus               string
	FillsEarliestMs              *int64
	FillsLatestMs                *int64
	FillsCount90d                int32
	AntiCheatStatus              string
	AntiCheatReasons             []byte
	CopyabilityScore             *float64
	NetCopyExpectancy15sRawBps   *float64
	NetCopyExpectancy15sAllInBps *float64
	NetCopyExpectancy30sRawBps   *float64
	NetCopyExpectancy30sAllInBps *float64
	StyleTag                     string
	RulesetHash                  string
	MetricsSnapshot              []byte
	FillsTruncated               *bool
}

// UpdateTraderCandidateEvaluation 回写候选交易者评估结论、评分、反作弊状态与 last_evaluated_at（自动感知 txCtx）。
func (s *Store) UpdateTraderCandidateEvaluation(ctx context.Context, arg UpdateTraderCandidateEvaluationParams) (RadarTraderCandidate, error) {
	row, err := s.Queries(ctx).UpdateTraderCandidateEvaluation(ctx, sqlcdb.UpdateTraderCandidateEvaluationParams{
		Network:                      arg.Network,
		Lower:                        arg.Address,
		Column3:                      arg.BackfillStatus,
		Column4:                      arg.FillsCount90d,
		AntiCheatStatus:              arg.AntiCheatStatus,
		AntiCheatReasons:             normalizeJSON(arg.AntiCheatReasons, "[]"),
		MetricsSnapshot:              normalizeJSON(arg.MetricsSnapshot, "{}"),
		FillsEarliestMs:              int8FromPtr(arg.FillsEarliestMs),
		FillsLatestMs:                int8FromPtr(arg.FillsLatestMs),
		CopyabilityScore:             float8FromPtr(arg.CopyabilityScore),
		NetCopyExpectancy15sRawBps:   float8FromPtr(arg.NetCopyExpectancy15sRawBps),
		NetCopyExpectancy15sAllInBps: float8FromPtr(arg.NetCopyExpectancy15sAllInBps),
		NetCopyExpectancy30sRawBps:   float8FromPtr(arg.NetCopyExpectancy30sRawBps),
		NetCopyExpectancy30sAllInBps: float8FromPtr(arg.NetCopyExpectancy30sAllInBps),
		StyleTag:                     OptionalText(arg.StyleTag),
		RulesetHash:                  OptionalText(arg.RulesetHash),
		FillsTruncated:               boolFromPtr(arg.FillsTruncated),
	})
	if err != nil {
		return RadarTraderCandidate{}, fmt.Errorf("update trader candidate evaluation: %w", err)
	}
	return toRadarTraderCandidate(row), nil
}

// UpsertTraderCandidate 写入或更新流式发现候选交易者（自动感知 txCtx）。
func (s *Store) UpsertTraderCandidate(ctx context.Context, arg UpsertTraderCandidateParams) (RadarTraderCandidate, error) {
	row, err := s.Queries(ctx).UpsertTraderCandidate(ctx, sqlcdb.UpsertTraderCandidateParams{
		Network:                arg.Network,
		Lower:                  arg.Address,
		DiscoverySource:        arg.DiscoverySource,
		FirstSeenMs:            arg.FirstSeenMs,
		LastSeenMs:             arg.LastSeenMs,
		StreamFillCount24h:     arg.StreamFillCount24h,
		StreamActiveMinutes24h: arg.StreamActiveMinutes24h,
		StreamDistinctCoins24h: arg.StreamDistinctCoins24h,
		StreamNotionalUsd24h:   arg.StreamNotionalUsd24h,
		StreamMaxSingleNtlUsd:  arg.StreamMaxSingleNtlUsd,
		PriorityScore:          arg.PriorityScore,
		BackfillStatus:         arg.BackfillStatus,
		StreamTakerRatio:       float8FromPtr(arg.StreamTakerRatio),
	})
	if err != nil {
		return RadarTraderCandidate{}, fmt.Errorf("upsert trader candidate: %w", err)
	}
	return toRadarTraderCandidate(row), nil
}

// BatchUpsertTraderCandidates 按分块事务批量幂等写入发现的候选交易者（自动忽略已存在的 backfill_status）。
func (s *Store) BatchUpsertTraderCandidates(ctx context.Context, args []UpsertTraderCandidateParams) (int, error) {
	if len(args) == 0 {
		return 0, nil
	}
	const chunkSize = 500
	written := 0
	for start := 0; start < len(args); start += chunkSize {
		end := min(start+chunkSize, len(args))
		err := s.RunInTx(ctx, func(txCtx context.Context) error {
			q := s.Queries(txCtx)
			for _, arg := range args[start:end] {
				if _, uErr := q.UpsertTraderCandidate(txCtx, sqlcdb.UpsertTraderCandidateParams{
					Network:                arg.Network,
					Lower:                  arg.Address,
					DiscoverySource:        arg.DiscoverySource,
					FirstSeenMs:            arg.FirstSeenMs,
					LastSeenMs:             arg.LastSeenMs,
					StreamFillCount24h:     arg.StreamFillCount24h,
					StreamActiveMinutes24h: arg.StreamActiveMinutes24h,
					StreamDistinctCoins24h: arg.StreamDistinctCoins24h,
					StreamNotionalUsd24h:   arg.StreamNotionalUsd24h,
					StreamMaxSingleNtlUsd:  arg.StreamMaxSingleNtlUsd,
					PriorityScore:          arg.PriorityScore,
					BackfillStatus:         arg.BackfillStatus,
					StreamTakerRatio:       float8FromPtr(arg.StreamTakerRatio),
				}); uErr != nil {
					return uErr
				}
			}
			return nil
		})
		if err != nil {
			return written, fmt.Errorf("batch upsert trader candidates [%d:%d]: %w", start, end, err)
		}
		written += end - start
	}
	return written, nil
}

// MarkTraderCandidateBackfilled 幂等 UPSERT 候选交易者回补状态至 'backfilled' 并更新覆盖时间窗与成交笔数（自动感知 txCtx）。
func (s *Store) MarkTraderCandidateBackfilled(ctx context.Context, network, address string, earliestMs, latestMs int64, fillsCount int32) error {
	return s.MarkTraderCandidateBackfilledWithTruncated(ctx, network, address, earliestMs, latestMs, fillsCount, false)
}

// MarkTraderCandidateBackfilledWithTruncated 幂等 UPSERT 候选交易者回补状态并透传 fills_truncated 标记（自动感知 txCtx）。
func (s *Store) MarkTraderCandidateBackfilledWithTruncated(ctx context.Context, network, address string, earliestMs, latestMs int64, fillsCount int32, fillsTruncated bool) error {
	if err := s.Queries(ctx).MarkTraderCandidateBackfilled(ctx, sqlcdb.MarkTraderCandidateBackfilledParams{
		Network: network,
		Lower:   address,
		Column3: earliestMs,
		Column4: latestMs,
		Column5: fillsCount,
		Column6: fillsTruncated,
	}); err != nil {
		return fmt.Errorf("mark trader candidate backfilled: %w", err)
	}
	return nil
}

// ListCandidatesForL2Check 列出待进行 L2 userFees+portfolio 预筛的候选地址（优先 discovered，7 天冷却后允许重检 l2_pruned）。
func (s *Store) ListCandidatesForL2Check(ctx context.Context, network string, limit int32) ([]string, error) {
	if limit <= 0 {
		limit = 16
	}
	out, err := s.Queries(ctx).ListCandidatesForL2Check(ctx, sqlcdb.ListCandidatesForL2CheckParams{
		Network: network,
		Limit:   limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list candidates for l2 check: %w", err)
	}
	return out, nil
}

// MarkTraderCandidateL2ResultParams 回写候选 L2 预筛结论参数。
type MarkTraderCandidateL2ResultParams struct {
	Network          string
	Address          string
	BackfillStatus   string // l2_passed | l2_pruned
	StreamTakerRatio *float64
	AntiCheatStatus  string
	AntiCheatReasons []byte
	MetricsSnapshot  []byte
	PriorityScore    float64
}

// MarkTraderCandidateL2Result 回写候选 L2 预筛状态、反作弊初筛原因、指标快照与新优先级。
func (s *Store) MarkTraderCandidateL2Result(ctx context.Context, arg MarkTraderCandidateL2ResultParams) error {
	if err := s.Queries(ctx).MarkTraderCandidateL2Result(ctx, sqlcdb.MarkTraderCandidateL2ResultParams{
		Network:          arg.Network,
		Lower:            arg.Address,
		BackfillStatus:   arg.BackfillStatus,
		StreamTakerRatio: float8FromPtr(arg.StreamTakerRatio),
		Column4:          arg.AntiCheatStatus,
		Column5:          normalizeJSON(arg.AntiCheatReasons, "[]"),
		Column6:          normalizeJSON(arg.MetricsSnapshot, "{}"),
		Column7:          arg.PriorityScore,
	}); err != nil {
		return fmt.Errorf("mark trader candidate l2 result: %w", err)
	}
	return nil
}

// ListAllSyncTargetTraders 按优先级合并目标地址：已通过 L2 待回补(0) > 现有入榜标的(1) > 已回补候选续更(2)（自动感知 txCtx）。
func (s *Store) ListAllSyncTargetTraders(ctx context.Context, network string, limit int32) ([]string, error) {
	if limit <= 0 {
		limit = 500
	}
	out, err := s.Queries(ctx).ListAllSyncTargetTraders(ctx, sqlcdb.ListAllSyncTargetTradersParams{
		Network: network,
		Limit:   limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list sync target traders: %w", err)
	}
	return out, nil
}

// ListTraderCandidatesByQueue 按回补状态队列列出优先级最高的候选交易者（自动感知 txCtx）。
func (s *Store) ListTraderCandidatesByQueue(ctx context.Context, network, backfillStatus string, limit int32) ([]RadarTraderCandidate, error) {
	rows, err := s.Queries(ctx).ListTraderCandidatesByQueue(ctx, sqlcdb.ListTraderCandidatesByQueueParams{
		Network:        network,
		BackfillStatus: backfillStatus,
		Limit:          limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list trader candidates by queue: %w", err)
	}
	out := make([]RadarTraderCandidate, len(rows))
	for i := range rows {
		out[i] = toRadarTraderCandidate(rows[i])
	}
	return out, nil
}

// ListRadarCandidatesDueForEval 按「新人优先 > 在榜整点合流/6h兜底 > 冷池WS唤醒/7d兜底」列出到期复算候选（自动感知 txCtx）。
func (s *Store) ListRadarCandidatesDueForEval(ctx context.Context, network string, limit int32) ([]RadarTraderCandidate, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.Queries(ctx).ListRadarCandidatesDueForEval(ctx, sqlcdb.ListRadarCandidatesDueForEvalParams{
		Network: network,
		Limit:   limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list radar candidates due for eval: %w", err)
	}
	out := make([]RadarTraderCandidate, len(rows))
	for i := range rows {
		out[i] = toRadarTraderCandidate(rows[i])
	}
	return out, nil
}

// InsertCandidatePoolDailySnapshot 幂等写入每日候选池 PIT 快照（自动感知 txCtx）。
func (s *Store) InsertCandidatePoolDailySnapshot(ctx context.Context, arg InsertCandidatePoolDailySnapshotParams) error {
	if err := s.Queries(ctx).InsertCandidatePoolDailySnapshot(ctx, sqlcdb.InsertCandidatePoolDailySnapshotParams{
		SnapshotDate:   dateFromTime(arg.SnapshotDate),
		Network:        arg.Network,
		Lower:          arg.Address,
		FirstSeenMs:    arg.FirstSeenMs,
		BackfillStatus: arg.BackfillStatus,
		RulesetHash:    OptionalText(arg.RulesetHash),
	}); err != nil {
		return fmt.Errorf("insert candidate pool daily snapshot: %w", err)
	}
	return nil
}

// InsertFilterRuleset 幂等写入筛鲸规则集（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertFilterRuleset(ctx context.Context, arg InsertFilterRulesetParams) (RadarFilterRuleset, error) {
	roundID, err := parseOptionalUUID("created_by_round_id", arg.CreatedByRoundID)
	if err != nil {
		return RadarFilterRuleset{}, err
	}
	row, err := s.Queries(ctx).InsertFilterRuleset(ctx, sqlcdb.InsertFilterRulesetParams{
		RulesetHash:           arg.RulesetHash,
		Name:                  arg.Name,
		Description:           arg.Description,
		Status:                arg.Status,
		PreFilterConfig:       normalizeJSON(arg.PreFilterConfig, "{}"),
		AntiCheatThresholds:   normalizeJSON(arg.AntiCheatThresholds, "{}"),
		CopyabilityWeights:    normalizeJSON(arg.CopyabilityWeights, "{}"),
		StyleClassifierConfig: normalizeJSON(arg.StyleClassifierConfig, "{}"),
		OosValidationSummary:  normalizeJSON(arg.OosValidationSummary, "{}"),
		ParentHash:            OptionalText(arg.ParentHash),
		CreatedByRoundID:      roundID,
	})
	if err != nil {
		return RadarFilterRuleset{}, fmt.Errorf("insert filter ruleset: %w", err)
	}
	return toRadarFilterRuleset(row), nil
}

// GetActiveFilterRuleset 获取当前活跃筛鲸规则集（自动感知 txCtx）。
func (s *Store) GetActiveFilterRuleset(ctx context.Context) (RadarFilterRuleset, error) {
	row, err := s.Queries(ctx).GetActiveFilterRuleset(ctx)
	if err != nil {
		return RadarFilterRuleset{}, fmt.Errorf("get active filter ruleset: %w", err)
	}
	return toRadarFilterRuleset(row), nil
}

// ArchiveActiveFilterRuleset 归档当前活跃筛鲸规则集（自动感知 txCtx）。
func (s *Store) ArchiveActiveFilterRuleset(ctx context.Context) error {
	if err := s.Queries(ctx).ArchiveActiveFilterRuleset(ctx); err != nil {
		return fmt.Errorf("archive active filter ruleset: %w", err)
	}
	return nil
}

// ActivateFilterRuleset 激活指定摘要的筛鲸规则集（自动感知 txCtx）。
func (s *Store) ActivateFilterRuleset(ctx context.Context, rulesetHash string) (RadarFilterRuleset, error) {
	row, err := s.Queries(ctx).ActivateFilterRuleset(ctx, rulesetHash)
	if err != nil {
		return RadarFilterRuleset{}, fmt.Errorf("activate filter ruleset: %w", err)
	}
	return toRadarFilterRuleset(row), nil
}

// GetPromptCache 查询指定复合摘要的决策模型缓存（自动感知 txCtx）。
func (s *Store) GetPromptCache(ctx context.Context, promptHash, modelName, questionsHash string) (DecisionPromptCache, error) {
	row, err := s.Queries(ctx).GetPromptCache(ctx, sqlcdb.GetPromptCacheParams{
		PromptHash:    promptHash,
		ModelName:     modelName,
		QuestionsHash: questionsHash,
	})
	if err != nil {
		return DecisionPromptCache{}, fmt.Errorf("get prompt cache: %w", err)
	}
	return toDecisionPromptCache(row), nil
}

// InsertPromptCacheDoNothing 幂等写入决策模型缓存，返回受影响行数（0 或 1）（自动感知 txCtx）。
func (s *Store) InsertPromptCacheDoNothing(ctx context.Context, arg InsertPromptCacheParams) (int64, error) {
	affected, err := s.Queries(ctx).InsertPromptCacheDoNothing(ctx, sqlcdb.InsertPromptCacheDoNothingParams{
		PromptHash:    arg.PromptHash,
		ModelName:     arg.ModelName,
		QuestionsHash: arg.QuestionsHash,
		ResponseJson:  normalizeJSON(arg.ResponseJSON, "{}"),
		LatencyMs:     arg.LatencyMs,
		CachedAt:      TimestamptzFromTime(arg.CachedAt),
	})
	if err != nil {
		return 0, fmt.Errorf("insert prompt cache: %w", err)
	}
	return affected, nil
}

// RecordPromptCacheHit 累加缓存命中次数并刷新最近命中时间（自动感知 txCtx）。
func (s *Store) RecordPromptCacheHit(ctx context.Context, promptHash, modelName, questionsHash string) error {
	if err := s.Queries(ctx).RecordPromptCacheHit(ctx, sqlcdb.RecordPromptCacheHitParams{
		PromptHash:    promptHash,
		ModelName:     modelName,
		QuestionsHash: questionsHash,
	}); err != nil {
		return fmt.Errorf("record prompt cache hit: %w", err)
	}
	return nil
}

// CountPromptCache 返回决策缓存总条数（自动感知 txCtx）。
func (s *Store) CountPromptCache(ctx context.Context) (int64, error) {
	cnt, err := s.Queries(ctx).CountPromptCache(ctx)
	if err != nil {
		return 0, fmt.Errorf("count prompt cache: %w", err)
	}
	return cnt, nil
}

// ListPromptCacheEntries 按可选 modelName 分页列出决策缓存记录（自动感知 txCtx）。
func (s *Store) ListPromptCacheEntries(ctx context.Context, modelName string, limit, offset int32) ([]DecisionPromptCache, error) {
	rows, err := s.Queries(ctx).ListPromptCacheEntries(ctx, sqlcdb.ListPromptCacheEntriesParams{
		Column1: modelName,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list prompt cache entries: %w", err)
	}
	out := make([]DecisionPromptCache, len(rows))
	for i := range rows {
		out[i] = toDecisionPromptCache(rows[i])
	}
	return out, nil
}

// InsertPromptSkill 幂等写入决策 Prompt Skill（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertPromptSkill(ctx context.Context, arg InsertPromptSkillParams) (DecisionPromptSkill, error) {
	roundID, err := parseOptionalUUID("created_by_round_id", arg.CreatedByRoundID)
	if err != nil {
		return DecisionPromptSkill{}, err
	}
	incompatible := slices.Clone(arg.IncompatibleSkills)
	if incompatible == nil {
		incompatible = []string{}
	}
	row, err := s.Queries(ctx).InsertPromptSkill(ctx, sqlcdb.InsertPromptSkillParams{
		SkillID:            arg.SkillID,
		SkillDigest:        arg.SkillDigest,
		Name:               arg.Name,
		Category:           arg.Category,
		Status:             arg.Status,
		Priority:           arg.Priority,
		TriggerDsl:         normalizeJSON(arg.TriggerDSL, "{}"),
		PromptBlockEn:      arg.PromptBlockEn,
		CounterExamplesEn:  arg.CounterExamplesEn,
		IncompatibleSkills: incompatible,
		MaxTokens:          arg.MaxTokens,
		ParentDigest:       OptionalText(arg.ParentDigest),
		CreatedByRoundID:   roundID,
		ChangeNotes:        OptionalText(arg.ChangeNotes),
	})
	if err != nil {
		return DecisionPromptSkill{}, fmt.Errorf("insert prompt skill: %w", err)
	}
	return toDecisionPromptSkill(row), nil
}

// ListActivePromptSkills 列出全部当前生效的决策 Prompt Skill（自动感知 txCtx）。
func (s *Store) ListActivePromptSkills(ctx context.Context) ([]DecisionPromptSkill, error) {
	rows, err := s.Queries(ctx).ListActivePromptSkills(ctx)
	if err != nil {
		return nil, fmt.Errorf("list active prompt skills: %w", err)
	}
	out := make([]DecisionPromptSkill, len(rows))
	for i := range rows {
		out[i] = toDecisionPromptSkill(rows[i])
	}
	return out, nil
}

// ListAllPromptSkills 分页列出决策 Prompt Skill（activeOnly=true 时仅返回 active）（自动感知 txCtx）。
func (s *Store) ListAllPromptSkills(ctx context.Context, activeOnly bool, limit, offset int32) ([]DecisionPromptSkill, error) {
	rows, err := s.Queries(ctx).ListAllPromptSkills(ctx, sqlcdb.ListAllPromptSkillsParams{
		Column1: activeOnly,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list all prompt skills: %w", err)
	}
	out := make([]DecisionPromptSkill, len(rows))
	for i := range rows {
		out[i] = toDecisionPromptSkill(rows[i])
	}
	return out, nil
}

// ArchiveActivePromptSkill 归档指定 Skill 当前活跃条目（自动感知 txCtx）。
func (s *Store) ArchiveActivePromptSkill(ctx context.Context, skillID string) error {
	if err := s.Queries(ctx).ArchiveActivePromptSkill(ctx, skillID); err != nil {
		return fmt.Errorf("archive active prompt skill: %w", err)
	}
	return nil
}

// ActivatePromptSkill 激活指定 (skill_id, skill_digest) 的 Skill（自动感知 txCtx）。
func (s *Store) ActivatePromptSkill(ctx context.Context, skillID, skillDigest string) (DecisionPromptSkill, error) {
	row, err := s.Queries(ctx).ActivatePromptSkill(ctx, sqlcdb.ActivatePromptSkillParams{
		SkillID:     skillID,
		SkillDigest: skillDigest,
	})
	if err != nil {
		return DecisionPromptSkill{}, fmt.Errorf("activate prompt skill: %w", err)
	}
	return toDecisionPromptSkill(row), nil
}

func toRadarWhale(r sqlcdb.RadarWhale) RadarWhale {
	return RadarWhale{
		Address:          r.Address,
		Source:           r.Source,
		Status:           r.Status,
		Tier:             r.Tier,
		FollowDirection:  r.FollowDirection,
		StyleTag:         textToString(r.StyleTag),
		Score:            float8ToPtr(r.Score),
		CopyabilityScore: float8ToPtr(r.CopyabilityScore),
		AntiCheatStatus:  r.AntiCheatStatus,
		Pnl90dUsdc:       nullDecimalToPtr(r.Pnl90dUsdc),
		WinRate:          float8ToPtr(r.WinRate),
		RetentionRate60s: float8ToPtr(r.RetentionRate60s),
		MaxDrawdown:      float8ToPtr(r.MaxDrawdown),
		AvgLeverage:      float8ToPtr(r.AvgLeverage),
		RulesetHash:      textToString(r.RulesetHash),
		DemotionReason:   textToString(r.DemotionReason),
		MetricsSnapshot:  cloneBytes(r.MetricsSnapshot),
		CreatedAt:        timeToTime(r.CreatedAt),
		UpdatedAt:        timeToTime(r.UpdatedAt),
	}
}

func toRadarTraderCandidate(r sqlcdb.RadarTraderCandidate) RadarTraderCandidate {
	return RadarTraderCandidate{
		Network:                      r.Network,
		Address:                      r.Address,
		DiscoverySource:              r.DiscoverySource,
		FirstSeenMs:                  r.FirstSeenMs,
		LastSeenMs:                   r.LastSeenMs,
		StreamFillCount24h:           r.StreamFillCount24h,
		StreamActiveMinutes24h:       r.StreamActiveMinutes24h,
		StreamDistinctCoins24h:       r.StreamDistinctCoins24h,
		StreamNotionalUsd24h:         r.StreamNotionalUsd24h,
		StreamMaxSingleNtlUsd:        r.StreamMaxSingleNtlUsd,
		StreamTakerRatio:             float8ToPtr(r.StreamTakerRatio),
		PriorityScore:                r.PriorityScore,
		BackfillStatus:               r.BackfillStatus,
		BackfillAttempts:             r.BackfillAttempts,
		FillsEarliestMs:              int8ToPtr(r.FillsEarliestMs),
		FillsLatestMs:                int8ToPtr(r.FillsLatestMs),
		FillsCount90d:                r.FillsCount90d,
		FillsTruncated:               r.FillsTruncated,
		AntiCheatStatus:              r.AntiCheatStatus,
		AntiCheatReasons:             cloneBytes(r.AntiCheatReasons),
		CopyabilityScore:             float8ToPtr(r.CopyabilityScore),
		NetCopyExpectancy15sRawBps:   float8ToPtr(r.NetCopyExpectancy15sRawBps),
		NetCopyExpectancy15sAllInBps: float8ToPtr(r.NetCopyExpectancy15sAllInBps),
		NetCopyExpectancy30sRawBps:   float8ToPtr(r.NetCopyExpectancy30sRawBps),
		NetCopyExpectancy30sAllInBps: float8ToPtr(r.NetCopyExpectancy30sAllInBps),
		StyleTag:                     textToString(r.StyleTag),
		RulesetHash:                  textToString(r.RulesetHash),
		MetricsSnapshot:              cloneBytes(r.MetricsSnapshot),
		LastEvaluatedAt:              timeToPtr(r.LastEvaluatedAt),
		CreatedAt:                    timeToTime(r.CreatedAt),
		UpdatedAt:                    timeToTime(r.UpdatedAt),
	}
}

func toRadarFilterRuleset(r sqlcdb.RadarFilterRuleset) RadarFilterRuleset {
	return RadarFilterRuleset{
		RulesetHash:           r.RulesetHash,
		Name:                  r.Name,
		Description:           r.Description,
		Status:                r.Status,
		PreFilterConfig:       cloneBytes(r.PreFilterConfig),
		AntiCheatThresholds:   cloneBytes(r.AntiCheatThresholds),
		CopyabilityWeights:    cloneBytes(r.CopyabilityWeights),
		StyleClassifierConfig: cloneBytes(r.StyleClassifierConfig),
		OosValidationSummary:  cloneBytes(r.OosValidationSummary),
		ParentHash:            textToString(r.ParentHash),
		CreatedByRoundID:      uuidPtrToString(r.CreatedByRoundID),
		ActivatedAt:           timeToPtr(r.ActivatedAt),
		CreatedAt:             timeToTime(r.CreatedAt),
		UpdatedAt:             timeToTime(r.UpdatedAt),
	}
}

func toDecisionPromptCache(r sqlcdb.DecisionPromptCache) DecisionPromptCache {
	return DecisionPromptCache{
		PromptHash:    r.PromptHash,
		ModelName:     r.ModelName,
		QuestionsHash: r.QuestionsHash,
		ResponseJSON:  cloneBytes(r.ResponseJson),
		LatencyMs:     r.LatencyMs,
		HitCount:      r.HitCount,
		CachedAt:      timeToTime(r.CachedAt),
		LastHitAt:     timeToTime(r.LastHitAt),
	}
}

func toDecisionPromptSkill(r sqlcdb.DecisionPromptSkill) DecisionPromptSkill {
	return DecisionPromptSkill{
		ID:                 uuidPtrToString(r.ID),
		SkillID:            r.SkillID,
		SkillDigest:        r.SkillDigest,
		Name:               r.Name,
		Category:           r.Category,
		Status:             r.Status,
		Priority:           r.Priority,
		TriggerDSL:         cloneBytes(r.TriggerDsl),
		PromptBlockEn:      r.PromptBlockEn,
		CounterExamplesEn:  r.CounterExamplesEn,
		IncompatibleSkills: slices.Clone(r.IncompatibleSkills),
		MaxTokens:          r.MaxTokens,
		ParentDigest:       textToString(r.ParentDigest),
		CreatedByRoundID:   uuidPtrToString(r.CreatedByRoundID),
		ChangeNotes:        textToString(r.ChangeNotes),
		CreatedAt:          timeToTime(r.CreatedAt),
		UpdatedAt:          timeToTime(r.UpdatedAt),
	}
}
