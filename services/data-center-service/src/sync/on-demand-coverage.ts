import type { NetworkMode } from '@echelonfi/contracts';
import { syncCandlesForCoins } from './candle-syncer.js';
import { syncFundingRatesForCoins } from './funding-syncer.js';
import { runConcurrentPool, type HlRestClient } from './rate-limiter.js';
import { backfillSingleTrader90d } from './trader-backfill.js';
import {
  defaultLog,
  type CandleInterval,
  type ClickHouseLike,
  type LogFn,
  type PgPoolLike,
  type SyncWatermarkRow,
} from './types.js';
import { getSyncWatermark } from './watermarks.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_FRESHNESS_MS = 10 * 60 * 1000;
const MAX_BACKFILL_DAYS = 365;

export type TraderCoverageAction = 'local_hit' | 'full_backfill' | 'incremental';

export interface TraderCoveragePlan {
  action: TraderCoverageAction;
  coverageStartMs: number | null;
  totalDays?: number;
}

/**
 * 纯函数：根据交易者成交水位线判断本地数据是否覆盖 [fromMs, toMs]。
 * - 无水位线 / 状态异常 / 覆盖起点晚于 fromMs → 完整回溯（回溯天数覆盖到 fromMs，上限 365 天）
 * - 窗口贴近当前且最近一次同步已超过 freshnessMs → 增量追平
 * - 其余 → 直接命中本地
 */
export function planTraderCoverage(params: {
  watermark: SyncWatermarkRow | null;
  fromMs: number;
  toMs: number;
  nowMs: number;
  freshnessMs?: number;
}): TraderCoveragePlan {
  const { watermark, fromMs, toMs, nowMs } = params;
  const freshnessMs = params.freshnessMs ?? DEFAULT_FRESHNESS_MS;
  const fullDays = Math.max(
    1,
    Math.min(MAX_BACKFILL_DAYS, Math.ceil((nowMs - fromMs) / DAY_MS) + 1),
  );

  if (!watermark || watermark.status !== 'ok') {
    return { action: 'full_backfill', coverageStartMs: null, totalDays: fullDays };
  }

  const metaStart = Number(watermark.meta_json?.coverageStartMs);
  const coverageStartMs = Number.isFinite(metaStart)
    ? metaStart
    : watermark.created_at_ms
      ? watermark.created_at_ms - 90 * DAY_MS
      : null;

  if (coverageStartMs === null || coverageStartMs > fromMs + HOUR_MS) {
    return { action: 'full_backfill', coverageStartMs, totalDays: fullDays };
  }

  const lastRunMs = watermark.last_run_finished_at_ms ?? null;
  if (toMs >= nowMs - freshnessMs && (lastRunMs === null || nowMs - lastRunMs > freshnessMs)) {
    return { action: 'incremental', coverageStartMs };
  }
  return { action: 'local_hit', coverageStartMs };
}

export interface TraderCoverageResult {
  address: string;
  action: TraderCoverageAction;
  status: 'local_hit' | 'backfilled' | 'incremental' | 'failed';
  fillsWritten: number;
  coverageStartMs: number | null;
  error?: string;
}

const inflightTraderTasks = new Map<string, Promise<TraderCoverageResult>>();

/**
 * 按需补齐交易者本地成交/账本/资金费数据并写入 ClickHouse 与水位线（同地址进程内去重）
 */
export async function ensureTradersCoverage(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  addresses: string[];
  fromMs: number;
  toMs: number;
  concurrency?: number;
  freshnessMs?: number;
  nowMs?: number;
  onLog?: LogFn;
}): Promise<TraderCoverageResult[]> {
  const onLog = params.onLog ?? defaultLog;
  const addresses = Array.from(
    new Set(params.addresses.map((a) => a.trim().toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a))),
  );
  const results = await runConcurrentPool(addresses, Math.max(1, params.concurrency ?? 3), async (addr) => {
    const key = `${params.network}:${addr}`;
    const existing = inflightTraderTasks.get(key);
    if (existing) return existing;

    const task = (async (): Promise<TraderCoverageResult> => {
      const nowMs = params.nowMs ?? Date.now();
      let plan: TraderCoveragePlan = { action: 'full_backfill', coverageStartMs: null };
      try {
        const wm = await getSyncWatermark(params.pg, 'hl_trader_fills', params.network, addr);
        plan = planTraderCoverage({
          watermark: wm,
          fromMs: params.fromMs,
          toMs: params.toMs,
          nowMs,
          freshnessMs: params.freshnessMs,
        });
        if (plan.action === 'local_hit') {
          return { address: addr, action: plan.action, status: 'local_hit', fillsWritten: 0, coverageStartMs: plan.coverageStartMs };
        }

        await params.pg.query(
          `INSERT INTO radar.trader_candidates (network, address, discovery_source, first_seen_ms, last_seen_ms, backfill_status)
           VALUES ($1, $2, 'manual', $3, $3, 'queued')
           ON CONFLICT (network, address) DO NOTHING`,
          [params.network, addr, nowMs],
        );

        const res = await backfillSingleTrader90d({
          hlClient: params.hlClient,
          ch: params.ch,
          pg: params.pg,
          network: params.network,
          traderAddress: addr,
          incrementalOnly: plan.action === 'incremental',
          totalDays: plan.totalDays,
          nowMs,
          onLog,
        });
        return {
          address: addr,
          action: plan.action,
          status: plan.action === 'incremental' ? 'incremental' : 'backfilled',
          fillsWritten: res.fillsWritten,
          coverageStartMs:
            plan.action === 'full_backfill' && plan.totalDays
              ? nowMs - plan.totalDays * DAY_MS
              : plan.coverageStartMs,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onLog('warn', `[ensure-coverage] 交易者 ${addr} 补齐失败`, { error: msg.slice(0, 200) });
        return {
          address: addr,
          action: plan.action,
          status: 'failed',
          fillsWritten: 0,
          coverageStartMs: plan.coverageStartMs,
          error: msg.slice(0, 200),
        };
      }
    })();

    inflightTraderTasks.set(key, task);
    try {
      return await task;
    } finally {
      inflightTraderTasks.delete(key);
    }
  });
  return results.filter((r): r is TraderCoverageResult => r !== undefined);
}

export interface CoinsCoverageResult {
  coinsRequested: number;
  candleRowsWritten: number;
  fundingRowsWritten: number;
  degraded: number;
}

/** 按需补齐币种 K 线与资金费率到本地（复用现有断点续传同步器） */
export async function ensureCoinsCoverage(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  coins: string[];
  fromMs: number;
  intervals?: CandleInterval[];
  concurrency?: number;
  nowMs?: number;
  onLog?: LogFn;
}): Promise<CoinsCoverageResult> {
  const coins = Array.from(new Set(params.coins.map((c) => c.trim()).filter((c) => c && !c.startsWith('@'))));
  if (coins.length === 0) {
    return { coinsRequested: 0, candleRowsWritten: 0, fundingRowsWritten: 0, degraded: 0 };
  }
  const nowMs = params.nowMs ?? Date.now();
  const lookbackDays = Math.max(1, Math.min(MAX_BACKFILL_DAYS, Math.ceil((nowMs - params.fromMs) / DAY_MS) + 10));
  const intervals = params.intervals && params.intervals.length > 0 ? params.intervals : (['1h'] as CandleInterval[]);
  const lookbackDaysByInterval: Partial<Record<CandleInterval, number>> = {};
  for (const iv of intervals) lookbackDaysByInterval[iv] = lookbackDays;

  const [candles, funding] = await Promise.all([
    syncCandlesForCoins({
      hlClient: params.hlClient,
      ch: params.ch,
      pg: params.pg,
      network: params.network,
      coins,
      intervals,
      lookbackDaysByInterval,
      concurrency: params.concurrency,
      nowMs,
      onLog: params.onLog,
    }),
    syncFundingRatesForCoins({
      hlClient: params.hlClient,
      ch: params.ch,
      pg: params.pg,
      network: params.network,
      coins,
      lookbackDays,
      concurrency: params.concurrency,
      nowMs,
      onLog: params.onLog,
    }),
  ]);
  return {
    coinsRequested: coins.length,
    candleRowsWritten: candles.totalRowsWritten,
    fundingRowsWritten: funding.totalRowsWritten,
    degraded: candles.degradedTasks + funding.degradedCoins,
  };
}
