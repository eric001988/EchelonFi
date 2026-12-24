package pg

import (
	"context"
	"fmt"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
	"github.com/shopspring/decimal"
)

// PipelineProgressRecord 对应 collector.pipeline_progress 表。
type PipelineProgressRecord struct {
	PipelineKey     string
	ServiceName     string
	Network         string
	Status          string
	Unit            string
	Completed       int64
	Denominator     *int64
	TruncatedCount  int64
	FailedCount     int64
	RatePerMin      float64
	EtaSeconds      *int64
	RateLimitReason string
	BackoffUntil    *time.Time
	LastError       string
	LastCycleAt     *time.Time
	MetaJSON        []byte
	UpdatedAt       time.Time
}

// SyncWatermarkAggregate 对应按 task_type 分组的同步水位实时统计。
type SyncWatermarkAggregate struct {
	TaskType       string
	OkCount        int64
	FailedCount    int64
	TruncatedCount int64
	BackoffCount   int64
	TotalRecords   int64
	LastUpdatedAt  *time.Time
	SampleError    string
}

// IntelSourceAggregate 对应情报源健康聚合统计。
type IntelSourceAggregate struct {
	EnabledCount  int64
	HealthyCount  int64
	FailedCount   int64
	TotalItems    int64
	SampleError   string
	LastSuccessAt *time.Time
}

// RadarPoolEventRecord 对应 radar.pool_events 表。
type RadarPoolEventRecord struct {
	EventID        string
	Network        string
	Address        string
	EventType      string
	FromStatus     string
	ToStatus       string
	FromDirection  string
	ToDirection    string
	Tier           string
	PrimaryReason  string
	ReasonsJSON    []byte
	KeyMetricsJSON []byte
	CreatedAt      time.Time
}

// RadarFunnelStats 聚合 L0->L5 全部实时漏斗数字。
type RadarFunnelStats struct {
	BackfillCounts   map[string]int64
	SourceCounts     []NamedCount
	PendingEval      int64
	L3Rejected       int64
	L41hRejected     int64
	L415mRejected    int64
	WhitelistedTotal int64
	ForwardKoi       int64
	ReverseBeacon    int64
	ForwardRetained  int64
	ReverseRetained  int64
	DemotedTotal     int64
	EliminatedTotal  int64
	TopRejectReasons []RadarRejectReasonStat
}

// NamedCount 为通用名称-数量对。
type NamedCount struct {
	Name  string
	Count int64
}

// RadarRejectReasonStat 为淘汰原因统计项。
type RadarRejectReasonStat struct {
	Reason string
	Stage  string
	Count  int64
}

// RadarCandidateAdminRecord 对应管理后台候选交易者列表行。
type RadarCandidateAdminRecord struct {
	Network          string
	Address          string
	DiscoverySource  string
	BackfillStatus   string
	AntiCheatStatus  string
	AntiCheatReasons []byte
	FillsCount90d    int32
	FillsTruncated   bool
	PriorityScore    float64
	CopyabilityScore *float64
	StyleTag         string
	MetricsSnapshot  []byte
	LastEvaluatedAt  *time.Time
	UpdatedAt        time.Time
	WhaleStatus      string
	FollowDirection  string
	WhaleTier        string
}

// BusinessRevenueSummary 对应 engine.executions 按网络与时间窗的真实盈利汇总。
type BusinessRevenueSummary struct {
	ExecutionCount      int64
	TotalVolumeUsdc     decimal.Decimal
	TotalFeeUsdc        decimal.Decimal
	TotalBuilderFeeUsdc decimal.Decimal
}

// ActiveSubscriptionSummary 对应活跃订阅汇总。
type ActiveSubscriptionSummary struct {
	ActiveSubscriptions  int64
	UniqueActiveAccounts int64
	ConfiguredMarginUsdc decimal.Decimal
}

// BuilderApprovalCoverage 对应用户链上 Builder 授权覆盖汇总。
type BuilderApprovalCoverage struct {
	ApprovedCurrent int64
	ApprovedLegacy  int64
	Unapproved      int64
}

// OutboxStatusSummary 对应 ops.msg_outbox 积压汇总。
type OutboxStatusSummary struct {
	PendingCount     int64
	SendingCount     int64
	DeadCount        int64
	OldestPendingSec int64
}

// BacktestJobAdminRecord 对应 backtest.jobs 管理端进度摘要行。
type BacktestJobAdminRecord struct {
	ID              string
	UserID          string
	Name            string
	Network         string
	Status          string
	ProgressPct     decimal.Decimal
	ProcessedEvents int64
	TotalEventsEst  *int64
	OwnerInstanceID string
	LeaseExpiresAt  *time.Time
	ErrorMessage    string
	StartedAt       *time.Time
	CompletedAt     *time.Time
	UpdatedAt       time.Time
}

func anyToTimePtr(v any) *time.Time {
	switch t := v.(type) {
	case time.Time:
		if t.IsZero() {
			return nil
		}
		cp := t.UTC()
		return &cp
	case *time.Time:
		if t == nil || t.IsZero() {
			return nil
		}
		cp := t.UTC()
		return &cp
	default:
		return nil
	}
}

// UpsertPipelineProgress 更新单条采集管线进度汇总。
func (s *Store) UpsertPipelineProgress(ctx context.Context, arg PipelineProgressRecord) error {
	return s.Queries(ctx).UpsertPipelineProgress(ctx, sqlcdb.UpsertPipelineProgressParams{
		PipelineKey:     arg.PipelineKey,
		ServiceName:     arg.ServiceName,
		Network:         arg.Network,
		Status:          arg.Status,
		Unit:            arg.Unit,
		Completed:       arg.Completed,
		TruncatedCount:  arg.TruncatedCount,
		FailedCount:     arg.FailedCount,
		RatePerMin:      arg.RatePerMin,
		MetaJson:        normalizeJSON(arg.MetaJSON, "{}"),
		Denominator:     int8FromPtr(arg.Denominator),
		EtaSeconds:      int8FromPtr(arg.EtaSeconds),
		RateLimitReason: OptionalText(arg.RateLimitReason),
		BackoffUntil:    timeFromPtr(arg.BackoffUntil),
		LastError:       OptionalText(arg.LastError),
		LastCycleAt:     timeFromPtr(arg.LastCycleAt),
	})
}

// ListPipelineProgress 列出全部采集管线进度汇总。
func (s *Store) ListPipelineProgress(ctx context.Context) ([]PipelineProgressRecord, error) {
	rows, err := s.Queries(ctx).ListPipelineProgress(ctx)
	if err != nil {
		return nil, fmt.Errorf("list pipeline progress: %w", err)
	}
	out := make([]PipelineProgressRecord, len(rows))
	for i, r := range rows {
		out[i] = PipelineProgressRecord{
			PipelineKey:     r.PipelineKey,
			ServiceName:     r.ServiceName,
			Network:         r.Network,
			Status:          r.Status,
			Unit:            r.Unit,
			Completed:       r.Completed,
			Denominator:     int8ToPtr(r.Denominator),
			TruncatedCount:  r.TruncatedCount,
			FailedCount:     r.FailedCount,
			RatePerMin:      r.RatePerMin,
			EtaSeconds:      int8ToPtr(r.EtaSeconds),
			RateLimitReason: textToString(r.RateLimitReason),
			BackoffUntil:    timeToPtr(r.BackoffUntil),
			LastError:       textToString(r.LastError),
			LastCycleAt:     timeToPtr(r.LastCycleAt),
			MetaJSON:        cloneBytes(r.MetaJson),
			UpdatedAt:       timeToTime(r.UpdatedAt),
		}
	}
	return out, nil
}

// CountActiveUniverseCoins 返回指定网络活跃未下架合约总数。
func (s *Store) CountActiveUniverseCoins(ctx context.Context, network string) (int64, error) {
	return s.Queries(ctx).CountActiveUniverseCoins(ctx, network)
}

// GetSyncWatermarkAggregates 返回按任务类型汇总的同步水位统计。
func (s *Store) GetSyncWatermarkAggregates(ctx context.Context, network string) ([]SyncWatermarkAggregate, error) {
	rows, err := s.Queries(ctx).GetSyncWatermarkAggregates(ctx, network)
	if err != nil {
		return nil, fmt.Errorf("get sync watermark aggregates: %w", err)
	}
	out := make([]SyncWatermarkAggregate, len(rows))
	for i, r := range rows {
		out[i] = SyncWatermarkAggregate{
			TaskType:       r.TaskType,
			OkCount:        r.OkCount,
			FailedCount:    r.FailedCount,
			TruncatedCount: r.TruncatedCount,
			BackoffCount:   r.BackoffCount,
			TotalRecords:   r.TotalRecords,
			LastUpdatedAt:  anyToTimePtr(r.LastUpdatedAt),
			SampleError:    r.SampleError,
		}
	}
	return out, nil
}

// GetIntelSourceAggregates 返回情报源健康聚合统计。
func (s *Store) GetIntelSourceAggregates(ctx context.Context) (IntelSourceAggregate, error) {
	r, err := s.Queries(ctx).GetIntelSourceAggregates(ctx)
	if err != nil {
		return IntelSourceAggregate{}, fmt.Errorf("get intel source aggregates: %w", err)
	}
	return IntelSourceAggregate{
		EnabledCount:  r.EnabledCount,
		HealthyCount:  r.HealthyCount,
		FailedCount:   r.FailedCount,
		TotalItems:    r.TotalItems,
		SampleError:   r.SampleError,
		LastSuccessAt: anyToTimePtr(r.LastSuccessAt),
	}, nil
}

// InsertRadarPoolEvent 记录一条锦鲤/明灯池内状态转移事件。
func (s *Store) InsertRadarPoolEvent(ctx context.Context, arg RadarPoolEventRecord) error {
	_, err := s.Queries(ctx).InsertRadarPoolEvent(ctx, sqlcdb.InsertRadarPoolEventParams{
		Network:        arg.Network,
		Lower:          arg.Address,
		EventType:      arg.EventType,
		FromStatus:     arg.FromStatus,
		ToStatus:       arg.ToStatus,
		FromDirection:  arg.FromDirection,
		ToDirection:    arg.ToDirection,
		Tier:           arg.Tier,
		PrimaryReason:  arg.PrimaryReason,
		ReasonsJson:    normalizeJSON(arg.ReasonsJSON, "[]"),
		KeyMetricsJson: normalizeJSON(arg.KeyMetricsJSON, "{}"),
	})
	if err != nil {
		return fmt.Errorf("insert radar pool event: %w", err)
	}
	return nil
}

// ListRadarPoolEvents 分页查询池内状态转移流水。
func (s *Store) ListRadarPoolEvents(ctx context.Context, network, eventType, addr string, limit, offset int32) ([]RadarPoolEventRecord, int64, error) {
	rows, err := s.Queries(ctx).ListRadarPoolEvents(ctx, sqlcdb.ListRadarPoolEventsParams{
		Column1: network,
		Column2: eventType,
		Column3: addr,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("list radar pool events: %w", err)
	}
	total, err := s.Queries(ctx).CountRadarPoolEvents(ctx, sqlcdb.CountRadarPoolEventsParams{
		Column1: network,
		Column2: eventType,
		Column3: addr,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("count radar pool events: %w", err)
	}
	out := make([]RadarPoolEventRecord, len(rows))
	for i, r := range rows {
		out[i] = RadarPoolEventRecord{
			EventID:        uuidPtrToString(r.EventID),
			Network:        r.Network,
			Address:        r.Address,
			EventType:      r.EventType,
			FromStatus:     r.FromStatus,
			ToStatus:       r.ToStatus,
			FromDirection:  r.FromDirection,
			ToDirection:    r.ToDirection,
			Tier:           r.Tier,
			PrimaryReason:  r.PrimaryReason,
			ReasonsJSON:    cloneBytes(r.ReasonsJson),
			KeyMetricsJSON: cloneBytes(r.KeyMetricsJson),
			CreatedAt:      timeToTime(r.CreatedAt),
		}
	}
	return out, total, nil
}

// GetRadarFunnelStats 聚合 L0->L5 全链路真实漏斗计数。
func (s *Store) GetRadarFunnelStats(ctx context.Context, network string) (RadarFunnelStats, error) {
	q := s.Queries(ctx)
	stats := RadarFunnelStats{BackfillCounts: make(map[string]int64)}

	bfRows, err := q.GetRadarFunnelBackfillCounts(ctx, network)
	if err != nil {
		return stats, fmt.Errorf("funnel backfill counts: %w", err)
	}
	for _, r := range bfRows {
		stats.BackfillCounts[r.BackfillStatus] = r.Cnt
	}

	srcRows, err := q.GetRadarFunnelSourceCounts(ctx, network)
	if err != nil {
		return stats, fmt.Errorf("funnel source counts: %w", err)
	}
	stats.SourceCounts = make([]NamedCount, len(srcRows))
	for i, r := range srcRows {
		stats.SourceCounts[i] = NamedCount{Name: r.DiscoverySource, Count: r.Cnt}
	}

	sub, err := q.GetRadarBackfilledSubstageCounts(ctx, network)
	if err != nil {
		return stats, fmt.Errorf("funnel backfilled substages: %w", err)
	}
	stats.PendingEval = sub.PendingEval
	stats.L3Rejected = sub.L3Rejected
	stats.L41hRejected = sub.L41hRejected
	stats.L415mRejected = sub.L415mRejected

	dir, err := q.GetRadarWhaleDirectionCounts(ctx)
	if err != nil {
		return stats, fmt.Errorf("funnel whale directions: %w", err)
	}
	stats.WhitelistedTotal = dir.WhitelistedTotal
	stats.ForwardKoi = dir.ForwardKoi
	stats.ReverseBeacon = dir.ReverseBeacon
	stats.ForwardRetained = dir.ForwardRetained
	stats.ReverseRetained = dir.ReverseRetained
	stats.DemotedTotal = dir.DemotedTotal
	stats.EliminatedTotal = dir.EliminatedTotal

	rejRows, err := q.GetRadarTopRejectReasons(ctx, network)
	if err != nil {
		return stats, fmt.Errorf("funnel reject reasons: %w", err)
	}
	stats.TopRejectReasons = make([]RadarRejectReasonStat, len(rejRows))
	for i, r := range rejRows {
		stats.TopRejectReasons[i] = RadarRejectReasonStat{
			Reason: r.Reason,
			Stage:  r.Stage,
			Count:  r.Cnt,
		}
	}
	return stats, nil
}

// ListRadarCandidatesAdmin 分页筛选候选交易者列表。
func (s *Store) ListRadarCandidatesAdmin(ctx context.Context, network, backfillFilter, antiCheatFilter, sourceFilter, addrQuery string, limit, offset int32) ([]RadarCandidateAdminRecord, int64, error) {
	q := s.Queries(ctx)
	rows, err := q.ListRadarCandidatesAdmin(ctx, sqlcdb.ListRadarCandidatesAdminParams{
		Network: network,
		Column2: backfillFilter,
		Column3: antiCheatFilter,
		Column4: sourceFilter,
		Column5: addrQuery,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("list radar candidates admin: %w", err)
	}
	total, err := q.CountRadarCandidatesAdmin(ctx, sqlcdb.CountRadarCandidatesAdminParams{
		Network: network,
		Column2: backfillFilter,
		Column3: antiCheatFilter,
		Column4: sourceFilter,
		Column5: addrQuery,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("count radar candidates admin: %w", err)
	}
	out := make([]RadarCandidateAdminRecord, len(rows))
	for i, r := range rows {
		out[i] = RadarCandidateAdminRecord{
			Network:          r.Network,
			Address:          r.Address,
			DiscoverySource:  r.DiscoverySource,
			BackfillStatus:   r.BackfillStatus,
			AntiCheatStatus:  r.AntiCheatStatus,
			AntiCheatReasons: cloneBytes(r.AntiCheatReasons),
			FillsCount90d:    r.FillsCount90d,
			FillsTruncated:   r.FillsTruncated,
			PriorityScore:    r.PriorityScore,
			CopyabilityScore: float8ToPtr(r.CopyabilityScore),
			StyleTag:         textToString(r.StyleTag),
			MetricsSnapshot:  cloneBytes(r.MetricsSnapshot),
			LastEvaluatedAt:  timeToPtr(r.LastEvaluatedAt),
			UpdatedAt:        timeToTime(r.UpdatedAt),
			WhaleStatus:      r.WhaleStatus,
			FollowDirection:  r.FollowDirection,
			WhaleTier:        r.WhaleTier,
		}
	}
	return out, total, nil
}

// GetBusinessRevenueByNetwork 按网络与时间起点聚合真实成交营收。
func (s *Store) GetBusinessRevenueByNetwork(ctx context.Context, network string, since time.Time) (BusinessRevenueSummary, error) {
	r, err := s.Queries(ctx).GetBusinessRevenueByNetwork(ctx, sqlcdb.GetBusinessRevenueByNetworkParams{
		ExecutionNetwork: network,
		ExecutedAt:       TimestamptzFromTime(since),
	})
	if err != nil {
		return BusinessRevenueSummary{}, fmt.Errorf("get business revenue: %w", err)
	}
	return BusinessRevenueSummary{
		ExecutionCount:      r.ExecutionCount,
		TotalVolumeUsdc:     r.TotalVolumeUsdc,
		TotalFeeUsdc:        r.TotalFeeUsdc,
		TotalBuilderFeeUsdc: r.TotalBuilderFeeUsdc,
	}, nil
}

// GetActiveSubscriptionSummaryByNetwork 聚合指定网络活跃订阅数量与配置额。
func (s *Store) GetActiveSubscriptionSummaryByNetwork(ctx context.Context, network string) (ActiveSubscriptionSummary, error) {
	r, err := s.Queries(ctx).GetActiveSubscriptionSummaryByNetwork(ctx, network)
	if err != nil {
		return ActiveSubscriptionSummary{}, fmt.Errorf("get active sub summary: %w", err)
	}
	return ActiveSubscriptionSummary{
		ActiveSubscriptions:  r.ActiveSubscriptions,
		UniqueActiveAccounts: r.UniqueActiveAccounts,
		ConfiguredMarginUsdc: r.ConfiguredMarginUsdc,
	}, nil
}

// ListActiveSubscriptionAccountsByNetwork 返回指定网络全部活跃跟单账户地址。
func (s *Store) ListActiveSubscriptionAccountsByNetwork(ctx context.Context, network string) ([]string, error) {
	return s.Queries(ctx).ListActiveSubscriptionAccountsByNetwork(ctx, network)
}

// UpsertUserBuilderApproval 更新单用户对指定 Builder 地址的链上授权快照。
func (s *Store) UpsertUserBuilderApproval(ctx context.Context, network, accountAddr, builderAddr string, approvedMaxFee, requiredFee int64, status string) error {
	return s.Queries(ctx).UpsertUserBuilderApproval(ctx, sqlcdb.UpsertUserBuilderApprovalParams{
		ExecutionNetwork: network,
		Lower:            accountAddr,
		Lower_2:          builderAddr,
		ApprovedMaxFee:   approvedMaxFee,
		RequiredFee:      requiredFee,
		Status:           status,
	})
}

// GetBuilderApprovalCoverage 统计指定网络与 Builder 的授权覆盖情况。
func (s *Store) GetBuilderApprovalCoverage(ctx context.Context, network, builderAddr string) (BuilderApprovalCoverage, error) {
	r, err := s.Queries(ctx).GetBuilderApprovalCoverage(ctx, sqlcdb.GetBuilderApprovalCoverageParams{
		ExecutionNetwork: network,
		Lower:            builderAddr,
	})
	if err != nil {
		return BuilderApprovalCoverage{}, fmt.Errorf("get builder approval coverage: %w", err)
	}
	return BuilderApprovalCoverage{
		ApprovedCurrent: r.ApprovedCurrent,
		ApprovedLegacy:  r.ApprovedLegacy,
		Unapproved:      r.Unapproved,
	}, nil
}

// GetOutboxStatusSummary 返回 Outbox 积压汇总。
func (s *Store) GetOutboxStatusSummary(ctx context.Context) (OutboxStatusSummary, error) {
	r, err := s.Queries(ctx).GetOutboxStatusSummary(ctx)
	if err != nil {
		return OutboxStatusSummary{}, fmt.Errorf("get outbox summary: %w", err)
	}
	return OutboxStatusSummary{
		PendingCount:     r.PendingCount,
		SendingCount:     r.SendingCount,
		DeadCount:        r.DeadCount,
		OldestPendingSec: r.OldestPendingSec,
	}, nil
}

// ListRecentBacktestJobsAdmin 返回近期回测任务及进度列表。
func (s *Store) ListRecentBacktestJobsAdmin(ctx context.Context, limit int32) ([]BacktestJobAdminRecord, error) {
	rows, err := s.Queries(ctx).ListRecentBacktestJobsAdmin(ctx, limit)
	if err != nil {
		return nil, fmt.Errorf("list recent backtest jobs: %w", err)
	}
	out := make([]BacktestJobAdminRecord, len(rows))
	for i, r := range rows {
		out[i] = BacktestJobAdminRecord{
			ID:              uuidPtrToString(r.ID),
			UserID:          r.UserID,
			Name:            r.Name,
			Network:         r.Network,
			Status:          r.Status,
			ProgressPct:     r.ProgressPct,
			ProcessedEvents: r.ProcessedEvents,
			TotalEventsEst:  int8ToPtr(r.TotalEventsEst),
			OwnerInstanceID: textToString(r.OwnerInstanceID),
			LeaseExpiresAt:  timeToPtr(r.LeaseExpiresAt),
			ErrorMessage:    textToString(r.ErrorMessage),
			StartedAt:       timeToPtr(r.StartedAt),
			CompletedAt:     timeToPtr(r.CompletedAt),
			UpdatedAt:       timeToTime(r.UpdatedAt),
		}
	}
	return out, nil
}

// CopyTradeAssetSummary 对应全站跟单核心资产汇总统计。
type CopyTradeAssetSummary struct {
	ActiveSubscriptions    int64
	TotalSubscriptions     int64
	TotalSignals           int64
	TotalOrders            int64
	FilledOrders           int64
	FailedOrRejectedOrders int64
	TotalExecutions        int64
	TotalVolumeUsdc        decimal.Decimal
	TotalBuilderFeeUsdc    decimal.Decimal
}

// AdminSubscriptionRecord 对应管理端跟单订阅明细行。
type AdminSubscriptionRecord struct {
	ID                 string
	UserWallet         string
	CopyAccountAddress string
	WhaleAddress       string
	SignalNetwork      string
	ExecutionNetwork   string
	Status             string
	CopyMode           string
	FollowDirection    string
	FixedMarginUsdc    decimal.Decimal
	ProportionalRatio  decimal.Decimal
	MaxLeverage        int32
	RiskPreference     string
	DecisionEnabled    bool
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// AdminSignalRecord 对应管理端带单信号明细行。
type AdminSignalRecord struct {
	ID             string
	SignalNetwork  string
	WhaleAddress   string
	Coin           string
	SignalKind     string
	Side           string
	WhalePx        decimal.Decimal
	WhaleSz        decimal.Decimal
	DispatchLane   string
	DispatchStatus string
	SignalTimeMs   int64
	CreatedAt      time.Time
}

// AdminOrderRecord 对应管理端跟单订单明细行。
type AdminOrderRecord struct {
	ID               string
	SubscriptionID   string
	SignalID         string
	UserWallet       string
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	Leg              string
	Side             string
	OrderType        string
	ReduceOnly       bool
	LimitPx          decimal.Decimal
	RequestedSz      decimal.Decimal
	FilledSz         decimal.Decimal
	AvgFillPx        *decimal.Decimal
	Status           string
	DecisionID       string
	ErrorCode        string
	ErrorMessage     string
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// AdminExecutionRecord 对应管理端跟单成交回报明细行。
type AdminExecutionRecord struct {
	ID               string
	OrderID          string
	SubscriptionID   string
	ExecutionNetwork string
	AccountAddr      string
	Coin             string
	Side             string
	Px               decimal.Decimal
	Sz               decimal.Decimal
	FeeUsdc          decimal.Decimal
	BuilderFeeUsdc   decimal.Decimal
	HlTid            int64
	ExecutedAt       time.Time
}

// BacktestAssetSummary 对应全站历史回测与决策缓存核心资产汇总。
type BacktestAssetSummary struct {
	TotalJobs               int64
	RunningJobs             int64
	QueuedJobs              int64
	CompletedJobs           int64
	FailedJobs              int64
	CancelledJobs           int64
	TotalJobEvents          int64
	TotalPromptCacheEntries int64
}

// AdminBacktestJobRecord 对应管理端历史回测任务与资产明细行。
type AdminBacktestJobRecord struct {
	ID              string
	UserID          string
	UserWallet      string
	Name            string
	Network         string
	DatasetSplit    string
	Status          string
	WindowStartMs   int64
	WindowEndMs     int64
	ProgressPct     decimal.Decimal
	ProcessedEvents int64
	TotalEventsEst  *int64
	OwnerInstanceID string
	ConfigSnapshot  []byte
	SummaryMetrics  []byte
	ErrorMessage    string
	StartedAt       *time.Time
	CompletedAt     *time.Time
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// GetCopyTradeAssetSummary 汇总指定网络（空字符串表示全网）的跟单核心资产统计。
func (s *Store) GetCopyTradeAssetSummary(ctx context.Context, executionNetwork string) (CopyTradeAssetSummary, error) {
	r, err := s.Queries(ctx).GetCopyTradeAssetSummary(ctx, executionNetwork)
	if err != nil {
		return CopyTradeAssetSummary{}, fmt.Errorf("get copy trade asset summary: %w", err)
	}
	return CopyTradeAssetSummary{
		ActiveSubscriptions:    r.ActiveSubscriptions,
		TotalSubscriptions:     r.TotalSubscriptions,
		TotalSignals:           r.TotalSignals,
		TotalOrders:            r.TotalOrders,
		FilledOrders:           r.FilledOrders,
		FailedOrRejectedOrders: r.FailedOrRejectedOrders,
		TotalExecutions:        r.TotalExecutions,
		TotalVolumeUsdc:        r.TotalVolumeUsdc,
		TotalBuilderFeeUsdc:    r.TotalBuilderFeeUsdc,
	}, nil
}

// ListAdminSubscriptions 查询全站跟单订阅明细。
func (s *Store) ListAdminSubscriptions(ctx context.Context, executionNetwork, statusFilter, query string, limit int32) ([]AdminSubscriptionRecord, error) {
	rows, err := s.Queries(ctx).ListAdminSubscriptions(ctx, sqlcdb.ListAdminSubscriptionsParams{
		ExecutionNetwork: executionNetwork,
		StatusFilter:     statusFilter,
		Query:            query,
		RowLimit:         limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list admin subscriptions: %w", err)
	}
	out := make([]AdminSubscriptionRecord, len(rows))
	for i, r := range rows {
		out[i] = AdminSubscriptionRecord{
			ID:                 uuidPtrToString(r.ID),
			UserWallet:         r.UserWallet,
			CopyAccountAddress: r.CopyAccountAddress,
			WhaleAddress:       r.WhaleAddress,
			SignalNetwork:      r.SignalNetwork,
			ExecutionNetwork:   r.ExecutionNetwork,
			Status:             r.Status,
			CopyMode:           r.CopyMode,
			FollowDirection:    r.FollowDirection,
			FixedMarginUsdc:    r.FixedMarginUsdc,
			ProportionalRatio:  r.ProportionalRatio,
			MaxLeverage:        r.MaxLeverage,
			RiskPreference:     r.RiskPreference,
			DecisionEnabled:    r.DecisionEnabled,
			CreatedAt:          timeToTime(r.CreatedAt),
			UpdatedAt:          timeToTime(r.UpdatedAt),
		}
	}
	return out, nil
}

// ListAdminSignals 查询全站带单信号明细。
func (s *Store) ListAdminSignals(ctx context.Context, signalNetwork, query string, limit int32) ([]AdminSignalRecord, error) {
	rows, err := s.Queries(ctx).ListAdminSignals(ctx, sqlcdb.ListAdminSignalsParams{
		SignalNetwork: signalNetwork,
		Query:         query,
		RowLimit:      limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list admin signals: %w", err)
	}
	out := make([]AdminSignalRecord, len(rows))
	for i, r := range rows {
		out[i] = AdminSignalRecord{
			ID:             uuidPtrToString(r.ID),
			SignalNetwork:  r.SignalNetwork,
			WhaleAddress:   r.WhaleAddress,
			Coin:           r.Coin,
			SignalKind:     r.SignalKind,
			Side:           r.Side,
			WhalePx:        r.WhalePx,
			WhaleSz:        r.WhaleSz,
			DispatchLane:   r.DispatchLane,
			DispatchStatus: r.DispatchStatus,
			SignalTimeMs:   r.SignalTimeMs,
			CreatedAt:      timeToTime(r.CreatedAt),
		}
	}
	return out, nil
}

// ListAdminOrders 查询全站跟单订单明细。
func (s *Store) ListAdminOrders(ctx context.Context, executionNetwork, statusFilter, query string, limit int32) ([]AdminOrderRecord, error) {
	rows, err := s.Queries(ctx).ListAdminOrders(ctx, sqlcdb.ListAdminOrdersParams{
		ExecutionNetwork: executionNetwork,
		StatusFilter:     statusFilter,
		Query:            query,
		RowLimit:         limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list admin orders: %w", err)
	}
	out := make([]AdminOrderRecord, len(rows))
	for i, r := range rows {
		out[i] = AdminOrderRecord{
			ID:               uuidPtrToString(r.ID),
			SubscriptionID:   uuidPtrToString(r.SubscriptionID),
			SignalID:         uuidPtrToString(r.SignalID),
			UserWallet:       r.UserWallet,
			ExecutionNetwork: r.ExecutionNetwork,
			AccountAddr:      r.AccountAddr,
			Coin:             r.Coin,
			Leg:              r.Leg,
			Side:             r.Side,
			OrderType:        r.OrderType,
			ReduceOnly:       r.ReduceOnly,
			LimitPx:          r.LimitPx,
			RequestedSz:      r.RequestedSz,
			FilledSz:         r.FilledSz,
			AvgFillPx:        nullDecimalToPtr(r.AvgFillPx),
			Status:           r.Status,
			DecisionID:       uuidPtrToString(r.DecisionID),
			ErrorCode:        textToString(r.ErrorCode),
			ErrorMessage:     textToString(r.ErrorMessage),
			CreatedAt:        timeToTime(r.CreatedAt),
			UpdatedAt:        timeToTime(r.UpdatedAt),
		}
	}
	return out, nil
}

// ListAdminExecutions 查询全站跟单成交回报明细。
func (s *Store) ListAdminExecutions(ctx context.Context, executionNetwork, query string, limit int32) ([]AdminExecutionRecord, error) {
	rows, err := s.Queries(ctx).ListAdminExecutions(ctx, sqlcdb.ListAdminExecutionsParams{
		ExecutionNetwork: executionNetwork,
		Query:            query,
		RowLimit:         limit,
	})
	if err != nil {
		return nil, fmt.Errorf("list admin executions: %w", err)
	}
	out := make([]AdminExecutionRecord, len(rows))
	for i, r := range rows {
		out[i] = AdminExecutionRecord{
			ID:               uuidPtrToString(r.ID),
			OrderID:          uuidPtrToString(r.OrderID),
			SubscriptionID:   uuidPtrToString(r.SubscriptionID),
			ExecutionNetwork: r.ExecutionNetwork,
			AccountAddr:      r.AccountAddr,
			Coin:             r.Coin,
			Side:             r.Side,
			Px:               r.Px,
			Sz:               r.Sz,
			FeeUsdc:          r.FeeUsdc,
			BuilderFeeUsdc:   r.BuilderFeeUsdc,
			HlTid:            r.HlTid,
			ExecutedAt:       timeToTime(r.ExecutedAt),
		}
	}
	return out, nil
}

// GetBacktestAssetSummary 返回全站历史回测任务、模拟事件与决策缓存汇总。
func (s *Store) GetBacktestAssetSummary(ctx context.Context) (BacktestAssetSummary, error) {
	r, err := s.Queries(ctx).GetBacktestAssetSummary(ctx)
	if err != nil {
		return BacktestAssetSummary{}, fmt.Errorf("get backtest asset summary: %w", err)
	}
	return BacktestAssetSummary{
		TotalJobs:               r.TotalJobs,
		RunningJobs:             r.RunningJobs,
		QueuedJobs:              r.QueuedJobs,
		CompletedJobs:           r.CompletedJobs,
		FailedJobs:              r.FailedJobs,
		CancelledJobs:           r.CancelledJobs,
		TotalJobEvents:          r.TotalJobEvents,
		TotalPromptCacheEntries: r.TotalPromptCacheEntries,
	}, nil
}

// ListAdminBacktestJobs 分页查询全站历史回测队列与资产明细。
func (s *Store) ListAdminBacktestJobs(ctx context.Context, statusFilter, networkFilter, query string, limit, offset int32) ([]AdminBacktestJobRecord, int64, error) {
	q := s.Queries(ctx)
	rows, err := q.ListAdminBacktestJobs(ctx, sqlcdb.ListAdminBacktestJobsParams{
		StatusFilter:  statusFilter,
		NetworkFilter: networkFilter,
		Query:         query,
		RowOffset:     offset,
		RowLimit:      limit,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("list admin backtest jobs: %w", err)
	}
	total, err := q.CountAdminBacktestJobs(ctx, sqlcdb.CountAdminBacktestJobsParams{
		StatusFilter:  statusFilter,
		NetworkFilter: networkFilter,
		Query:         query,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("count admin backtest jobs: %w", err)
	}
	out := make([]AdminBacktestJobRecord, len(rows))
	for i, r := range rows {
		out[i] = AdminBacktestJobRecord{
			ID:              uuidPtrToString(r.ID),
			UserID:          r.UserID,
			UserWallet:      r.UserWallet,
			Name:            r.Name,
			Network:         r.Network,
			DatasetSplit:    r.DatasetSplit,
			Status:          r.Status,
			WindowStartMs:   r.WindowStartMs,
			WindowEndMs:     r.WindowEndMs,
			ProgressPct:     r.ProgressPct,
			ProcessedEvents: r.ProcessedEvents,
			TotalEventsEst:  int8ToPtr(r.TotalEventsEst),
			OwnerInstanceID: textToString(r.OwnerInstanceID),
			ConfigSnapshot:  cloneBytes(r.ConfigSnapshot),
			SummaryMetrics:  cloneBytes(r.SummaryMetrics),
			ErrorMessage:    textToString(r.ErrorMessage),
			StartedAt:       timeToPtr(r.StartedAt),
			CompletedAt:     timeToPtr(r.CompletedAt),
			CreatedAt:       timeToTime(r.CreatedAt),
			UpdatedAt:       timeToTime(r.UpdatedAt),
		}
	}
	return out, total, nil
}
