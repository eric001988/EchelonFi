// Package adapter 提供 intel-scraper 专用的 PG/CH 存储适配器。
package adapter

import (
	"context"
	"encoding/json"
	"fmt"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/services/intel-scraper/internal/intel_scraper"
)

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
