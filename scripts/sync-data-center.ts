import { NetworkModeSchema, type NetworkMode } from '@echelonfi/contracts';
import {
  createClickHouseClient,
  createPgPool,
  loadEnvFile,
} from '@echelonfi/service-kit';
import {
  captureRealtimeTradesSlice,
  DEFAULT_AIMD_MIN_RPM,
  DEFAULT_AIMD_RPM,
  DEFAULT_SYNC_CONCURRENCY,
  defaultLog,
  findTopNonSlicePerpCoins,
  HlRestClient,
  HlTokenBucketRateLimiter,
  listActiveSliceCoins,
  P0_PRIORITY_TIERS,
  queryDataCenterDbSnapshot,
  recordCandidatePoolDailySnapshot,
  runL1CandidateFunnel,
  runL2CandidateScreening,
  runL3TraderBackfillBatch,
  selectTopUniverseCoins,
  syncCandlesForCoins,
  syncFullPerpUniverse,
  syncFundingRatesForCoins,
  upsertPinnedUniverseCoins,
  UserAbstractionCache,
  type SliceUniverseCoin,
} from '@echelonfi/data-center-service';

type SyncStage =
  | 'all'
  | 'universe'
  | 'ws-capture'
  | 'candles'
  | 'funding'
  | 'l1'
  | 'l2'
  | 'l3'
  | 'stage4c'
  | 'p1-backfill'
  | 'snapshots';

const VALID_STAGES = new Set<SyncStage>([
  'all',
  'universe',
  'ws-capture',
  'candles',
  'funding',
  'l1',
  'l2',
  'l3',
  'stage4c',
  'p1-backfill',
  'snapshots',
]);

interface CliOptions {
  stages: SyncStage[];
  network: NetworkMode;
  rpm: number;
  minRpm: number;
  concurrency: number;
  wsSeconds: number;
  maxL2: number;
  minL2: number;
  maxL3: number;
  legacyAnchors: number;
  stage4cLimit: number;
  p1BatchLimit: number;
  explicitAddresses: string[];
}

function parseIntArg(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) return fallback;
  return n;
}

function parseCliArgs(argv: string[]): CliOptions {
  const kv = new Map<string, string>();
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 2) {
      kv.set(arg.slice(2, eq), arg.slice(eq + 1));
    } else {
      kv.set(arg.slice(2), 'true');
    }
  }

  const rawStage = kv.get('stage') ?? 'all';
  const stageTokens = rawStage
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as SyncStage[];

  for (const s of stageTokens) {
    if (!VALID_STAGES.has(s)) {
      throw new Error(
        `非法的 --stage 参数: ${s}，可选值: ${[...VALID_STAGES].join('|')}`,
      );
    }
  }

  const expandedStages: SyncStage[] = stageTokens.includes('all')
    ? ['universe', 'candles', 'funding', 'ws-capture', 'l1', 'l2', 'l3', 'stage4c', 'snapshots']
    : stageTokens;

  const network = NetworkModeSchema.parse(kv.get('network') ?? 'mainnet');
  const maxL2 = parseIntArg(kv.get('max-l2'), 150, 1);
  const minL2 = Math.min(maxL2, parseIntArg(kv.get('min-l2'), 120, 1));
  const maxL3 = parseIntArg(kv.get('max-l3'), 80, 1);
  const legacyAnchors = parseIntArg(kv.get('legacy-anchors'), 20, 0);
  const rpm = parseIntArg(kv.get('rpm') ?? process.env.DC_SYNC_RPM, DEFAULT_AIMD_RPM, 1);
  const minRpm = Math.min(
    rpm,
    parseIntArg(kv.get('min-rpm') ?? process.env.DC_SYNC_MIN_RPM, DEFAULT_AIMD_MIN_RPM, 1),
  );
  const concurrency = parseIntArg(
    kv.get('concurrency') ?? process.env.DC_SYNC_CONCURRENCY,
    DEFAULT_SYNC_CONCURRENCY,
    1,
  );
  const rawAddrs = kv.get('addresses') ?? '';
  const explicitAddresses = rawAddrs
    ? rawAddrs
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^0x[a-f0-9]{40}$/.test(s))
    : [];

  return {
    stages: expandedStages,
    network,
    rpm,
    minRpm,
    concurrency,
    wsSeconds: parseIntArg(kv.get('ws-seconds'), 60, 0),
    maxL2,
    minL2,
    maxL3,
    legacyAnchors,
    stage4cLimit: parseIntArg(kv.get('stage4c-limit'), 30, 1),
    p1BatchLimit: parseIntArg(kv.get('p1-limit'), 24, 1),
    explicitAddresses,
  };
}

async function main(): Promise<void> {
  loadEnvFile();
  const startedAtMs = Date.now();
  const opts = parseCliArgs(process.argv.slice(2));

  defaultLog('info', '启动本地数据中心并行同步 CLI 任务', {
    stages: opts.stages,
    network: opts.network,
    rpm: opts.rpm,
    minRpm: opts.minRpm,
    concurrency: opts.concurrency,
    maxL2: opts.maxL2,
    minL2: opts.minL2,
    maxL3: opts.maxL3,
    legacyAnchors: opts.legacyAnchors,
    wsSeconds: opts.wsSeconds,
    stage4cLimit: opts.stage4cLimit,
    p1BatchLimit: opts.p1BatchLimit,
    explicitAddressesCount: opts.explicitAddresses.length,
  });

  const pg = createPgPool({ max: Math.max(10, opts.concurrency + 4) });
  const ch = createClickHouseClient({ mode: 'rw', requestTimeoutMs: 60_000 });
  const rateLimiter = new HlTokenBucketRateLimiter({
    requestsPerMinute: opts.rpm,
    minRequestsPerMinute: opts.minRpm,
    burstCapacity: Math.max(4, Math.min(12, opts.concurrency + 2)),
    maxConcurrency: opts.concurrency,
    onLog: defaultLog,
  });
  const hlClient = new HlRestClient({
    network: opts.network,
    rateLimiter,
    onLog: defaultLog,
  });
  const abstractionCache = new UserAbstractionCache();

  let allMarketCtxByCoin = new Map<string, SliceUniverseCoin>();
  let markPricesByCoin = new Map<string, number>();
  const stageReports: Record<string, unknown> = {};

  const ensureMarketPricesLoaded = async (): Promise<void> => {
    if (markPricesByCoin.size > 0 && allMarketCtxByCoin.size > 0) return;
    const raw = await hlClient.getMetaAndAssetCtxs();
    const { allMarketCtxByCoin: ctxMap } = selectTopUniverseCoins(raw, opts.network, 30);
    allMarketCtxByCoin = ctxMap;
    for (const [coin, ctx] of ctxMap) {
      if (ctx.markPx > 0) {
        markPricesByCoin.set(coin, ctx.markPx);
      }
    }
  };

  try {
    for (const stage of opts.stages) {
      const t0 = Date.now();
      defaultLog('info', `========== 开始执行阶段: ${stage} ==========`);

      if (stage === 'universe') {
        const res = await syncFullPerpUniverse({
          hlClient,
          pg,
          network: opts.network,
          topLimit: 30,
          concurrency: opts.concurrency,
          onLog: defaultLog,
        });
        allMarketCtxByCoin = res.allMarketCtxByCoin;
        markPricesByCoin = res.markPricesByCoin;
        stageReports.universe = {
          totalActiveCoins: res.totalActiveCoins,
          nativeActiveCount: res.nativeActiveCount,
          hip3ActiveCount: res.hip3ActiveCount,
          dexCount: res.dexNames.length,
          dexNames: res.dexNames,
          delistedMarkedCount: res.delistedMarkedCount,
          elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      } else if (stage === 'ws-capture') {
        if (opts.wsSeconds > 0) {
          const activeCoins = await listActiveSliceCoins(pg, opts.network, [
            'core_anchor',
            'dynamic_top30',
          ]);
          const coins =
            activeCoins.length > 0 ? activeCoins.map((c) => c.coin) : ['BTC', 'ETH', 'SOL'];
          const res = await captureRealtimeTradesSlice({
            ch,
            network: opts.network,
            coins,
            durationSeconds: opts.wsSeconds,
            onLog: defaultLog,
          });
          stageReports['ws-capture'] = {
            ...res,
            elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          };
        }
      } else if (stage === 'candles') {
        const activeCoins = await listActiveSliceCoins(pg, opts.network, P0_PRIORITY_TIERS);
        const coins = activeCoins.map((c) => c.coin);
        const res = await syncCandlesForCoins({
          hlClient,
          ch,
          pg,
          network: opts.network,
          coins,
          intervals: ['15m', '1h', '4h'],
          concurrency: opts.concurrency,
          onLog: defaultLog,
        });
        stageReports.candles = {
          ...res,
          elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      } else if (stage === 'funding') {
        const activeCoins = await listActiveSliceCoins(pg, opts.network, P0_PRIORITY_TIERS);
        const coins = activeCoins.map((c) => c.coin);
        const res = await syncFundingRatesForCoins({
          hlClient,
          ch,
          pg,
          network: opts.network,
          coins,
          lookbackDays: 95,
          concurrency: opts.concurrency,
          onLog: defaultLog,
        });
        stageReports.funding = {
          ...res,
          elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      } else if (stage === 'l1') {
        const res = await runL1CandidateFunnel({
          ch,
          pg,
          network: opts.network,
          windowHours: 24,
          onLog: defaultLog,
        });
        stageReports.l1 = {
          ...res,
          elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      } else if (stage === 'l2') {
        await ensureMarketPricesLoaded();
        const targetPassedTotal = Math.max(10, opts.maxL3 - opts.legacyAnchors);
        const res = await runL2CandidateScreening({
          hlClient,
          ch,
          pg,
          network: opts.network,
          maxCandidates: opts.maxL2,
          minCandidates: opts.minL2,
          targetPassedTotal,
          concurrency: opts.concurrency,
          abstractionCache,
          markPricesByCoin,
          onLog: defaultLog,
        });
        stageReports.l2 = {
          checkedCount: res.checkedCount,
          passedCount: res.passedCount,
          prunedCount: res.prunedCount,
          failedCount: res.failedCount,
          elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      } else if (stage === 'l3') {
        await ensureMarketPricesLoaded();
        const res = await runL3TraderBackfillBatch({
          hlClient,
          ch,
          pg,
          network: opts.network,
          maxTraders: opts.maxL3,
          legacyAnchorsLimit: opts.legacyAnchors,
          concurrency: opts.concurrency,
          ...(opts.explicitAddresses.length > 0
            ? { explicitAddresses: opts.explicitAddresses }
            : {}),
          abstractionCache,
          markPricesByCoin,
          onLog: defaultLog,
        });
        stageReports.l3 = {
          ...res,
          elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      } else if (stage === 'stage4c') {
        await ensureMarketPricesLoaded();
        const extraCoins = await findTopNonSlicePerpCoins({
          ch,
          pg,
          network: opts.network,
          limit: opts.stage4cLimit,
        });
        const coinNames = extraCoins.map((c) => c.coin);
        if (coinNames.length > 0) {
          await upsertPinnedUniverseCoins({
            pg,
            network: opts.network,
            coins: coinNames,
            tier: 'candidate_backfill_pinned',
            allMarketCtxByCoin,
          });
          const [candleRes, fundingRes] = await Promise.all([
            syncCandlesForCoins({
              hlClient,
              ch,
              pg,
              network: opts.network,
              coins: coinNames,
              intervals: ['1h', '4h', '15m'],
              concurrency: opts.concurrency,
              onLog: defaultLog,
            }),
            syncFundingRatesForCoins({
              hlClient,
              ch,
              pg,
              network: opts.network,
              coins: coinNames,
              lookbackDays: 95,
              concurrency: opts.concurrency,
              onLog: defaultLog,
            }),
          ]);
          stageReports.stage4c = {
            pinnedCoinsCount: coinNames.length,
            pinnedCoins: coinNames,
            candles: candleRes,
            funding: fundingRes,
            elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          };
        } else {
          stageReports.stage4c = {
            pinnedCoinsCount: 0,
            pinnedCoins: [],
            elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          };
        }
      } else if (stage === 'p1-backfill') {
        const pendingRes = await pg.query<{ coin: string }>(
          `SELECT u.coin
             FROM data_center.slice_universe_coins u
            WHERE u.network = $1
              AND u.is_active = TRUE
              AND u.is_delisted = FALSE
              AND (
                (SELECT COUNT(*) FROM data_center.sync_watermarks w
                  WHERE w.network = $1
                    AND w.task_type = 'hl_candles'
                    AND w.scope_key IN (u.coin || ':15m', u.coin || ':1h', u.coin || ':4h')
                    AND w.status IN ('ok', 'degraded')) < 3
                OR NOT EXISTS (
                  SELECT 1 FROM data_center.sync_watermarks w2
                   WHERE w2.network = $1
                     AND w2.task_type = 'hl_funding'
                     AND w2.scope_key = u.coin
                     AND w2.status IN ('ok', 'degraded')
                )
              )
            ORDER BY CASE u.tier
              WHEN 'core_anchor' THEN 1
              WHEN 'dynamic_top30' THEN 2
              WHEN 'whale_position_pinned' THEN 3
              WHEN 'candidate_backfill_pinned' THEN 4
              WHEN 'full_perp_native' THEN 5
              ELSE 6
            END, COALESCE(u.day_ntl_vlm, u.day_ntl_vlm_usd::double precision, 0) DESC
            LIMIT $2`,
          [opts.network, opts.p1BatchLimit],
        );
        const batchCoins = pendingRes.rows.map((r) => r.coin);
        if (batchCoins.length > 0) {
          const [candles, funding] = await Promise.all([
            syncCandlesForCoins({
              hlClient,
              ch,
              pg,
              network: opts.network,
              coins: batchCoins,
              intervals: ['15m', '1h', '4h'],
              concurrency: opts.concurrency,
              onLog: defaultLog,
            }),
            syncFundingRatesForCoins({
              hlClient,
              ch,
              pg,
              network: opts.network,
              coins: batchCoins,
              lookbackDays: 95,
              concurrency: opts.concurrency,
              onLog: defaultLog,
            }),
          ]);
          stageReports['p1-backfill'] = {
            batchCoinsCount: batchCoins.length,
            batchCoinsSample: batchCoins.slice(0, 10),
            candles,
            funding,
            elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          };
        } else {
          stageReports['p1-backfill'] = {
            batchCoinsCount: 0,
            status: 'all_active_coins_covered',
            elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          };
        }
      } else if (stage === 'snapshots') {
        const snapRes = await recordCandidatePoolDailySnapshot(pg, opts.network);
        stageReports.snapshots = {
          ...snapRes,
          elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      }
    }

    const datasetSummary = await queryDataCenterDbSnapshot({
      pg,
      ch,
      network: opts.network,
    });

    const finalReport = {
      status: 'completed',
      network: opts.network,
      stagesExecuted: opts.stages,
      totalElapsedSec: Number(((Date.now() - startedAtMs) / 1000).toFixed(1)),
      rateLimiterMetrics: rateLimiter.getMetrics(),
      stageReports,
      datasetSummary,
    };

    console.log('\n========== 数据中心冷启动同步汇总 ==========');
    console.log(JSON.stringify(finalReport, null, 2));
  } finally {
    await Promise.allSettled([pg.end(), ch.close()]);
  }
}

main().catch((err) => {
  console.error(
    '[sync-data-center] 同步失败:',
    err instanceof Error ? (err.stack ?? err.message) : String(err),
  );
  process.exit(1);
});
