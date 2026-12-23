// Package adapter 提供 outbox-relay 专用的 PG 存储适配器。
package adapter

import (
	"context"
	"fmt"

	"echelonfi/internal/model/pg"
	"echelonfi/services/outbox-relay/internal/outbox_relay"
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
