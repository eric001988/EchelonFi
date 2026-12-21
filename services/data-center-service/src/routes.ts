import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseWithSchema } from '@echelonfi/service-kit';
import type { DataCenterServiceConfig } from './config.js';
import {
  ALL_SYNC_JOB_NAMES,
  type DataCenterScheduler,
  type SyncJobName,
} from './scheduler.js';
import type { HlRestClient, HlTokenBucketRateLimiter } from './sync/rate-limiter.js';
import { ensureCoinsCoverage, ensureTradersCoverage } from './sync/on-demand-coverage.js';
import type { ClickHouseLike, PgPoolLike } from './sync/types.js';
import type { HlWsTradesDaemon } from './sync/ws-trades-daemon.js';

const TriggerSyncRequestSchema = z.object({
  job: z.enum(ALL_SYNC_JOB_NAMES as [SyncJobName, ...SyncJobName[]]),
  async: z.boolean().optional().default(true),
});

const EnsureCoverageRequestSchema = z
  .object({
    traderAddresses: z.array(z.string().regex(/^0x[0-9a-fA-F]{40}$/)).max(16).default([]),
    coins: z.array(z.string().min(1).max(40)).max(150).default([]),
    fromMs: z.number().int().positive(),
    toMs: z.number().int().positive(),
    intervals: z.array(z.enum(['15m', '1h', '4h'])).max(3).optional(),
  })
  .refine((v) => v.fromMs < v.toMs, { message: 'fromMs 必须小于 toMs' });

export interface RegisterDataCenterRoutesDeps {
  config: DataCenterServiceConfig;
  pg: PgPoolLike;
  ch: ClickHouseLike;
  rateLimiter: HlTokenBucketRateLimiter;
  scheduler: DataCenterScheduler;
  wsDaemon?: HlWsTradesDaemon;
  hlClient?: HlRestClient;
}

/** 采集 PG + CH 实时数据中心覆盖度与表行数统计（单次失败容错降级不阻断接口） */
export async function queryDataCenterDbSnapshot(params: {
  pg: PgPoolLike;
  ch: ClickHouseLike;
  network: string;
}): Promise<Record<string, unknown>> {
  const safePg = async <T>(sql: string, values: unknown[], fallback: T[]): Promise<T[]> => {
    try {
      const res = await params.pg.query<T>(sql, values);
      return res.rows;
    } catch {
      return fallback;
    }
  };

  const safeCh = async <T>(query: string, fallback: T[]): Promise<T[]> => {
    try {
      const res = await params.ch.query({
        query,
        query_params: { network: params.network },
        format: 'JSONEachRow',
      });
      return await res.json<T>();
    } catch {
      return fallback;
    }
  };

  const [
    universeStats,
    tierCounts,
    candleWmProgress,
    fundingWmProgress,
    watermarksByTask,
    candidatesByStatus,
    chSlice,
    chCandles,
    chFunding,
    chFills,
    chSnaps,
  ] = await Promise.all([
    safePg<{
      total_active: string;
      native_active: string;
      hip3_active: string;
      delisted_count: string;
      dex_count: string;
    }>(
      `SELECT COUNT(*) FILTER (WHERE is_active AND NOT is_delisted)::text AS total_active,
              COUNT(*) FILTER (WHERE is_active AND NOT is_delisted AND market_type = 'perp')::text AS native_active,
              COUNT(*) FILTER (WHERE is_active AND NOT is_delisted AND market_type = 'hip3_perp')::text AS hip3_active,
              COUNT(*) FILTER (WHERE is_delisted OR NOT is_active)::text AS delisted_count,
              COUNT(DISTINCT dex) FILTER (WHERE is_active AND NOT is_delisted AND dex <> '')::text AS dex_count
         FROM data_center.slice_universe_coins
        WHERE network = $1`,
      [params.network],
      [],
    ),
    safePg<{ tier: string; cnt: string }>(
      `SELECT tier, COUNT(*)::text AS cnt
         FROM data_center.slice_universe_coins
        WHERE network = $1 AND is_active = TRUE AND is_delisted = FALSE
        GROUP BY tier
        ORDER BY tier`,
      [params.network],
      [],
    ),
    safePg<{ interval_suffix: string; completed: string }>(
      `SELECT split_part(w.scope_key, ':', array_length(string_to_array(w.scope_key, ':'), 1)) AS interval_suffix,
              COUNT(*)::text AS completed
         FROM data_center.sync_watermarks w
         JOIN data_center.slice_universe_coins u
           ON u.network = w.network
          AND u.is_active = TRUE
          AND u.is_delisted = FALSE
          AND w.scope_key = u.coin || ':' || split_part(w.scope_key, ':', array_length(string_to_array(w.scope_key, ':'), 1))
        WHERE w.network = $1
          AND w.task_type = 'hl_candles'
          AND w.status IN ('ok', 'degraded')
        GROUP BY interval_suffix`,
      [params.network],
      [],
    ),
    safePg<{ completed: string }>(
      `SELECT COUNT(*)::text AS completed
         FROM data_center.sync_watermarks w
         JOIN data_center.slice_universe_coins u
           ON u.network = w.network AND u.coin = w.scope_key AND u.is_active = TRUE AND u.is_delisted = FALSE
        WHERE w.network = $1
          AND w.task_type = 'hl_funding'
          AND w.status IN ('ok', 'degraded')`,
      [params.network],
      [],
    ),
    safePg<{ task_type: string; cnt: string }>(
      `SELECT task_type, COUNT(*)::text AS cnt
         FROM data_center.sync_watermarks
        WHERE network = $1
        GROUP BY task_type
        ORDER BY task_type`,
      [params.network],
      [],
    ),
    safePg<{ backfill_status: string; cnt: string }>(
      `SELECT backfill_status, COUNT(*)::text AS cnt
         FROM radar.trader_candidates
        WHERE network = $1
        GROUP BY backfill_status
        ORDER BY backfill_status`,
      [params.network],
      [],
    ),
    safeCh<{ total: string; realtime: string; snapshot: string }>(
      `SELECT count() AS total, countIf(is_ws_snapshot = 0) AS realtime, countIf(is_ws_snapshot = 1) AS snapshot
         FROM echelonfi.hl_market_trades_slice FINAL
        WHERE network = {network:String}`,
      [],
    ),
    safeCh<{ interval: string; rows: string; coins: string }>(
      `SELECT interval, count() AS rows, uniqExact(coin) AS coins
         FROM echelonfi.hl_candles FINAL
        WHERE network = {network:String}
        GROUP BY interval
        ORDER BY interval`,
      [],
    ),
    safeCh<{ rows: string; coins: string }>(
      `SELECT count() AS rows, uniqExact(coin) AS coins
         FROM echelonfi.hl_funding_rates FINAL
        WHERE network = {network:String}`,
      [],
    ),
    safeCh<{ rows: string; traders: string; coins: string }>(
      `SELECT count() AS rows, uniqExact(trader_address) AS traders, uniqExact(coin) AS coins
         FROM echelonfi.hl_trader_fills FINAL
        WHERE network = {network:String}`,
      [],
    ),
    safeCh<{ rows: string; traders: string }>(
      `SELECT count() AS rows, uniqExact(trader_address) AS traders
         FROM echelonfi.hl_trader_position_snapshots FINAL
        WHERE network = {network:String}`,
      [],
    ),
  ]);

  const uni = universeStats[0];
  const totalActive = Number(uni?.total_active ?? 0);
  const candleProgMap = Object.fromEntries(
    candleWmProgress.map((r) => [r.interval_suffix, Number(r.completed)]),
  );
  const fundingCompleted = Number(fundingWmProgress[0]?.completed ?? 0);

  return {
    universe: {
      totalActiveCoins: totalActive,
      nativeActiveCount: Number(uni?.native_active ?? 0),
      hip3ActiveCount: Number(uni?.hip3_active ?? 0),
      delistedCount: Number(uni?.delisted_count ?? 0),
      hip3DexCount: Number(uni?.dex_count ?? 0),
      byTier: Object.fromEntries(tierCounts.map((r) => [r.tier, Number(r.cnt)])),
    },
    backfillProgress: {
      candles15m: { completed: candleProgMap['15m'] ?? 0, total: totalActive },
      candles1h: { completed: candleProgMap['1h'] ?? 0, total: totalActive },
      candles4h: { completed: candleProgMap['4h'] ?? 0, total: totalActive },
      funding95d: { completed: fundingCompleted, total: totalActive },
    },
    watermarksByTaskType: Object.fromEntries(
      watermarksByTask.map((r) => [r.task_type, Number(r.cnt)]),
    ),
    candidatesByBackfillStatus: Object.fromEntries(
      candidatesByStatus.map((r) => [r.backfill_status, Number(r.cnt)]),
    ),
    clickhouseTables: {
      hl_market_trades_slice: chSlice[0] ?? { total: '0', realtime: '0', snapshot: '0' },
      hl_candles: chCandles,
      hl_funding_rates: chFunding[0] ?? { rows: '0', coins: '0' },
      hl_trader_fills: chFills[0] ?? { rows: '0', traders: '0', coins: '0' },
      hl_trader_position_snapshots: chSnaps[0] ?? { rows: '0', traders: '0' },
    },
  };
}

export function registerDataCenterRoutes(
  app: FastifyInstance,
  deps: RegisterDataCenterRoutesDeps,
): void {
  const { config, pg, ch, rateLimiter, scheduler, wsDaemon, hlClient } = deps;

  /**
   * 按需补齐本地数据：缺失/不足的交易者成交与币种 K 线/资金费从 Hyperliquid 拉取后写入 ClickHouse 与水位线，
   * 下次同样的窗口直接命中本地。共享调度器的全局 AIMD 令牌桶。
   */
  app.post('/v1/sync/ensure-coverage', async (request, reply) => {
    if (!hlClient) {
      return reply.status(503).send({ error: { code: 'UNAVAILABLE', message: '数据中心 REST 客户端未初始化' } });
    }
    const body = parseWithSchema(EnsureCoverageRequestSchema, request.body ?? {});
    const t0 = Date.now();
    const traders =
      body.traderAddresses.length > 0
        ? await ensureTradersCoverage({
            hlClient,
            ch,
            pg,
            network: config.network,
            addresses: body.traderAddresses,
            fromMs: body.fromMs,
            toMs: body.toMs,
            concurrency: Math.min(4, config.concurrency),
          })
        : [];
    const coins =
      body.coins.length > 0
        ? await ensureCoinsCoverage({
            hlClient,
            ch,
            pg,
            network: config.network,
            coins: body.coins,
            fromMs: body.fromMs,
            intervals: body.intervals,
            concurrency: Math.min(4, config.concurrency),
          })
        : null;
    return {
      network: config.network,
      traders,
      coins,
      elapsedMs: Date.now() - t0,
    };
  });

  app.get('/v1/sync/status', async () => {
    const dbSnapshot = await queryDataCenterDbSnapshot({
      pg,
      ch,
      network: config.network,
    });

    return {
      service: 'data-center-service',
      network: config.network,
      config: {
        port: config.port,
        concurrency: config.concurrency,
        rpm: config.rpm,
        minRpm: config.minRpm,
        wsMaxCoinsPerShard: config.wsMaxCoinsPerShard,
        enableEmbeddedIntel: config.enableEmbeddedIntel,
        intelSyncMode: config.intelSyncMode,
        enableWsDaemon: config.enableWsDaemon,
        enableScheduler: config.enableScheduler,
      },
      wsDaemon: wsDaemon?.getState() ?? null,
      rateLimiter: rateLimiter.getMetrics(),
      scheduler: scheduler.getStatus(),
      ...dbSnapshot,
      timestamp: new Date().toISOString(),
    };
  });

  app.post('/v1/sync/trigger', async (request, reply) => {
    const body = parseWithSchema(TriggerSyncRequestSchema, request.body);

    const statusBefore = scheduler.getStatus();
    if (statusBefore.activeJobs.includes(body.job)) {
      return reply.status(200).send({
        accepted: false,
        job: body.job,
        reason: 'already_running',
      });
    }

    if (body.async) {
      void scheduler.triggerJob(body.job);
      return reply.status(202).send({
        accepted: true,
        async: true,
        job: body.job,
      });
    }

    const res = await scheduler.triggerJob(body.job);
    return reply.status(200).send({
      accepted: res.triggered,
      async: false,
      ...res,
    });
  });
}
