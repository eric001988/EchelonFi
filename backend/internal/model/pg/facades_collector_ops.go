package pg

import (
	"context"
	"fmt"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
	"github.com/shopspring/decimal"
)

// CollectorShardLease 为 collector.shard_leases 的纯 Go 领域模型。
type CollectorShardLease struct {
	ShardID        string
	ServiceName    string
	ShardIndex     int32
	ShardCount     int32
	Network        string
	Owner          string
	DrainingOwner  string
	StandbyOwner   string
	FenceToken     int64
	HandoverAt     *time.Time
	LeaseExpiresAt *time.Time
	AssignedCoins  int32
	UpdatedAt      time.Time
}

// CollectorSyncWatermark 为 collector.sync_watermarks 的纯 Go 领域模型。
type CollectorSyncWatermark struct {
	ID                    string
	TaskType              string
	Network               string
	ScopeKey              string
	LastSyncedTimeMs      *int64
	EarliestCoveredTimeMs *int64
	LastCursor            string
	Status                string
	ConsecutiveFailures   int32
	RecordsSyncedTotal    int64
	IsTruncated           bool
	ReachedGenesis        bool
	NextRetryAt           *time.Time
	TargetEarliestMs      *int64
	LastRunStartedAt      *time.Time
	LastRunFinishedAt     *time.Time
	LastError             string
	MetaJSON              []byte
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

// CollectorUniverseCoin 为 collector.slice_universe_coins 的纯 Go 领域模型。
type CollectorUniverseCoin struct {
	Network         string
	Coin            string
	Tier            string
	AssetClass      string
	Dex             string
	MarketType      string
	IsActive        bool
	IsDelisted      bool
	DayNtlVlmUsd    decimal.Decimal
	OpenInterestUsd decimal.Decimal
	MaxLeverage     *int32
	SzDecimals      *int32
	AddedAt         time.Time
	UpdatedAt       time.Time
}

// CollectorIntelSource 为 collector.intel_source_registry 的纯 Go 领域模型。
type CollectorIntelSource struct {
	SourceKey           string
	Name                string
	SourceCategory      string
	Lang                string
	SourceURL           string
	PollIntervalSec     int32
	PubLagMs            int64
	Enabled             bool
	LastSuccessAt       *time.Time
	LastErrorAt         *time.Time
	LastError           string
	ConsecutiveFailures int32
	TotalItemsSynced    int64
	MetaJSON            []byte
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// CollectorIntelCategory 为 collector.intel_category_taxonomy 的纯 Go 领域模型。
type CollectorIntelCategory struct {
	EventCategory      string
	NameZh             string
	NameEn             string
	Description        string
	DefaultImpactScope string
	DefaultPubLagMs    int64
	RiskWeight         decimal.Decimal
	DefaultSeverity    int32
	IsActive           bool
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// CollectorIntelAssetAlias 为 collector.intel_asset_aliases 的纯 Go 领域模型。
type CollectorIntelAssetAlias struct {
	Network         string
	AliasNormalized string
	AliasRaw        string
	AssetSymbol     string
	AssetClass      string
	Lang            string
	MatchMode       string
	Priority        int32
	Source          string
	IsActive        bool
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// OpsMsgOutbox 为 ops.msg_outbox 的纯 Go 领域模型。
type OpsMsgOutbox struct {
	EventID           string
	StreamName        string
	Subject           string
	ContractDigest    string
	SchemaFingerprint string
	ContentType       string
	HeadersJSON       []byte
	PayloadPB         []byte
	Status            string
	Attempts          int32
	NextRetryAt       time.Time
	LockedBy          string
	LockedAt          *time.Time
	SentAt            *time.Time
	LastError         string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// OpsAsyncTask 为 ops.async_tasks 的纯 Go 领域模型。
type OpsAsyncTask struct {
	TaskID             string
	Scope              string
	UserID             string
	IdempotencyKey     string
	PayloadSha256      string
	Status             string
	ProgressPct        int16
	ProgressMessage    string
	RequestSummaryJSON []byte
	ResultSummaryJSON  []byte
	ErrorCode          string
	ErrorMessage       string
	ConfigDigest       string
	ContractDigest     string
	OwnerInstanceID    string
	LeaseExpiresAt     *time.Time
	CancelRequestedAt  *time.Time
	TraceID            string
	Attempts           int32
	StartedAt          *time.Time
	CompletedAt        *time.Time
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// OpsRuntimeConfig 为 ops.runtime_configs 的纯 Go 领域模型。
type OpsRuntimeConfig struct {
	ID                 string
	Namespace          string
	ConfigDigest       string
	ApplyMode          string
	ValueJSON          []byte
	IsActive           bool
	Status             string
	Description        string
	ApprovedProposalID string
	UpdatedBy          string
	Reason             string
	ActivatedAt        *time.Time
	CreatedAt          time.Time
}

// OpsAlertEvent 为 ops.alert_events 的纯 Go 领域模型。
type OpsAlertEvent struct {
	ID              string
	DedupKey        string
	Severity        string
	SourceService   string
	Category        string
	Title           string
	Summary         string
	LabelsJSON      []byte
	Status          string
	OccurrenceCount int32
	SuppressedCount int32
	LastNotifiedAt  *time.Time
	AcknowledgedBy  string
	AcknowledgedAt  *time.Time
	ResolvedAt      *time.Time
	FirstSeenAt     time.Time
	LastSeenAt      time.Time
}

// OpsDeadLetterEvent 为 ops.dead_letter_events 的纯 Go 领域模型。
type OpsDeadLetterEvent struct {
	ID                string
	EventID           string
	OriginalStream    string
	OriginalSubject   string
	ConsumerName      string
	ContractDigest    string
	SchemaFingerprint string
	FailureReason     string
	DeliverCount      int32
	HeadersJSON       []byte
	PayloadPB         []byte
	Status            string
	ReplayedBy        string
	ReplayedAt        *time.Time
	ResolutionNote    string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// OpsArchiveManifest 为 ops.archive_manifests 的纯 Go 领域模型。
type OpsArchiveManifest struct {
	ID                 string
	ChDatabase         string
	TableName          string
	PartitionKey       string
	HivePath           string
	FileSha256         string
	FileBytes          int64
	RowCountSource     int64
	RowCountParquet    int64
	MinEventTimeMs     *int64
	MaxEventTimeMs     *int64
	CompressionCodec   string
	CompressionLevel   int32
	ChPartitionDropped bool
	DroppedAt          *time.Time
	VerifiedAt         time.Time
}

// OpsChArchiveOutbox 为 ops.ch_archive_outbox 的纯 Go 领域模型。
type OpsChArchiveOutbox struct {
	ID              string
	ChDatabase      string
	TableName       string
	PartitionKey    string
	TargetURI       string
	Compression     string
	Status          string
	ExpectedRows    *int64
	ArchivedRows    *int64
	FileBytes       *int64
	ChecksumSha256  string
	AttemptCount    int32
	OwnerInstanceID string
	LeaseExpiresAt  *time.Time
	NextRetryAt     time.Time
	LastError       string
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// ClaimShardLeaseParams 抢占分片租约参数。
type ClaimShardLeaseParams struct {
	ShardID     string
	ServiceName string
	ShardIndex  int32
	ShardCount  int32
	Network     string
	Owner       string
	LeaseSecs   int32
}

// RenewShardLeaseParams 续期分片租约参数。
type RenewShardLeaseParams struct {
	ShardID       string
	Owner         string
	FenceToken    int64
	LeaseSecs     int32
	AssignedCoins int32
}

// AdvanceSyncWatermarkParams 单调推进采集水位参数。
type AdvanceSyncWatermarkParams struct {
	TaskType              string
	Network               string
	ScopeKey              string
	LastSyncedTimeMs      *int64
	EarliestCoveredTimeMs *int64
	RecordsSyncedDelta    int64
	IsTruncated           bool
	ReachedGenesis        bool
}

// UpsertUniverseCoinParams 更新采集币种宇宙参数。
type UpsertUniverseCoinParams struct {
	Network         string
	Coin            string
	Tier            string
	AssetClass      string
	Dex             string
	MarketType      string
	IsActive        bool
	IsDelisted      bool
	DayNtlVlmUsd    decimal.Decimal
	OpenInterestUsd decimal.Decimal
	MaxLeverage     *int32
	SzDecimals      *int32
}

// UpdateIntelSourceHealthParams 更新情报源健康状态参数。
type UpdateIntelSourceHealthParams struct {
	SourceKey       string
	Succeeded       bool
	SyncedItemDelta int64
	LastError       string
}

// InsertMsgOutboxParams 写入事件发件箱参数。
type InsertMsgOutboxParams struct {
	EventID           string
	StreamName        string
	Subject           string
	ContractDigest    string
	SchemaFingerprint string
	ContentType       string
	HeadersJSON       []byte
	PayloadPB         []byte
}

// InsertAsyncTaskParams 写入异步任务参数。
type InsertAsyncTaskParams struct {
	TaskID             string
	Scope              string
	UserID             string
	IdempotencyKey     string
	PayloadSha256      string
	RequestSummaryJSON []byte
	ConfigDigest       string
	ContractDigest     string
	TraceID            string
}

// UpdateAsyncTaskTerminalParams 更新异步任务终态参数。
type UpdateAsyncTaskTerminalParams struct {
	TaskID            string
	Status            string
	ResultSummaryJSON []byte
	ErrorCode         *string
	ErrorMessage      *string
}

// InsertRuntimeConfigParams 写入运行配置快照参数。
type InsertRuntimeConfigParams struct {
	Namespace          string
	ConfigDigest       string
	ApplyMode          string
	ValueJSON          []byte
	IsActive           bool
	Status             string
	Description        string
	ApprovedProposalID string
	UpdatedBy          string
	Reason             string
}

// UpsertAlertEventParams 写入告警事件参数。
type UpsertAlertEventParams struct {
	DedupKey      string
	Severity      string
	SourceService string
	Category      string
	Title         string
	Summary       string
	LabelsJSON    []byte
}

// InsertDeadLetterEventParams 写入死信事件参数。
type InsertDeadLetterEventParams struct {
	EventID           string
	OriginalStream    string
	OriginalSubject   string
	ConsumerName      string
	ContractDigest    string
	SchemaFingerprint string
	FailureReason     string
	DeliverCount      int32
	HeadersJSON       []byte
	PayloadPB         []byte
}

// InsertArchiveManifestParams 写入冷归档清单参数。
type InsertArchiveManifestParams struct {
	ChDatabase       string
	TableName        string
	PartitionKey     string
	HivePath         string
	FileSha256       string
	FileBytes        int64
	RowCountSource   int64
	RowCountParquet  int64
	MinEventTimeMs   *int64
	MaxEventTimeMs   *int64
	CompressionCodec string
	CompressionLevel int32
}

// InsertChArchiveOutboxParams 写入 ClickHouse 归档发件箱参数。
type InsertChArchiveOutboxParams struct {
	ChDatabase   string
	TableName    string
	PartitionKey string
	TargetURI    string
	Compression  string
	ExpectedRows *int64
}

// UpdateChArchiveOutboxStatusParams 更新 ClickHouse 归档发件箱状态参数。
type UpdateChArchiveOutboxStatusParams struct {
	ID             string
	Status         string
	ArchivedRows   *int64
	FileBytes      *int64
	ChecksumSha256 *string
	LastError      string
}

// ClaimShardLease 抢占或接管分片租约（自动感知 txCtx）。
func (s *Store) ClaimShardLease(ctx context.Context, arg ClaimShardLeaseParams) (CollectorShardLease, error) {
	row, err := s.Queries(ctx).ClaimShardLease(ctx, sqlcdb.ClaimShardLeaseParams{
		ShardID:     arg.ShardID,
		ServiceName: arg.ServiceName,
		ShardIndex:  arg.ShardIndex,
		ShardCount:  arg.ShardCount,
		Network:     arg.Network,
		Owner:       OptionalText(arg.Owner),
		Column7:     arg.LeaseSecs,
	})
	if err != nil {
		return CollectorShardLease{}, fmt.Errorf("claim shard lease: %w", err)
	}
	return toCollectorShardLease(row), nil
}

// RenewShardLease 续期当前持有者的分片租约（自动感知 txCtx）。
func (s *Store) RenewShardLease(ctx context.Context, arg RenewShardLeaseParams) (CollectorShardLease, error) {
	row, err := s.Queries(ctx).RenewShardLease(ctx, sqlcdb.RenewShardLeaseParams{
		ShardID:       arg.ShardID,
		Owner:         OptionalText(arg.Owner),
		FenceToken:    arg.FenceToken,
		Column4:       arg.LeaseSecs,
		AssignedCoins: arg.AssignedCoins,
	})
	if err != nil {
		return CollectorShardLease{}, fmt.Errorf("renew shard lease: %w", err)
	}
	return toCollectorShardLease(row), nil
}

// ClearShardDrainingOwner 清除分片排空中的旧持有者（自动感知 txCtx）。
func (s *Store) ClearShardDrainingOwner(ctx context.Context, shardID, drainingOwner string) error {
	if err := s.Queries(ctx).ClearShardDrainingOwner(ctx, sqlcdb.ClearShardDrainingOwnerParams{
		ShardID:       shardID,
		DrainingOwner: OptionalText(drainingOwner),
	}); err != nil {
		return fmt.Errorf("clear shard draining owner: %w", err)
	}
	return nil
}

// CountActiveShardHandovers 统计最近 15s 处于交接中的分片数量（自动感知 txCtx）。
func (s *Store) CountActiveShardHandovers(ctx context.Context, serviceName string) (int64, error) {
	cnt, err := s.Queries(ctx).CountActiveShardHandovers(ctx, serviceName)
	if err != nil {
		return 0, fmt.Errorf("count active shard handovers: %w", err)
	}
	return cnt, nil
}

// AdvanceSyncWatermarkMonotonic 单调推进同步水位并累加条数（自动感知 txCtx）。
func (s *Store) AdvanceSyncWatermarkMonotonic(ctx context.Context, arg AdvanceSyncWatermarkParams) (CollectorSyncWatermark, error) {
	row, err := s.Queries(ctx).AdvanceSyncWatermarkMonotonic(ctx, sqlcdb.AdvanceSyncWatermarkMonotonicParams{
		TaskType:              arg.TaskType,
		Network:               arg.Network,
		ScopeKey:              arg.ScopeKey,
		LastSyncedTimeMs:      int8FromPtr(arg.LastSyncedTimeMs),
		RecordsSyncedTotal:    arg.RecordsSyncedDelta,
		EarliestCoveredTimeMs: int8FromPtr(arg.EarliestCoveredTimeMs),
		Column6:               arg.IsTruncated,
		Column7:               arg.ReachedGenesis,
	})
	if err != nil {
		return CollectorSyncWatermark{}, fmt.Errorf("advance sync watermark: %w", err)
	}
	return toCollectorSyncWatermark(row), nil
}

// GetSyncWatermark 读取指定任务水位记录（自动感知 txCtx）。
func (s *Store) GetSyncWatermark(ctx context.Context, taskType, network, scopeKey string) (CollectorSyncWatermark, error) {
	row, err := s.Queries(ctx).GetSyncWatermark(ctx, sqlcdb.GetSyncWatermarkParams{
		TaskType: taskType,
		Network:  network,
		ScopeKey: scopeKey,
	})
	if err != nil {
		return CollectorSyncWatermark{}, fmt.Errorf("get sync watermark: %w", err)
	}
	return toCollectorSyncWatermark(row), nil
}

// ListSyncWatermarks 分页查询采集器同步水位（自动感知 txCtx）。
func (s *Store) ListSyncWatermarks(ctx context.Context, taskType, network, status string, limit, offset int32) ([]CollectorSyncWatermark, error) {
	rows, err := s.Queries(ctx).ListSyncWatermarks(ctx, sqlcdb.ListSyncWatermarksParams{
		Column1: taskType,
		Column2: network,
		Column3: status,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list sync watermarks: %w", err)
	}
	out := make([]CollectorSyncWatermark, len(rows))
	for i := range rows {
		out[i] = toCollectorSyncWatermark(rows[i])
	}
	return out, nil
}

// MarkSyncWatermarkFailed 标记同步水位失败并递增失败计数（自动感知 txCtx）。
func (s *Store) MarkSyncWatermarkFailed(ctx context.Context, taskType, network, scopeKey, lastError string) error {
	if err := s.Queries(ctx).MarkSyncWatermarkFailed(ctx, sqlcdb.MarkSyncWatermarkFailedParams{
		TaskType:  taskType,
		Network:   network,
		ScopeKey:  scopeKey,
		LastError: OptionalText(lastError),
	}); err != nil {
		return fmt.Errorf("mark sync watermark failed: %w", err)
	}
	return nil
}

// UpsertUniverseCoin 写入或更新采集币种元数据（自动感知 txCtx）。
func (s *Store) UpsertUniverseCoin(ctx context.Context, arg UpsertUniverseCoinParams) (CollectorUniverseCoin, error) {
	row, err := s.Queries(ctx).UpsertUniverseCoin(ctx, sqlcdb.UpsertUniverseCoinParams{
		Network:         arg.Network,
		Coin:            arg.Coin,
		Tier:            arg.Tier,
		AssetClass:      arg.AssetClass,
		Dex:             arg.Dex,
		MarketType:      arg.MarketType,
		IsActive:        arg.IsActive,
		IsDelisted:      arg.IsDelisted,
		DayNtlVlmUsd:    arg.DayNtlVlmUsd,
		OpenInterestUsd: arg.OpenInterestUsd,
		MaxLeverage:     int4FromPtr(arg.MaxLeverage),
		SzDecimals:      int4FromPtr(arg.SzDecimals),
	})
	if err != nil {
		return CollectorUniverseCoin{}, fmt.Errorf("upsert universe coin: %w", err)
	}
	return toCollectorUniverseCoin(row), nil
}

// ListActiveUniverseCoins 列出指定网络下活跃且未下架的币种列表（自动感知 txCtx）。
func (s *Store) ListActiveUniverseCoins(ctx context.Context, network string) ([]CollectorUniverseCoin, error) {
	rows, err := s.Queries(ctx).ListActiveUniverseCoins(ctx, network)
	if err != nil {
		return nil, fmt.Errorf("list active universe coins: %w", err)
	}
	out := make([]CollectorUniverseCoin, len(rows))
	for i := range rows {
		out[i] = toCollectorUniverseCoin(rows[i])
	}
	return out, nil
}

// ListIntelSources 列出全部注册情报源（自动感知 txCtx）。
func (s *Store) ListIntelSources(ctx context.Context) ([]CollectorIntelSource, error) {
	rows, err := s.Queries(ctx).ListIntelSources(ctx)
	if err != nil {
		return nil, fmt.Errorf("list intel sources: %w", err)
	}
	out := make([]CollectorIntelSource, len(rows))
	for i := range rows {
		out[i] = toCollectorIntelSource(rows[i])
	}
	return out, nil
}

// UpdateIntelSourceHealth 更新情报源健康度与累计同步计数（自动感知 txCtx）。
func (s *Store) UpdateIntelSourceHealth(ctx context.Context, arg UpdateIntelSourceHealthParams) error {
	if err := s.Queries(ctx).UpdateIntelSourceHealth(ctx, sqlcdb.UpdateIntelSourceHealthParams{
		SourceKey:        arg.SourceKey,
		Column2:          arg.Succeeded,
		TotalItemsSynced: arg.SyncedItemDelta,
		LastError:        OptionalText(arg.LastError),
	}); err != nil {
		return fmt.Errorf("update intel source health: %w", err)
	}
	return nil
}

// ListActiveIntelCategories 列出启用中的情报事件分类字典（自动感知 txCtx）。
func (s *Store) ListActiveIntelCategories(ctx context.Context) ([]CollectorIntelCategory, error) {
	rows, err := s.Queries(ctx).ListActiveIntelCategories(ctx)
	if err != nil {
		return nil, fmt.Errorf("list active intel categories: %w", err)
	}
	out := make([]CollectorIntelCategory, len(rows))
	for i := range rows {
		out[i] = CollectorIntelCategory{
			EventCategory:      rows[i].EventCategory,
			NameZh:             rows[i].NameZh,
			NameEn:             rows[i].NameEn,
			Description:        rows[i].Description,
			DefaultImpactScope: rows[i].DefaultImpactScope,
			DefaultPubLagMs:    rows[i].DefaultPubLagMs,
			RiskWeight:         rows[i].RiskWeight,
			DefaultSeverity:    rows[i].DefaultSeverity,
			IsActive:           rows[i].IsActive,
			CreatedAt:          timeToTime(rows[i].CreatedAt),
			UpdatedAt:          timeToTime(rows[i].UpdatedAt),
		}
	}
	return out, nil
}

// ListActiveIntelAssetAliases 列出指定网络下启用的资产别名字典（自动感知 txCtx）。
func (s *Store) ListActiveIntelAssetAliases(ctx context.Context, network string) ([]CollectorIntelAssetAlias, error) {
	rows, err := s.Queries(ctx).ListActiveIntelAssetAliases(ctx, network)
	if err != nil {
		return nil, fmt.Errorf("list active intel asset aliases: %w", err)
	}
	out := make([]CollectorIntelAssetAlias, len(rows))
	for i := range rows {
		out[i] = CollectorIntelAssetAlias{
			Network:         rows[i].Network,
			AliasNormalized: rows[i].AliasNormalized,
			AliasRaw:        rows[i].AliasRaw,
			AssetSymbol:     rows[i].AssetSymbol,
			AssetClass:      rows[i].AssetClass,
			Lang:            rows[i].Lang,
			MatchMode:       rows[i].MatchMode,
			Priority:        rows[i].Priority,
			Source:          rows[i].Source,
			IsActive:        rows[i].IsActive,
			CreatedAt:       timeToTime(rows[i].CreatedAt),
			UpdatedAt:       timeToTime(rows[i].UpdatedAt),
		}
	}
	return out, nil
}

// InsertMsgOutbox 幂等写入事件发件箱（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertMsgOutbox(ctx context.Context, arg InsertMsgOutboxParams) (OpsMsgOutbox, error) {
	eid, err := parseRequiredUUID("event_id", arg.EventID)
	if err != nil {
		return OpsMsgOutbox{}, err
	}
	row, err := s.Queries(ctx).InsertMsgOutbox(ctx, sqlcdb.InsertMsgOutboxParams{
		EventID:           eid,
		StreamName:        arg.StreamName,
		Subject:           arg.Subject,
		ContractDigest:    arg.ContractDigest,
		SchemaFingerprint: arg.SchemaFingerprint,
		ContentType:       arg.ContentType,
		HeadersJson:       normalizeJSON(arg.HeadersJSON, "{}"),
		PayloadPb:         arg.PayloadPB,
	})
	if err != nil {
		return OpsMsgOutbox{}, fmt.Errorf("insert msg outbox: %w", err)
	}
	return toOpsMsgOutbox(row), nil
}

// ClaimMsgOutboxBatch 按契约摘要白名单批量抢占待发送发件箱事件（自动感知 txCtx）。
func (s *Store) ClaimMsgOutboxBatch(ctx context.Context, lockedBy string, contractDigests []string, limit int32) ([]OpsMsgOutbox, error) {
	rows, err := s.Queries(ctx).ClaimMsgOutboxBatch(ctx, sqlcdb.ClaimMsgOutboxBatchParams{
		LockedBy: OptionalText(lockedBy),
		Column2:  contractDigests,
		Limit:    limit,
	})
	if err != nil {
		return nil, fmt.Errorf("claim msg outbox batch: %w", err)
	}
	out := make([]OpsMsgOutbox, len(rows))
	for i := range rows {
		out[i] = toOpsMsgOutbox(rows[i])
	}
	return out, nil
}

// MarkMsgOutboxSent 将发件箱记录标记为已发送（自动感知 txCtx）。
func (s *Store) MarkMsgOutboxSent(ctx context.Context, eventID string) error {
	eid, err := parseRequiredUUID("event_id", eventID)
	if err != nil {
		return err
	}
	if err := s.Queries(ctx).MarkMsgOutboxSent(ctx, eid); err != nil {
		return fmt.Errorf("mark msg outbox sent: %w", err)
	}
	return nil
}

// MarkMsgOutboxRetry 将发件箱记录退回 pending 并设置下次重试延迟（自动感知 txCtx）。
func (s *Store) MarkMsgOutboxRetry(ctx context.Context, eventID string, retryAfterSecs int32, lastError string) error {
	eid, err := parseRequiredUUID("event_id", eventID)
	if err != nil {
		return err
	}
	if err := s.Queries(ctx).MarkMsgOutboxRetry(ctx, sqlcdb.MarkMsgOutboxRetryParams{
		EventID:   eid,
		Column2:   retryAfterSecs,
		LastError: OptionalText(lastError),
	}); err != nil {
		return fmt.Errorf("mark msg outbox retry: %w", err)
	}
	return nil
}

// MarkMsgOutboxDead 将发件箱记录标记为死信 dead（自动感知 txCtx）。
func (s *Store) MarkMsgOutboxDead(ctx context.Context, eventID, lastError string) error {
	eid, err := parseRequiredUUID("event_id", eventID)
	if err != nil {
		return err
	}
	if err := s.Queries(ctx).MarkMsgOutboxDead(ctx, sqlcdb.MarkMsgOutboxDeadParams{
		EventID:   eid,
		LastError: OptionalText(lastError),
	}); err != nil {
		return fmt.Errorf("mark msg outbox dead: %w", err)
	}
	return nil
}

// InsertAsyncTask 幂等创建异步任务（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertAsyncTask(ctx context.Context, arg InsertAsyncTaskParams) (OpsAsyncTask, error) {
	tid, err := parseRequiredUUID("task_id", arg.TaskID)
	if err != nil {
		return OpsAsyncTask{}, err
	}
	uid, err := parseOptionalUUID("user_id", arg.UserID)
	if err != nil {
		return OpsAsyncTask{}, err
	}
	row, err := s.Queries(ctx).InsertAsyncTask(ctx, sqlcdb.InsertAsyncTaskParams{
		TaskID:             tid,
		Scope:              arg.Scope,
		IdempotencyKey:     arg.IdempotencyKey,
		PayloadSha256:      arg.PayloadSha256,
		RequestSummaryJson: normalizeJSON(arg.RequestSummaryJSON, "{}"),
		ContractDigest:     arg.ContractDigest,
		UserID:             uid,
		ConfigDigest:       OptionalText(arg.ConfigDigest),
		TraceID:            OptionalText(arg.TraceID),
	})
	if err != nil {
		return OpsAsyncTask{}, fmt.Errorf("insert async task: %w", err)
	}
	return toOpsAsyncTask(row), nil
}

// GetAsyncTaskByID 按 ID 获取异步任务（自动感知 txCtx）。
func (s *Store) GetAsyncTaskByID(ctx context.Context, taskID string) (OpsAsyncTask, error) {
	tid, err := parseRequiredUUID("task_id", taskID)
	if err != nil {
		return OpsAsyncTask{}, err
	}
	row, err := s.Queries(ctx).GetAsyncTaskByID(ctx, tid)
	if err != nil {
		return OpsAsyncTask{}, fmt.Errorf("get async task by id: %w", err)
	}
	return toOpsAsyncTask(row), nil
}

// GetSystemAsyncTaskByIdempotency 按幂等键查询系统级异步任务（自动感知 txCtx）。
func (s *Store) GetSystemAsyncTaskByIdempotency(ctx context.Context, scope, idempotencyKey string) (OpsAsyncTask, error) {
	row, err := s.Queries(ctx).GetSystemAsyncTaskByIdempotency(ctx, sqlcdb.GetSystemAsyncTaskByIdempotencyParams{
		Scope:          scope,
		IdempotencyKey: idempotencyKey,
	})
	if err != nil {
		return OpsAsyncTask{}, fmt.Errorf("get system async task by idempotency: %w", err)
	}
	return toOpsAsyncTask(row), nil
}

// GetUserAsyncTaskByIdempotency 按用户和幂等键查询异步任务（自动感知 txCtx）。
func (s *Store) GetUserAsyncTaskByIdempotency(ctx context.Context, scope, userID, idempotencyKey string) (OpsAsyncTask, error) {
	uid, err := parseRequiredUUID("user_id", userID)
	if err != nil {
		return OpsAsyncTask{}, err
	}
	row, err := s.Queries(ctx).GetUserAsyncTaskByIdempotency(ctx, sqlcdb.GetUserAsyncTaskByIdempotencyParams{
		Scope:          scope,
		UserID:         uid,
		IdempotencyKey: idempotencyKey,
	})
	if err != nil {
		return OpsAsyncTask{}, fmt.Errorf("get user async task by idempotency: %w", err)
	}
	return toOpsAsyncTask(row), nil
}

// ListAsyncTasks 按可选 scope 与 status 分页列出异步任务（自动感知 txCtx）。
func (s *Store) ListAsyncTasks(ctx context.Context, scope, status string, limit, offset int32) ([]OpsAsyncTask, error) {
	return s.ListAsyncTasksFiltered(ctx, scope, status, "", limit, offset)
}

// ListAsyncTasksFiltered 按可选 scope、status 与 user_id 分页列出异步任务（自动感知 txCtx）。
func (s *Store) ListAsyncTasksFiltered(ctx context.Context, scope, status, userID string, limit, offset int32) ([]OpsAsyncTask, error) {
	rows, err := s.Queries(ctx).ListAsyncTasks(ctx, sqlcdb.ListAsyncTasksParams{
		Column1: scope,
		Column2: status,
		Column3: userID,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list async tasks: %w", err)
	}
	out := make([]OpsAsyncTask, len(rows))
	for i := range rows {
		out[i] = toOpsAsyncTask(rows[i])
	}
	return out, nil
}

// CountAsyncTasks 统计匹配过滤条件的异步任务总数（自动感知 txCtx）。
func (s *Store) CountAsyncTasks(ctx context.Context, scope, status, userID string) (int64, error) {
	n, err := s.Queries(ctx).CountAsyncTasks(ctx, sqlcdb.CountAsyncTasksParams{
		Column1: scope,
		Column2: status,
		Column3: userID,
	})
	if err != nil {
		return 0, fmt.Errorf("count async tasks: %w", err)
	}
	return n, nil
}

// UpdateAsyncTaskProgress 更新异步任务运行进度（自动感知 txCtx）。
func (s *Store) UpdateAsyncTaskProgress(ctx context.Context, taskID string, progressPct int16, message string) (OpsAsyncTask, error) {
	tid, err := parseRequiredUUID("task_id", taskID)
	if err != nil {
		return OpsAsyncTask{}, err
	}
	row, err := s.Queries(ctx).UpdateAsyncTaskProgress(ctx, sqlcdb.UpdateAsyncTaskProgressParams{
		TaskID:          tid,
		ProgressPct:     progressPct,
		ProgressMessage: message,
	})
	if err != nil {
		return OpsAsyncTask{}, fmt.Errorf("update async task progress: %w", err)
	}
	return toOpsAsyncTask(row), nil
}

// UpdateAsyncTaskTerminal 更新异步任务终态（自动感知 txCtx）。
func (s *Store) UpdateAsyncTaskTerminal(ctx context.Context, arg UpdateAsyncTaskTerminalParams) (OpsAsyncTask, error) {
	tid, err := parseRequiredUUID("task_id", arg.TaskID)
	if err != nil {
		return OpsAsyncTask{}, err
	}
	row, err := s.Queries(ctx).UpdateAsyncTaskTerminal(ctx, sqlcdb.UpdateAsyncTaskTerminalParams{
		TaskID:            tid,
		Status:            arg.Status,
		ResultSummaryJson: arg.ResultSummaryJSON,
		ErrorCode:         textFromPtr(arg.ErrorCode),
		ErrorMessage:      textFromPtr(arg.ErrorMessage),
	})
	if err != nil {
		return OpsAsyncTask{}, fmt.Errorf("update async task terminal: %w", err)
	}
	return toOpsAsyncTask(row), nil
}

// InsertRuntimeConfig 幂等插入运行时配置摘要记录（自动感知 txCtx）。
func (s *Store) InsertRuntimeConfig(ctx context.Context, arg InsertRuntimeConfigParams) (OpsRuntimeConfig, error) {
	propID, err := parseOptionalUUID("approved_proposal_id", arg.ApprovedProposalID)
	if err != nil {
		return OpsRuntimeConfig{}, err
	}
	row, err := s.Queries(ctx).InsertRuntimeConfig(ctx, sqlcdb.InsertRuntimeConfigParams{
		Namespace:          arg.Namespace,
		ConfigDigest:       arg.ConfigDigest,
		ApplyMode:          arg.ApplyMode,
		ValueJson:          normalizeJSON(arg.ValueJSON, "{}"),
		IsActive:           arg.IsActive,
		Status:             arg.Status,
		Description:        arg.Description,
		UpdatedBy:          arg.UpdatedBy,
		Reason:             arg.Reason,
		ApprovedProposalID: propID,
	})
	if err != nil {
		return OpsRuntimeConfig{}, fmt.Errorf("insert runtime config: %w", err)
	}
	return toOpsRuntimeConfig(row), nil
}

// GetActiveRuntimeConfig 获取命名空间当前激活的运行时配置（自动感知 txCtx）。
func (s *Store) GetActiveRuntimeConfig(ctx context.Context, namespace string) (OpsRuntimeConfig, error) {
	row, err := s.Queries(ctx).GetActiveRuntimeConfig(ctx, namespace)
	if err != nil {
		return OpsRuntimeConfig{}, fmt.Errorf("get active runtime config: %w", err)
	}
	return toOpsRuntimeConfig(row), nil
}

// GetRuntimeConfigByDigest 按命名空间和内容摘要查询运行配置（自动感知 txCtx）。
func (s *Store) GetRuntimeConfigByDigest(ctx context.Context, namespace, configDigest string) (OpsRuntimeConfig, error) {
	row, err := s.Queries(ctx).GetRuntimeConfigByDigest(ctx, sqlcdb.GetRuntimeConfigByDigestParams{
		Namespace:    namespace,
		ConfigDigest: configDigest,
	})
	if err != nil {
		return OpsRuntimeConfig{}, fmt.Errorf("get runtime config by digest: %w", err)
	}
	return toOpsRuntimeConfig(row), nil
}

// ListRuntimeConfigs 分页列出运行时配置历史（自动感知 txCtx）。
func (s *Store) ListRuntimeConfigs(ctx context.Context, namespace string, limit, offset int32) ([]OpsRuntimeConfig, error) {
	return s.ListRuntimeConfigsFiltered(ctx, namespace, false, limit, offset)
}

// ListRuntimeConfigsFiltered 按可选 namespace 与 activeOnly 分页列出运行时配置（自动感知 txCtx）。
func (s *Store) ListRuntimeConfigsFiltered(ctx context.Context, namespace string, activeOnly bool, limit, offset int32) ([]OpsRuntimeConfig, error) {
	rows, err := s.Queries(ctx).ListRuntimeConfigs(ctx, sqlcdb.ListRuntimeConfigsParams{
		Column1: namespace,
		Column2: activeOnly,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list runtime configs: %w", err)
	}
	out := make([]OpsRuntimeConfig, len(rows))
	for i := range rows {
		out[i] = toOpsRuntimeConfig(rows[i])
	}
	return out, nil
}

// CountRuntimeConfigs 统计匹配过滤条件的运行时配置总数（自动感知 txCtx）。
func (s *Store) CountRuntimeConfigs(ctx context.Context, namespace string, activeOnly bool) (int64, error) {
	n, err := s.Queries(ctx).CountRuntimeConfigs(ctx, sqlcdb.CountRuntimeConfigsParams{
		Column1: namespace,
		Column2: activeOnly,
	})
	if err != nil {
		return 0, fmt.Errorf("count runtime configs: %w", err)
	}
	return n, nil
}

// RetireActiveHotRuntimeConfig 退役命名空间当前热重载激活配置（自动感知 txCtx）。
func (s *Store) RetireActiveHotRuntimeConfig(ctx context.Context, namespace string) error {
	if err := s.Queries(ctx).RetireActiveHotRuntimeConfig(ctx, namespace); err != nil {
		return fmt.Errorf("retire active hot runtime config: %w", err)
	}
	return nil
}

// ActivateHotRuntimeConfig 激活指定摘要的热重载配置（自动感知 txCtx）。
func (s *Store) ActivateHotRuntimeConfig(ctx context.Context, namespace, configDigest string) (OpsRuntimeConfig, error) {
	row, err := s.Queries(ctx).ActivateHotRuntimeConfig(ctx, sqlcdb.ActivateHotRuntimeConfigParams{
		Namespace:    namespace,
		ConfigDigest: configDigest,
	})
	if err != nil {
		return OpsRuntimeConfig{}, fmt.Errorf("activate hot runtime config: %w", err)
	}
	return toOpsRuntimeConfig(row), nil
}

// UpsertAlertEvent 插入新告警事件（自动感知 txCtx）。
func (s *Store) UpsertAlertEvent(ctx context.Context, arg UpsertAlertEventParams) (OpsAlertEvent, error) {
	row, err := s.Queries(ctx).UpsertAlertEvent(ctx, sqlcdb.UpsertAlertEventParams{
		DedupKey:      arg.DedupKey,
		Severity:      arg.Severity,
		SourceService: arg.SourceService,
		Category:      arg.Category,
		Title:         arg.Title,
		Summary:       arg.Summary,
		LabelsJson:    normalizeJSON(arg.LabelsJSON, "{}"),
	})
	if err != nil {
		return OpsAlertEvent{}, fmt.Errorf("upsert alert event: %w", err)
	}
	return toOpsAlertEvent(row), nil
}

// BumpAlertEvent 累加活跃告警发生次数并可选标记静默抑制（自动感知 txCtx）。
func (s *Store) BumpAlertEvent(ctx context.Context, dedupKey string, suppressed bool) (OpsAlertEvent, error) {
	row, err := s.Queries(ctx).BumpAlertEvent(ctx, sqlcdb.BumpAlertEventParams{
		DedupKey: dedupKey,
		Column2:  suppressed,
	})
	if err != nil {
		return OpsAlertEvent{}, fmt.Errorf("bump alert event: %w", err)
	}
	return toOpsAlertEvent(row), nil
}

// AckAlertEvent 确认告警事件（自动感知 txCtx）。
func (s *Store) AckAlertEvent(ctx context.Context, id, acknowledgedBy string) (OpsAlertEvent, error) {
	aid, err := parseRequiredUUID("alert_event_id", id)
	if err != nil {
		return OpsAlertEvent{}, err
	}
	row, err := s.Queries(ctx).AckAlertEvent(ctx, sqlcdb.AckAlertEventParams{
		ID:             aid,
		AcknowledgedBy: OptionalText(acknowledgedBy),
	})
	if err != nil {
		return OpsAlertEvent{}, fmt.Errorf("ack alert event: %w", err)
	}
	return toOpsAlertEvent(row), nil
}

// ResolveAlertEvent 恢复告警事件（自动感知 txCtx）。
func (s *Store) ResolveAlertEvent(ctx context.Context, dedupKey string) (OpsAlertEvent, error) {
	row, err := s.Queries(ctx).ResolveAlertEvent(ctx, dedupKey)
	if err != nil {
		return OpsAlertEvent{}, fmt.Errorf("resolve alert event: %w", err)
	}
	return toOpsAlertEvent(row), nil
}

// ListAlertEvents 分页列出告警事件（自动感知 txCtx）。
func (s *Store) ListAlertEvents(ctx context.Context, status string, limit, offset int32) ([]OpsAlertEvent, error) {
	return s.ListAlertEventsFiltered(ctx, status, "", limit, offset)
}

// ListAlertEventsFiltered 按可选 status 与 severity 分页列出告警事件（自动感知 txCtx）。
func (s *Store) ListAlertEventsFiltered(ctx context.Context, status, severity string, limit, offset int32) ([]OpsAlertEvent, error) {
	rows, err := s.Queries(ctx).ListAlertEvents(ctx, sqlcdb.ListAlertEventsParams{
		Column1: status,
		Column2: severity,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list alert events: %w", err)
	}
	out := make([]OpsAlertEvent, len(rows))
	for i := range rows {
		out[i] = toOpsAlertEvent(rows[i])
	}
	return out, nil
}

// CountAlertEvents 统计匹配过滤条件的告警事件总数（自动感知 txCtx）。
func (s *Store) CountAlertEvents(ctx context.Context, status, severity string) (int64, error) {
	n, err := s.Queries(ctx).CountAlertEvents(ctx, sqlcdb.CountAlertEventsParams{
		Column1: status,
		Column2: severity,
	})
	if err != nil {
		return 0, fmt.Errorf("count alert events: %w", err)
	}
	return n, nil
}

// InsertDeadLetterEvent 幂等写入死信事件（冲突返回 IsNotFound）（自动感知 txCtx）。
func (s *Store) InsertDeadLetterEvent(ctx context.Context, arg InsertDeadLetterEventParams) (OpsDeadLetterEvent, error) {
	eid, err := parseRequiredUUID("event_id", arg.EventID)
	if err != nil {
		return OpsDeadLetterEvent{}, err
	}
	row, err := s.Queries(ctx).InsertDeadLetterEvent(ctx, sqlcdb.InsertDeadLetterEventParams{
		EventID:           eid,
		OriginalStream:    arg.OriginalStream,
		OriginalSubject:   arg.OriginalSubject,
		ConsumerName:      arg.ConsumerName,
		ContractDigest:    arg.ContractDigest,
		SchemaFingerprint: arg.SchemaFingerprint,
		FailureReason:     arg.FailureReason,
		DeliverCount:      arg.DeliverCount,
		HeadersJson:       normalizeJSON(arg.HeadersJSON, "{}"),
		PayloadPb:         arg.PayloadPB,
	})
	if err != nil {
		return OpsDeadLetterEvent{}, fmt.Errorf("insert dead letter event: %w", err)
	}
	return toOpsDeadLetterEvent(row), nil
}

// ListDeadLetterEvents 分页列出死信事件（自动感知 txCtx）。
func (s *Store) ListDeadLetterEvents(ctx context.Context, status string, limit, offset int32) ([]OpsDeadLetterEvent, error) {
	return s.ListDeadLetterEventsFiltered(ctx, status, "", limit, offset)
}

// ListDeadLetterEventsFiltered 按可选 status 与 original_stream 分页列出死信事件（自动感知 txCtx）。
func (s *Store) ListDeadLetterEventsFiltered(ctx context.Context, status, stream string, limit, offset int32) ([]OpsDeadLetterEvent, error) {
	rows, err := s.Queries(ctx).ListDeadLetterEvents(ctx, sqlcdb.ListDeadLetterEventsParams{
		Column1: status,
		Column2: stream,
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		return nil, fmt.Errorf("list dead letter events: %w", err)
	}
	out := make([]OpsDeadLetterEvent, len(rows))
	for i := range rows {
		out[i] = toOpsDeadLetterEvent(rows[i])
	}
	return out, nil
}

// CountDeadLetterEvents 统计匹配过滤条件的死信事件总数（自动感知 txCtx）。
func (s *Store) CountDeadLetterEvents(ctx context.Context, status, stream string) (int64, error) {
	n, err := s.Queries(ctx).CountDeadLetterEvents(ctx, sqlcdb.CountDeadLetterEventsParams{
		Column1: status,
		Column2: stream,
	})
	if err != nil {
		return 0, fmt.Errorf("count dead letter events: %w", err)
	}
	return n, nil
}

// MarkDeadLetterReplayed 将死信标记为已重放（自动感知 txCtx）。
func (s *Store) MarkDeadLetterReplayed(ctx context.Context, id, replayedBy, note string) (OpsDeadLetterEvent, error) {
	did, err := parseRequiredUUID("dead_letter_id", id)
	if err != nil {
		return OpsDeadLetterEvent{}, err
	}
	row, err := s.Queries(ctx).MarkDeadLetterReplayed(ctx, sqlcdb.MarkDeadLetterReplayedParams{
		ID:             did,
		ReplayedBy:     OptionalText(replayedBy),
		ResolutionNote: OptionalText(note),
	})
	if err != nil {
		return OpsDeadLetterEvent{}, fmt.Errorf("mark dead letter replayed: %w", err)
	}
	return toOpsDeadLetterEvent(row), nil
}

// InsertArchiveManifest 幂等写入已校验的冷归档清单（自动感知 txCtx）。
func (s *Store) InsertArchiveManifest(ctx context.Context, arg InsertArchiveManifestParams) (OpsArchiveManifest, error) {
	row, err := s.Queries(ctx).InsertArchiveManifest(ctx, sqlcdb.InsertArchiveManifestParams{
		ChDatabase:       arg.ChDatabase,
		TableName:        arg.TableName,
		PartitionKey:     arg.PartitionKey,
		HivePath:         arg.HivePath,
		FileSha256:       arg.FileSha256,
		FileBytes:        arg.FileBytes,
		RowCountSource:   arg.RowCountSource,
		RowCountParquet:  arg.RowCountParquet,
		CompressionCodec: arg.CompressionCodec,
		CompressionLevel: arg.CompressionLevel,
		MinEventTimeMs:   int8FromPtr(arg.MinEventTimeMs),
		MaxEventTimeMs:   int8FromPtr(arg.MaxEventTimeMs),
	})
	if err != nil {
		return OpsArchiveManifest{}, fmt.Errorf("insert archive manifest: %w", err)
	}
	return toOpsArchiveManifest(row), nil
}

// GetVerifiedArchiveManifest 读取已校验的分区归档清单（自动感知 txCtx）。
func (s *Store) GetVerifiedArchiveManifest(ctx context.Context, chDatabase, tableName, partitionKey string) (OpsArchiveManifest, error) {
	row, err := s.Queries(ctx).GetVerifiedArchiveManifest(ctx, sqlcdb.GetVerifiedArchiveManifestParams{
		ChDatabase:   chDatabase,
		TableName:    tableName,
		PartitionKey: partitionKey,
	})
	if err != nil {
		return OpsArchiveManifest{}, fmt.Errorf("get verified archive manifest: %w", err)
	}
	return toOpsArchiveManifest(row), nil
}

// MarkArchiveManifestDropped 标记 ClickHouse 热盘对应分区已安全 DROP（自动感知 txCtx）。
func (s *Store) MarkArchiveManifestDropped(ctx context.Context, chDatabase, tableName, partitionKey string) (OpsArchiveManifest, error) {
	row, err := s.Queries(ctx).MarkArchiveManifestDropped(ctx, sqlcdb.MarkArchiveManifestDroppedParams{
		ChDatabase:   chDatabase,
		TableName:    tableName,
		PartitionKey: partitionKey,
	})
	if err != nil {
		return OpsArchiveManifest{}, fmt.Errorf("mark archive manifest dropped: %w", err)
	}
	return toOpsArchiveManifest(row), nil
}

// InsertChArchiveOutbox 幂等创建 ClickHouse 冷归档任务（自动感知 txCtx）。
func (s *Store) InsertChArchiveOutbox(ctx context.Context, arg InsertChArchiveOutboxParams) (OpsChArchiveOutbox, error) {
	row, err := s.Queries(ctx).InsertChArchiveOutbox(ctx, sqlcdb.InsertChArchiveOutboxParams{
		ChDatabase:   arg.ChDatabase,
		TableName:    arg.TableName,
		PartitionKey: arg.PartitionKey,
		TargetUri:    arg.TargetURI,
		Compression:  arg.Compression,
		ExpectedRows: int8FromPtr(arg.ExpectedRows),
	})
	if err != nil {
		return OpsChArchiveOutbox{}, fmt.Errorf("insert ch archive outbox: %w", err)
	}
	return toOpsChArchiveOutbox(row), nil
}

// ClaimChArchiveOutbox 批量抢占待导出的 ClickHouse 归档任务（自动感知 txCtx）。
func (s *Store) ClaimChArchiveOutbox(ctx context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]OpsChArchiveOutbox, error) {
	rows, err := s.Queries(ctx).ClaimChArchiveOutbox(ctx, sqlcdb.ClaimChArchiveOutboxParams{
		OwnerInstanceID: OptionalText(ownerInstanceID),
		Column2:         leaseSecs,
		Limit:           limit,
	})
	if err != nil {
		return nil, fmt.Errorf("claim ch archive outbox: %w", err)
	}
	out := make([]OpsChArchiveOutbox, len(rows))
	for i := range rows {
		out[i] = toOpsChArchiveOutbox(rows[i])
	}
	return out, nil
}

// UpdateChArchiveOutboxStatus 更新 ClickHouse 归档任务状态（自动感知 txCtx）。
func (s *Store) UpdateChArchiveOutboxStatus(ctx context.Context, arg UpdateChArchiveOutboxStatusParams) (OpsChArchiveOutbox, error) {
	oid, err := parseRequiredUUID("ch_archive_outbox_id", arg.ID)
	if err != nil {
		return OpsChArchiveOutbox{}, err
	}
	row, err := s.Queries(ctx).UpdateChArchiveOutboxStatus(ctx, sqlcdb.UpdateChArchiveOutboxStatusParams{
		ID:             oid,
		Status:         arg.Status,
		ArchivedRows:   int8FromPtr(arg.ArchivedRows),
		FileBytes:      int8FromPtr(arg.FileBytes),
		ChecksumSha256: textFromPtr(arg.ChecksumSha256),
		LastError:      OptionalText(arg.LastError),
	})
	if err != nil {
		return OpsChArchiveOutbox{}, fmt.Errorf("update ch archive outbox status: %w", err)
	}
	return toOpsChArchiveOutbox(row), nil
}

func toCollectorShardLease(r sqlcdb.CollectorShardLease) CollectorShardLease {
	return CollectorShardLease{
		ShardID:        r.ShardID,
		ServiceName:    r.ServiceName,
		ShardIndex:     r.ShardIndex,
		ShardCount:     r.ShardCount,
		Network:        r.Network,
		Owner:          textToString(r.Owner),
		DrainingOwner:  textToString(r.DrainingOwner),
		StandbyOwner:   textToString(r.StandbyOwner),
		FenceToken:     r.FenceToken,
		HandoverAt:     timeToPtr(r.HandoverAt),
		LeaseExpiresAt: timeToPtr(r.LeaseExpiresAt),
		AssignedCoins:  r.AssignedCoins,
		UpdatedAt:      timeToTime(r.UpdatedAt),
	}
}

func toCollectorSyncWatermark(r sqlcdb.CollectorSyncWatermark) CollectorSyncWatermark {
	return CollectorSyncWatermark{
		ID:                    uuidPtrToString(r.ID),
		TaskType:              r.TaskType,
		Network:               r.Network,
		ScopeKey:              r.ScopeKey,
		LastSyncedTimeMs:      int8ToPtr(r.LastSyncedTimeMs),
		EarliestCoveredTimeMs: int8ToPtr(r.EarliestCoveredTimeMs),
		LastCursor:            textToString(r.LastCursor),
		Status:                r.Status,
		ConsecutiveFailures:   r.ConsecutiveFailures,
		RecordsSyncedTotal:    r.RecordsSyncedTotal,
		IsTruncated:           r.IsTruncated,
		ReachedGenesis:        r.ReachedGenesis,
		NextRetryAt:           timeToPtr(r.NextRetryAt),
		TargetEarliestMs:      int8ToPtr(r.TargetEarliestMs),
		LastRunStartedAt:      timeToPtr(r.LastRunStartedAt),
		LastRunFinishedAt:     timeToPtr(r.LastRunFinishedAt),
		LastError:             textToString(r.LastError),
		MetaJSON:              cloneBytes(r.MetaJson),
		CreatedAt:             timeToTime(r.CreatedAt),
		UpdatedAt:             timeToTime(r.UpdatedAt),
	}
}

func toCollectorUniverseCoin(r sqlcdb.CollectorSliceUniverseCoin) CollectorUniverseCoin {
	return CollectorUniverseCoin{
		Network:         r.Network,
		Coin:            r.Coin,
		Tier:            r.Tier,
		AssetClass:      r.AssetClass,
		Dex:             r.Dex,
		MarketType:      r.MarketType,
		IsActive:        r.IsActive,
		IsDelisted:      r.IsDelisted,
		DayNtlVlmUsd:    r.DayNtlVlmUsd,
		OpenInterestUsd: r.OpenInterestUsd,
		MaxLeverage:     int4ToPtr(r.MaxLeverage),
		SzDecimals:      int4ToPtr(r.SzDecimals),
		AddedAt:         timeToTime(r.AddedAt),
		UpdatedAt:       timeToTime(r.UpdatedAt),
	}
}

func toCollectorIntelSource(r sqlcdb.CollectorIntelSourceRegistry) CollectorIntelSource {
	return CollectorIntelSource{
		SourceKey:           r.SourceKey,
		Name:                r.Name,
		SourceCategory:      r.SourceCategory,
		Lang:                r.Lang,
		SourceURL:           r.SourceUrl,
		PollIntervalSec:     r.PollIntervalSec,
		PubLagMs:            r.PubLagMs,
		Enabled:             r.Enabled,
		LastSuccessAt:       timeToPtr(r.LastSuccessAt),
		LastErrorAt:         timeToPtr(r.LastErrorAt),
		LastError:           textToString(r.LastError),
		ConsecutiveFailures: r.ConsecutiveFailures,
		TotalItemsSynced:    r.TotalItemsSynced,
		MetaJSON:            cloneBytes(r.MetaJson),
		CreatedAt:           timeToTime(r.CreatedAt),
		UpdatedAt:           timeToTime(r.UpdatedAt),
	}
}

func toOpsMsgOutbox(r sqlcdb.OpsMsgOutbox) OpsMsgOutbox {
	return OpsMsgOutbox{
		EventID:           uuidPtrToString(r.EventID),
		StreamName:        r.StreamName,
		Subject:           r.Subject,
		ContractDigest:    r.ContractDigest,
		SchemaFingerprint: r.SchemaFingerprint,
		ContentType:       r.ContentType,
		HeadersJSON:       cloneBytes(r.HeadersJson),
		PayloadPB:         cloneBytes(r.PayloadPb),
		Status:            r.Status,
		Attempts:          r.Attempts,
		NextRetryAt:       timeToTime(r.NextRetryAt),
		LockedBy:          textToString(r.LockedBy),
		LockedAt:          timeToPtr(r.LockedAt),
		SentAt:            timeToPtr(r.SentAt),
		LastError:         textToString(r.LastError),
		CreatedAt:         timeToTime(r.CreatedAt),
		UpdatedAt:         timeToTime(r.UpdatedAt),
	}
}

func toOpsAsyncTask(r sqlcdb.OpsAsyncTask) OpsAsyncTask {
	return OpsAsyncTask{
		TaskID:             uuidPtrToString(r.TaskID),
		Scope:              r.Scope,
		UserID:             uuidPtrToString(r.UserID),
		IdempotencyKey:     r.IdempotencyKey,
		PayloadSha256:      r.PayloadSha256,
		Status:             r.Status,
		ProgressPct:        r.ProgressPct,
		ProgressMessage:    r.ProgressMessage,
		RequestSummaryJSON: cloneBytes(r.RequestSummaryJson),
		ResultSummaryJSON:  cloneBytes(r.ResultSummaryJson),
		ErrorCode:          textToString(r.ErrorCode),
		ErrorMessage:       textToString(r.ErrorMessage),
		ConfigDigest:       textToString(r.ConfigDigest),
		ContractDigest:     r.ContractDigest,
		OwnerInstanceID:    textToString(r.OwnerInstanceID),
		LeaseExpiresAt:     timeToPtr(r.LeaseExpiresAt),
		CancelRequestedAt:  timeToPtr(r.CancelRequestedAt),
		TraceID:            textToString(r.TraceID),
		Attempts:           r.Attempts,
		StartedAt:          timeToPtr(r.StartedAt),
		CompletedAt:        timeToPtr(r.CompletedAt),
		CreatedAt:          timeToTime(r.CreatedAt),
		UpdatedAt:          timeToTime(r.UpdatedAt),
	}
}

func toOpsRuntimeConfig(r sqlcdb.OpsRuntimeConfig) OpsRuntimeConfig {
	return OpsRuntimeConfig{
		ID:                 uuidPtrToString(r.ID),
		Namespace:          r.Namespace,
		ConfigDigest:       r.ConfigDigest,
		ApplyMode:          r.ApplyMode,
		ValueJSON:          cloneBytes(r.ValueJson),
		IsActive:           r.IsActive,
		Status:             r.Status,
		Description:        r.Description,
		ApprovedProposalID: uuidPtrToString(r.ApprovedProposalID),
		UpdatedBy:          r.UpdatedBy,
		Reason:             r.Reason,
		ActivatedAt:        timeToPtr(r.ActivatedAt),
		CreatedAt:          timeToTime(r.CreatedAt),
	}
}

func toOpsAlertEvent(r sqlcdb.OpsAlertEvent) OpsAlertEvent {
	return OpsAlertEvent{
		ID:              uuidPtrToString(r.ID),
		DedupKey:        r.DedupKey,
		Severity:        r.Severity,
		SourceService:   r.SourceService,
		Category:        r.Category,
		Title:           r.Title,
		Summary:         r.Summary,
		LabelsJSON:      cloneBytes(r.LabelsJson),
		Status:          r.Status,
		OccurrenceCount: r.OccurrenceCount,
		SuppressedCount: r.SuppressedCount,
		LastNotifiedAt:  timeToPtr(r.LastNotifiedAt),
		AcknowledgedBy:  textToString(r.AcknowledgedBy),
		AcknowledgedAt:  timeToPtr(r.AcknowledgedAt),
		ResolvedAt:      timeToPtr(r.ResolvedAt),
		FirstSeenAt:     timeToTime(r.FirstSeenAt),
		LastSeenAt:      timeToTime(r.LastSeenAt),
	}
}

func toOpsDeadLetterEvent(r sqlcdb.OpsDeadLetterEvent) OpsDeadLetterEvent {
	return OpsDeadLetterEvent{
		ID:                uuidPtrToString(r.ID),
		EventID:           uuidPtrToString(r.EventID),
		OriginalStream:    r.OriginalStream,
		OriginalSubject:   r.OriginalSubject,
		ConsumerName:      r.ConsumerName,
		ContractDigest:    r.ContractDigest,
		SchemaFingerprint: r.SchemaFingerprint,
		FailureReason:     r.FailureReason,
		DeliverCount:      r.DeliverCount,
		HeadersJSON:       cloneBytes(r.HeadersJson),
		PayloadPB:         cloneBytes(r.PayloadPb),
		Status:            r.Status,
		ReplayedBy:        textToString(r.ReplayedBy),
		ReplayedAt:        timeToPtr(r.ReplayedAt),
		ResolutionNote:    textToString(r.ResolutionNote),
		CreatedAt:         timeToTime(r.CreatedAt),
		UpdatedAt:         timeToTime(r.UpdatedAt),
	}
}

func toOpsArchiveManifest(r sqlcdb.OpsArchiveManifest) OpsArchiveManifest {
	return OpsArchiveManifest{
		ID:                 uuidPtrToString(r.ID),
		ChDatabase:         r.ChDatabase,
		TableName:          r.TableName,
		PartitionKey:       r.PartitionKey,
		HivePath:           r.HivePath,
		FileSha256:         r.FileSha256,
		FileBytes:          r.FileBytes,
		RowCountSource:     r.RowCountSource,
		RowCountParquet:    r.RowCountParquet,
		MinEventTimeMs:     int8ToPtr(r.MinEventTimeMs),
		MaxEventTimeMs:     int8ToPtr(r.MaxEventTimeMs),
		CompressionCodec:   r.CompressionCodec,
		CompressionLevel:   r.CompressionLevel,
		ChPartitionDropped: r.ChPartitionDropped,
		DroppedAt:          timeToPtr(r.DroppedAt),
		VerifiedAt:         timeToTime(r.VerifiedAt),
	}
}

func toOpsChArchiveOutbox(r sqlcdb.OpsChArchiveOutbox) OpsChArchiveOutbox {
	return OpsChArchiveOutbox{
		ID:              uuidPtrToString(r.ID),
		ChDatabase:      r.ChDatabase,
		TableName:       r.TableName,
		PartitionKey:    r.PartitionKey,
		TargetURI:       r.TargetUri,
		Compression:     r.Compression,
		Status:          r.Status,
		ExpectedRows:    int8ToPtr(r.ExpectedRows),
		ArchivedRows:    int8ToPtr(r.ArchivedRows),
		FileBytes:       int8ToPtr(r.FileBytes),
		ChecksumSha256:  textToString(r.ChecksumSha256),
		AttemptCount:    r.AttemptCount,
		OwnerInstanceID: textToString(r.OwnerInstanceID),
		LeaseExpiresAt:  timeToPtr(r.LeaseExpiresAt),
		NextRetryAt:     timeToTime(r.NextRetryAt),
		LastError:       textToString(r.LastError),
		CreatedAt:       timeToTime(r.CreatedAt),
		UpdatedAt:       timeToTime(r.UpdatedAt),
	}
}
