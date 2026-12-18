import type { FastifyInstance } from 'fastify';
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
import type { AiResearchConfig } from './config.js';
import type { ResearchRepository } from './db.js';
import { HistoryLoader } from './history-loader.js';
import { splitDatasetThreeWays } from './data-splitter.js';
import {
  BASELINE_MODEL_CONFIG,
  DEFAULT_SIMULATOR_COSTS,
  runPartitionBacktest,
} from './backtest-simulator.js';
import { redactErrorText } from './security.js';
import {
  buildResearcherSandboxSummary,
  ResearchAgentOrchestrator,
} from './research-agents.js';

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

export function registerResearchRoutes(params: {
  app: FastifyInstance;
  config: AiResearchConfig;
  repo: ResearchRepository;
  historyLoader: HistoryLoader;
  orchestrator: ResearchAgentOrchestrator;
}): void {
  const { app, config, repo, historyLoader, orchestrator } = params;
  const { infoClient: mainnetInfo, config: mainnetHlCfg } = createHlClients({
    network: config.historyNetwork,
    timeoutMs: 15_000,
  });
  const mainnetReader = new HlInfoReader(mainnetInfo, mainnetHlCfg);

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
}
