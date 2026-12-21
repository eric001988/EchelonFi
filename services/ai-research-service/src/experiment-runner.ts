import crypto from 'node:crypto';
import type { Pool } from 'pg';
import {
  REFINED_MAX_MATCHED_SKILLS,
  REFINED_SKILL_VERSION,
  REFINED_BASE_SKILL_VERSION,
  assembleDecisionPrompt,
  assembleRefinedDecisionPrompt,
  buildSkillDecisionFeatures,
  combineSkillDecision,
  createDecisionsApi,
  SKILL_DECISION_QUESTIONS,
  REFINED_DECISION_QUESTIONS,
  REFINED_BASE_DECISION_QUESTIONS,
  DEFAULT_DECISION_SKILLS,
  DEFENSIVE_RED_CARD_SKILL_IDS,
  evaluateSkillHardVeto,
  evaluateWithSkillModel,
  isRefinedSkillSet,
  isRefinedSkillVersion,
  isSkillModelUsable,
  matchDecisionSkills,
  MODEL_NAME,
  parseSkillModelAnswers,
  PROMPT_ASSEMBLER_VERSION,
  SKILL_QUESTIONS_SCHEMA_VERSION,
  SKILL_SIZING_FORMULA_PARAMS,
  type AssembledPrompt,
  type SkillCombinedDecision,
  type SkillDecisionFeatures,
  type DecisionsApi,
  type ExtendedPointInTimeSource,
  type SkillModelVerdict,
  type RichPitCandle,
  type RichPointInTimeSource,
  type RiskPreference,
  type SkillCategory,
  type SkillDefinition,
  type SkillMatchResult,
  type TriggerExpr,
} from '@echelonfi/decision-core';
import {
  buildModelDecisionOutcomeRow,
  computeCurveRiskMetrics,
  summarizeExperimentAttribution,
  type DecisionAuditWriter,
  type ExperimentAttributionSummary,
  type ModelDecisionMode,
  type ModelDecisionOutcomeRow,
  type ModelDecisionRow,
} from './attribution.js';
import {
  ChDatasetLoader,
  type LocalClickHouseDataset,
} from './ch-dataset-loader.js';
import {
  aggregateWhaleFills,
  simulateCopyPreviewAsync,
  type AsyncDecisionResolver,
  type CopyBacktestDecisionTrace,
  type CopyBacktestMode,
  type CopyBacktestRangePreset,
  type CopyBacktestResponse,
  type PortfolioSnapshotAtDecision,
  type SignalClosedOutcome,
} from './copy-preview-simulator.js';
import {
  OfflineGeminiDecisionCache,
  type OfflineCacheMode,
  type OfflineGeminiCacheStats,
} from './gemini-cache.js';
import {
  computeDeltaVsBlind,
  computeWalkForwardFolds,
  evaluateDecisionPromotionGate,
  type DecisionPromotionGateConfig,
  type DeltaVsBlindMetrics,
  type ExperimentDatasetSplit,
  type ExperimentRoundDto,
  type ExperimentRoundRepository,
  type ExperimentRoundType,
  type PromotionGateVerdict,
  type StrategyMetricsSnapshot,
  type WalkForwardFold,
} from './promotion-gate.js';

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function round(v: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * 筛选活跃 Skill 集合（支持按 skillIds 做消融或定向实验）
 */
export function selectActiveSkills(
  baseSkills: readonly SkillDefinition[] = DEFAULT_DECISION_SKILLS,
  skillIds?: readonly string[],
): SkillDefinition[] {
  if (!skillIds || skillIds.length === 0) {
    return [...baseSkills];
  }
  const allow = new Set(skillIds.map((s) => s.trim()).filter(Boolean));
  return baseSkills.filter((s) => allow.has(s.skillId));
}

/**
 * 从 PG decision.prompt_skills 加载活跃版本化 Skill（缺省或无记录时平滑回退 DEFAULT_DECISION_SKILLS）
 */
export async function loadActiveSkillsFromPg(
  pgPool: Pool | null | undefined,
  skillIds?: readonly string[],
): Promise<SkillDefinition[]> {
  if (!pgPool) {
    return selectActiveSkills(DEFAULT_DECISION_SKILLS, skillIds);
  }
  try {
    const res = await pgPool.query<{
      skill_id: string;
      version: string;
      name: string;
      category: string;
      priority: number;
      incompatible_skills: string[];
      trigger_dsl: TriggerExpr;
      prompt_block_en: string;
      counter_examples_en: string;
      max_tokens: number;
    }>(
      `SELECT skill_id, version, name, category, priority, incompatible_skills,
              trigger_dsl, prompt_block_en, counter_examples_en, max_tokens
       FROM decision.prompt_skills
       WHERE status = 'active'
       ORDER BY priority ASC, skill_id ASC`,
    );
    if (res.rows.length === 0) {
      return selectActiveSkills(DEFAULT_DECISION_SKILLS, skillIds);
    }
    const loaded: SkillDefinition[] = res.rows.map((r) => ({
      skillId: r.skill_id,
      version: r.version,
      name: r.name,
      category: r.category as SkillCategory,
      priority: Number(r.priority),
      incompatibleSkills: Array.isArray(r.incompatible_skills) ? r.incompatible_skills : [],
      triggerDsl: r.trigger_dsl,
      promptBlockEn: r.prompt_block_en,
      counterExamplesEn: r.counter_examples_en ?? '',
      maxTokens: Number(r.max_tokens ?? 160),
    }));
    return selectActiveSkills(loaded, skillIds);
  } catch {
    return selectActiveSkills(DEFAULT_DECISION_SKILLS, skillIds);
  }
}

/**
 * 按精确版本号从 PG decision.prompt_skills 加载候选/验证版 Skill（如 0.0.2-portfolio）
 */
export async function loadSkillsByVersionFromPg(
  pgPool: Pool | null | undefined,
  version: string,
  skillIds?: readonly string[],
): Promise<SkillDefinition[]> {
  if (!pgPool) {
    return [];
  }
  const res = await pgPool.query<{
    skill_id: string;
    version: string;
    name: string;
    category: string;
    priority: number;
    incompatible_skills: string[];
    trigger_dsl: TriggerExpr;
    prompt_block_en: string;
    counter_examples_en: string;
    max_tokens: number;
  }>(
    `SELECT skill_id, version, name, category, priority, incompatible_skills,
            trigger_dsl, prompt_block_en, counter_examples_en, max_tokens
     FROM decision.prompt_skills
     WHERE version = $1
     ORDER BY priority ASC, skill_id ASC`,
    [version],
  );
  const loaded: SkillDefinition[] = res.rows.map((r) => ({
    skillId: r.skill_id,
    version: r.version,
    name: r.name,
    category: r.category as SkillCategory,
    priority: Number(r.priority),
    incompatibleSkills: Array.isArray(r.incompatible_skills) ? r.incompatible_skills : [],
    triggerDsl: r.trigger_dsl,
    promptBlockEn: r.prompt_block_en,
    counterExamplesEn: r.counter_examples_en ?? '',
    maxTokens: Number(r.max_tokens ?? 160),
  }));
  return selectActiveSkills(loaded, skillIds);
}

/**
 * 确定性离线 V2 模拟回答生成器（严格仅在 useRealGemini=false 时使用）：
 * - 不调用任何外部 LLM API（满足 Phase 3 零真实 Gemini 调用红线）；
 * - 产出与 SKILL_DECISION_QUESTIONS 100% 同构的 5 题完整概率分布，
 *   后续完全复用 parseSkillModelAnswers + combineSkillDecision 校验全链路（含 1.25x 四重护栏）。
 */
export function evaluateDeterministicV2HeuristicAnswers(
  features: SkillDecisionFeatures,
  matchResult: SkillMatchResult,
): Record<string, unknown> {
  const matchedIds = new Set(matchResult.matchedSkillIds);
  const hasRedCard = matchResult.matchedSkillIds.some((id) => DEFENSIVE_RED_CARD_SKILL_IDS.has(id));

  let edge = 0.56;
  let trap = 0.28;
  let rrScore = 2.0;
  let risk0To4 = 2.0;

  // 1. 行为语义与马丁防线
  if (features.behavior.intentType === 'losing_martingale_add') {
    edge -= 0.35;
    trap += 0.52;
    rrScore -= 1.4;
    risk0To4 += 1.8;
  } else if (features.behavior.intentType === 'winning_pyramid_add') {
    edge += 0.12;
    trap -= 0.08;
    rrScore += 0.6;
    risk0To4 -= 0.3;
  }

  // 2. 多周期趋势共振与震荡过滤
  if (
    features.marketV2.mtfAlignment === 'strong_aligned' ||
    features.marketV2.mtfAlignment === 'pullback_in_htf_trend'
  ) {
    edge += 0.14;
    trap -= 0.1;
    rrScore += 0.7;
    risk0To4 -= 0.3;
  } else if (features.marketV2.mtfAlignment === 'counter_htf_trend') {
    edge -= 0.18;
    trap += 0.25;
    rrScore -= 0.7;
    risk0To4 += 0.8;
  } else if (features.marketV2.mtfAlignment === 'chop_divergent') {
    edge -= 0.16;
    trap += 0.22;
    rrScore -= 0.8;
    risk0To4 += 0.5;
  }

  // 3. 锦鲤历史净盈亏比与连胜连亏
  const overallPf = features.koiV2.overall.netProfitFactor;
  if (overallPf !== null) {
    if (overallPf >= 1.8) {
      edge += 0.1;
      rrScore += 0.4;
    } else if (overallPf < 0.95) {
      edge -= 0.16;
      trap += 0.18;
      risk0To4 += 0.6;
    }
  }
  if (features.koiV2.recentForm.streak <= -3) {
    edge -= 0.12;
    trap += 0.16;
    risk0To4 += 0.5;
  } else if (features.koiV2.recentForm.streak >= 2) {
    edge += 0.05;
  }

  // 4. 匿名化宏观与行业情报冲击
  if (features.intelV2.eventDirectionalBias === 'headwind') {
    edge -= 0.18;
    trap += 0.25;
    risk0To4 += 0.9;
  } else if (features.intelV2.eventDirectionalBias === 'two_way_shock') {
    edge -= 0.12;
    trap += 0.2;
    risk0To4 += 0.8;
  }
  if ((features.intelV2.macroRiskLevel6h ?? 0) >= 3 || (features.intelV2.assetOrSectorShock6h ?? 0) >= 3) {
    trap += 0.2;
    risk0To4 += 0.7;
  }

  // 5. 资金费拥挤度与追高偏离
  if (features.marketV2.funding?.crowdingSide === 'crowded_with_signal') {
    edge -= 0.12;
    trap += 0.2;
    risk0To4 += 0.6;
  }
  if ((features.behavior.chaseExtensionAtr1h ?? 0) >= 2.2) {
    edge -= 0.1;
    trap += 0.15;
    risk0To4 += 0.4;
  }

  // 6. 组合拥挤度与 Skill 信号联动
  if (matchedIds.has('martingale-knife-guard')) {
    edge = Math.min(edge, 0.25);
    trap = Math.max(trap, 0.8);
    risk0To4 = Math.max(risk0To4, 3.6);
  }
  if (matchedIds.has('chop-whipsaw-filter')) {
    edge = Math.min(edge, 0.42);
    trap = Math.max(trap, 0.52);
  }
  if (matchedIds.has('high-conviction-sizing') && !hasRedCard) {
    edge = Math.max(edge, 0.82);
    trap = Math.min(trap, 0.14);
    rrScore = Math.max(rrScore, 3.1);
    risk0To4 = Math.min(risk0To4, 1.4);
  }

  const followEdge = round(clamp(edge, 0.05, 0.95), 4);
  const trapRisk = round(clamp(trap, 0.05, 0.95), 4);
  const expectedRr = round(clamp(rrScore, 0, 4), 4);
  const riskScore0To4 = round(clamp(risk0To4, 0, 4), 4);

  // 根据净优势构造清晰的 6 档概率分布（避免扎堆 50%）
  let probs: Record<string, number>;
  let choice: string;
  if (trapRisk >= 0.6 || followEdge < 0.38) {
    choice = '0%';
    probs = { '0%': 0.78, '25%': 0.15, '50%': 0.05, '75%': 0.02, '100%': 0, '125%': 0 };
  } else if (followEdge < 0.5 || hasRedCard) {
    choice = '25%';
    probs = { '0%': 0.2, '25%': 0.55, '50%': 0.2, '75%': 0.05, '100%': 0, '125%': 0 };
  } else if (followEdge >= 0.8 && trapRisk <= 0.16 && expectedRr >= 2.9 && matchedIds.has('high-conviction-sizing')) {
    choice = '125%';
    probs = { '0%': 0, '25%': 0, '50%': 0.04, '75%': 0.12, '100%': 0.26, '125%': 0.58 };
  } else if (followEdge >= 0.68 && trapRisk <= 0.25) {
    choice = '100%';
    probs = { '0%': 0.02, '25%': 0.04, '50%': 0.1, '75%': 0.24, '100%': 0.52, '125%': 0.08 };
  } else if (followEdge >= 0.58) {
    choice = '75%';
    probs = { '0%': 0.04, '25%': 0.08, '50%': 0.22, '75%': 0.46, '100%': 0.2, '125%': 0 };
  } else {
    choice = '50%';
    probs = { '0%': 0.08, '25%': 0.18, '50%': 0.48, '75%': 0.2, '100%': 0.06, '125%': 0 };
  }

  return {
    follow_edge: { type: 'noul', noul: followEdge, confidence: 0.85 },
    trap_risk: { type: 'noul', noul: trapRisk, confidence: 0.85 },
    expected_rr_bucket: { type: 'score', score: expectedRr, confidence: 0.8 },
    position_tier: { type: 'choice', choice, probabilities: probs, confidence: 0.82 },
    risk_severity: { type: 'score', score: riskScore0To4, confidence: 0.82 },
  };
}

export interface CreateV2ResolverParams {
  pitSource: RichPointInTimeSource | ExtendedPointInTimeSource;
  skills?: readonly SkillDefinition[];
  maxMatchedSkills?: number;
  dynamicTickers?: readonly string[];
  assemblerVersion?: string;
  questionsSchemaVersion?: string;
  modelName?: string;
  riskPreference: RiskPreference;
  userMaxAllowedMultiplier?: number;
  dailyMaxLossPct?: number;
  useRealGemini: boolean;
  decisionsApi?: DecisionsApi | null;
  geminiApiKey?: string | null;
  maxGeminiCalls?: number;
  hangGuardMs?: number;
  geminiCache?: OfflineGeminiDecisionCache | null;
  mode: OfflineCacheMode;
  experimentRoundId: string;
  network?: 'mainnet' | 'testnet';
  userId?: string;
  subscriptionId?: string;
}

export interface V2DecisionRecord {
  signalKey: string;
  decisionRow: ModelDecisionRow;
  richFeatures: SkillDecisionFeatures;
  assembled: AssembledPrompt;
  verdictV2: SkillModelVerdict;
  combined: SkillCombinedDecision;
  cacheHit: boolean;
}

/**
 * 构造 V2 实时决策解析器（同时记录完整 37 列 ModelDecisionRow 供落盘 CH 与事后归因）
 */
export function createV2DecisionResolver(params: CreateV2ResolverParams): {
  resolver: AsyncDecisionResolver;
  records: V2DecisionRecord[];
  getModelCallCount: () => number;
  getCacheHitCount: () => number;
} {
  const activeSkills = params.skills ?? DEFAULT_DECISION_SKILLS;
  const useArenaFusion =
    isRefinedSkillVersion(params.assemblerVersion) || isRefinedSkillSet(activeSkills);
  const inferredFusionVersion =
    isRefinedSkillVersion(params.assemblerVersion)
      ? params.assemblerVersion!
      : activeSkills[0]?.version && isRefinedSkillVersion(activeSkills[0].version)
        ? activeSkills[0].version
        : REFINED_BASE_SKILL_VERSION;
  const maxMatchedSkills =
    params.maxMatchedSkills ?? (useArenaFusion ? REFINED_MAX_MATCHED_SKILLS : 3);
  const assemblerVersion =
    params.assemblerVersion ?? (useArenaFusion ? inferredFusionVersion : PROMPT_ASSEMBLER_VERSION);
  const questionsSchemaVersion =
    params.questionsSchemaVersion ??
    (useArenaFusion ? assemblerVersion : SKILL_QUESTIONS_SCHEMA_VERSION);
  const effectiveQuestions = useArenaFusion
    ? questionsSchemaVersion === REFINED_SKILL_VERSION
      ? REFINED_DECISION_QUESTIONS
      : REFINED_BASE_DECISION_QUESTIONS
    : SKILL_DECISION_QUESTIONS;
  const modelName = params.modelName ?? MODEL_NAME;
  const network = params.network ?? 'mainnet';
  const maxCalls = params.maxGeminiCalls ?? Number.POSITIVE_INFINITY;
  const api: DecisionsApi | null =
    params.decisionsApi !== undefined
      ? params.decisionsApi
      : params.useRealGemini
        ? createDecisionsApi(params.geminiApiKey ?? null)
        : null;

  const records: V2DecisionRecord[] = [];
  let modelCallCount = 0;
  let cacheHitCount = 0;

  const resolver: AsyncDecisionResolver = async ({
    signal,
    action,
    decisionTimeMs,
    portfolio,
    legacyContext,
  }) => {
    // 客观账户允许倍数与 riskPreference 解耦，确保三档风险偏好共享同一 promptHash 缓存；
    // conservative 恒封顶 1.0x 由 combineSkillDecision 与执行层后处理强制保证
    const objectiveMaxMult = params.userMaxAllowedMultiplier ?? portfolio.userMaxAllowedMultiplier;
    const effectiveMaxMult =
      params.riskPreference === 'conservative' ? Math.min(1.0, objectiveMaxMult) : objectiveMaxMult;

    const richFeatures = await buildSkillDecisionFeatures(
      params.pitSource,
      {
        whale: signal.whaleAddress,
        coin: signal.coin,
        side: signal.side === 'B' ? 'buy' : 'sell',
        action,
        whalePx: signal.px,
        whaleSz: signal.sz,
        asOfMs: decisionTimeMs,
        startPosition: signal.startPosition,
        oid: signal.oid ?? null,
        twapId: signal.twapId ?? null,
        dir: signal.dir ?? null,
      },
      {
        riskPreference: params.riskPreference,
        totalMarginUtilizationPct: portfolio.totalMarginUtilizationPct,
        sameDirectionExposurePct: portfolio.sameDirectionExposurePct,
        sameAssetExistingExposurePct: portfolio.sameAssetExistingExposurePct,
        openPositionsCount: portfolio.openPositionsCount,
        dailyPnlPct: portfolio.dailyPnlPct,
        dailyMaxLossPct: params.dailyMaxLossPct,
        distanceToDailyCircuitBreakerPct: portfolio.distanceToDailyCircuitBreakerPct,
        userMaxAllowedMultiplier: objectiveMaxMult,
      },
    );

    const matchResult = matchDecisionSkills(richFeatures, activeSkills, maxMatchedSkills);
    const assembled = useArenaFusion
      ? assembleRefinedDecisionPrompt(richFeatures, matchResult, {
          dynamicTickers: params.dynamicTickers,
          assemblerVersion,
          questions: effectiveQuestions,
          questionsSchemaVersion,
        })
      : assembleDecisionPrompt(richFeatures, matchResult, {
          dynamicTickers: params.dynamicTickers,
          assemblerVersion,
          questions: effectiveQuestions,
          questionsSchemaVersion,
        });

    const limits = {
      riskPreference: params.riskPreference,
      maxAllowedMultiplier: effectiveMaxMult,
      matchedSkillIds: assembled.matchedSkillIds,
    };
    const hardVeto = evaluateSkillHardVeto(richFeatures, limits);

    let verdictV2: SkillModelVerdict;
    let cacheHit = false;
    let modelSource: CopyBacktestDecisionTrace['modelSource'];

    if (hardVeto.hardVeto) {
      modelSource = 'rule_engine';
      verdictV2 = {
        status: 'ok',
        model: modelName,
        questionsSchemaVersion,
        followEdgeProb: 0,
        trapRiskProb: 1,
        expectedRrScore: 0,
        positionTierChoice: '0%',
        positionTierProbabilities: { '0%': 1 },
        positionExpectedMultiplier: 0,
        riskSeverityContinuous: 5,
        riskScore1To5: 5,
        errorMessage: null,
        latencyMs: 0,
        rawAnswers: null,
        rawResponse: null,
        rawAnswersJson: '{}',
        rawResponseJson: '',
      };
    } else if (!params.useRealGemini) {
      // Phase 3 离线零 Gemini 确定性全链路模拟模式
      modelSource = 'rule_engine';
      const answers = evaluateDeterministicV2HeuristicAnswers(richFeatures, matchResult);
      const parsed = parseSkillModelAnswers(answers);
      const answersJson = JSON.stringify(answers);
      verdictV2 = {
        status: 'ok',
        model: `${modelName}:offline-v2-sim`,
        questionsSchemaVersion,
        ...parsed,
        errorMessage: null,
        latencyMs: 0.2,
        rawAnswers: answers,
        rawResponse: { mode: 'offline_v2_sim', answers },
        rawAnswersJson: answersJson,
        rawResponseJson: JSON.stringify({ mode: 'offline_v2_sim', answers }),
      };
    } else {
      // 真实/Mock DecisionsApi 路径：先查离线 promptHash 幂等缓存
      const cacheKeyInput = {
        modelName,
        questionsVersion: questionsSchemaVersion,
        promptHash: assembled.promptHash,
      };
      const cached = params.geminiCache
        ? await params.geminiCache.get(cacheKeyInput, params.mode)
        : null;

      if (cached) {
        cacheHit = true;
        cacheHitCount += 1;
        modelSource = 'gemini-decision-2';
        const parsed = parseSkillModelAnswers(cached.rawAnswers);
        verdictV2 = {
          status: 'ok',
          model: modelName,
          questionsSchemaVersion,
          ...parsed,
          errorMessage: null,
          latencyMs: 0,
          rawAnswers: cached.rawAnswers,
          rawResponse: { cached: true, source: cached.source, answers: cached.rawAnswers },
          rawAnswersJson: JSON.stringify(cached.rawAnswers),
          rawResponseJson: cached.rawResponseJson,
        };
      } else if (modelCallCount >= maxCalls) {
        modelSource = 'not_evaluated';
        verdictV2 = {
          status: 'error',
          model: modelName,
          questionsSchemaVersion,
          followEdgeProb: null,
          trapRiskProb: null,
          expectedRrScore: null,
          positionTierChoice: null,
          positionTierProbabilities: null,
          positionExpectedMultiplier: null,
          riskSeverityContinuous: null,
          riskScore1To5: null,
          errorMessage: `超出本次 maxGeminiCalls=${maxCalls} 上限`,
          latencyMs: 0,
          rawAnswers: null,
          rawResponse: null,
          rawAnswersJson: '{}',
          rawResponseJson: '',
        };
      } else {
        modelCallCount += 1;
        verdictV2 = await evaluateWithSkillModel(api, assembled, {
          hangGuardMs: params.hangGuardMs,
          redactApiKey: params.geminiApiKey,
          modelName,
        });
        if (isSkillModelUsable(verdictV2)) {
          modelSource = 'gemini-decision-2';
          if (params.geminiCache && verdictV2.rawAnswers) {
            params.geminiCache.set(
              cacheKeyInput,
              {
                rawAnswers: verdictV2.rawAnswers,
                rawResponseJson: verdictV2.rawResponseJson,
                latencyMs: verdictV2.latencyMs,
              },
              params.mode,
            );
          }
        } else {
          modelSource = 'model_error';
        }
      }
    }

    const combined =
      modelSource === 'not_evaluated'
        ? {
            action: 'follow' as const,
            sizeMultiplier: 1,
            isBoosted: false,
            basis: 'model' as const,
            rawExpectedMultiplier: 1,
            netConvictionScore: null,
            boostBlockedReasons: [],
            portfolioCapApplied: null,
            gate: combineSkillDecision(
              { hardVeto: true, vetoReasons: [] },
              verdictV2,
              richFeatures,
              limits,
            ).gate,
          }
        : combineSkillDecision(hardVeto, verdictV2, richFeatures, limits, {
            matchedSkillIds: assembled.matchedSkillIds,
          });

    const decisionId = crypto.randomUUID();
    const decisionRow: ModelDecisionRow = {
      decision_id: decisionId,
      signal_id: signal.signalKey,
      user_id: params.userId ?? '',
      subscription_id: params.subscriptionId ?? '',
      network,
      mode: params.mode,
      experiment_round_id: params.experimentRoundId,
      as_of_ms: decisionTimeMs,
      trader_address: signal.whaleAddress,
      coin: signal.coin,
      asset_class: richFeatures.signal.assetClass,
      side: richFeatures.signal.side,
      signal_action: action,
      risk_preference: params.riskPreference,
      model_name: verdictV2.model,
      assembler_version: assembled.assemblerVersion,
      questions_schema_version: assembled.questionsSchemaVersion,
      matched_skill_ids: assembled.matchedSkillIds,
      skill_versions: assembled.skillVersions,
      prompt_hash: assembled.promptHash,
      features_v2_json: JSON.stringify(richFeatures),
      assembled_prompt_input: assembled.input,
      questions_json: assembled.questionsJson,
      model_status: verdictV2.status,
      latency_ms: verdictV2.latencyMs,
      raw_response_json: verdictV2.rawResponseJson,
      raw_answers_json: verdictV2.rawAnswersJson,
      error_message: verdictV2.errorMessage ?? '',
      follow_probability: verdictV2.followEdgeProb,
      risk_score_1_to_5: verdictV2.riskScore1To5,
      raw_expected_multiplier: combined.rawExpectedMultiplier,
      final_action: combined.action,
      final_size_multiplier: combined.sizeMultiplier,
      is_boosted: combined.isBoosted ? 1 : 0,
      decision_basis: combined.basis,
      hard_veto_reasons: hardVeto.vetoReasons,
      created_at_ms: Date.now(),
    };

    records.push({
      signalKey: signal.signalKey,
      decisionRow,
      richFeatures,
      assembled,
      verdictV2,
      combined,
      cacheHit,
    });

    const legacy = legacyContext();
    const skillLabel =
      assembled.matchedSkillIds.length > 0
        ? `[${assembled.matchedSkillIds.join(', ')}]`
        : '[base-neutral]';
    const summaryText = hardVeto.hardVeto
      ? `V2 硬风控否决：${hardVeto.vetoReasons.join('；')} → 跳过 (0%)`
      : modelSource === 'model_error'
        ? (verdictV2.errorMessage ?? '模型不可用，按用户限制保守跳过')
        : modelSource === 'not_evaluated'
          ? '未经模型评估（超出调用上限），按盲跟 100% 执行'
          : `V2 ${skillLabel}${cacheHit ? '(cache)' : ''} edge=${verdictV2.followEdgeProb !== null ? `${(verdictV2.followEdgeProb * 100).toFixed(1)}%` : 'N/A'} trap=${verdictV2.trapRiskProb !== null ? `${(verdictV2.trapRiskProb * 100).toFixed(1)}%` : 'N/A'} → ${
              combined.action === 'skip'
                ? '跳过 (0%)'
                : `${combined.isBoosted ? '高确信放大 ' : ''}${(combined.sizeMultiplier * 100).toFixed(0)}%`
            }`;

    return {
      signalKey: signal.signalKey,
      modelSource,
      decisionTimeMs,
      latencyMs: verdictV2.latencyMs,
      decisionAction: combined.action,
      allocatedRatio: combined.sizeMultiplier,
      followProbability: verdictV2.followEdgeProb,
      riskLevel: verdictV2.riskScore1To5 ?? 3,
      marketRegime: richFeatures.koiV2.currentRegimeBucket1h,
      promptInput: assembled.promptInput,
      features: legacy.features,
      modelFeedback: {
        decisionId,
        decisionEngineMode: 'skill',
        cacheHit,
        basis: combined.basis,
        isBoosted: combined.isBoosted,
        matchedSkillIds: assembled.matchedSkillIds,
        skillVersions: assembled.skillVersions,
        promptHash: assembled.promptHash,
        rawExpectedMultiplier: combined.rawExpectedMultiplier,
        netConvictionScore: combined.netConvictionScore,
        boostBlockedReasons: combined.boostBlockedReasons,
        portfolioCapApplied: combined.portfolioCapApplied,
        answers: verdictV2.rawAnswers,
      },
      summaryText,
      decisionEngineMode: 'skill',
      assemblerVersion: assembled.assemblerVersion,
      questionsSchemaVersion: assembled.questionsSchemaVersion,
      matchedSkillIds: assembled.matchedSkillIds,
      skillVersions: assembled.skillVersions,
      promptHash: assembled.promptHash,
      isBoosted: combined.isBoosted,
      decisionBasis: combined.basis,
      rawExpectedMultiplier: combined.rawExpectedMultiplier,
      richFeatures,
      questionsJson: assembled.questionsJson,
      rawResponseJson: verdictV2.rawResponseJson,
      errorMessage: verdictV2.errorMessage ?? '',
      hardVetoReasons: hardVeto.vetoReasons,
    };
  };

  return {
    resolver,
    records,
    getModelCallCount: () => modelCallCount,
    getCacheHitCount: () => cacheHitCount,
  };
}

export interface RunV2DecisionExperimentParams {
  roundCode: string;
  experimentType?: ExperimentRoundType;
  datasetSplit?: ExperimentDatasetSplit;
  mode?: ModelDecisionMode;
  hypothesis: string;
  whaleAddresses?: readonly string[];
  startTimeMs?: number;
  endTimeMs?: number;
  rangePreset?: CopyBacktestRangePreset;
  /** 优先直接传入预加载本地数据集（适合多轮对比/单测，零重复查库） */
  localDataset?: LocalClickHouseDataset;
  /** 未传 localDataset 时由 chDatasetLoader 自动从本地 CH 高速加载 */
  chDatasetLoader?: ChDatasetLoader;
  /** 活跃 Skill 集合（缺省使用 DEFAULT_DECISION_SKILLS，可按 skillIds 过滤） */
  skills?: readonly SkillDefinition[];
  skillIds?: readonly string[];
  maxMatchedSkills?: number;
  assemblerVersion?: string;
  questionsSchemaVersion?: string;
  koiRulesetVersion?: string | null;
  riskPreference?: RiskPreference;
  /** 模拟资金与风控参数 */
  initialCapitalUsdc?: number;
  copyMode?: CopyBacktestMode;
  fixedMarginUsdc?: number;
  proportionalRatio?: number;
  maxLeverage?: number;
  stopLossPct?: number;
  takeProfitPct?: number | null;
  dailyMaxLossPct?: number;
  delaySec?: number;
  maxSingleMarginRatio?: number;
  userMaxAllowedMultiplier?: number;
  /** 模型调用配置（Phase 3 保持 useRealGemini=false 或传 mock decisionsApi） */
  useRealGemini?: boolean;
  decisionsApi?: DecisionsApi | null;
  geminiApiKey?: string | null;
  maxGeminiCalls?: number;
  geminiCache?: OfflineGeminiDecisionCache | null;
  /** 可选 CH 落盘写入器（写入 model_decisions 37 列 + model_decision_outcomes 21 列） */
  auditWriter?: DecisionAuditWriter | null;
  /** 可选 PG research.experiment_rounds 仓库（启用后执行物理盲测唯一锁与结果落库） */
  roundRepo?: ExperimentRoundRepository | null;
  /** 晋级闸门配置 */
  promotionGateConfig?: DecisionPromotionGateConfig;
  /** 零泄露审计状态（默认 true，由调用方先跑 future-poisoning 审计） */
  leakageAuditPassed?: boolean;
  leakageAuditReport?: Record<string, unknown> | null;
  /** 是否在写入 PG round 后按 Promotion Gate 自动写入 research_proposals 审批流 */
  autoSubmitPromotion?: boolean;
  targetModelVersion?: string;
  wikiPagePath?: string | null;
}

export interface V2ExperimentRunResult {
  roundCode: string;
  experimentRoundId: string;
  datasetSplit: ExperimentDatasetSplit;
  mode: OfflineCacheMode;
  backtest: CopyBacktestResponse;
  blindMetrics: StrategyMetricsSnapshot;
  candidateMetrics: StrategyMetricsSnapshot;
  deltaVsBlind: DeltaVsBlindMetrics;
  attribution: ExperimentAttributionSummary;
  promotionVerdict: PromotionGateVerdict;
  decisions: ModelDecisionRow[];
  outcomes: ModelDecisionOutcomeRow[];
  blindSignalOutcomes: Map<string, SignalClosedOutcome>;
  modelSignalOutcomes: Map<string, SignalClosedOutcome>;
  persistedDecisionsCount: number;
  persistedOutcomesCount: number;
  modelCallCount: number;
  cacheHitCount: number;
  cacheStats: OfflineGeminiCacheStats | null;
  loadStats: LocalClickHouseDataset['loadStats'];
  round: ExperimentRoundDto | null;
  proposalSubmission: {
    proposalId: string;
    dbStatus: 'pending_review' | 'rejected';
    promotionStatus: 'pending_approval' | 'rejected';
  } | null;
  elapsedMs: number;
}

function resolveOfflineMode(
  split: ExperimentDatasetSplit,
  explicit?: ModelDecisionMode,
): OfflineCacheMode {
  if (
    explicit === 'backtest_train' ||
    explicit === 'backtest_val' ||
    explicit === 'backtest_holdout' ||
    explicit === 'research_lab'
  ) {
    return explicit;
  }
  if (split === 'train') return 'backtest_train';
  if (split === 'sealed_holdout') return 'backtest_holdout';
  return 'backtest_val';
}

function selectForwardCandles(
  dataset: LocalClickHouseDataset,
  coin: string,
): readonly RichPitCandle[] | undefined {
  const c15 = dataset.candlesByInterval['15m'].get(coin);
  if (c15 && c15.length > 0) return c15;
  return dataset.candlesByInterval['1h'].get(coin);
}

/**
 * Phase 4 超级实验运行器：
 * 1. 从本地 CH 高速加载 90d 数据集（或直接复用 localDataset）；
 * 2. 若挂载 roundRepo，先校验并占用 PG research.experiment_rounds（sealed_holdout 触发物理唯一锁）；
 * 3. 跑盲跟基线 (1.0x) vs V2 多 Skill + Prompt Assembler + combineSkillDecision（含 1.25x 用户硬上限）；
 * 4. 自动计算每笔决策的 1h/4h/24h 前向收益、MFE/MAE、盲跟/模型/Alpha PnL 与 6 类归因标签；
 * 5. 批量落盘 CH model_decisions (37 列) 与 model_decision_outcomes (21 列)；
 * 6. 运行 Promotion Gate 并落盘 PG experiment_rounds 及审批流提案（pending_approval 或 rejected 归因报告）。
 */
export async function runV2DecisionExperiment(
  params: RunV2DecisionExperimentParams,
): Promise<V2ExperimentRunResult> {
  const t0 = performance.now();
  const datasetSplit: ExperimentDatasetSplit = params.datasetSplit ?? 'validation';
  const experimentType: ExperimentRoundType =
    params.experimentType ??
    (datasetSplit === 'sealed_holdout' ? 'decision_holdout_eval' : 'decision_skills_tuning');
  const mode = resolveOfflineMode(datasetSplit, params.mode);
  const riskPreference: RiskPreference = params.riskPreference ?? 'balanced';
  const activeSkills = selectActiveSkills(
    params.skills ?? DEFAULT_DECISION_SKILLS,
    params.skillIds,
  );
  const useArenaFusion =
    isRefinedSkillVersion(params.assemblerVersion) || isRefinedSkillSet(activeSkills);
  const inferredFusionVersion =
    isRefinedSkillVersion(params.assemblerVersion)
      ? params.assemblerVersion!
      : activeSkills[0]?.version && isRefinedSkillVersion(activeSkills[0].version)
        ? activeSkills[0].version
        : REFINED_BASE_SKILL_VERSION;
  const assemblerVersion =
    params.assemblerVersion ?? (useArenaFusion ? inferredFusionVersion : PROMPT_ASSEMBLER_VERSION);
  const questionsSchemaVersion =
    params.questionsSchemaVersion ??
    (useArenaFusion ? assemblerVersion : SKILL_QUESTIONS_SCHEMA_VERSION);
  const effectiveMaxMatchedSkills =
    params.maxMatchedSkills ?? (useArenaFusion ? REFINED_MAX_MATCHED_SKILLS : 3);

  let dataset = params.localDataset;
  if (!dataset) {
    if (!params.chDatasetLoader) {
      throw new Error('runV2DecisionExperiment 必须提供 localDataset 或 chDatasetLoader');
    }
    if (!params.whaleAddresses || params.whaleAddresses.length === 0) {
      throw new Error('未提供 localDataset 时必须指定 whaleAddresses');
    }
    if (params.startTimeMs === undefined || params.endTimeMs === undefined) {
      throw new Error('未提供 localDataset 时必须指定 startTimeMs 与 endTimeMs');
    }
    dataset = await params.chDatasetLoader.loadDataset({
      whaleAddresses: params.whaleAddresses,
      startTimeMs: params.startTimeMs,
      endTimeMs: params.endTimeMs,
    });
  }

  const windowStartMs = params.startTimeMs ?? dataset.simStartMs;
  const windowEndMs = params.endTimeMs ?? dataset.simEndMs;
  const initialCapitalUsdc = params.initialCapitalUsdc ?? 1000;
  const fixedMarginUsdc = params.fixedMarginUsdc ?? 40;
  const maxLeverage = params.maxLeverage ?? 3;
  const stopLossPct = params.stopLossPct ?? 0.08;
  const dailyMaxLossPct = params.dailyMaxLossPct ?? 0.1;
  const delaySec = params.delaySec ?? 15;
  const maxSingleMarginRatio = params.maxSingleMarginRatio ?? 0.25;
  const userMaxAllowedMultiplier = params.userMaxAllowedMultiplier ?? 1.25;

  // 若启用 PG 治理，先抢占 experiment_rounds 记录（sealed_holdout 重复消费会直接抛 SealedHoldoutLockError）
  let roundRecord: ExperimentRoundDto | null = null;
  if (params.roundRepo) {
    roundRecord = await params.roundRepo.createRound({
      roundCode: params.roundCode,
      experimentType,
      datasetSplit,
      windowStartMs,
      windowEndMs,
      koiRulesetVersion: params.koiRulesetVersion ?? null,
      assemblerVersion,
      questionsSchemaVersion,
      activeSkillVersions: activeSkills.map((s) => ({ skill_id: s.skillId, version: s.version })),
      sizingFormulaParams: {
        ...SKILL_SIZING_FORMULA_PARAMS,
        riskPreference,
        initialCapitalUsdc,
        fixedMarginUsdc,
        maxLeverage,
        stopLossPct,
        dailyMaxLossPct,
        delaySec,
        maxSingleMarginRatio,
        userMaxAllowedMultiplier,
      },
      hypothesis: params.hypothesis,
    });
  }

  const experimentRoundId = roundRecord?.id ?? params.roundCode;
  const useRealGemini = params.useRealGemini ?? false;

  try {
    const v2 = createV2DecisionResolver({
      pitSource: dataset.pitSource,
      skills: activeSkills,
      maxMatchedSkills: effectiveMaxMatchedSkills,
      dynamicTickers: dataset.universeTickers,
      assemblerVersion,
      questionsSchemaVersion,
      riskPreference,
      userMaxAllowedMultiplier,
      dailyMaxLossPct,
      useRealGemini,
      decisionsApi: params.decisionsApi,
      geminiApiKey: params.geminiApiKey,
      maxGeminiCalls: params.maxGeminiCalls,
      geminiCache: params.geminiCache ?? null,
      mode,
      experimentRoundId,
      network: dataset.network,
    });

    const simResult = await simulateCopyPreviewAsync({
      whaleAddress: dataset.whaleAddresses[0]!,
      whaleAddresses: dataset.whaleAddresses,
      rangePreset: params.rangePreset ?? 'custom',
      riskPreference,
      useDecisionModel: true,
      decisionEngine: useRealGemini ? 'gemini-decision-2' : 'rule_engine',
      requestedStartMs: windowStartMs,
      requestedEndMs: windowEndMs,
      simStartMs: windowStartMs,
      simEndMs: windowEndMs,
      whaleDataStartMs: dataset.whaleDataStartMs,
      whaleHitLimit: dataset.whaleHitLimit,
      rawFills: dataset.rawFills,
      hitHl10kLimit: [...dataset.whaleHitLimit.values()].some(Boolean),
      candlesByCoin: dataset.candles1hForSim,
      candleInterval: '1h',
      fundingByCoin: dataset.fundingByCoin.size > 0 ? dataset.fundingByCoin : undefined,
      assetMaxLeverageByCoin:
        dataset.assetMaxLeverageByCoin.size > 0 ? dataset.assetMaxLeverageByCoin : undefined,
      params: {
        initialCapitalUsdc,
        copyMode: params.copyMode ?? 'fixed_amount',
        fixedMarginUsdc,
        proportionalRatio: params.proportionalRatio ?? 1,
        maxLeverage,
        stopLossPct,
        takeProfitPct: params.takeProfitPct ?? null,
        dailyMaxLossPct,
        delaySec,
        maxSingleMarginRatio,
        userMaxAllowedMultiplier,
      },
      decisionResolver: v2.resolver,
    });

    const backtest = simResult.response;
    const decisions = v2.records.map((r) => r.decisionRow);
    const attributedAtMs = Date.now();

    // 逐笔运行事后归因计算器，生成完整 21 列 model_decision_outcomes
    const outcomes: ModelDecisionOutcomeRow[] = v2.records.map((rec) => {
      const blindOut = simResult.blindSignalOutcomes.get(rec.signalKey);
      const entryRefPx = blindOut?.entryPx ?? rec.richFeatures.signal.whalePxRaw;
      const blindPnlUsdc = blindOut ? blindOut.netPnlUsdc : null;
      const forwardCandles = selectForwardCandles(dataset, rec.decisionRow.coin);
      const fallbackRiskUnit = Math.max(0.01, fixedMarginUsdc * maxLeverage * stopLossPct);

      return buildModelDecisionOutcomeRow({
        decision: rec.decisionRow,
        entryRefPx,
        blindPnlUsdc,
        roundtripId: blindOut?.roundtripId ?? '',
        roundtripHoldSec: blindOut?.holdSec ?? null,
        realizedRoundtripNetPnlUsdc: blindPnlUsdc,
        riskUnitUsdc: blindOut?.riskUnitUsdc ?? fallbackRiskUnit,
        forwardCandles,
        attributedAtMs,
      });
    });

    // 批量落盘 CH model_decisions (37 列) 与 model_decision_outcomes (21 列)
    let persistedDecisionsCount = 0;
    let persistedOutcomesCount = 0;
    if (params.auditWriter) {
      persistedDecisionsCount = await params.auditWriter.writeDecisions(decisions);
      persistedOutcomesCount = await params.auditWriter.writeOutcomes(outcomes);
    }

    // 汇总盲跟与候选风险调整绩效（含 Calmar / Sharpe）
    const effectiveDays = Math.max(1, backtest.dataCoverage.effectiveDays);
    const blindRisk = computeCurveRiskMetrics({
      equityCurve: backtest.baselineEquityCurve,
      returnPct: backtest.decisionEffect.blindReturnPct,
      maxDrawdownPct: backtest.decisionEffect.blindMaxDrawdownPct,
      effectiveDays,
    });
    const modelReturnPct = backtest.decisionEffect.modelReturnPct ?? backtest.summary.returnPct;
    const modelMddPct = backtest.decisionEffect.modelMaxDrawdownPct ?? backtest.summary.maxDrawdownPct;
    const candidateRisk = computeCurveRiskMetrics({
      equityCurve: backtest.equityCurve,
      returnPct: modelReturnPct,
      maxDrawdownPct: modelMddPct,
      effectiveDays,
    });

    const blindMetrics: StrategyMetricsSnapshot = {
      initialCapitalUsdc,
      finalEquityUsdc: backtest.decisionEffect.blindFinalEquityUsdc,
      netPnlUsdc: backtest.decisionEffect.baselineNetPnlUsdc,
      returnPct: backtest.decisionEffect.blindReturnPct,
      maxDrawdownPct: backtest.decisionEffect.blindMaxDrawdownPct,
      calmarRatio: blindRisk.calmarRatio,
      sharpeRatio: blindRisk.sharpeRatio,
      profitFactor: backtest.decisionEffect.baselineProfitFactor,
      winRatePct: backtest.decisionEffect.baselineWinRatePct,
      closedTrades: backtest.decisionEffect.blindClosedTrades,
      evaluatedSignals: decisions.length,
    };

    const candidateMetrics: StrategyMetricsSnapshot = {
      initialCapitalUsdc,
      finalEquityUsdc: backtest.decisionEffect.modelFinalEquityUsdc ?? backtest.summary.finalEquityUsdc,
      netPnlUsdc: backtest.summary.netPnlUsdc,
      returnPct: modelReturnPct,
      maxDrawdownPct: modelMddPct,
      calmarRatio: candidateRisk.calmarRatio,
      sharpeRatio: candidateRisk.sharpeRatio,
      profitFactor: backtest.decisionEffect.modelProfitFactor,
      winRatePct: backtest.summary.winRatePct,
      closedTrades: backtest.decisionEffect.modelClosedTrades ?? backtest.summary.closedTrades,
      evaluatedSignals: decisions.length,
    };

    const attribution = summarizeExperimentAttribution(decisions, outcomes);
    const deltaVsBlind = computeDeltaVsBlind(blindMetrics, candidateMetrics, attribution);
    const leakageAuditPassed = params.leakageAuditPassed ?? true;

    const promotionVerdict = evaluateDecisionPromotionGate({
      roundCode: params.roundCode,
      datasetSplit,
      blind: blindMetrics,
      candidate: candidateMetrics,
      attribution,
      leakageAuditPassed,
      config: params.promotionGateConfig,
    });

    let completedRound: ExperimentRoundDto | null = roundRecord;
    let proposalSubmission: V2ExperimentRunResult['proposalSubmission'] = null;

    if (params.roundRepo && roundRecord) {
      const conclusion = promotionVerdict.passed
        ? `Promotion Gate 达标（pending_approval）：ΔReturn=${deltaVsBlind.alphaReturnPp >= 0 ? '+' : ''}${deltaVsBlind.alphaReturnPp.toFixed(2)}pp, ΔMDD=${deltaVsBlind.mddRelativeReductionPct.toFixed(1)}%, VW-FNR=${(attribution.vwFnr * 100).toFixed(1)}%`
        : `Promotion Gate 驳回（rejected）：${promotionVerdict.failedReasons.join('；')}`;

      completedRound = await params.roundRepo.completeRound({
        id: roundRecord.id,
        status: 'completed',
        blindBaselineMetrics: blindMetrics,
        candidateMetrics,
        deltaVsBlind,
        errorAttributionSummary: {
          promotionDecision: promotionVerdict.decision,
          failedReasons: promotionVerdict.failedReasons,
          checks: promotionVerdict.checks,
          attribution,
        },
        leakageAuditPassed,
        leakageAuditReport: params.leakageAuditReport ?? null,
        wikiPagePath: params.wikiPagePath ?? null,
        conclusion,
      });

      if (params.autoSubmitPromotion !== false) {
        proposalSubmission = await params.roundRepo.persistPromotionProposal({
          round: completedRound,
          verdict: promotionVerdict,
          targetModelVersion: params.targetModelVersion ?? `${assemblerVersion}-${params.roundCode}`,
          baselineModelVersion: 'blind-baseline-1.0x',
          proposedConfig: {
            skillIds: activeSkills.map((s) => s.skillId),
            riskPreference,
            userMaxAllowedMultiplier,
            maxSingleMarginRatio,
          },
        });
      }
    }

    return {
      roundCode: params.roundCode,
      experimentRoundId,
      datasetSplit,
      mode,
      backtest,
      blindMetrics,
      candidateMetrics,
      deltaVsBlind,
      attribution,
      promotionVerdict,
      decisions,
      outcomes,
      blindSignalOutcomes: simResult.blindSignalOutcomes,
      modelSignalOutcomes: simResult.modelSignalOutcomes,
      persistedDecisionsCount,
      persistedOutcomesCount,
      modelCallCount: v2.getModelCallCount(),
      cacheHitCount: v2.getCacheHitCount(),
      cacheStats: params.geminiCache ? params.geminiCache.getStats() : null,
      loadStats: dataset.loadStats,
      round: completedRound,
      proposalSubmission,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  } catch (err) {
    if (params.roundRepo && roundRecord) {
      await params.roundRepo
        .completeRound({
          id: roundRecord.id,
          status: 'failed',
          blindBaselineMetrics: null,
          candidateMetrics: null,
          deltaVsBlind: null,
          errorAttributionSummary: {
            error: err instanceof Error ? err.message : String(err),
          },
          leakageAuditPassed: false,
          conclusion: `实验运行失败: ${err instanceof Error ? err.message : String(err)}`,
        })
        .catch(() => undefined);
    }
    throw err;
  }
}

export interface WalkForwardFoldResult {
  fold: WalkForwardFold;
  result: V2ExperimentRunResult;
}

/**
 * 在 Discovery + Validation 窗口内滚动执行多折 Walk-Forward 验证（硬禁止触碰 Sealed Holdout）
 */
export async function runWalkForwardV2Experiment(
  params: Omit<RunV2DecisionExperimentParams, 'startTimeMs' | 'endTimeMs' | 'datasetSplit' | 'roundCode'> & {
    roundCodePrefix: string;
    discoveryStartMs: number;
    validationEndMs: number;
    trainDays?: number;
    testDays?: number;
    stepDays?: number;
  },
): Promise<{
  folds: WalkForwardFoldResult[];
  aggregateAlphaReturnPp: number;
  positiveAlphaFolds: number;
  avgVwFnr: number;
}> {
  const foldsSpec = computeWalkForwardFolds({
    discoveryStartMs: params.discoveryStartMs,
    validationEndMs: params.validationEndMs,
    trainDays: params.trainDays,
    testDays: params.testDays,
    stepDays: params.stepDays,
  });

  const foldResults: WalkForwardFoldResult[] = [];
  for (const fold of foldsSpec) {
    const result = await runV2DecisionExperiment({
      ...params,
      roundCode: `${params.roundCodePrefix}-F${fold.foldIndex}`,
      datasetSplit: 'validation',
      mode: 'backtest_val',
      startTimeMs: fold.testStartMs,
      endTimeMs: fold.testEndMs,
      autoSubmitPromotion: false,
    });
    foldResults.push({ fold, result });
  }

  const count = foldResults.length;
  const aggregateAlphaReturnPp =
    count > 0
      ? round(
          foldResults.reduce((s, f) => s + f.result.deltaVsBlind.alphaReturnPp, 0) / count,
          2,
        )
      : 0;
  const positiveAlphaFolds = foldResults.filter((f) => f.result.deltaVsBlind.alphaReturnPp > 0).length;
  const avgVwFnr =
    count > 0
      ? round(foldResults.reduce((s, f) => s + f.result.attribution.vwFnr, 0) / count, 4)
      : 0;

  return {
    folds: foldResults,
    aggregateAlphaReturnPp,
    positiveAlphaFolds,
    avgVwFnr,
  };
}

export interface V2PoisoningSnapshot {
  signalKey: string;
  decisionTimeMs: number;
  richFeatures: SkillDecisionFeatures;
  matchedSkillIds: string[];
  skillVersions: string[];
  promptInput: string;
  promptHash: string;
  finalAction: 'follow' | 'reduce' | 'skip';
  finalSizeMultiplier: number;
}

/**
 * V2 未来投毒审计专用流水线：
 * 对每个候选开/加仓信号按 asOfMs = ev.timeMs 运行完整 V2 特征 + 媒体情报 + Skill 路由 + Prompt Assembler + combineSkillDecision，
 * 用于断言篡改 asOfMs 之后所有未来数据（15m/1h/4h/未收盘K线/成交/资金费/持仓快照/媒体改稿/宏观指数）后输出 100% Bit-for-Bit 不变！
 */
export async function computeV2DecisionInputsForPoisoning(params: {
  dataset: LocalClickHouseDataset;
  startTimeMs: number;
  endTimeMs: number;
  onlySignalKey?: string;
  skills?: readonly SkillDefinition[];
  assemblerVersion?: string;
  maxMatchedSkills?: number;
  riskPreference?: RiskPreference;
  portfolio?: Partial<PortfolioSnapshotAtDecision>;
}): Promise<V2PoisoningSnapshot[]> {
  const { dataset, startTimeMs, endTimeMs } = params;
  const riskPreference: RiskPreference = params.riskPreference ?? 'balanced';
  const skills = params.skills ?? DEFAULT_DECISION_SKILLS;
  const useArenaFusion =
    isRefinedSkillVersion(params.assemblerVersion) || isRefinedSkillSet(skills);
  const inferredFusionVersion =
    isRefinedSkillVersion(params.assemblerVersion)
      ? params.assemblerVersion!
      : skills[0]?.version && isRefinedSkillVersion(skills[0].version)
        ? skills[0].version
        : REFINED_BASE_SKILL_VERSION;
  const effectiveMaxMatchedSkills =
    params.maxMatchedSkills ?? (useArenaFusion ? REFINED_MAX_MATCHED_SKILLS : 3);
  const effectiveQuestionsVersion = useArenaFusion
    ? inferredFusionVersion
    : SKILL_QUESTIONS_SCHEMA_VERSION;
  const effectiveFusionQuestions =
    effectiveQuestionsVersion === REFINED_SKILL_VERSION
      ? REFINED_DECISION_QUESTIONS
      : REFINED_BASE_DECISION_QUESTIONS;
  const signals = aggregateWhaleFills(dataset.rawFills, dataset.whaleAddresses[0]!, 0);

  const runningPos = new Map<string, number>();
  const out: V2PoisoningSnapshot[] = [];

  for (const ev of signals) {
    const posKey = `${ev.whaleAddress}:${ev.coin}`;
    const prev = ev.startPosition ?? runningPos.get(posKey) ?? 0;
    const signedDelta = ev.side === 'B' ? ev.sz : -ev.sz;
    const next = prev + signedDelta;
    runningPos.set(posKey, Math.abs(next) < 1e-10 ? 0 : next);

    if (ev.timeMs < startTimeMs || ev.timeMs > endTimeMs) continue;
    if (params.onlySignalKey && ev.signalKey !== params.onlySignalKey) continue;
    const isSameDir = prev === 0 || (prev > 0 && signedDelta > 0) || (prev < 0 && signedDelta < 0);
    const isFlip = !isSameDir && Math.abs(signedDelta) > Math.abs(prev) * 1.001;
    if (!isSameDir && !isFlip) continue;

    const action: 'open' | 'add' = prev === 0 || isFlip ? 'open' : 'add';
    const richFeatures = await buildSkillDecisionFeatures(
      dataset.pitSource,
      {
        whale: ev.whaleAddress,
        coin: ev.coin,
        side: ev.side === 'B' ? 'buy' : 'sell',
        action,
        whalePx: ev.px,
        whaleSz: ev.sz,
        asOfMs: ev.timeMs,
        startPosition: prev,
        oid: ev.oid ?? null,
        twapId: ev.twapId ?? null,
        dir: ev.dir ?? null,
        isFlip,
      },
      {
        riskPreference,
        totalMarginUtilizationPct: params.portfolio?.totalMarginUtilizationPct ?? 0.2,
        sameDirectionExposurePct: params.portfolio?.sameDirectionExposurePct ?? 0.1,
        sameAssetExistingExposurePct: params.portfolio?.sameAssetExistingExposurePct ?? 0,
        openPositionsCount: params.portfolio?.openPositionsCount ?? 1,
        dailyPnlPct: params.portfolio?.dailyPnlPct ?? 0,
        distanceToDailyCircuitBreakerPct: params.portfolio?.distanceToDailyCircuitBreakerPct ?? 1,
        userMaxAllowedMultiplier: params.portfolio?.userMaxAllowedMultiplier ?? 1.25,
      },
    );

    const matchResult = matchDecisionSkills(richFeatures, skills, effectiveMaxMatchedSkills);
    const assembled = useArenaFusion
      ? assembleRefinedDecisionPrompt(richFeatures, matchResult, {
          dynamicTickers: dataset.universeTickers,
          assemblerVersion: params.assemblerVersion ?? inferredFusionVersion,
          questions: effectiveFusionQuestions,
          questionsSchemaVersion: effectiveQuestionsVersion,
        })
      : assembleDecisionPrompt(richFeatures, matchResult, {
          dynamicTickers: dataset.universeTickers,
        });
    const hardVeto = evaluateSkillHardVeto(richFeatures, {
      riskPreference,
      matchedSkillIds: assembled.matchedSkillIds,
    });
    const answers = evaluateDeterministicV2HeuristicAnswers(richFeatures, matchResult);
    const parsed = parseSkillModelAnswers(answers);
    const verdictV2: SkillModelVerdict = {
      status: 'ok',
      model: `${MODEL_NAME}:poison-check`,
      questionsSchemaVersion: effectiveQuestionsVersion,
      ...parsed,
      errorMessage: null,
      latencyMs: 0,
      rawAnswers: answers,
      rawResponse: null,
      rawAnswersJson: JSON.stringify(answers),
      rawResponseJson: '',
    };
    const combined = combineSkillDecision(hardVeto, verdictV2, richFeatures, {
      riskPreference,
      matchedSkillIds: assembled.matchedSkillIds,
    });

    out.push({
      signalKey: ev.signalKey,
      decisionTimeMs: ev.timeMs,
      richFeatures,
      matchedSkillIds: assembled.matchedSkillIds,
      skillVersions: assembled.skillVersions,
      promptInput: assembled.input,
      promptHash: assembled.promptHash,
      finalAction: combined.action,
      finalSizeMultiplier: combined.sizeMultiplier,
    });
  }

  return out;
}
