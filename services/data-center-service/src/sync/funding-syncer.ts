import type { NetworkMode } from '@echelonfi/contracts';
import {
  DEFAULT_SYNC_CONCURRENCY,
  runConcurrentPool,
  type HlRestClient,
} from './rate-limiter.js';
import {
  defaultLog,
  formatDecimal,
  type ClickHouseLike,
  type HlFundingRateRow,
  type LogFn,
  type PgPoolLike,
} from './types.js';
import { getSyncWatermark, upsertSyncWatermark } from './watermarks.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const HL_FUNDING_PAGE_LIMIT = 500;

export interface SyncFundingRatesResult {
  coinsProcessed: number;
  totalRowsWritten: number;
  skippedUpToDateCoins: number;
  degradedCoins: number;
}

/**
 * 并发 Worker 池同步指定币种集合的真实历史资金费率（默认 95d，正向翻页，支持断点续传）
 */
export async function syncFundingRatesForCoins(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  coins: string[];
  lookbackDays?: number;
  concurrency?: number;
  nowMs?: number;
  onLog?: LogFn;
}): Promise<SyncFundingRatesResult> {
  const onLog = params.onLog ?? defaultLog;
  const lookbackDays = params.lookbackDays ?? 95;
  const concurrency = Math.max(1, params.concurrency ?? DEFAULT_SYNC_CONCURRENCY);

  let totalRowsWritten = 0;
  let skippedUpToDateCoins = 0;
  let degradedCoins = 0;

  await runConcurrentPool(params.coins, concurrency, async (coin) => {
    const nowMs = params.nowMs ?? Date.now();
    const targetStartMs = nowMs - lookbackDays * DAY_MS;
    const runStartedAt = new Date();

    const wm = await getSyncWatermark(params.pg, 'hl_funding', params.network, coin);
    const hasFullHistory =
      wm !== null &&
      wm.status === 'ok' &&
      wm.earliest_covered_time_ms !== null &&
      wm.earliest_covered_time_ms <= targetStartMs + 2 * DAY_MS;

    if (
      hasFullHistory &&
      wm.last_synced_time_ms !== null &&
      nowMs - wm.last_synced_time_ms < HOUR_MS
    ) {
      skippedUpToDateCoins += 1;
      return;
    }

    let cursor =
      hasFullHistory && wm.last_synced_time_ms !== null
        ? Math.max(targetStartMs, wm.last_synced_time_ms + 1)
        : targetStartMs;

    try {
      const byTime = new Map<number, HlFundingRateRow>();
      const ingestedAtMs = Date.now();
      let safetyPages = 0;

      while (cursor <= nowMs && safetyPages < 12) {
        safetyPages += 1;
        const batch = await params.hlClient.getFundingHistory({
          coin,
          startTime: cursor,
          endTime: nowMs,
        });
        if (!Array.isArray(batch) || batch.length === 0) {
          break;
        }

        let maxTime = cursor;
        for (const item of batch) {
          const ts = Math.trunc(Number(item.time));
          const fr = Number(item.fundingRate);
          const prem = Number(item.premium ?? 0);
          if (!Number.isFinite(ts) || ts <= 0 || ts > nowMs || !Number.isFinite(fr)) {
            continue;
          }
          if (ts > maxTime) maxTime = ts;
          byTime.set(ts, {
            network: params.network,
            coin,
            funding_time_ms: ts,
            funding_rate: formatDecimal(fr, 10),
            premium: formatDecimal(Number.isFinite(prem) ? prem : 0, 10),
            ingested_at_ms: ingestedAtMs,
            source: 'hl_funding_history',
          });
        }

        if (batch.length < HL_FUNDING_PAGE_LIMIT) {
          break;
        }
        const nextCursor = maxTime + 1;
        if (nextCursor <= cursor) {
          break;
        }
        cursor = nextCursor;
      }

      const rows = [...byTime.values()].sort((a, b) => a.funding_time_ms - b.funding_time_ms);

      for (let i = 0; i < rows.length; i += 1_000) {
        await params.ch.insert({
          table: 'echelonfi.hl_funding_rates',
          values: rows.slice(i, i + 1_000),
          format: 'JSONEachRow',
        });
      }

      totalRowsWritten += rows.length;
      const firstRow = rows[0];
      const lastRow = rows[rows.length - 1];

      await upsertSyncWatermark(params.pg, {
        taskType: 'hl_funding',
        network: params.network,
        scopeKey: coin,
        earliestCoveredTimeMs: firstRow ? firstRow.funding_time_ms : null,
        lastSyncedTimeMs: lastRow ? lastRow.funding_time_ms : null,
        status: rows.length > 0 ? 'ok' : 'degraded',
        recordsAdded: rows.length,
        runStartedAt,
        runFinishedAt: new Date(),
        meta: { lookbackDays, pages: safetyPages },
      });

      if (rows.length === 0) {
        degradedCoins += 1;
      }
    } catch (err) {
      degradedCoins += 1;
      const message = err instanceof Error ? err.message : String(err);
      onLog('warn', `资金费率历史同步失败已降级记录: ${coin}`, { error: message });
      await upsertSyncWatermark(params.pg, {
        taskType: 'hl_funding',
        network: params.network,
        scopeKey: coin,
        status: message.includes('429') ? 'rate_limited' : 'failed',
        lastError: message.slice(0, 500),
        runStartedAt,
        runFinishedAt: new Date(),
      });
    }
  });

  onLog('info', '全网币种资金费率历史并发同步完成', {
    coins: params.coins.length,
    concurrency,
    totalRowsWritten,
    skippedUpToDateCoins,
    degradedCoins,
  });

  return {
    coinsProcessed: params.coins.length,
    totalRowsWritten,
    skippedUpToDateCoins,
    degradedCoins,
  };
}
