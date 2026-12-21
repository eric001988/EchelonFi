import fs from 'node:fs';
import path from 'node:path';
import type { ClickHouseClient } from '@clickhouse/client';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  CreateBacktestRunRequestSchema,
  CreateTestnetReplayRunRequestSchema,
  EvmAddressSchema,
  PaginationQuerySchema,
  ReplayResultDtoSchema,
  ResearchListQuerySchema,
  ReviewProposalRequestSchema,
} from '@echelonfi/contracts';
import { createHlClients, HlInfoReader } from '@echelonfi/hl-sdk';
import { AppError, parseWithSchema } from '@echelonfi/service-kit';
import type { DecisionAuditWriter } from './attribution.js';
import type { ChDatasetLoader } from './ch-dataset-loader.js';
import type { AiResearchConfig } from './config.js';
import type { ResearchRepository } from './db.js';
import {
  createV2DecisionResolver,
  loadActiveSkillsFromPg,
  runV2DecisionExperiment,
} from './experiment-runner.js';
import type { OfflineGeminiDecisionCache } from './gemini-cache.js';
import { HistoryLoader } from './history-loader.js';
import { splitDatasetThreeWays } from './data-splitter.js';
import {
  BASELINE_MODEL_CONFIG,
  DEFAULT_SIMULATOR_COSTS,
  runPartitionBacktest,
} from './backtest-simulator.js';
import {
  ExperimentRoundRepository,
  SealedHoldoutLockError,
} from './promotion-gate.js';
import { redactErrorText } from './security.js';
import {
  buildResearcherSandboxSummary,
  ResearchAgentOrchestrator,
} from './research-agents.js';
import {
  CopyBacktestCancelledError,
  resolveBacktestTimeRange,
  runCopyPreviewBacktest,
  type CopyBacktestDataSource,
} from './copy-preview-simulator.js';
import { CopyBacktestJobManager, type CopyBacktestJobHandle } from './copy-backtest-jobs.js';
import { ensureDataCoverage } from './data-coverage-client.js';
import type { LocalClickHouseDataset } from './ch-dataset-loader.js';
import { KOI_LOOKBACK_DAYS } from '@echelonfi/decision-core';

const DAY_MS_ROUTE = 24 * 60 * 60 * 1000;
/** 单次回测真实模型调用硬上限 */
const COPY_BACKTEST_MAX_MODEL_CALLS = 2_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(id: string, label = 'id'): string {
  if (!UUID_RE.test(id)) {
    throw new AppError('VALIDATION_ERROR', `无效的 UUID 格式: ${label}`, 400);
  }
  return id;
}

/** 触发研究任务请求（支持极简触发，也完全兼容 CreateBacktestRunRequestSchema） */
const TriggerResearchRunBodySchema = z.object({
  name: z.string().min(1).max(128).optional(),
  lookbackDays: z.coerce.number().int().min(7).max(30).optional(),
  candidateLimit: z.coerce.number().int().min(5).max(30).optional(),
  startTimeMs: CreateBacktestRunRequestSchema.shape.startTimeMs.optional(),
  endTimeMs: CreateBacktestRunRequestSchema.shape.endTimeMs.optional(),
  delaysSec: CreateBacktestRunRequestSchema.shape.delaysSec.optional(),
  takerFeeBps: z.number().nonnegative().default(DEFAULT_SIMULATOR_COSTS.takerFeeBps),
  builderFeeBps: z.number().nonnegative().default(DEFAULT_SIMULATOR_COSTS.builderFeeBps),
  slippageBps: z.number().nonnegative().default(DEFAULT_SIMULATOR_COSTS.slippageBps),
  whaleAddresses: z.array(EvmAddressSchema).optional(),
});

const TriggerTestnetReplayBodySchema = z.object({
  name: z.string().min(1).max(128).optional(),
  network: CreateTestnetReplayRunRequestSchema.shape.network.default('testnet'),
  whaleAddress: EvmAddressSchema.optional(),
  startTimeMs: z.number().int().nonnegative().optional(),
  endTimeMs: z.number().int().nonnegative().optional(),
  modelVersion: z.string().optional(),
  dryRun: z.boolean().default(true),
});

const CopyBacktestBodySchema = z
  .object({
    whaleAddress: EvmAddressSchema.optional(),
    whaleAddresses: z.array(EvmAddressSchema).min(1).max(8).optional(),
    rangePreset: z.enum(['7d', '30d', '90d', '180d', 'custom']).default('30d'),
    startTimeMs: z.number().int().nonnegative().optional(),
    endTimeMs: z.number().int().nonnegative().optional(),
    initialCapitalUsdc: z.coerce.number().min(10).max(10_000_000).default(100),
    copyMode: z.enum(['fixed_amount', 'proportional']).default('fixed_amount'),
    fixedMarginUsdc: z.coerce.number().min(1).max(1_000_000).default(20),
    proportionalRatio: z.coerce.number().min(0.05).max(20).default(1),
    maxLeverage: z.coerce.number().int().min(1).max(50).default(5),
    stopLossPct: z.coerce.number().min(0.005).max(0.9).default(0.08),
    takeProfitPct: z.coerce.number().min(0.005).max(5).nullable().optional(),
    dailyMaxLossPct: z.coerce.number().min(0.01).max(1).default(0.1),
    delaySec: z.coerce.number().int().min(0).max(300).default(15),
    riskPreference: z.enum(['conservative', 'balanced', 'aggressive']).default('balanced'),
    useDecisionModel: z.boolean().default(true),
    useRealGemini: z.boolean().default(true),
    maxGeminiCalls: z.coerce.number().int().min(0).max(2000).optional(),
    coin: z.string().min(1).max(32).optional(),
    candleInterval: z.enum(['15m', '1h', '4h', '1d']).optional(),
    decisionEngineMode: z.enum(['basic', 'skill']).default('basic'),
    skillIds: z.array(z.string().min(1).max(64)).max(16).optional(),
    useLocalClickHouse: z.boolean().default(true),
    maxSingleMarginRatio: z.coerce.number().min(0.01).max(1).optional(),
    userMaxAllowedMultiplier: z.coerce.number().min(0.25).max(1.25).optional(),
  })
  .refine((v) => Boolean(v.whaleAddress || (v.whaleAddresses && v.whaleAddresses.length > 0)), {
    message: '请至少选择 1 位锦鲤地址',
  });

const ExperimentRoundsQuerySchema = PaginationQuerySchema.extend({
  experimentType: z
    .enum(['koi_ruleset_oos', 'decision_skills_tuning', 'decision_holdout_eval', 'end_to_end_replay'])
    .optional(),
  datasetSplit: z.enum(['train', 'validation', 'sealed_holdout']).optional(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'invalidated']).optional(),
});

const TriggerV2ExperimentBodySchema = z.object({
  roundCode: z.string().min(2).max(128),
  experimentType: z
    .enum(['koi_ruleset_oos', 'decision_skills_tuning', 'decision_holdout_eval', 'end_to_end_replay'])
    .optional(),
  datasetSplit: z.enum(['train', 'validation', 'sealed_holdout']).default('validation'),
  hypothesis: z.string().min(2).max(2000),
  whaleAddresses: z.array(EvmAddressSchema).min(1).max(16),
  startTimeMs: z.number().int().nonnegative(),
  endTimeMs: z.number().int().nonnegative(),
  skillIds: z.array(z.string().min(1).max(64)).max(16).optional(),
  riskPreference: z.enum(['conservative', 'balanced', 'aggressive']).default('balanced'),
  initialCapitalUsdc: z.coerce.number().min(10).max(10_000_000).default(1000),
  fixedMarginUsdc: z.coerce.number().min(1).max(1_000_000).default(40),
  maxLeverage: z.coerce.number().int().min(1).max(50).default(3),
  stopLossPct: z.coerce.number().min(0.005).max(0.9).default(0.08),
  dailyMaxLossPct: z.coerce.number().min(0.01).max(1).default(0.1),
  delaySec: z.coerce.number().int().min(0).max(300).default(15),
  maxSingleMarginRatio: z.coerce.number().min(0.01).max(1).default(0.25),
  userMaxAllowedMultiplier: z.coerce.number().min(0.25).max(1.25).optional(),
  useRealGemini: z.boolean().default(false),
  maxGeminiCalls: z.coerce.number().int().min(0).max(2000).optional(),
  persistAudit: z.boolean().default(true),
  autoSubmitPromotion: z.boolean().default(true),
});

export function registerResearchRoutes(params: {
  app: FastifyInstance;
  config: AiResearchConfig;
  repo: ResearchRepository;
  historyLoader: HistoryLoader;
  orchestrator: ResearchAgentOrchestrator;
  pgPool?: Pool;
  chReadOnly?: ClickHouseClient;
  chDatasetLoader?: ChDatasetLoader;
  geminiCache?: OfflineGeminiDecisionCache;
  auditWriter?: DecisionAuditWriter;
  roundRepo?: ExperimentRoundRepository;
}): void {
  const {
    app,
    config,
    repo,
    historyLoader,
    orchestrator,
    pgPool,
    chReadOnly,
    chDatasetLoader,
    geminiCache,
    auditWriter,
    roundRepo,
  } = params;
  const effectiveRoundRepo = roundRepo ?? (pgPool ? new ExperimentRoundRepository(pgPool) : null);
  const copyBacktestJobs = new CopyBacktestJobManager();
  const { infoClient: mainnetInfo, config: mainnetHlCfg } = createHlClients({
    network: config.historyNetwork,
    timeoutMs: 15_000,
  });
  const mainnetReader = new HlInfoReader(mainnetInfo, mainnetHlCfg);
  const mainnetFundingFetcher = async (coin: string, startTimeMs: number, endTimeMs: number) => {
    const byTime = new Map<number, number>();
    let cursor = startTimeMs;
    for (let page = 0; page < 12 && cursor < endTimeMs; page += 1) {
      const batch = await mainnetInfo.fundingHistory({ coin, startTime: cursor, endTime: endTimeMs });
      if (!batch || batch.length === 0) break;
      let maxTime = cursor;
      for (const row of batch) {
        const t = Number(row.time);
        const r = Number(row.fundingRate);
        if (Number.isFinite(t) && Number.isFinite(r)) {
          byTime.set(t, r);
          if (t > maxTime) maxTime = t;
        }
      }
      if (batch.length < 500 || maxTime + 1 <= cursor) break;
      cursor = maxTime + 1;
    }
    return [...byTime.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([timeMs, rate]) => ({ timeMs, rate }));
  };

  /**
   * POST /v1/research/runs
   * 触发一轮完整真实历史回测（Train/Val/Sealed Holdout）+ AI 研究员 + 评审 AI + Holdout 一次性验收
   */
  app.post('/v1/research/runs', async (request, reply) => {
    const body = parseWithSchema(TriggerResearchRunBodySchema, request.body ?? {});
    const now = Date.now();
    const lookbackDays = body.lookbackDays ?? config.defaultLookbackDays;
    const endTimeMs = body.endTimeMs ?? now;
    const startTimeMs = body.startTimeMs ?? endTimeMs - lookbackDays * 24 * 60 * 60 * 1000;
    if (startTimeMs >= endTimeMs) {
      throw new AppError('VALIDATION_ERROR', 'startTimeMs 必须小于 endTimeMs', 400);
    }

    const delaysSec = body.delaysSec ?? [30, 60, 180];
    const runName =
      body.name ?? `HL-Research-${new Date(endTimeMs).toISOString().slice(0, 16)}`;

    const run = await repo.createBacktestRun({
      name: runName,
      split: 'sealed_test',
      startTimeMs,
      endTimeMs,
      delaysSec,
    });

    try {
      // 1. 拉取真实 HL 主网排行榜候选与 K 线，融合 ClickHouse RO 与 S3 扩展点
      const dataset = await historyLoader.loadDataset({
        startTimeMs,
        endTimeMs,
        candidateLimit: body.candidateLimit ?? config.defaultCandidateLimit,
        whaleAddresses: body.whaleAddresses,
      });

      // 2. 严格时序三分区 + 物理隔离 Sealed Holdout 保险箱
      const splitResult = splitDatasetThreeWays(dataset);
      const costs = {
        takerFeeBps: body.takerFeeBps,
        builderFeeBps: body.builderFeeBps,
        slippageBps: body.slippageBps,
      };

      // 3. 在 Train 和 Validation 上运行基准模型
      const baselineTrain = runPartitionBacktest({
        partition: splitResult.train,
        delaysSec,
        costs,
        modelConfig: BASELINE_MODEL_CONFIG,
      });
      const baselineVal = runPartitionBacktest({
        partition: splitResult.validation,
        delaysSec,
        costs,
        modelConfig: BASELINE_MODEL_CONFIG,
      });

      // 4. 构造研究员沙箱（仅含 Train+Val 脱敏统计摘要，绝对不含 Holdout 明细）
      const sandbox = buildResearcherSandboxSummary({
        trainSummary: baselineTrain,
        valSummary: baselineVal,
        splitStartMs: splitResult.boundaries.trainStartMs,
        trainEndMs: splitResult.boundaries.trainEndMs,
        valEndMs: splitResult.boundaries.valEndMs,
        basis: splitResult.boundaries.basis,
      });

      const experimentIndex = await repo.getNextExperimentIndex();
      const researcherOutcome = await orchestrator.runResearcherAgent({
        sandbox,
        trainPartition: splitResult.train,
        valPartition: splitResult.validation,
        baselineValSummary: baselineVal,
        delaysSec,
        costs,
        experimentIndex,
      });

      // 5. 评审 AI（gemini-decision-2 + 静态护栏）验证无过拟合、无未来信息泄漏、无幸存者偏差
      const reviewerOutcome = await orchestrator.runReviewerAgent({
        sandbox,
        researcherOutcome,
        vault: splitResult.sealedHoldoutVault,
        experimentIndex,
      });

      const experiment = await repo.createExperiment({
        hypothesis: researcherOutcome.hypothesis,
        experimentIndex,
        parameters: researcherOutcome.proposedConfig as unknown as Record<string, unknown>,
        validationMetrics: {
          source: researcherOutcome.source,
          modelUsed: researcherOutcome.modelUsed,
          fallbackReason: researcherOutcome.fallbackReason ?? null,
          qualifiedCount: researcherOutcome.validationSummary.qualifiedCount,
          avgFollowerNetPnlUsdc60s: researcherOutcome.validationSummary.avgFollowerNetPnlUsdc60s,
          avgRetentionRate60s: researcherOutcome.validationSummary.avgRetentionRate60s,
          avgMaxDrawdown60s: researcherOutcome.validationSummary.avgMaxDrawdown60s,
          avgWinRate60s: researcherOutcome.validationSummary.avgWinRate60s,
          reviewerDecisionSource: reviewerOutcome.decisionModelSource,
          reviewerProbabilities: reviewerOutcome.probabilities,
          reviewerNotes: reviewerOutcome.reviewerNotes,
        },
        overfitCheckPassed: reviewerOutcome.overfitCheckPassed,
        leakageCheckPassed: reviewerOutcome.leakageCheckPassed,
      });

      // 6. 评审通过后，由独立 Sealed Holdout 一次性验收器评估并生成待审批提案
      let proposal = null;
      let finalMetricsSource = researcherOutcome.validationSummary;

      if (reviewerOutcome.approvedForHoldout) {
        const holdoutRes = orchestrator.evaluateSealedHoldoutOnce({
          vault: splitResult.sealedHoldoutVault,
          researcherOutcome,
          reviewerOutcome,
          delaysSec,
          costs,
        });
        finalMetricsSource = holdoutRes.holdoutSummary;

        proposal = await repo.createProposal({
          title: `鲸鱼评分与筛选参数优化提案 (${holdoutRes.targetModelVersion})`,
          proposalType: 'whale_scoring_model',
          targetModelVersion: holdoutRes.targetModelVersion,
          baselineModelVersion: BASELINE_MODEL_CONFIG.version,
          backtestRunId: run.id,
          reportMarkdown: holdoutRes.finalProposalReportMarkdown,
          proposedConfig: {
            ...researcherOutcome.proposedConfig,
            recommendedWhales: holdoutRes.holdoutSummary.primaryWhaleMetrics
              .filter((m) => m.recommendedTier !== 'eliminated')
              .map((m) => ({
                address: m.whaleAddress.toLowerCase(),
                tier: m.recommendedTier,
                score: m.score,
                styleTag: m.styleTag,
                retentionRate60s: m.retentionRate,
                maxDrawdown: m.maxDrawdown,
                winRate: m.winRate,
                avgLeverage: m.avgLeverage,
                pnl90dUsdc: m.followerNetPnlUsdc.toFixed(6),
                followerNetPnlUsdc: m.followerNetPnlUsdc,
              })),
          },
          metricsComparison: holdoutRes.metricsComparison,
          reviewerNotes: reviewerOutcome.reviewerNotes,
        });
      }

      const insertedMetrics = await repo.insertWhaleBacktestMetrics(
        run.id,
        finalMetricsSource.metrics,
      );

      const completedRun = await repo.completeBacktestRun({
        id: run.id,
        totalWhalesEvaluated: finalMetricsSource.totalWhalesEvaluated,
        qualifiedCount: finalMetricsSource.qualifiedCount,
        summaryMetrics: {
          splitBoundaries: splitResult.boundaries,
          dataSourceStats: dataset.dataSourceStats,
          costs,
          holdoutConsumed: splitResult.sealedHoldoutVault.isConsumed(),
          trainSummary: {
            qualifiedCount: baselineTrain.qualifiedCount,
            avgFollowerNetPnlUsdc60s: baselineTrain.avgFollowerNetPnlUsdc60s,
            avgRetentionRate60s: baselineTrain.avgRetentionRate60s,
          },
          validationSummary: {
            qualifiedCount: researcherOutcome.validationSummary.qualifiedCount,
            avgFollowerNetPnlUsdc60s: researcherOutcome.validationSummary.avgFollowerNetPnlUsdc60s,
            avgRetentionRate60s: researcherOutcome.validationSummary.avgRetentionRate60s,
            avgMaxDrawdown60s: researcherOutcome.validationSummary.avgMaxDrawdown60s,
          },
          holdoutSummary: reviewerOutcome.approvedForHoldout
            ? {
                qualifiedCount: finalMetricsSource.qualifiedCount,
                sTierCount: finalMetricsSource.sTierCount,
                aTierCount: finalMetricsSource.aTierCount,
                bTierCount: finalMetricsSource.bTierCount,
                eliminatedCount: finalMetricsSource.eliminatedCount,
                eliminatedByRule: finalMetricsSource.eliminatedByRule,
                avgFollowerNetPnlUsdc60s: finalMetricsSource.avgFollowerNetPnlUsdc60s,
                avgRetentionRate60s: finalMetricsSource.avgRetentionRate60s,
                avgMaxDrawdown60s: finalMetricsSource.avgMaxDrawdown60s,
                avgWinRate60s: finalMetricsSource.avgWinRate60s,
              }
            : null,
          experimentId: experiment.id,
          proposalId: proposal?.id ?? null,
          reviewer: reviewerOutcome,
        },
      });

      return reply.status(201).send({
        run: completedRun,
        metrics: insertedMetrics,
        experiment,
        proposal,
        reviewer: reviewerOutcome,
        dataSourceStats: dataset.dataSourceStats,
      });
    } catch (err) {
      const msg = redactErrorText(err instanceof Error ? err.message : String(err), [
        config.geminiApiKey,
        config.radarAdminToken,
      ]);
      await repo.failBacktestRun(run.id, msg).catch(() => undefined);
      throw new AppError('UPSTREAM_ERROR', `历史回测研究执行失败: ${msg}`, 502);
    }
  });

  /**
   * GET /v1/research/runs
   */
  app.get('/v1/research/runs', async (request) => {
    const query = parseWithSchema(ResearchListQuerySchema, request.query ?? {});
    return repo.listBacktestRuns(query);
  });

  /**
   * GET /v1/research/runs/:id
   * 返回包含 30 / 60 / 180s 三档延迟的鲸鱼回测明细
   */
  app.get('/v1/research/runs/:id', async (request) => {
    const { id } = request.params as { id: string };
    assertUuid(id, 'runId');
    const detail = await repo.getBacktestRunDetail(id);
    if (!detail) {
      throw new AppError('NOT_FOUND', `未找到回测任务: ${id}`, 404);
    }
    return detail;
  });

  /**
   * GET /v1/experiments
   */
  app.get('/v1/experiments', async (request) => {
    const query = parseWithSchema(PaginationQuerySchema, request.query ?? {});
    return repo.listExperiments(query);
  });

  /**
   * GET /v1/proposals
   */
  app.get('/v1/proposals', async (request) => {
    const query = parseWithSchema(ResearchListQuerySchema, request.query ?? {});
    return repo.listProposals(query);
  });

  /**
   * GET /v1/proposals/:id
   */
  app.get('/v1/proposals/:id', async (request) => {
    const { id } = request.params as { id: string };
    assertUuid(id, 'proposalId');
    const proposal = await repo.getProposalById(id);
    if (!proposal) {
      throw new AppError('NOT_FOUND', `未找到研究提案: ${id}`, 404);
    }
    return proposal;
  });

  /**
   * POST /v1/proposals/:id/approve
   * 批准提案并调用 whale-radar-service POST /v1/models/apply 推上版本化榜单
   */
  app.post('/v1/proposals/:id/approve', async (request) => {
    const { id } = request.params as { id: string };
    assertUuid(id, 'proposalId');
    const body = parseWithSchema(ReviewProposalRequestSchema, request.body ?? {});

    const existing = await repo.getProposalById(id);
    if (!existing) {
      throw new AppError('NOT_FOUND', `未找到研究提案: ${id}`, 404);
    }
    if (existing.status !== 'pending_review') {
      throw new AppError('CONFLICT', `提案当前状态为 ${existing.status}，不可重复审批`, 409);
    }

    const updated = await repo.reviewProposal({
      id,
      status: 'approved',
      operator: body.operator,
      comment: body.comment,
    });

    // 同步推送至 whale-radar-service POST /v1/models/apply
    const cfg = existing.proposedConfig as {
      eliminationRules?: Record<string, unknown>;
      tierThresholds?: Record<string, unknown>;
      weights?: Record<string, unknown>;
      recommendedWhales?: unknown[];
    };

    const applyPayload = {
      version: existing.targetModelVersion,
      description: existing.title,
      rulesConfig: {
        eliminationRules: cfg.eliminationRules ?? {},
        tierThresholds: cfg.tierThresholds ?? {},
      },
      weightsConfig: cfg.weights ?? {},
      approvedBy: body.operator,
      recommendedWhales: cfg.recommendedWhales ?? [],
      proposalId: existing.id,
    };

    let downstreamSync: Record<string, unknown>;
    try {
      const applyHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      if (config.radarAdminToken) {
        applyHeaders['x-admin-token'] = config.radarAdminToken;
      }
      const res = await fetch(`${config.whaleRadarUrl}/v1/models/apply`, {
        method: 'POST',
        headers: applyHeaders,
        body: JSON.stringify(applyPayload),
        signal: AbortSignal.timeout(8_000),
      });
      const text = await res.text();
      let parsedBody: unknown = text;
      try {
        parsedBody = JSON.parse(text);
      } catch {
        // 保留原始文本
      }
      if (res.ok) {
        downstreamSync = {
          target: 'whale-radar-service',
          endpoint: `${config.whaleRadarUrl}/v1/models/apply`,
          status: 'applied',
          httpStatus: res.status,
          response: parsedBody,
        };
      } else {
        downstreamSync = {
          target: 'whale-radar-service',
          endpoint: `${config.whaleRadarUrl}/v1/models/apply`,
          status: 'upstream_rejected',
          httpStatus: res.status,
          response: parsedBody,
        };
      }
    } catch (err) {
      const safeDetail = redactErrorText(err instanceof Error ? err.message : String(err), [
        config.geminiApiKey,
        config.radarAdminToken,
      ]);
      downstreamSync = {
        target: 'whale-radar-service',
        endpoint: `${config.whaleRadarUrl}/v1/models/apply`,
        status: 'deferred_offline',
        detail: safeDetail,
      };
    }

    return {
      proposal: updated,
      downstreamSync,
    };
  });

  /**
   * POST /v1/proposals/:id/reject
   */
  app.post('/v1/proposals/:id/reject', async (request) => {
    const { id } = request.params as { id: string };
    assertUuid(id, 'proposalId');
    const body = parseWithSchema(ReviewProposalRequestSchema, request.body ?? {});

    const existing = await repo.getProposalById(id);
    if (!existing) {
      throw new AppError('NOT_FOUND', `未找到研究提案: ${id}`, 404);
    }
    if (existing.status !== 'pending_review') {
      throw new AppError('CONFLICT', `提案当前状态为 ${existing.status}，不可重复驳回`, 409);
    }

    const updated = await repo.reviewProposal({
      id,
      status: 'rejected',
      operator: body.operator,
      comment: body.comment,
    });

    return { proposal: updated };
  });

  /**
   * POST /v1/research/replay-testnet
   * 选取 Holdout 优胜鲸鱼的一段真实历史成交信号，调用 copy-engine-service POST /v1/replay/run
   * 执行测试网回放并将结果存入 research.testnet_replay_runs
   */
  app.post('/v1/research/replay-testnet', async (request, reply) => {
    const body = parseWithSchema(TriggerTestnetReplayBodySchema, request.body ?? {});

    let whaleAddress = body.whaleAddress?.toLowerCase() as `0x${string}` | undefined;
    let startTimeMs = body.startTimeMs;
    let endTimeMs = body.endTimeMs;

    if (!whaleAddress) {
      const topWhale = await repo.findTopHoldoutWhale();
      if (!topWhale) {
        throw new AppError(
          'NOT_FOUND',
          '尚未找到已完成的 Holdout 回测鲸鱼记录，请先触发一轮研究或显式指定 whaleAddress',
          404,
        );
      }
      whaleAddress = topWhale.whaleAddress;
      if (!startTimeMs || !endTimeMs) {
        const span = topWhale.endTimeMs - topWhale.startTimeMs;
        // 默认截取最后 20% Holdout 区间作为真实信号回放样本窗口
        startTimeMs = topWhale.startTimeMs + Math.floor(span * 0.8);
        endTimeMs = topWhale.endTimeMs;
      }
    }

    const now = Date.now();
    const effectiveEndMs = endTimeMs ?? now;
    const effectiveStartMs = startTimeMs ?? effectiveEndMs - 24 * 60 * 60 * 1000;
    const replayName =
      body.name ?? `Replay-${whaleAddress.slice(0, 8)}-${new Date().toISOString().slice(11, 19)}`;

    const replayRow = await repo.createTestnetReplayRun({
      name: replayName,
      network: body.network,
      whaleAddress,
    });

    try {
      // 从 HL 主网查询该优胜鲸鱼在这段真实窗口的历史成交信号切片
      let fills = await mainnetReader.getUserFillsByTime({
        user: whaleAddress,
        startTime: effectiveStartMs,
        endTime: effectiveEndMs,
        aggregateByTime: false,
      });
      if (fills.length === 0) {
        fills = await mainnetReader.getUserFills(whaleAddress, false);
      }
      const ingestedAtMs = Date.now();
      const sampledFills = fills.slice(0, 50).map((f) => ({
        eventId: `replay-${whaleAddress}-${f.coin}-${f.tid}-${f.time}`,
        source: 'rest_reconcile' as const,
        network: body.network,
        whaleAddress: whaleAddress.toLowerCase(),
        coin: f.coin,
        side: f.side,
        dir: f.dir,
        px: String(f.px),
        sz: String(f.sz),
        tid: f.tid,
        oid: f.oid,
        hash: f.hash,
        closedPnl: String(f.closedPnl),
        fee: String(f.fee),
        crossed: f.crossed,
        fillTimeMs: f.time,
        ingestedAtMs,
      }));

      const engineRes = await fetch(`${config.copyEngineUrl}/v1/replay/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          network: body.network,
          whaleAddress: whaleAddress.toLowerCase(),
          startTimeMs: effectiveStartMs,
          endTimeMs: effectiveEndMs,
          dryRun: body.dryRun,
          fills: sampledFills,
        }),
        signal: AbortSignal.timeout(20_000),
      });

      if (!engineRes.ok) {
        const errText = redactErrorText(await engineRes.text().catch(() => ''), [
          config.geminiApiKey,
          config.radarAdminToken,
        ]);
        const failed = await repo.completeTestnetReplayRun({
          id: replayRow.id,
          status: 'failed',
          totalSignals: sampledFills.length,
          matchedActions: 0,
          reconciliationDiffUsdc: null,
          reportSummary: {
            copyEngineUrl: `${config.copyEngineUrl}/v1/replay/run`,
            httpStatus: engineRes.status,
            error: errText.slice(0, 500),
            sampledSignalsCount: sampledFills.length,
          },
        });
        return reply.status(502).send({ replay: failed });
      }

      const rawJson: unknown = await engineRes.json();
      const parsed = ReplayResultDtoSchema.safeParse(rawJson);
      const rawRecord =
        rawJson && typeof rawJson === 'object' ? (rawJson as Record<string, unknown>) : {};

      const processedSignals = parsed.success
        ? parsed.data.processedSignals
        : typeof rawRecord.processedSignals === 'number'
          ? rawRecord.processedSignals
          : sampledFills.length;
      const matchedActions =
        typeof rawRecord.matchedActions === 'number'
          ? rawRecord.matchedActions
          : parsed.success
            ? parsed.data.generatedOrders
            : 0;
      const reconciliationDiffUsdc =
        typeof rawRecord.reconciliationDiffUsdc === 'string'
          ? rawRecord.reconciliationDiffUsdc
          : null;

      const completed = await repo.completeTestnetReplayRun({
        id: replayRow.id,
        status: 'completed',
        totalSignals: processedSignals,
        matchedActions,
        reconciliationDiffUsdc,
        reportSummary: {
          copyEngineUrl: `${config.copyEngineUrl}/v1/replay/run`,
          dryRun: body.dryRun,
          sampledSignalsCount: sampledFills.length,
          engineResponse: rawJson,
        },
      });

      return reply.status(201).send({ replay: completed });
    } catch (err) {
      const msg = redactErrorText(err instanceof Error ? err.message : String(err), [
        config.geminiApiKey,
        config.radarAdminToken,
      ]);
      const failed = await repo.completeTestnetReplayRun({
        id: replayRow.id,
        status: 'failed',
        totalSignals: 0,
        matchedActions: 0,
        reconciliationDiffUsdc: null,
        reportSummary: {
          copyEngineUrl: `${config.copyEngineUrl}/v1/replay/run`,
          downstreamStatus: 'offline_or_unreachable',
          error: msg,
        },
      });
      return reply.status(502).send({ replay: failed });
    }
  });

  /**
   * GET /v1/research/replay-testnet
   */
  app.get('/v1/research/replay-testnet', async (request) => {
    const query = parseWithSchema(PaginationQuerySchema, request.query ?? {});
    return repo.listTestnetReplayRuns(query);
  });

  /**
   * 用户跟单前历史回测（共用实现）：
   * 1. 先让数据中心按需补齐本地数据（缺失的锦鲤成交 / 币种 K 线与资金费从 HL 拉取后写入本地库，下次直接命中）；
   * 2. 读取本地 ClickHouse 数据集；
   * 3. v2 引擎：与实盘同一套 Skill + 组合状态逐笔传递，全部调用真实 gemini-decision-2（相同提示词走本地缓存）；
   * 4. 数据中心不可用时回退在线拉取（不入库，结果中注明原因）。
   */
  const executeCopyBacktest = async (
    rawBody: z.infer<typeof CopyBacktestBodySchema>,
    hooks?: CopyBacktestJobHandle,
  ) => {
    // 业务要求：带模型回测一律使用真实模型决策，不走规则模拟
    const body = { ...rawBody, useRealGemini: true };
    const signal = hooks?.signal;
    const rawList =
      body.whaleAddresses && body.whaleAddresses.length > 0
        ? body.whaleAddresses
        : body.whaleAddress
          ? [body.whaleAddress]
          : [];
    const whaleAddresses = Array.from(
      new Set(rawList.map((a) => a.toLowerCase() as `0x${string}`)),
    ).slice(0, 8);
    const { startTimeMs, endTimeMs } = resolveBacktestTimeRange({
      rangePreset: body.rangePreset,
      startTimeMs: body.startTimeMs,
      endTimeMs: body.endTimeMs,
    });

    const dataSource: CopyBacktestDataSource = {
      mode: 'online_fallback',
      traders: [],
      coinsBackfilled: 0,
      candleRowsWritten: 0,
      notes: [],
    };

    let preloadedLocalDataset: LocalClickHouseDataset | null = null;
    if (body.useLocalClickHouse && chDatasetLoader) {
      hooks?.setStage('ensure_data', '检查并补齐本地数据');
      const traderCov = await ensureDataCoverage(
        config.dataCenterUrl,
        {
          traderAddresses: whaleAddresses,
          fromMs: startTimeMs - KOI_LOOKBACK_DAYS * DAY_MS_ROUTE,
          toMs: endTimeMs,
        },
        { signal },
      );
      if (traderCov) {
        dataSource.traders = traderCov.traders.map((t) => ({
          address: t.address,
          status: t.status,
          fillsWritten: t.fillsWritten,
          ...(t.error ? { error: t.error } : {}),
        }));
      } else {
        dataSource.notes.push('数据中心（4108）不可用，本次改为在线拉取且未入库');
      }
      const failedTraders = dataSource.traders.filter((t) => t.status === 'failed');
      if (failedTraders.length > 0) {
        dataSource.notes.push(`${failedTraders.length} 位锦鲤本地补齐失败，本次改为在线拉取`);
      }

      if (traderCov && failedTraders.length === 0) {
        if (hooks) await hooks.waitIfPaused();
        if (signal?.aborted) throw new CopyBacktestCancelledError();
        hooks?.setStage('load_local', '读取本地数据');
        const extraCoins = body.coin ? [body.coin] : undefined;
        let loaded = await chDatasetLoader
          .loadDataset({ whaleAddresses, startTimeMs, endTimeMs, extraCoins })
          .catch(() => null);

        if (loaded?.hasLocalData) {
          // 检查回测期出现过的币种 1h K 线是否覆盖到回测起点前的特征热身期，不足则补齐入库后重读
          const tradedCoins = new Set<string>();
          for (const f of loaded.rawFills) {
            if (f.timeMs >= startTimeMs && f.timeMs <= endTimeMs && !f.coin.startsWith('@')) {
              tradedCoins.add(f.coin);
            }
          }
          const needCoins = [...tradedCoins].filter((coin) => {
            const bars = loaded!.candles1hForSim.get(coin);
            return !bars || bars.length === 0 || bars[0]!.time * 1000 > startTimeMs - 8 * DAY_MS_ROUTE;
          });
          if (needCoins.length > 0) {
            hooks?.setStage('ensure_data', `补齐 ${needCoins.length} 个币种的 K 线与资金费`);
            const intervals: Array<'15m' | '1h' | '4h'> = ['1h'];
            if (body.candleInterval === '15m' || body.candleInterval === '4h') intervals.push(body.candleInterval);
            if (body.candleInterval === '1d') intervals.push('4h');
            const coinCov = await ensureDataCoverage(
              config.dataCenterUrl,
              { traderAddresses: [], coins: needCoins, fromMs: startTimeMs - 10 * DAY_MS_ROUTE, toMs: endTimeMs, intervals },
              { signal },
            );
            if (coinCov?.coins) {
              dataSource.coinsBackfilled = coinCov.coins.coinsRequested;
              dataSource.candleRowsWritten = coinCov.coins.candleRowsWritten;
              if (coinCov.coins.candleRowsWritten + coinCov.coins.fundingRowsWritten > 0) {
                hooks?.setStage('load_local', '重新读取本地数据');
                loaded = await chDatasetLoader
                  .loadDataset({ whaleAddresses, startTimeMs, endTimeMs, extraCoins })
                  .catch(() => loaded);
              }
            }
          }
        }

        if (loaded?.hasLocalData) {
          preloadedLocalDataset = loaded;
          dataSource.mode = 'local';
        } else {
          dataSource.notes.push('本地回测窗口内没有可用成交，本次改为在线拉取');
        }
      }
    }

    let v2: ReturnType<typeof createV2DecisionResolver> | null = null;
    if (body.decisionEngineMode === 'skill') {
      if (preloadedLocalDataset) {
        const activeSkills = await loadActiveSkillsFromPg(pgPool, body.skillIds);
        v2 = createV2DecisionResolver({
          pitSource: preloadedLocalDataset.pitSource,
          skills: activeSkills,
          dynamicTickers: preloadedLocalDataset.universeTickers,
          riskPreference: body.riskPreference,
          userMaxAllowedMultiplier: body.userMaxAllowedMultiplier,
          dailyMaxLossPct: body.dailyMaxLossPct,
          useRealGemini: true,
          geminiApiKey: config.geminiApiKey,
          maxGeminiCalls: Math.min(body.maxGeminiCalls ?? COPY_BACKTEST_MAX_MODEL_CALLS, COPY_BACKTEST_MAX_MODEL_CALLS),
          geminiCache: geminiCache ?? null,
          mode: 'research_lab',
          experimentRoundId: 'copy-backtest-preview',
          network: config.historyNetwork,
        });
      } else {
        dataSource.notes.push('本地数据不可用，本次决策使用基础提示词（并发调用真实模型）');
      }
    }

    if (hooks) await hooks.waitIfPaused();
    if (signal?.aborted) throw new CopyBacktestCancelledError();
    hooks?.setStage('decision', v2 ? '逐笔真实模型决策中' : '调用真实模型决策中');
    const response = await runCopyPreviewBacktest({
      reader: mainnetReader,
      request: body,
      geminiApiKey: config.geminiApiKey,
      fundingFetcher: mainnetFundingFetcher,
      chDatasetLoader: preloadedLocalDataset ? chDatasetLoader ?? null : null,
      preloadedLocalDataset,
      decisionResolver: v2?.resolver,
      signal,
      waitIfPaused: hooks?.waitIfPaused,
      onProgress: hooks
        ? (p) => {
            hooks.updateProgress({
              processedEvents: p.processedEvents,
              totalEvents: p.totalEvents,
              modelCalls: v2?.getModelCallCount() ?? 0,
              cacheHits: v2?.getCacheHitCount() ?? 0,
            });
            hooks.updateLiveSummary(p.liveSummary);
            if (p.newOperations.length > 0) hooks.pushOperations(p.newOperations);
          }
        : undefined,
    });
    hooks?.setStage('finalize', '汇总结果');
    return { ...response, dataSource };
  };

  const formatCopyBacktestError = (err: unknown): string => {
    const msg = redactErrorText(err instanceof Error ? err.message : String(err), [
      config.geminiApiKey,
      config.radarAdminToken,
    ]);
    return `历史跟单回测失败: ${msg}`;
  };

  /**
   * POST /v1/research/copy-backtest
   * 同步版回测（保留兼容）；前端默认使用下方任务接口以获取进度与逐笔交易记录。
   */
  app.post('/v1/research/copy-backtest', async (request) => {
    const body = parseWithSchema(CopyBacktestBodySchema, request.body ?? {});
    try {
      return await executeCopyBacktest(body);
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = formatCopyBacktestError(err);
      if (msg.includes('自定义回测区间')) {
        throw new AppError('VALIDATION_ERROR', msg, 400);
      }
      throw new AppError('UPSTREAM_ERROR', msg, 502);
    }
  });

  /** POST /v1/research/copy-backtest/jobs：启动异步回测任务 */
  app.post('/v1/research/copy-backtest/jobs', async (request, reply) => {
    const body = parseWithSchema(CopyBacktestBodySchema, request.body ?? {});
    const jobId = copyBacktestJobs.create((handle) => executeCopyBacktest(body, handle), formatCopyBacktestError);
    return reply.status(202).send({ jobId });
  });

  /** GET /v1/research/copy-backtest/jobs/:id?sinceOp=N：查询进度、增量交易记录与最终结果 */
  app.get('/v1/research/copy-backtest/jobs/:id', async (request) => {
    const { id } = parseWithSchema(z.object({ id: z.string().uuid() }), request.params);
    const { sinceOp } = parseWithSchema(
      z.object({ sinceOp: z.coerce.number().int().min(0).default(0) }),
      request.query ?? {},
    );
    const job = copyBacktestJobs.get(id, sinceOp);
    if (!job) throw new AppError('NOT_FOUND', '回测任务不存在或已过期', 404);
    return job;
  });

  /** POST /v1/research/copy-backtest/jobs/:id/pause：暂停回测任务 */
  app.post('/v1/research/copy-backtest/jobs/:id/pause', async (request) => {
    const { id } = parseWithSchema(z.object({ id: z.string().uuid() }), request.params);
    if (!copyBacktestJobs.has(id)) throw new AppError('NOT_FOUND', '回测任务不存在或已过期', 404);
    const paused = copyBacktestJobs.pause(id);
    return { paused, status: copyBacktestJobs.getStatus(id) };
  });

  /** POST /v1/research/copy-backtest/jobs/:id/resume：恢复已暂停的回测任务 */
  app.post('/v1/research/copy-backtest/jobs/:id/resume', async (request) => {
    const { id } = parseWithSchema(z.object({ id: z.string().uuid() }), request.params);
    if (!copyBacktestJobs.has(id)) throw new AppError('NOT_FOUND', '回测任务不存在或已过期', 404);
    const resumed = copyBacktestJobs.resume(id);
    return { resumed, status: copyBacktestJobs.getStatus(id) };
  });

  /** GET /v1/research/copy-backtest/jobs/:id/operations/:opId/trace：按需查询某笔交易的真实提示词与模型反馈 */
  app.get('/v1/research/copy-backtest/jobs/:id/operations/:opId/trace', async (request) => {
    const { id, opId } = parseWithSchema(
      z.object({ id: z.string().uuid(), opId: z.coerce.number().int().positive() }),
      request.params,
    );
    if (!copyBacktestJobs.has(id)) throw new AppError('NOT_FOUND', '回测任务不存在或已过期', 404);
    const trace = copyBacktestJobs.getOperationTrace(id, opId);
    if (!trace) throw new AppError('NOT_FOUND', '未找到该笔操作的模型决策详情', 404);
    return { opId, trace };
  });

  /** DELETE /v1/research/copy-backtest/jobs/:id：取消回测任务 */
  app.delete('/v1/research/copy-backtest/jobs/:id', async (request) => {
    const { id } = parseWithSchema(z.object({ id: z.string().uuid() }), request.params);
    return { cancelled: copyBacktestJobs.cancel(id) };
  });

  /**
   * GET /v1/research/experiments
   * 查询 research.experiment_rounds 实验轮次列表与归因摘要
   */
  app.get('/v1/research/experiments', async (request) => {
    if (!effectiveRoundRepo) {
      throw new AppError('INTERNAL_ERROR', '未配置实验轮次数据库仓库', 500);
    }
    const query = parseWithSchema(ExperimentRoundsQuerySchema, request.query ?? {});
    return effectiveRoundRepo.listRounds({
      limit: query.limit,
      offset: query.offset,
      experimentType: query.experimentType,
      datasetSplit: query.datasetSplit,
      status: query.status,
    });
  });

  /**
   * GET /v1/research/experiments/:id
   * 查询单轮实验详情、归因报告与 ClickHouse v_model_decision_dataset 决策归因样本
   */
  app.get('/v1/research/experiments/:id', async (request) => {
    if (!effectiveRoundRepo) {
      throw new AppError('INTERNAL_ERROR', '未配置实验轮次数据库仓库', 500);
    }
    const { id } = request.params as { id: string };
    const round = UUID_RE.test(id)
      ? await effectiveRoundRepo.getRoundById(id)
      : await effectiveRoundRepo.getRoundByCode(id);
    if (!round) {
      throw new AppError('NOT_FOUND', `未找到实验轮次: ${id}`, 404);
    }

    let decisionSamples: Array<Record<string, unknown>> = [];
    if (chReadOnly) {
      try {
        const res = await chReadOnly.query({
          query: `
            SELECT
              decision_id,
              mode,
              as_of_ms,
              asset_class,
              side,
              signal_action,
              matched_skill_ids,
              skill_versions,
              final_action,
              final_size_multiplier,
              is_boosted,
              decision_basis,
              fwd_ret_1h,
              fwd_ret_4h,
              fwd_ret_24h,
              blind_pnl_usdc,
              model_pnl_usdc,
              alpha_pnl_usdc,
              attribution_label
            FROM echelonfi.v_model_decision_dataset
            WHERE experiment_round_id = {roundId:String}
            ORDER BY as_of_ms ASC
            LIMIT 200
          `,
          query_params: { roundId: round.id },
          format: 'JSONEachRow',
        });
        decisionSamples = (await res.json()) as Array<Record<string, unknown>>;
      } catch {
        decisionSamples = [];
      }
    }

    return {
      round,
      decisionSamples,
    };
  });

  /**
   * POST /v1/research/experiments
   * 触发一轮本地 CH 高速 V2 决策实验（含事后归因落盘 CH、PG experiment_rounds 与 Promotion Gate 裁决）
   */
  app.post('/v1/research/experiments', async (request, reply) => {
    if (!chDatasetLoader) {
      throw new AppError('INTERNAL_ERROR', '未配置本地 ClickHouse 数据加载器', 500);
    }
    const body = parseWithSchema(TriggerV2ExperimentBodySchema, request.body ?? {});
    if (body.startTimeMs >= body.endTimeMs) {
      throw new AppError('VALIDATION_ERROR', 'startTimeMs 必须小于 endTimeMs', 400);
    }

    try {
      const activeSkills = await loadActiveSkillsFromPg(pgPool, body.skillIds);
      const result = await runV2DecisionExperiment({
        roundCode: body.roundCode,
        experimentType: body.experimentType,
        datasetSplit: body.datasetSplit,
        hypothesis: body.hypothesis,
        whaleAddresses: body.whaleAddresses,
        startTimeMs: body.startTimeMs,
        endTimeMs: body.endTimeMs,
        chDatasetLoader,
        skills: activeSkills,
        riskPreference: body.riskPreference,
        initialCapitalUsdc: body.initialCapitalUsdc,
        fixedMarginUsdc: body.fixedMarginUsdc,
        maxLeverage: body.maxLeverage,
        stopLossPct: body.stopLossPct,
        dailyMaxLossPct: body.dailyMaxLossPct,
        delaySec: body.delaySec,
        maxSingleMarginRatio: body.maxSingleMarginRatio,
        userMaxAllowedMultiplier: body.userMaxAllowedMultiplier,
        useRealGemini: body.useRealGemini,
        geminiApiKey: config.geminiApiKey,
        maxGeminiCalls: body.maxGeminiCalls,
        geminiCache: geminiCache ?? null,
        auditWriter: body.persistAudit ? (auditWriter ?? null) : null,
        roundRepo: effectiveRoundRepo,
        autoSubmitPromotion: body.autoSubmitPromotion,
      });

      return reply.status(201).send({
        roundCode: result.roundCode,
        experimentRoundId: result.experimentRoundId,
        datasetSplit: result.datasetSplit,
        mode: result.mode,
        blindMetrics: result.blindMetrics,
        candidateMetrics: result.candidateMetrics,
        deltaVsBlind: result.deltaVsBlind,
        attribution: result.attribution,
        promotionVerdict: result.promotionVerdict,
        persistedDecisionsCount: result.persistedDecisionsCount,
        persistedOutcomesCount: result.persistedOutcomesCount,
        modelCallCount: result.modelCallCount,
        cacheHitCount: result.cacheHitCount,
        loadStats: result.loadStats,
        round: result.round,
        proposalSubmission: result.proposalSubmission,
        elapsedMs: result.elapsedMs,
      });
    } catch (err) {
      if (err instanceof SealedHoldoutLockError) {
        throw new AppError('CONFLICT', err.message, 409);
      }
      if (err instanceof AppError) throw err;
      const msg = redactErrorText(err instanceof Error ? err.message : String(err), [
        config.geminiApiKey,
        config.radarAdminToken,
      ]);
      throw new AppError('UPSTREAM_ERROR', `V2 实验执行失败: ${msg}`, 502);
    }
  });

  /**
   * 轻量 YAML frontmatter 解析器（仅解析顶层标量与字符串数组，用于 LLM Wiki 索引与阅读）
   */
  const parseWikiFrontmatter = (raw: string): {
    frontmatter: Record<string, unknown>;
    content: string;
  } => {
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!match) return { frontmatter: {}, content: raw };
    const fm: Record<string, unknown> = {};
    for (const line of match[1]!.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0 || /^\s/.test(line)) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (!val) continue;
      if (val.startsWith('[') && val.endsWith(']')) {
        try {
          fm[key] = JSON.parse(val);
        } catch {
          fm[key] = val
            .slice(1, -1)
            .split(',')
            .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
            .filter(Boolean);
        }
      } else if (val === 'true' || val === 'false') {
        fm[key] = val === 'true';
      } else if (/^-?\d+(\.\d+)?$/.test(val)) {
        fm[key] = Number(val);
      } else {
        fm[key] = val.replace(/^['"]|['"]$/g, '');
      }
    }
    return { frontmatter: fm, content: match[2]! };
  };

  /**
   * GET /v1/wiki/tree
   * 扫描 docs/llm-wiki 全部匿名化 Markdown 文档树
   */
  app.get('/v1/wiki/tree', async () => {
    const wikiRoot = path.resolve(config.wikiDir);
    if (!fs.existsSync(wikiRoot)) {
      return { root: wikiRoot, totalDocs: 0, groups: [], items: [] };
    }
    const items: Array<{
      path: string;
      group: string;
      title: string;
      docId: string | null;
      docType: string | null;
      version: string | null;
      status: string | null;
      updatedAt: string | null;
      anonymizedVerified: boolean;
      tags: string[];
    }> = [];

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const rel = path.relative(wikiRoot, full).split(path.sep).join('/');
          const group = rel.includes('/') ? rel.split('/')[0]! : 'overview';
          const raw = fs.readFileSync(full, 'utf8');
          const { frontmatter } = parseWikiFrontmatter(raw);
          const heading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim();
          items.push({
            path: rel,
            group,
            title: String(frontmatter.title ?? heading ?? entry.name.replace(/\.md$/, '')),
            docId: typeof frontmatter.doc_id === 'string' ? frontmatter.doc_id : null,
            docType: typeof frontmatter.doc_type === 'string' ? frontmatter.doc_type : null,
            version: typeof frontmatter.version === 'string' ? frontmatter.version : null,
            status: typeof frontmatter.status === 'string' ? frontmatter.status : null,
            updatedAt: typeof frontmatter.updated_at === 'string' ? frontmatter.updated_at : null,
            anonymizedVerified: frontmatter.anonymized_verified === true,
            tags: Array.isArray(frontmatter.tags) ? frontmatter.tags.map(String) : [],
          });
        }
      }
    };
    walk(wikiRoot);
    items.sort((a, b) => a.group.localeCompare(b.group) || a.path.localeCompare(b.path));

    const groupMap = new Map<string, typeof items>();
    for (const item of items) {
      const list = groupMap.get(item.group) ?? [];
      list.push(item);
      groupMap.set(item.group, list);
    }
    return {
      totalDocs: items.length,
      groups: [...groupMap.entries()].map(([group, docs]) => ({ group, count: docs.length, docs })),
      items,
    };
  });

  /**
   * GET /v1/wiki/doc?path=...
   * 只读返回单篇 Wiki Markdown（严格拦截路径穿越）
   */
  app.get('/v1/wiki/doc', async (request) => {
    const query = parseWithSchema(z.object({ path: z.string().min(1).max(256) }), request.query ?? {});
    const reqPath = query.path.trim().replace(/^\/+/, '');
    if (reqPath.includes('..') || !reqPath.endsWith('.md')) {
      throw new AppError('VALIDATION_ERROR', '非法的 Wiki 文档路径', 400);
    }
    const wikiRoot = path.resolve(config.wikiDir);
    const resolved = path.resolve(wikiRoot, reqPath);
    if (!resolved.startsWith(wikiRoot + path.sep)) {
      throw new AppError('VALIDATION_ERROR', '禁止越权访问 Wiki 目录之外的文件', 400);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new AppError('NOT_FOUND', `未找到 Wiki 文档: ${reqPath}`, 404);
    }
    const raw = fs.readFileSync(resolved, 'utf8');
    const { frontmatter, content } = parseWikiFrontmatter(raw);
    return {
      path: reqPath,
      frontmatter,
      content,
      raw,
    };
  });

  /**
   * GET /v1/research/shadow/summary
   * 汇总严格前向 Shadow 观察窗（默认 2026-12-19T09:00:00Z 之后，与 Sealed Holdout 0 重叠）
   */
  app.get('/v1/research/shadow/summary', async (request) => {
    const query = parseWithSchema(
      z.object({
        sinceMs: z.coerce.number().int().nonnegative().optional(),
        assemblerVersion: z.string().min(1).optional(),
      }),
      request.query ?? {},
    );
    const sinceMs = query.sinceMs ?? 1797670800000;
    if (!chReadOnly) {
      return {
        sinceMs,
        assemblerVersion: query.assemblerVersion ?? null,
        versions: [],
        skillHits: [],
        recentDecisions: [],
      };
    }

    const params: Record<string, string | number> = { sinceMs };
    let versionFilter = '';
    if (query.assemblerVersion) {
      versionFilter = 'AND d.assembler_version = {assemblerVersion:String}';
      params.assemblerVersion = query.assemblerVersion;
    }

    const [versionsRes, skillsRes, recentRes] = await Promise.all([
      chReadOnly.query({
        query: `
          SELECT
            d.assembler_version AS assemblerVersion,
            count() AS totalSignals,
            countIf(d.model_status = 'ok') AS modelOkCount,
            countIf(d.final_action = 'follow') AS followCount,
            countIf(d.final_action = 'reduce') AS reduceCount,
            countIf(d.final_action = 'skip') AS skipCount,
            countIf(d.is_boosted = 1) AS boostedCount,
            round(avg(d.latency_ms), 1) AS avgLatencyMs,
            min(d.as_of_ms) AS firstAsOfMs,
            max(d.as_of_ms) AS lastAsOfMs,
            countIf(o.decision_id != '') AS outcomeCount,
            round(sum(o.alpha_pnl_usdc), 4) AS totalAlphaUsdc,
            countIf(o.alpha_pnl_usdc > 0) AS positiveAlphaCount,
            countIf(o.alpha_pnl_usdc < 0) AS negativeAlphaCount
          FROM echelonfi.model_decisions AS d
          LEFT JOIN echelonfi.model_decision_outcomes AS o
            ON o.decision_id = d.decision_id AND o.mode = d.mode
          WHERE d.mode = 'shadow' AND d.as_of_ms >= {sinceMs:Int64} ${versionFilter}
          GROUP BY d.assembler_version
          ORDER BY totalSignals DESC
        `,
        query_params: params,
        format: 'JSONEachRow',
      }),
      chReadOnly.query({
        query: `
          SELECT
            skill_id AS skillId,
            count() AS hitCount,
            countIf(final_action = 'skip') AS skipCount,
            countIf(final_action = 'reduce') AS reduceCount,
            countIf(final_action = 'follow') AS followCount
          FROM echelonfi.model_decisions AS d
          ARRAY JOIN d.matched_skill_ids AS skill_id
          WHERE d.mode = 'shadow' AND d.as_of_ms >= {sinceMs:Int64} ${versionFilter}
          GROUP BY skill_id
          ORDER BY hitCount DESC
        `,
        query_params: params,
        format: 'JSONEachRow',
      }),
      chReadOnly.query({
        query: `
          SELECT
            d.decision_id AS decisionId,
            d.signal_id AS signalId,
            d.as_of_ms AS asOfMs,
            d.assembler_version AS assemblerVersion,
            d.asset_class AS assetClass,
            d.side AS side,
            d.signal_action AS signalAction,
            d.matched_skill_ids AS matchedSkillIds,
            d.final_action AS finalAction,
            d.final_size_multiplier AS finalSizeMultiplier,
            d.follow_probability AS followProbability,
            d.risk_score_1_to_5 AS riskScore1To5,
            d.model_status AS modelStatus,
            d.latency_ms AS latencyMs,
            d.decision_basis AS decisionBasis,
            o.fwd_ret_1h AS fwdRet1h,
            o.fwd_ret_4h AS fwdRet4h,
            o.alpha_pnl_usdc AS alphaPnlUsdc,
            o.attribution_label AS attributionLabel
          FROM echelonfi.model_decisions AS d
          LEFT JOIN echelonfi.model_decision_outcomes AS o
            ON o.decision_id = d.decision_id AND o.mode = d.mode
          WHERE d.mode = 'shadow' AND d.as_of_ms >= {sinceMs:Int64} ${versionFilter}
          ORDER BY d.as_of_ms DESC
          LIMIT 30
        `,
        query_params: params,
        format: 'JSONEachRow',
      }),
    ]);

    return {
      sinceMs,
      assemblerVersion: query.assemblerVersion ?? null,
      versions: await versionsRes.json(),
      skillHits: await skillsRes.json(),
      recentDecisions: await recentRes.json(),
    };
  });
}
