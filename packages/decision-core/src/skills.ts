import type { SkillDecisionFeatures } from './rich-features.js';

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

export const DEFAULT_SKILL_SEED_VERSION = 'baseline';
export const DEFAULT_MAX_MATCHED_SKILLS = 3;

/** 6 大防守红牌 Skill（与精修硬红牌口径对齐；命中任一即禁止 1.25x 高确信放大） */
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
  // koi
  'koi.lookbackDays',
  'koi.fillsTruncated',
  'koi.tierPit',
  'koi.styleTagPit',
  'koi.currentRegimeBucket1h',
  'koi.overall.rtCount',
  'koi.overall.sampleSufficient',
  'koi.overall.tradesPerDay',
  'koi.overall.medianHoldMin',
  'koi.overall.winRate',
  'koi.overall.netProfitFactor',
  'koi.overall.payoffRatio',
  'koi.byAssetClass.rtCount',
  'koi.byAssetClass.sampleSufficient',
  'koi.byAssetClass.winRate',
  'koi.byAssetClass.netProfitFactor',
  'koi.byAssetClass.payoffRatio',
  'koi.byDirection.rtCount',
  'koi.byDirection.sampleSufficient',
  'koi.byDirection.winRate',
  'koi.byDirection.netProfitFactor',
  'koi.byDirection.payoffRatio',
  'koi.byRegime.rtCount',
  'koi.byRegime.sampleSufficient',
  'koi.byRegime.winRate',
  'koi.byRegime.netProfitFactor',
  'koi.byRegime.payoffRatio',
  'koi.recentForm.streak',
  'koi.recentForm.drawdownFromPeak30dPct',
  'koi.accountUnrealizedPnlRatio',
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
  // market
  'market.mtfAlignment',
  'market.tf15m.retShort',
  'market.tf15m.emaSlopeBps',
  'market.tf15m.adx14',
  'market.tf15m.atrPct',
  'market.tf15m.direction',
  'market.tf1h.retShort',
  'market.tf1h.emaSlopeBps',
  'market.tf1h.adx14',
  'market.tf1h.atrPct',
  'market.tf1h.direction',
  'market.tf4h.retShort',
  'market.tf4h.emaSlopeBps',
  'market.tf4h.adx14',
  'market.tf4h.atrPct',
  'market.tf4h.direction',
  'market.relativeStrengthVsBtc.rs4hPct',
  'market.relativeStrengthVsBtc.rs24hPct',
  'market.relativeStrengthVsBtc.isBenchmark',
  'market.volatility.vol1hPctRank7d',
  'market.volatility.bbWidthPctRank7d',
  'market.volatility.volRegime',
  'market.funding.hourlyRate',
  'market.funding.absHourlyRate',
  'market.funding.annualizedPct',
  'market.funding.pctRank7d',
  'market.funding.delta8h',
  'market.funding.crowdingSide',
  'market.structure.posInRange24h',
  'market.structure.posInRange7d',
  'market.structure.breakoutState',
  // intel
  'intel.mediaCoverageMode',
  'intel.macroRiskLevel6h',
  'intel.assetOrSectorShock6h',
  'intel.dominantEventCategory6h',
  'intel.sentiment6h',
  'intel.sentiment24h',
  'intel.sentimentShift',
  'intel.newsVolumeZScore6h',
  'intel.eventDirectionalBias',
  'intel.fearGreedBucket.bucketLow',
  'intel.fearGreedBucket.bucketHigh',
  'intel.fearGreedBucket.classification',
  'intel.fearGreedBucket.change24hDirection',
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

function readFeaturePath(features: SkillDecisionFeatures, fieldPath: string): unknown {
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
export function evaluateTriggerDsl(expr: TriggerExpr, features: SkillDecisionFeatures): boolean {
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
 * 首批 8 套正交版本化核心决策 Skill 模板库（baseline）。
 * 全部英文 Prompt Block 与反例警戒线严格 100% 匿名化。
 */
export const DEFAULT_DECISION_SKILLS: readonly SkillDefinition[] = [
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
            { field: 'market.mtfAlignment', op: 'eq', value: 'counter_htf_trend' },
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
        { field: 'intel.mediaCoverageMode', op: 'neq', value: 'unavailable' },
        {
          any: [
            { field: 'intel.macroRiskLevel6h', op: 'gte', value: 3 },
            { field: 'intel.assetOrSectorShock6h', op: 'gte', value: 3 },
            { field: 'intel.newsVolumeZScore6h', op: 'gte', value: 2.5 },
            { field: 'intel.eventDirectionalBias', op: 'eq', value: 'headwind' },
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
        { field: 'market.mtfAlignment', op: 'eq', value: 'chop_divergent' },
        {
          all: [
            { field: 'market.tf1h.adx14', op: 'lt', value: 18 },
            { field: 'market.tf4h.adx14', op: 'lt', value: 18 },
          ],
        },
        {
          all: [
            { field: 'market.structure.breakoutState', op: 'eq', value: 'mid_range_no_edge' },
            { field: 'market.volatility.volRegime', op: 'eq', value: 'normal' },
            { field: 'market.tf1h.adx14', op: 'lt', value: 22 },
            { field: 'market.mtfAlignment', op: 'neq', value: 'strong_aligned' },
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
          field: 'market.funding.crowdingSide',
          op: 'in',
          value: ['crowded_with_signal', 'crowded_against_signal'],
        },
        {
          all: [
            { field: 'market.funding.absHourlyRate', op: 'gte', value: 0.0002 },
            {
              any: [
                { field: 'market.funding.pctRank7d', op: 'gte', value: 90 },
                { field: 'market.funding.pctRank7d', op: 'lte', value: 10 },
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
        { field: 'koi.recentForm.streak', op: 'lte', value: -3 },
        { field: 'koi.recentForm.drawdownFromPeak30dPct', op: 'lte', value: -0.15 },
        { field: 'koi.accountUnrealizedPnlRatio', op: 'lte', value: -0.15 },
        {
          all: [
            { field: 'koi.byAssetClass.rtCount', op: 'gte', value: 4 },
            { field: 'koi.byAssetClass.netProfitFactor', op: 'lt', value: 0.85 },
          ],
        },
        {
          all: [
            { field: 'koi.byDirection.rtCount', op: 'gte', value: 4 },
            { field: 'koi.byDirection.netProfitFactor', op: 'lt', value: 0.85 },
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
          field: 'market.mtfAlignment',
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
          field: 'market.mtfAlignment',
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
        { field: 'market.funding.crowdingSide', op: 'neq', value: 'crowded_with_signal' },
        {
          any: [
            { field: 'intel.mediaCoverageMode', op: 'eq', value: 'unavailable' },
            {
              all: [
                { field: 'intel.macroRiskLevel6h', op: 'lt', value: 3 },
                { field: 'intel.assetOrSectorShock6h', op: 'lt', value: 3 },
                { field: 'intel.eventDirectionalBias', op: 'neq', value: 'headwind' },
              ],
            },
          ],
        },
        { field: 'koi.overall.rtCount', op: 'gte', value: 6 },
        { field: 'koi.overall.netProfitFactor', op: 'gte', value: 1.5 },
        { field: 'koi.recentForm.streak', op: 'gte', value: 0 },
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

/**
 * 纯函数路由引擎：
 * 1. 基于零前视 SkillDecisionFeatures 逐条求值 Trigger DSL；
 * 2. 确定性按 priority ASC, skillId ASC, version ASC 排序；
 * 3. 贪心双向互斥消解（incompatibleSkills）+ 最多选择 maxSkills（硬封顶 3）个 Skill。
 */
export function matchDecisionSkills(
  features: SkillDecisionFeatures,
  skills: readonly SkillDefinition[] = DEFAULT_DECISION_SKILLS,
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
