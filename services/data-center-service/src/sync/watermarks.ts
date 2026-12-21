import type { NetworkMode } from '@echelonfi/contracts';
import type {
  PgPoolLike,
  SyncTaskType,
  SyncWatermarkRow,
  SyncWatermarkStatus,
} from './types.js';

export interface UpsertWatermarkInput {
  taskType: SyncTaskType;
  network: NetworkMode;
  scopeKey: string;
  lastSyncedTimeMs?: number | null;
  earliestCoveredTimeMs?: number | null;
  lastCursor?: string | null;
  status: SyncWatermarkStatus;
  recordsAdded?: number;
  lastError?: string | null;
  meta?: Record<string, unknown>;
  runStartedAt?: Date;
  runFinishedAt?: Date;
}

/** 读取单条断点水位线 */
export async function getSyncWatermark(
  pg: PgPoolLike,
  taskType: SyncTaskType,
  network: NetworkMode,
  scopeKey: string,
): Promise<SyncWatermarkRow | null> {
  const res = await pg.query<{
    task_type: SyncTaskType;
    network: NetworkMode;
    scope_key: string;
    last_synced_time_ms: string | number | null;
    earliest_covered_time_ms: string | number | null;
    last_cursor: string | null;
    status: SyncWatermarkStatus;
    consecutive_failures: number;
    records_synced_total: string | number;
    last_error: string | null;
    meta_json: Record<string, unknown> | null;
    created_at: Date | string | null;
    last_run_finished_at: Date | string | null;
  }>(
    `SELECT task_type, network, scope_key,
            last_synced_time_ms, earliest_covered_time_ms, last_cursor,
            status, consecutive_failures, records_synced_total, last_error, meta_json,
            created_at, last_run_finished_at
       FROM data_center.sync_watermarks
      WHERE task_type = $1 AND network = $2 AND scope_key = $3
      LIMIT 1`,
    [taskType, network, scopeKey],
  );
  const row = res.rows[0];
  if (!row) return null;

  return {
    task_type: row.task_type,
    network: row.network,
    scope_key: row.scope_key,
    last_synced_time_ms:
      row.last_synced_time_ms !== null ? Number(row.last_synced_time_ms) : null,
    earliest_covered_time_ms:
      row.earliest_covered_time_ms !== null ? Number(row.earliest_covered_time_ms) : null,
    last_cursor: row.last_cursor,
    status: row.status,
    consecutive_failures: Number(row.consecutive_failures ?? 0),
    records_synced_total: Number(row.records_synced_total ?? 0),
    last_error: row.last_error,
    meta_json: row.meta_json ?? {},
    created_at_ms: row.created_at ? new Date(row.created_at).getTime() : null,
    last_run_finished_at_ms: row.last_run_finished_at
      ? new Date(row.last_run_finished_at).getTime()
      : null,
  };
}

/** 幂等写入/更新断点水位线（保留更早的 earliest_covered_time_ms、推进更大的 last_synced_time_ms） */
export async function upsertSyncWatermark(
  pg: PgPoolLike,
  input: UpsertWatermarkInput,
): Promise<void> {
  const isFailure = input.status === 'failed' || input.status === 'rate_limited';
  const recordsAdded = Math.max(0, Math.trunc(input.recordsAdded ?? 0));
  const startedAt = input.runStartedAt ?? new Date();
  const finishedAt = input.runFinishedAt ?? (input.status === 'running' ? null : new Date());

  await pg.query(
    `INSERT INTO data_center.sync_watermarks (
       task_type, network, scope_key,
       last_synced_time_ms, earliest_covered_time_ms, last_cursor,
       status, consecutive_failures, records_synced_total,
       last_run_started_at, last_run_finished_at, last_error, meta_json, updated_at
     ) VALUES (
       $1, $2, $3,
       $4, $5, $6,
       $7, $8, $9,
       $10, $11, $12, $13::jsonb, NOW()
     )
     ON CONFLICT (task_type, network, scope_key) DO UPDATE SET
       last_synced_time_ms = CASE
         WHEN EXCLUDED.last_synced_time_ms IS NULL THEN data_center.sync_watermarks.last_synced_time_ms
         WHEN data_center.sync_watermarks.last_synced_time_ms IS NULL THEN EXCLUDED.last_synced_time_ms
         ELSE GREATEST(data_center.sync_watermarks.last_synced_time_ms, EXCLUDED.last_synced_time_ms)
       END,
       earliest_covered_time_ms = CASE
         WHEN EXCLUDED.earliest_covered_time_ms IS NULL THEN data_center.sync_watermarks.earliest_covered_time_ms
         WHEN data_center.sync_watermarks.earliest_covered_time_ms IS NULL THEN EXCLUDED.earliest_covered_time_ms
         ELSE LEAST(data_center.sync_watermarks.earliest_covered_time_ms, EXCLUDED.earliest_covered_time_ms)
       END,
       last_cursor = COALESCE(EXCLUDED.last_cursor, data_center.sync_watermarks.last_cursor),
       status = EXCLUDED.status,
       consecutive_failures = CASE
         WHEN $14 THEN data_center.sync_watermarks.consecutive_failures + 1
         ELSE 0
       END,
       records_synced_total = data_center.sync_watermarks.records_synced_total + EXCLUDED.records_synced_total,
       last_run_started_at = COALESCE(EXCLUDED.last_run_started_at, data_center.sync_watermarks.last_run_started_at),
       last_run_finished_at = COALESCE(EXCLUDED.last_run_finished_at, data_center.sync_watermarks.last_run_finished_at),
       last_error = CASE WHEN $14 THEN EXCLUDED.last_error ELSE NULL END,
       meta_json = data_center.sync_watermarks.meta_json || EXCLUDED.meta_json,
       updated_at = NOW()`,
    [
      input.taskType,
      input.network,
      input.scopeKey,
      input.lastSyncedTimeMs ?? null,
      input.earliestCoveredTimeMs ?? null,
      input.lastCursor ?? null,
      input.status,
      isFailure ? 1 : 0,
      recordsAdded,
      startedAt.toISOString(),
      finishedAt ? finishedAt.toISOString() : null,
      input.lastError ?? null,
      JSON.stringify(input.meta ?? {}),
      isFailure,
    ],
  );
}

/**
 * 写入当日不可变候选池快照至 radar.candidate_pool_daily_snapshots（防冷启动后幸存者偏差）
 * 严格使用 ON CONFLICT DO NOTHING 保证已冻结快照不可被事后覆盖
 */
export async function recordCandidatePoolDailySnapshot(
  pg: PgPoolLike,
  network: NetworkMode,
  snapshotDate?: string,
): Promise<{ snapshotDate: string; insertedRows: number; totalRowsForDate: number }> {
  const dateStr = snapshotDate ?? new Date().toISOString().slice(0, 10);
  const insertRes = await pg.query(
    `INSERT INTO radar.candidate_pool_daily_snapshots (
       snapshot_date, network, address, first_seen_ms, backfill_status
     )
     SELECT $1::date, network, address, first_seen_ms, backfill_status
       FROM radar.trader_candidates
      WHERE network = $2
     ON CONFLICT (snapshot_date, network, address) DO NOTHING`,
    [dateStr, network],
  );
  const countRes = await pg.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
       FROM radar.candidate_pool_daily_snapshots
      WHERE snapshot_date = $1::date AND network = $2`,
    [dateStr, network],
  );
  return {
    snapshotDate: dateStr,
    insertedRows: Number(insertRes.rowCount ?? 0),
    totalRowsForDate: Number(countRes.rows[0]?.cnt ?? 0),
  };
}
