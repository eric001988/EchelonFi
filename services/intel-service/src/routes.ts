import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MarketSnapshotQuerySchema, NetworkModeSchema } from '@echelonfi/contracts';
import { AppError, parseWithSchema } from '@echelonfi/service-kit';
import { EVENT_CATEGORIES } from './classifier.js';
import type { IntelCollector } from './collector.js';
import type { IntelConfig } from './config.js';
import type { MediaIntelCollector } from './media-collector.js';
import type { IntelScheduler } from './scheduler.js';

const RefreshSnapshotsBodySchema = z
  .object({
    network: NetworkModeSchema.optional(),
    coins: z.array(z.string().min(1)).optional(),
  })
  .default({});

const CoinSnapshotQuerySchema = z.object({
  network: NetworkModeSchema.optional(),
});

const PitIntelQuerySchema = z.object({
  asOfMs: z.coerce.number().int().positive().optional(),
  windowMs: z.coerce.number().int().min(60_000).max(30 * 86_400_000).optional().default(21_600_000),
  assetClass: z.enum(['major', 'altcoin', 'HIP-3']).optional().default('major'),
  coin: z.string().min(1).optional().default('BTC'),
});

const ByAssetQuerySchema = z.object({
  asOfMs: z.coerce.number().int().positive().optional(),
  windowMs: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(365 * 86_400_000)
    .optional()
    .default(7 * 86_400_000),
  category: z.enum(EVENT_CATEGORIES).optional(),
  minSeverity: z.coerce.number().int().min(0).max(4).optional().default(0),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

const ByCategoryQuerySchema = z.object({
  asOfMs: z.coerce.number().int().positive().optional(),
  windowMs: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(365 * 86_400_000)
    .optional()
    .default(7 * 86_400_000),
  assetSymbol: z.string().min(1).optional(),
  minSeverity: z.coerce.number().int().min(0).max(4).optional().default(0),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

const PitMacroQuerySchema = z.object({
  asOfMs: z.coerce.number().int().positive().optional(),
  indexName: z.string().min(1).optional().default('fear_greed_index'),
  limit: z.coerce.number().int().min(1).max(365).optional().default(1),
});

const TriggerMediaSyncBodySchema = z
  .object({
    target: z
      .enum(['all', 'fng', 'binance', 'rss', 'zh_flash', 'global_rss', 'aliases', 'backfill_events'])
      .optional()
      .default('all'),
    mode: z.enum(['realtime', 'backfill']).optional().default('realtime'),
    binanceLookbackDays: z.number().int().min(1).max(365).optional(),
    fngLimit: z.number().int().min(1).max(3650).optional(),
    concurrency: z.number().int().min(1).max(20).optional(),
  })
  .default({});

/** 注册情报采集服务 REST 路由（兼容旧版行情快照 + 多线程常驻观测 + 分类/资产高速点查） */
export function registerIntelRoutes(params: {
  app: FastifyInstance;
  config: IntelConfig;
  collector: IntelCollector;
  mediaCollector?: MediaIntelCollector;
  scheduler?: IntelScheduler;
}): void {
  const { app, config, collector, mediaCollector, scheduler } = params;

  /** 批量查询市场快照 */
  app.get('/v1/snapshots', async (request) => {
    const query = parseWithSchema(
      MarketSnapshotQuerySchema.extend({
        network: NetworkModeSchema.default(config.pollNetwork),
      }),
      request.query ?? {},
    );
    return collector.getSnapshots({
      coins: query.coins,
      network: query.network,
    });
  });

  /** 查询单个币种最新快照 */
  app.get('/v1/snapshots/:coin', async (request) => {
    const { coin } = parseWithSchema(z.object({ coin: z.string().min(1) }), request.params);
    const query = parseWithSchema(CoinSnapshotQuerySchema, request.query ?? {});
    const network = query.network ?? config.pollNetwork;
    return collector.getSnapshotByCoin(coin, network);
  });

  /** 查询全局市场风险汇总状态 */
  app.get('/v1/risk', async (request) => {
    const query = parseWithSchema(CoinSnapshotQuerySchema, request.query ?? {});
    const network = query.network ?? config.pollNetwork;
    return collector.getGlobalRisk(network);
  });

  /** 兼容路由：获取最新市场行情快照与匿名宏观/行业情绪概览 */
  app.get('/v1/intel/latest', async (request) => {
    const query = parseWithSchema(
      MarketSnapshotQuerySchema.extend({
        network: NetworkModeSchema.default(config.pollNetwork),
      }),
      request.query ?? {},
    );
    const nowMs = Date.now();
    const [snapshotsResult, risk, pit] = await Promise.all([
      collector.getSnapshots({ coins: query.coins, network: query.network }),
      collector.getGlobalRisk(query.network),
      mediaCollector
        ? mediaCollector
            .queryPitAnonymizedIntel({
              asOfMs: nowMs,
              windowMs: 6 * 3_600_000,
              assetClass: 'major',
              coin: query.coins?.[0] ?? 'BTC',
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    return {
      ...snapshotsResult,
      risk,
      anonymizedIntel6h: pit,
    };
  });

  /** 脱敏点时查询接口（升级走高速前缀索引表 echelonfi.intel_asset_category_events 与 intel_macro_indices） */
  app.get('/v1/intel/pit', async (request) => {
    if (!mediaCollector) {
      throw new AppError('UPSTREAM_ERROR', '媒体情报点时查询器未启用', 503);
    }
    const query = parseWithSchema(PitIntelQuerySchema, request.query ?? {});
    return mediaCollector.queryPitAnonymizedIntel({
      asOfMs: query.asOfMs ?? Date.now(),
      windowMs: query.windowMs,
      assetClass: query.assetClass,
      coin: query.coin,
    });
  });

  /** 新增：按资产高速点查脱敏情报事件（支持 BTC / kPEPE / xyz:NVDA / MARKET 等原生符号） */
  app.get('/v1/intel/by-asset/:coin', async (request) => {
    if (!mediaCollector) {
      throw new AppError('UPSTREAM_ERROR', '媒体情报查询器未启用', 503);
    }
    const { coin } = parseWithSchema(z.object({ coin: z.string().min(1) }), request.params);
    const query = parseWithSchema(ByAssetQuerySchema, request.query ?? {});
    return mediaCollector.queryEventsByAsset({
      coin,
      asOfMs: query.asOfMs ?? Date.now(),
      windowMs: query.windowMs,
      category: query.category,
      minSeverity: query.minSeverity,
      limit: query.limit,
    });
  });

  /** 新增：按事件分类高速查询脱敏情报事件（8 大 event_category） */
  app.get('/v1/intel/by-category/:category', async (request) => {
    if (!mediaCollector) {
      throw new AppError('UPSTREAM_ERROR', '媒体情报查询器未启用', 503);
    }
    const { category } = parseWithSchema(
      z.object({ category: z.enum(EVENT_CATEGORIES) }),
      request.params,
    );
    const query = parseWithSchema(ByCategoryQuerySchema, request.query ?? {});
    return mediaCollector.queryEventsByCategory({
      category,
      asOfMs: query.asOfMs ?? Date.now(),
      windowMs: query.windowMs,
      assetSymbol: query.assetSymbol,
      minSeverity: query.minSeverity,
      limit: query.limit,
    });
  });

  /** 点时宏观指标查询（只读 echelonfi.intel_macro_indices） */
  app.get('/v1/intel/macro', async (request) => {
    if (!mediaCollector) {
      throw new AppError('UPSTREAM_ERROR', '宏观指标查询器未启用', 503);
    }
    const query = parseWithSchema(PitMacroQuerySchema, request.query ?? {});
    const items = await mediaCollector.queryPitMacroIndex({
      asOfMs: query.asOfMs ?? Date.now(),
      indexName: query.indexName,
      limit: query.limit,
    });
    return { items };
  });

  /** 情报采集器健康度、多线程池、调度器、注册源以及按分类/按资产统计（脱敏，绝不含原文） */
  app.get('/v1/intel/status', async () => {
    if (!mediaCollector) {
      throw new AppError('UPSTREAM_ERROR', '媒体情报采集器未启用', 503);
    }
    const status = await mediaCollector.getCollectorStatus();
    return {
      ...status,
      scheduler: scheduler ? scheduler.getState() : null,
    };
  });

  /** 手动触发一轮多线程媒体/宏观情报同步或别名/展开表维护 */
  app.post('/v1/intel/sync', async (request) => {
    if (!mediaCollector) {
      throw new AppError('UPSTREAM_ERROR', '媒体情报采集器未启用', 503);
    }
    const body = parseWithSchema(TriggerMediaSyncBodySchema, request.body ?? {});
    const isBackfill = body.mode === 'backfill';
    const concurrency = body.concurrency ?? config.syncConcurrency;

    if (body.target === 'aliases') {
      return { target: 'aliases', result: await mediaCollector.syncAssetAliasesFromUniverse() };
    }
    if (body.target === 'backfill_events') {
      return {
        target: 'backfill_events',
        result: await mediaCollector.backfillHistoricalAssetCategoryEvents(),
      };
    }
    if (body.target === 'all') {
      const parallel = await mediaCollector.syncAllParallel({
        mode: body.mode,
        fngLimit: body.fngLimit ?? (isBackfill ? 210 : 7),
        binanceDays: body.binanceLookbackDays ?? (isBackfill ? 100 : 2),
        concurrency,
      });
      return { mode: body.mode, target: body.target, ...parallel };
    }

    const result: Record<string, unknown> = { mode: body.mode, target: body.target, concurrency };
    if (body.target === 'fng') {
      result.fearGreed = await mediaCollector.syncFearAndGreed({
        limit: body.fngLimit ?? (isBackfill ? 210 : 7),
        isBackfill,
      });
    } else if (body.target === 'binance') {
      result.binanceCms = await mediaCollector.syncBinanceCms({
        lookbackDays: body.binanceLookbackDays ?? (isBackfill ? 100 : 2),
        concurrency,
        isBackfill,
      });
    } else if (body.target === 'rss') {
      result.rss = await mediaCollector.syncRssSources({ sourceCategory: 'all', concurrency });
    } else if (body.target === 'zh_flash') {
      result.rss = await mediaCollector.syncRssSources({ sourceCategory: 'zh_flash', concurrency });
    } else if (body.target === 'global_rss') {
      result.rss = await mediaCollector.syncRssSources({
        sourceCategory: 'global_media',
        concurrency,
      });
    }
    return result;
  });

  /** 立即触发一次行情快照采集并写入 ClickHouse + Redis */
  app.post('/v1/snapshots/refresh', async (request) => {
    const body = parseWithSchema(RefreshSnapshotsBodySchema, request.body ?? {});
    return collector.collectAndPersist({
      network: body.network ?? config.pollNetwork,
      extraCoins: body.coins,
    });
  });
}
