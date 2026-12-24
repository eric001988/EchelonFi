// Package adapter 提供 whale-ingest 专用的 PG 存储适配器。
package adapter

import (
	"context"
	"fmt"
	"strings"

	"echelonfi/internal/model/pg"
	"echelonfi/services/whale-ingest/internal/whale_ingest"
)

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
			ID:             whale_ingest.DeterministicSignalID(bundle.Fill),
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
	return a.AdvanceWatermarkWithDelta(ctx, key, syncedTimeMs, 0)
}

func (a *WhaleIngestPGAdapter) AdvanceWatermarkWithDelta(ctx context.Context, key whale_ingest.WhaleKey, syncedTimeMs, delta int64) error {
	if _, err := a.Store.AdvanceSyncWatermarkMonotonic(ctx, pg.AdvanceSyncWatermarkParams{
		TaskType:           whale_ingest.WatermarkTaskType,
		Network:            string(key.SignalNetwork),
		ScopeKey:           strings.ToLower(key.WhaleAddress),
		LastSyncedTimeMs:   &syncedTimeMs,
		RecordsSyncedDelta: delta,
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
