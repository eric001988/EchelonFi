import type { NetworkMode } from '@echelonfi/contracts';
import {
  DEFAULT_SYNC_CONCURRENCY,
  runConcurrentPool,
  type HlRestClient,
  type RawHlCandle,
} from './rate-limiter.js';
import {
  CANDLE_INTERVAL_MS,
  defaultLog,
  formatDecimal,
  type CandleInterval,
  type ClickHouseLike,
  type HlCandleRow,
  type LogFn,
  type PgPoolLike,
} from './types.js';
import { getSyncWatermark, upsertSyncWatermark } from './watermarks.js';

const DAY_MS = 86_400_000;
const CLOSED_SAFETY_BUFFER_MS = 2_000;

export const DEFAULT_CANDLE_LOOKBACK_DAYS: Record<CandleInterval, number> = {
  '15m': 50,
  '1h': 95,
  '4h': 120,
};

/**
 * 规范化并严格截断未收盘 K 线（零前视硬门禁）：
 * - close_time_ms 严格等于 open_time_ms + intervalMs（修正 HL 原生 T = t + intervalMs - 1）
 * - 严禁写入任何 close_time_ms > nowMs - safetyBufferMs 的未收盘 K 线
 * - 统一标记 is_closed = 1，按 open_time_ms 去重升序
 */
export function normalizeClosedCandles(params: {
  rawCandles: RawHlCandle[];
  network: NetworkMode;
  coin: string;
  interval: CandleInterval;
  nowMs: number;
  safetyBufferMs?: number;
  ingestedAtMs?: number;
}): {
  rows: HlCandleRow[];
  droppedUnclosedCount: number;
  droppedInvalidCount: number;
} {
  const intervalMs = CANDLE_INTERVAL_MS[params.interval];
  const safetyBufferMs = params.safetyBufferMs ?? CLOSED_SAFETY_BUFFER_MS;
  const maxAllowedCloseMs = params.nowMs - safetyBufferMs;
  const ingestedAtMs = params.ingestedAtMs ?? params.nowMs;

  const dedup = new Map<number, HlCandleRow>();
  let droppedUnclosedCount = 0;
  let droppedInvalidCount = 0;

  for (const c of params.rawCandles) {
    if (!c) {
      droppedInvalidCount += 1;
      continue;
    }
    const openTimeMs = Math.trunc(Number(c.t));
    const openNum = Number(c.o);
    const highNum = Number(c.h);
    const lowNum = Number(c.l);
    const closeNum = Number(c.c);
    const volNum = Number(c.v);

    if (
      !Number.isFinite(openTimeMs) ||
      openTimeMs <= 0 ||
      !Number.isFinite(openNum) ||
      !Number.isFinite(highNum) ||
      !Number.isFinite(lowNum) ||
      !Number.isFinite(closeNum) ||
      !Number.isFinite(volNum) ||
      openNum <= 0 ||
      closeNum <= 0
    ) {
      droppedInvalidCount += 1;
      continue;
    }

    const closeTimeMs = openTimeMs + intervalMs;
    if (closeTimeMs > maxAllowedCloseMs) {
      droppedUnclosedCount += 1;
      continue;
    }

    const quoteVolume = closeNum * volNum;
    dedup.set(openTimeMs, {
      network: params.network,
      coin: params.coin,
      interval: params.interval,
      open_time_ms: openTimeMs,
      close_time_ms: closeTimeMs,
      open: formatDecimal(openNum, 10),
      high: formatDecimal(highNum, 10),
      low: formatDecimal(lowNum, 10),
      close: formatDecimal(closeNum, 10),
      volume: formatDecimal(volNum, 10),
      quote_volume: formatDecimal(quoteVolume, 6),
      trade_count: Math.max(0, Math.trunc(Number(c.n ?? 0))),
      is_closed: 1,
      ingested_at_ms: ingestedAtMs,
      source: 'hl_candle_snapshot',
    });
  }

  const rows = [...dedup.values()].sort((a, b) => a.open_time_ms - b.open_time_ms);
  return { rows, droppedUnclosedCount, droppedInvalidCount };
}

export interface SyncCandlesResult {
  coinsProcessed: number;
  totalRowsWritten: number;
  droppedUnclosedTotal: number;
  skippedUpToDateTasks: number;
  degradedTasks: number;
  byInterval: Record<CandleInterval, number>;
}

/**
 * 并发 Worker 池同步指定币种集合的多周期已收盘 K 线（支持 sync_watermarks 断点续传）
 */
export async function syncCandlesForCoins(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  coins: string[];
  intervals?: CandleInterval[];
  lookbackDaysByInterval?: Partial<Record<CandleInterval, number>>;
  concurrency?: number;
  nowMs?: number;
  onLog?: LogFn;
}): Promise<SyncCandlesResult> {
  const onLog = params.onLog ?? defaultLog;
  const intervals = params.intervals ?? (['15m', '1h', '4h'] as CandleInterval[]);
  const concurrency = Math.max(1, params.concurrency ?? DEFAULT_SYNC_CONCURRENCY);
  const lookbackDays: Record<CandleInterval, number> = {
    '15m': params.lookbackDaysByInterval?.['15m'] ?? DEFAULT_CANDLE_LOOKBACK_DAYS['15m'],
    '1h': params.lookbackDaysByInterval?.['1h'] ?? DEFAULT_CANDLE_LOOKBACK_DAYS['1h'],
    '4h': params.lookbackDaysByInterval?.['4h'] ?? DEFAULT_CANDLE_LOOKBACK_DAYS['4h'],
  };

  let totalRowsWritten = 0;
  let droppedUnclosedTotal = 0;
  let skippedUpToDateTasks = 0;
  let degradedTasks = 0;
  const byInterval: Record<CandleInterval, number> = { '15m': 0, '1h': 0, '4h': 0 };

  const tasks: Array<{ coin: string; interval: CandleInterval }> = [];
  for (const coin of params.coins) {
    for (const interval of intervals) {
      tasks.push({ coin, interval });
    }
  }

  await runConcurrentPool(tasks, concurrency, async ({ coin, interval }) => {
    const nowMs = params.nowMs ?? Date.now();
    const intervalMs = CANDLE_INTERVAL_MS[interval];
    const scopeKey = `${coin}:${interval}`;
    const targetStartMs = nowMs - lookbackDays[interval] * DAY_MS;
    const runStartedAt = new Date();

    const wm = await getSyncWatermark(params.pg, 'hl_candles', params.network, scopeKey);

    const hasFullHistory =
      wm !== null &&
      wm.status === 'ok' &&
      wm.earliest_covered_time_ms !== null &&
      wm.earliest_covered_time_ms <= targetStartMs + 2 * DAY_MS;

    if (
      hasFullHistory &&
      wm.last_synced_time_ms !== null &&
      nowMs - wm.last_synced_time_ms < intervalMs + CLOSED_SAFETY_BUFFER_MS
    ) {
      skippedUpToDateTasks += 1;
      return;
    }

    const fetchStartMs =
      hasFullHistory && wm.last_synced_time_ms !== null
        ? Math.max(targetStartMs, wm.last_synced_time_ms - intervalMs)
        : targetStartMs;

    try {
      const maxBarsPerReq = 4_800;
      const maxWindowMs = maxBarsPerReq * intervalMs;
      const collectedRaw: RawHlCandle[] = [];
      let cursor = fetchStartMs;

      while (cursor < nowMs) {
        const sliceEnd = Math.min(cursor + maxWindowMs, nowMs);
        const batch = await params.hlClient.getCandleSnapshot({
          coin,
          interval,
          startTime: cursor,
          endTime: sliceEnd,
        });
        if (Array.isArray(batch) && batch.length > 0) {
          collectedRaw.push(...batch);
        }
        if (sliceEnd >= nowMs) break;
        cursor = sliceEnd;
      }

      const { rows, droppedUnclosedCount } = normalizeClosedCandles({
        rawCandles: collectedRaw,
        network: params.network,
        coin,
        interval,
        nowMs: Date.now(),
      });
      droppedUnclosedTotal += droppedUnclosedCount;

      for (let i = 0; i < rows.length; i += 1_000) {
        await params.ch.insert({
          table: 'echelonfi.hl_candles',
          values: rows.slice(i, i + 1_000),
          format: 'JSONEachRow',
        });
      }

      totalRowsWritten += rows.length;
      byInterval[interval] += rows.length;

      const firstRow = rows[0];
      const lastRow = rows[rows.length - 1];
      await upsertSyncWatermark(params.pg, {
        taskType: 'hl_candles',
        network: params.network,
        scopeKey,
        earliestCoveredTimeMs: firstRow ? firstRow.open_time_ms : null,
        lastSyncedTimeMs: lastRow ? lastRow.close_time_ms : null,
        status: rows.length > 0 ? 'ok' : 'degraded',
        recordsAdded: rows.length,
        runStartedAt,
        runFinishedAt: new Date(),
        meta: {
          interval,
          lookbackDays: lookbackDays[interval],
          droppedUnclosedCount,
        },
      });

      if (rows.length === 0) {
        degradedTasks += 1;
      }
    } catch (err) {
      degradedTasks += 1;
      const message = err instanceof Error ? err.message : String(err);
      onLog('warn', `K 线同步失败已降级记录: ${scopeKey}`, { error: message });
      await upsertSyncWatermark(params.pg, {
        taskType: 'hl_candles',
        network: params.network,
        scopeKey,
        status: message.includes('429') ? 'rate_limited' : 'failed',
        lastError: message.slice(0, 500),
        runStartedAt,
        runFinishedAt: new Date(),
      });
    }
  });

  onLog('info', '多周期已收盘 K 线并发同步批次完成', {
    coins: params.coins.length,
    concurrency,
    totalRowsWritten,
    byInterval,
    droppedUnclosedTotal,
    skippedUpToDateTasks,
    degradedTasks,
  });

  return {
    coinsProcessed: params.coins.length,
    totalRowsWritten,
    droppedUnclosedTotal,
    skippedUpToDateTasks,
    degradedTasks,
    byInterval,
  };
}
