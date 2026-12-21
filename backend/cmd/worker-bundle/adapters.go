package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/workers/audit_logger"
	"echelonfi/internal/workers/decision_worker"
	"echelonfi/internal/workers/intel_scraper"
	"echelonfi/internal/workers/outbox_relay"
	"echelonfi/internal/workers/radar_worker"
	"echelonfi/internal/workers/trade_collector"
	"echelonfi/internal/workers/whale_ingest"
)

// outboxStoreAdapter 将 pg.Store 适配为 outbox_relay.Store。
type outboxStoreAdapter struct{ store *pg.Store }

var _ outbox_relay.Store = (*outboxStoreAdapter)(nil)

func (a *outboxStoreAdapter) ClaimBatch(ctx context.Context, lockedBy string, contractDigests []string, limit int32) ([]outbox_relay.OutboxMessage, error) {
	rows, err := a.store.ClaimMsgOutboxBatch(ctx, lockedBy, contractDigests, limit)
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

func (a *outboxStoreAdapter) MarkSent(ctx context.Context, eventID string) error {
	if err := a.store.MarkMsgOutboxSent(ctx, eventID); err != nil {
		return fmt.Errorf("mark outbox sent: %w", err)
	}
	return nil
}

func (a *outboxStoreAdapter) MarkRetry(ctx context.Context, eventID string, retryDelaySec int32, lastError string) error {
	if err := a.store.MarkMsgOutboxRetry(ctx, eventID, retryDelaySec, lastError); err != nil {
		return fmt.Errorf("mark outbox retry: %w", err)
	}
	return nil
}

func (a *outboxStoreAdapter) MarkDead(ctx context.Context, eventID, lastError string) error {
	if err := a.store.MarkMsgOutboxDead(ctx, eventID, lastError); err != nil {
		return fmt.Errorf("mark outbox dead: %w", err)
	}
	return nil
}

// auditCHAdapter 将 ch.Client 适配为 audit_logger.CHLogWriter。
type auditCHAdapter struct{ client *ch.Client }

var _ audit_logger.CHLogWriter = (*auditCHAdapter)(nil)

func (a *auditCHAdapter) WriteUserOperationLogs(ctx context.Context, rows []audit_logger.UserOperationLog) error {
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
	if err := a.client.WriteAuditEvents(ctx, chRows); err != nil {
		return fmt.Errorf("write audit events: %w", err)
	}
	return nil
}

// tradeCollectorPGAdapter 将 pg.Store 适配为 trade_collector.LeaseStore。
type tradeCollectorPGAdapter struct{ store *pg.Store }

var _ trade_collector.LeaseStore = (*tradeCollectorPGAdapter)(nil)

func (a *tradeCollectorPGAdapter) ClaimShardLease(ctx context.Context, shardID, serviceName string, shardIndex, shardCount int32, network, owner string, ttlSec int32) (trade_collector.ShardLease, error) {
	row, err := a.store.ClaimShardLease(ctx, pg.ClaimShardLeaseParams{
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

func (a *tradeCollectorPGAdapter) RenewShardLease(ctx context.Context, shardID, owner string, fenceToken int64, ttlSec, assignedCoins int32) (trade_collector.ShardLease, error) {
	row, err := a.store.RenewShardLease(ctx, pg.RenewShardLeaseParams{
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

func (a *tradeCollectorPGAdapter) ClearShardDrainingOwner(ctx context.Context, shardID, drainingOwner string) error {
	if err := a.store.ClearShardDrainingOwner(ctx, shardID, drainingOwner); err != nil {
		return fmt.Errorf("clear shard draining owner: %w", err)
	}
	return nil
}

func (a *tradeCollectorPGAdapter) CountActiveShardHandovers(ctx context.Context, serviceName string) (int64, error) {
	cnt, err := a.store.CountActiveShardHandovers(ctx, serviceName)
	if err != nil {
		return 0, fmt.Errorf("count active shard handovers: %w", err)
	}
	return cnt, nil
}

func (a *tradeCollectorPGAdapter) GetSyncWatermark(ctx context.Context, taskType, network, scopeKey string) (trade_collector.SyncWatermark, bool, error) {
	row, err := a.store.GetSyncWatermark(ctx, taskType, network, scopeKey)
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

func (a *tradeCollectorPGAdapter) AdvanceSyncWatermarkMonotonic(ctx context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64) error {
	var lPtr, ePtr *int64
	if lastSyncedMs > 0 {
		lPtr = &lastSyncedMs
	}
	if earliestMs > 0 {
		ePtr = &earliestMs
	}
	if _, err := a.store.AdvanceSyncWatermarkMonotonic(ctx, pg.AdvanceSyncWatermarkParams{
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

func (a *tradeCollectorPGAdapter) MarkSyncWatermarkFailed(ctx context.Context, taskType, network, scopeKey, lastErr string) error {
	if err := a.store.MarkSyncWatermarkFailed(ctx, taskType, network, scopeKey, lastErr); err != nil {
		return fmt.Errorf("mark sync watermark failed: %w", err)
	}
	return nil
}

func (a *tradeCollectorPGAdapter) ListActiveUniverseCoins(ctx context.Context, network string) ([]trade_collector.UniverseCoin, error) {
	rows, err := a.store.ListActiveUniverseCoins(ctx, network)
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

func (a *tradeCollectorPGAdapter) UpsertUniverseCoin(ctx context.Context, coin trade_collector.UniverseCoin) error {
	maxLev := coin.MaxLeverage
	szDec := coin.SzDecimals
	if _, err := a.store.UpsertUniverseCoin(ctx, pg.UpsertUniverseCoinParams{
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

// tradeCollectorCHAdapter 将 ch.Client 适配为 trade_collector.CHWriter。
type tradeCollectorCHAdapter struct{ client *ch.Client }

var _ trade_collector.CHWriter = (*tradeCollectorCHAdapter)(nil)

func (a *tradeCollectorCHAdapter) WriteMarketTradesSlice(ctx context.Context, rows []trade_collector.MarketTrade) error {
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
	if err := a.client.WriteMarketTradesSlice(ctx, chRows); err != nil {
		return fmt.Errorf("write market trades slice: %w", err)
	}
	return nil
}

func (a *tradeCollectorCHAdapter) WriteMarketCandles(ctx context.Context, rows []trade_collector.MarketCandle) error {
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
	if err := a.client.WriteMarketCandles(ctx, chRows); err != nil {
		return fmt.Errorf("write market candles: %w", err)
	}
	return nil
}

// whaleIngestPGAdapter 将 pg.Store 适配为 whale_ingest.SignalOutboxStore。
type whaleIngestPGAdapter struct{ store *pg.Store }

var _ whale_ingest.SignalOutboxStore = (*whaleIngestPGAdapter)(nil)

func (a *whaleIngestPGAdapter) ListActiveWhales(ctx context.Context, signalNetwork whale_ingest.Network) ([]whale_ingest.WhaleKey, error) {
	rows, err := a.store.ListActiveWhales(ctx)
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

func (a *whaleIngestPGAdapter) PersistBundle(ctx context.Context, bundle whale_ingest.SignalPersistenceBundle) (string, bool, error) {
	var sigID string
	inserted := false
	err := a.store.RunInTx(ctx, func(txCtx context.Context) error {
		sig, sErr := a.store.InsertSignalOnConflictDoNothing(txCtx, pg.InsertSignalParams{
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
			if _, oErr := a.store.InsertMsgOutbox(txCtx, pg.InsertMsgOutboxParams{
				EventID:           rec.EventID,
				StreamName:        rec.StreamName,
				Subject:           rec.Subject,
				ContractDigest:    rec.ContractDigest,
				SchemaFingerprint: rec.SchemaFingerprint,
				ContentType:       rec.ContentType,
				HeadersJSON:       rec.HeadersJSON,
				PayloadPB:         rec.PayloadPB,
			}); oErr != nil {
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

func (a *whaleIngestPGAdapter) LoadWatermark(ctx context.Context, key whale_ingest.WhaleKey) (int64, bool, error) {
	row, err := a.store.GetSyncWatermark(ctx, "whale_user_fills", string(key.SignalNetwork), strings.ToLower(key.WhaleAddress))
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

func (a *whaleIngestPGAdapter) AdvanceWatermark(ctx context.Context, key whale_ingest.WhaleKey, syncedTimeMs int64) error {
	if _, err := a.store.AdvanceSyncWatermarkMonotonic(ctx, pg.AdvanceSyncWatermarkParams{
		TaskType:           "whale_user_fills",
		Network:            string(key.SignalNetwork),
		ScopeKey:           strings.ToLower(key.WhaleAddress),
		LastSyncedTimeMs:   &syncedTimeMs,
		RecordsSyncedDelta: 1,
	}); err != nil {
		return fmt.Errorf("advance whale watermark: %w", err)
	}
	return nil
}

func (a *whaleIngestPGAdapter) MarkWatermarkFailed(ctx context.Context, key whale_ingest.WhaleKey, errMsg string) error {
	if err := a.store.MarkSyncWatermarkFailed(ctx, "whale_user_fills", string(key.SignalNetwork), strings.ToLower(key.WhaleAddress), errMsg); err != nil {
		return fmt.Errorf("mark whale watermark failed: %w", err)
	}
	return nil
}

// intelPGAdapter 将 pg.Store 适配为 intel_scraper.ConfigLoader 与 OutboxWriter。
type intelPGAdapter struct{ store *pg.Store }

var (
	_ intel_scraper.ConfigLoader = (*intelPGAdapter)(nil)
	_ intel_scraper.OutboxWriter = (*intelPGAdapter)(nil)
)

func (a *intelPGAdapter) ListSources(ctx context.Context) ([]intel_scraper.SourceConfig, error) {
	rows, err := a.store.ListIntelSources(ctx)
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

func (a *intelPGAdapter) ListActiveCategories(ctx context.Context) ([]intel_scraper.CategoryTaxonomy, error) {
	rows, err := a.store.ListActiveIntelCategories(ctx)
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

func (a *intelPGAdapter) ListActiveAssetAliases(ctx context.Context, network string) ([]intel_scraper.AssetAlias, error) {
	rows, err := a.store.ListActiveIntelAssetAliases(ctx, network)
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

func (a *intelPGAdapter) UpdateSourceHealth(ctx context.Context, sourceKey string, succeeded bool, itemsSynced int64, lastError string) error {
	if err := a.store.UpdateIntelSourceHealth(ctx, pg.UpdateIntelSourceHealthParams{
		SourceKey:       sourceKey,
		Succeeded:       succeeded,
		SyncedItemDelta: itemsSynced,
		LastError:       lastError,
	}); err != nil {
		return fmt.Errorf("update intel source health: %w", err)
	}
	return nil
}

func (a *intelPGAdapter) InsertOutboxEvent(ctx context.Context, evt intel_scraper.OutboxEvent) error {
	hdrBytes, err := json.Marshal(evt.Headers)
	if err != nil {
		return fmt.Errorf("marshal intel outbox headers: %w", err)
	}
	if _, err = a.store.InsertMsgOutbox(ctx, pg.InsertMsgOutboxParams{
		EventID:           evt.EventID,
		StreamName:        evt.StreamName,
		Subject:           evt.Subject,
		ContractDigest:    evt.ContractDigest,
		SchemaFingerprint: evt.SchemaFingerprint,
		ContentType:       evt.ContentType,
		HeadersJSON:       hdrBytes,
		PayloadPB:         evt.PayloadPB,
	}); err != nil {
		return fmt.Errorf("insert intel outbox: %w", err)
	}
	return nil
}

// intelCHAdapter 将 ch.Client 适配为 intel_scraper.MediaWriter。
type intelCHAdapter struct{ client *ch.Client }

var _ intel_scraper.MediaWriter = (*intelCHAdapter)(nil)

func (a *intelCHAdapter) WriteMediaItems(ctx context.Context, items []intel_scraper.MediaItem) error {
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
	if err := a.client.WriteIntelMediaItems(ctx, rows); err != nil {
		return fmt.Errorf("write intel media items: %w", err)
	}
	return nil
}

func (a *intelCHAdapter) WriteAssetCategoryEvents(_ context.Context, events []intel_scraper.AssetCategoryEvent) error {
	if len(events) == 0 {
		return nil
	}
	return errors.New("ch.Client WriteAssetCategoryEvents facade not yet exposed")
}

func (a *intelCHAdapter) WriteMacroIndices(_ context.Context, items []intel_scraper.MacroIndexItem) error {
	if len(items) == 0 {
		return nil
	}
	return errors.New("ch.Client WriteMacroIndices facade not yet exposed")
}

// decisionPGAdapter 将 pg.Store 适配为 decision_worker 的 SkillStore / PromptCacheStore / OutboxWriter。
type decisionPGAdapter struct{ store *pg.Store }

var (
	_ decision_worker.SkillStore       = (*decisionPGAdapter)(nil)
	_ decision_worker.PromptCacheStore = (*decisionPGAdapter)(nil)
	_ decision_worker.OutboxWriter     = (*decisionPGAdapter)(nil)
)

func (a *decisionPGAdapter) ListActiveSkills(ctx context.Context) ([]decision_worker.PromptSkill, error) {
	rows, err := a.store.ListActivePromptSkills(ctx)
	if err != nil {
		return nil, fmt.Errorf("list active prompt skills: %w", err)
	}
	out := make([]decision_worker.PromptSkill, len(rows))
	for i := range rows {
		out[i] = decision_worker.PromptSkill{
			SkillID:            rows[i].SkillID,
			SkillDigest:        rows[i].SkillDigest,
			Name:               rows[i].Name,
			Category:           rows[i].Category,
			Priority:           rows[i].Priority,
			TriggerDSL:         rows[i].TriggerDSL,
			PromptBlockEn:      rows[i].PromptBlockEn,
			CounterExamplesEn:  rows[i].CounterExamplesEn,
			IncompatibleSkills: rows[i].IncompatibleSkills,
			MaxTokens:          rows[i].MaxTokens,
		}
	}
	return out, nil
}

func (a *decisionPGAdapter) Get(ctx context.Context, promptHash, modelName, questionsHash string) (decision_worker.PromptCacheEntry, bool, error) {
	row, err := a.store.GetPromptCache(ctx, promptHash, modelName, questionsHash)
	if err != nil {
		if pg.IsNotFound(err) {
			return decision_worker.PromptCacheEntry{}, false, nil
		}
		return decision_worker.PromptCacheEntry{}, false, fmt.Errorf("get prompt cache: %w", err)
	}
	return decision_worker.PromptCacheEntry{
		PromptHash:    row.PromptHash,
		ModelName:     row.ModelName,
		QuestionsHash: row.QuestionsHash,
		ResponseJSON:  row.ResponseJSON,
		LatencyMs:     row.LatencyMs,
		CachedAt:      row.CachedAt,
	}, true, nil
}

func (a *decisionPGAdapter) RecordHit(ctx context.Context, promptHash, modelName, questionsHash string) error {
	if err := a.store.RecordPromptCacheHit(ctx, promptHash, modelName, questionsHash); err != nil {
		return fmt.Errorf("record prompt cache hit: %w", err)
	}
	return nil
}

func (a *decisionPGAdapter) InsertDoNothing(ctx context.Context, entry decision_worker.PromptCacheEntry) (int64, error) {
	n, err := a.store.InsertPromptCacheDoNothing(ctx, pg.InsertPromptCacheParams{
		PromptHash:    entry.PromptHash,
		ModelName:     entry.ModelName,
		QuestionsHash: entry.QuestionsHash,
		ResponseJSON:  entry.ResponseJSON,
		LatencyMs:     entry.LatencyMs,
		CachedAt:      entry.CachedAt,
	})
	if err != nil {
		return 0, fmt.Errorf("insert prompt cache: %w", err)
	}
	return n, nil
}

func (a *decisionPGAdapter) InsertOutbox(ctx context.Context, rec decision_worker.OutboxRecord) error {
	if _, err := a.store.InsertMsgOutbox(ctx, pg.InsertMsgOutboxParams{
		EventID:           rec.EventID,
		StreamName:        rec.StreamName,
		Subject:           rec.Subject,
		ContractDigest:    rec.ContractDigest,
		SchemaFingerprint: rec.SchemaFingerprint,
		ContentType:       rec.ContentType,
		HeadersJSON:       rec.HeadersJSON,
		PayloadPB:         rec.PayloadPB,
	}); err != nil {
		return fmt.Errorf("insert decision outbox: %w", err)
	}
	return nil
}

// radarPGAdapter 将 pg.Store 适配为 radar_worker.RadarStore。
type radarPGAdapter struct{ store *pg.Store }

var _ radar_worker.RadarStore = (*radarPGAdapter)(nil)

func (a *radarPGAdapter) GetActiveFilterRuleset(ctx context.Context) (*radar_worker.FilterRuleset, error) {
	row, err := a.store.GetActiveFilterRuleset(ctx)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active filter ruleset: %w", err)
	}
	var rs radar_worker.FilterRuleset
	rs.RulesetHash = row.RulesetHash
	rs.Name = row.Name
	if len(row.PreFilterConfig) > 0 {
		if uErr := json.Unmarshal(row.PreFilterConfig, &rs.PreFilterConfig); uErr != nil {
			return nil, fmt.Errorf("unmarshal pre_filter_config: %w", uErr)
		}
	}
	if len(row.AntiCheatThresholds) > 0 {
		if uErr := json.Unmarshal(row.AntiCheatThresholds, &rs.AntiCheatThresholds); uErr != nil {
			return nil, fmt.Errorf("unmarshal anti_cheat_thresholds: %w", uErr)
		}
	}
	if len(row.CopyabilityWeights) > 0 {
		if uErr := json.Unmarshal(row.CopyabilityWeights, &rs.CopyabilityWeights); uErr != nil {
			return nil, fmt.Errorf("unmarshal copyability_weights: %w", uErr)
		}
	}
	if len(row.StyleClassifierConfig) > 0 {
		if uErr := json.Unmarshal(row.StyleClassifierConfig, &rs.StyleClassifierConfig); uErr != nil {
			return nil, fmt.Errorf("unmarshal style_classifier_config: %w", uErr)
		}
	}
	return &rs, nil
}

func (a *radarPGAdapter) GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error) {
	row, err := a.store.GetActiveRuntimeConfig(ctx, namespace)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active runtime config: %w", err)
	}
	return row.ValueJSON, nil
}

func (a *radarPGAdapter) ListTraderCandidates(ctx context.Context, network string, limit int) ([]radar_worker.TraderCandidate, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := a.store.ListTraderCandidatesByQueue(ctx, network, "completed", int32(limit)) //nolint:gosec // 上方限制合理
	if err != nil {
		return nil, fmt.Errorf("list trader candidates: %w", err)
	}
	out := make([]radar_worker.TraderCandidate, len(rows))
	for i := range rows {
		var reasons []string
		if len(rows[i].AntiCheatReasons) > 0 {
			if uErr := json.Unmarshal(rows[i].AntiCheatReasons, &reasons); uErr != nil {
				return nil, fmt.Errorf("unmarshal anti_cheat_reasons: %w", uErr)
			}
		}
		var copyScore float64
		if rows[i].CopyabilityScore != nil {
			copyScore = *rows[i].CopyabilityScore
		}
		out[i] = radar_worker.TraderCandidate{
			Network:                rows[i].Network,
			Address:                rows[i].Address,
			DiscoverySource:        rows[i].DiscoverySource,
			FirstSeenMs:            rows[i].FirstSeenMs,
			LastSeenMs:             rows[i].LastSeenMs,
			StreamFillCount24h:     int(rows[i].StreamFillCount24h),
			StreamActiveMinutes24h: int(rows[i].StreamActiveMinutes24h),
			StreamDistinctCoins24h: int(rows[i].StreamDistinctCoins24h),
			StreamNotionalUSD24h:   rows[i].StreamNotionalUsd24h,
			StreamMaxSingleNtlUSD:  rows[i].StreamMaxSingleNtlUsd,
			PriorityScore:          rows[i].PriorityScore,
			BackfillStatus:         rows[i].BackfillStatus,
			FillsEarliestMs:        rows[i].FillsEarliestMs,
			FillsLatestMs:          rows[i].FillsLatestMs,
			FillsCount90d:          int(rows[i].FillsCount90d),
			AntiCheatStatus:        rows[i].AntiCheatStatus,
			AntiCheatReasons:       reasons,
			CopyabilityScore:       copyScore,
			StyleTag:               rows[i].StyleTag,
			RulesetHash:            rows[i].RulesetHash,
			MetricsSnapshot:        rows[i].MetricsSnapshot,
		}
	}
	return out, nil
}

func (a *radarPGAdapter) UpsertWhale(ctx context.Context, w radar_worker.WhaleRecord) error {
	score := w.Score
	winRate := w.WinRate
	retRate := w.RetentionRate60s
	maxDD := w.MaxDrawdown
	avgLev := w.AvgLeverage
	copyScore := w.CopyabilityScore
	pnl := w.PnL90dUSDC
	if _, err := a.store.UpsertWhale(ctx, pg.UpsertWhaleParams{
		Address:          strings.ToLower(w.Address),
		Source:           w.Source,
		Status:           w.Status,
		Tier:             w.Tier,
		StyleTag:         w.StyleTag,
		Score:            &score,
		CopyabilityScore: &copyScore,
		AntiCheatStatus:  w.AntiCheatStatus,
		Pnl90dUsdc:       &pnl,
		WinRate:          &winRate,
		RetentionRate60s: &retRate,
		MaxDrawdown:      &maxDD,
		AvgLeverage:      &avgLev,
		RulesetHash:      w.RulesetHash,
		DemotionReason:   w.DemotionReason,
		MetricsSnapshot:  w.MetricsSnapshot,
	}); err != nil {
		return fmt.Errorf("upsert whale: %w", err)
	}
	return nil
}

func (a *radarPGAdapter) UpsertTraderCandidate(ctx context.Context, c radar_worker.TraderCandidate) error {
	if _, err := a.store.UpsertTraderCandidate(ctx, pg.UpsertTraderCandidateParams{
		Network:                c.Network,
		Address:                strings.ToLower(c.Address),
		DiscoverySource:        c.DiscoverySource,
		FirstSeenMs:            c.FirstSeenMs,
		LastSeenMs:             c.LastSeenMs,
		StreamFillCount24h:     int32(c.StreamFillCount24h),     //nolint:gosec // 合理计数
		StreamActiveMinutes24h: int32(c.StreamActiveMinutes24h), //nolint:gosec // 合理计数
		StreamDistinctCoins24h: int32(c.StreamDistinctCoins24h), //nolint:gosec // 合理计数
		StreamNotionalUsd24h:   c.StreamNotionalUSD24h,
		StreamMaxSingleNtlUsd:  c.StreamMaxSingleNtlUSD,
		StreamTakerRatio:       c.StreamTakerRatio,
		PriorityScore:          c.PriorityScore,
		BackfillStatus:         c.BackfillStatus,
	}); err != nil {
		return fmt.Errorf("upsert trader candidate: %w", err)
	}
	return nil
}

func (a *radarPGAdapter) InsertCandidatePoolDailySnapshot(ctx context.Context, s radar_worker.DailySnapshotRecord) error {
	if err := a.store.InsertCandidatePoolDailySnapshot(ctx, pg.InsertCandidatePoolDailySnapshotParams{
		SnapshotDate:   s.SnapshotDate,
		Network:        s.Network,
		Address:        strings.ToLower(s.Address),
		FirstSeenMs:    s.FirstSeenMs,
		BackfillStatus: s.BackfillStatus,
		RulesetHash:    s.RulesetHash,
	}); err != nil {
		return fmt.Errorf("insert candidate pool daily snapshot: %w", err)
	}
	return nil
}

// radarCHAdapter 将 ch.Client 适配为 radar_worker.CHViewReader。
type radarCHAdapter struct{ client *ch.Client }

var _ radar_worker.CHViewReader = (*radarCHAdapter)(nil)

func (a *radarCHAdapter) QueryTraderFillsDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]radar_worker.TraderFill, error) {
	rows, err := a.client.ReadWhaleFillsPIT(ctx, ch.WhaleFillsPITQuery{
		Network:       network,
		TraderAddress: trader,
		FromMs:        fromMs,
		CutoffMs:      toMs,
		Limit:         10000,
	})
	if err != nil {
		return nil, fmt.Errorf("query trader fills dedup: %w", err)
	}
	out := make([]radar_worker.TraderFill, len(rows))
	for i := range rows {
		px, _ := rows[i].Px.Float64()
		sz, _ := rows[i].Sz.Float64()
		ntl, _ := rows[i].NotionalUSD.Float64()
		sp, _ := rows[i].StartPosition.Float64()
		pnl, _ := rows[i].ClosedPnl.Float64()
		fee, _ := rows[i].Fee.Float64()
		out[i] = radar_worker.TraderFill{
			Network:       rows[i].Network,
			TraderAddress: rows[i].TraderAddress,
			TID:           rows[i].Tid,
			Coin:          rows[i].Coin,
			MarketType:    rows[i].MarketType,
			Side:          rows[i].Side,
			Dir:           rows[i].Dir,
			Px:            px,
			Sz:            sz,
			NotionalUSD:   ntl,
			StartPosition: sp,
			ClosedPnL:     pnl,
			Fee:           fee,
			Crossed:       rows[i].Crossed == 1,
			FillTimeMs:    rows[i].FillTimeMs,
		}
	}
	return out, nil
}

func (a *radarCHAdapter) QueryTraderFundingDedup(_ context.Context, _, _ string, _, _ int64) ([]radar_worker.FundingPayment, error) {
	return nil, nil
}

func (a *radarCHAdapter) QueryTraderSnapshotsDedup(_ context.Context, _, _ string, _, _ int64) ([]radar_worker.PositionSnapshot, error) {
	return nil, nil
}
