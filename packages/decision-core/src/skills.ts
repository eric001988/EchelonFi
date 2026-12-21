import type { DecisionFeaturesV2 } from './features-v2.js';

/** 8 枚举 Skill 分类（与 PG decision.prompt_skills.category 一一对齐） */
export type SkillCategory =
  | 'trend'
  | 'regime_filter'
  | 'anti_martingale'
  | 'crowding'
  | 'macro_news'
  | 'koi_state'
  | 'portfolio_risk'
  | 'sizing';

/** 纯零前视 JSON DSL 比较操作符 */
export type TriggerOp = 'eq' | 'neq' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' | 'is_not_null';

export interface TriggerCondition {
  field: string;
  op: TriggerOp;
  value?: unknown;
}

export type TriggerExpr =
  | TriggerCondition
  | { all: readonly TriggerExpr[] }
  | { any: readonly TriggerExpr[] };

/** 版本化决策 Skill 模板契约（与 PG decision.prompt_skills 严格对齐） */
export interface SkillDefinition {
  skillId: string;
  version: string;
  name: string;
  category: SkillCategory;
  /** 数值越小优先级越高（与 PG idx_prompt_skills_status_priority ASC 一致） */
  priority: number;
  incompatibleSkills: readonly string[];
  triggerDsl: TriggerExpr;
  promptBlockEn: string;
  counterExamplesEn: string;
  maxTokens: number;
}

export interface SuppressedSkill {
  skillId: string;
  version: string;
  reason: 'incompatible' | 'cap_exceeded';
  bySkillId?: string;
}

export interface SkillMatchResult {
  matched: SkillDefinition[];
  matchedSkillIds: string[];
  skillVersions: string[];
  suppressedSkills: SuppressedSkill[];
}

export const DEFAULT_SKILL_SEED_VERSION = 'v2.0.0';
export const DEFAULT_MAX_MATCHED_SKILLS = 3;

/** 6 大防守红牌 Skill（与 V3 arena-fusion 硬红牌口径对齐；命中任一即禁止 1.25x 高确信放大） */
export const DEFENSIVE_RED_CARD_SKILL_IDS: ReadonlySet<string> = new Set([
  'martingale-knife-guard',
  'news-macro-shock',
  'portfolio-concentration-guard',
  'chop-whipsaw-filter',
  'koi-cold-streak-brake',
  'funding-crowded-squeeze',
]);

/** 允许在 Trigger DSL 中引用的零前视特征字段白名单（严禁访问原型链或未授权路径） */
export const ALLOWED_TRIGGER_DSL_FIELDS: ReadonlySet<string> = new Set([
  // signal
  'signal.assetClass',
  'signal.side',
  'signal.action',
  'signal.whaleLeverage',
  // koiV2
  'koiV2.lookbackDays',
  'koiV2.fillsTruncated',
  'koiV2.tierPit',
  'koiV2.styleTagPit',
  'koiV2.currentRegimeBucket1h',
  'koiV2.overall.rtCount',
  'koiV2.overall.sampleSufficient',
  'koiV2.overall.tradesPerDay',
  'koiV2.overall.medianHoldMin',
  'koiV2.overall.winRate',
  'koiV2.overall.netProfitFactor',
  'koiV2.overall.payoffRatio',
  'koiV2.byAssetClass.rtCount',
  'koiV2.byAssetClass.sampleSufficient',
  'koiV2.byAssetClass.winRate',
  'koiV2.byAssetClass.netProfitFactor',
  'koiV2.byAssetClass.payoffRatio',
  'koiV2.byDirection.rtCount',
  'koiV2.byDirection.sampleSufficient',
  'koiV2.byDirection.winRate',
  'koiV2.byDirection.netProfitFactor',
  'koiV2.byDirection.payoffRatio',
  'koiV2.byRegime.rtCount',
  'koiV2.byRegime.sampleSufficient',
  'koiV2.byRegime.winRate',
  'koiV2.byRegime.netProfitFactor',
  'koiV2.byRegime.payoffRatio',
  'koiV2.recentForm.streak',
  'koiV2.recentForm.drawdownFromPeak30dPct',
  'koiV2.accountUnrealizedPnlRatio',
  // behavior
  'behavior.intentType',
  'behavior.avgEntrySource',
  'behavior.unrealizedPnlAtSignalPct',
  'behavior.adverseMoveAtr1h',
  'behavior.pyramidAddCount',
  'behavior.positionScaleRatio',
  'behavior.chaseExtensionAtr1h',
  'behavior.relSizeToMedian',
  'behavior.relSizePctRank30d',
  // marketV2
  'marketV2.mtfAlignment',
  'marketV2.tf15m.retShort',
  'marketV2.tf15m.emaSlopeBps',
  'marketV2.tf15m.adx14',
  'marketV2.tf15m.atrPct',
  'marketV2.tf15m.direction',
  'marketV2.tf1h.retShort',
  'marketV2.tf1h.emaSlopeBps',
  'marketV2.tf1h.adx14',
  'marketV2.tf1h.atrPct',
  'marketV2.tf1h.direction',
  'marketV2.tf4h.retShort',
  'marketV2.tf4h.emaSlopeBps',
  'marketV2.tf4h.adx14',
  'marketV2.tf4h.atrPct',
  'marketV2.tf4h.direction',
  'marketV2.relativeStrengthVsBtc.rs4hPct',
  'marketV2.relativeStrengthVsBtc.rs24hPct',
  'marketV2.relativeStrengthVsBtc.isBenchmark',
  'marketV2.volatility.vol1hPctRank7d',
  'marketV2.volatility.bbWidthPctRank7d',
  'marketV2.volatility.volRegime',
  'marketV2.funding.hourlyRate',
  'marketV2.funding.absHourlyRate',
  'marketV2.funding.annualizedPct',
  'marketV2.funding.pctRank7d',
  'marketV2.funding.delta8h',
  'marketV2.funding.crowdingSide',
  'marketV2.structure.posInRange24h',
  'marketV2.structure.posInRange7d',
  'marketV2.structure.breakoutState',
  // intelV2
  'intelV2.mediaCoverageMode',
  'intelV2.macroRiskLevel6h',
  'intelV2.assetOrSectorShock6h',
  'intelV2.dominantEventCategory6h',
  'intelV2.sentiment6h',
  'intelV2.sentiment24h',
  'intelV2.sentimentShift',
  'intelV2.newsVolumeZScore6h',
  'intelV2.eventDirectionalBias',
  'intelV2.fearGreedBucket.bucketLow',
  'intelV2.fearGreedBucket.bucketHigh',
  'intelV2.fearGreedBucket.classification',
  'intelV2.fearGreedBucket.change24hDirection',
  // portfolio
  'portfolio.totalMarginUtilizationPct',
  'portfolio.sameDirectionExposurePct',
  'portfolio.sameAssetExistingExposurePct',
  'portfolio.openPositionsCount',
  'portfolio.dailyPnlPct',
  'portfolio.distanceToDailyCircuitBreakerPct',
  'portfolio.userMaxAllowedMultiplier',
]);

const VALID_OPS: ReadonlySet<string> = new Set<TriggerOp>([
  'eq',
  'neq',
  'in',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_not_null',
]);

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** 校验 Trigger DSL AST 是否仅包含合法操作符与白名单零前视字段 */
export function validateTriggerDsl(expr: unknown, depth = 0): string[] {
  const errors: string[] = [];
  if (depth > 8) {
    return ['triggerDsl 嵌套深度超过最大允许层数 (8)'];
  }
  if (!expr || typeof expr !== 'object' || Array.isArray(expr)) {
    return ['triggerDsl 节点必须为非空对象'];
  }
  const node = expr as Record<string, unknown>;
  if ('all' in node) {
    if (!Array.isArray(node.all) || node.all.length === 0) {
      errors.push('all 子句必须为非空数组');
    } else {
      for (const child of node.all) errors.push(...validateTriggerDsl(child, depth + 1));
    }
    return errors;
  }
  if ('any' in node) {
    if (!Array.isArray(node.any) || node.any.length === 0) {
      errors.push('any 子句必须为非空数组');
    } else {
      for (const child of node.any) errors.push(...validateTriggerDsl(child, depth + 1));
    }
    return errors;
  }
  if (typeof node.field !== 'string' || !ALLOWED_TRIGGER_DSL_FIELDS.has(node.field)) {
    errors.push(`非法或未在白名单内的特征字段: ${String(node.field)}`);
  }
  if (typeof node.op !== 'string' || !VALID_OPS.has(node.op)) {
    errors.push(`不支持的比较操作符: ${String(node.op)}`);
  }
  if (node.op === 'in' && !Array.isArray(node.value)) {
    errors.push(`操作符 in 的 value 必须为数组 (field=${String(node.field)})`);
  }
  return errors;
}

function readFeaturePath(features: DecisionFeaturesV2, fieldPath: string): unknown {
  if (!ALLOWED_TRIGGER_DSL_FIELDS.has(fieldPath)) return undefined;
  const parts = fieldPath.split('.');
  let cur: unknown = features;
  for (const part of parts) {
    if (FORBIDDEN_PATH_SEGMENTS.has(part)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * 纯函数求值零前视 Trigger DSL：
 * 遵循规范 3.1 节防误触发铁律：若目标字段为 null/undefined，除 `eq: null` 外一律返回 false！
 */
export function evaluateTriggerDsl(expr: TriggerExpr, features: DecisionFeaturesV2): boolean {
  if ('all' in expr) {
    return expr.all.length > 0 && expr.all.every((child) => evaluateTriggerDsl(child, features));
  }
  if ('any' in expr) {
    return expr.any.some((child) => evaluateTriggerDsl(child, features));
  }

  const actual = readFeaturePath(features, expr.field);

  if (actual === null || actual === undefined) {
    return expr.op === 'eq' && expr.value === null;
  }

  switch (expr.op) {
    case 'is_not_null':
      return true;
    case 'eq':
      return actual === expr.value;
    case 'neq':
      return actual !== expr.value;
    case 'in':
      return Array.isArray(expr.value) && expr.value.includes(actual);
    case 'gt':
      return typeof actual === 'number' && typeof expr.value === 'number' && actual > expr.value;
    case 'gte':
      return typeof actual === 'number' && typeof expr.value === 'number' && actual >= expr.value;
    case 'lt':
      return typeof actual === 'number' && typeof expr.value === 'number' && actual < expr.value;
    case 'lte':
      return typeof actual === 'number' && typeof expr.value === 'number' && actual <= expr.value;
    default:
      return false;
  }
}

/**
 * 首批 8 套正交版本化核心决策 Skill 模板库（v2.0.0，严格对齐 DECISION_BOT_V2_SKILLS_DESIGN 第 3.2 节）。
 * 全部英文 Prompt Block 与反例警戒线严格 100% 匿名化。
 */
export const DEFAULT_DECISION_SKILLS_V2: readonly SkillDefinition[] = [
  {
    skillId: 'martingale-knife-guard',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '马丁摊平与逆势接飞刀拦截器',
    category: 'anti_martingale',
    priority: 10,
    incompatibleSkills: ['high-conviction-sizing', 'trend-resonance'],
    maxTokens: 150,
    triggerDsl: {
      any: [
        { field: 'behavior.intentType', op: 'eq', value: 'losing_martingale_add' },
        {
          all: [
            { field: 'behavior.pyramidAddCount', op: 'gte', value: 2 },
            { field: 'behavior.unrealizedPnlAtSignalPct', op: 'lt', value: 0 },
          ],
        },
        {
          all: [
            { field: 'behavior.chaseExtensionAtr1h', op: 'lte', value: -2.2 },
            { field: 'marketV2.mtfAlignment', op: 'eq', value: 'counter_htf_trend' },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: martingale-knife-guard]',
      'The trader is averaging down into an underwater position or catching a falling knife against higher-timeframe momentum. Copy-followers carry tight stop-losses (typically 5-10%) and CANNOT survive a whale deep-pocket martingale recovery.',
      '- Assign HIGH trap_risk (>0.75) and prefer 0% (skip) if ExistingPosUPnL <= -2%, AddIndex >= #2 while underwater, or PosExpansion >= 1.5x on a losing leg.',
      '- Even a high historical win rate does NOT excuse underwater averaging down (it often masks disposition-effect bag-holding).',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT over-trigger when Intent is INITIAL_OPEN (not an add) by a mean_reversion_swing trader with proven same-side/same-regime NetPF >= 1.5 near 7d S/R and calm volatility (volRegime != shock) — in that edge case, consider 25% probe instead of blind 0%.',
  },
  {
    skillId: 'news-macro-shock',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '宏观与行业突发事件风控器',
    category: 'macro_news',
    priority: 20,
    incompatibleSkills: ['high-conviction-sizing'],
    maxTokens: 150,
    triggerDsl: {
      all: [
        { field: 'intelV2.mediaCoverageMode', op: 'neq', value: 'unavailable' },
        {
          any: [
            { field: 'intelV2.macroRiskLevel6h', op: 'gte', value: 3 },
            { field: 'intelV2.assetOrSectorShock6h', op: 'gte', value: 3 },
            { field: 'intelV2.newsVolumeZScore6h', op: 'gte', value: 2.5 },
            { field: 'intelV2.eventDirectionalBias', op: 'eq', value: 'headwind' },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: news-macro-shock]',
      'Elevated anonymized macro or sector-level shock detected within the past 6h (e.g., hack, depeg, regulatory enforcement, liquidation cascade, or macro rate/CPI shock). Execution slippage and two-way stop-hunt wicks expand drastically for delayed copy-followers.',
      '- If Shock >= 3/4 AND IntelBiasForSignal is HEADWIND or TWO_WAY_SHOCK, raise trap_risk sharply and restrict allocation to 0% (skip) or at most 25%.',
      '- If DominantEvent6h is exchange_or_protocol_hack or stablecoin_depeg on LONG entries, treat as severe tail-risk (risk_severity >= 4) unless strong reversal confirmation exists.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT reflexively block a SHORT trend-aligned entry (MTF_Alignment = strong_aligned, IntelBiasForSignal = tailwind) during a negative macro/liquidation cascade if ChaseExtension < +2.0 ATR and Funding is NOT severely crowded short — riding a validated bearish cascade can be positive-EV with reduced 50%-75% size.',
  },
  {
    skillId: 'portfolio-concentration-guard',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '组合级同向防撞车与熔断保护器',
    category: 'portfolio_risk',
    priority: 30,
    incompatibleSkills: ['high-conviction-sizing'],
    maxTokens: 140,
    triggerDsl: {
      any: [
        { field: 'portfolio.sameDirectionExposurePct', op: 'gte', value: 0.4 },
        { field: 'portfolio.sameAssetExistingExposurePct', op: 'gte', value: 0.15 },
        { field: 'portfolio.totalMarginUtilizationPct', op: 'gte', value: 0.65 },
        { field: 'portfolio.distanceToDailyCircuitBreakerPct', op: 'lte', value: 0.35 },
      ],
    },
    promptBlockEn: [
      '[SKILL: portfolio-concentration-guard]',
      'The follower portfolio already carries heavy correlated directional exposure, overlapping exposure on the same asset, high margin utilization, or low remaining headroom before daily circuit-breaker. Multiple whales entering the same direction creates hidden correlation blow-up risk.',
      '- Strictly cap sizing: prefer 0% or 25% when SameAssetSameDir >= 15% or CircuitBreakerHeadroom <= 25%.',
      '- Only allow 50% if this signal is a superior A+/S-grade trend setup that clearly beats marginal risk. NEVER recommend 100% or 125%.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT treat an opposite-direction hedge trade (SameDirExposure low even though MarginUsed is moderately high) as directional crowding; judge marginal portfolio risk, not raw position count alone.',
  },
  {
    skillId: 'chop-whipsaw-filter',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '低 ADX 震荡绞肉机过滤器',
    category: 'regime_filter',
    priority: 40,
    incompatibleSkills: ['trend-resonance', 'high-conviction-sizing'],
    maxTokens: 150,
    triggerDsl: {
      any: [
        { field: 'marketV2.mtfAlignment', op: 'eq', value: 'chop_divergent' },
        {
          all: [
            { field: 'marketV2.tf1h.adx14', op: 'lt', value: 18 },
            { field: 'marketV2.tf4h.adx14', op: 'lt', value: 18 },
          ],
        },
        {
          all: [
            { field: 'marketV2.structure.breakoutState', op: 'eq', value: 'mid_range_no_edge' },
            { field: 'marketV2.volatility.volRegime', op: 'eq', value: 'normal' },
            { field: 'marketV2.tf1h.adx14', op: 'lt', value: 22 },
            { field: 'marketV2.mtfAlignment', op: 'neq', value: 'strong_aligned' },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: chop-whipsaw-filter]',
      'Market structure is range-bound / whipsaw (low ADX across 1h & 4h or conflicting timeframes, mid-range entry). CRITICAL CORRECTION: Calm low-volatility chop is NOT safe for copy-trading — after 15s delay, taker+builder fees (~19bps round-trip) and slippage, directionless chop produces persistent negative expectancy.',
      '- Raise trap_risk for mid-range entries (RangePos 0.30-0.70) and default to 0% (skip) or 25% unless the trader has proven positive Same Regime(chop) NetPF >= 1.6 with >= 5 RTs.',
      '- Penalize high-frequency traders (TradesPerDay > 4) inside chop as fee-churn.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT skip a clean volatility-compression breakout (VolState = SQUEEZE + FRESH_BREAKOUT_WITH_SIGNAL + 15m momentum aligned) merely because lagging 4h ADX is still < 18 — compression breakouts are early trend initiations, allow 50%-75%.',
  },
  {
    skillId: 'funding-crowded-squeeze',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '资金费率拥挤度与挤仓评估器',
    category: 'crowding',
    priority: 50,
    incompatibleSkills: [],
    maxTokens: 145,
    triggerDsl: {
      any: [
        {
          field: 'marketV2.funding.crowdingSide',
          op: 'in',
          value: ['crowded_with_signal', 'crowded_against_signal'],
        },
        {
          all: [
            { field: 'marketV2.funding.absHourlyRate', op: 'gte', value: 0.0002 },
            {
              any: [
                { field: 'marketV2.funding.pctRank7d', op: 'gte', value: 90 },
                { field: 'marketV2.funding.pctRank7d', op: 'lte', value: 10 },
              ],
            },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: funding-crowded-squeeze]',
      'Funding rate is at a 7-day extreme. Evaluate asymmetric squeeze dynamics:',
      '- Crowded WITH signal (CROWDED_WITH_SIGNAL): Entry joins an over-leveraged herd paying heavy carry; if combined with ChaseExtension >= +1.8 ATR or into_adverse_sr, squeeze/flush risk is acute — raise trap_risk, reduce to 0%-25%.',
      '- Crowded AGAINST signal (CROWDED_AGAINST_SIGNAL): Follower gets PAID positive carry and has forced-liquidation squeeze fuel IF higher-timeframe momentum confirms the signal direction; treat as constructive tailwind (not a risk penalty).',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT blindly short simply because funding is high (CROWDED_AGAINST_SIGNAL) when MTF_Alignment = counter_htf_trend in a parabolic uptrend — early top-picking gets liquidated before funding mean-reverts.',
  },
  {
    skillId: 'koi-cold-streak-brake',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '锦鲤状态失调与错配刹车器',
    category: 'koi_state',
    priority: 60,
    incompatibleSkills: ['high-conviction-sizing'],
    maxTokens: 145,
    triggerDsl: {
      any: [
        { field: 'koiV2.recentForm.streak', op: 'lte', value: -3 },
        { field: 'koiV2.recentForm.drawdownFromPeak30dPct', op: 'lte', value: -0.15 },
        { field: 'koiV2.accountUnrealizedPnlRatio', op: 'lte', value: -0.15 },
        {
          all: [
            { field: 'koiV2.byAssetClass.rtCount', op: 'gte', value: 4 },
            { field: 'koiV2.byAssetClass.netProfitFactor', op: 'lt', value: 0.85 },
          ],
        },
        {
          all: [
            { field: 'koiV2.byDirection.rtCount', op: 'gte', value: 4 },
            { field: 'koiV2.byDirection.netProfitFactor', op: 'lt', value: 0.85 },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: koi-cold-streak-brake]',
      'Trader shows acute regime mismatch, tilt/cold-streak (Streak <= -3), deep 30d drawdown, heavy hidden account underwater PnL, or poor historical expectancy on THIS specific asset-class/direction slice.',
      '- Watch especially for tilt sizing (RelSize >= 1.8x right after a losing streak): strongly suspect revenge trading and assign 0% (skip).',
      '- If specialized slice NetPF < 0.85 with >= 4 RTs, discount the trader overall tier and step down to 0%-25% until form recovers.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT permanently blacklist a proven trend-follower (30d NetPF >= 1.8, Payoff >= 2.0) solely for 3 small stop-outs (Recent30dDD > -6%, RelSize <= 1.2x) when entering a textbook strong_aligned breakout — trend systems naturally take small probe losses before catching a big wave; reduce to 50% instead of hard 0%.',
  },
  {
    skillId: 'trend-resonance',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '多周期顺势共振与主浪护航器',
    category: 'trend',
    priority: 70,
    incompatibleSkills: ['chop-whipsaw-filter', 'martingale-knife-guard'],
    maxTokens: 155,
    triggerDsl: {
      all: [
        {
          field: 'marketV2.mtfAlignment',
          op: 'in',
          value: ['strong_aligned', 'pullback_in_htf_trend'],
        },
        {
          field: 'behavior.intentType',
          op: 'in',
          value: ['initial_open', 'winning_pyramid_add', 'breakeven_scale_add'],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: trend-resonance]',
      'Validated higher-timeframe trend alignment (strong_aligned or pullback_in_htf_trend) with constructive entry intent (initial open or winning pyramid add). CRITICAL CORRECTION: Do NOT penalize elevated trend volatility (EXPANSION / active downtrend shorting) as high risk — sustained directional waves on both LONG and SHORT sides are the primary source of fat-tail copy-trading alpha.',
      '- Reward pullback_in_htf_trend with modest ChaseExtension (-0.5 to +1.2 ATR) and aligned RelStrengthVsBenchmark (outperforming on longs, underperforming on shorts).',
      '- Prefer 75%-100% allocation (and expected_rr_bucket >= 3) when no severe counter-signals exist; do NOT lazily default to 50%.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT give full size if ChaseExtension >= +2.3 ATR (late vertical climax chase where a routine pullback hits the follower 8% stop) OR Funding = CROWDED_WITH_SIGNAL at extreme — trim to 50% (or 25% if both occur).',
  },
  {
    skillId: 'high-conviction-sizing',
    version: DEFAULT_SKILL_SEED_VERSION,
    name: '高确信顺势增仓评估器',
    category: 'sizing',
    priority: 80,
    incompatibleSkills: [
      'martingale-knife-guard',
      'news-macro-shock',
      'portfolio-concentration-guard',
      'chop-whipsaw-filter',
      'koi-cold-streak-brake',
    ],
    maxTokens: 150,
    triggerDsl: {
      all: [
        { field: 'portfolio.userMaxAllowedMultiplier', op: 'gt', value: 1.0 },
        { field: 'signal.assetClass', op: 'neq', value: 'HIP-3' },
        {
          field: 'marketV2.mtfAlignment',
          op: 'in',
          value: ['strong_aligned', 'pullback_in_htf_trend'],
        },
        {
          field: 'behavior.intentType',
          op: 'in',
          value: ['initial_open', 'winning_pyramid_add'],
        },
        { field: 'behavior.chaseExtensionAtr1h', op: 'lte', value: 1.6 },
        { field: 'behavior.chaseExtensionAtr1h', op: 'gte', value: -0.8 },
        { field: 'marketV2.funding.crowdingSide', op: 'neq', value: 'crowded_with_signal' },
        {
          any: [
            { field: 'intelV2.mediaCoverageMode', op: 'eq', value: 'unavailable' },
            {
              all: [
                { field: 'intelV2.macroRiskLevel6h', op: 'lt', value: 3 },
                { field: 'intelV2.assetOrSectorShock6h', op: 'lt', value: 3 },
                { field: 'intelV2.eventDirectionalBias', op: 'neq', value: 'headwind' },
              ],
            },
          ],
        },
        { field: 'koiV2.overall.rtCount', op: 'gte', value: 6 },
        { field: 'koiV2.overall.netProfitFactor', op: 'gte', value: 1.5 },
        { field: 'koiV2.recentForm.streak', op: 'gte', value: 0 },
      ],
    },
    promptBlockEn: [
      '[SKILL: high-conviction-sizing]',
      'All defensive guardrails are clear, portfolio risk budget is ample, trader track record is proven (NetPF >= 1.5, non-negative streak), and entry is clean higher-timeframe trend alignment without chasing.',
      '- You are explicitly authorized to evaluate the 125% conviction-boost tier (subject to follower hard margin caps) ONLY when all three hold: (1) specialized slice (Same AssetClass or Same Side or Same Regime) confirms edge (NetPF >= 1.6), (2) RelStrengthVsBenchmark confirms directional leadership, (3) expected_rr_bucket is clearly asymmetric (>= 3).',
      '- Otherwise select 100% standard full size.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: NEVER select 125% on illiquid HIP-3 assets (high execution slippage erodes boosted leverage) or when specialized slice sample is < 3 RTs — cap at 100%.',
  },
];

/** Phase 4 Validation 28d 多轮真实 gemini-decision-2 推敲产出的推荐候选 Skill 版本（与 PG decision.prompt_skills version='v2.3.0' 一一对齐） */
export const RECOMMENDED_SKILL_CANDIDATE_VERSION = 'v2.3.0';

/**
 * 经过 Validation 28d 多轮真实模型对话归因打磨的 8 套正交候选 Skill（status='validation'，待 Sealed Holdout 终审晋级）：
 * - 保留 DEFAULT_DECISION_SKILLS_V2 ('v2.0.0') 作为对照基线；
 * - 全量遵循零前视白名单 DSL、严格 371-Ticker 匿名化与五大防守红牌互斥红线。
 */
export const CANDIDATE_DECISION_SKILLS_V2_3_0: readonly SkillDefinition[] = [
  {
    skillId: 'martingale-knife-guard',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '马丁摊平与逆势接飞刀拦截器',
    category: 'anti_martingale',
    priority: 10,
    incompatibleSkills: ['high-conviction-sizing', 'trend-resonance'],
    maxTokens: 165,
    triggerDsl: {
      any: [
        { field: 'behavior.intentType', op: 'eq', value: 'losing_martingale_add' },
        {
          all: [
            { field: 'behavior.pyramidAddCount', op: 'gte', value: 2 },
            { field: 'behavior.unrealizedPnlAtSignalPct', op: 'lte', value: -0.015 },
          ],
        },
        {
          all: [
            { field: 'behavior.chaseExtensionAtr1h', op: 'lte', value: -2.2 },
            { field: 'marketV2.mtfAlignment', op: 'eq', value: 'counter_htf_trend' },
            { field: 'marketV2.structure.breakoutState', op: 'neq', value: 'near_favorable_sr' },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: martingale-knife-guard]',
      'The trader is averaging down into a meaningfully underwater position (<= -1.5%) or catching a falling knife in mid-air against higher-timeframe momentum. Copy-followers carry an 8% stop-loss and CANNOT survive deep-pocket martingale escalation.',
      '- Assign HIGH trap_risk (>0.75) and select 0% (skip) whenever Intent is LOSING_MARTINGALE_ADD with ExistingPosUPnL <= -2.0%, AddIndex >= #2 while underwater <= -1.5%, or PosExpansion >= 1.5x on a losing leg.',
      '- Do NOT excuse underwater averaging down merely because the trader has high historical win rate.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Distinguish genuine underwater martingale from harmless initial-open support probes or tiny slippage breakeven adds (ExistingPosUPnL > -1.0%). Only penalize deep underwater adds or mid-air falling knives.',
  },
  {
    skillId: 'news-macro-shock',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '宏观与行业突发事件风控器',
    category: 'macro_news',
    priority: 20,
    incompatibleSkills: ['high-conviction-sizing'],
    maxTokens: 160,
    triggerDsl: {
      all: [
        { field: 'intelV2.mediaCoverageMode', op: 'neq', value: 'unavailable' },
        {
          any: [
            { field: 'intelV2.macroRiskLevel6h', op: 'gte', value: 3 },
            { field: 'intelV2.assetOrSectorShock6h', op: 'gte', value: 3 },
            { field: 'intelV2.newsVolumeZScore6h', op: 'gte', value: 2.5 },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: news-macro-shock]',
      'Elevated anonymized macro or sector-level shock detected within the past 6h (hack, depeg, regulatory enforcement, liquidation cascade, or macro rate/CPI shock). Two-way stop-hunt wicks and slippage spike sharply for delayed followers.',
      '- If MacroShock6h >= 3/4 OR Target/SectorShock6h >= 3/4 AND IntelBiasForSignal is HEADWIND or TWO_WAY_SHOCK, raise trap_risk (>0.65) and restrict to 0% (skip) or 25%.',
      '- If Shock is moderate (2/4) on a non-catastrophic headline with strong trend structure, reduce moderately to 50% instead of reflexive 0%.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT block a trend-aligned SHORT (MTF_Alignment = strong_aligned, IntelBiasForSignal = tailwind) during a bearish liquidation cascade if ChaseExtension < +2.0 ATR — allow 50%-75%.',
  },
  {
    skillId: 'portfolio-concentration-guard',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '组合级同向防撞车与熔断保护器',
    category: 'portfolio_risk',
    priority: 30,
    incompatibleSkills: ['high-conviction-sizing'],
    maxTokens: 155,
    triggerDsl: {
      any: [
        { field: 'portfolio.sameDirectionExposurePct', op: 'gte', value: 0.4 },
        { field: 'portfolio.sameAssetExistingExposurePct', op: 'gte', value: 0.15 },
        { field: 'portfolio.totalMarginUtilizationPct', op: 'gte', value: 0.65 },
        { field: 'portfolio.distanceToDailyCircuitBreakerPct', op: 'lte', value: 0.35 },
      ],
    },
    promptBlockEn: [
      '[SKILL: portfolio-concentration-guard]',
      'Follower portfolio already carries heavy correlated exposure on this same asset (>= 15%), heavy same-direction exposure (>= 40%), high margin usage, or narrow daily circuit-breaker headroom.',
      '- If SameAssetSameDir >= 15% with no profit cushion (ExistingPosUPnL < +1.5%), cut sharply to 0%-25% (trap_risk >= 0.55) to prevent correlated stop-out blow-up.',
      '- If CircuitBreakerHeadroom <= 25% or SameAssetSameDir >= 20%, prefer 0% (skip). NEVER recommend 100% or 125%.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT over-penalize opposite-direction hedges or winning pyramid adds with strong profit cushion (>= +2.5% UPnL) — allow 50% in those cases.',
  },
  {
    skillId: 'chop-whipsaw-filter',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '低 ADX 死水震荡与伪趋势顶过滤器',
    category: 'regime_filter',
    priority: 40,
    incompatibleSkills: ['trend-resonance', 'high-conviction-sizing'],
    maxTokens: 180,
    triggerDsl: {
      any: [
        { field: 'marketV2.mtfAlignment', op: 'eq', value: 'chop_divergent' },
        {
          all: [
            { field: 'marketV2.tf1h.adx14', op: 'lt', value: 18 },
            { field: 'marketV2.tf4h.adx14', op: 'lt', value: 18 },
          ],
        },
        {
          all: [
            { field: 'marketV2.mtfAlignment', op: 'eq', value: 'strong_aligned' },
            { field: 'marketV2.tf4h.adx14', op: 'lt', value: 18 },
            { field: 'marketV2.tf1h.adx14', op: 'lt', value: 35 },
            { field: 'marketV2.structure.breakoutState', op: 'eq', value: 'mid_range_no_edge' },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: chop-whipsaw-filter]',
      'Regime warning triggered: strictly separate TRUE dead-chop / false-trend tops from healthy high-ADX transitional swings:',
      '- TIER A (HARD SKIP 0%, trap_risk >= 0.72): (1) BOTH 1h ADX < 18 AND 4h ADX < 18 (directionless dead chop), OR (2) MTF=STRONG_ALIGNED yet 4h ADX < 18 with MID_RANGE_NO_EDGE and fading-vs-signal 1h momentum (classic false-trend exhaustion top — skip even if trader looks hot!).',
      '- TIER B (REDUCED 50%, follow_edge ~0.55, trap_risk <= 0.35): Single-timeframe low ADX (< 18) with strong profitable trader (Overall NetPF >= 1.5, Streak >= +1) and non-adverse S/R -> trim to 50%; if weak trader (NetPF < 1.0) or INTO_ADVERSE_SR -> cut to 0%-25%.',
      '- TIER C (DO NOT OVER-SKIP -> 50%-75%, follow_edge >= 0.58, trap_risk <= 0.32): When BOTH 1h ADX >= 18 AND 4h ADX >= 18 during CHOP_DIVERGENT, momentum is active — participate at 50%-75% if trader overall NetPF >= 1.2 or recovering.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Never blindly assign 0% to CHOP_DIVERGENT when both 1h & 4h ADX >= 18 and trader is healthy; reserve 0% strictly for dual-low-ADX dead chop, weak-4h fading false-trend tops, or struggling cold traders.',
  },
  {
    skillId: 'funding-crowded-squeeze',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '资金费拥挤与高波幅过热追单评估器',
    category: 'crowding',
    priority: 50,
    incompatibleSkills: [],
    maxTokens: 170,
    triggerDsl: {
      any: [
        {
          field: 'marketV2.funding.crowdingSide',
          op: 'in',
          value: ['crowded_with_signal', 'crowded_against_signal'],
        },
        {
          all: [
            { field: 'marketV2.funding.absHourlyRate', op: 'gte', value: 0.0002 },
            {
              any: [
                { field: 'marketV2.funding.pctRank7d', op: 'gte', value: 90 },
                { field: 'marketV2.funding.pctRank7d', op: 'lte', value: 10 },
              ],
            },
          ],
        },
        {
          all: [
            { field: 'behavior.intentType', op: 'neq', value: 'winning_pyramid_add' },
            { field: 'behavior.chaseExtensionAtr1h', op: 'gte', value: 2.2 },
            {
              any: [
                { field: 'marketV2.structure.breakoutState', op: 'eq', value: 'into_adverse_sr' },
                { field: 'marketV2.volatility.volRegime', op: 'eq', value: 'shock' },
              ],
            },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: funding-crowded-squeeze]',
      'Asymmetric crowding or fresh-entry climax-chase hazard detected. Separate three distinct cases:',
      '- CLIMAX CHASE INTO WALL (non-pyramid entry with ChaseExtension >= +2.2 ATR AND INTO_ADVERSE_SR or VolState = SHOCK): Late delayed followers entering fresh/flat get stopped out by routine snapbacks! Raise trap_risk sharply (>= 0.68), risk_severity >= 4, and restrict to 0% (skip) or 25%.',
      '- CROWDED_WITH_SIGNAL funding: Joins an over-leveraged herd paying carry; raise trap_risk and cut to 0%-25% especially if ChaseExtension >= +1.8 ATR.',
      '- CROWDED_AGAINST_SIGNAL funding (with ChaseExtension < +2.0 ATR and HTF trend confirmed): Positive carry + squeeze fuel; treat as constructive tailwind (75%-100%).',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT confuse a WINNING_PYRAMID_ADD with strong profit cushion with a fresh climax chase; and do NOT short solely on high positive funding when counter_htf_trend in a parabolic rally.',
  },
  {
    skillId: 'koi-cold-streak-brake',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '锦鲤状态失调与真实失血刹车器',
    category: 'koi_state',
    priority: 60,
    incompatibleSkills: ['high-conviction-sizing'],
    maxTokens: 175,
    triggerDsl: {
      any: [
        { field: 'koiV2.accountUnrealizedPnlRatio', op: 'lte', value: -0.15 },
        {
          all: [
            { field: 'koiV2.overall.rtCount', op: 'gte', value: 6 },
            { field: 'koiV2.overall.netProfitFactor', op: 'lt', value: 0.85 },
            { field: 'koiV2.recentForm.streak', op: 'lte', value: -2 },
          ],
        },
        {
          all: [
            { field: 'koiV2.recentForm.streak', op: 'lte', value: -4 },
            {
              any: [
                { field: 'koiV2.overall.netProfitFactor', op: 'lt', value: 1.5 },
                { field: 'koiV2.recentForm.drawdownFromPeak30dPct', op: 'lte', value: -0.06 },
                { field: 'behavior.relSizeToMedian', op: 'gte', value: 1.4 },
                { field: 'behavior.intentType', op: 'eq', value: 'losing_martingale_add' },
              ],
            },
          ],
        },
        {
          all: [
            { field: 'koiV2.recentForm.streak', op: 'lte', value: -3 },
            {
              any: [
                { field: 'koiV2.recentForm.drawdownFromPeak30dPct', op: 'lte', value: -0.1 },
                { field: 'behavior.relSizeToMedian', op: 'gte', value: 1.6 },
                { field: 'koiV2.overall.netProfitFactor', op: 'lt', value: 1 },
              ],
            },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: koi-cold-streak-brake]',
      'Trader shows genuine cold bleed or tilt risk: either persistent negative expectancy (Overall NetPF < 0.85 on a losing streak), hidden deep underwater account PnL (<= -15%), or losing streak combined with deep 30d drawdown / revenge sizing.',
      '- Assign HIGH trap_risk (>= 0.70) and select 0% (skip) when Overall NetPF < 0.85 with Streak <= -2, AccountUPnL <= -15%, or Streak <= -3 with revenge sizing (RelSize >= 1.6x) or deep drawdown (Recent30dDD <= -10%).',
      '- If borderline (e.g., moderate drawdown on an otherwise aligned setup), trim cautiously to 25%-50%.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Do NOT permanently block a recovering trader once Streak turns positive (>= +1) unless hidden AccountUPnL <= -15% persists.',
  },
  {
    skillId: 'trend-resonance',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '多周期顺势共振与主浪护航器',
    category: 'trend',
    priority: 70,
    incompatibleSkills: ['chop-whipsaw-filter', 'martingale-knife-guard'],
    maxTokens: 170,
    triggerDsl: {
      all: [
        {
          field: 'marketV2.mtfAlignment',
          op: 'in',
          value: ['strong_aligned', 'pullback_in_htf_trend'],
        },
        {
          field: 'behavior.intentType',
          op: 'in',
          value: ['initial_open', 'winning_pyramid_add', 'breakeven_scale_add'],
        },
      ],
    },
    promptBlockEn: [
      '[SKILL: trend-resonance]',
      'Validated higher-timeframe trend alignment (strong_aligned or pullback_in_htf_trend) with constructive entry intent. Sustained directional waves on BOTH LONG and SHORT sides are the primary engine of positive copy-trading Alpha.',
      '- When ChaseExtension is healthy (-0.8 to +1.8 ATR), 4h ADX >= 18, and no climax/shock hazard is active: express clear positive conviction — follow_edge >= 0.72, trap_risk <= 0.18, expected_rr_bucket >= 3, risk_severity <= 2, and select 75%-100% (prefer 100% on textbook setups!).',
      '- Active EXPANSION volatility inside an aligned trend is constructive fuel, NOT high risk.',
      '- Reward PULLBACK_IN_HTF_TREND and WINNING_PYRAMID_ADD decisively; for WINNING_PYRAMID_ADD with strong profit cushion (ExistingPosUPnL >= +3%) inside a roaring trend (1h & 4h ADX >= 30), follow aggressively (75%-100%, trap_risk <= 0.20) even if ChaseExtension is extended!',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: For fresh/flat entries (INITIAL_OPEN or BREAKEVEN_SCALE_ADD, NOT winning pyramid with >= +3% cushion), if ChaseExtension >= +2.2 ATR (especially INTO_ADVERSE_SR or SHOCK vol) OR 1h momentum is fading-vs-signal with weak 4h ADX < 18, immediately override to cautious 0%-25%.',
  },
  {
    skillId: 'high-conviction-sizing',
    version: RECOMMENDED_SKILL_CANDIDATE_VERSION,
    name: '高确信双周期强趋势增仓评估器',
    category: 'sizing',
    priority: 80,
    incompatibleSkills: [
      'martingale-knife-guard',
      'news-macro-shock',
      'portfolio-concentration-guard',
      'chop-whipsaw-filter',
      'koi-cold-streak-brake',
    ],
    maxTokens: 165,
    triggerDsl: {
      all: [
        { field: 'portfolio.userMaxAllowedMultiplier', op: 'gt', value: 1 },
        { field: 'portfolio.sameAssetExistingExposurePct', op: 'lt', value: 0.08 },
        { field: 'signal.assetClass', op: 'neq', value: 'HIP-3' },
        {
          field: 'marketV2.mtfAlignment',
          op: 'in',
          value: ['strong_aligned', 'pullback_in_htf_trend'],
        },
        { field: 'marketV2.tf1h.adx14', op: 'gte', value: 20 },
        { field: 'marketV2.tf4h.adx14', op: 'gte', value: 20 },
        { field: 'marketV2.structure.breakoutState', op: 'neq', value: 'into_adverse_sr' },
        { field: 'behavior.intentType', op: 'in', value: ['initial_open', 'winning_pyramid_add'] },
        { field: 'behavior.chaseExtensionAtr1h', op: 'lte', value: 1.5 },
        { field: 'behavior.chaseExtensionAtr1h', op: 'gte', value: -0.6 },
        { field: 'marketV2.funding.crowdingSide', op: 'neq', value: 'crowded_with_signal' },
        {
          any: [
            { field: 'intelV2.mediaCoverageMode', op: 'eq', value: 'unavailable' },
            {
              all: [
                { field: 'intelV2.macroRiskLevel6h', op: 'lt', value: 3 },
                { field: 'intelV2.assetOrSectorShock6h', op: 'lt', value: 3 },
                { field: 'intelV2.eventDirectionalBias', op: 'neq', value: 'headwind' },
              ],
            },
          ],
        },
        { field: 'koiV2.overall.rtCount', op: 'gte', value: 3 },
        { field: 'koiV2.overall.netProfitFactor', op: 'gte', value: 1.5 },
        { field: 'koiV2.recentForm.streak', op: 'gte', value: 0 },
      ],
    },
    promptBlockEn: [
      '[SKILL: high-conviction-sizing]',
      'All defensive red cards are clear, dual-timeframe trend strength is confirmed (1h ADX >= 20 AND 4h ADX >= 20), entry is non-chasing (ChaseExtension <= +1.5 ATR), same-asset exposure is fresh (< 8%), and trader track record is proven (NetPF >= 1.5, non-negative streak).',
      '- You are explicitly authorized and encouraged to select 125% (with follow_edge >= 0.85, trap_risk <= 0.12, expected_rr_bucket >= 3.2) when specialized slice (Same AssetClass or Same Side) confirms NetPF >= 1.6 and 1h momentum is not fading-vs-signal.',
      '- Otherwise select 100% standard full size.',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: NEVER select 125% on illiquid HIP-3 assets, when specialized slice has < 3 RTs, or when 1h momentum is fading-vs-signal — cap at 100%.',
  },
];

/**
 * 纯函数路由引擎：
 * 1. 基于零前视 DecisionFeaturesV2 逐条求值 Trigger DSL；
 * 2. 确定性按 priority ASC, skillId ASC, version ASC 排序；
 * 3. 贪心双向互斥消解（incompatibleSkills）+ 最多选择 maxSkills（硬封顶 3）个 Skill。
 */
export function matchDecisionSkills(
  features: DecisionFeaturesV2,
  skills: readonly SkillDefinition[] = DEFAULT_DECISION_SKILLS_V2,
  maxSkills = DEFAULT_MAX_MATCHED_SKILLS,
): SkillMatchResult {
  const cap = Math.min(DEFAULT_MAX_MATCHED_SKILLS, Math.max(0, Math.floor(maxSkills)));

  const triggered = skills
    .filter((s) => evaluateTriggerDsl(s.triggerDsl, features))
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        a.skillId.localeCompare(b.skillId) ||
        a.version.localeCompare(b.version),
    );

  const selected: SkillDefinition[] = [];
  const suppressedSkills: SuppressedSkill[] = [];

  for (const cand of triggered) {
    const conflict = selected.find(
      (sel) =>
        sel.skillId === cand.skillId ||
        sel.incompatibleSkills.includes(cand.skillId) ||
        cand.incompatibleSkills.includes(sel.skillId),
    );
    if (conflict) {
      suppressedSkills.push({
        skillId: cand.skillId,
        version: cand.version,
        reason: 'incompatible',
        bySkillId: conflict.skillId,
      });
      continue;
    }
    if (selected.length >= cap) {
      suppressedSkills.push({
        skillId: cand.skillId,
        version: cand.version,
        reason: 'cap_exceeded',
      });
      continue;
    }
    selected.push(cand);
  }

  return {
    matched: selected,
    matchedSkillIds: selected.map((s) => s.skillId),
    skillVersions: selected.map((s) => s.version),
    suppressedSkills,
  };
}
