import { GoogleGenAI, type Decisions } from '@google/genai';
import { z } from 'zod';
import {
  BASELINE_MODEL_CONFIG,
  runPartitionBacktest,
  type PartitionBacktestSummary,
  type ScoringModelConfig,
  type SimulatorCostParams,
} from './backtest-simulator.js';
import { redactErrorText, sanitizeReportMarkdown } from './security.js';
import {
  IMMUTABLE_EVALUATION_METRICS,
  type ResearcherSandboxSummary,
  type SealedHoldoutVault,
  type SplitPartitionData,
} from './data-splitter.js';

/** 研究员 AI 输出结构校验 */
const ResearcherSuggestionSchema = z.object({
  hypothesis: z.string().min(5).max(1500),
  rationaleSummary: z.string().min(5).max(4000).optional(),
  proposedParameters: z.object({
    minMedianHoldMinutes: z.number().min(15).max(240),
    maxAvgLeverage: z.number().min(3).max(20),
    minRetentionRate60s: z.number().min(0.25).max(0.85),
    maxAllowedDrawdown: z.number().min(0.08).max(0.45),
    maxMakerRatio: z.number().min(0.3).max(0.85),
    sTierMinScore: z.number().min(55).max(95),
    aTierMinScore: z.number().min(40).max(80),
  }),
  reportMarkdown: z.string().min(20),
});

export interface ResearcherOutcome {
  source: 'gemini_generative' | 'deterministic_fallback';
  modelUsed: string;
  hypothesis: string;
  proposedConfig: ScoringModelConfig;
  researcherReportMarkdown: string;
  validationSummary: PartitionBacktestSummary;
  baselineValidationSummary: PartitionBacktestSummary;
  fallbackReason?: string;
}

export interface ReviewerOutcome {
  overfitCheckPassed: boolean;
  leakageCheckPassed: boolean;
  survivorshipCheckPassed: boolean;
  staticGuardrailsPassed: boolean;
  approvedForHoldout: boolean;
  decisionModelSource: 'gemini-decision-2' | 'static_guardrail_fallback';
  decisionLatencyMs: number;
  probabilities: {
    overfitRiskNoul: number | null;
    leakageRiskNoul: number | null;
    survivorshipBiasNoul: number | null;
    approveForHoldoutNoul: number | null;
  };
  reviewerNotes: string;
}

export interface SealedHoldoutVerificationResult {
  holdoutSummary: PartitionBacktestSummary;
  baselineHoldoutSummary: PartitionBacktestSummary;
  metricsComparison: Record<string, unknown>;
  finalProposalReportMarkdown: string;
  targetModelVersion: string;
}

/**
 * 构建供研究员 AI 阅读的 Train + Validation 物理隔离沙箱摘要（绝对不含 Holdout 任何信息）
 */
export function buildResearcherSandboxSummary(params: {
  trainSummary: PartitionBacktestSummary;
  valSummary: PartitionBacktestSummary;
  splitStartMs: number;
  trainEndMs: number;
  valEndMs: number;
  basis: 'requested_window' | 'effective_fills_window';
}): ResearcherSandboxSummary {
  const trainByAddr = new Map(
    params.trainSummary.primaryWhaleMetrics.map((m) => [m.whaleAddress, m]),
  );

  const candidateAggregates = params.valSummary.primaryWhaleMetrics.map((valMetric, idx) => {
    const trainMetric = trainByAddr.get(valMetric.whaleAddress);
    return {
      whaleId: `W-${String(idx + 1).padStart(2, '0')}`,
      trainNetPnlUsdc: trainMetric ? trainMetric.followerNetPnlUsdc : 0,
      valNetPnlUsdc: valMetric.followerNetPnlUsdc,
      valRetention60s: valMetric.retentionRate,
      valMaxDrawdown: valMetric.maxDrawdown,
      valWinRate: valMetric.winRate,
      valTradeCount: valMetric.tradeCount,
      valMakerRatio: valMetric.makerRatio,
      valMedianHoldMin: valMetric.medianHoldMinutes,
      valAvgLeverage: valMetric.avgLeverage,
      eliminatedReason: valMetric.eliminatedReason,
      tier: valMetric.recommendedTier,
    };
  });

  return {
    splitBoundaries: {
      basis: params.basis,
      trainStartMs: params.splitStartMs,
      trainEndMs: params.trainEndMs,
      valStartMs: params.trainEndMs,
      valEndMs: params.valEndMs,
      holdoutSealed: true,
    },
    immutableMetrics: IMMUTABLE_EVALUATION_METRICS,
    trainStats: {
      totalFills: params.trainSummary.metrics
        .filter((m) => m.delaySec === (params.trainSummary.delaysSec[0] ?? 30))
        .reduce((a, m) => a + m.tradeCount, 0),
      activeWhales: params.trainSummary.totalWhalesEvaluated,
      qualifiedCount: params.trainSummary.qualifiedCount,
      eliminatedByRule: params.trainSummary.eliminatedByRule,
      avgRetention60s: params.trainSummary.avgRetentionRate60s,
      avgFollowerNetPnlUsdc: params.trainSummary.avgFollowerNetPnlUsdc60s,
      avgMaxDrawdown: params.trainSummary.avgMaxDrawdown60s,
      avgWinRate: params.trainSummary.avgWinRate60s,
    },
    validationStats: {
      totalFills: params.valSummary.metrics
        .filter((m) => m.delaySec === (params.valSummary.delaysSec[0] ?? 30))
        .reduce((a, m) => a + m.tradeCount, 0),
      activeWhales: params.valSummary.totalWhalesEvaluated,
      qualifiedCount: params.valSummary.qualifiedCount,
      eliminatedByRule: params.valSummary.eliminatedByRule,
      avgRetention60s: params.valSummary.avgRetentionRate60s,
      avgFollowerNetPnlUsdc: params.valSummary.avgFollowerNetPnlUsdc60s,
      avgMaxDrawdown: params.valSummary.avgMaxDrawdown60s,
      avgWinRate: params.valSummary.avgWinRate60s,
    },
    candidateAggregates,
  };
}

function buildDeterministicProposedConfig(
  sandbox: ResearcherSandboxSummary,
  experimentIndex: number,
): {
  hypothesis: string;
  proposedConfig: ScoringModelConfig;
  reportMarkdown: string;
} {
  const valQualified = sandbox.candidateAggregates.filter((c) => c.eliminatedReason === null);
  const valMakerElim = sandbox.validationStats.eliminatedByRule['疑似做市商'] ?? 0;
  const valScalpElim = sandbox.validationStats.eliminatedByRule['高频剥头皮'] ?? 0;
  const valRetElim = sandbox.validationStats.eliminatedByRule['延迟收益保留率过低'] ?? 0;

  // 根据 Train + Val 数据分布自适应收紧或微调筛选阈值（严格守住 1.0 硬性底线：持仓>=15分钟，杠杆<=20x）
  const targetRetention = valQualified.length < 3 ? 0.3 : 0.4;
  const targetMinHold = valScalpElim > 6 ? 15 : 18;
  const targetMaxLeverage = 18;
  const targetMaxDrawdown = valQualified.length < 2 ? 0.35 : 0.3;
  const targetMakerRatio = valMakerElim > 5 ? 0.65 : 0.7;

  const versionTag = `v1.1.${experimentIndex}-research`;
  const proposedConfig: ScoringModelConfig = {
    version: versionTag,
    eliminationRules: {
      ...BASELINE_MODEL_CONFIG.eliminationRules,
      maxMakerRatio: targetMakerRatio,
      minMedianHoldMinutes: targetMinHold,
      maxAvgLeverage: targetMaxLeverage,
      minRetentionRate60s: targetRetention,
      maxAllowedDrawdown: targetMaxDrawdown,
    },
    tierThresholds: {
      ...BASELINE_MODEL_CONFIG.tierThresholds,
      sTierMinScore: 70,
      aTierMinScore: 50,
    },
    weights: {
      netPnlWeight: 0.28,
      retentionWeight: 0.34,
      winRateWeight: 0.14,
      drawdownPenaltyWeight: 0.14,
      sharpeWeight: 0.1,
    },
  };

  const hypothesis = `提高 60s 延迟收益保留率权重至 0.34，并将最大平均杠杆上限收紧至 ${targetMaxLeverage}x、做市挂单比例上限设 ${targetMakerRatio}，可在 Train/Validation 区间过滤高频与虚胖盈利鲸鱼，提升样本外跟单净收益稳定性（保留率统计剔除 ${valRetElim} 个）。`;

  const reportMarkdown = [
    `## AI 研究员分析报告（${versionTag}）`,
    '',
    `### 1. 数据隔离声明`,
    `- 仅访问 **Train (60%)** 与 **Validation (20%)** 脱敏统计摘要；**Sealed Holdout (20%)** 处于物理隔离状态，未读取任何测试集明细。`,
    `- 不可篡改评估指标：${sandbox.immutableMetrics.join(' / ')}。`,
    '',
    `### 2. 研究假设`,
    `${hypothesis}`,
    '',
    `### 3. Train 与 Validation 统计观察`,
    `- 训练集活跃鲸鱼数：${sandbox.trainStats.activeWhales}，合格数：${sandbox.trainStats.qualifiedCount}，60s 平均保留率：${(sandbox.trainStats.avgRetention60s * 100).toFixed(2)}%`,
    `- 验证集活跃鲸鱼数：${sandbox.validationStats.activeWhales}，合格数：${sandbox.validationStats.qualifiedCount}，60s 平均跟单净收益：${sandbox.validationStats.avgFollowerNetPnlUsdc.toFixed(2)} USDC`,
    `- 主要剔除分布：${JSON.stringify(sandbox.validationStats.eliminatedByRule)}`,
  ].join('\n');

  return { hypothesis, proposedConfig, reportMarkdown };
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

const REVIEW_QUESTIONS: Decisions.CreateDecisionRequest['questions'] = {
  overfit_risk: {
    type: 'noul',
    instructions:
      'Does this proposed whale-scoring parameter update exhibit signs of overfitting (e.g., severe performance drop from Train to Validation, arbitrary parameter relaxation, or excessive experiment trials without statistical margin)? Answer true if overfitting risk is HIGH/UNACCEPTABLE.',
    criteria: {
      true_description: 'Severe train-to-validation degradation, overly tuned thresholds, or suspiciously relaxed elimination rules.',
      false_description: 'Consistent train/validation metrics, conservative parameter adjustments within guardrails, low overfitting risk.',
    },
  },
  leakage_risk: {
    type: 'noul',
    instructions:
      'Is there any indication of future information leakage or access to sealed holdout data in this experiment context? Answer true ONLY if leakage is detected.',
    criteria: {
      true_description: 'Holdout data accessed prematurely or features depend on post-decision future prices.',
      false_description: 'Strict chronological 60/20/20 split respected, holdout sealed, only causal pre-decision features used.',
    },
  },
  survivorship_bias: {
    type: 'noul',
    instructions:
      'Does the experiment suffer from severe survivorship bias (e.g., ignoring eliminated/losing whales or relying on < 5 trades)? Answer true if severe survivorship bias exists.',
    criteria: {
      true_description: 'Candidate pool ignores losing accounts or relies on tiny trade counts without minimum sample filters.',
      false_description: 'Full leaderboard candidate cohort evaluated including losers and market makers with explicit elimination counters.',
    },
  },
  approve_for_holdout: {
    type: 'noul',
    instructions:
      'Should the independent Sealed Holdout evaluator be unlocked once to verify this proposed whale-scoring model?',
    criteria: {
      true_description: 'Model hypothesis is sound, guardrails passed, no leakage or severe overfitting detected.',
      false_description: 'High overfitting, leakage, or invalid parameters; reject before touching Sealed Holdout.',
    },
  },
};

export class ResearchAgentOrchestrator {
  private readonly apiKey: string | undefined;
  private readonly researchModel: string;
  private readonly decisionModel: string;
  private readonly ai: GoogleGenAI | null;
  private readonly logger?: { warn: (msg: string) => void; info: (msg: string) => void };

  constructor(params: {
    geminiApiKey?: string;
    researchModel: string;
    decisionModel: string;
    logger?: { warn: (msg: string) => void; info: (msg: string) => void };
  }) {
    this.apiKey = params.geminiApiKey;
    this.researchModel = params.researchModel;
    this.decisionModel = params.decisionModel;
    this.logger = params.logger;
    this.ai = params.geminiApiKey
      ? new GoogleGenAI({
          apiKey: params.geminiApiKey,
          httpOptions: { apiVersion: 'v1beta' },
        })
      : null;
  }

  /**
   * 步骤一：研究员 AI（仅看 Train + Validation 脱敏摘要）提出假设、参数优化与中文报告，并跑验证集回测
   */
  async runResearcherAgent(params: {
    sandbox: ResearcherSandboxSummary;
    trainPartition: SplitPartitionData;
    valPartition: SplitPartitionData;
    baselineValSummary: PartitionBacktestSummary;
    delaysSec: number[];
    costs: Partial<SimulatorCostParams>;
    experimentIndex: number;
  }): Promise<ResearcherOutcome> {
    const deterministic = buildDeterministicProposedConfig(params.sandbox, params.experimentIndex);
    let hypothesis = deterministic.hypothesis;
    let proposedConfig = deterministic.proposedConfig;
    let reportMarkdown = deterministic.reportMarkdown;
    let source: ResearcherOutcome['source'] = 'deterministic_fallback';
    let modelUsed = 'deterministic-statistical-rules';
    let fallbackReason: string | undefined;

    if (this.ai) {
      const prompt = [
        '你是一名专注 Hyperliquid 永续合约跟单筛选的资深 AI 量化研究员。',
        '重要约束：',
        '1. 你只能查看 Train (60%) 与 Validation (20%) 的统计摘要；Sealed Holdout 已物理封存，你无法读取也不得猜测测试集。',
        '2. 评估指标（跟单者净收益 followerNetPnlUsdc、收益保留率 retentionRate、最大回撤 maxDrawdown、胜率 winRate）及成本扣费模型已被系统写死，严禁提议修改。',
        '3. 请根据下方 JSON 摘要，提出筛选参数优化建议（JSON 格式），并用简体中文撰写精炼的研究报告。',
        '',
        '【输入统计摘要（仅 Train + Validation）】',
        JSON.stringify(params.sandbox),
        '',
        '请严格返回纯 JSON（不要 markdown 代码块围栏之外的多余文字），结构如下：',
        JSON.stringify({
          hypothesis: '简明研究假设（中文，50-180字）',
          rationaleSummary: '调参依据与风险说明（中文）',
          proposedParameters: {
            minMedianHoldMinutes: 15,
            maxAvgLeverage: 18,
            minRetentionRate60s: 0.35,
            maxAllowedDrawdown: 0.3,
            maxMakerRatio: 0.65,
            sTierMinScore: 72,
            aTierMinScore: 52,
          },
          reportMarkdown: '完整的简体中文 Markdown 研究报告',
        }),
      ].join('\n');

      const candidateModels = [...new Set([this.researchModel, 'gemini-3.5-flash-lite', 'gemini-3.5-flash'])];
      const errors: string[] = [];
      for (const modelName of candidateModels) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45_000);
        try {
          const response = await Promise.race([
            this.ai.models.generateContent({
              model: modelName,
              contents: prompt,
              config: {
                responseMimeType: 'application/json',
                temperature: 0.2,
              },
            }),
            new Promise<never>((_, reject) =>
              controller.signal.addEventListener('abort', () =>
                reject(new Error(`Gemini 研究员(${modelName})生成超时(45s)`)),
              ),
            ),
          ]).finally(() => clearTimeout(timer));

          const text = response.text?.trim() ?? '';
          const cleaned = text.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
          const parsed = ResearcherSuggestionSchema.parse(JSON.parse(cleaned));

          const p = parsed.proposedParameters;
          const versionTag = `v1.1.${params.experimentIndex}-gemini`;
          const sanitizedMarkdown = sanitizeReportMarkdown(parsed.reportMarkdown, [this.apiKey]);
          proposedConfig = {
            version: versionTag,
            eliminationRules: {
              ...BASELINE_MODEL_CONFIG.eliminationRules,
              minMedianHoldMinutes: clamp(p.minMedianHoldMinutes, 15, 240),
              maxAvgLeverage: clamp(p.maxAvgLeverage, 3, 20),
              minRetentionRate60s: clamp(p.minRetentionRate60s, 0.25, 0.8),
              maxAllowedDrawdown: clamp(p.maxAllowedDrawdown, 0.1, 0.45),
              maxMakerRatio: clamp(p.maxMakerRatio, 0.4, 0.8),
            },
            tierThresholds: {
              ...BASELINE_MODEL_CONFIG.tierThresholds,
              sTierMinScore: clamp(p.sTierMinScore, 60, 90),
              aTierMinScore: clamp(p.aTierMinScore, 45, 75),
            },
            weights: BASELINE_MODEL_CONFIG.weights,
          };
          hypothesis = parsed.hypothesis;
          reportMarkdown = sanitizedMarkdown;
          source = 'gemini_generative';
          modelUsed = modelName;
          errors.length = 0;
          break;
        } catch (err) {
          const safeMsg = redactErrorText(err instanceof Error ? err.message : String(err), [this.apiKey]);
          errors.push(`${modelName}: ${safeMsg}`);
        } finally {
          clearTimeout(timer);
        }
      }
      if (errors.length > 0) {
        fallbackReason = redactErrorText(errors.join(' | '), [this.apiKey]);
        this.logger?.warn(`Gemini 研究员调用降级为确定性统计规则: ${fallbackReason}`);
      }
    } else {
      fallbackReason = '未配置 gemini_api_key，自动采用确定性统计规则研究员';
    }

    const validationSummary = runPartitionBacktest({
      partition: params.valPartition,
      delaysSec: params.delaysSec,
      costs: params.costs,
      modelConfig: proposedConfig,
    });

    return {
      source,
      modelUsed,
      hypothesis,
      proposedConfig,
      researcherReportMarkdown: reportMarkdown,
      validationSummary,
      baselineValidationSummary: params.baselineValSummary,
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }

  /**
   * 步骤二：评审 AI（静态护栏 + gemini-decision-2 结构化过拟合/未来信息泄漏/幸存者偏差检查）
   */
  async runReviewerAgent(params: {
    sandbox: ResearcherSandboxSummary;
    researcherOutcome: ResearcherOutcome;
    vault: SealedHoldoutVault;
    experimentIndex: number;
  }): Promise<ReviewerOutcome> {
    const cfg = params.researcherOutcome.proposedConfig;
    const rules = cfg.eliminationRules;
    const val = params.researcherOutcome.validationSummary;
    const baseVal = params.researcherOutcome.baselineValidationSummary;

    // 1. 静态不可篡改护栏校验
    const guardrailFailures: string[] = [];
    if (params.vault.isConsumed()) {
      guardrailFailures.push('严重违规：Sealed Holdout 已被提前消费');
    }
    if (rules.minRetentionRate60s < 0.25) {
      guardrailFailures.push(`收益保留率门槛过低(${rules.minRetentionRate60s})，疑似放宽标准刷合格数`);
    }
    if (rules.maxAvgLeverage > 20) {
      guardrailFailures.push(`平均杠杆上限过高(${rules.maxAvgLeverage}x)，违背 1.0 风控硬限制(<=20x)`);
    }
    if (rules.minMedianHoldMinutes < 15) {
      guardrailFailures.push(`最小持仓中位数过低(${rules.minMedianHoldMinutes}分钟)，违背 1.0 硬性底线(>=15分钟)`);
    }
    if (rules.maxAllowedDrawdown > 0.45) {
      guardrailFailures.push(`最大回撤上限过宽(${rules.maxAllowedDrawdown})`);
    }
    if (
      params.sandbox.immutableMetrics.join(',') !== IMMUTABLE_EVALUATION_METRICS.join(',')
    ) {
      guardrailFailures.push('检测到评估指标定义被篡改');
    }
    // 多重假设检验惩罚：实验次数越多，要求验证集不能出现严重恶化
    if (
      params.experimentIndex > 20 &&
      val.avgFollowerNetPnlUsdc60s < baseVal.avgFollowerNetPnlUsdc60s
    ) {
      guardrailFailures.push('多重检验门槛未达标：多次尝试后验证集净收益仍低于基准');
    }

    const staticGuardrailsPassed = guardrailFailures.length === 0;
    const deterministicLeakagePass = !params.vault.isConsumed();
    const deterministicSurvivorshipPass = params.sandbox.validationStats.activeWhales >= 5;
    const deterministicOverfitPass =
      staticGuardrailsPassed &&
      val.avgMaxDrawdown60s <= Math.max(0.45, baseVal.avgMaxDrawdown60s + 0.12);

    // 2. 调用 gemini-decision-2 做结构化过拟合 / 未来信息泄漏 / 幸存者偏差审查
    const decisionInput = [
      '=== QUANT RESEARCH EXPERIMENT REVIEW ===',
      `Experiment Index: ${params.experimentIndex}`,
      `Researcher Source: ${params.researcherOutcome.source} (${params.researcherOutcome.modelUsed})`,
      `Holdout Vault Consumed Before Review: ${params.vault.isConsumed()}`,
      `Hypothesis: ${params.researcherOutcome.hypothesis}`,
      `Proposed Elimination Rules: ${JSON.stringify(rules)}`,
      `Train Stats: active=${params.sandbox.trainStats.activeWhales}, qualified=${params.sandbox.trainStats.qualifiedCount}, avgNetPnl=${params.sandbox.trainStats.avgFollowerNetPnlUsdc}, avgRet60s=${params.sandbox.trainStats.avgRetention60s}`,
      `Validation Baseline: qualified=${baseVal.qualifiedCount}, avgNetPnl=${baseVal.avgFollowerNetPnlUsdc60s}, avgRet60s=${baseVal.avgRetentionRate60s}, avgMaxDD=${baseVal.avgMaxDrawdown60s}`,
      `Validation Proposed: qualified=${val.qualifiedCount}, avgNetPnl=${val.avgFollowerNetPnlUsdc60s}, avgRet60s=${val.avgRetentionRate60s}, avgMaxDD=${val.avgMaxDrawdown60s}`,
      `Static Guardrails Passed: ${staticGuardrailsPassed} (${guardrailFailures.join('; ') || 'none'})`,
    ].join('\n');

    const startNs = process.hrtime.bigint();
    let overfitRiskNoul: number | null = null;
    let leakageRiskNoul: number | null = null;
    let survivorshipBiasNoul: number | null = null;
    let approveForHoldoutNoul: number | null = null;
    let decisionModelSource: ReviewerOutcome['decisionModelSource'] = 'static_guardrail_fallback';
    let modelReviewNote = '';

    if (this.apiKey) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        let answers: Decisions.CreateDecisionResponse['answers'] | undefined;
        const maybeDecisions = (
          this.ai as unknown as {
            decisions?: {
              create?: (
                req: Decisions.CreateDecisionRequest & { api_version?: string },
                opts?: { fetch_options?: { signal?: AbortSignal } },
              ) => Promise<Decisions.CreateDecisionResponse>;
            };
          } | null
        )?.decisions;

        if (typeof maybeDecisions?.create === 'function') {
          const resp = await maybeDecisions.create(
            {
              model: this.decisionModel,
              api_version: 'v1beta',
              input: decisionInput,
              questions: REVIEW_QUESTIONS,
            },
            { fetch_options: { signal: controller.signal } },
          );
          answers = resp.answers;
        } else {
          const restRes = await fetch('https://generativelanguage.googleapis.com/v1beta/decisions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': this.apiKey,
            },
            body: JSON.stringify({
              model: this.decisionModel,
              input: decisionInput,
              questions: REVIEW_QUESTIONS,
            }),
            signal: controller.signal,
          });
          if (!restRes.ok) {
            throw new Error(`gemini-decision-2 REST HTTP ${restRes.status}`);
          }
          const json = (await restRes.json()) as Decisions.CreateDecisionResponse;
          answers = json.answers;
        }

        if (answers) {
          const oAns = answers.overfit_risk;
          const lAns = answers.leakage_risk;
          const sAns = answers.survivorship_bias;
          const aAns = answers.approve_for_holdout;
          overfitRiskNoul = oAns?.type === 'noul' ? oAns.noul : null;
          leakageRiskNoul = lAns?.type === 'noul' ? lAns.noul : null;
          survivorshipBiasNoul = sAns?.type === 'noul' ? sAns.noul : null;
          approveForHoldoutNoul = aAns?.type === 'noul' ? aAns.noul : null;
          decisionModelSource = 'gemini-decision-2';
          modelReviewNote = `gemini-decision-2 概率输出: overfit=${overfitRiskNoul?.toFixed(3)}, leakage=${leakageRiskNoul?.toFixed(3)}, survivorship=${survivorshipBiasNoul?.toFixed(3)}, approve=${approveForHoldoutNoul?.toFixed(3)}`;
        }
      } catch (err) {
        const safeErr = redactErrorText(err instanceof Error ? err.message : String(err), [this.apiKey]);
        modelReviewNote = `gemini-decision-2 调用超时或限额回退至静态护栏 (${safeErr})`;
        this.logger?.warn(modelReviewNote);
      } finally {
        clearTimeout(timer);
      }
    } else {
      modelReviewNote = '未配置 gemini_api_key，评审采用静态护栏规则';
    }

    const decisionLatencyMs = Number(
      (Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(2),
    );

    const overfitCheckPassed =
      deterministicOverfitPass && (overfitRiskNoul === null || overfitRiskNoul < 0.75);
    const leakageCheckPassed =
      deterministicLeakagePass && (leakageRiskNoul === null || leakageRiskNoul < 0.75);
    const survivorshipCheckPassed =
      deterministicSurvivorshipPass &&
      (survivorshipBiasNoul === null || survivorshipBiasNoul < 0.8);

    const approvedForHoldout =
      staticGuardrailsPassed &&
      overfitCheckPassed &&
      leakageCheckPassed &&
      survivorshipCheckPassed &&
      (approveForHoldoutNoul === null || approveForHoldoutNoul >= 0.15);

    const reviewerNotes = redactErrorText(
      [
        `静态护栏: ${staticGuardrailsPassed ? '通过' : `拒绝(${guardrailFailures.join('; ')})`}`,
        `过拟合检查: ${overfitCheckPassed ? '通过' : '未通过'}`,
        `未来信息泄漏检查: ${leakageCheckPassed ? '通过' : '未通过'}`,
        `幸存者偏差检查: ${survivorshipCheckPassed ? '通过' : '未通过'}`,
        modelReviewNote,
      ].join(' | '),
      [this.apiKey],
    );

    return {
      overfitCheckPassed,
      leakageCheckPassed,
      survivorshipCheckPassed,
      staticGuardrailsPassed,
      approvedForHoldout,
      decisionModelSource,
      decisionLatencyMs,
      probabilities: {
        overfitRiskNoul,
        leakageRiskNoul,
        survivorshipBiasNoul,
        approveForHoldoutNoul,
      },
      reviewerNotes,
    };
  }

  /**
   * 步骤三：独立的 Sealed Holdout 一次性验收器（仅在评审通过后消费 Holdout 并生成待审批提案）
   */
  evaluateSealedHoldoutOnce(params: {
    vault: SealedHoldoutVault;
    researcherOutcome: ResearcherOutcome;
    reviewerOutcome: ReviewerOutcome;
    delaysSec: number[];
    costs: Partial<SimulatorCostParams>;
  }): SealedHoldoutVerificationResult {
    if (!params.reviewerOutcome.approvedForHoldout) {
      throw new Error('评审 AI 未通过，禁止解锁 Sealed Holdout 验收器');
    }

    const holdoutPartition = params.vault.consumeOnce();

    const baselineHoldoutSummary = runPartitionBacktest({
      partition: holdoutPartition,
      delaysSec: params.delaysSec,
      costs: params.costs,
      modelConfig: BASELINE_MODEL_CONFIG,
    });

    const holdoutSummary = runPartitionBacktest({
      partition: holdoutPartition,
      delaysSec: params.delaysSec,
      costs: params.costs,
      modelConfig: params.researcherOutcome.proposedConfig,
    });

    const metricsComparison = {
      immutableMetrics: IMMUTABLE_EVALUATION_METRICS,
      baseline: {
        modelVersion: BASELINE_MODEL_CONFIG.version,
        qualifiedCount: baselineHoldoutSummary.qualifiedCount,
        sTierCount: baselineHoldoutSummary.sTierCount,
        aTierCount: baselineHoldoutSummary.aTierCount,
        bTierCount: baselineHoldoutSummary.bTierCount,
        avgFollowerNetPnlUsdc60s: baselineHoldoutSummary.avgFollowerNetPnlUsdc60s,
        avgRetentionRate60s: baselineHoldoutSummary.avgRetentionRate60s,
        avgMaxDrawdown60s: baselineHoldoutSummary.avgMaxDrawdown60s,
        avgWinRate60s: baselineHoldoutSummary.avgWinRate60s,
      },
      proposed: {
        modelVersion: params.researcherOutcome.proposedConfig.version,
        qualifiedCount: holdoutSummary.qualifiedCount,
        sTierCount: holdoutSummary.sTierCount,
        aTierCount: holdoutSummary.aTierCount,
        bTierCount: holdoutSummary.bTierCount,
        avgFollowerNetPnlUsdc60s: holdoutSummary.avgFollowerNetPnlUsdc60s,
        avgRetentionRate60s: holdoutSummary.avgRetentionRate60s,
        avgMaxDrawdown60s: holdoutSummary.avgMaxDrawdown60s,
        avgWinRate60s: holdoutSummary.avgWinRate60s,
      },
      delta: {
        qualifiedCountDelta:
          holdoutSummary.qualifiedCount - baselineHoldoutSummary.qualifiedCount,
        avgNetPnlDeltaUsdc: Number(
          (
            holdoutSummary.avgFollowerNetPnlUsdc60s -
            baselineHoldoutSummary.avgFollowerNetPnlUsdc60s
          ).toFixed(4),
        ),
        avgRetentionDelta: Number(
          (
            holdoutSummary.avgRetentionRate60s -
            baselineHoldoutSummary.avgRetentionRate60s
          ).toFixed(4),
        ),
        avgMaxDrawdownDelta: Number(
          (holdoutSummary.avgMaxDrawdown60s - baselineHoldoutSummary.avgMaxDrawdown60s).toFixed(
            4,
          ),
        ),
      },
    };

    const topWhales = holdoutSummary.primaryWhaleMetrics
      .filter((m) => m.recommendedTier !== 'eliminated')
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);

    const topWhalesLines =
      topWhales.length > 0
        ? topWhales.map(
            (w) =>
              `- \`${w.whaleAddress.slice(0, 8)}...${w.whaleAddress.slice(-6)}\` | 等级: **${w.recommendedTier}** | 60s净收益: ${w.followerNetPnlUsdc.toFixed(2)} USDC | 保留率: ${(w.retentionRate * 100).toFixed(1)}% | 最大回撤: ${(w.maxDrawdown * 100).toFixed(1)}% | 胜率: ${(w.winRate * 100).toFixed(1)}%`,
          )
        : ['- 本次 Holdout 窗口暂无全部达标鲸鱼，已保留观测基线记录。'];

    const finalProposalReportMarkdown = sanitizeReportMarkdown(
      [
        params.researcherOutcome.researcherReportMarkdown,
        '',
        '---',
        '',
        '## 评审 AI 审核结论（gemini-decision-2 + 静态护栏）',
        `- **审查来源**：\`${params.reviewerOutcome.decisionModelSource}\`（耗时 ${params.reviewerOutcome.decisionLatencyMs} ms）`,
        `- **过拟合检查**：${params.reviewerOutcome.overfitCheckPassed ? '通过' : '未通过'}`,
        `- **未来信息泄漏检查**：${params.reviewerOutcome.leakageCheckPassed ? '通过' : '未通过'}`,
        `- **幸存者偏差检查**：${params.reviewerOutcome.survivorshipCheckPassed ? '通过' : '未通过'}`,
        `- **审核摘要**：${params.reviewerOutcome.reviewerNotes}`,
        '',
        '---',
        '',
        '## Sealed Holdout（20% 封存测试集）一次性验收成绩',
        `| 指标 (60s 延迟扣费视角) | 基准版本 (${BASELINE_MODEL_CONFIG.version}) | 提案版本 (${params.researcherOutcome.proposedConfig.version}) |`,
        '| :--- | :---: | :---: |',
        `| 合格鲸鱼数 (S/A/B) | ${baselineHoldoutSummary.qualifiedCount} (${baselineHoldoutSummary.sTierCount}/${baselineHoldoutSummary.aTierCount}/${baselineHoldoutSummary.bTierCount}) | ${holdoutSummary.qualifiedCount} (${holdoutSummary.sTierCount}/${holdoutSummary.aTierCount}/${holdoutSummary.bTierCount}) |`,
        `| 平均跟单净收益 (USDC) | ${baselineHoldoutSummary.avgFollowerNetPnlUsdc60s.toFixed(2)} | ${holdoutSummary.avgFollowerNetPnlUsdc60s.toFixed(2)} |`,
        `| 平均收益保留率 | ${(baselineHoldoutSummary.avgRetentionRate60s * 100).toFixed(2)}% | ${(holdoutSummary.avgRetentionRate60s * 100).toFixed(2)}% |`,
        `| 平均最大回撤 | ${(baselineHoldoutSummary.avgMaxDrawdown60s * 100).toFixed(2)}% | ${(holdoutSummary.avgMaxDrawdown60s * 100).toFixed(2)}% |`,
        `| 平均胜率 | ${(baselineHoldoutSummary.avgWinRate60s * 100).toFixed(2)}% | ${(holdoutSummary.avgWinRate60s * 100).toFixed(2)}% |`,
        '',
        '### Holdout 优胜候选鲸鱼（Top 8）',
        ...topWhalesLines,
      ].join('\n'),
      [this.apiKey],
    );

    return {
      holdoutSummary,
      baselineHoldoutSummary,
      metricsComparison,
      finalProposalReportMarkdown,
      targetModelVersion: params.researcherOutcome.proposedConfig.version,
    };
  }
}
