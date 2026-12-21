import { createHash } from 'node:crypto';
import type { Decisions } from '@google/genai';
import { assertPromptAnonymized } from './anonymizer.js';
import { assembleRefinedDecisionPrompt, isRefinedSkillVersion } from './refined-skills.js';
import type { SkillDecisionFeatures, SliceStats, TimeframeStats } from './rich-features.js';
import { SKILL_DECISION_QUESTIONS, SKILL_QUESTIONS_SCHEMA_VERSION } from './skill-model.js';
import type { SkillDefinition, SkillMatchResult, SuppressedSkill } from './skills.js';

export const PROMPT_ASSEMBLER_VERSION = 'baseline';

/** 当无任何专项 Skill 命中时挂载的精简基准准则（100% 匿名化） */
export const BASE_NEUTRAL_RUBRIC_EN = [
  '[BASE NEUTRAL RUBRIC]',
  '- No specialized hazard or conviction skill matched. Input comes from a pre-screened swing trader, so baseline prior is mildly constructive unless a clear structural flaw exists.',
  '- CONSISTENCY RULE: When no red-card skill is active and you judge follow_edge >= 0.58, keep trap_risk <= 0.35 AND risk_severity <= 3.5 (Level 2-3); never output contradictory high follow_edge alongside high trap_risk or Level 4+ risk.',
  '- On counter_htf_trend without martingale: if ChaseExtension >= +0.5 ATR (chasing a counter-trend bounce), trim strictly to 0%-25%; if ChaseExtension <= +0.2 ATR (support-zone entry or calm mean-reversion open) by a trader with overall NetPF >= 1.2 or recovering Last5 (2+ wins), allow 50%-75%.',
].join('\n');

export interface AssemblePromptOptions {
  /** 动态注入全量 371+ HL 永续与 HIP-3 Ticker，供内置匿名化安检门扫描 */
  dynamicTickers?: ReadonlySet<string> | readonly string[];
  /** 与 anonymizer 兼容的别名 */
  universeTickers?: ReadonlySet<string> | readonly string[];
  /** 可选覆盖组装器版本号，默认 PROMPT_ASSEMBLER_VERSION */
  assemblerVersion?: string;
  /** 可选覆盖问题集与 schema 版本，默认 SKILL_DECISION_QUESTIONS */
  questions?: Decisions.CreateDecisionRequest['questions'];
  questionsSchemaVersion?: string;
}

export interface AssembledPrompt {
  /** 发给 gemini-decision-2 的 6 段 100% 匿名化文本（不含 RiskPreference，三档共享同一哈希） */
  input: string;
  /** 本次调用的 5 题正交问题集（SKILL_DECISION_QUESTIONS） */
  questions: Decisions.CreateDecisionRequest['questions'];
  /** 序列化后的完整问题集 JSON（供落盘 CH model_decisions.questions_json） */
  questionsJson: string;
  /** 含问题摘要的完整审计文本 */
  promptInput: string;
  /** sha256(input)，用于离线回测幂等缓存与三档共享验证 */
  promptHash: string;
  matchedSkillIds: string[];
  skillVersions: string[];
  suppressedSkills: SuppressedSkill[];
  assemblerVersion: string;
  questionsSchemaVersion: string;
  estimatedTokens: number;
}

function fmtSignedPct(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  const pct = v * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(digits)}%`;
}

function fmtUnsignedPct(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  return `${(v * 100).toFixed(digits)}%`;
}

function fmtSignedNum(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

function fmtRelativeAge(asOfMs: number, tsMs: number | null): string {
  if (tsMs === null || !Number.isFinite(tsMs)) return 'N/A';
  const diffMin = Math.max(0, Math.round((asOfMs - tsMs) / 60_000));
  if (diffMin < 120) return `${diffMin}min ago`;
  const diffHours = diffMin / 60;
  if (diffHours < 72) return `${diffHours.toFixed(1)}h ago`;
  return `${(diffHours / 24).toFixed(1)}d ago`;
}

function fmtHoldMin(min: number | null): string {
  if (min === null || !Number.isFinite(min)) return 'N/A';
  if (min < 90) return `${Math.round(min)}m`;
  return `${(min / 60).toFixed(1)}h`;
}

function fmtRatioCapped(v: number | null, cap = 99, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  if (v > cap) return `>${cap}x`;
  if (v < -cap) return `<-${cap}x`;
  return `${v.toFixed(digits)}x`;
}

function fmtMetricCapped(v: number | null, cap = 99.9, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  if (v > cap) return `>${cap.toFixed(1)}`;
  if (v < -cap) return `<-${cap.toFixed(1)}`;
  return v.toFixed(digits);
}

function fmtSliceBrief(label: string, s: SliceStats): string {
  if (s.rtCount === 0) return `${label}: 0 RTs (insufficient)`;
  const suffix = s.sampleSufficient ? '' : ' [small-sample]';
  return `${label}: ${s.rtCount} RTs, WR ${fmtUnsignedPct(s.winRate, 1)}, NetPF ${fmtMetricCapped(s.netProfitFactor)}${suffix}`;
}

function fmtTf(label: string, tf: TimeframeStats | null, side?: 'buy' | 'sell'): string {
  if (!tf) return `${label}: N/A`;
  const emaVal = tf.emaSlopeBps === null ? null : Math.round(tf.emaSlopeBps);
  const ema =
    emaVal === null
      ? 'N/A'
      : Math.abs(emaVal) > 999
        ? `${emaVal >= 0 ? '+999' : '-999'}bps+`
        : `${emaVal >= 0 ? '+' : ''}${emaVal}bps`;
  const adx = tf.adx14 === null ? 'N/A' : `${Math.round(tf.adx14)}`;
  const atr = tf.atrPct === null ? 'N/A' : fmtUnsignedPct(tf.atrPct, 2);
  let fadeTag = '';
  if (side && tf.retShort !== null && Number.isFinite(tf.retShort)) {
    const alignedRet = (side === 'buy' ? 1 : -1) * tf.retShort;
    if (alignedRet <= -0.01) fadeTag = ', fading-vs-signal';
    else if (alignedRet >= 0.01) fadeTag = ', confirming-signal';
  }
  return `${label}: ${fmtSignedPct(tf.retShort, 1)} (dir ${tf.direction}${fadeTag}, EMA ${ema}, ADX ${adx}, ATR ${atr})`;
}

function describeChaseTag(chase: number | null): string {
  if (chase === null) return '';
  if (chase >= 2.2) return ' (overextended)';
  if (chase <= -2.2) return ' (deep counter-extension)';
  if (chase >= -0.5 && chase <= 1.2) return ' (healthy)';
  return '';
}

function describeFundingTrend(delta8h: number | null): string {
  if (delta8h === null) return 'flat';
  if (delta8h >= 0.00005) return 'rising';
  if (delta8h <= -0.00005) return 'falling';
  return 'flat';
}

function describeSentimentShift(shift: number | null): string {
  if (shift === null) return 'N/A';
  if (shift <= -0.3) return 'sharp deterioration';
  if (shift <= -0.1) return 'softening';
  if (shift >= 0.3) return 'sharp improvement';
  if (shift >= 0.1) return 'improving';
  return 'flat';
}

function isSkillMatchResult(
  input: readonly SkillDefinition[] | SkillMatchResult,
): input is SkillMatchResult {
  return !Array.isArray(input) && 'matched' in input && Array.isArray(input.matched);
}

/**
 * 决策机器人 实时提示词组装器 + 静态匿名化安检门：
 * 1. 生成固定 6 段高信噪比 100% 匿名化文本（不注入 RiskPreference，消除双重偏移且三档共享 promptHash）；
 * 2. 内置强制执行 assertPromptAnonymized（扫描动态 371+ Ticker / 地址 / 年份 / 月份 / 绝对价格 / 原文实体）；
 * 3. 输出确定性 promptHash = sha256(input)、questionsJson、matchedSkillIds、skillVersions 与 estimatedTokens。
 */
export function assembleDecisionPrompt(
  features: SkillDecisionFeatures,
  matchedSkillsInput: readonly SkillDefinition[] | SkillMatchResult,
  options: AssemblePromptOptions = {},
): AssembledPrompt {
  const matchedSkills = isSkillMatchResult(matchedSkillsInput)
    ? matchedSkillsInput.matched
    : matchedSkillsInput;
  const suppressedSkills = isSkillMatchResult(matchedSkillsInput)
    ? matchedSkillsInput.suppressedSkills
    : [];

  const assemblerVersion = options.assemblerVersion ?? PROMPT_ASSEMBLER_VERSION;
  if (isRefinedSkillVersion(assemblerVersion)) {
    return assembleRefinedDecisionPrompt(features, matchedSkillsInput, options);
  }
  const questions = options.questions ?? SKILL_DECISION_QUESTIONS;
  const questionsSchemaVersion = options.questionsSchemaVersion ?? SKILL_QUESTIONS_SCHEMA_VERSION;

  const { signal, koi, behavior, market, intel, portfolio } = features;
  const sideLabel = signal.side === 'buy' ? 'LONG' : 'SHORT';

  // Section 1: Signal & Trader Action Semantics
  const relSizeText =
    behavior.relSizeToMedian === null
      ? 'N/A'
      : `${fmtRatioCapped(behavior.relSizeToMedian)} median${
          behavior.relSizePctRank30d !== null ? ` (P${Math.round(behavior.relSizePctRank30d)})` : ''
        }`;
  const sec1 = [
    '=== [1] SIGNAL & TRADER ACTION SEMANTICS (anonymized, point-in-time) ===',
    `Action: ${signal.action.toUpperCase()} ${sideLabel} | AssetClass: ${signal.assetClass} perpetual | TraderLev: ${signal.whaleLeverage === null ? 'unknown' : `${signal.whaleLeverage}x`} | RelSize: ${relSizeText}`,
    `Intent: ${behavior.intentType.toUpperCase()} | ExistingPosUPnL: ${fmtSignedPct(behavior.unrealizedPnlAtSignalPct, 1)} | AdverseMove: ${behavior.adverseMoveAtr1h === null ? 'N/A' : `${behavior.adverseMoveAtr1h.toFixed(2)} ATR`} | AddIndexInRound: #${behavior.pyramidAddCount} | PosExpansion: ${fmtRatioCapped(behavior.positionScaleRatio)}`,
    `ChaseExtension(vs 1h EMA20): ${behavior.chaseExtensionAtr1h === null ? 'N/A' : `${fmtSignedNum(behavior.chaseExtensionAtr1h, 2)} ATR${describeChaseTag(behavior.chaseExtensionAtr1h)}`} | LastTradeAge: ${fmtRelativeAge(features.asOfMs, koi.lastFillTimeMs)}`,
  ];

  // Section 2: Trader Point-In-Time Specialized Profile
  const last5Text =
    koi.recentForm.last5Outcomes.length > 0
      ? `[${koi.recentForm.last5Outcomes.join(',')}]`
      : 'N/A';
  const streakText =
    koi.recentForm.streak > 0
      ? `+${koi.recentForm.streak}`
      : koi.recentForm.streak <= -3
        ? `${koi.recentForm.streak} (cold)`
        : `${koi.recentForm.streak}`;
  const accUpnlTag =
    koi.accountUnrealizedPnlRatio !== null && koi.accountUnrealizedPnlRatio <= -0.15
      ? ' (heavy underwater)'
      : '';
  const sec2 = [
    `=== [2] TRADER POINT-IN-TIME SPECIALIZED PROFILE (past ${koi.lookbackDays}d, closed RTs before t only) ===`,
    `Tier(PIT): ${koi.tierPit} | Style(PIT): ${koi.styleTagPit} | Overall: ${koi.overall.rtCount} RTs, ${koi.overall.tradesPerDay.toFixed(1)}/d, HoldMed ${fmtHoldMin(koi.overall.medianHoldMin)}, WR ${fmtUnsignedPct(koi.overall.winRate, 1)}, NetPF ${fmtMetricCapped(koi.overall.netProfitFactor)}, Payoff ${fmtMetricCapped(koi.overall.payoffRatio)}${koi.fillsTruncated ? ' [truncated]' : ''}`,
    fmtSliceBrief(`Same AssetClass(${signal.assetClass})`, koi.byAssetClass),
    fmtSliceBrief(`Same Side(${sideLabel})`, koi.byDirection),
    fmtSliceBrief(`Same Regime(${koi.currentRegimeBucket1h})`, koi.byRegime),
    `RecentForm: Last5=${last5Text}, Streak=${streakText}, Recent30dDD=${fmtSignedPct(koi.recentForm.drawdownFromPeak30dPct, 1)}, AccountUPnL=${fmtSignedPct(koi.accountUnrealizedPnlRatio, 1)}${accUpnlTag}`,
  ];

  // Section 3: Multi-Timeframe Closed Market Structure (never mention benchmark coin ticker!)
  let rsLine: string;
  if (!market.relativeStrengthVsBtc) {
    rsLine = 'RelStrengthVsBenchmark: N/A';
  } else if (market.relativeStrengthVsBtc.isBenchmark) {
    rsLine = 'RelStrengthVsBenchmark: BENCHMARK_ASSET';
  } else {
    const r4 = market.relativeStrengthVsBtc.rs4hPct;
    const r24 = market.relativeStrengthVsBtc.rs24hPct;
    const leadRef = r24 ?? r4;
    const tag =
      leadRef === null
        ? ''
        : leadRef >= 0.01
          ? ' [outperforming]'
          : leadRef <= -0.01
            ? ' [underperforming]'
            : ' [inline]';
    rsLine = `RelStrengthVsBenchmark: ${fmtSignedPct(r4, 1)} (4h), ${fmtSignedPct(r24, 1)} (24h)${tag}`;
  }

  const volRankStr =
    market.volatility.vol1hPctRank7d === null
      ? 'N/A'
      : `P${Math.round(market.volatility.vol1hPctRank7d)}`;
  const bbRankStr =
    market.volatility.bbWidthPctRank7d === null
      ? 'N/A'
      : `P${Math.round(market.volatility.bbWidthPctRank7d)}`;
  const rangeStr = `24h=${market.structure.posInRange24h === null ? 'N/A' : market.structure.posInRange24h.toFixed(2)}, 7d=${market.structure.posInRange7d === null ? 'N/A' : market.structure.posInRange7d.toFixed(2)} [${market.structure.breakoutState.toUpperCase()}]`;

  const annPct = market.funding ? Math.round(market.funding.annualizedPct) : 0;
  const annStr =
    Math.abs(annPct) > 999
      ? `${annPct >= 0 ? '+999' : '-999'}%+`
      : `${annPct >= 0 ? '+' : ''}${annPct}%`;
  const fundingLine = market.funding
    ? `Funding(hourly): ${market.funding.hourlyRate >= 0 ? '+' : ''}${(market.funding.hourlyRate * 100).toFixed(4)}% (ann ${annStr}, 7d ${market.funding.pctRank7d === null ? 'N/A' : `P${Math.round(market.funding.pctRank7d)}`}, ${describeFundingTrend(market.funding.delta8h)}) [${market.funding.crowdingSide.toUpperCase()}]`
    : 'Funding(hourly): N/A';

  const lagLine = `DataLag: 15m=${market.tf15m ? `${market.tf15m.lagMinutes}m` : 'N/A'}, 1h=${market.tf1h ? `${market.tf1h.lagMinutes}m` : 'N/A'}, 4h=${market.tf4h ? `${market.tf4h.lagMinutes}m` : 'N/A'}`;

  const sec3 = [
    '=== [3] MULTI-TIMEFRAME CLOSED MARKET STRUCTURE (strictly closed bars <= t) ===',
    `MTF_Alignment: ${market.mtfAlignment.toUpperCase()}`,
    `${fmtTf('15m(2h)', market.tf15m, signal.side)} | ${fmtTf('1h(6h)', market.tf1h, signal.side)} | ${fmtTf('4h(24h)', market.tf4h, signal.side)}`,
    rsLine,
    `VolState: ${market.volatility.volRegime.toUpperCase()} (vol${volRankStr}, bbWidth${bbRankStr}) | RangePos: ${rangeStr}`,
    `${fundingLine} | ${lagLine}`,
  ];

  // Section 4: Anonymized Macro & Sector Intel
  const fgText = intel.fearGreedBucket
    ? `${intel.fearGreedBucket.rangeLabel} (${intel.fearGreedBucket.classification}, ${intel.fearGreedBucket.change24hDirection})`
    : 'N/A';
  const zText =
    intel.newsVolumeZScore6h === null
      ? intel.mediaCoverageMode === 'macro_and_exchange_only'
        ? 'N/A (sparse feed)'
        : 'N/A'
      : `${fmtSignedNum(intel.newsVolumeZScore6h, 2)}σ`;
  const sec4 = [
    '=== [4] ANONYMIZED MACRO & SECTOR INTEL (strictly effective_available_at_ms <= t) ===',
    `IntelCoverage: ${intel.mediaCoverageMode.toUpperCase()} | MacroShock6h: ${intel.macroRiskLevel6h === null ? 'N/A' : `${intel.macroRiskLevel6h}/4`} | Target/SectorShock6h: ${intel.assetOrSectorShock6h === null ? 'N/A' : `${intel.assetOrSectorShock6h}/4`} | DominantEvent6h: ${intel.dominantEventCategory6h}`,
    `Sentiment: 6h=${fmtSignedNum(intel.sentiment6h, 2)}, 24h=${fmtSignedNum(intel.sentiment24h, 2)} (${describeSentimentShift(intel.sentimentShift)}) | NewsBurstZ: ${zText} | IntelBiasForSignal: ${intel.eventDirectionalBias.toUpperCase()}`,
    `MarketFearGreed: ${fgText}`,
  ];

  // Section 5: Follower Portfolio & Risk Budget (严禁写入 riskPreference!)
  const sec5 = [
    '=== [5] FOLLOWER PORTFOLIO & RISK BUDGET (objective risk state; profile threshold applied post-model) ===',
    `MarginUsed: ${fmtUnsignedPct(portfolio.totalMarginUtilizationPct, 0)} | SameDirExposure: ${fmtUnsignedPct(portfolio.sameDirectionExposurePct, 0)} | SameAssetSameDir: ${fmtUnsignedPct(portfolio.sameAssetExistingExposurePct, 0)} | OpenPositions: ${portfolio.openPositionsCount}`,
    `DailyPnL(incl.UPnL): ${fmtSignedPct(portfolio.dailyPnlPct, 1)} | CircuitBreakerHeadroom: ${fmtUnsignedPct(portfolio.distanceToDailyCircuitBreakerPct, 0)} left | MaxAllowedMult: ${portfolio.userMaxAllowedMultiplier.toFixed(2)}x (hard-capped by single-margin limit)`,
  ];

  // Section 6: Active Decision Skills
  const matchedSkillIds = matchedSkills.map((s) => s.skillId);
  const skillVersions = matchedSkills.map((s) => s.version);
  const headerTag =
    matchedSkills.length > 0
      ? `${matchedSkills.length} matched: ${matchedSkills.map((s) => `${s.skillId}@${s.version}`).join(', ')}`
      : '0 matched: base-neutral-rubric';

  const skillBlocks =
    matchedSkills.length > 0
      ? matchedSkills.map((s) =>
          s.counterExamplesEn.trim()
            ? `${s.promptBlockEn.trim()}\n${s.counterExamplesEn.trim()}`
            : s.promptBlockEn.trim(),
        )
      : [BASE_NEUTRAL_RUBRIC_EN];

  const sec6 = [`=== [6] ACTIVE DECISION SKILLS (${headerTag}) ===`, ...skillBlocks];

  const input = [...sec1, '', ...sec2, '', ...sec3, '', ...sec4, '', ...sec5, '', ...sec6].join('\n');

  const qLines = Object.entries(questions).map(
    ([k, q]) => `- ${k} (${q.type}): ${q.instructions}`,
  );
  const promptInput = `${input}\n\n=== EVALUATION QUESTIONS (${questionsSchemaVersion}) ===\n${qLines.join('\n')}`;

  // 强制静态匿名化安检门：任何真实币名 / 地址 / 年份 / 月份 / 绝对价格 / 原文实体泄露均立即阻断！
  assertPromptAnonymized(promptInput, {
    dynamicTickers: options.dynamicTickers,
    universeTickers: options.universeTickers,
    signalCoin: signal.coin,
    signalWhalePx: signal.whalePxRaw,
    context: 'prompt-assembler-v2',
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
