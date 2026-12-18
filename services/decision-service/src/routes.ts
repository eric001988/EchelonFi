import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DecisionLogQuerySchema,
  EvaluateRequestSchema,
  type EvaluateResponse,
} from '@echelonfi/contracts';
import { parseWithSchema } from '@echelonfi/service-kit';
import type { DecisionConfig } from './config.js';
import type { GeminiShadowClient } from './gemini-shadow.js';
import { resolveMarketSnapshot } from './intel-client.js';
import type { DecisionRepository } from './repository.js';
import { evaluateRuleLayer } from './rule-layer.js';

const TimeoutOverrideQuerySchema = z.object({
  timeoutMs: z.coerce.number().int().min(1).max(15_000).optional(),
});

/** 注册决策机器人服务 REST 路由 */
export function registerDecisionRoutes(params: {
  app: FastifyInstance;
  config: DecisionConfig;
  repo: DecisionRepository;
  geminiClient: GeminiShadowClient;
}): void {
  const { app, config, repo, geminiClient } = params;

  /**
   * 评估开仓/加仓信号：
   * 1. 拉取 intel-service 最新快照（容错回退）
   * 2. 执行规则量化层
   * 3. 并发/影子调用 gemini-decision-2（300ms 超时平滑降级）
   * 4. 0.0.1 影子模式下放行系数恒为 1.0，完整记录入 decision.decisions
   */
  app.post('/v1/evaluate', async (request) => {
    const startNs = process.hrtime.bigint();
    const body = parseWithSchema(EvaluateRequestSchema, request.body);
    const queryOverride = parseWithSchema(TimeoutOverrideQuerySchema, request.query ?? {});
    const headerTimeoutRaw = request.headers['x-decision-timeout-ms'];
    const headerTimeout =
      typeof headerTimeoutRaw === 'string' && /^\d+$/.test(headerTimeoutRaw)
        ? Number(headerTimeoutRaw)
        : undefined;
    const timeoutMs = queryOverride.timeoutMs ?? headerTimeout ?? config.geminiTimeoutMs;

    const snapshotResult = await resolveMarketSnapshot({
      provided: body.snapshot,
      coin: body.coin,
      network: body.network,
      intelServiceUrl: config.intelServiceUrl,
      timeoutMs: config.intelFetchTimeoutMs,
      logger: app.log,
    });

    const ruleOutput = evaluateRuleLayer({
      request: body,
      snapshot: snapshotResult.snapshot,
      allowedCoins: config.allowedCoins,
    });

    const shadowResult = await geminiClient.evaluateShadow({
      request: body,
      snapshot: snapshotResult.snapshot,
      ruleLayer: ruleOutput.ruleLayer,
      timeoutMs,
    });

    const totalLatencyMs = Number(
      (Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(2),
    );

    const degradedToRuleLayer =
      !shadowResult.executed || shadowResult.timedOut || shadowResult.errorMessage !== null;

    // 0.0.1 影子模式：只记日志，最终放行系数恒为 1.0
    const shadowMode = true;
    const finalAction: EvaluateResponse['action'] = 'follow';
    const finalSizeMultiplier = 1.0;
    const finalRiskLevel = shadowResult.riskScore1To5 ?? ruleOutput.defaultRiskLevel;

    const reasonParts: string[] = [
      `规则层得分=${ruleOutput.ruleLayer.baseScore}/100${ruleOutput.ruleLayer.hardVeto ? `(硬否决: ${ruleOutput.ruleLayer.vetoReason})` : ''}`,
      snapshotResult.warning ? `情报回退: ${snapshotResult.warning}` : `情报来源: ${snapshotResult.source}`,
      degradedToRuleLayer
        ? `Gemini影子降级(${shadowResult.errorMessage ?? 'timeout'})`
        : `Gemini影子完成(prob=${shadowResult.followProbability ?? 'N/A'}, regime=${shadowResult.marketRegime ?? 'N/A'})`,
      '0.0.1影子模式恒定放行(1.0)',
    ];
    const reason = reasonParts.join(' | ');

    const inserted = await repo.insertDecision({
      signalId: body.signalId,
      network: body.network,
      whaleAddress: body.whaleAddress,
      coin: body.coin,
      action: finalAction,
      sizeMultiplier: finalSizeMultiplier,
      riskLevel: finalRiskLevel,
      shadowMode,
      degradedToRuleLayer,
      reason,
      modelVersion: config.modelVersion,
      latencyMs: totalLatencyMs,
      ruleLayer: ruleOutput.ruleLayer,
      shadowModel: shadowResult,
    });

    const response: EvaluateResponse = {
      decisionId: inserted.id,
      signalId: body.signalId,
      action: finalAction,
      sizeMultiplier: finalSizeMultiplier,
      riskLevel: finalRiskLevel,
      shadowMode,
      degradedToRuleLayer,
      reason,
      modelVersion: config.modelVersion,
      latencyMs: totalLatencyMs,
      ruleLayer: ruleOutput.ruleLayer,
      shadowModel: shadowResult,
      evaluatedAt: inserted.createdAt,
    };

    return response;
  });

  /** 分页查询决策日志 */
  app.get('/v1/decisions', async (request) => {
    const query = parseWithSchema(DecisionLogQuerySchema, request.query ?? {});
    return repo.listDecisions(query);
  });
}
