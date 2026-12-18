import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DemoteWhaleRequestSchema,
  EvmAddressSchema,
  NetworkModeSchema,
  PaginationQuerySchema,
  REDIS_STREAMS,
  WhaleListQuerySchema,
  WhaleTierSchema,
  type WhaleModelUpdateEvent,
  type WhaleTier,
} from '@echelonfi/contracts';
import { createHlClients, HlInfoReader, type LeaderboardRow } from '@echelonfi/hl-sdk';
import { parseWithSchema, AppError, type RedisStreamClient } from '@echelonfi/service-kit';
import type { Redis } from 'ioredis';
import type { WhaleRadarConfig } from './config.js';
import { syncWhitelistToIngest } from './ingest-sync.js';
import type { LeaderboardUpsertItem, WhaleRadarRepository } from './repository.js';

const WHITELIST_CACHE_KEY = 'echelon:cache:whitelisted-whales';

const SyncLeaderboardBodySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    network: NetworkModeSchema.optional(),
  })
  .default({ limit: 50 });

const PatchWhitelistBodySchema = z.object({
  whitelisted: z.boolean(),
  tier: WhaleTierSchema.optional(),
  reason: z.string().optional(),
});

const ModelRecommendationItemSchema = z.object({
  address: EvmAddressSchema,
  tier: WhaleTierSchema,
  score: z.number().min(0).max(100).optional(),
  winRate: z.number().min(0).max(1).optional(),
  retentionRate60s: z.number().optional(),
  maxDrawdown: z.number().optional(),
  avgLeverage: z.number().optional(),
  pnl90dUsdc: z.union([z.string(), z.number()]).optional(),
  styleTag: z.string().optional(),
  autoWhitelist: z.boolean().optional(),
  reason: z.string().optional(),
});

const ApplyModelBodySchema = z.object({
  version: z.string().min(1),
  description: z.string().default('AI 研究中心审批通过模型'),
  rulesConfig: z.record(z.string(), z.unknown()).default({}),
  weightsConfig: z.record(z.string(), z.unknown()).default({}),
  approvedBy: z.string().min(1).default('operator'),
  activate: z.boolean().default(true),
  recommendations: z.array(ModelRecommendationItemSchema).optional(),
  whales: z.array(ModelRecommendationItemSchema).optional(),
});

const RollbackBodySchema = z
  .object({
    operator: z.string().min(1).default('operator'),
    reason: z.string().optional(),
  })
  .default({ operator: 'operator' });

/** 根据 Hyperliquid 排行榜数据计算初筛评分与分级 */
function scoreLeaderboardRow(row: LeaderboardRow): {
  score: number;
  tier: WhaleTier;
  pnlRef: number;
  styleTag: string;
} {
  const perf =
    row.windowPerformances.month ??
    row.windowPerformances.allTime ??
    row.windowPerformances.week ??
    row.windowPerformances.day ?? { pnl: 0, roi: 0, vlm: 0 };

  const pnlScore = Math.max(0, Math.min(45, (perf.pnl / 1_000_000) * 45));
  const roiScore = Math.max(0, Math.min(35, perf.roi * 35));
  const acctScore = Math.max(0, Math.min(20, (row.accountValue / 2_000_000) * 20));
  const score = Number((pnlScore + roiScore + acctScore).toFixed(2));

  let tier: WhaleTier = 'B';
  if (perf.pnl <= 0 || row.accountValue < 5_000) {
    tier = 'eliminated';
  } else if (score >= 75) {
    tier = 'S';
  } else if (score >= 50) {
    tier = 'A';
  }

  const styleTag =
    perf.vlm > 50_000_000
      ? 'high_volume_trader'
      : perf.roi > 0.5
        ? 'high_roi_alpha'
        : 'steady_leaderboard';

  return { score, tier, pnlRef: perf.pnl, styleTag };
}

export interface RegisterWhaleRadarRoutesDeps {
  app: FastifyInstance;
  config: WhaleRadarConfig;
  repo: WhaleRadarRepository;
  redis: Redis;
  streamClient: RedisStreamClient;
}

/** 注册鲸鱼雷达服务全部 REST 路由 */
export function registerWhaleRadarRoutes(deps: RegisterWhaleRadarRoutesDeps): void {
  const { app, config, repo, redis, streamClient } = deps;

  const publishModelEvent = async (event: Omit<WhaleModelUpdateEvent, 'eventId' | 'occurredAtMs'>) => {
    const fullEvent: WhaleModelUpdateEvent = {
      ...event,
      eventId: randomUUID(),
      occurredAtMs: Date.now(),
    };
    return streamClient.publish(REDIS_STREAMS.WHALE_MODEL_UPDATES, fullEvent);
  };

  const refreshCacheAndSyncIngest = async () => {
    const whales = await repo.listWhitelistedAddresses();
    await redis.set(WHITELIST_CACHE_KEY, JSON.stringify(whales));
    const ingestSync = await syncWhitelistToIngest({
      ingestServiceUrl: config.ingestServiceUrl,
      timeoutMs: config.ingestSyncTimeoutMs,
      whales,
      logger: app.log,
    });
    return { whales, ingestSync };
  };

  /** 同步 HL 官方排行榜到 radar.whales */
  app.post('/v1/whales/sync-leaderboard', async (request) => {
    const body = parseWithSchema(SyncLeaderboardBodySchema, request.body ?? {});
    const targetNetwork = body.network ?? config.leaderboardNetwork;
    const activeModelVersion = await repo.ensureBaselineModel();

    const { infoClient, config: hlConfig } = createHlClients({ network: targetNetwork });
    const reader = new HlInfoReader(infoClient, hlConfig);
    let rows: LeaderboardRow[];
    try {
      rows = await reader.getLeaderboard(body.limit);
    } catch (firstErr) {
      app.log.warn(
        { err: firstErr instanceof Error ? firstErr.message : String(firstErr) },
        '首次拉取 HL 排行榜失败，改用长超时通道重试',
      );
      try {
        const res = await fetch(hlConfig.leaderboardUrl, {
          signal: AbortSignal.timeout(45_000),
        });
        if (!res.ok) {
          throw new Error(`HL leaderboard HTTP ${res.status}`);
        }
        const payload = (await res.json()) as {
          leaderboardRows?: Array<{
            ethAddress: string;
            displayName?: string | null;
            accountValue?: string;
            windowPerformances?: Array<[string, { pnl?: string; roi?: string; vlm?: string }]>;
          }>;
        };
        rows = (payload.leaderboardRows ?? []).slice(0, body.limit).map((row) => {
          const windowPerformances: LeaderboardRow['windowPerformances'] = {};
          for (const [win, perf] of row.windowPerformances ?? []) {
            windowPerformances[win] = {
              pnl: Number(perf.pnl ?? 0),
              roi: Number(perf.roi ?? 0),
              vlm: Number(perf.vlm ?? 0),
            };
          }
          return {
            ethAddress: row.ethAddress.toLowerCase() as `0x${string}`,
            displayName: row.displayName ?? null,
            accountValue: Number(row.accountValue ?? 0),
            windowPerformances,
          };
        });
      } catch (retryErr) {
        const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        throw new AppError('UPSTREAM_ERROR', `拉取 HL 排行榜失败: ${msg}`, 502);
      }
    }

    const items: LeaderboardUpsertItem[] = [];
    for (const row of rows) {
      const addrCheck = EvmAddressSchema.safeParse(row.ethAddress);
      if (!addrCheck.success) continue;

      const { score, tier, pnlRef, styleTag } = scoreLeaderboardRow(row);
      items.push({
        address: addrCheck.data.toLowerCase(),
        tier,
        styleTag,
        score,
        pnl90dUsdc: pnlRef.toFixed(6),
        modelVersion: activeModelVersion,
        metricsSnapshot: {
          displayName: row.displayName,
          accountValue: row.accountValue,
          windowPerformances: row.windowPerformances,
          leaderboardNetwork: targetNetwork,
        },
      });
    }

    const result = await repo.upsertLeaderboardWhales(items);
    return {
      network: targetNetwork,
      fetchedCount: rows.length,
      syncedCount: result.whales.length,
      insertedCount: result.insertedCount,
      updatedCount: result.updatedCount,
      items: result.whales,
      syncedAt: new Date().toISOString(),
    };
  });

  /** 分页查询鲸鱼列表 */
  app.get('/v1/whales', async (request) => {
    const query = parseWithSchema(WhaleListQuerySchema, request.query ?? {});
    return repo.listWhales(query);
  });

  /** 查询白名单鲸鱼列表 */
  app.get('/v1/whales/whitelist', async (request) => {
    const pagination = parseWithSchema(PaginationQuerySchema, request.query ?? {});
    return repo.listWhales({
      ...pagination,
      status: 'whitelisted',
    });
  });

  /** 开关单个鲸鱼白名单状态并容错同步 ingest-service */
  app.patch('/v1/whales/:address/whitelist', async (request) => {
    const { address } = parseWithSchema(
      z.object({ address: EvmAddressSchema }),
      request.params,
    );
    const body = parseWithSchema(PatchWhitelistBodySchema, request.body);

    const whale = await repo.updateWhitelistStatus({
      address,
      whitelisted: body.whitelisted,
      tier: body.tier,
      reason: body.reason,
    });

    const streamMessageId = await publishModelEvent({
      updateType: 'whitelist_changed',
      whaleAddress: whale.address,
      tier: whale.tier,
      reason: body.reason ?? (body.whitelisted ? '加入白名单' : '移出白名单'),
      triggeredBy: 'whale-radar-service',
    });

    const { whales: whitelistedAddresses, ingestSync } = await refreshCacheAndSyncIngest();
    return {
      whale,
      whitelistedCount: whitelistedAddresses.length,
      streamMessageId,
      ingestSync,
    };
  });

  /** 实时降级鲸鱼 */
  app.post('/v1/whales/demote', async (request) => {
    const body = parseWithSchema(DemoteWhaleRequestSchema, request.body);
    const whale = await repo.demoteWhale(body.address, body.reason);

    const streamMessageId = await publishModelEvent({
      updateType: 'whale_demoted',
      whaleAddress: whale.address,
      tier: whale.tier,
      reason: body.reason,
      triggeredBy: body.triggeredBy,
    });

    const { ingestSync } = await refreshCacheAndSyncIngest();
    return { whale, streamMessageId, ingestSync };
  });

  /** 查询鲸鱼评分模型版本列表 */
  app.get('/v1/models', async () => {
    return repo.listModels();
  });

  /** 接收 ai-research-service 审批通过的模型与 S/A/B 评分 */
  app.post('/v1/models/apply', async (request) => {
    const body = parseWithSchema(ApplyModelBodySchema, request.body);
    const rawRecs = body.recommendations ?? body.whales ?? [];

    const applied = await repo.applyModelVersion({
      version: body.version,
      description: body.description,
      rulesConfig: body.rulesConfig,
      weightsConfig: body.weightsConfig,
      approvedBy: body.approvedBy,
      activate: body.activate,
      recommendations: rawRecs.map((rec) => ({
        ...rec,
        pnl90dUsdc:
          rec.pnl90dUsdc !== undefined ? Number(rec.pnl90dUsdc).toFixed(6) : undefined,
      })),
    });

    const streamMessageId = await publishModelEvent({
      updateType: 'model_activated',
      modelVersion: applied.model.version,
      reason: body.description,
      triggeredBy: body.approvedBy,
    });

    await redis.set(WHITELIST_CACHE_KEY, JSON.stringify(applied.whitelistedAddresses));
    const ingestSync = await syncWhitelistToIngest({
      ingestServiceUrl: config.ingestServiceUrl,
      timeoutMs: config.ingestSyncTimeoutMs,
      whales: applied.whitelistedAddresses,
      logger: app.log,
    });

    return {
      model: applied.model,
      updatedWhalesCount: applied.updatedWhalesCount,
      whitelistedCount: applied.whitelistedCount,
      streamMessageId,
      ingestSync,
    };
  });

  /** 一键回滚模型版本 */
  app.post('/v1/models/:version/rollback', async (request) => {
    const { version } = parseWithSchema(z.object({ version: z.string().min(1) }), request.params);
    const body = parseWithSchema(RollbackBodySchema, request.body ?? {});

    const rolled = await repo.rollbackModelVersion(version, body.operator);

    const streamMessageId = await publishModelEvent({
      updateType: 'model_rolled_back',
      modelVersion: rolled.rolledBackTo.version,
      reason: body.reason ?? `回滚至版本 ${rolled.rolledBackTo.version}`,
      triggeredBy: body.operator,
    });

    await redis.set(WHITELIST_CACHE_KEY, JSON.stringify(rolled.whitelistedAddresses));
    const ingestSync = await syncWhitelistToIngest({
      ingestServiceUrl: config.ingestServiceUrl,
      timeoutMs: config.ingestSyncTimeoutMs,
      whales: rolled.whitelistedAddresses,
      logger: app.log,
    });

    return {
      rolledBackTo: rolled.rolledBackTo,
      previousActiveVersion: rolled.previousActiveVersion,
      streamMessageId,
      ingestSync,
    };
  });
}
