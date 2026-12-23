package adapters

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/workers/audit_logger"
	"echelonfi/internal/workers/intel_scraper"
	"echelonfi/internal/workers/outbox_relay"
	"echelonfi/internal/workers/trade_collector"
	"echelonfi/internal/workers/whale_ingest"
)

// OutboxStoreAdapter 将 pg.Store 适配为 outbox_relay.Store。
type OutboxStoreAdapter struct{ Store *pg.Store }

var _ outbox_relay.Store = (*OutboxStoreAdapter)(nil)

func (a *OutboxStoreAdapter) ClaimBatch(ctx context.Context, lockedBy string, contractDigests []string, limit int32) ([]outbox_relay.OutboxMessage, error) {
	rows, err := a.Store.ClaimMsgOutboxBatch(ctx, lockedBy, contractDigests, limit)
	if err != nil {
		return nil, fmt.Errorf("claim msg outbox batch: %w", err)
	}
	out := make([]outbox_relay.OutboxMessage, len(rows))
	for i := range rows {
		out[i] = outbox_relay.OutboxMessage{
			EventID:           rows[i].EventID,
			StreamName:        rows[i].StreamName,
			Subject:           rows[i].Subject,
			ContractDigest:    rows[i].ContractDigest,
			SchemaFingerprint: rows[i].SchemaFingerprint,
			ContentType:       rows[i].ContentType,
			HeadersJSON:       rows[i].HeadersJSON,
			PayloadPB:         rows[i].PayloadPB,
			Status:            rows[i].Status,
			Attempts:          rows[i].Attempts,
			NextRetryAt:       rows[i].NextRetryAt,
			LastError:         rows[i].LastError,
			CreatedAt:         rows[i].CreatedAt,
		}
	}
	return out, nil
}

func (a *OutboxStoreAdapter) MarkSent(ctx context.Context, eventID string) error {
	if err := a.Store.MarkMsgOutboxSent(ctx, eventID); err != nil {
		return fmt.Errorf("mark outbox sent: %w", err)
	}
	return nil
}

func (a *OutboxStoreAdapter) MarkRetry(ctx context.Context, eventID string, retryDelaySec int32, lastError string) error {
	if err := a.Store.MarkMsgOutboxRetry(ctx, eventID, retryDelaySec, lastError); err != nil {
		return fmt.Errorf("mark outbox retry: %w", err)
	}
	return nil
}

func (a *OutboxStoreAdapter) MarkDead(ctx context.Context, eventID, lastError string) error {
	if err := a.Store.MarkMsgOutboxDead(ctx, eventID, lastError); err != nil {
		return fmt.Errorf("mark outbox dead: %w", err)
	}
	return nil
}

// AuditCHAdapter 将 ch.Client 适配为 audit_logger.CHLogWriter。
type AuditCHAdapter struct{ Client *ch.Client }

var _ audit_logger.CHLogWriter = (*AuditCHAdapter)(nil)

func (a *AuditCHAdapter) WriteUserOperationLogs(ctx context.Context, rows []audit_logger.UserOperationLog) error {
	chRows := make([]ch.AuditEventRow, len(rows))
	for i := range rows {
		chRows[i] = ch.AuditEventRow{
			EventID:            rows[i].EventID,
			UserID:             rows[i].UserID,
			CopyAccountAddress: rows[i].CopyAccountAddress,
			SubscriptionID:     rows[i].SubscriptionID,
			Network:            rows[i].Network,
			OperationType:      rows[i].OperationType,
			TargetEntityType:   rows[i].TargetEntityType,
			TargetEntityID:     rows[i].TargetEntityID,
			BeforeStateJSON:    rows[i].BeforeStateJSON,
			AfterStateJSON:     rows[i].AfterStateJSON,
			ContextJSON:        rows[i].ContextJSON,
			ActorSource:        rows[i].ActorSource,
			EventTimeMs:        rows[i].EventTimeMs,
			IngestedAtMs:       rows[i].IngestedAtMs,
		}
	}
	if err := a.Client.WriteAuditEvents(ctx, chRows); err != nil {
		return fmt.Errorf("write audit events: %w", err)
	}
	return nil
}

// TradeCollectorPGAdapter 将 pg.Store 适配为 trade_collector.LeaseStore 与 RuntimeConfigStore。
type TradeCollectorPGAdapter struct{ Store *pg.Store }

var (
	_ trade_collector.LeaseStore          = (*TradeCollectorPGAdapter)(nil)
	_ trade_collector.RuntimeConfigStore  = (*TradeCollectorPGAdapter)(nil)
	_ trade_collector.TraderRegistryStore = (*TradeCollectorPGAdapter)(nil)
)

// ListSyncTargetTraders 合并 PG 锦鲤与候选池目标地址。
func (a *TradeCollectorPGAdapter) ListSyncTargetTraders(ctx context.Context, network string, limit int32) ([]string, error) {
	return a.Store.ListAllSyncTargetTraders(ctx, network, limit)
}

// ListCandidatesForL2Check 列出待进行 L2 userFees+portfolio 预筛的候选地址。
func (a *TradeCollectorPGAdapter) ListCandidatesForL2Check(ctx context.Context, network string, limit int32) ([]string, error) {
	return a.Store.ListCandidatesForL2Check(ctx, network, limit)
}

// MarkCandidateL2Result 回写候选 L2 预筛结论、反作弊初筛原因、指标快照与优先级。
func (a *TradeCollectorPGAdapter) MarkCandidateL2Result(ctx context.Context, network string, res trade_collector.L2ResultInput) error {
	reasonsRaw, err := json.Marshal(res.AntiCheatReasons)
	if err != nil || res.AntiCheatReasons == nil {
		reasonsRaw = []byte("[]")
	}
	metricsRaw, err := json.Marshal(res.MetricsSnapshot)
	if err != nil || res.MetricsSnapshot == nil {
		metricsRaw = []byte("{}")
	}
	return a.Store.MarkTraderCandidateL2Result(ctx, pg.MarkTraderCandidateL2ResultParams{
		Network:          network,
		Address:          strings.ToLower(strings.TrimSpace(res.Address)),
		BackfillStatus:   res.BackfillStatus,
		StreamTakerRatio: res.TakerRatio,
		AntiCheatStatus:  res.AntiCheatStatus,
		AntiCheatReasons: reasonsRaw,
		MetricsSnapshot:  metricsRaw,
		PriorityScore:    res.PriorityScore,
	})
}

// UpsertDiscoveredCandidate 幂等写入全网成交切片漏斗发现的活跃候选交易者。
func (a *TradeCollectorPGAdapter) UpsertDiscoveredCandidate(ctx context.Context, network string, cand ch.DiscoveredTrader, source string) error {
	priority := float64(cand.FillCount)
	if ntl, ok := cand.TotalNotionalUSD.Float64(); ok && ntl > 0 {
		priority = ntl
	}
	var takerRatio *float64
	if cand.TakerRatio > 0 {
		tr := cand.TakerRatio
		takerRatio = &tr
	}
	_, err := a.Store.UpsertTraderCandidate(ctx, pg.UpsertTraderCandidateParams{
		Network:                network,
		Address:                strings.ToLower(cand.Address),
		DiscoverySource:        source,
		FirstSeenMs:            cand.FirstSeenMs,
		LastSeenMs:             cand.LastSeenMs,
		StreamFillCount24h:     int32(min(cand.FillCount, 2_000_000_000)),     //nolint:gosec // 已做上限裁剪
		StreamActiveMinutes24h: int32(min(cand.ActiveMinutes, 2_000_000_000)), //nolint:gosec // 已做上限裁剪
		StreamDistinctCoins24h: int32(min(cand.DistinctCoins, 2_000_000_000)), //nolint:gosec // 已做上限裁剪
		StreamNotionalUsd24h:   cand.TotalNotionalUSD,
		StreamMaxSingleNtlUsd:  cand.MaxSingleNtlUSD,
		StreamTakerRatio:       takerRatio,
		PriorityScore:          priority,
		BackfillStatus:         "discovered",
	})
	if err != nil {
		return fmt.Errorf("upsert discovered candidate: %w", err)
	}
	return nil
}

// BatchUpsertDiscoveredCandidates 按分块事务批量幂等写入官榜、金库或实时切片发现的候选交易者。
func (a *TradeCollectorPGAdapter) BatchUpsertDiscoveredCandidates(ctx context.Context, network string, cands []trade_collector.DiscoveredCandidateInput) (int, error) {
	if len(cands) == 0 {
		return 0, nil
	}
	params := make([]pg.UpsertTraderCandidateParams, 0, len(cands))
	for _, c := range cands {
		addr := strings.ToLower(strings.TrimSpace(c.Address))
		if len(addr) != 42 || !strings.HasPrefix(addr, "0x") {
			continue
		}
		src := strings.TrimSpace(c.DiscoverySource)
		if src == "" {
			src = "trades_slice_funnel"
		}
		params = append(params, pg.UpsertTraderCandidateParams{
			Network:                network,
			Address:                addr,
			DiscoverySource:        src,
			FirstSeenMs:            c.FirstSeenMs,
			LastSeenMs:             c.LastSeenMs,
			StreamFillCount24h:     c.FillCount24h,
			StreamActiveMinutes24h: c.ActiveMinutes24h,
			StreamDistinctCoins24h: c.DistinctCoins24h,
			StreamNotionalUsd24h:   c.NotionalUSD24h,
			StreamMaxSingleNtlUsd:  c.MaxSingleNtlUSD,
			StreamTakerRatio:       c.TakerRatio,
			PriorityScore:          c.PriorityScore,
			BackfillStatus:         "discovered",
		})
	}
	return a.Store.BatchUpsertTraderCandidates(ctx, params)
}

// MarkCandidateBackfilled 推进候选交易者状态至 'backfilled'。
func (a *TradeCollectorPGAdapter) MarkCandidateBackfilled(ctx context.Context, network, address string, earliestMs, latestMs int64, fillsCount int32) error {
	return a.Store.MarkTraderCandidateBackfilled(ctx, network, address, earliestMs, latestMs, fillsCount)
}

// GetActiveRuntimeConfigJSON 读取 ops.runtime_configs 当前激活热调配置 JSON。
func (a *TradeCollectorPGAdapter) GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error) {
	row, err := a.Store.GetActiveRuntimeConfig(ctx, namespace)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active runtime config %s: %w", namespace, err)
	}
	return row.ValueJSON, nil
}

func (a *TradeCollectorPGAdapter) ClaimShardLease(ctx context.Context, shardID, serviceName string, shardIndex, shardCount int32, network, owner string, ttlSec int32) (trade_collector.ShardLease, error) {
	row, err := a.Store.ClaimShardLease(ctx, pg.ClaimShardLeaseParams{
		ShardID:     shardID,
		ServiceName: serviceName,
		ShardIndex:  shardIndex,
		ShardCount:  shardCount,
		Network:     network,
		Owner:       owner,
		LeaseSecs:   ttlSec,
	})
	if err != nil {
		return trade_collector.ShardLease{}, fmt.Errorf("claim shard lease: %w", err)
	}
	return toCollectorLease(row), nil
}

func (a *TradeCollectorPGAdapter) RenewShardLease(ctx context.Context, shardID, owner string, fenceToken int64, ttlSec, assignedCoins int32) (trade_collector.ShardLease, error) {
	row, err := a.Store.RenewShardLease(ctx, pg.RenewShardLeaseParams{
		ShardID:       shardID,
		Owner:         owner,
		FenceToken:    fenceToken,
		LeaseSecs:     ttlSec,
		AssignedCoins: assignedCoins,
	})
	if err != nil {
		return trade_collector.ShardLease{}, fmt.Errorf("renew shard lease: %w", err)
	}
	return toCollectorLease(row), nil
}

func (a *TradeCollectorPGAdapter) ClearShardDrainingOwner(ctx context.Context, shardID, drainingOwner string) error {
	if err := a.Store.ClearShardDrainingOwner(ctx, shardID, drainingOwner); err != nil {
		return fmt.Errorf("clear shard draining owner: %w", err)
	}
	return nil
}

func (a *TradeCollectorPGAdapter) CountActiveShardHandovers(ctx context.Context, serviceName string) (int64, error) {
	cnt, err := a.Store.CountActiveShardHandovers(ctx, serviceName)
	if err != nil {
		return 0, fmt.Errorf("count active shard handovers: %w", err)
	}
	return cnt, nil
}

func (a *TradeCollectorPGAdapter) GetSyncWatermark(ctx context.Context, taskType, network, scopeKey string) (trade_collector.SyncWatermark, bool, error) {
	row, err := a.Store.GetSyncWatermark(ctx, taskType, network, scopeKey)
	if err != nil {
		if pg.IsNotFound(err) {
			return trade_collector.SyncWatermark{}, false, nil
		}
		return trade_collector.SyncWatermark{}, false, fmt.Errorf("get sync watermark: %w", err)
	}
	var lastMs, earliestMs int64
	if row.LastSyncedTimeMs != nil {
		lastMs = *row.LastSyncedTimeMs
	}
	if row.EarliestCoveredTimeMs != nil {
		earliestMs = *row.EarliestCoveredTimeMs
	}
	return trade_collector.SyncWatermark{
		TaskType:              row.TaskType,
		Network:               row.Network,
		ScopeKey:              row.ScopeKey,
		LastSyncedTimeMs:      lastMs,
		EarliestCoveredTimeMs: earliestMs,
		Status:                row.Status,
		ConsecutiveFailures:   row.ConsecutiveFailures,
		RecordsSyncedTotal:    row.RecordsSyncedTotal,
	}, true, nil
}

func (a *TradeCollectorPGAdapter) AdvanceSyncWatermarkMonotonic(ctx context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64) error {
	var lPtr, ePtr *int64
	if lastSyncedMs > 0 {
		lPtr = &lastSyncedMs
	}
	if earliestMs > 0 {
		ePtr = &earliestMs
	}
	if _, err := a.Store.AdvanceSyncWatermarkMonotonic(ctx, pg.AdvanceSyncWatermarkParams{
		TaskType:              taskType,
		Network:               network,
		ScopeKey:              scopeKey,
		LastSyncedTimeMs:      lPtr,
		EarliestCoveredTimeMs: ePtr,
		RecordsSyncedDelta:    recordsAdded,
	}); err != nil {
		return fmt.Errorf("advance sync watermark: %w", err)
	}
	return nil
}

func (a *TradeCollectorPGAdapter) MarkSyncWatermarkFailed(ctx context.Context, taskType, network, scopeKey, lastErr string) error {
	if err := a.Store.MarkSyncWatermarkFailed(ctx, taskType, network, scopeKey, lastErr); err != nil {
		return fmt.Errorf("mark sync watermark failed: %w", err)
	}
	return nil
}

func (a *TradeCollectorPGAdapter) ListActiveUniverseCoins(ctx context.Context, network string) ([]trade_collector.UniverseCoin, error) {
	rows, err := a.Store.ListActiveUniverseCoins(ctx, network)
	if err != nil {
		return nil, fmt.Errorf("list active universe coins: %w", err)
	}
	out := make([]trade_collector.UniverseCoin, len(rows))
	for i := range rows {
		var maxLev, szDec int32
		if rows[i].MaxLeverage != nil {
			maxLev = *rows[i].MaxLeverage
		}
		if rows[i].SzDecimals != nil {
			szDec = *rows[i].SzDecimals
		}
		out[i] = trade_collector.UniverseCoin{
			Network:         rows[i].Network,
			Coin:            rows[i].Coin,
			Tier:            rows[i].Tier,
			AssetClass:      rows[i].AssetClass,
			Dex:             rows[i].Dex,
			MarketType:      rows[i].MarketType,
			IsActive:        rows[i].IsActive,
			IsDelisted:      rows[i].IsDelisted,
			DayNtlVlmUSD:    rows[i].DayNtlVlmUsd,
			OpenInterestUSD: rows[i].OpenInterestUsd,
			MaxLeverage:     maxLev,
			SzDecimals:      szDec,
		}
	}
	return out, nil
}

func (a *TradeCollectorPGAdapter) UpsertUniverseCoin(ctx context.Context, coin trade_collector.UniverseCoin) error {
	maxLev := coin.MaxLeverage
	szDec := coin.SzDecimals
	if _, err := a.Store.UpsertUniverseCoin(ctx, pg.UpsertUniverseCoinParams{
		Network:         coin.Network,
		Coin:            coin.Coin,
		Tier:            coin.Tier,
		AssetClass:      coin.AssetClass,
		Dex:             coin.Dex,
		MarketType:      coin.MarketType,
		IsActive:        coin.IsActive,
		IsDelisted:      coin.IsDelisted,
		DayNtlVlmUsd:    coin.DayNtlVlmUSD,
		OpenInterestUsd: coin.OpenInterestUSD,
		MaxLeverage:     &maxLev,
		SzDecimals:      &szDec,
	}); err != nil {
		return fmt.Errorf("upsert universe coin: %w", err)
	}
	return nil
}

func toCollectorLease(r pg.CollectorShardLease) trade_collector.ShardLease {
	var ho, exp time.Time
	if r.HandoverAt != nil {
		ho = *r.HandoverAt
	}
	if r.LeaseExpiresAt != nil {
		exp = *r.LeaseExpiresAt
	}
	return trade_collector.ShardLease{
		ShardID:        r.ShardID,
		ServiceName:    r.ServiceName,
		ShardIndex:     r.ShardIndex,
		ShardCount:     r.ShardCount,
		Network:        r.Network,
		Owner:          r.Owner,
		DrainingOwner:  r.DrainingOwner,
		StandbyOwner:   r.StandbyOwner,
		FenceToken:     r.FenceToken,
		HandoverAt:     ho,
		LeaseExpiresAt: exp,
		AssignedCoins:  r.AssignedCoins,
	}
}

// TradeCollectorCHAdapter 将 ch.Client 适配为 trade_collector.CHWriter 与 ExtendedCHStore。
type TradeCollectorCHAdapter struct{ Client *ch.Client }

var (
	_ trade_collector.CHWriter        = (*TradeCollectorCHAdapter)(nil)
	_ trade_collector.ExtendedCHStore = (*TradeCollectorCHAdapter)(nil)
)

func (a *TradeCollectorCHAdapter) WriteFundingRates(ctx context.Context, rows []ch.FundingRateRow) error {
	return a.Client.WriteFundingRates(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderFills(ctx context.Context, rows []ch.TraderFillRow) error {
	return a.Client.WriteTraderFills(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderFundingPayments(ctx context.Context, rows []ch.TraderFundingPaymentRow) error {
	return a.Client.WriteTraderFundingPayments(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderLedgerUpdates(ctx context.Context, rows []ch.TraderLedgerUpdateRow) error {
	return a.Client.WriteTraderLedgerUpdates(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderPositionSnapshots(ctx context.Context, rows []ch.TraderPositionSnapshotRow) error {
	return a.Client.WriteTraderPositionSnapshots(ctx, rows)
}

func (a *TradeCollectorCHAdapter) DiscoverActiveTradersFromSlice(ctx context.Context, network string, fromMs int64, minFills, limit int) ([]ch.DiscoveredTrader, error) {
	return a.Client.DiscoverActiveTradersFromSlice(ctx, network, fromMs, minFills, limit)
}

func (a *TradeCollectorCHAdapter) ListRecentTraderFillAddresses(ctx context.Context, network string, limit int) ([]string, error) {
	return a.Client.ListRecentTraderFillAddresses(ctx, network, limit)
}

func (a *TradeCollectorCHAdapter) WriteMarketTradesSlice(ctx context.Context, rows []trade_collector.MarketTrade) error {
	chRows := make([]ch.MarketTradeSliceRow, len(rows))
	for i := range rows {
		chRows[i] = ch.MarketTradeSliceRow{
			Network:      rows[i].Network,
			Coin:         rows[i].Coin,
			Tid:          rows[i].TID,
			Side:         rows[i].Side,
			Px:           rows[i].Px,
			Sz:           rows[i].Sz,
			NotionalUSD:  rows[i].NotionalUSD,
			Buyer:        rows[i].Buyer,
			Seller:       rows[i].Seller,
			TakerAddress: rows[i].TakerAddress,
			MakerAddress: rows[i].MakerAddress,
			Hash:         rows[i].Hash,
			FillTimeMs:   rows[i].FillTimeMs,
			IngestedAtMs: rows[i].IngestedAtMs,
			IsWSSnapshot: rows[i].IsWSSnapshot,
			Source:       rows[i].Source,
		}
	}
	if err := a.Client.WriteMarketTradesSlice(ctx, chRows); err != nil {
		return fmt.Errorf("write market trades slice: %w", err)
	}
	return nil
}

func (a *TradeCollectorCHAdapter) WriteMarketCandles(ctx context.Context, rows []trade_collector.MarketCandle) error {
	chRows := make([]ch.MarketCandleRow, len(rows))
	for i := range rows {
		chRows[i] = ch.MarketCandleRow{
			Network:      rows[i].Network,
			Coin:         rows[i].Coin,
			Interval:     rows[i].Interval,
			OpenTimeMs:   rows[i].OpenTimeMs,
			CloseTimeMs:  rows[i].CloseTimeMs,
			Open:         rows[i].Open,
			High:         rows[i].High,
			Low:          rows[i].Low,
			Close:        rows[i].Close,
			Volume:       rows[i].Volume,
			QuoteVolume:  rows[i].QuoteVolume,
			TradeCount:   rows[i].TradeCount,
			IsClosed:     rows[i].IsClosed,
			IngestedAtMs: rows[i].IngestedAtMs,
			Source:       rows[i].Source,
		}
	}
	if err := a.Client.WriteMarketCandles(ctx, chRows); err != nil {
		return fmt.Errorf("write market candles: %w", err)
	}
	return nil
}

// WhaleIngestPGAdapter 将 pg.Store 适配为 whale_ingest.SignalOutboxStore。
type WhaleIngestPGAdapter struct{ Store *pg.Store }

var _ whale_ingest.SignalOutboxStore = (*WhaleIngestPGAdapter)(nil)

func (a *WhaleIngestPGAdapter) ListActiveWhales(ctx context.Context, signalNetwork whale_ingest.Network) ([]whale_ingest.WhaleKey, error) {
	rows, err := a.Store.ListActiveWhales(ctx)
	if err != nil {
		return nil, fmt.Errorf("list active whales: %w", err)
	}
	out := make([]whale_ingest.WhaleKey, 0, len(rows))
	for i := range rows {
		if whale_ingest.Network(rows[i].SignalNetwork) == signalNetwork {
			out = append(out, whale_ingest.WhaleKey{
				SignalNetwork: signalNetwork,
				WhaleAddress:  strings.ToLower(rows[i].WhaleAddress),
			})
		}
	}
	return out, nil
}

func (a *WhaleIngestPGAdapter) PersistBundle(ctx context.Context, bundle whale_ingest.SignalPersistenceBundle) (string, bool, error) {
	var sigID string
	inserted := false
	err := a.Store.RunInTx(ctx, func(txCtx context.Context) error {
		sig, sErr := a.Store.InsertSignalOnConflictDoNothing(txCtx, pg.InsertSignalParams{
			SignalNetwork:  string(bundle.Fill.SignalNetwork),
			WhaleAddress:   strings.ToLower(bundle.Fill.WhaleAddress),
			Coin:           bundle.Fill.Coin,
			SourceTid:      bundle.Fill.SourceTID,
			LegSeq:         bundle.Fill.LegSeq,
			SignalKind:     string(bundle.Fill.SignalKind),
			Side:           bundle.Fill.Side,
			WhalePx:        bundle.Fill.Px,
			WhaleSz:        bundle.Fill.Sz,
			ClosedPnlUsdc:  bundle.Fill.ClosedPnl,
			SignalTimeMs:   bundle.Fill.SignalTimeMs,
			IngestedAtMs:   bundle.Fill.IngestedAtMs,
			IngestSource:   bundle.Fill.IngestSource,
			DispatchLane:   string(bundle.DispatchLane),
			DispatchStatus: bundle.DispatchStatus,
			ContractDigest: bundle.ContractDigest,
			OutboxEventID:  bundle.PrimaryOutboxID,
			RawPayload:     bundle.Fill.RawPayload,
		})
		if sErr != nil {
			if pg.IsNotFound(sErr) {
				return nil
			}
			return fmt.Errorf("insert signal: %w", sErr)
		}
		sigID = sig.ID
		inserted = true
		for _, rec := range bundle.OutboxRecords {
			if _, oErr := a.Store.InsertMsgOutbox(txCtx, pg.InsertMsgOutboxParams{
				EventID:           rec.EventID,
				StreamName:        rec.StreamName,
				Subject:           rec.Subject,
				ContractDigest:    rec.ContractDigest,
				SchemaFingerprint: rec.SchemaFingerprint,
				ContentType:       rec.ContentType,
				HeadersJSON:       rec.HeadersJSON,
				PayloadPB:         rec.PayloadPB,
			}); oErr != nil && !pg.IsNotFound(oErr) {
				return fmt.Errorf("insert signal outbox %s: %w", rec.EventID, oErr)
			}
		}
		return nil
	})
	if err != nil {
		return "", false, fmt.Errorf("persist whale signal bundle: %w", err)
	}
	return sigID, inserted, nil
}

func (a *WhaleIngestPGAdapter) LoadWatermark(ctx context.Context, key whale_ingest.WhaleKey) (int64, bool, error) {
	row, err := a.Store.GetSyncWatermark(ctx, whale_ingest.WatermarkTaskType, string(key.SignalNetwork), strings.ToLower(key.WhaleAddress))
	if err != nil {
		if pg.IsNotFound(err) {
			return 0, false, nil
		}
		return 0, false, fmt.Errorf("load whale watermark: %w", err)
	}
	if row.LastSyncedTimeMs == nil {
		return 0, false, nil
	}
	return *row.LastSyncedTimeMs, true, nil
}

func (a *WhaleIngestPGAdapter) AdvanceWatermark(ctx context.Context, key whale_ingest.WhaleKey, syncedTimeMs int64) error {
	if _, err := a.Store.AdvanceSyncWatermarkMonotonic(ctx, pg.AdvanceSyncWatermarkParams{
		TaskType:           whale_ingest.WatermarkTaskType,
		Network:            string(key.SignalNetwork),
		ScopeKey:           strings.ToLower(key.WhaleAddress),
		LastSyncedTimeMs:   &syncedTimeMs,
		RecordsSyncedDelta: 0,
	}); err != nil {
		return fmt.Errorf("advance whale watermark: %w", err)
	}
	return nil
}

func (a *WhaleIngestPGAdapter) MarkWatermarkFailed(ctx context.Context, key whale_ingest.WhaleKey, errMsg string) error {
	if err := a.Store.MarkSyncWatermarkFailed(ctx, whale_ingest.WatermarkTaskType, string(key.SignalNetwork), strings.ToLower(key.WhaleAddress), errMsg); err != nil {
		return fmt.Errorf("mark whale watermark failed: %w", err)
	}
	return nil
}

// IntelPGAdapter 将 pg.Store 适配为 intel_scraper.ConfigLoader 与 OutboxWriter。
type IntelPGAdapter struct{ Store *pg.Store }

// GetActiveRuntimeConfigJSON 读取 ops.runtime_configs 当前激活热调配置 JSON。
func (a *IntelPGAdapter) GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error) {
	row, err := a.Store.GetActiveRuntimeConfig(ctx, namespace)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active runtime config %s: %w", namespace, err)
	}
	return row.ValueJSON, nil
}

var (
	_ intel_scraper.ConfigLoader = (*IntelPGAdapter)(nil)
	_ intel_scraper.OutboxWriter = (*IntelPGAdapter)(nil)
)

func (a *IntelPGAdapter) ListSources(ctx context.Context) ([]intel_scraper.SourceConfig, error) {
	rows, err := a.Store.ListIntelSources(ctx)
	if err != nil {
		return nil, fmt.Errorf("list intel sources: %w", err)
	}
	out := make([]intel_scraper.SourceConfig, len(rows))
	for i := range rows {
		var meta map[string]any
		if len(rows[i].MetaJSON) > 0 {
			if uErr := json.Unmarshal(rows[i].MetaJSON, &meta); uErr != nil {
				return nil, fmt.Errorf("unmarshal intel source meta %s: %w", rows[i].SourceKey, uErr)
			}
		}
		out[i] = intel_scraper.SourceConfig{
			SourceKey:       rows[i].SourceKey,
			Name:            rows[i].Name,
			SourceCategory:  rows[i].SourceCategory,
			Lang:            rows[i].Lang,
			SourceURL:       rows[i].SourceURL,
			PollIntervalSec: int(rows[i].PollIntervalSec),
			PubLagMs:        rows[i].PubLagMs,
			Enabled:         rows[i].Enabled,
			MetaJSON:        meta,
		}
	}
	return out, nil
}

func (a *IntelPGAdapter) ListActiveCategories(ctx context.Context) ([]intel_scraper.CategoryTaxonomy, error) {
	rows, err := a.Store.ListActiveIntelCategories(ctx)
	if err != nil {
		return nil, fmt.Errorf("list active intel categories: %w", err)
	}
	out := make([]intel_scraper.CategoryTaxonomy, len(rows))
	for i := range rows {
		w, _ := rows[i].RiskWeight.Float64()
		out[i] = intel_scraper.CategoryTaxonomy{
			EventCategory:      rows[i].EventCategory,
			NameZh:             rows[i].NameZh,
			NameEn:             rows[i].NameEn,
			DefaultImpactScope: rows[i].DefaultImpactScope,
			DefaultPubLagMs:    rows[i].DefaultPubLagMs,
			RiskWeight:         w,
			DefaultSeverity:    uint8(max(rows[i].DefaultSeverity, 0)), //nolint:gosec // 严重度非负
			IsActive:           rows[i].IsActive,
		}
	}
	return out, nil
}

func (a *IntelPGAdapter) ListActiveAssetAliases(ctx context.Context, network string) ([]intel_scraper.AssetAlias, error) {
	rows, err := a.Store.ListActiveIntelAssetAliases(ctx, network)
	if err != nil {
		return nil, fmt.Errorf("list active intel asset aliases: %w", err)
	}
	out := make([]intel_scraper.AssetAlias, len(rows))
	for i := range rows {
		out[i] = intel_scraper.AssetAlias{
			Network:         rows[i].Network,
			AliasNormalized: rows[i].AliasNormalized,
			AliasRaw:        rows[i].AliasRaw,
			AssetSymbol:     rows[i].AssetSymbol,
			AssetClass:      rows[i].AssetClass,
			Lang:            rows[i].Lang,
			MatchMode:       rows[i].MatchMode,
			Priority:        int(rows[i].Priority),
			IsActive:        rows[i].IsActive,
		}
	}
	return out, nil
}

func (a *IntelPGAdapter) UpdateSourceHealth(ctx context.Context, sourceKey string, succeeded bool, itemsSynced int64, lastError string) error {
	if err := a.Store.UpdateIntelSourceHealth(ctx, pg.UpdateIntelSourceHealthParams{
		SourceKey:       sourceKey,
		Succeeded:       succeeded,
		SyncedItemDelta: itemsSynced,
		LastError:       lastError,
	}); err != nil {
		return fmt.Errorf("update intel source health: %w", err)
	}
	return nil
}

func (a *IntelPGAdapter) InsertOutboxEvent(ctx context.Context, evt intel_scraper.OutboxEvent) error {
	hdrBytes, err := json.Marshal(evt.Headers)
	if err != nil {
		return fmt.Errorf("marshal intel outbox headers: %w", err)
	}
	if _, err = a.Store.InsertMsgOutbox(ctx, pg.InsertMsgOutboxParams{
		EventID:           evt.EventID,
		StreamName:        evt.StreamName,
		Subject:           evt.Subject,
		ContractDigest:    evt.ContractDigest,
		SchemaFingerprint: evt.SchemaFingerprint,
		ContentType:       evt.ContentType,
		HeadersJSON:       hdrBytes,
		PayloadPB:         evt.PayloadPB,
	}); err != nil && !pg.IsNotFound(err) {
		return fmt.Errorf("insert intel outbox: %w", err)
	}
	return nil
}

// IntelCHAdapter 将 ch.Client 适配为 intel_scraper.MediaWriter。
type IntelCHAdapter struct{ Client *ch.Client }

var _ intel_scraper.MediaWriter = (*IntelCHAdapter)(nil)

func (a *IntelCHAdapter) WriteMediaItems(ctx context.Context, items []intel_scraper.MediaItem) error {
	rows := make([]ch.IntelMediaItemRow, len(items))
	for i := range items {
		rows[i] = ch.IntelMediaItemRow{
			ItemID:                 items[i].ItemID,
			Source:                 items[i].Source,
			SourceCategory:         items[i].SourceCategory,
			SourceItemID:           items[i].SourceItemID,
			Lang:                   items[i].Lang,
			PublishedAtMs:          items[i].PublishedAtMs,
			IngestedAtMs:           items[i].IngestedAtMs,
			EffectiveAvailableAtMs: items[i].EffectiveAvailableAtMs,
			PubLagMs:               items[i].PubLagMs,
			IsBackfilled:           items[i].IsBackfilled,
			CanonicalURL:           items[i].CanonicalURL,
			RawTitle:               items[i].RawTitle,
			RawSummary:             items[i].RawSummary,
			TitleHash:              items[i].TitleHash,
			EventDedupBucket:       items[i].EventDedupBucket,
			EventCategory:          items[i].EventCategory,
			ImpactScope:            items[i].ImpactScope,
			PrimaryAsset:           items[i].PrimaryAsset,
			AssetClass:             items[i].AssetClass,
			SeverityLevel:          items[i].SeverityLevel,
			SentimentScore:         items[i].SentimentScore,
			AssetTags:              items[i].AssetTags,
			ClassifierHash:         items[i].ClassifierHash,
		}
	}
	if err := a.Client.WriteIntelMediaItems(ctx, rows); err != nil {
		return fmt.Errorf("write intel media items: %w", err)
	}
	return nil
}

func (a *IntelCHAdapter) WriteAssetCategoryEvents(ctx context.Context, events []intel_scraper.AssetCategoryEvent) error {
	if len(events) == 0 {
		return nil
	}
	rows := make([]ch.IntelAssetCategoryEventRow, len(events))
	for i := range events {
		rows[i] = ch.IntelAssetCategoryEventRow{
			ItemID:                 events[i].ItemID,
			Source:                 events[i].Source,
			AssetSymbol:            events[i].AssetSymbol,
			EventCategory:          events[i].EventCategory,
			SourceCategory:         events[i].SourceCategory,
			AssetClass:             events[i].AssetClass,
			ImpactScope:            events[i].ImpactScope,
			SeverityLevel:          events[i].SeverityLevel,
			SentimentScore:         events[i].SentimentScore,
			EventDedupBucket:       events[i].EventDedupBucket,
			PublishedAtMs:          events[i].PublishedAtMs,
			IngestedAtMs:           events[i].IngestedAtMs,
			EffectiveAvailableAtMs: events[i].EffectiveAvailableAtMs,
			IsBackfilled:           events[i].IsBackfilled,
			ClassifierHash:         events[i].ClassifierHash,
		}
	}
	if err := a.Client.WriteIntelAssetCategoryEvents(ctx, rows); err != nil {
		return fmt.Errorf("write intel asset category events: %w", err)
	}
	return nil
}

func (a *IntelCHAdapter) WriteMacroIndices(ctx context.Context, items []intel_scraper.MacroIndexItem) error {
	if len(items) == 0 {
		return nil
	}
	rows := make([]ch.IntelMacroIndexRow, len(items))
	for i := range items {
		rows[i] = ch.IntelMacroIndexRow{
			IndexName:              items[i].IndexName,
			ValueNum:               items[i].ValueNum,
			Classification:         items[i].Classification,
			PublishedAtMs:          items[i].PublishedAtMs,
			IngestedAtMs:           items[i].IngestedAtMs,
			EffectiveAvailableAtMs: items[i].EffectiveAvailableAtMs,
			IsBackfilled:           items[i].IsBackfilled,
			Source:                 items[i].Source,
		}
	}
	if err := a.Client.WriteIntelMacroIndices(ctx, rows); err != nil {
		return fmt.Errorf("write intel macro indices: %w", err)
	}
	return nil
}
