// Package adapters 提供各 L3 worker 共享的 PG/CH 存储适配器，
// 确保独立单服务二进制与开发聚合 worker-bundle 复用同一套真实 L5 接线。
package adapters

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/workers/decision_worker"
	"echelonfi/internal/workers/radar_worker"
)

// DecisionPGAdapter 将 pg.Store 适配为 decision_worker 的 SkillStore / PromptCacheStore / OutboxWriter。
type DecisionPGAdapter struct{ Store *pg.Store }

var (
	_ decision_worker.SkillStore       = (*DecisionPGAdapter)(nil)
	_ decision_worker.PromptCacheStore = (*DecisionPGAdapter)(nil)
	_ decision_worker.OutboxWriter     = (*DecisionPGAdapter)(nil)
)

func (a *DecisionPGAdapter) ListActiveSkills(ctx context.Context) ([]decision_worker.PromptSkill, error) {
	rows, err := a.Store.ListActivePromptSkills(ctx)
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

func (a *DecisionPGAdapter) Get(ctx context.Context, promptHash, modelName, questionsHash string) (decision_worker.PromptCacheEntry, bool, error) {
	row, err := a.Store.GetPromptCache(ctx, promptHash, modelName, questionsHash)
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

func (a *DecisionPGAdapter) RecordHit(ctx context.Context, promptHash, modelName, questionsHash string) error {
	if err := a.Store.RecordPromptCacheHit(ctx, promptHash, modelName, questionsHash); err != nil {
		return fmt.Errorf("record prompt cache hit: %w", err)
	}
	return nil
}

func (a *DecisionPGAdapter) InsertDoNothing(ctx context.Context, entry decision_worker.PromptCacheEntry) (int64, error) {
	n, err := a.Store.InsertPromptCacheDoNothing(ctx, pg.InsertPromptCacheParams{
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

func (a *DecisionPGAdapter) InsertOutbox(ctx context.Context, rec decision_worker.OutboxRecord) error {
	if _, err := a.Store.InsertMsgOutbox(ctx, pg.InsertMsgOutboxParams{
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

// RadarPGAdapter 将 pg.Store 适配为 radar_worker.RadarStore。
type RadarPGAdapter struct{ Store *pg.Store }

var _ radar_worker.RadarStore = (*RadarPGAdapter)(nil)

func (a *RadarPGAdapter) GetActiveFilterRuleset(ctx context.Context) (*radar_worker.FilterRuleset, error) {
	row, err := a.Store.GetActiveFilterRuleset(ctx)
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

func (a *RadarPGAdapter) GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error) {
	row, err := a.Store.GetActiveRuntimeConfig(ctx, namespace)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active runtime config: %w", err)
	}
	return row.ValueJSON, nil
}

func (a *RadarPGAdapter) ListTraderCandidates(ctx context.Context, network string, limit int) ([]radar_worker.TraderCandidate, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := a.Store.ListTraderCandidatesByQueue(ctx, network, "backfilled", int32(limit)) //nolint:gosec // 上方限制合理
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

func (a *RadarPGAdapter) UpsertWhale(ctx context.Context, w radar_worker.WhaleRecord) error {
	score := w.Score
	winRate := w.WinRate
	retRate := w.RetentionRate60s
	maxDD := w.MaxDrawdown
	avgLev := w.AvgLeverage
	copyScore := w.CopyabilityScore
	pnl := w.PnL90dUSDC
	if _, err := a.Store.UpsertWhale(ctx, pg.UpsertWhaleParams{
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

func (a *RadarPGAdapter) UpsertTraderCandidate(ctx context.Context, c radar_worker.TraderCandidate) error {
	if _, err := a.Store.UpsertTraderCandidate(ctx, pg.UpsertTraderCandidateParams{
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

func (a *RadarPGAdapter) InsertCandidatePoolDailySnapshot(ctx context.Context, s radar_worker.DailySnapshotRecord) error {
	if err := a.Store.InsertCandidatePoolDailySnapshot(ctx, pg.InsertCandidatePoolDailySnapshotParams{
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

// RadarCHAdapter 将 ch.Client 适配为 radar_worker.CHViewReader。
type RadarCHAdapter struct{ Client *ch.Client }

var _ radar_worker.CHViewReader = (*RadarCHAdapter)(nil)

func (a *RadarCHAdapter) QueryTraderFillsDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]radar_worker.TraderFill, error) {
	rows, err := a.Client.ReadWhaleFillsPIT(ctx, ch.WhaleFillsPITQuery{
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

func (a *RadarCHAdapter) QueryTraderFundingDedup(_ context.Context, _, _ string, _, _ int64) ([]radar_worker.FundingPayment, error) {
	return nil, nil
}

func (a *RadarCHAdapter) QueryTraderSnapshotsDedup(_ context.Context, _, _ string, _, _ int64) ([]radar_worker.PositionSnapshot, error) {
	return nil, nil
}
