import type { Pool } from 'pg';
import type { ExperimentAttributionSummary } from './attribution.js';

const DAY_MS = 86_400_000;

/** 标准三段时序切分配置（与三方规范 100% 对齐：42d / 28d / 20d = 90d） */
export interface ThreeWaySplitConfig {
  discoveryDays?: number;
  validationDays?: number;
  holdoutDays?: number;
}

export interface TimeWindowSplit {
  split: 'train' | 'validation' | 'sealed_holdout';
  startMs: number;
  endMs: number;
  days: number;
}

export interface StandardThreeWaySplit {
  totalDays: number;
  anchorEndMs: number;
  discovery: TimeWindowSplit;
  validation: TimeWindowSplit;
  sealedHoldout: TimeWindowSplit;
}

export interface WalkForwardFold {
  foldIndex: number;
  trainStartMs: number;
  trainEndMs: number;
  testStartMs: number;
  testEndMs: number;
  trainDays: number;
  testDays: number;
}

/** 盲跟 / 候选策略统一绩效指标快照（落盘 research.experiment_rounds） */
export interface StrategyMetricsSnapshot {
  initialCapitalUsdc: number;
  finalEquityUsdc: number;
  netPnlUsdc: number;
  returnPct: number;
  maxDrawdownPct: number;
  calmarRatio: number;
  sharpeRatio: number;
  profitFactor: number | null;
  winRatePct: number;
  closedTrades: number;
  evaluatedSignals: number;
}

/** 相对盲跟的增量与诊断指标（落盘 delta_vs_blind） */
export interface DeltaVsBlindMetrics {
  alphaReturnPp: number;
  alphaPnlUsdc: number;
  mddReductionPp: number;
  mddRelativeReductionPct: number;
  calmarDelta: number;
  sharpeDelta: number;
  vwFnr: number;
  vwTnr: number;
  boostCount: number;
  boostAlphaUsdc: number;
  halfSizeClusterRatio: number;
  positionEntropy: number;
}

/** 决策助手 Promotion Gate（版本晋级闸门）阈值配置 */
export interface DecisionPromotionGateConfig {
  /** OOS 最小评估信号数门槛 */
  minEvaluatedSignals?: number;
  /** OOS 最小闭环交易数门槛 */
  minClosedTrades?: number;
  /** 相对盲跟净收益率 Alpha 最低下限（百分点，默认严格 > 0） */
  minAlphaReturnPp?: number;
  /** 是否要求风险调整收益（Calmar 或 Sharpe）严格提升 */
  requireRiskAdjustedImprovement?: boolean;
  /** 最大允许 MDD 恶化幅度（百分点，默认 0 = 绝不允许恶化） */
  maxMddDeteriorationPp?: number;
  /** 金额加权错杀率上限（默认 0.25 = 25%） */
  maxVwFnr?: number;
  /** 金额加权拦截率下限（默认 0.20 = 20%，无亏损单时豁免） */
  minVwTnr?: number;
  /** 启用 1.25x 放大档时，放大档净 Alpha 贡献是否必须 >= 0 */
  requireNonNegativeBoostAlpha?: boolean;
  /** 是否强制要求通过零未来函数投毒审计 */
  requireLeakageAuditPassed?: boolean;
}

export interface PromotionGateCheckItem {
  name: string;
  passed: boolean;
  actual: string;
  threshold: string;
  message: string;
}

export interface PromotionGateVerdict {
  decision: 'pending_approval' | 'rejected';
  passed: boolean;
  checks: PromotionGateCheckItem[];
  failedReasons: string[];
  markdownReport: string;
}

export type ExperimentRoundType =
  | 'koi_ruleset_oos'
  | 'decision_skills_tuning'
  | 'decision_holdout_eval'
  | 'end_to_end_replay';

export type ExperimentDatasetSplit = 'train' | 'validation' | 'sealed_holdout';

export type ExperimentRoundStatus = 'pending' | 'running' | 'completed' | 'failed' | 'invalidated';

/** PG research.experiment_rounds DTO */
export interface ExperimentRoundDto {
  id: string;
  roundCode: string;
  experimentType: ExperimentRoundType;
  datasetSplit: ExperimentDatasetSplit;
  holdoutConsumed: boolean;
  windowStartMs: number;
  windowEndMs: number;
  koiRulesetVersion: string | null;
  assemblerVersion: string | null;
  questionsSchemaVersion: string | null;
  activeSkillVersions: Array<{ skill_id: string; version: string }>;
  sizingFormulaParams: Record<string, unknown>;
  hypothesis: string;
  status: ExperimentRoundStatus;
  blindBaselineMetrics: StrategyMetricsSnapshot | null;
  candidateMetrics: StrategyMetricsSnapshot | null;
  deltaVsBlind: DeltaVsBlindMetrics | null;
  errorAttributionSummary: Record<string, unknown> | null;
  leakageAuditPassed: boolean;
  leakageAuditReport: Record<string, unknown> | null;
  wikiPagePath: string | null;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

/** 盲测物理唯一锁冲突异常（绝不可绕过！） */
export class SealedHoldoutLockError extends Error {
  readonly experimentType: ExperimentRoundType;
  readonly windowStartMs: number;
  readonly windowEndMs: number;

  constructor(experimentType: ExperimentRoundType, windowStartMs: number, windowEndMs: number) {
    super(
      `物理盲测锁阻断（uq_experiment_rounds_sealed_holdout_once）：${experimentType} 在窗口 [${windowStartMs}, ${windowEndMs}] 的 Sealed Holdout 已被消费，严禁重复偷看或二次调参！`,
    );
    this.name = 'SealedHoldoutLockError';
    this.experimentType = experimentType;
    this.windowStartMs = windowStartMs;
    this.windowEndMs = windowEndMs;
  }
}

function round(val: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

/**
 * 计算铁板三段时序切分：Discovery 42d / Validation 28d / Sealed Holdout 20d（共 90 天）
 * 后两段合计 48 天，完整落在 Hyperliquid 15m K 线 ~52 天覆盖窗内。
 */
export function computeStandardThreeWaySplit(
  anchorEndMs: number,
  config: ThreeWaySplitConfig = {},
): StandardThreeWaySplit {
  if (!Number.isFinite(anchorEndMs) || anchorEndMs <= 0) {
    throw new Error(`无效锚点结束时间: ${anchorEndMs}`);
  }
  const discoveryDays = config.discoveryDays ?? 42;
  const validationDays = config.validationDays ?? 28;
  const holdoutDays = config.holdoutDays ?? 20;
  if (discoveryDays <= 0 || validationDays <= 0 || holdoutDays <= 0) {
    throw new Error('三段切分天数必须全部为正数');
  }

  const endMs = Math.floor(anchorEndMs);
  const holdoutStartMs = endMs - holdoutDays * DAY_MS;
  const valStartMs = holdoutStartMs - validationDays * DAY_MS;
  const discoveryStartMs = valStartMs - discoveryDays * DAY_MS;

  return {
    totalDays: discoveryDays + validationDays + holdoutDays,
    anchorEndMs: endMs,
    discovery: {
      split: 'train',
      startMs: discoveryStartMs,
      endMs: valStartMs,
      days: discoveryDays,
    },
    validation: {
      split: 'validation',
      startMs: valStartMs,
      endMs: holdoutStartMs,
      days: validationDays,
    },
    sealedHoldout: {
      split: 'sealed_holdout',
      startMs: holdoutStartMs,
      endMs,
      days: holdoutDays,
    },
  };
}

/**
 * 计算滚动 Walk-Forward 切分（默认在 Discovery + Validation 70 天内滚动 3 折：28d 训练 -> 14d 测试，步长 14d）
 * 硬约束：严禁任何一折跨越 validationEndMs 触碰 Sealed Holdout！
 */
export function computeWalkForwardFolds(params: {
  discoveryStartMs: number;
  validationEndMs: number;
  trainDays?: number;
  testDays?: number;
  stepDays?: number;
}): WalkForwardFold[] {
  const trainDays = params.trainDays ?? 28;
  const testDays = params.testDays ?? 14;
  const stepDays = params.stepDays ?? 14;
  if (trainDays <= 0 || testDays <= 0 || stepDays <= 0) {
    throw new Error('Walk-Forward 窗口天数与步长必须大于 0');
  }

  const trainMs = trainDays * DAY_MS;
  const testMs = testDays * DAY_MS;
  const stepMs = stepDays * DAY_MS;

  const folds: WalkForwardFold[] = [];
  let cursor = Math.floor(params.discoveryStartMs);
  let foldIndex = 1;
  while (cursor + trainMs + testMs <= params.validationEndMs) {
    const trainStartMs = cursor;
    const trainEndMs = cursor + trainMs;
    const testStartMs = trainEndMs;
    const testEndMs = testStartMs + testMs;
    folds.push({
      foldIndex,
      trainStartMs,
      trainEndMs,
      testStartMs,
      testEndMs,
      trainDays,
      testDays,
    });
    cursor += stepMs;
    foldIndex += 1;
  }
  return folds;
}

/**
 * 计算相对盲跟的 Delta 汇总
 */
export function computeDeltaVsBlind(
  blind: StrategyMetricsSnapshot,
  candidate: StrategyMetricsSnapshot,
  attribution: ExperimentAttributionSummary,
): DeltaVsBlindMetrics {
  const alphaReturnPp = round(candidate.returnPct - blind.returnPct, 2);
  const alphaPnlUsdc = round(candidate.netPnlUsdc - blind.netPnlUsdc, 2);
  const mddReductionPp = round(blind.maxDrawdownPct - candidate.maxDrawdownPct, 2);
  const mddRelativeReductionPct =
    blind.maxDrawdownPct > 0.01
      ? round(((blind.maxDrawdownPct - candidate.maxDrawdownPct) / blind.maxDrawdownPct) * 100, 2)
      : candidate.maxDrawdownPct <= blind.maxDrawdownPct
        ? 0
        : -100;

  return {
    alphaReturnPp,
    alphaPnlUsdc,
    mddReductionPp,
    mddRelativeReductionPct,
    calmarDelta: round(candidate.calmarRatio - blind.calmarRatio, 4),
    sharpeDelta: round(candidate.sharpeRatio - blind.sharpeRatio, 4),
    vwFnr: attribution.vwFnr,
    vwTnr: attribution.vwTnr,
    boostCount: attribution.boostStats.count,
    boostAlphaUsdc: attribution.boostStats.alphaPnlUsdc,
    halfSizeClusterRatio: attribution.positionDistribution.halfSizeClusterRatio,
    positionEntropy: attribution.positionDistribution.shannonEntropy,
  };
}

/**
 * 决策助手版本晋级闸门（Promotion Gate）：
 * 仅当样本量达标、零前视审计通过、OOS 相对盲跟 Alpha > 0、风险调整收益提升、MDD 不恶化、
 * 错杀率 VW-FNR <= 阈值且放大档净贡献非负时，输出 pending_approval；否则输出 rejected 并生成结构化错杀/漏拦 Top 10 归因报告。
 */
export function evaluateDecisionPromotionGate(params: {
  roundCode: string;
  datasetSplit: ExperimentDatasetSplit;
  blind: StrategyMetricsSnapshot;
  candidate: StrategyMetricsSnapshot;
  attribution: ExperimentAttributionSummary;
  leakageAuditPassed: boolean;
  config?: DecisionPromotionGateConfig;
}): PromotionGateVerdict {
  const cfg = {
    minEvaluatedSignals: params.config?.minEvaluatedSignals ?? 20,
    minClosedTrades: params.config?.minClosedTrades ?? 10,
    minAlphaReturnPp: params.config?.minAlphaReturnPp ?? 0,
    requireRiskAdjustedImprovement: params.config?.requireRiskAdjustedImprovement ?? true,
    maxMddDeteriorationPp: params.config?.maxMddDeteriorationPp ?? 0,
    maxVwFnr: params.config?.maxVwFnr ?? 0.25,
    minVwTnr: params.config?.minVwTnr ?? 0.2,
    requireNonNegativeBoostAlpha: params.config?.requireNonNegativeBoostAlpha ?? true,
    requireLeakageAuditPassed: params.config?.requireLeakageAuditPassed ?? true,
  };

  const delta = computeDeltaVsBlind(params.blind, params.candidate, params.attribution);
  const checks: PromotionGateCheckItem[] = [];

  // 1. 零未来函数投毒审计
  if (cfg.requireLeakageAuditPassed) {
    checks.push({
      name: 'leakage_audit',
      passed: params.leakageAuditPassed,
      actual: String(params.leakageAuditPassed),
      threshold: 'true',
      message: params.leakageAuditPassed
        ? '零未来函数投毒审计通过'
        : '未通过零未来函数投毒审计，严禁晋级',
    });
  }

  // 2. 样本量门槛（评估信号数 + 盲跟/候选闭环交易数）
  const sampleSignalsOk = params.candidate.evaluatedSignals >= cfg.minEvaluatedSignals;
  const sampleTradesOk =
    Math.max(params.blind.closedTrades, params.candidate.closedTrades) >= cfg.minClosedTrades;
  checks.push({
    name: 'sample_size',
    passed: sampleSignalsOk && sampleTradesOk,
    actual: `signals=${params.candidate.evaluatedSignals}, closedTrades=${Math.max(params.blind.closedTrades, params.candidate.closedTrades)}`,
    threshold: `signals>=${cfg.minEvaluatedSignals}, closedTrades>=${cfg.minClosedTrades}`,
    message:
      sampleSignalsOk && sampleTradesOk
        ? '样本量满足最低统计门槛'
        : `样本量不足（信号 ${params.candidate.evaluatedSignals}/${cfg.minEvaluatedSignals}，闭环 ${Math.max(params.blind.closedTrades, params.candidate.closedTrades)}/${cfg.minClosedTrades}）`,
  });

  // 3. 相对盲跟净收益 Alpha > minAlphaReturnPp（默认严格 > 0）
  const alphaOk =
    cfg.minAlphaReturnPp === 0
      ? delta.alphaReturnPp > 0 && delta.alphaPnlUsdc > 0
      : delta.alphaReturnPp >= cfg.minAlphaReturnPp && delta.alphaPnlUsdc > 0;
  checks.push({
    name: 'oos_alpha_vs_blind',
    passed: alphaOk,
    actual: `${delta.alphaReturnPp >= 0 ? '+' : ''}${delta.alphaReturnPp.toFixed(2)}pp (${delta.alphaPnlUsdc >= 0 ? '+' : ''}${delta.alphaPnlUsdc.toFixed(2)} USDC)`,
    threshold: cfg.minAlphaReturnPp === 0 ? '> 0.00pp' : `>= +${cfg.minAlphaReturnPp.toFixed(2)}pp`,
    message: alphaOk
      ? '相对盲跟净收益 Alpha 显著为正'
      : `相对盲跟净收益未达标（ΔReturn=${delta.alphaReturnPp.toFixed(2)}pp, ΔPnL=${delta.alphaPnlUsdc.toFixed(2)} USDC）`,
  });

  // 4. 风险调整收益（Calmar 或 Sharpe 提升）
  if (cfg.requireRiskAdjustedImprovement) {
    const riskAdjOk = delta.calmarDelta > 0 || delta.sharpeDelta > 0;
    checks.push({
      name: 'risk_adjusted_improvement',
      passed: riskAdjOk,
      actual: `ΔCalmar=${delta.calmarDelta >= 0 ? '+' : ''}${delta.calmarDelta.toFixed(3)}, ΔSharpe=${delta.sharpeDelta >= 0 ? '+' : ''}${delta.sharpeDelta.toFixed(3)}`,
      threshold: 'ΔCalmar > 0 OR ΔSharpe > 0',
      message: riskAdjOk
        ? '风险调整收益（Calmar/Sharpe）相对盲跟提升'
        : `Calmar 与 Sharpe 均未提升（ΔCalmar=${delta.calmarDelta.toFixed(3)}, ΔSharpe=${delta.sharpeDelta.toFixed(3)}）`,
    });
  }

  // 5. 最大回撤不恶化
  const mddDeterioration = round(params.candidate.maxDrawdownPct - params.blind.maxDrawdownPct, 2);
  const mddOk = mddDeterioration <= cfg.maxMddDeteriorationPp;
  checks.push({
    name: 'mdd_non_deterioration',
    passed: mddOk,
    actual: `model=${params.candidate.maxDrawdownPct.toFixed(2)}% vs blind=${params.blind.maxDrawdownPct.toFixed(2)}% (Δ=${mddDeterioration >= 0 ? '+' : ''}${mddDeterioration.toFixed(2)}pp)`,
    threshold: `ΔMDD <= +${cfg.maxMddDeteriorationPp.toFixed(2)}pp`,
    message: mddOk
      ? `最大回撤受控（相对降幅 ${delta.mddRelativeReductionPct.toFixed(1)}%）`
      : `最大回撤恶化 +${mddDeterioration.toFixed(2)}pp，触及风控红线`,
  });

  // 6. 金额加权错杀率 VW-FNR <= 阈值
  const fnrOk = params.attribution.vwFnr <= cfg.maxVwFnr;
  checks.push({
    name: 'vw_fnr_guard',
    passed: fnrOk,
    actual: `${(params.attribution.vwFnr * 100).toFixed(2)}%`,
    threshold: `<= ${(cfg.maxVwFnr * 100).toFixed(2)}%`,
    message: fnrOk
      ? '金额加权错杀率 VW-FNR 在红线内'
      : `错杀率过高（VW-FNR=${(params.attribution.vwFnr * 100).toFixed(2)}% > ${(cfg.maxVwFnr * 100).toFixed(2)}%），误杀了主浪盈利单`,
  });

  // 7. 金额加权拦截率 VW-TNR >= 阈值（仅在存在亏单时校验）
  const hasLosingPool =
    params.attribution.labelCounts.good_skip +
      params.attribution.labelCounts.false_positive_missed_trap >
    0;
  if (hasLosingPool && cfg.minVwTnr > 0) {
    const tnrOk = params.attribution.vwTnr >= cfg.minVwTnr;
    checks.push({
      name: 'vw_tnr_guard',
      passed: tnrOk,
      actual: `${(params.attribution.vwTnr * 100).toFixed(2)}%`,
      threshold: `>= ${(cfg.minVwTnr * 100).toFixed(2)}%`,
      message: tnrOk
        ? '亏单拦截效率 VW-TNR 达标'
        : `毒单拦截不足（VW-TNR=${(params.attribution.vwTnr * 100).toFixed(2)}% < ${(cfg.minVwTnr * 100).toFixed(2)}%）`,
    });
  }

  // 8. 高确信 1.25x 放大档净贡献非负
  if (cfg.requireNonNegativeBoostAlpha && params.attribution.boostStats.count > 0) {
    const boostOk = params.attribution.boostStats.alphaPnlUsdc >= 0;
    checks.push({
      name: 'boost_net_contribution',
      passed: boostOk,
      actual: `count=${params.attribution.boostStats.count}, alpha=${params.attribution.boostStats.alphaPnlUsdc >= 0 ? '+' : ''}${params.attribution.boostStats.alphaPnlUsdc.toFixed(2)} USDC`,
      threshold: 'boostAlphaUsdc >= 0',
      message: boostOk
        ? '1.25x 高确信放大档贡献正向超额收益'
        : `1.25x 放大档净贡献为负（${params.attribution.boostStats.alphaPnlUsdc.toFixed(2)} USDC），必须收紧或关闭放大`,
    });
  }

  const failedReasons = checks.filter((c) => !c.passed).map((c) => `[${c.name}] ${c.message}`);
  const passed = failedReasons.length === 0;
  const decision: 'pending_approval' | 'rejected' = passed ? 'pending_approval' : 'rejected';

  const markdownReport = buildPromotionMarkdownReport({
    roundCode: params.roundCode,
    datasetSplit: params.datasetSplit,
    decision,
    blind: params.blind,
    candidate: params.candidate,
    delta,
    attribution: params.attribution,
    checks,
  });

  return {
    decision,
    passed,
    checks,
    failedReasons,
    markdownReport,
  };
}

/**
 * 生成 100% 匿名化 Markdown 晋级/驳回归因报告（含 Top 10 错杀/漏拦与逐 Skill 归因，可直接编译进 LLM Wiki）
 */
export function buildPromotionMarkdownReport(params: {
  roundCode: string;
  datasetSplit: ExperimentDatasetSplit;
  decision: 'pending_approval' | 'rejected';
  blind: StrategyMetricsSnapshot;
  candidate: StrategyMetricsSnapshot;
  delta: DeltaVsBlindMetrics;
  attribution: ExperimentAttributionSummary;
  checks: readonly PromotionGateCheckItem[];
}): string {
  const { roundCode, datasetSplit, decision, blind, candidate, delta, attribution, checks } = params;
  const lines: string[] = [
    `# 实验轮次晋级闸门报告：${roundCode}`,
    '',
    `- **数据分区**：\`${datasetSplit}\``,
    `- **闸门裁决**：\`${decision}\`（${decision === 'pending_approval' ? '全部门槛达标，已提交审批流' : '未达标，已自动驳回并输出归因报告'}）`,
    '',
    '## 1. 组合绩效对比（模型 vs 盲跟基线）',
    '',
    '| 指标 | 盲跟基线 (1.0x) | 决策模型 V2 | 相对差值 (Delta) |',
    '|---|---:|---:|---:|',
    `| 收益率 (%) | ${blind.returnPct.toFixed(2)}% | ${candidate.returnPct.toFixed(2)}% | ${delta.alphaReturnPp >= 0 ? '+' : ''}${delta.alphaReturnPp.toFixed(2)} pp |`,
    `| 净盈亏 (USDC) | ${blind.netPnlUsdc.toFixed(2)} | ${candidate.netPnlUsdc.toFixed(2)} | ${delta.alphaPnlUsdc >= 0 ? '+' : ''}${delta.alphaPnlUsdc.toFixed(2)} |`,
    `| 最大回撤 (%) | ${blind.maxDrawdownPct.toFixed(2)}% | ${candidate.maxDrawdownPct.toFixed(2)}% | 降幅 ${delta.mddRelativeReductionPct.toFixed(1)}% |`,
    `| Calmar 比率 | ${blind.calmarRatio.toFixed(3)} | ${candidate.calmarRatio.toFixed(3)} | ${delta.calmarDelta >= 0 ? '+' : ''}${delta.calmarDelta.toFixed(3)} |`,
    `| Sharpe 比率 | ${blind.sharpeRatio.toFixed(3)} | ${candidate.sharpeRatio.toFixed(3)} | ${delta.sharpeDelta >= 0 ? '+' : ''}${delta.sharpeDelta.toFixed(3)} |`,
    `| 闭环交易 / 评估信号 | ${blind.closedTrades} / ${blind.evaluatedSignals} | ${candidate.closedTrades} / ${candidate.evaluatedSignals} | - |`,
    '',
    '## 2. 晋级闸门逐项核查',
    '',
    '| 检查项 | 状态 | 实测值 | 门槛 | 说明 |',
    '|---|---|---|---|---|',
    ...checks.map(
      (c) =>
        `| \`${c.name}\` | ${c.passed ? 'PASS' : 'FAIL'} | ${c.actual} | ${c.threshold} | ${c.message} |`,
    ),
    '',
    '## 3. 决策质量与放大档诊断',
    '',
    `- **金额加权错杀率 (VW-FNR)**：${(attribution.vwFnr * 100).toFixed(2)}%`,
    `- **金额加权拦截率 (VW-TNR)**：${(attribution.vwTnr * 100).toFixed(2)}%`,
    `- **1.25x 放大档**：命中 ${attribution.boostStats.count} 次，胜率 ${attribution.boostStats.winRatePct.toFixed(1)}%，净 Alpha 贡献 ${attribution.boostStats.alphaPnlUsdc >= 0 ? '+' : ''}${attribution.boostStats.alphaPnlUsdc.toFixed(2)} USDC`,
    `- **仓位分布健康度**：0.50x 占比 ${(attribution.positionDistribution.halfSizeClusterRatio * 100).toFixed(1)}%，香农熵 ${attribution.positionDistribution.shannonEntropy.toFixed(3)}，有效档位数 ${attribution.positionDistribution.activeTierCount}`,
    '',
    '## 4. 逐 Skill 命中与边际 Alpha 归因',
    '',
    '| Skill | 版本 | 命中 | 平均倍数 | 盲跟 PnL | 模型 PnL | 边际 Alpha | 错杀 / 漏拦 |',
    '|---|---|---:|---:|---:|---:|---:|---|',
    ...attribution.skillAttributions.map(
      (s) =>
        `| \`${s.skillId}\` | \`${s.version}\` | ${s.hitCount} | ${s.avgMultiplier.toFixed(2)}x | ${s.blindPnlUsdc.toFixed(2)} | ${s.modelPnlUsdc.toFixed(2)} | ${s.alphaPnlUsdc >= 0 ? '+' : ''}${s.alphaPnlUsdc.toFixed(2)} | ${s.missedWinnerCount} / ${s.missedTrapCount} |`,
    ),
  ];

  lines.push('', '## 5. Top 10 匿名错杀赢单案例（False Negative Missed Winners）', '');
  if (attribution.topMissedWinners.length === 0) {
    lines.push('- 本轮无高危错杀案例。');
  } else {
    lines.push(
      '| # | 资产类 | 方向/动作 | 命中 Skill | 裁决倍数 | 盲跟 PnL | 损失 Alpha | 24h前向收益 |',
      '|---:|---|---|---|---:|---:|---:|---:|',
      ...attribution.topMissedWinners.map(
        (c, i) =>
          `| ${i + 1} | ${c.assetClass} | ${c.side}/${c.signalAction} | ${c.matchedSkillIds.join(', ') || 'base'} | ${c.finalSizeMultiplier.toFixed(2)}x | +${c.blindPnlUsdc.toFixed(2)} | ${c.alphaPnlUsdc.toFixed(2)} | ${c.fwdRet24h !== null ? `${(c.fwdRet24h * 100).toFixed(2)}%` : 'N/A'} |`,
      ),
    );
  }

  lines.push('', '## 6. Top 10 匿名漏拦毒单 / 放大踩雷案例（False Positive Missed Traps）', '');
  if (attribution.topMissedTraps.length === 0) {
    lines.push('- 本轮无高危漏拦案例。');
  } else {
    lines.push(
      '| # | 资产类 | 方向/动作 | 命中 Skill | 裁决倍数 | 子标签 | 模型 PnL | 24h前向收益 |',
      '|---:|---|---|---|---:|---|---:|---:|',
      ...attribution.topMissedTraps.map(
        (c, i) =>
          `| ${i + 1} | ${c.assetClass} | ${c.side}/${c.signalAction} | ${c.matchedSkillIds.join(', ') || 'base'} | ${c.finalSizeMultiplier.toFixed(2)}x | ${c.subLabel} | ${c.modelPnlUsdc.toFixed(2)} | ${c.fwdRet24h !== null ? `${(c.fwdRet24h * 100).toFixed(2)}%` : 'N/A'} |`,
      ),
    );
  }

  return lines.join('\n');
}

interface ExperimentRoundRow {
  id: string;
  round_code: string;
  experiment_type: ExperimentRoundType;
  dataset_split: ExperimentDatasetSplit;
  holdout_consumed: boolean;
  window_start_ms: string | number;
  window_end_ms: string | number;
  koi_ruleset_version: string | null;
  assembler_version: string | null;
  questions_schema_version: string | null;
  active_skill_versions: Array<{ skill_id: string; version: string }>;
  sizing_formula_params: Record<string, unknown>;
  hypothesis: string;
  status: ExperimentRoundStatus;
  blind_baseline_metrics: StrategyMetricsSnapshot | null;
  candidate_metrics: StrategyMetricsSnapshot | null;
  delta_vs_blind: DeltaVsBlindMetrics | null;
  error_attribution_summary: Record<string, unknown> | null;
  leakage_audit_passed: boolean;
  leakage_audit_report: Record<string, unknown> | null;
  wiki_page_path: string | null;
  conclusion: string | null;
  started_at: Date | string | null;
  completed_at: Date | string | null;
  created_at: Date | string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapRoundRow(row: ExperimentRoundRow): ExperimentRoundDto {
  return {
    id: row.id,
    roundCode: row.round_code,
    experimentType: row.experiment_type,
    datasetSplit: row.dataset_split,
    holdoutConsumed: Boolean(row.holdout_consumed),
    windowStartMs: Number(row.window_start_ms),
    windowEndMs: Number(row.window_end_ms),
    koiRulesetVersion: row.koi_ruleset_version,
    assemblerVersion: row.assembler_version,
    questionsSchemaVersion: row.questions_schema_version,
    activeSkillVersions: Array.isArray(row.active_skill_versions) ? row.active_skill_versions : [],
    sizingFormulaParams: row.sizing_formula_params ?? {},
    hypothesis: row.hypothesis,
    status: row.status,
    blindBaselineMetrics: row.blind_baseline_metrics ?? null,
    candidateMetrics: row.candidate_metrics ?? null,
    deltaVsBlind: row.delta_vs_blind ?? null,
    errorAttributionSummary: row.error_attribution_summary ?? null,
    leakageAuditPassed: Boolean(row.leakage_audit_passed),
    leakageAuditReport: row.leakage_audit_report ?? null,
    wikiPagePath: row.wiki_page_path,
    conclusion: row.conclusion,
    startedAt: row.started_at ? toIso(row.started_at) : null,
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    createdAt: toIso(row.created_at),
  };
}

function isPgHoldoutUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: string; constraint?: string; message?: string };
  return (
    rec.code === '23505' &&
    (rec.constraint === 'uq_experiment_rounds_sealed_holdout_once' ||
      (typeof rec.message === 'string' &&
        rec.message.includes('uq_experiment_rounds_sealed_holdout_once')))
  );
}

/**
 * PG research.experiment_rounds 仓库（强制执行物理盲测唯一锁 + 审批流提交）
 */
export class ExperimentRoundRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /**
   * 原子开启一轮实验；若是 sealed_holdout 则立即置 holdout_consumed=TRUE，
   * 依赖 PG 局部唯一索引 uq_experiment_rounds_sealed_holdout_once 物理拦截重复消费！
   */
  async createRound(params: {
    roundCode: string;
    experimentType: ExperimentRoundType;
    datasetSplit: ExperimentDatasetSplit;
    windowStartMs: number;
    windowEndMs: number;
    koiRulesetVersion?: string | null;
    assemblerVersion?: string | null;
    questionsSchemaVersion?: string | null;
    activeSkillVersions?: Array<{ skill_id: string; version: string }>;
    sizingFormulaParams?: Record<string, unknown>;
    hypothesis: string;
  }): Promise<ExperimentRoundDto> {
    if (
      params.datasetSplit === 'sealed_holdout' &&
      params.experimentType !== 'decision_holdout_eval' &&
      params.experimentType !== 'koi_ruleset_oos'
    ) {
      throw new Error(
        `sealed_holdout 仅允许用于 decision_holdout_eval 或 koi_ruleset_oos，收到 ${params.experimentType}`,
      );
    }

    const holdoutConsumed = params.datasetSplit === 'sealed_holdout';
    try {
      const res = await this.pool.query<ExperimentRoundRow>(
        `INSERT INTO research.experiment_rounds (
           round_code, experiment_type, dataset_split, holdout_consumed,
           window_start_ms, window_end_ms, koi_ruleset_version,
           assembler_version, questions_schema_version,
           active_skill_versions, sizing_formula_params,
           hypothesis, status, started_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7,
           $8, $9,
           $10::jsonb, $11::jsonb,
           $12, 'running', NOW()
         )
         RETURNING *`,
        [
          params.roundCode,
          params.experimentType,
          params.datasetSplit,
          holdoutConsumed,
          Math.floor(params.windowStartMs),
          Math.floor(params.windowEndMs),
          params.koiRulesetVersion ?? null,
          params.assemblerVersion ?? null,
          params.questionsSchemaVersion ?? null,
          JSON.stringify(params.activeSkillVersions ?? []),
          JSON.stringify(params.sizingFormulaParams ?? {}),
          params.hypothesis,
        ],
      );
      return mapRoundRow(res.rows[0]!);
    } catch (err) {
      if (holdoutConsumed && isPgHoldoutUniqueViolation(err)) {
        throw new SealedHoldoutLockError(
          params.experimentType,
          Math.floor(params.windowStartMs),
          Math.floor(params.windowEndMs),
        );
      }
      throw err;
    }
  }

  async completeRound(params: {
    id: string;
    status: 'completed' | 'failed' | 'invalidated';
    blindBaselineMetrics: StrategyMetricsSnapshot | null;
    candidateMetrics: StrategyMetricsSnapshot | null;
    deltaVsBlind: DeltaVsBlindMetrics | null;
    errorAttributionSummary: Record<string, unknown> | null;
    leakageAuditPassed: boolean;
    leakageAuditReport?: Record<string, unknown> | null;
    wikiPagePath?: string | null;
    conclusion: string;
  }): Promise<ExperimentRoundDto> {
    const res = await this.pool.query<ExperimentRoundRow>(
      `UPDATE research.experiment_rounds
       SET status = $2,
           blind_baseline_metrics = $3::jsonb,
           candidate_metrics = $4::jsonb,
           delta_vs_blind = $5::jsonb,
           error_attribution_summary = $6::jsonb,
           leakage_audit_passed = $7,
           leakage_audit_report = $8::jsonb,
           wiki_page_path = $9,
           conclusion = $10,
           completed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        params.id,
        params.status,
        params.blindBaselineMetrics ? JSON.stringify(params.blindBaselineMetrics) : null,
        params.candidateMetrics ? JSON.stringify(params.candidateMetrics) : null,
        params.deltaVsBlind ? JSON.stringify(params.deltaVsBlind) : null,
        params.errorAttributionSummary ? JSON.stringify(params.errorAttributionSummary) : null,
        params.leakageAuditPassed,
        params.leakageAuditReport ? JSON.stringify(params.leakageAuditReport) : null,
        params.wikiPagePath ?? null,
        params.conclusion,
      ],
    );
    return mapRoundRow(res.rows[0]!);
  }

  /**
   * 检查目标窗口的 Sealed Holdout 是否已被消费
   */
  async isHoldoutConsumed(
    experimentType: ExperimentRoundType,
    windowStartMs: number,
    windowEndMs: number,
  ): Promise<boolean> {
    const res = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM research.experiment_rounds
       WHERE experiment_type = $1
         AND dataset_split = 'sealed_holdout'
         AND holdout_consumed = TRUE
         AND window_start_ms = $2
         AND window_end_ms = $3`,
      [experimentType, Math.floor(windowStartMs), Math.floor(windowEndMs)],
    );
    return Number(res.rows[0]?.cnt ?? 0) > 0;
  }

  /**
   * 按 Promotion Gate 裁决写入审批流：
   * - pending_approval -> 向 research.research_proposals 写入 status='pending_review'（附 promotionStatus='pending_approval'）
   * - rejected -> 写入 status='rejected' 留档结构化错杀/漏拦归因报告，不进入待审批上线队列
   */
  async persistPromotionProposal(params: {
    round: ExperimentRoundDto;
    verdict: PromotionGateVerdict;
    targetModelVersion: string;
    baselineModelVersion?: string | null;
    proposedConfig?: Record<string, unknown>;
  }): Promise<{ proposalId: string; dbStatus: 'pending_review' | 'rejected'; promotionStatus: 'pending_approval' | 'rejected' }> {
    const dbStatus: 'pending_review' | 'rejected' =
      params.verdict.decision === 'pending_approval' ? 'pending_review' : 'rejected';
    const title =
      params.verdict.decision === 'pending_approval'
        ? `决策助手 V2 版本晋级申请 (${params.round.roundCode} / ${params.targetModelVersion})`
        : `决策助手 V2 实验自动驳回归因 (${params.round.roundCode})`;

    const res = await this.pool.query<{ id: string }>(
      `INSERT INTO research.research_proposals (
         title, proposal_type, status, target_model_version, baseline_model_version,
         backtest_run_id, report_markdown, proposed_config, metrics_comparison, reviewer_notes
       ) VALUES (
         $1, 'decision_threshold_calibration', $2, $3, $4,
         NULL, $5, $6::jsonb, $7::jsonb, $8
       )
       RETURNING id`,
      [
        title,
        dbStatus,
        params.targetModelVersion,
        params.baselineModelVersion ?? 'decision-v2-baseline',
        params.verdict.markdownReport,
        JSON.stringify({
          ...(params.proposedConfig ?? {}),
          experimentRoundId: params.round.id,
          roundCode: params.round.roundCode,
          datasetSplit: params.round.datasetSplit,
          promotionStatus: params.verdict.decision,
          activeSkillVersions: params.round.activeSkillVersions,
          assemblerVersion: params.round.assemblerVersion,
          questionsSchemaVersion: params.round.questionsSchemaVersion,
        }),
        JSON.stringify({
          blind: params.round.blindBaselineMetrics,
          candidate: params.round.candidateMetrics,
          deltaVsBlind: params.round.deltaVsBlind,
          checks: params.verdict.checks,
        }),
        params.verdict.passed
          ? 'Promotion Gate 全部门槛通过，待人工终审发布'
          : `Promotion Gate 自动驳回：${params.verdict.failedReasons.join('；')}`,
      ],
    );

    return {
      proposalId: res.rows[0]!.id,
      dbStatus,
      promotionStatus: params.verdict.decision,
    };
  }

  async listRounds(params: {
    limit: number;
    offset: number;
    experimentType?: ExperimentRoundType;
    datasetSplit?: ExperimentDatasetSplit;
    status?: ExperimentRoundStatus;
  }): Promise<{ items: ExperimentRoundDto[]; total: number }> {
    const conds: string[] = [];
    const filterArgs: unknown[] = [];
    if (params.experimentType) {
      filterArgs.push(params.experimentType);
      conds.push(`experiment_type = $${filterArgs.length}`);
    }
    if (params.datasetSplit) {
      filterArgs.push(params.datasetSplit);
      conds.push(`dataset_split = $${filterArgs.length}`);
    }
    if (params.status) {
      filterArgs.push(params.status);
      conds.push(`status = $${filterArgs.length}`);
    }
    const whereClause = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const limitIdx = filterArgs.length + 1;
    const offsetIdx = filterArgs.length + 2;

    const [rowsRes, countRes] = await Promise.all([
      this.pool.query<ExperimentRoundRow>(
        `SELECT * FROM research.experiment_rounds ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...filterArgs, params.limit, params.offset],
      ),
      this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM research.experiment_rounds ${whereClause}`,
        filterArgs,
      ),
    ]);

    return {
      items: rowsRes.rows.map(mapRoundRow),
      total: Number(countRes.rows[0]?.cnt ?? 0),
    };
  }

  async getRoundById(id: string): Promise<ExperimentRoundDto | null> {
    const res = await this.pool.query<ExperimentRoundRow>(
      'SELECT * FROM research.experiment_rounds WHERE id = $1',
      [id],
    );
    return res.rows[0] ? mapRoundRow(res.rows[0]) : null;
  }

  async getRoundByCode(roundCode: string): Promise<ExperimentRoundDto | null> {
    const res = await this.pool.query<ExperimentRoundRow>(
      'SELECT * FROM research.experiment_rounds WHERE round_code = $1',
      [roundCode],
    );
    return res.rows[0] ? mapRoundRow(res.rows[0]) : null;
  }
}
