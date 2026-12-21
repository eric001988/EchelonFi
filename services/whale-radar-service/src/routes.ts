import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DemoteWhaleRequestSchema,
  EvmAddressSchema,
  KoiCandidateListQuerySchema,
  KoiRulesetStatusSchema,
  NetworkModeSchema,
  REDIS_STREAMS,
  RescoreRadarV2RequestSchema,
  WhaleListQuerySchema,
  WhaleTierSchema,
  type WhaleModelUpdateEvent,
  type WhaleTier,
} from '@echelonfi/contracts';
import { createHlClients, type LeaderboardRow } from '@echelonfi/hl-sdk';
import { parseWithSchema, AppError, type RedisStreamClient } from '@echelonfi/service-kit';
import type { Redis } from 'ioredis';
import type { WhaleRadarConfig } from './config.js';
import { syncWhitelistToIngest } from './ingest-sync.js';
import {
  capTierByActivity,
  evaluateWhaleActivity,
  fetchWhaleTradingProfiles,
} from './profile-analyzer.js';
import type { LeaderboardUpsertItem, WhaleRadarRepository } from './repository.js';
import type { RadarClickHouseDataSource } from './v2-data-source.js';
import type { KoiRadarV2Repository } from './v2-repository.js';
import { runRadarV2Rescore } from './v2-rescore-runner.js';
import { evaluateRulesetPromotionGate } from './v2-ruleset.js';
import type { RadarV2RescoreScheduler } from './v2-scheduler.js';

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

const NumericPnlSchema = z
  .union([
    z.number().finite(),
    z.string().regex(/^-?\d+(\.\d+)?$/, 'pnl90dUsdc 必须为合法数值字符串'),
  ])
  .transform((v) => {
    const num = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(num)) {
      throw new Error('pnl90dUsdc 必须为有限数字');
    }
    return num.toFixed(6);
  });

const ModelRecommendationItemSchema = z.object({
  address: EvmAddressSchema,
  tier: WhaleTierSchema,
  score: z.number().min(0).max(100).optional(),
  winRate: z.number().min(0).max(1).optional(),
  retentionRate60s: z.number().optional(),
  maxDrawdown: z.number().optional(),
  avgLeverage: z.number().optional(),
  pnl90dUsdc: NumericPnlSchema.optional(),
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

const CreateRulesetBodySchema = z.object({
  rulesetVersion: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  description: z.string().default(''),
  status: KoiRulesetStatusSchema.optional(),
  preFilterConfig: z.record(z.string(), z.unknown()).optional(),
  antiCheatThresholds: z.record(z.string(), z.unknown()).optional(),
  copyabilityWeights: z.record(z.string(), z.unknown()).optional(),
  styleClassifierConfig: z.record(z.string(), z.unknown()).optional(),
  parentVersion: z.string().min(1).nullable().optional(),
  createdByRoundId: z.string().uuid().nullable().optional(),
});

const RulesetOosMetricsBodySchema = z.object({
  oosNetCopyExpectancyAllIn15sBps: z.number().finite(),
  oosNetCopyExpectancyAllIn30sBps: z.number().finite().optional(),
  oosSharpe: z.number().finite(),
  oosMaxDrawdown: z.number().min(0).max(1),
  oosBlowupRate: z.number().min(0).max(1).optional(),
  pValueVsRandom: z.number().min(0).max(1).optional(),
});

const EvaluatePromotionGateBodySchema = z.object({
  newCandidateSamples: z.number().int().nonnegative(),
  oosRoundTripCount: z.number().int().nonnegative(),
  oosQualifiedKoiCount: z.number().int().nonnegative(),
  leakageAuditPassed: z.boolean(),
  candidate: RulesetOosMetricsBodySchema,
  activeBaseline: RulesetOosMetricsBodySchema,
  leaderboardBaseline: RulesetOosMetricsBodySchema,
  thresholds: z
    .object({
      minNewCandidateSamples: z.number().int().nonnegative().optional(),
      minOosRoundTripCount: z.number().int().nonnegative().optional(),
      minOosQualifiedKoiCount: z.number().int().nonnegative().optional(),
      minCandidateExpectancy15sAllInBps: z.number().finite().optional(),
      minExpectancyLiftVsActiveBps: z.number().finite().optional(),
      minExpectancyLiftVsLeaderboardBps: z.number().finite().optional(),
      minCandidateSharpe: z.number().finite().optional(),
      minSharpeLiftVsActive: z.number().finite().optional(),
      minSharpeLiftVsLeaderboard: z.number().finite().optional(),
      maxCandidateDrawdown: z.number().min(0).max(1).optional(),
      minDrawdownReductionVsLeaderboardRatio: z.number().min(0).max(1).optional(),
      maxDrawdownIncreaseVsActive: z.number().min(0).max(1).optional(),
      maxOosBlowupRate: z.number().min(0).max(1).optional(),
      maxPValueVsRandom: z.number().min(0).max(1).optional(),
    })
    .optional(),
});

const MIN_LEADERBOARD_ACCOUNT_VALUE_USDC = 10_000;

/** 根据 Hyperliquid 排行榜数据计算初筛评分与分级（休眠账号不得为 S/A） */
export function scoreLeaderboardRow(
  row: LeaderboardRow,
  isActive = true,
): {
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
  if (perf.pnl <= 0 || row.accountValue < MIN_LEADERBOARD_ACCOUNT_VALUE_USDC) {
    tier = 'eliminated';
  } else if (score >= 75) {
    tier = 'S';
  } else if (score >= 50) {
    tier = 'A';
  }
  tier = capTierByActivity(tier, isActive);

  const styleTag =
    perf.vlm > 50_000_000
      ? 'high_volume_trader'
      : perf.roi > 0.5
        ? 'high_roi_alpha'
        : 'steady_leaderboard';

  return { score, tier, pnlRef: perf.pnl, styleTag };
}

/** 拉取全量 HL 官方排行榜（带 45s 超时与 1 次重试，避免直接 slice 截断漏掉高分聪明钱） */
async function fetchFullLeaderboardRows(leaderboardUrl: string): Promise<LeaderboardRow[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(leaderboardUrl, {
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
      return (payload.leaderboardRows ?? []).map((row) => {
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
    } catch (err) {
      lastError = err;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
  const msg = lastError instanceof Error ? lastError.message : String(lastError);
  throw new AppError('UPSTREAM_ERROR', `拉取 HL 排行榜失败: ${msg}`, 502);
}

export interface RegisterWhaleRadarRoutesDeps {
  app: FastifyInstance;
  config: WhaleRadarConfig;
  repo: WhaleRadarRepository;
  v2Repo?: KoiRadarV2Repository;
  chSource?: RadarClickHouseDataSource;
  rescoreScheduler?: RadarV2RescoreScheduler;
  redis: Redis;
  streamClient: RedisStreamClient;
}

function assertAdminAuthorized(request: FastifyRequest, expectedToken: string | null): void {
  if (!expectedToken) return;
  const headerToken = request.headers['x-admin-token'];
  const authHeader = request.headers.authorization;
  const candidate =
    typeof headerToken === 'string'
      ? headerToken.trim()
      : typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';

  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (
    candidateBuf.length !== expectedBuf.length ||
    !timingSafeEqual(candidateBuf, expectedBuf)
  ) {
    throw new AppError('UNAUTHORIZED', '缺少或无效的管理鉴权凭证', 401);
  }
}

/** 注册鲸鱼雷达服务全部 REST 路由 */
export function registerWhaleRadarRoutes(deps: RegisterWhaleRadarRoutesDeps): void {
  const { app, config, repo, v2Repo, chSource, rescoreScheduler, redis, streamClient } = deps;

  const requireV2Deps = () => {
    if (!v2Repo || !chSource) {
      throw new AppError('INTERNAL_ERROR', '锦鲤雷达 V2 数据中心组件尚未初始化', 503);
    }
    return { v2Repo, chSource };
  };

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

  /**
   * [V2 主流程] 零排行榜数据中心驱动的锦鲤全量/定向重算：
   * 直接消费 PG radar.trader_candidates + CH echelon_research_ro（fills/funding/ledger/snapshots/candles），
   * 复用 decision-core reconstructRoundTrips + computeRoundTripMtM，落盘候选评估并投影优质锦鲤至 radar.whales。
   */
  app.post('/v1/radar/v2/rescore', async (request) => {
    assertAdminAuthorized(request, config.adminToken);
    const { v2Repo: vr, chSource: ch } = requireV2Deps();
    const body = parseWithSchema(RescoreRadarV2RequestSchema, request.body ?? {});
    const targetNetwork = body.network ?? config.dataCenterNetwork;

    const output = await runRadarV2Rescore(
      { chSource: ch, v2Repo: vr, legacyRepo: repo },
      {
        network: targetNetwork,
        rulesetVersion: body.rulesetVersion,
        addresses: body.addresses,
        asOfMs: body.asOfMs,
        windowDays: body.windowDays,
        limit: body.limit,
        projectToWhales: body.projectToWhales,
      },
    );

    if (body.projectToWhales) {
      await refreshCacheAndSyncIngest();
    }

    return output.summary;
  });

  /** [V2 主流程] 查询常驻增量结算调度器状态与待评估队列实时统计 */
  app.get('/v1/radar/v2/scheduler/status', async () => {
    const { v2Repo: vr } = requireV2Deps();
    const queueStats = await vr.getRescoreQueueStats(
      config.dataCenterNetwork,
      config.autoRescore.staleAfterHours,
    );
    return {
      scheduler: rescoreScheduler
        ? { ...rescoreScheduler.getStatus(), queueStats }
        : {
            enabled: false,
            started: false,
            running: false,
            totalRuns: 0,
            totalEvaluated: 0,
            totalQualifiedProjected: 0,
            failureCount: 0,
            lastMode: null,
            lastStartedAt: null,
            lastFinishedAt: null,
            lastDurationMs: null,
            lastError: null,
            queueStats,
          },
      queueStats,
    };
  });

  /** [V2 主流程] 分页查询本地数据中心候选池（含反作弊状态、双口径净期望、风格标签与状态分布） */
  app.get('/v1/radar/v2/candidates', async (request) => {
    const { v2Repo: vr } = requireV2Deps();
    const query = parseWithSchema(KoiCandidateListQuerySchema, request.query ?? {});
    return vr.listCandidates({
      ...query,
      network: query.network ?? config.dataCenterNetwork,
    });
  });

  /** [V2 规则集治理] 查询全部版本化筛选规则集与当前激活版本 */
  app.get('/v1/radar/v2/rulesets', async () => {
    const { v2Repo: vr } = requireV2Deps();
    await vr.ensureBaselineRuleset();
    return vr.listRulesets();
  });

  /** [V2 规则集治理] 创建或更新版本化筛选规则集（默认 draft，禁止未经 Promotion Gate 直接跃升） */
  app.post('/v1/radar/v2/rulesets', async (request) => {
    assertAdminAuthorized(request, config.adminToken);
    const { v2Repo: vr } = requireV2Deps();
    const body = parseWithSchema(CreateRulesetBodySchema, request.body);
    const ruleset = await vr.upsertRuleset({
      rulesetVersion: body.rulesetVersion,
      name: body.name,
      description: body.description,
      status: body.status ?? 'draft',
      preFilterConfig: body.preFilterConfig,
      antiCheatThresholds: body.antiCheatThresholds,
      copyabilityWeights: body.copyabilityWeights,
      styleClassifierConfig: body.styleClassifierConfig,
      parentVersion: body.parentVersion ?? null,
      createdByRoundId: body.createdByRoundId ?? null,
    });
    return { ruleset };
  });

  /**
   * [V2 规则集治理] Promotion Gate（晋级闸门）：
   * 校验新增样本量门槛 + OOS 净可跟单期望/夏普/回撤相对线上基线与排行榜基准显著提升；
   * 全部达标才允许提交 pending_approval（落库 validation），否则归档 rejected（落库 archived）并输出逐项原因。
   */
  app.post('/v1/radar/v2/rulesets/:version/evaluate-promotion', async (request) => {
    assertAdminAuthorized(request, config.adminToken);
    const { v2Repo: vr } = requireV2Deps();
    const { version } = parseWithSchema(z.object({ version: z.string().min(1) }), request.params);
    const body = parseWithSchema(EvaluatePromotionGateBodySchema, request.body);

    // 确保目标规则集版本存在
    await vr.getRulesetConfig(version);

    const gateResult = evaluateRulesetPromotionGate(
      {
        rulesetVersion: version,
        newCandidateSamples: body.newCandidateSamples,
        oosRoundTripCount: body.oosRoundTripCount,
        oosQualifiedKoiCount: body.oosQualifiedKoiCount,
        leakageAuditPassed: body.leakageAuditPassed,
        candidate: body.candidate,
        activeBaseline: body.activeBaseline,
        leaderboardBaseline: body.leaderboardBaseline,
      },
      body.thresholds,
    );

    const updatedRuleset = await vr.savePromotionGateResult(version, gateResult, {
      newCandidateSamples: body.newCandidateSamples,
      oosRoundTripCount: body.oosRoundTripCount,
      oosQualifiedKoiCount: body.oosQualifiedKoiCount,
      leakageAuditPassed: body.leakageAuditPassed,
      candidate: body.candidate,
      activeBaseline: body.activeBaseline,
      leaderboardBaseline: body.leaderboardBaseline,
    });

    return {
      gate: gateResult,
      ruleset: updatedRuleset,
    };
  });

  /**
   * [兼容旧路由 - 已降级为对照基线入口] 同步 HL 官方排行榜到 radar.whales
   * 锦鲤雷达 V2 主发现路径已全面切换为本地数据中心 POST /v1/radar/v2/rescore。
   */
  app.post('/v1/whales/sync-leaderboard', async (request) => {
    const body = parseWithSchema(SyncLeaderboardBodySchema, request.body ?? {});
    const targetNetwork = body.network ?? config.leaderboardNetwork;
    const activeModelVersion = await repo.ensureBaselineModel();

    const { config: hlConfig } = createHlClients({ network: targetNetwork });
    const rows = await fetchFullLeaderboardRows(hlConfig.leaderboardUrl);

    const candidates: Array<{ item: LeaderboardUpsertItem; pnlRef: number }> = [];
    for (const row of rows) {
      const addrCheck = EvmAddressSchema.safeParse(row.ethAddress);
      if (!addrCheck.success) continue;
      if (row.accountValue < MIN_LEADERBOARD_ACCOUNT_VALUE_USDC) continue;

      const { score, tier, pnlRef, styleTag } = scoreLeaderboardRow(row);
      if (pnlRef <= 0 || tier === 'eliminated') continue;

      candidates.push({
        pnlRef,
        item: {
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
            baseTier: tier,
          },
        },
      });
    }

    // 先过滤正收益与账户规模，再按评分与收益降序排序截取前 limit 条
    candidates.sort((a, b) => b.item.score - a.item.score || b.pnlRef - a.pnlRef);
    const items = candidates.slice(0, body.limit).map((c) => c.item);

    const accountValueByAddr = new Map<string, number>();
    for (const item of items) {
      const av = Number(item.metricsSnapshot.accountValue ?? 0);
      if (Number.isFinite(av) && av > 0) accountValueByAddr.set(item.address.toLowerCase(), av);
    }
    const profiles = await fetchWhaleTradingProfiles({
      addresses: items.map((i) => i.address),
      accountValueByAddr,
      network: targetNetwork,
      concurrency: 2,
      minGapMs: 350,
    });
    const evalNowMs = Date.now();
    for (const item of items) {
      const profile = profiles.get(item.address.toLowerCase());
      if (profile) {
        const activity = evaluateWhaleActivity(
          {
            profiled: true,
            lastTradeTimeMs: profile.lastTradeTimeMs,
            closedTradeCount: profile.closedTradeCount,
            tradesPerDay: profile.tradesPerDay,
            recentTrades7d: profile.recentTrades7d,
          },
          config.activityRules,
          evalNowMs,
        );
        item.tier = capTierByActivity(item.tier, activity.isActive);
      } else {
        item.tier = capTierByActivity(item.tier, false);
      }
    }

    const result = await repo.upsertLeaderboardWhales(items);
    const profileRes = await repo.updateWhaleTradingProfiles(profiles, evalNowMs);
    const summary = await repo.getActivitySummary();
    const latest = await repo.listWhales({ limit: body.limit, offset: 0 });
    return {
      network: targetNetwork,
      fetchedCount: rows.length,
      qualifiedCount: candidates.length,
      syncedCount: result.whales.length,
      insertedCount: result.insertedCount,
      updatedCount: result.updatedCount,
      profiledCount: profileRes.updatedCount,
      activeCount: summary.activeCount,
      inactiveCount: summary.inactiveCount,
      items: latest.items,
      syncedAt: new Date().toISOString(),
    };
  });

  /** 刷新库内锦鲤指标（V2 优先基于本地数据中心重算，传 legacyRest=true 时保留旧 REST 刷新兼容路径） */
  app.post('/v1/whales/refresh-metrics', async (request) => {
    const body = parseWithSchema(
      z
        .object({
          limit: z.coerce.number().int().min(1).max(500).default(100),
          legacyRest: z.boolean().default(false),
        })
        .default({ limit: 100, legacyRest: false }),
      request.body ?? {},
    );
    if (!body.legacyRest && v2Repo && chSource) {
      const output = await runRadarV2Rescore(
        { chSource, v2Repo, legacyRepo: repo },
        {
          network: config.dataCenterNetwork,
          limit: body.limit,
          projectToWhales: true,
        },
      );
      const summary = await repo.getActivitySummary();
      return {
        mode: 'radar_v2_data_center',
        rulesetVersion: output.summary.rulesetVersion,
        totalChecked: output.summary.evaluatedCount,
        updatedCount: output.projectedQualifiedCount + output.updatedExistingRejectedCount,
        qualifiedTierCounts: output.summary.qualifiedTierCounts,
        antiCheatStatusCounts: output.summary.antiCheatStatusCounts,
        activeCount: summary.activeCount,
        inactiveCount: summary.inactiveCount,
        refreshedAt: new Date().toISOString(),
      };
    }

    const rows = await repo.listWhaleAccountValues(body.limit);
    const accountValueByAddr = new Map<string, number>();
    for (const r of rows) {
      if (r.accountValue > 0) accountValueByAddr.set(r.address, r.accountValue);
    }
    const profiles = await fetchWhaleTradingProfiles({
      addresses: rows.map((r) => r.address),
      accountValueByAddr,
      network: config.leaderboardNetwork,
      concurrency: 2,
      minGapMs: 350,
    });
    const profileRes = await repo.updateWhaleTradingProfiles(profiles);
    const summary = await repo.getActivitySummary();
    return {
      totalChecked: rows.length,
      updatedCount: profileRes.updatedCount,
      activeCount: summary.activeCount,
      inactiveCount: summary.inactiveCount,
      refreshedAt: new Date().toISOString(),
    };
  });

  /** 分页查询鲸鱼列表 */
  app.get('/v1/whales', async (request) => {
    const query = parseWithSchema(WhaleListQuerySchema, request.query ?? {});
    return repo.listWhales(query);
  });

  /** 查询白名单鲸鱼列表（默认只返回活跃白名单锦鲤） */
  app.get('/v1/whales/whitelist', async (request) => {
    const query = parseWithSchema(
      WhaleListQuerySchema.pick({ limit: true, offset: true, includeInactive: true }),
      request.query ?? {},
    );
    return repo.listWhales({
      ...query,
      status: 'whitelisted',
    });
  });

  /** 开关单个鲸鱼白名单状态并容错同步 ingest-service */
  app.patch('/v1/whales/:address/whitelist', async (request) => {
    assertAdminAuthorized(request, config.adminToken);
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
    assertAdminAuthorized(request, config.adminToken);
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
    assertAdminAuthorized(request, config.adminToken);
    const body = parseWithSchema(ApplyModelBodySchema, request.body);
    const rawRecs = body.recommendations ?? body.whales ?? [];

    const applied = await repo.applyModelVersion({
      version: body.version,
      description: body.description,
      rulesConfig: body.rulesConfig,
      weightsConfig: body.weightsConfig,
      approvedBy: body.approvedBy,
      activate: body.activate,
      recommendations: rawRecs,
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
    assertAdminAuthorized(request, config.adminToken);
    const { version } = parseWithSchema(z.object({ version: z.string().min(1) }), request.params);
    const body = parseWithSchema(RollbackBodySchema, request.body ?? {});

    const rolled = await repo.rollbackModelVersion(version, body.operator, body.reason);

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
