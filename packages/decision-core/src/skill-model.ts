import type { Decisions } from '@google/genai';
import type { SkillDecisionFeatures } from './rich-features.js';
import {
  MODEL_HANG_GUARD_MS,
  MODEL_UNAVAILABLE_PREFIX,
  parseStrictFiniteNumber,
  type DecisionsApi,
} from './model.js';
import { MODEL_NAME } from './prompt.js';
import { EXTREME_FUNDING_ABS } from './rules.js';
import {
  DEFENSIVE_RED_CARD_SKILL_IDS,
  matchDecisionSkills,
  type SkillDefinition,
} from './skills.js';
import type { ModelStatus, RiskPreference, RuleVerdict, UserLimits } from './types.js';

export const SKILL_QUESTIONS_SCHEMA_VERSION = '0.0.2-baseline';

/** V2 6 档离散仓位标签到执行倍数的映射（含 125% 高确信放大档） */
export const SKILL_POSITION_TIER_TO_MULTIPLIER: Readonly<Record<string, number>> = {
  '0%': 0,
  '25%': 0.25,
  '50%': 0.5,
  '75%': 0.75,
  '100%': 1.0,
  '125%': 1.25,
};

export interface SkillRiskGateParams {
  minEdgeProb: number;
  maxTrapProb: number;
  maxRiskScore: number;
  maxBoostCap: number;
  convLow: number;
  convHigh: number;
}

/** 三档风险偏好确定性后处理门控（对齐 DECISION_BOT_V2_SKILLS_DESIGN 第 5.3 节） */
export const SKILL_RISK_GATE_PARAMS: Readonly<Record<RiskPreference, SkillRiskGateParams>> = {
  conservative: {
    minEdgeProb: 0.62,
    maxTrapProb: 0.3,
    maxRiskScore: 3.2,
    maxBoostCap: 1.0,
    convLow: 0.55,
    convHigh: 0.88,
  },
  balanced: {
    minEdgeProb: 0.48,
    maxTrapProb: 0.45,
    maxRiskScore: 3.8,
    maxBoostCap: 1.25,
    convLow: 0.42,
    convHigh: 0.84,
  },
  aggressive: {
    minEdgeProb: 0.35,
    maxTrapProb: 0.6,
    maxRiskScore: 4.3,
    maxBoostCap: 1.25,
    convLow: 0.32,
    convHigh: 0.8,
  },
};

/** 冻结的核心概率融合与 6 档量化超参（供 Phase 4 实验归档与复现） */
export const SKILL_SIZING_FORMULA_PARAMS = {
  wEdge: 0.45,
  wTrap: 0.35,
  wRr: 0.2,
  wProb: 0.6,
  wConv: 0.4,
  quantCuts: {
    skipMax: 0.18,
    quarterMax: 0.38,
    halfMax: 0.62,
    threeQuarterMax: 0.86,
    fullMax: 1.08,
  },
  boostMinEdgeProb: 0.78,
  boostMaxTrapProb: 0.18,
  boostMinRrScore: 2.8,
} as const;

/**
 * SKILL_DECISION_QUESTIONS：5 道严格正交高区分度问题（不耦合 RiskPreference，三档共享同一 promptHash）
 */
export const SKILL_DECISION_QUESTIONS: Decisions.CreateDecisionRequest['questions'] = {
  follow_edge: {
    type: 'noul',
    instructions:
      'This entry/add signal comes from a pre-screened swing trader (positive baseline prior). After 15s delay, ~19bps round-trip fees, and slippage, does copying this trade have positive net expected value? Give >=0.60 for clean aligned setups or solid swing entries without structural hazards; give 0.50-0.58 for mildly flawed setups that merit reduced 50% sizing; reserve <0.42 strictly for clear negative-EV traps.',
    criteria: {
      true_description:
        'Clean higher-timeframe trend alignment (with 4h ADX >= 18) or healthy pullback (ChaseExtension < +2.0 ATR), disciplined initial open / winning pyramid / breakeven scale-in, proven trader overall NetPF or recovering streak, or favorable S/R entry with benign execution hazards.',
      false_description:
        'Clear structural negative-EV trap: deep underwater martingale averaging down, dead dual-low-ADX chop (both 1h & 4h ADX < 18), weak-4h false breakout top (4h ADX < 18 + mid-range + fading 1h momentum), climax overextension chase (>= +2.2 ATR into adverse S/R or shock vol), severe macro/hack shock (>= 3/4 headwind), or persistently losing cold trader (overall NetPF < 0.85 without recovery).',
    },
  },
  trap_risk: {
    type: 'noul',
    instructions:
      'Is this entry a HIGH-SEVERITY structural copy-trading trap that requires skipping or heavy cutting? IMPORTANT: Normal pullbacks, mild timeframe divergence with strong ADX (>= 18), small probe losses by a profitable trader, or low-severity routine news are NOT structural traps (keep trap_risk <= 0.35 so the follower can scale smoothly instead of over-skipping).',
    criteria: {
      true_description:
        'Genuine structural trap: underwater martingale add (ExistingPosUPnL <= -1.5% or AdverseMove >= 0.8 ATR), dead dual-low-ADX chop (both 1h & 4h ADX < 18), weak-4h false trend top (4h ADX < 18 + mid-range + fading 1h return), climax chase (>= +2.2 ATR into adverse S/R or shock vol), crowded-with-signal funding climax, severe adverse shock (>= 3/4), overloaded same-asset exposure (>= 10%), or cold losing trader (overall NetPF < 0.85, streak <= 0).',
      false_description:
        'Constructive trend-aligned open, healthy pullback, disciplined breakeven scale-in, high-ADX transitional divergence by a profitable trader, or support-zone initial open with controlled portfolio exposure.',
    },
  },
  expected_rr_bucket: {
    type: 'score',
    instructions:
      'Rate the expected reward-to-risk ratio and directional continuation quality for a copy-follower with an 8% stop-loss (0 = severe stop-out trap, 4 = textbook fat-tail wave).',
    criteria: [
      'Level 0 (<0.5R): Acute stop-out trap — deep underwater martingale, dead dual-low-ADX chop, climax chase >= +2.2 ATR into adverse S/R, or severe headwind shock.',
      'Level 1 (0.5-0.9R): Weak edge — weak-4h fading top, unconfirmed counter-HTF entry in mid-range, or persistently losing trader.',
      'Level 2 (~1.1-1.3R): Acceptable swing setup with mild caveats (e.g., high-ADX transitional divergence or cautious support probe) suitable for 50%-75% size.',
      'Level 3 (1.4-2.1R): Strong higher-timeframe trend alignment or healthy pullback (ChaseExtension < +1.8 ATR, 4h ADX >= 18) with solid trader expectancy.',
      'Level 4 (>2.1R): Textbook fat-tail trend wave or winning pyramid add with dual-TF ADX >= 20, favorable S/R or breakout, benchmark leadership, and proven trader NetPF >= 1.5.',
    ],
  },
  position_tier: {
    type: 'choice',
    instructions:
      'Select the optimal copy-trading allocation tier relative to the follower standard per-trade budget. Use the full spectrum decisively: 75%-100% for healthy setups, 50% for mild caveats, 25% for cautious probes, 0% ONLY for genuine structural traps, and 125% ONLY for textbook dual-TF ADX >= 20 high-conviction waves.',
    criteria: {
      '0%': 'Skip completely: genuine structural trap (underwater martingale, dual-low-ADX dead chop, weak-4h fading top, >= +2.2 ATR climax chase into adverse S/R, >= 3/4 headwind shock, or persistently losing trader overall NetPF < 0.85).',
      '25%': 'Small cautious probe: elevated uncertainty (single-TF low ADX chop, tight same-asset exposure >= 10%, or high-risk support reversal open).',
      '50%': 'Reduced half size: acceptable swing thesis with mild caveats (e.g., high-ADX transitional divergence, moderate extension +1.8 to +2.1 ATR, or profitable trader on a shallow probe-loss streak).',
      '75%': 'Solid standard-minus size: constructive trend alignment, healthy pullback, or strong swing trader without red-card hazards.',
      '100%': 'Standard full size: validated multi-timeframe trend resonance (4h ADX >= 18, ChaseExtension < +1.8 ATR), clean intent, and healthy trader expectancy.',
      '125%': 'Conviction boost: ONLY when no defensive red-card skill is active, dual-TF ADX >= 20 (1h & 4h), ChaseExtension <= +1.5 ATR, non-HIP-3, same-asset exposure < 8%, trader NetPF >= 1.5 with non-negative streak, and expected_rr_bucket >= 3.',
    },
  },
  risk_severity: {
    type: 'score',
    instructions:
      'Rate the composite tail and stop-out hazard severity from Level 1 (lowest) to Level 5 (extreme). IMPORTANT: Clean aligned trends (LONG or SHORT, including active EXPANSION waves) and normal high-ADX swing entries are Level 1-2; mild caveats are Level 3; reserve Level 4-5 strictly for structural traps (underwater martingale, dual-low-ADX chop, weak-4h fading top, climax chase >= +2.2 ATR into S/R, severe >= 3/4 shock, or struggling NetPF < 0.85 trader).',
    criteria: [
      'Level 1 (Very Low): Textbook trend pullback or breakout (dual-TF ADX >= 20, healthy ChaseExtension), proven trader, benign funding, ample portfolio headroom.',
      'Level 2 (Low): Constructive aligned trend (LONG or SHORT) or solid swing entry with controlled extension and no red-card hazards.',
      'Level 3 (Moderate): Mild caveats such as high-ADX transitional divergence, slight extension (+1.6 to +2.1 ATR), shallow streak on profitable trader, or moderate same-asset stacking (6%-10%).',
      'Level 4 (High): Climax chase >= +2.2 ATR into adverse S/R, weak-4h ADX < 18 fading top, dual-low-ADX dead chop, same-asset concentration >= 10%, crowded-with-signal funding, or persistently losing trader (NetPF < 0.85).',
      'Level 5 (Extreme): Deep underwater martingale averaging down, severe hack/depeg/macro shock >= 3/4 headwind, revenge tilt sizing, or imminent daily circuit-breaker breach.',
    ],
  },
};

export interface SkillModelVerdict {
  status: ModelStatus;
  model: string;
  questionsSchemaVersion: string;
  followEdgeProb: number | null;
  trapRiskProb: number | null;
  expectedRrScore: number | null;
  positionTierChoice: string | null;
  positionTierProbabilities: Record<string, number> | null;
  /** position_tier 6 档概率加权连续期望倍数 m_prob */
  positionExpectedMultiplier: number | null;
  /** risk_severity 连续风险分 [1.0, 5.0] */
  riskSeverityContinuous: number | null;
  /** 对齐 CH UInt8 与契约 1..5 整数风险等级 */
  riskScore1To5: number | null;
  errorMessage: string | null;
  latencyMs: number;
  rawAnswers: Record<string, unknown> | null;
  rawResponse: Record<string, unknown> | null;
  rawAnswersJson: string;
  rawResponseJson: string;
}

export type SkillDecisionBasis =
  | 'hard_veto'
  | 'model_unavailable'
  | 'model_below_threshold'
  | 'model'
  | 'model_conviction_boost';

export interface SkillUserLimits extends UserLimits {
  /** 可选：调用方显式下发的最高允许仓位倍数（若低于 1.25 则强制压回） */
  maxAllowedMultiplier?: number | null;
  /** 可选：上游已路由出的命中 Skill ID 列表（供 Step 3 护栏检查） */
  matchedSkillIds?: readonly string[];
}

export interface SkillCombinedDecision {
  /** 严格锁定 'follow' | 'reduce' | 'skip'（绝无 'boost' 枚举） */
  action: 'follow' | 'reduce' | 'skip';
  sizeMultiplier: number;
  isBoosted: boolean;
  basis: SkillDecisionBasis;
  /** 连续融合中间值 m_raw（落盘 CH raw_expected_multiplier 供校准分析） */
  rawExpectedMultiplier: number | null;
  /** 净确信度综合分 C in [0, 1] */
  netConvictionScore: number | null;
  /** 若原本触发 1.25x 但被四重护栏降回 1.0x，记录具体拦截原因 */
  boostBlockedReasons: string[];
  /** 若触发 Step 4 组合级硬封顶，记录封顶说明 */
  portfolioCapApplied: string | null;
  /** 当前档位生效门控 */
  gate: SkillRiskGateParams;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function round(v: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function redactSecrets(msg: string, apiKey?: string | null): string {
  let out = msg;
  if (apiKey) out = out.split(apiKey).join('***');
  return out
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza***')
    .replace(/([?&]key=)[^&\s]+/gi, '$1***');
}

function safeJsonStringify(value: unknown, fallback: string): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? fallback : serialized;
  } catch {
    return fallback;
  }
}

/** 校验 V2 模型裁决是否包含全部 5 题完整可用输出 */
export function isSkillModelUsable(verdict: SkillModelVerdict): boolean {
  return (
    verdict.status === 'ok' &&
    verdict.followEdgeProb !== null &&
    verdict.trapRiskProb !== null &&
    verdict.expectedRrScore !== null &&
    verdict.positionExpectedMultiplier !== null &&
    verdict.riskSeverityContinuous !== null
  );
}

/**
 * 解析 SKILL_DECISION_QUESTIONS 的 5 题返回（完整保留 ChoiceAnswer.probabilities、ScoreAnswer.score 与 noul）；
 * 缺失任何核心维度即抛错，由 evaluateWithSkillModel 标为 parse_error 并保守 skip。
 */
export function parseSkillModelAnswers(
  answers: Record<string, unknown> | undefined | null,
): Pick<
  SkillModelVerdict,
  | 'followEdgeProb'
  | 'trapRiskProb'
  | 'expectedRrScore'
  | 'positionTierChoice'
  | 'positionTierProbabilities'
  | 'positionExpectedMultiplier'
  | 'riskSeverityContinuous'
  | 'riskScore1To5'
> {
  if (!answers || typeof answers !== 'object') {
    throw new Error('gemini-decision-2 V2 响应缺少 answers 字段');
  }

  type RawAns = {
    type?: string;
    noul?: unknown;
    score?: unknown;
    choice?: unknown;
    probabilities?: Record<string, unknown>;
  };
  const get = (k: string) => answers[k] as RawAns | undefined;

  const edgeAns = get('follow_edge');
  const rawEdge = edgeAns?.type === 'noul' ? parseStrictFiniteNumber(edgeAns.noul) : null;
  const followEdgeProb = rawEdge !== null ? round(clamp(rawEdge, 0, 1), 6) : null;
  if (followEdgeProb === null) {
    throw new Error('gemini-decision-2 V2 响应缺少有效的 follow_edge noul 概率');
  }

  const trapAns = get('trap_risk');
  const rawTrap = trapAns?.type === 'noul' ? parseStrictFiniteNumber(trapAns.noul) : null;
  const trapRiskProb = rawTrap !== null ? round(clamp(rawTrap, 0, 1), 6) : null;
  if (trapRiskProb === null) {
    throw new Error('gemini-decision-2 V2 响应缺少有效的 trap_risk noul 概率');
  }

  const rrAns = get('expected_rr_bucket');
  const rawRr = rrAns?.type === 'score' ? parseStrictFiniteNumber(rrAns.score) : null;
  const expectedRrScore = rawRr !== null ? round(clamp(rawRr, 0, 4), 6) : null;
  if (expectedRrScore === null) {
    throw new Error('gemini-decision-2 V2 响应缺少有效的 expected_rr_bucket score');
  }

  const tierAns = get('position_tier');
  if (tierAns?.type !== 'choice') {
    throw new Error('gemini-decision-2 V2 响应缺少有效的 position_tier choice');
  }
  const positionTierChoice =
    typeof tierAns.choice === 'string' && tierAns.choice in SKILL_POSITION_TIER_TO_MULTIPLIER
      ? tierAns.choice
      : null;

  let positionTierProbabilities: Record<string, number> | null = null;
  let positionExpectedMultiplier: number | null = null;

  if (tierAns.probabilities && typeof tierAns.probabilities === 'object') {
    const cleanProbs: Record<string, number> = {};
    let probSum = 0;
    let weighted = 0;
    for (const [label, mult] of Object.entries(SKILL_POSITION_TIER_TO_MULTIPLIER)) {
      const parsedP = parseStrictFiniteNumber(tierAns.probabilities[label]);
      if (parsedP !== null && parsedP >= 0) {
        cleanProbs[label] = round(parsedP, 6);
        probSum += parsedP;
        weighted += mult * parsedP;
      }
    }
    if (probSum > 1e-6) {
      positionTierProbabilities = cleanProbs;
      positionExpectedMultiplier = round(clamp(weighted / probSum, 0, 1.25), 6);
    }
  }

  if (positionExpectedMultiplier === null) {
    if (positionTierChoice === null) {
      throw new Error('gemini-decision-2 V2 响应 position_tier 缺少有效 choice 或 probabilities');
    }
    const fallbackMult = SKILL_POSITION_TIER_TO_MULTIPLIER[positionTierChoice]!;
    positionTierProbabilities = { [positionTierChoice]: 1 };
    positionExpectedMultiplier = fallbackMult;
  }

  const riskAns = get('risk_severity');
  const rawRisk = riskAns?.type === 'score' ? parseStrictFiniteNumber(riskAns.score) : null;
  const riskSeverityContinuous = rawRisk !== null ? round(clamp(rawRisk + 1, 1, 5), 4) : null;
  if (riskSeverityContinuous === null) {
    throw new Error('gemini-decision-2 V2 响应缺少有效的 risk_severity score');
  }

  const riskScore1To5 = Math.max(1, Math.min(5, Math.round(riskSeverityContinuous)));

  return {
    followEdgeProb,
    trapRiskProb,
    expectedRrScore,
    positionTierChoice,
    positionTierProbabilities,
    positionExpectedMultiplier,
    riskSeverityContinuous,
    riskScore1To5,
  };
}

/**
 * V2 统一硬风控否决（仅做用户限制与极端资金费否决，无软打分、无规则替代裁决）
 */
export function evaluateSkillHardVeto(
  features: SkillDecisionFeatures,
  limits: SkillUserLimits,
): RuleVerdict {
  const vetoReasons: string[] = [];
  if (limits.allowedCoins) {
    const coinRaw = features.signal.coin;
    const coinUpper = coinRaw.toUpperCase();
    if (!limits.allowedCoins.has(coinRaw) && !limits.allowedCoins.has(coinUpper)) {
      vetoReasons.push(`币种 ${coinRaw} 不在可交易列表内`);
    }
  }
  if (limits.whaleStatus === 'demoted' || limits.whaleStatus === 'eliminated') {
    vetoReasons.push(`锦鲤状态为 ${limits.whaleStatus}`);
  }
  const funding = features.marketV2.funding;
  if (funding !== null && funding.absHourlyRate >= EXTREME_FUNDING_ABS) {
    vetoReasons.push(`资金费率达到极端水平 (${(funding.hourlyRate * 100).toFixed(4)}%)`);
  }
  return { hardVeto: vetoReasons.length > 0, vetoReasons };
}

/**
 * V2 模型调用（实盘与回测共用）：
 * - 彻底无毫秒级延迟限制，仅保留 60s 防挂死兜底（MODEL_HANG_GUARD_MS）；
 * - 完整提取并保存 ChoiceAnswer.probabilities、ScoreAnswer.score、noul 及原始 rawResponse JSON；
 * - 无 key / 报错 / 解析失败 / 防挂死一律返回不可用，由 combineSkillDecision 保守 skip (0%)。
 */
export async function evaluateWithSkillModel(
  api: DecisionsApi | null,
  assembled: {
    input: string;
    questions?: Decisions.CreateDecisionRequest['questions'];
    questionsSchemaVersion?: string;
  },
  options: {
    hangGuardMs?: number;
    redactApiKey?: string | null;
    modelName?: string;
  } = {},
): Promise<SkillModelVerdict> {
  const startedAt = performance.now();
  const hangGuardMs = options.hangGuardMs ?? MODEL_HANG_GUARD_MS;
  const model = options.modelName ?? MODEL_NAME;
  const questions = assembled.questions ?? SKILL_DECISION_QUESTIONS;
  const questionsSchemaVersion = assembled.questionsSchemaVersion ?? SKILL_QUESTIONS_SCHEMA_VERSION;

  const unavailable = (
    status: Exclude<ModelStatus, 'ok'>,
    detail: string,
    rawAnswers: Record<string, unknown> | null = null,
    rawResponse: Record<string, unknown> | null = null,
  ): SkillModelVerdict => ({
    status,
    model,
    questionsSchemaVersion,
    followEdgeProb: null,
    trapRiskProb: null,
    expectedRrScore: null,
    positionTierChoice: null,
    positionTierProbabilities: null,
    positionExpectedMultiplier: null,
    riskSeverityContinuous: null,
    riskScore1To5: null,
    errorMessage: `${MODEL_UNAVAILABLE_PREFIX}：${redactSecrets(detail, options.redactApiKey)}`,
    latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    rawAnswers,
    rawResponse,
    rawAnswersJson: rawAnswers ? safeJsonStringify(rawAnswers, '{}') : '{}',
    rawResponseJson: rawResponse ? safeJsonStringify(rawResponse, '') : '',
  });

  if (!api) return unavailable('no_api_key', '未配置 GEMINI_API_KEY');

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const call = (async () => {
    try {
      const req: Decisions.CreateDecisionRequest & { api_version?: string } = {
        model,
        api_version: 'v1beta',
        input: assembled.input,
        questions,
      };
      const resp = await api.create(req, { fetch_options: { signal: controller.signal } });
      return { ok: true as const, resp };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  })();

  const guard = new Promise<'HANG_GUARD'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('HANG_GUARD');
    }, hangGuardMs);
  });

  const result = await Promise.race([call, guard]);
  clearTimeout(timer);

  if (result === 'HANG_GUARD') {
    return unavailable('hang_guard', `连接超过 ${hangGuardMs}ms 防挂死兜底仍无响应`);
  }
  if (!result.ok) {
    return unavailable('error', `SDK 调用失败: ${result.error}`);
  }

  const rawResponse = (result.resp ?? null) as unknown as Record<string, unknown> | null;
  const rawAnswers = (result.resp?.answers ?? null) as Record<string, unknown> | null;
  const rawResponseJson = rawResponse ? safeJsonStringify(rawResponse, '{}') : '{}';
  const rawAnswersJson = rawAnswers ? safeJsonStringify(rawAnswers, '{}') : '{}';

  try {
    const parsed = parseSkillModelAnswers(rawAnswers);
    return {
      status: 'ok',
      model,
      questionsSchemaVersion,
      ...parsed,
      errorMessage: null,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      rawAnswers,
      rawResponse,
      rawAnswersJson,
      rawResponseJson,
    };
  } catch (err) {
    return unavailable(
      'parse_error',
      `响应解析失败: ${err instanceof Error ? err.message : String(err)}`,
      rawAnswers,
      rawResponse,
    );
  }
}

/**
 * V2 确定性合成器（对齐 DECISION_BOT_V2_SKILLS_DESIGN 第 5.3 节）：
 * - Step 1: 三档双门槛风险门控（follow_edge / trap_risk / risk_severity）
 * - Step 2: 连续概率期望融合 + 6 档清晰量化（0 / 0.25 / 0.5 / 0.75 / 1.0 / 1.25）
 * - Step 3: 1.25x 四重确定性安全护栏（conservative 恒封顶 1.0x、绝不突破用户上限、马丁/高严重度事件/高敞口/防守红牌禁放大）
 * - Step 4: 组合级硬封顶（单日熔断、同标的/同方向高敞口）
 * - 模型不可用一律保守 skip (0%)；全链路 action 严格为 'follow' | 'reduce' | 'skip'。
 */
export function combineSkillDecision(
  ruleResult: RuleVerdict,
  modelVerdict: SkillModelVerdict,
  features: SkillDecisionFeatures,
  limits: SkillUserLimits,
  opts?: {
    matchedSkillIds?: readonly string[];
    skillsForFallbackMatch?: readonly SkillDefinition[];
  },
): SkillCombinedDecision {
  const gate = SKILL_RISK_GATE_PARAMS[limits.riskPreference];

  if (ruleResult.hardVeto) {
    return {
      action: 'skip',
      sizeMultiplier: 0,
      isBoosted: false,
      basis: 'hard_veto',
      rawExpectedMultiplier: null,
      netConvictionScore: null,
      boostBlockedReasons: [],
      portfolioCapApplied: null,
      gate,
    };
  }

  if (!isSkillModelUsable(modelVerdict)) {
    return {
      action: 'skip',
      sizeMultiplier: 0,
      isBoosted: false,
      basis: 'model_unavailable',
      rawExpectedMultiplier: null,
      netConvictionScore: null,
      boostBlockedReasons: [],
      portfolioCapApplied: null,
      gate,
    };
  }

  const pEdge = modelVerdict.followEdgeProb!;
  const pTrap = modelVerdict.trapRiskProb!;
  const sRr = modelVerdict.expectedRrScore!;
  const mProb = modelVerdict.positionExpectedMultiplier!;
  const rSev = modelVerdict.riskSeverityContinuous!;

  // Step 1: 三档双门槛风险门控
  if (pEdge < gate.minEdgeProb || pTrap > gate.maxTrapProb || rSev > gate.maxRiskScore) {
    return {
      action: 'skip',
      sizeMultiplier: 0,
      isBoosted: false,
      basis: 'model_below_threshold',
      rawExpectedMultiplier: round(mProb, 4),
      netConvictionScore: round(
        SKILL_SIZING_FORMULA_PARAMS.wEdge * pEdge +
          SKILL_SIZING_FORMULA_PARAMS.wTrap * (1 - pTrap) +
          SKILL_SIZING_FORMULA_PARAMS.wRr * (sRr / 4),
        4,
      ),
      boostBlockedReasons: [],
      portfolioCapApplied: null,
      gate,
    };
  }

  // Step 2: 连续概率期望融合与 6 档量化
  const C =
    SKILL_SIZING_FORMULA_PARAMS.wEdge * pEdge +
    SKILL_SIZING_FORMULA_PARAMS.wTrap * (1 - pTrap) +
    SKILL_SIZING_FORMULA_PARAMS.wRr * (sRr / 4);
  const normConv = clamp((C - gate.convLow) / Math.max(1e-6, gate.convHigh - gate.convLow), 0, 1);
  const mRaw =
    SKILL_SIZING_FORMULA_PARAMS.wProb * mProb + SKILL_SIZING_FORMULA_PARAMS.wConv * (1.25 * normConv);

  const { skipMax, quarterMax, halfMax, threeQuarterMax, fullMax } =
    SKILL_SIZING_FORMULA_PARAMS.quantCuts;

  let mult: number;
  if (mRaw < skipMax) mult = 0;
  else if (mRaw < quarterMax) mult = 0.25;
  else if (mRaw < halfMax) mult = 0.5;
  else if (mRaw < threeQuarterMax) mult = 0.75;
  else if (mRaw < fullMax) mult = 1.0;
  else mult = 1.25;

  // Step 3: 1.25x 高确信放大 4 重确定性安全护栏
  const boostBlockedReasons: string[] = [];
  const effectiveUserCap = Math.min(
    gate.maxBoostCap,
    features.portfolio.userMaxAllowedMultiplier,
    limits.maxAllowedMultiplier !== undefined && limits.maxAllowedMultiplier !== null
      ? limits.maxAllowedMultiplier
      : 1.25,
  );

  if (mult > 1.0) {
    // 护栏 1：用户授权 & conservative 恒封顶 1.0x & 绝不突破用户上限
    if (limits.riskPreference === 'conservative') {
      boostBlockedReasons.push('conservative 风险档位恒封顶 1.0x');
    }
    if (effectiveUserCap < 1.25) {
      boostBlockedReasons.push(`用户策略最高允许倍数 ${effectiveUserCap.toFixed(2)}x < 1.25x`);
    }

    // 护栏 2：零防守红牌（6 大防守 Skill + 物理特征深度防线：马丁 / 高严重度事件 / 高敞口 / 同向拥挤 / HIP-3）
    const activeMatchedIds =
      opts?.matchedSkillIds ??
      limits.matchedSkillIds ??
      matchDecisionSkills(features, opts?.skillsForFallbackMatch).matchedSkillIds;

    const triggeredDefSkills = activeMatchedIds.filter((id) =>
      DEFENSIVE_RED_CARD_SKILL_IDS.has(id),
    );
    if (triggeredDefSkills.length > 0) {
      boostBlockedReasons.push(`命中防守红牌 Skill: ${triggeredDefSkills.join(', ')}`);
    }
    if (features.behavior.intentType === 'losing_martingale_add') {
      boostBlockedReasons.push('马丁浮亏加仓禁止 1.25x 放大');
    }
    if (
      (features.intelV2.macroRiskLevel6h ?? 0) >= 3 ||
      (features.intelV2.assetOrSectorShock6h ?? 0) >= 3 ||
      features.intelV2.eventDirectionalBias === 'headwind'
    ) {
      boostBlockedReasons.push('高严重度宏观/行业事件或逆风冲击禁止 1.25x 放大');
    }
    if (
      features.portfolio.sameDirectionExposurePct >= 0.4 ||
      features.portfolio.sameAssetExistingExposurePct >= 0.15 ||
      features.portfolio.totalMarginUtilizationPct >= 0.65 ||
      features.portfolio.distanceToDailyCircuitBreakerPct <= 0.35
    ) {
      boostBlockedReasons.push('组合高敞口或临近熔断禁止 1.25x 放大');
    }
    if (features.marketV2.funding?.crowdingSide === 'crowded_with_signal') {
      boostBlockedReasons.push('同向资金费极端拥挤禁止 1.25x 放大');
    }
    if (features.signal.assetClass === 'HIP-3') {
      boostBlockedReasons.push('HIP-3 低流动性资产禁止 1.25x 放大');
    }

    // 护栏 3：三维度高阈值交叉确认
    if (
      pEdge < SKILL_SIZING_FORMULA_PARAMS.boostMinEdgeProb ||
      pTrap > SKILL_SIZING_FORMULA_PARAMS.boostMaxTrapProb ||
      sRr < SKILL_SIZING_FORMULA_PARAMS.boostMinRrScore
    ) {
      boostBlockedReasons.push(
        `未达三维度高确信门槛 (pEdge=${pEdge.toFixed(2)}>=0.78, pTrap=${pTrap.toFixed(2)}<=0.18, sRr=${sRr.toFixed(2)}>=2.80)`,
      );
    }

    if (boostBlockedReasons.length > 0) {
      mult = 1.0;
    }
  }

  // 护栏 4：绝不突破用户最高允许倍数上限
  if (mult > effectiveUserCap) {
    mult = Math.max(0, round(effectiveUserCap, 4));
  }

  // Step 4: 组合级确定性封顶护栏
  let portfolioCapApplied: string | null = null;
  let circuitBreakerTriggered = false;
  if (features.portfolio.distanceToDailyCircuitBreakerPct <= 0) {
    mult = 0;
    circuitBreakerTriggered = true;
    portfolioCapApplied = 'daily_circuit_breaker_0x';
  } else if (
    features.portfolio.distanceToDailyCircuitBreakerPct <= 0.2 ||
    features.portfolio.sameAssetExistingExposurePct >= 0.25
  ) {
    if (mult > 0.25) {
      mult = 0.25;
      portfolioCapApplied =
        features.portfolio.distanceToDailyCircuitBreakerPct <= 0.2
          ? 'near_circuit_breaker_cap_0.25x'
          : 'same_asset_exposure_cap_0.25x';
    }
  } else if (features.portfolio.sameDirectionExposurePct >= 0.5) {
    if (mult > 0.5) {
      mult = 0.5;
      portfolioCapApplied = 'same_direction_exposure_cap_0.50x';
    }
  }

  const finalMult = round(Math.max(0, Math.min(1.25, mult)), 4);

  if (finalMult <= 0) {
    return {
      action: 'skip',
      sizeMultiplier: 0,
      isBoosted: false,
      basis: circuitBreakerTriggered ? 'hard_veto' : 'model_below_threshold',
      rawExpectedMultiplier: round(mRaw, 4),
      netConvictionScore: round(C, 4),
      boostBlockedReasons,
      portfolioCapApplied,
      gate,
    };
  }

  if (finalMult < 1) {
    return {
      action: 'reduce',
      sizeMultiplier: finalMult,
      isBoosted: false,
      basis: 'model',
      rawExpectedMultiplier: round(mRaw, 4),
      netConvictionScore: round(C, 4),
      boostBlockedReasons,
      portfolioCapApplied,
      gate,
    };
  }

  const isBoosted = finalMult > 1.0;
  return {
    action: 'follow',
    sizeMultiplier: finalMult,
    isBoosted,
    basis: isBoosted ? 'model_conviction_boost' : 'model',
    rawExpectedMultiplier: round(mRaw, 4),
    netConvictionScore: round(C, 4),
    boostBlockedReasons,
    portfolioCapApplied,
    gate,
  };
}
