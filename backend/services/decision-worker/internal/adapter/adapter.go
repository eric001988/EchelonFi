// Package adapter 提供 decision-worker 专用的 PG 存储适配器。
package adapter

import (
	"context"
	"fmt"

	"echelonfi/internal/model/pg"
	"echelonfi/services/decision-worker/internal/decision_worker"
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
	}); err != nil && !pg.IsNotFound(err) {
		return fmt.Errorf("insert decision outbox: %w", err)
	}
	return nil
}
