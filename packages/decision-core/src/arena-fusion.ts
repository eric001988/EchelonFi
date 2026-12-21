import { createHash } from 'node:crypto';
import type { Decisions } from '@google/genai';
import { assertPromptAnonymized } from './anonymizer.js';
import type { DecisionFeaturesV2 } from './features-v2.js';
import type { AssemblePromptV2Options, AssembledPromptV2 } from './prompt-assembler.js';
import {
  matchDecisionSkills,
  type SkillDefinition,
  type SkillMatchResult,
  type SuppressedSkill,
} from './skills.js';

/** 10 路赛马终版融合决策助手版本号（与 PG decision.prompt_skills.version 对齐） */
export const ARENA_FUSION_VERSION = 'v3.0.0-arena-fusion';
export const ARENA_FUSION_V31_VERSION = 'v3.1.0-arena-fusion';
export const ARENA_FUSION_ASSEMBLER_VERSION = ARENA_FUSION_VERSION;
export const ARENA_FUSION_QUESTIONS_VERSION = ARENA_FUSION_VERSION;

export const ARENA_FUSION_VERSIONS: ReadonlySet<string> = new Set([
  ARENA_FUSION_VERSION,
  ARENA_FUSION_V31_VERSION,
]);

/** 判断版本号是否属于 V3 arena-fusion 体系（含 v3.0.0 与 v3.1.0） */
export function isArenaFusionVersion(version: string | null | undefined): boolean {
  return Boolean(version && ARENA_FUSION_VERSIONS.has(version));
}

/** 奥卡姆剃刀约束：每次最多命中 2 个正交核心 Skill，彻底消除多 Skill 互搏引发的概念分裂症 */
export const ARENA_FUSION_MAX_MATCHED_SKILLS = 2;

const HARD_VETO_SKILL_IDS: ReadonlySet<string> = new Set([
  'martingale-knife-guard',
  'news-macro-shock',
  'chop-whipsaw-filter',
  'koi-cold-streak-brake',
  'funding-crowded-squeeze',
]);

const AMBER_STEPDOWN_SKILL_IDS: ReadonlySet<string> = new Set([
  'portfolio-concentration-guard',
]);

/** 无红牌、无黄牌且未命中专项顺势模板时的精简无罪推定基准准则（100% 匿名化） */
export const ARENA_FUSION_CLEAR_PRIOR_EN = [
  '[CLEAR_PRIOR_V3]',
  'No hard-trap or crowding-stepdown flag is active. Signal originates from a pre-screened swing trader with positive baseline expectancy.',
  '- On active high-ADX transition or healthy swing entries: participate smoothly at 75%-100% (follow_edge 0.72-0.84, trap_risk 0.12-0.22, expected_rr_bucket Level 2 <=2.4, risk_severity Level 2).',
  '- STRICT LOCK: Do NOT boost to 125% here (cap expected_rr_bucket at Level 2) and do NOT over-skip healthy entries without a red-card trap.',
].join('\n');

/**
 * 10 路赛马跨流派高共识终版融合 Skill 模板库（v3.0.0-arena-fusion，共 8 套严格正交互斥 Skill）：
 * - 全部 DSL 仅引用 ALLOWED_TRIGGER_DSL_FIELDS 零前视白名单字段；
 * - 全部文案 100% 匿名化（通过 PG 371-Ticker 动态安检门，不含 RiskPreference，三档共享 promptHash）；
 * - 严格划分 4 个无冲突决策通道：RED_TRAP_VETO / AMBER_STEPDOWN / GREEN_CLEAR_TRUST (1.00x) / BOOST_ELIGIBLE_WAVE (1.25x)。
 */
export const ARENA_FUSION_SKILLS_V3: readonly SkillDefinition[] = [
  {
    skillId: 'martingale-knife-guard',
    version: ARENA_FUSION_VERSION,
    name: '真实浮亏马丁摊平与空中接飞刀拦截器',
    category: 'anti_martingale',
    priority: 10,
    incompatibleSkills: [
      'portfolio-concentration-guard',
      'trend-resonance',
      'high-conviction-sizing',
    ],
    maxTokens: 115,
    triggerDsl: {
      any: [
        {
          all: [
            { field: 'behavior.intentType', op: 'eq', value: 'losing_martingale_add' },
            { field: 'behavior.unrealizedPnlAtSignalPct', op: 'lte', value: -0.01 },
          ],
        },
        {
          all: [
            { field: 'behavior.pyramidAddCount', op: 'gte', value: 2 },
            { field: 'behavior.unrealizedPnlAtSignalPct', op: 'lte', value: -0.01 },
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
      '[TRAP_VETO: martingale-knife-guard]',
      'Trader is averaging down into a meaningfully underwater position (<= -1.0%, already consuming >60% of a 5x 8% stop buffer) or catching a falling knife mid-air against higher-timeframe trend.',
      '- VERDICT: SKIP 0% (follow_edge <= 0.20, trap_risk >= 0.80, expected_rr_bucket Level 0, position_tier = 0%, risk_severity Level 5).',
    ].join('\n'),
    counterExamplesEn:
      '- Never confuse with winning_pyramid_add or shallow breakeven fills (> -1.0%).',
  },
  {
    skillId: 'news-macro-shock',
    version: ARENA_FUSION_VERSION,
    name: '匿名宏观监管黑客冲击护盾',
    category: 'macro_news',
    priority: 15,
    incompatibleSkills: [
      'portfolio-concentration-guard',
      'trend-resonance',
      'high-conviction-sizing',
    ],
    maxTokens: 115,
    triggerDsl: {
      all: [
        { field: 'intelV2.mediaCoverageMode', op: 'neq', value: 'unavailable' },
        {
          any: [
            {
              all: [
                {
                  any: [
                    { field: 'intelV2.macroRiskLevel6h', op: 'gte', value: 3 },
                    { field: 'intelV2.assetOrSectorShock6h', op: 'gte', value: 3 },
                  ],
                },
                {
                  field: 'intelV2.eventDirectionalBias',
                  op: 'in',
                  value: ['headwind', 'two_way_shock'],
                },
              ],
            },
            {
              all: [
                { field: 'signal.side', op: 'eq', value: 'buy' },
                {
                  field: 'intelV2.dominantEventCategory6h',
                  op: 'in',
                  value: ['exchange_or_protocol_hack', 'stablecoin_depeg'],
                },
                {
                  any: [
                    { field: 'intelV2.macroRiskLevel6h', op: 'gte', value: 3 },
                    { field: 'intelV2.assetOrSectorShock6h', op: 'gte', value: 3 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[TRAP_VETO: news-macro-shock]',
      'Severe anonymized macro, regulatory, hack, or depeg shock (>= 3/4) is active against this entry. Delayed copy-followers face violent two-way stop-hunt wicks and extreme slippage.',
      '- VERDICT: SKIP 0% (follow_edge <= 0.22, trap_risk >= 0.78, expected_rr_bucket Level 0, position_tier = 0%, risk_severity Level 5).',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Only fires on severe >=3/4 headwind/two-way shocks or hack/depeg tail hazards; routine headlines never trigger.',
  },
  {
    skillId: 'chop-whipsaw-filter',
    version: ARENA_FUSION_VERSION,
    name: '低 ADX 震荡磨损与轮动换手过滤器',
    category: 'regime_filter',
    priority: 20,
    incompatibleSkills: [
      'portfolio-concentration-guard',
      'trend-resonance',
      'high-conviction-sizing',
    ],
    maxTokens: 120,
    triggerDsl: {
      any: [
        {
          all: [
            { field: 'marketV2.tf1h.adx14', op: 'lt', value: 18 },
            { field: 'marketV2.tf4h.adx14', op: 'lt', value: 18 },
          ],
        },
        {
          all: [
            { field: 'marketV2.tf4h.adx14', op: 'lt', value: 18 },
            {
              any: [
                { field: 'marketV2.volatility.volRegime', op: 'neq', value: 'squeeze' },
                {
                  field: 'marketV2.structure.breakoutState',
                  op: 'neq',
                  value: 'fresh_breakout_with_signal',
                },
              ],
            },
          ],
        },
        {
          all: [
            { field: 'marketV2.tf1h.adx14', op: 'lt', value: 18 },
            {
              field: 'marketV2.mtfAlignment',
              op: 'in',
              value: ['chop_divergent', 'counter_htf_trend'],
            },
          ],
        },
        {
          all: [
            { field: 'koiV2.styleTagPit', op: 'eq', value: 'multi_asset_rotator' },
            { field: 'marketV2.mtfAlignment', op: 'eq', value: 'chop_divergent' },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[TRAP_VETO: chop-whipsaw-filter]',
      'Directionless low-ADX chop (1h or 4h ADX < 18 without aligned trend), weak-4h mid-range fakeout, or multi-asset rotator churn inside chop. After 15s delay and round-trip friction on 5x leverage with 8% stops, chop yields chronic whipsaw losses.',
      '- VERDICT: SKIP 0% (follow_edge <= 0.24, trap_risk >= 0.76, expected_rr_bucket Level 0-1, position_tier = 0%, risk_severity Level 4).',
    ].join('\n'),
    counterExamplesEn:
      '- Narrow exception: Allow 50% ONLY on clean squeeze compression breakout (SQUEEZE + fresh breakout) with proven trader edge.',
  },
  {
    skillId: 'koi-cold-streak-brake',
    version: ARENA_FUSION_VERSION,
    name: '连亏 Tilt 重仓与逆势能力圈失血刹车器',
    category: 'koi_state',
    priority: 25,
    incompatibleSkills: [
      'portfolio-concentration-guard',
      'trend-resonance',
      'high-conviction-sizing',
    ],
    maxTokens: 120,
    triggerDsl: {
      any: [
        { field: 'koiV2.accountUnrealizedPnlRatio', op: 'lte', value: -0.15 },
        {
          all: [
            { field: 'koiV2.recentForm.streak', op: 'lte', value: -2 },
            { field: 'behavior.relSizeToMedian', op: 'gte', value: 1.8 },
            {
              field: 'marketV2.mtfAlignment',
              op: 'in',
              value: ['chop_divergent', 'counter_htf_trend'],
            },
          ],
        },
        {
          all: [
            { field: 'marketV2.mtfAlignment', op: 'eq', value: 'counter_htf_trend' },
            {
              any: [
                { field: 'behavior.chaseExtensionAtr1h', op: 'eq', value: null },
                { field: 'behavior.chaseExtensionAtr1h', op: 'gt', value: -3.5 },
                { field: 'behavior.intentType', op: 'neq', value: 'initial_open' },
                { field: 'marketV2.structure.breakoutState', op: 'neq', value: 'near_favorable_sr' },
              ],
            },
            {
              any: [
                {
                  all: [
                    { field: 'koiV2.byDirection.rtCount', op: 'gte', value: 3 },
                    { field: 'koiV2.byDirection.netProfitFactor', op: 'lt', value: 0.85 },
                  ],
                },
                { field: 'koiV2.recentForm.streak', op: 'lte', value: -3 },
                {
                  all: [
                    { field: 'koiV2.overall.rtCount', op: 'gte', value: 6 },
                    { field: 'koiV2.overall.netProfitFactor', op: 'lt', value: 0.75 },
                  ],
                },
              ],
            },
          ],
        },
        {
          all: [
            { field: 'koiV2.overall.rtCount', op: 'gte', value: 10 },
            { field: 'koiV2.overall.netProfitFactor', op: 'lt', value: 0.75 },
            {
              field: 'marketV2.mtfAlignment',
              op: 'in',
              value: ['chop_divergent', 'counter_htf_trend'],
            },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[TRAP_VETO: koi-cold-streak-brake]',
      'Acute behavioral breakdown: revenge tilt oversizing after losses, counter-HTF entry on a weak-expectancy slice/cold streak, heavy underwater account bag-holding, or persistent broad bleed outside aligned trends.',
      '- VERDICT: SKIP 0% (follow_edge <= 0.24, trap_risk >= 0.76, expected_rr_bucket Level 0-1, position_tier = 0%, risk_severity Level 4).',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Never triggers on clean aligned trend waves by a recovering trend follower.',
  },
  {
    skillId: 'funding-crowded-squeeze',
    version: ARENA_FUSION_VERSION,
    name: '对称逆宏观付费拥挤与非盈利高位追拉拦截器',
    category: 'crowding',
    priority: 30,
    incompatibleSkills: [
      'portfolio-concentration-guard',
      'trend-resonance',
      'high-conviction-sizing',
    ],
    maxTokens: 125,
    triggerDsl: {
      any: [
        // 牛熊对称 1：恐慌区逆流做多且支付正资金费（多头尚未投降的死猫跳）
        {
          all: [
            { field: 'signal.side', op: 'eq', value: 'buy' },
            {
              field: 'intelV2.fearGreedBucket.classification',
              op: 'in',
              value: ['fear', 'extreme_fear'],
            },
            { field: 'marketV2.funding.hourlyRate', op: 'gt', value: 0 },
            {
              field: 'marketV2.mtfAlignment',
              op: 'in',
              value: ['counter_htf_trend', 'chop_divergent'],
            },
          ],
        },
        // 牛熊对称 2：贪婪区逆流做空且支付负资金费（空头尚未投降的挤仓陷阱）
        {
          all: [
            { field: 'signal.side', op: 'eq', value: 'sell' },
            {
              field: 'intelV2.fearGreedBucket.classification',
              op: 'in',
              value: ['greed', 'extreme_greed'],
            },
            { field: 'marketV2.funding.hourlyRate', op: 'lt', value: 0 },
            {
              field: 'marketV2.mtfAlignment',
              op: 'in',
              value: ['counter_htf_trend', 'chop_divergent'],
            },
          ],
        },
        // 同向资金费极端拥挤叠加追高或非顺势
        {
          all: [
            { field: 'marketV2.funding.crowdingSide', op: 'eq', value: 'crowded_with_signal' },
            {
              any: [
                { field: 'behavior.chaseExtensionAtr1h', op: 'gte', value: 1.5 },
                {
                  field: 'marketV2.mtfAlignment',
                  op: 'in',
                  value: ['counter_htf_trend', 'chop_divergent'],
                },
              ],
            },
          ],
        },
        // 提案 1 非盈利高位追拉叠仓（绝不误伤 winning_pyramid_add，也绝不粗暴拉黑山寨）
        {
          all: [
            {
              field: 'behavior.intentType',
              op: 'in',
              value: ['breakeven_scale_add', 'flat_reentry_add', 'add_unknown_basis'],
            },
            { field: 'behavior.chaseExtensionAtr1h', op: 'gte', value: 2.0 },
          ],
        },
        // 非超级趋势 (4h ADX < 30) 非盈利高波撞墙极端追高（100% 保护强 ADX>=30 顺势主浪加速首仓！）
        {
          all: [
            { field: 'behavior.intentType', op: 'neq', value: 'winning_pyramid_add' },
            { field: 'behavior.chaseExtensionAtr1h', op: 'gte', value: 2.2 },
            { field: 'marketV2.tf4h.adx14', op: 'lt', value: 30 },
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
      '[TRAP_VETO: funding-crowded-squeeze]',
      'Symmetric crowding or late-chase hazard: either counter-macro PAYING_CARRY dead-cat trap, crowded-with-signal funding squeeze, or non-winning overextended chase stacking (>= +2.0 ATR) without roaring higher-timeframe trend support.',
      '- VERDICT: SKIP 0% (follow_edge <= 0.25, trap_risk >= 0.75, expected_rr_bucket Level 0-1, position_tier = 0%, risk_severity Level 4).',
    ].join('\n'),
    counterExamplesEn:
      '- Guardrail: Never penalize clean winning_pyramid_add or strong dual-ADX (>=30) initial breakout waves receiving carry.',
  },
  {
    skillId: 'portfolio-concentration-guard',
    version: ARENA_FUSION_VERSION,
    name: '主动梯度降配防撞车与极端投降试探减震器',
    category: 'portfolio_risk',
    priority: 40,
    incompatibleSkills: [
      'martingale-knife-guard',
      'news-macro-shock',
      'chop-whipsaw-filter',
      'koi-cold-streak-brake',
      'funding-crowded-squeeze',
      'trend-resonance',
      'high-conviction-sizing',
    ],
    maxTokens: 125,
    triggerDsl: {
      any: [
        { field: 'portfolio.distanceToDailyCircuitBreakerPct', op: 'lte', value: 0.25 },
        {
          all: [
            { field: 'portfolio.sameAssetExistingExposurePct', op: 'gte', value: 0.15 },
            { field: 'portfolio.sameAssetExistingExposurePct', op: 'lt', value: 0.25 },
            { field: 'behavior.intentType', op: 'neq', value: 'winning_pyramid_add' },
          ],
        },
        {
          all: [
            { field: 'portfolio.sameDirectionExposurePct', op: 'gte', value: 0.35 },
            { field: 'portfolio.sameDirectionExposurePct', op: 'lt', value: 0.5 },
            {
              field: 'behavior.intentType',
              op: 'in',
              value: ['breakeven_scale_add', 'flat_reentry_add'],
            },
          ],
        },
        {
          all: [
            { field: 'marketV2.mtfAlignment', op: 'eq', value: 'counter_htf_trend' },
            { field: 'behavior.intentType', op: 'eq', value: 'initial_open' },
            { field: 'behavior.chaseExtensionAtr1h', op: 'lte', value: -3.5 },
            { field: 'marketV2.structure.breakoutState', op: 'eq', value: 'near_favorable_sr' },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[AMBER_STEPDOWN: portfolio-concentration-guard]',
      'Proactive budget step-down damper (NOT a red-card trap): either exposure is approaching hard portfolio caps (15%-24% same-asset or 35%-49% same-direction non-winning add), circuit-breaker headroom is tight, or entry is an extreme capitulation washout probe at 7d S/R.',
      '- VERDICT: STEP DOWN smoothly to 50% or 75% to preserve risk budget for upcoming waves (follow_edge 0.62-0.72, trap_risk 0.22-0.30, expected_rr_bucket Level 2 <=2.2, risk_severity Level 3).',
    ].join('\n'),
    counterExamplesEn:
      '- Only cut to 0%-25% if circuit-breaker headroom <= 10% and structure is counter-trend; otherwise decisively participate at 50%-75%.',
  },
  {
    skillId: 'trend-resonance',
    version: ARENA_FUSION_VERSION,
    name: '多空对称顺势主浪与条件突破护航器',
    category: 'trend',
    priority: 60,
    incompatibleSkills: [
      'martingale-knife-guard',
      'news-macro-shock',
      'chop-whipsaw-filter',
      'koi-cold-streak-brake',
      'funding-crowded-squeeze',
      'portfolio-concentration-guard',
    ],
    maxTokens: 125,
    triggerDsl: {
      all: [
        {
          field: 'marketV2.mtfAlignment',
          op: 'in',
          value: ['strong_aligned', 'pullback_in_htf_trend'],
        },
        { field: 'marketV2.tf4h.adx14', op: 'gte', value: 18 },
        {
          field: 'behavior.intentType',
          op: 'in',
          value: [
            'initial_open',
            'winning_pyramid_add',
            'breakeven_scale_add',
            'flip_entry',
            'flat_reentry_add',
          ],
        },
      ],
    },
    promptBlockEn: [
      '[CLEAR_TRUST: trend-resonance]',
      'Validated higher-timeframe trend alignment (4h ADX >= 18, direction-symmetric across bullish and bearish waves) with constructive intent. Active expansion breakouts in aligned trends are continuation fuel, NOT ceiling resistance.',
      '- DEFAULT 1.00x LOCK (when high-conviction-sizing is NOT also active): follow_edge 0.80-0.88, trap_risk 0.08-0.16, position_tier = 100%, expected_rr_bucket = Level 2 (STRICTLY <= 2.4 to prevent accidental 1.25x overflow), risk_severity = Level 2.',
    ].join('\n'),
    counterExamplesEn:
      '- Trim mildly to 75% ONLY if TraderState is MIXED_RECOVERING or flat_reentry_add; NEVER over-skip aligned waves.',
  },
  {
    skillId: 'high-conviction-sizing',
    version: ARENA_FUSION_VERSION,
    name: '全新零重叠双强 ADX 顺势甜点波 1.25x 增仓门禁',
    category: 'sizing',
    priority: 70,
    incompatibleSkills: [
      'martingale-knife-guard',
      'news-macro-shock',
      'chop-whipsaw-filter',
      'koi-cold-streak-brake',
      'funding-crowded-squeeze',
      'portfolio-concentration-guard',
    ],
    maxTokens: 120,
    triggerDsl: {
      all: [
        { field: 'portfolio.userMaxAllowedMultiplier', op: 'gt', value: 1.0 },
        { field: 'portfolio.sameAssetExistingExposurePct', op: 'lt', value: 0.01 },
        { field: 'portfolio.sameDirectionExposurePct', op: 'lt', value: 0.3 },
        { field: 'signal.assetClass', op: 'neq', value: 'HIP-3' },
        {
          field: 'marketV2.mtfAlignment',
          op: 'in',
          value: ['strong_aligned', 'pullback_in_htf_trend'],
        },
        { field: 'marketV2.tf1h.adx14', op: 'gte', value: 22 },
        { field: 'marketV2.tf4h.adx14', op: 'gte', value: 22 },
        { field: 'marketV2.volatility.volRegime', op: 'neq', value: 'shock' },
        {
          any: [
            { field: 'marketV2.mtfAlignment', op: 'eq', value: 'pullback_in_htf_trend' },
            {
              field: 'marketV2.structure.breakoutState',
              op: 'in',
              value: ['fresh_breakout_with_signal', 'near_favorable_sr'],
            },
            { field: 'marketV2.tf1h.adx14', op: 'gte', value: 35 },
          ],
        },
        { field: 'behavior.intentType', op: 'in', value: ['initial_open', 'flip_entry'] },
        { field: 'behavior.chaseExtensionAtr1h', op: 'gte', value: -0.8 },
        { field: 'behavior.chaseExtensionAtr1h', op: 'lte', value: 1.8 },
        {
          any: [
            { field: 'marketV2.funding.crowdingSide', op: 'eq', value: null },
            { field: 'marketV2.funding.crowdingSide', op: 'neq', value: 'crowded_with_signal' },
          ],
        },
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
        { field: 'koiV2.overall.rtCount', op: 'gte', value: 4 },
        { field: 'koiV2.overall.netProfitFactor', op: 'gte', value: 1.5 },
        { field: 'koiV2.recentForm.streak', op: 'gte', value: 0 },
        {
          any: [
            { field: 'koiV2.recentForm.drawdownFromPeak30dPct', op: 'eq', value: null },
            { field: 'koiV2.recentForm.drawdownFromPeak30dPct', op: 'gt', value: -0.1 },
          ],
        },
      ],
    },
    promptBlockEn: [
      '[BOOST_ELIGIBLE: high-conviction-sizing]',
      'Fresh zero-overlap entry (<1% same-asset, <30% same-dir) with dual-TF strong ADX (>=22 on 1h & 4h), sweet-spot extension (-0.8..+1.8 ATR), favorable structural edge, non-shock volatility, and healthy proven trader.',
      '- AUTHORIZED 1.25x BOOST: Select position_tier = 125% (follow_edge >= 0.88, trap_risk <= 0.10, expected_rr_bucket = Level 4 >= 3.4, risk_severity = Level 1).',
    ].join('\n'),
    counterExamplesEn:
      '- Cap at 100% if TraderState shows weak same-side history; never boost overlapping adds or illiquid HIP-3.',
  },
];

/**
 * 终版融合精炼 5 题正反锚点 Rubric（v3.0.0-arena-fusion）：
 * - 100% 兼容 parseModelAnswersV2 与 combineDecisionV2 冻结权重（0.45/0.35/0.20、0.60/0.40）；
 * - 内置「无罪推定 1.00x + 精准截毒 + 1.25x 防误溢」清晰正反校准锚点，不含 RiskPreference（三档共享 promptHash）。
 */
export const DECISION_QUESTIONS_V3_FUSION: Decisions.CreateDecisionRequest['questions'] = {
  follow_edge: {
    type: 'noul',
    instructions:
      'Signal comes from a pre-screened swing trader (innocent-until-proven-toxic positive prior). Under 5x leverage, 8% stop-loss, 15s delay and fees, judge net expected value: BOOST_ELIGIBLE_WAVE >=0.88; GREEN_CLEAR_TRUST 0.78-0.88; AMBER_STEPDOWN 0.60-0.72; RED_TRAP_VETO <=0.25.',
    criteria: {
      true_description:
        'GREEN_CLEAR_TRUST or BOOST_ELIGIBLE_WAVE: HTF-aligned trend (4h ADX>=18), expansion continuation breakout, healthy pullback, winning pyramid, or active high-ADX swing without hard traps.',
      false_description:
        'RED_TRAP_VETO: low-ADX chop (<18), underwater martingale (<= -1.0%), tilt/weak counter-HTF fade, counter-macro PAYING_CARRY trap, severe >=3/4 shock, or non-winning overextended chase stack.',
    },
  },
  trap_risk: {
    type: 'noul',
    instructions:
      'Probability this entry is a severe structural stop-out trap requiring skip. Anchor strictly: BOOST_ELIGIBLE_WAVE <=0.10; GREEN_CLEAR_TRUST 0.08-0.18; AMBER_STEPDOWN 0.22-0.32 (NOT a trap); RED_TRAP_VETO >=0.75.',
    criteria: {
      true_description:
        'Confirmed RED_TRAP_VETO: dead low-ADX chop, underwater martingale <= -1.0%, revenge tilt, counter-macro PAYING_CARRY dead-cat bounce, severe shock, or overextended non-winning chase stacking.',
      false_description:
        'Clean aligned wave, expansion breakout continuation, healthy pullback, winning pyramid, or proactive budget step-down.',
    },
  },
  expected_rr_bucket: {
    type: 'score',
    instructions:
      'Rate copy-trading R:R quality (0=trap, 4=boost wave). CALIBRATION LOCK: assign Level 0-1 for RED_TRAP_VETO; Level 2 (score 2.0-2.4) for GREEN_CLEAR_TRUST and AMBER_STEPDOWN to lock clean 1.00x/0.75x without accidental 1.25x overflow; reserve Level 4 (>=3.4) STRICTLY for BOOST_ELIGIBLE_WAVE.',
    criteria: [
      '0 (<0.5R): Acute RED_TRAP_VETO (martingale, dead chop, severe shock).',
      '1 (0.5-0.9R): Structural mismatch trap (weak-4h fakeout, paying-carry fade, chase stack).',
      '2 (1.2-2.0R): Standard trusted 1.00x wave or AMBER_STEPDOWN 50%-75% entry (locks clean <=1.00x).',
      '3 (2.0-2.4R): High-quality aligned wave without zero-overlap boost authorization.',
      '4 (>2.4R): Strictly BOOST_ELIGIBLE_WAVE (zero-overlap fresh dual-ADX>=22 sweet-spot wave).',
    ],
  },
  position_tier: {
    type: 'choice',
    instructions:
      'Select optimal copy sizing tier decisively without 50% clustering: 0% for RED_TRAP_VETO; 50%-75% for AMBER_STEPDOWN; 100% default trust for GREEN_CLEAR_TRUST; 125% STRICTLY for BOOST_ELIGIBLE_WAVE.',
    criteria: {
      '0%': 'RED_TRAP_VETO: hard structural trap.',
      '25%': 'Minimal probe: critical circuit-breaker headroom (<=15%).',
      '50%': 'AMBER_STEPDOWN: proactive budget step-down or capitulation washout probe.',
      '75%': 'Mild trim: high-ADX transitional swing or light same-direction step-down.',
      '100%': 'GREEN_CLEAR_TRUST default standard full size: clean aligned wave or winning pyramid.',
      '125%': 'BOOST_ELIGIBLE_WAVE only: zero-overlap dual-ADX>=22 sweet-spot structural open.',
    },
  },
  risk_severity: {
    type: 'score',
    instructions:
      'Rate composite stop-out hazard from Level 1 (lowest) to Level 5 (extreme). BOOST_ELIGIBLE_WAVE=Level 1; GREEN_CLEAR_TRUST=Level 2 (aligned bearish/expansion waves are Level 2, NOT high risk); AMBER_STEPDOWN=Level 3; RED_TRAP_VETO=Level 4-5.',
    criteria: [
      '1: BOOST_ELIGIBLE_WAVE fresh zero-overlap dual-ADX>=22 sweet-spot wave.',
      '2: GREEN_CLEAR_TRUST validated aligned trend or healthy swing entry.',
      '3: AMBER_STEPDOWN proactive budget damper or capitulation support probe.',
      '4: RED_TRAP_VETO low-ADX chop, paying-carry fade, cold counter-trend, or chase stack.',
      '5: RED_TRAP_VETO underwater martingale <= -1.0% or severe >=3/4 shock.',
    ],
  },
};

/**
 * v3.1.0-arena-fusion 外科手术精修 Skill 模板库（共 8 套正交互斥 Skill）：
 * - 完整保留 Sealed Holdout 20d 5/5 验真赚取正向 Alpha (+$769.02) 的五大风控与顺势核心 Skill；
 * - 精准根治 chop-whipsaw-filter 将滞后 56h 的 4h ADX < 18 凌驾于 strong_aligned 之上的深 V 错杀条款；
 * - 联动扩展 trend-resonance 允许 strong_aligned + 1h ADX >= 18 享受早期顺势主浪护航。
 */
export const ARENA_FUSION_SKILLS_V31: readonly SkillDefinition[] = ARENA_FUSION_SKILLS_V3.map(
  (skill) => {
    if (skill.skillId === 'chop-whipsaw-filter') {
      return {
        ...skill,
        version: ARENA_FUSION_V31_VERSION,
        name: '双周期低 ADX 震荡与弱 4h 逆势/分歧磨损过滤器',
        triggerDsl: {
          any: [
            // 分支 1：双周期死鱼震荡（仅保留挤压突破豁免）
            {
              all: [
                { field: 'marketV2.tf1h.adx14', op: 'lt', value: 18 },
                { field: 'marketV2.tf4h.adx14', op: 'lt', value: 18 },
                {
                  any: [
                    { field: 'marketV2.volatility.volRegime', op: 'neq', value: 'squeeze' },
                    {
                      field: 'marketV2.structure.breakoutState',
                      op: 'neq',
                      value: 'fresh_breakout_with_signal',
                    },
                  ],
                },
              ],
            },
            // 分支 2：弱 4h 叠加逆势/震荡分歧且 1h 尚未强势爆发
            {
              all: [
                { field: 'marketV2.tf4h.adx14', op: 'lt', value: 18 },
                {
                  field: 'marketV2.mtfAlignment',
                  op: 'in',
                  value: ['counter_htf_trend', 'chop_divergent'],
                },
                { field: 'marketV2.tf1h.adx14', op: 'lt', value: 22 },
              ],
            },
            // 分支 3：弱 1h 叠加逆势/震荡分歧
            {
              all: [
                { field: 'marketV2.tf1h.adx14', op: 'lt', value: 18 },
                {
                  field: 'marketV2.mtfAlignment',
                  op: 'in',
                  value: ['chop_divergent', 'counter_htf_trend'],
                },
              ],
            },
            // 分支 4：多币轮动号在分歧震荡中频繁换手
            {
              all: [
                { field: 'koiV2.styleTagPit', op: 'eq', value: 'multi_asset_rotator' },
                { field: 'marketV2.mtfAlignment', op: 'eq', value: 'chop_divergent' },
              ],
            },
          ],
        },
        promptBlockEn: [
          '[TRAP_VETO: chop-whipsaw-filter]',
          'Confirmed whipsaw chop: dual-TF dead ADX (<18 on both 1h & 4h without squeeze breakout), weak-4h counter/divergent structure before 1h breakout (<22), weak-1h non-aligned drift, or multi-asset rotator churn inside chop.',
          '- VERDICT: SKIP 0% (follow_edge <= 0.24, trap_risk >= 0.76, expected_rr_bucket Level 0-1, position_tier = 0%, risk_severity Level 4).',
        ].join('\n'),
        counterExamplesEn:
          '- Guardrail: Do NOT veto early strong_aligned V-turn launches (1h ADX >= 18) solely because lagging 4h ADX is still < 18.',
      };
    }
    if (skill.skillId === 'trend-resonance') {
      return {
        ...skill,
        version: ARENA_FUSION_V31_VERSION,
        name: '多空对称顺势主浪与早期共振启动护航器',
        triggerDsl: {
          all: [
            {
              field: 'marketV2.mtfAlignment',
              op: 'in',
              value: ['strong_aligned', 'pullback_in_htf_trend'],
            },
            {
              any: [
                { field: 'marketV2.tf4h.adx14', op: 'gte', value: 18 },
                {
                  all: [
                    { field: 'marketV2.mtfAlignment', op: 'eq', value: 'strong_aligned' },
                    { field: 'marketV2.tf1h.adx14', op: 'gte', value: 18 },
                  ],
                },
              ],
            },
            {
              field: 'behavior.intentType',
              op: 'in',
              value: [
                'initial_open',
                'winning_pyramid_add',
                'breakeven_scale_add',
                'flip_entry',
                'flat_reentry_add',
              ],
            },
          ],
        },
        promptBlockEn: [
          '[CLEAR_TRUST: trend-resonance]',
          'Validated trend alignment (4h ADX >= 18, OR early strong_aligned launch with 1h ADX >= 18, direction-symmetric across bullish and bearish waves). Expansion breakouts in aligned trends are continuation fuel, NOT ceiling resistance.',
          '- DEFAULT 1.00x LOCK (when high-conviction-sizing is NOT also active): follow_edge 0.80-0.88, trap_risk 0.08-0.16, position_tier = 100%, expected_rr_bucket = Level 2 (STRICTLY <= 2.4 to prevent accidental 1.25x overflow), risk_severity = Level 2.',
        ].join('\n'),
        counterExamplesEn:
          '- Trim mildly to 75% ONLY if TraderState is MIXED_RECOVERING or flat_reentry_add; NEVER over-skip early strong_aligned waves.',
      };
    }
    return {
      ...skill,
      version: ARENA_FUSION_V31_VERSION,
    };
  },
);

/** v3.1.0-arena-fusion 精修 5 题 Rubric（与放行早期强顺势启动浪语义 100% 自洽，保持冻结权重不变） */
export const DECISION_QUESTIONS_V31_FUSION: Decisions.CreateDecisionRequest['questions'] = {
  ...DECISION_QUESTIONS_V3_FUSION,
  follow_edge: {
    type: 'noul',
    instructions:
      'Signal comes from a pre-screened swing trader (innocent-until-proven-toxic positive prior). Under 5x leverage, 8% stop-loss, 15s delay and fees, judge net expected value: BOOST_ELIGIBLE_WAVE >=0.88; GREEN_CLEAR_TRUST 0.78-0.88; AMBER_STEPDOWN 0.60-0.72; RED_TRAP_VETO <=0.25.',
    criteria: {
      true_description:
        'GREEN_CLEAR_TRUST or BOOST_ELIGIBLE_WAVE: HTF-aligned trend (4h ADX>=18) or early strong_aligned launch (1h ADX>=18), expansion continuation breakout, healthy pullback, winning pyramid, or active swing without hard traps.',
      false_description:
        'RED_TRAP_VETO: dual-TF dead chop (1h & 4h ADX<18), weak-4h counter/divergent drift before 1h breakout, underwater martingale (<= -1.0%), tilt/weak counter-HTF fade, counter-macro PAYING_CARRY trap, severe >=3/4 shock, or non-winning chase stack.',
    },
  },
  trap_risk: {
    type: 'noul',
    instructions:
      'Probability this entry is a severe structural stop-out trap requiring skip. Anchor strictly: BOOST_ELIGIBLE_WAVE <=0.10; GREEN_CLEAR_TRUST 0.08-0.18; AMBER_STEPDOWN 0.22-0.32 (NOT a trap); RED_TRAP_VETO >=0.75.',
    criteria: {
      true_description:
        'Confirmed RED_TRAP_VETO: dual-TF dead chop, weak-4h counter/divergent whipsaw, underwater martingale <= -1.0%, revenge tilt, counter-macro PAYING_CARRY dead-cat bounce, severe shock, or overextended non-winning chase stacking.',
      false_description:
        'Clean aligned wave, early strong_aligned launch with active 1h ADX, expansion breakout continuation, healthy pullback, winning pyramid, or proactive budget step-down.',
    },
  },
};

function isSkillMatchResult(
  input: readonly SkillDefinition[] | SkillMatchResult,
): input is SkillMatchResult {
  return !Array.isArray(input) && 'matched' in input && Array.isArray(input.matched);
}

/** 零前视有效风格推导（沿用 PIT styleTagPit，并对低频长波段成长期补全） */
function resolveEffectiveStyleLabel(features: DecisionFeaturesV2): string {
  const { styleTagPit, overall } = features.koiV2;
  if (styleTagPit === 'trend_swing' || styleTagPit === 'breakout_momentum') {
    return 'TREND_SWING(ride_waves_pullbacks)';
  }
  if (styleTagPit === 'single_asset_specialist') {
    return 'SINGLE_SPECIALIST(focus_4h_structure)';
  }
  if (styleTagPit === 'multi_asset_rotator') {
    return 'MULTI_ROTATOR(strict_no_chop_churn)';
  }
  if (styleTagPit === 'mean_reversion_swing') {
    return 'MEAN_REVERSION(selective_sr)';
  }
  if (
    (overall.medianHoldMin ?? 0) >= 240 &&
    overall.netProfitFactor !== null &&
    overall.netProfitFactor >= 1.5
  ) {
    return 'TREND_SWING(low_freq_growth)';
  }
  return 'SWING_GENERAL';
}

function classifyIntentV3(features: DecisionFeaturesV2, isCleanTrust: boolean): string {
  const { intentType, unrealizedPnlAtSignalPct } = features.behavior;
  if (intentType === 'winning_pyramid_add') return 'WINNING_PYRAMID_ADD';
  if (intentType === 'losing_martingale_add') {
    if (unrealizedPnlAtSignalPct !== null && unrealizedPnlAtSignalPct <= -0.01) {
      return 'LOSING_MARTINGALE_ADD(<=-1.0%)';
    }
    return isCleanTrust ? 'SHALLOW_DIP_ADD(>-1.0%)' : 'SHALLOW_UNDERWATER_ADD';
  }
  if (intentType === 'initial_open' || intentType === 'flip_entry') return 'INITIAL_OPEN';
  if (intentType === 'flat_reentry_add') return 'FLAT_REENTRY_ADD';
  if (intentType === 'breakeven_scale_add') return 'BREAKEVEN_SCALE_ADD';
  return 'SCALE_ADD';
}

function classifyExtensionV3(chase: number | null): string {
  if (chase === null || !Number.isFinite(chase)) return 'NA';
  if (chase <= -3.5) return 'EXTREME_DIP(<=-3.5ATR)';
  if (chase <= -1.8) return 'DEEP_COUNTER(-3.5..-1.8ATR)';
  if (chase < -0.8) return 'PULLBACK(-1.8..-0.8ATR)';
  if (chase <= 1.8) return 'SWEET_SPOT(-0.8..+1.8ATR)';
  if (chase < 2.2) return 'EXTENDED(+1.8..+2.2ATR)';
  return 'OVEREXTENDED(>=+2.2ATR)';
}

function bucketAdxPairV3(adx1h: number | null, adx4h: number | null): string {
  if (adx1h === null || adx4h === null) return 'NA';
  if (adx1h < 18 && adx4h < 18) return 'DUAL_WEAK<18';
  if (adx4h < 18) return 'WEAK_4H<18';
  if (adx1h < 18) return 'WEAK_1H<18';
  if (adx1h >= 22 && adx4h >= 22) return 'DUAL_STRONG>=22';
  return 'ACTIVE>=18';
}

/** 多空对称条件支撑阻力 + 多周期结构投影（彻底平反强趋势宽带突破、揭露逆势破位飞刀） */
function classifyStructureV3(
  features: DecisionFeaturesV2,
  isCleanTrust: boolean,
  isCapitulationProbe: boolean,
): { mtf: string; condSr: string; rs: string } {
  const { marketV2, signal, behavior } = features;
  const a1 = marketV2.tf1h?.adx14 ?? null;
  const a4 = marketV2.tf4h?.adx14 ?? null;
  const mtfRaw = marketV2.mtfAlignment;
  const brk = marketV2.structure.breakoutState;
  const vol = marketV2.volatility.volRegime;
  const bbRank = marketV2.volatility.bbWidthPctRank7d;

  let mtf: string;
  if (isCapitulationProbe) {
    mtf = 'CAPITULATION_REVERSAL_ZONE';
  } else if (isCleanTrust) {
    if (mtfRaw === 'pullback_in_htf_trend') mtf = 'GOLDEN_HTF_PULLBACK';
    else if (mtfRaw === 'strong_aligned' && a4 !== null && a4 < 18 && (a1 ?? 0) >= 18) {
      mtf = 'EARLY_ALIGNED_LAUNCH';
    } else if (mtfRaw === 'strong_aligned' && (a1 ?? 0) >= 22 && (a4 ?? 0) >= 22) {
      mtf = 'DUAL_POWER_TREND';
    } else if (mtfRaw === 'strong_aligned') mtf = 'ALIGNED_HTF_TREND';
    else mtf = 'HIGH_ADX_TRANSITION';
  } else if (a1 !== null && a4 !== null && a1 < 18 && a4 < 18) {
    mtf = 'DEAD_CHOP_LOW_ADX';
  } else if (a4 !== null && a4 < 18) {
    if (mtfRaw === 'strong_aligned' && (a1 ?? 0) >= 18) {
      mtf = 'EARLY_ALIGNED_LAUNCH';
    } else {
      mtf = mtfRaw === 'strong_aligned' ? 'WEAK_4H_FAKEOUT' : 'WEAK_4H_CHOP';
    }
  } else if (a1 !== null && a1 < 18 && mtfRaw !== 'strong_aligned' && mtfRaw !== 'pullback_in_htf_trend') {
    mtf = 'DEAD_1H_CHOP_OR_BOUNCE';
  } else if (mtfRaw === 'counter_htf_trend') {
    mtf = 'COUNTER_HTF_TREND';
  } else if (mtfRaw === 'chop_divergent') {
    mtf = 'CHOP_DIVERGENT';
  } else if (mtfRaw === 'pullback_in_htf_trend') {
    mtf = 'GOLDEN_HTF_PULLBACK';
  } else {
    mtf = 'ALIGNED_HTF_TREND';
  }

  let condSr: string;
  if (isCapitulationProbe) {
    condSr = 'CAPITULATION_WASHOUT_SR';
  } else if (
    (mtfRaw === 'strong_aligned' || mtfRaw === 'pullback_in_htf_trend') &&
    (a4 ?? 0) >= 18 &&
    (brk === 'into_adverse_sr' || brk === 'fresh_breakout_with_signal')
  ) {
    const isExpanding = vol === 'expansion' || (bbRank !== null && bbRank >= 65);
    condSr = isExpanding ? 'EXPANSION_BREAKOUT_CONT' : 'TREND_BREAKOUT_CONT';
  } else if (
    mtfRaw === 'counter_htf_trend' &&
    (a4 ?? 0) >= 22 &&
    brk === 'near_favorable_sr' &&
    (behavior.chaseExtensionAtr1h ?? 0) > -3.5
  ) {
    condSr = 'COUNTER_BREAKDOWN_KNIFE';
  } else if (vol === 'squeeze' && brk === 'fresh_breakout_with_signal') {
    condSr = 'SQUEEZE_FRESH_BREAKOUT';
  } else if (brk === 'near_favorable_sr') {
    condSr = 'FAVORABLE_SR_ZONE';
  } else {
    condSr = 'NEUTRAL_RANGE';
  }

  // 信号方向对齐相对强弱（多单跑赢基准=LEADER，空单跑输基准=LEADER，100% 多空对称）
  let rs = 'NA';
  const rel = marketV2.relativeStrengthVsBtc;
  if (rel) {
    if (rel.isBenchmark) {
      rs = 'BENCHMARK';
    } else {
      const lead = rel.rs24hPct ?? rel.rs4hPct;
      if (lead !== null) {
        const dirAligned = (signal.side === 'buy' ? 1 : -1) * lead;
        rs = dirAligned >= 0.01 ? 'LEADER' : dirAligned <= -0.01 ? 'LAGGARD' : 'INLINE';
      }
    }
  }

  return { mtf, condSr, rs };
}

function classifyTraderEdgeV3(
  features: DecisionFeaturesV2,
  isCleanTrust: boolean,
  isCapitulationProbe: boolean,
): string {
  const { overall, byDirection, recentForm, accountUnrealizedPnlRatio } = features.koiV2;
  const { relSizeToMedian } = features.behavior;

  if (accountUnrealizedPnlRatio !== null && accountUnrealizedPnlRatio <= -0.15) {
    return 'HEAVY_UNDERWATER_ACCOUNT';
  }
  if (isCapitulationProbe) return 'PRE_SCREENED_CAPITULATION_PROBE';

  const sideWeak =
    byDirection.rtCount >= 3 &&
    byDirection.netProfitFactor !== null &&
    byDirection.netProfitFactor < 0.85;
  const sideStrong =
    byDirection.rtCount >= 3 &&
    byDirection.netProfitFactor !== null &&
    byDirection.netProfitFactor >= 1.5;
  const overallWeak =
    overall.rtCount >= 6 && overall.netProfitFactor !== null && overall.netProfitFactor < 0.85;
  const overallStrong =
    overall.rtCount >= 4 && overall.netProfitFactor !== null && overall.netProfitFactor >= 1.5;

  if (isCleanTrust) {
    if (overallWeak && sideStrong) return 'MIXED_RECOVERING';
    if (overallStrong || sideStrong) return 'PROVEN_HEALTHY';
    return 'PRE_SCREENED_INTACT';
  }

  const alignedMtf =
    features.marketV2.mtfAlignment === 'strong_aligned' ||
    features.marketV2.mtfAlignment === 'pullback_in_htf_trend';
  if (!alignedMtf && recentForm.streak <= -2 && (relSizeToMedian ?? 0) >= 1.8) {
    return 'TILT_OVERSIZED';
  }
  if (sideWeak) return 'WEAK_SAME_SIDE';
  if (overallWeak && !sideStrong) return 'WEAK_OVERALL';
  if (recentForm.streak <= -3 && !alignedMtf) return 'COLD_STREAK';
  if (overallStrong || sideStrong) return 'PROVEN_HEALTHY';
  return 'PRE_SCREENED_INTACT';
}

/** 牛熊 100% 对称宏观情绪 + 真实资金费 Carry + 匿名突发冲击编码 */
function classifyMacroCarryV3(features: DecisionFeaturesV2): {
  macroFlow: string;
  carry: string;
  crowd: string;
  shock: string;
} {
  const { signal, marketV2, intelV2 } = features;
  const fgCls = intelV2.fearGreedBucket?.classification ?? null;
  let macroFlow = 'NEUTRAL';
  if (fgCls) {
    if (signal.side === 'buy') {
      if (fgCls === 'greed' || fgCls === 'extreme_greed') macroFlow = 'ALIGNED';
      else if (fgCls === 'extreme_fear') macroFlow = 'COUNTER_EXTREME';
      else if (fgCls === 'fear') macroFlow = 'COUNTER';
    } else {
      if (fgCls === 'fear' || fgCls === 'extreme_fear') macroFlow = 'ALIGNED';
      else if (fgCls === 'extreme_greed') macroFlow = 'COUNTER_EXTREME';
      else if (fgCls === 'greed') macroFlow = 'COUNTER';
    }
  }

  const rate = marketV2.funding?.hourlyRate ?? null;
  let carry = 'FLAT_CARRY';
  if (rate !== null && Number.isFinite(rate)) {
    const signedCarry = signal.side === 'buy' ? -rate : rate; // >0 收息, <0 付费
    if (signedCarry > 1e-9) carry = 'RECEIVING_CARRY';
    else if (signedCarry < -1e-9) carry = 'PAYING_CARRY';
  }

  const aligned =
    marketV2.mtfAlignment === 'strong_aligned' ||
    marketV2.mtfAlignment === 'pullback_in_htf_trend';
  let crowd = 'NEUTRAL';
  if (
    marketV2.funding?.crowdingSide === 'crowded_with_signal' ||
    (carry === 'PAYING_CARRY' &&
      (macroFlow === 'COUNTER' || macroFlow === 'COUNTER_EXTREME') &&
      !aligned)
  ) {
    crowd = 'CROWDED_WITH_SIGNAL';
  } else if (macroFlow === 'COUNTER_EXTREME' && carry === 'RECEIVING_CARRY') {
    crowd = 'CAPITULATION_FUEL';
  } else if (carry === 'RECEIVING_CARRY' && aligned) {
    crowd = 'UNCROWDED_TAILWIND';
  }

  const mLv = intelV2.macroRiskLevel6h ?? 0;
  const sLv = intelV2.assetOrSectorShock6h ?? 0;
  const shock =
    intelV2.mediaCoverageMode !== 'unavailable' &&
    (mLv >= 3 || sLv >= 3) &&
    (intelV2.eventDirectionalBias === 'headwind' ||
      intelV2.eventDirectionalBias === 'two_way_shock')
      ? `ADVERSE_SHOCK(${intelV2.eventDirectionalBias.toUpperCase()})`
      : 'BENIGN';

  return { macroFlow, carry, crowd, shock };
}

function classifyPortfolioV3(features: DecisionFeaturesV2): { budget: string; dayState: string } {
  const {
    sameAssetExistingExposurePct,
    sameDirectionExposurePct,
    dailyPnlPct,
    distanceToDailyCircuitBreakerPct,
  } = features.portfolio;

  let budget = 'HEALTHY';
  if (distanceToDailyCircuitBreakerPct <= 0.1) budget = 'CB_CRITICAL(<=10%)';
  else if (distanceToDailyCircuitBreakerPct <= 0.25) budget = 'CB_TIGHT(<=25%)';
  else if (sameAssetExistingExposurePct >= 0.25) budget = 'SAME_ASSET_CAPPED(>=25%)';
  else if (sameAssetExistingExposurePct >= 0.15) budget = 'STEPDOWN_SAME_ASSET(15-24%)';
  else if (sameDirectionExposurePct >= 0.5) budget = 'SAME_DIR_CAPPED(>=50%)';
  else if (sameDirectionExposurePct >= 0.35) budget = 'STEPDOWN_SAME_DIR(35-49%)';

  let dayState = 'SAFE_NORMAL';
  if (dailyPnlPct >= 0.01) dayState = 'HOUSE_MONEY';
  else if (dailyPnlPct <= -0.03 || distanceToDailyCircuitBreakerPct <= 0.65) {
    dayState = 'DRAWDOWN_DAY';
  }

  return { budget, dayState };
}

/**
 * 10 路赛马终版融合高信噪比 Prompt Assembler（v3.0.0-arena-fusion）：
 * - 精炼 Prompt（~550–780 tokens），最多命中 2 个互斥核心 Skill，彻底根治概念分裂；
 * - 100% 多空对称、方向归一化、条件支撑阻力、零前视风格聚焦、牛熊对称 Carry；
 * - 不注入 RiskPreference（三档共享同一 promptHash），强制通过 371-Ticker 动态匿名化安检门。
 */
export function assembleDecisionPromptV3Fusion(
  features: DecisionFeaturesV2,
  matchedSkillsInput?: readonly SkillDefinition[] | SkillMatchResult,
  options: AssemblePromptV2Options = {},
): AssembledPromptV2 {
  const matchResult: SkillMatchResult =
    matchedSkillsInput === undefined
      ? matchDecisionSkills(features, ARENA_FUSION_SKILLS_V3, ARENA_FUSION_MAX_MATCHED_SKILLS)
      : isSkillMatchResult(matchedSkillsInput)
        ? matchedSkillsInput
        : {
            matched: matchedSkillsInput.slice(0, ARENA_FUSION_MAX_MATCHED_SKILLS),
            matchedSkillIds: matchedSkillsInput
              .slice(0, ARENA_FUSION_MAX_MATCHED_SKILLS)
              .map((s) => s.skillId),
            skillVersions: matchedSkillsInput
              .slice(0, ARENA_FUSION_MAX_MATCHED_SKILLS)
              .map((s) => s.version),
            suppressedSkills: [],
          };

  const matched = matchResult.matched.slice(0, ARENA_FUSION_MAX_MATCHED_SKILLS);
  const suppressedSkills: SuppressedSkill[] = matchResult.suppressedSkills;
  const matchedSkillIds = matched.map((s) => s.skillId);
  const skillVersions = matched.map((s) => s.version);

  const inferredVersion =
    matched[0]?.version && ARENA_FUSION_VERSIONS.has(matched[0].version)
      ? matched[0].version
      : ARENA_FUSION_ASSEMBLER_VERSION;
  const assemblerVersion = options.assemblerVersion ?? inferredVersion;
  const defaultQuestions =
    assemblerVersion === ARENA_FUSION_V31_VERSION
      ? DECISION_QUESTIONS_V31_FUSION
      : DECISION_QUESTIONS_V3_FUSION;
  const questions = options.questions ?? defaultQuestions;
  const questionsSchemaVersion = options.questionsSchemaVersion ?? assemblerVersion;

  const hasRedTrap = matchedSkillIds.some((id) => HARD_VETO_SKILL_IDS.has(id));
  const hasAmberStepdown = !hasRedTrap && matchedSkillIds.some((id) => AMBER_STEPDOWN_SKILL_IDS.has(id));
  const hasBoostWave = !hasRedTrap && !hasAmberStepdown && matchedSkillIds.includes('high-conviction-sizing');
  const isCleanTrust = !hasRedTrap && !hasAmberStepdown;
  const isCapitulationProbe =
    hasAmberStepdown &&
    features.marketV2.mtfAlignment === 'counter_htf_trend' &&
    features.behavior.intentType === 'initial_open' &&
    (features.behavior.chaseExtensionAtr1h ?? 0) <= -3.5 &&
    features.marketV2.structure.breakoutState === 'near_favorable_sr';

  const gateLine = hasRedTrap
    ? `[GATE] RED_TRAP_VETO (${matchedSkillIds.join(', ')}) -> DEFAULT SKIP 0%`
    : hasAmberStepdown
      ? `[GATE] AMBER_STEPDOWN (${matchedSkillIds.join(', ')}) -> SMOOTH 50%-75% STEP-DOWN (NOT a trap)`
      : hasBoostWave
        ? `[GATE] BOOST_ELIGIBLE_WAVE (${matchedSkillIds.join(', ')}) -> AUTHORIZED 125% FRESH DUAL-ADX SWEET-SPOT`
        : `[GATE] GREEN_CLEAR_TRUST (${matchedSkillIds.join(', ') || 'clear-prior'}) -> DEFAULT 100% LOCK (rr Level 2, no accidental 125%)`;

  const intentStr = classifyIntentV3(features, isCleanTrust);
  const extStr = classifyExtensionV3(features.behavior.chaseExtensionAtr1h);
  const struct = classifyStructureV3(features, isCleanTrust, isCapitulationProbe);
  const adxPair = bucketAdxPairV3(
    features.marketV2.tf1h?.adx14 ?? null,
    features.marketV2.tf4h?.adx14 ?? null,
  );
  const styleStr = resolveEffectiveStyleLabel(features);
  const traderEdge = classifyTraderEdgeV3(features, isCleanTrust, isCapitulationProbe);
  const macro = classifyMacroCarryV3(features);
  const port = classifyPortfolioV3(features);

  // 形态自适应正交压缩：
  // - RED_TRAP_VETO 聚焦核心毒源轴（去除正交无关的细碎尾数组合，仅保留反例豁免所需判别信息如 SQUEEZE_FRESH_BREAKOUT），
  //   消除高频拆单碎片并防止模型注意力稀释；
  // - GREEN / AMBER / BOOST 保留多周期条件 S/R、风格聚焦、对称 Carry 与主动梯度降配预算视图，并去除非关键噪声笛卡尔积。
  const redIntent =
    intentStr.startsWith('LOSING_MARTINGALE')
      ? 'LOSING_MARTINGALE_ADD'
      : intentStr === 'INITIAL_OPEN'
        ? 'INITIAL_OPEN'
        : 'NON_WINNING_ADD';
  const redExt =
    extStr.startsWith('OVEREXTENDED')
      ? 'OVEREXTENDED(>=+2.2ATR)'
      : extStr.startsWith('DEEP_COUNTER') || extStr.startsWith('EXTREME_DIP')
        ? 'DEEP_COUNTER(<=-1.8ATR)'
        : 'NORMAL_EXT';
  const redSr =
    struct.condSr === 'SQUEEZE_FRESH_BREAKOUT' || struct.condSr === 'COUNTER_BREAKDOWN_KNIFE'
      ? struct.condSr
      : 'STANDARD';
  const greenExt =
    extStr.startsWith('OVEREXTENDED')
      ? 'EXTENDED_MOMENTUM'
      : extStr.startsWith('PULLBACK') || extStr.startsWith('DEEP_COUNTER') || extStr.startsWith('EXTREME_DIP')
        ? 'PULLBACK_ZONE'
        : 'SWEET_SPOT';
  const greenIntent =
    intentStr === 'WINNING_PYRAMID_ADD'
      ? 'WINNING_PYRAMID_ADD'
      : intentStr === 'FLAT_REENTRY_ADD'
        ? 'FLAT_REENTRY_ADD'
        : 'CONSTRUCTIVE_ENTRY';
  const compactStyle =
    styleStr.startsWith('TREND_SWING')
      ? 'TREND_SWING(ride_waves)'
      : styleStr.startsWith('SINGLE_SPECIALIST')
        ? 'SINGLE_SPECIALIST(4h_struct)'
        : styleStr.startsWith('MULTI_ROTATOR')
          ? 'MULTI_ROTATOR(no_chop)'
          : 'SWING_GENERAL';

  const redCarryCrowd =
    macro.crowd === 'CROWDED_WITH_SIGNAL' || macro.carry === 'PAYING_CARRY'
      ? 'PAYING_OR_CROWDED'
      : 'NON_CROWDED';
  const greenMacroFlow = macro.macroFlow === 'ALIGNED' ? 'ALIGNED' : 'NON_ALIGNED';
  const greenCondSr =
    struct.condSr === 'EXPANSION_BREAKOUT_CONT' ||
    struct.condSr === 'TREND_BREAKOUT_CONT' ||
    struct.condSr === 'SQUEEZE_FRESH_BREAKOUT'
      ? 'BREAKOUT_CONT'
      : struct.condSr === 'CAPITULATION_WASHOUT_SR'
        ? 'CAPITULATION_WASHOUT_SR'
        : 'STANDARD_SR';
  const greenAdx = adxPair === 'DUAL_STRONG>=22' ? 'DUAL_STRONG>=22' : 'ACTIVE>=18';
  const portBudgetForLine = hasAmberStepdown
    ? port.budget
    : port.budget.startsWith('CB_')
      ? port.budget
      : 'HEALTHY';

  const contextHeader =
    '[CONTEXT] Anonymized pre-screened swing copy signal (up to 5x lev, 8% SL, 15s delay). Evaluate pure EV objectively.';

  const secLines = hasRedTrap
    ? [
        contextHeader,
        gateLine,
        `[SIGNAL] DIRECTIONAL_ENTRY | Intent=${redIntent} | Ext=${redExt}`,
        `[STRUCTURE] MTF=${struct.mtf} | ADX=${adxPair} | CondSR=${redSr}`,
        `[TRADER] Edge=${traderEdge}`,
        `[MACRO&CARRY] CarryCrowd=${redCarryCrowd} | Shock6h=${macro.shock}`,
      ]
    : hasBoostWave
      ? [
          gateLine,
          `[SIGNAL] DIRECTIONAL_ENTRY | Asset=${features.signal.assetClass} | Intent=${intentStr} | Ext=${extStr}`,
          `[STRUCTURE] MTF=${struct.mtf} | ADX=${adxPair} | CondSR=${struct.condSr} | RS=${struct.rs}`,
          `[TRADER] Style=${compactStyle} | Edge=${traderEdge}`,
          `[MACRO&CARRY] MacroFlow=${macro.macroFlow} | Carry=${macro.carry} | Crowd=${macro.crowd} | Shock6h=${macro.shock}`,
          `[PORTFOLIO] Budget=${port.budget}`,
        ]
      : [
          contextHeader,
          gateLine,
          `[SIGNAL] DIRECTIONAL_ENTRY | Intent=${greenIntent} | Ext=${greenExt}`,
          `[STRUCTURE] MTF=${struct.mtf} | ADX=${greenAdx} | CondSR=${greenCondSr}`,
          `[TRADER] Style=${compactStyle} | Edge=${traderEdge}`,
          `[MACRO&CARRY] MacroFlow=${greenMacroFlow} | Carry=${macro.carry} | Shock6h=${macro.shock}`,
          `[PORTFOLIO] Budget=${portBudgetForLine}`,
        ];

  const skillBlocks =
    matched.length > 0
      ? matched.map((s) =>
          s.counterExamplesEn.trim()
            ? `${s.promptBlockEn.trim()}\n${s.counterExamplesEn.trim()}`
            : s.promptBlockEn.trim(),
        )
      : [ARENA_FUSION_CLEAR_PRIOR_EN];

  const input = [...secLines, '', ...skillBlocks].join('\n');

  const qLines = Object.entries(questions).map(
    ([k, q]) => `- ${k} (${q.type}): ${q.instructions}`,
  );
  const promptInput = `${input}\n\n=== EVALUATION QUESTIONS (${questionsSchemaVersion}) ===\n${qLines.join('\n')}`;

  assertPromptAnonymized(promptInput, {
    dynamicTickers: options.dynamicTickers,
    universeTickers: options.universeTickers,
    signalCoin: features.signal.coin,
    signalWhalePx: features.signal.whalePxRaw,
    context: `prompt-assembler:${assemblerVersion}`,
  });

  const promptHash = createHash('sha256').update(input, 'utf8').digest('hex');
  const questionsJson = JSON.stringify(questions);
  const estimatedTokens = Math.ceil(promptInput.length / 4);

  return {
    input,
    questions,
    questionsJson,
    promptInput,
    promptHash,
    matchedSkillIds,
    skillVersions,
    suppressedSkills,
    assemblerVersion,
    questionsSchemaVersion,
    estimatedTokens,
  };
}

/** 判定一组 Skill 是否属于 V3 arena-fusion 融合体系（含 v3.0.0 与 v3.1.0） */
export function isArenaFusionSkillSet(skills: readonly SkillDefinition[]): boolean {
  return skills.length > 0 && skills.every((s) => ARENA_FUSION_VERSIONS.has(s.version));
}
