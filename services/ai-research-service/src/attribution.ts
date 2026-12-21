import type { ClickHouseClient } from '@clickhouse/client';
import type { PitAssetClass, RichPitCandle } from '@echelonfi/decision-core';
import type { CopyBacktestEquityPoint } from './copy-preview-simulator.js';

const HOUR_MS = 3_600_000;

/** 事后归因 6 类核心标签（严格对齐 Phase 3/4 实验归因规范） */
export type AttributionLabel =
  | 'good_follow'
  | 'good_boost'
  | 'good_skip'
  | 'false_negative_missed_winner'
  | 'false_positive_missed_trap'
  | 'neutral';

/** 细粒度辅助子标签（用于深度诊断 1.25x 踩雷与 0.5x 腰斩） */
export type AttributionSubLabel =
  | 'true_positive_follow'
  | 'size_boost_win'
  | 'size_boost_loss'
  | 'true_negative_block'
  | 'size_cut_saved'
  | 'false_negative_missed_winner'
  | 'size_cut_missed'
  | 'false_positive_bad_follow'
  | 'neutral';

export type ModelDecisionMode =
  | 'live'
  | 'shadow'
  | 'backtest_train'
  | 'backtest_val'
  | 'backtest_holdout'
  | 'research_lab';

/**
 * ClickHouse echelonfi.model_decisions 完整 37 列行结构（与 002_data_center.sql 逐列 1:1 对齐）
 */
export interface ModelDecisionRow {
  decision_id: string;
  signal_id: string;
  user_id: string;
  subscription_id: string;
  network: 'mainnet' | 'testnet';
  mode: ModelDecisionMode;
  experiment_round_id: string;
  as_of_ms: number;
  trader_address: string;
  coin: string;
  asset_class: PitAssetClass;
  side: 'buy' | 'sell';
  signal_action: 'open' | 'add';
  risk_preference: 'conservative' | 'balanced' | 'aggressive';
  model_name: string;
  assembler_version: string;
  questions_schema_version: string;
  matched_skill_ids: string[];
  skill_versions: string[];
  prompt_hash: string;
  features_v2_json: string;
  assembled_prompt_input: string;
  questions_json: string;
  model_status: 'ok' | 'no_api_key' | 'error' | 'parse_error' | 'hang_guard';
  latency_ms: number;
  raw_response_json: string;
  raw_answers_json: string;
  error_message: string;
  follow_probability: number | null;
  risk_score_1_to_5: number | null;
  raw_expected_multiplier: number | null;
  final_action: 'follow' | 'reduce' | 'skip';
  final_size_multiplier: number;
  is_boosted: 0 | 1;
  decision_basis: string;
  hard_veto_reasons: string[];
  created_at_ms: number;
}

/**
 * ClickHouse echelonfi.model_decision_outcomes 完整 21 列行结构（与 002_data_center.sql 逐列 1:1 对齐）
 */
export interface ModelDecisionOutcomeRow {
  decision_id: string;
  mode: ModelDecisionMode;
  experiment_round_id: string;
  as_of_ms: number;
  attribution_status: 'pending' | 'partial_1h' | 'partial_4h' | 'complete_24h' | 'closed';
  entry_ref_px: string;
  fwd_ret_1h: number | null;
  fwd_ret_4h: number | null;
  fwd_ret_24h: number | null;
  mfe_24h: number | null;
  mae_24h: number | null;
  roundtrip_id: string;
  roundtrip_hold_sec: number | null;
  realized_roundtrip_net_pnl_usdc: number | null;
  realized_roundtrip_r_multiple: number | null;
  blind_pnl_usdc: number | null;
  model_pnl_usdc: number | null;
  alpha_pnl_usdc: number | null;
  attribution_label: AttributionLabel | 'pending';
  attributed_at_ms: number | null;
  updated_at_ms: number;
}

/** 单笔信号的事后归因输入 */
export interface DecisionOutcomeInput {
  decision: ModelDecisionRow;
  /** 含延迟模拟/实际入场基准价 */
  entryRefPx: number;
  /** 盲跟 (1.0x) 该笔信号归属轮次的真实净盈亏（USDC） */
  blindPnlUsdc: number | null;
  /** 可选覆盖：模型侧实际净盈亏；缺省按 blindPnlUsdc * final_size_multiplier 配对归因 */
  modelPnlUsdc?: number | null;
  /** 归属持仓轮次 ID */
  roundtripId?: string;
  /** 持仓轮次时长（秒） */
  roundtripHoldSec?: number | null;
  /** 轮次总净盈亏（USDC，缺省同 blindPnlUsdc） */
  realizedRoundtripNetPnlUsdc?: number | null;
  /** 单笔止损风险基数（USDC，用于计算 R 倍数） */
  riskUnitUsdc?: number;
  /** 该币种已收盘 K 线（优先 15m，其次 1h；用于计算 1h/4h/24h 前向收益与 MFE/MAE） */
  forwardCandles?: readonly RichPitCandle[];
  /** 中性盈亏阈值（USDC，默认 0.05） */
  neutralThresholdUsdc?: number;
  /** 归因计算时间戳（ms） */
  attributedAtMs?: number;
}

/** 逐 Skill 命中与盈亏归因汇总 */
export interface SkillAttributionSummary {
  skillId: string;
  version: string;
  hitCount: number;
  avgMultiplier: number;
  followCount: number;
  reduceCount: number;
  skipCount: number;
  boostCount: number;
  blindPnlUsdc: number;
  modelPnlUsdc: number;
  alphaPnlUsdc: number;
  missedWinnerCount: number;
  missedTrapCount: number;
  goodSkipCount: number;
  goodBoostCount: number;
}

/** 100% 匿名化错杀 / 漏拦案例（绝不含币种名、钱包地址、绝对价格或绝对日期） */
export interface AnonymizedAttributionCase {
  decisionId: string;
  assetClass: PitAssetClass;
  side: 'buy' | 'sell';
  signalAction: 'open' | 'add';
  matchedSkillIds: string[];
  finalAction: 'follow' | 'reduce' | 'skip';
  finalSizeMultiplier: number;
  followProbability: number | null;
  riskScore1To5: number | null;
  decisionBasis: string;
  blindPnlUsdc: number;
  modelPnlUsdc: number;
  alphaPnlUsdc: number;
  realizedRMultiple: number | null;
  fwdRet1h: number | null;
  fwdRet4h: number | null;
  fwdRet24h: number | null;
  attributionLabel: AttributionLabel;
  subLabel: AttributionSubLabel;
}

/** 实验事后归因诊断全量摘要 */
export interface ExperimentAttributionSummary {
  totalDecisions: number;
  attributedDecisions: number;
  labelCounts: Record<AttributionLabel | 'pending', number>;
  subLabelCounts: Record<AttributionSubLabel, number>;
  /** 金额加权错杀率（被 skip 或 <=0.25x 损失的盲跟盈利额 / 盲跟总盈利额） */
  vwFnr: number;
  /** 金额加权拦截率（被 skip 或缩仓省下的盲跟亏损额 / 盲跟总亏损额） */
  vwTnr: number;
  /** 1.25x 放大档统计 */
  boostStats: {
    count: number;
    winCount: number;
    lossCount: number;
    winRatePct: number;
    blindPnlUsdc: number;
    modelPnlUsdc: number;
    alphaPnlUsdc: number;
    avgBlindPnlUsdc: number;
  };
  /** 仓位档位分布与反扎堆健康度 */
  positionDistribution: {
    tiers: Record<string, number>;
    halfSizeClusterRatio: number;
    shannonEntropy: number;
    activeTierCount: number;
  };
  /** 逐 Skill 命中与盈亏归因 */
  skillAttributions: SkillAttributionSummary[];
  /** Top 10 匿名错杀案例（按损失 Alpha 降序） */
  topMissedWinners: AnonymizedAttributionCase[];
  /** Top 10 匿名漏拦 / 放大踩雷案例（按盲跟亏损/模型亏损降序） */
  topMissedTraps: AnonymizedAttributionCase[];
}

export interface DecisionAuditWriter {
  writeDecisions(rows: readonly ModelDecisionRow[]): Promise<number>;
  writeOutcomes(rows: readonly ModelDecisionOutcomeRow[]): Promise<number>;
}

function round(val: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

/**
 * 计算单笔信号事后 1h/4h/24h 前向收益率与 24h MFE/MAE
 */
export function computeForwardPriceMetrics(params: {
  asOfMs: number;
  entryRefPx: number;
  side: 'buy' | 'sell';
  candles?: readonly RichPitCandle[];
}): {
  fwdRet1h: number | null;
  fwdRet4h: number | null;
  fwdRet24h: number | null;
  mfe24h: number | null;
  mae24h: number | null;
} {
  const { asOfMs, entryRefPx, side, candles } = params;
  if (!candles || candles.length === 0 || !Number.isFinite(entryRefPx) || entryRefPx <= 0) {
    return {
      fwdRet1h: null,
      fwdRet4h: null,
      fwdRet24h: null,
      mfe24h: null,
      mae24h: null,
    };
  }

  const dir = side === 'buy' ? 1 : -1;
  const target1h = asOfMs + HOUR_MS;
  const target4h = asOfMs + 4 * HOUR_MS;
  const target24h = asOfMs + 24 * HOUR_MS;

  const lookupPriceAt = (targetMs: number): number | null => {
    let best: RichPitCandle | null = null;
    for (const c of candles) {
      if (c.closeMs <= asOfMs) continue;
      if (c.closeMs >= targetMs) {
        // 允许首个跨过 targetMs 的收盘价，但不得超出 targetMs 超过 2 小时
        if (c.closeMs - targetMs <= 2 * HOUR_MS) {
          return c.close;
        }
        break;
      }
      best = c;
    }
    if (best && targetMs - best.closeMs <= 2 * HOUR_MS) {
      return best.close;
    }
    return null;
  };

  const px1h = lookupPriceAt(target1h);
  const px4h = lookupPriceAt(target4h);
  const px24h = lookupPriceAt(target24h);

  let maxHigh = Number.NEGATIVE_INFINITY;
  let minLow = Number.POSITIVE_INFINITY;
  let has24hBar = false;
  for (const c of candles) {
    if (c.openMs >= asOfMs && c.closeMs <= target24h) {
      has24hBar = true;
      if (c.high > maxHigh) maxHigh = c.high;
      if (c.low < minLow) minLow = c.low;
    }
  }

  const retOf = (px: number | null): number | null =>
    px !== null && Number.isFinite(px) && px > 0
      ? round(dir * ((px - entryRefPx) / entryRefPx), 6)
      : null;

  let mfe24h: number | null = null;
  let mae24h: number | null = null;
  if (has24hBar && Number.isFinite(maxHigh) && Number.isFinite(minLow)) {
    if (side === 'buy') {
      mfe24h = round(Math.max(0, (maxHigh - entryRefPx) / entryRefPx), 6);
      mae24h = round(Math.min(0, (minLow - entryRefPx) / entryRefPx), 6);
    } else {
      mfe24h = round(Math.max(0, (entryRefPx - minLow) / entryRefPx), 6);
      mae24h = round(Math.min(0, (entryRefPx - maxHigh) / entryRefPx), 6);
    }
  }

  return {
    fwdRet1h: retOf(px1h),
    fwdRet4h: retOf(px4h),
    fwdRet24h: retOf(px24h),
    mfe24h,
    mae24h,
  };
}

/**
 * 确定性事后归因标签分类器：
 * - 主标签严格产出 6 枚举：good_follow | good_boost | good_skip | false_negative_missed_winner | false_positive_missed_trap | neutral
 * - 同步产出细粒度子标签供深度诊断（含 size_boost_loss / size_cut_saved / size_cut_missed）
 */
export function classifyAttributionLabel(params: {
  blindPnlUsdc: number | null;
  finalSizeMultiplier: number;
  neutralThresholdUsdc?: number;
}): { label: AttributionLabel; subLabel: AttributionSubLabel } {
  const { blindPnlUsdc, finalSizeMultiplier } = params;
  const eps = Math.max(0, params.neutralThresholdUsdc ?? 0.05);

  if (blindPnlUsdc === null || !Number.isFinite(blindPnlUsdc) || Math.abs(blindPnlUsdc) <= eps) {
    return { label: 'neutral', subLabel: 'neutral' };
  }

  const mult = Number.isFinite(finalSizeMultiplier) ? finalSizeMultiplier : 0;

  if (blindPnlUsdc > eps) {
    if (mult > 1.0 + 1e-6) {
      return { label: 'good_boost', subLabel: 'size_boost_win' };
    }
    if (mult >= 0.75 - 1e-6) {
      return { label: 'good_follow', subLabel: 'true_positive_follow' };
    }
    if (mult <= 0.25 + 1e-6) {
      return { label: 'false_negative_missed_winner', subLabel: 'false_negative_missed_winner' };
    }
    return { label: 'neutral', subLabel: 'size_cut_missed' };
  }

  // blindPnlUsdc < -eps（亏损单）
  if (mult <= 1e-6) {
    return { label: 'good_skip', subLabel: 'true_negative_block' };
  }
  if (mult <= 0.5 + 1e-6) {
    return { label: 'good_skip', subLabel: 'size_cut_saved' };
  }
  if (mult > 1.0 + 1e-6) {
    return { label: 'false_positive_missed_trap', subLabel: 'size_boost_loss' };
  }
  return { label: 'false_positive_missed_trap', subLabel: 'false_positive_bad_follow' };
}

/**
 * 为单笔决策计算完整 21 列事后归因行（落盘 CH echelonfi.model_decision_outcomes）
 */
export function buildModelDecisionOutcomeRow(input: DecisionOutcomeInput): ModelDecisionOutcomeRow {
  const { decision, entryRefPx } = input;
  const nowMs = input.attributedAtMs ?? Date.now();
  const fwd = computeForwardPriceMetrics({
    asOfMs: decision.as_of_ms,
    entryRefPx,
    side: decision.side,
    candles: input.forwardCandles,
  });

  const blindPnl =
    input.blindPnlUsdc !== null && Number.isFinite(input.blindPnlUsdc)
      ? round(input.blindPnlUsdc, 6)
      : null;
  const modelPnl =
    input.modelPnlUsdc !== undefined && input.modelPnlUsdc !== null && Number.isFinite(input.modelPnlUsdc)
      ? round(input.modelPnlUsdc, 6)
      : blindPnl !== null
        ? round(blindPnl * decision.final_size_multiplier, 6)
        : null;
  const alphaPnl =
    blindPnl !== null && modelPnl !== null ? round(modelPnl - blindPnl, 6) : null;

  const realizedNetPnl =
    input.realizedRoundtripNetPnlUsdc !== undefined
      ? input.realizedRoundtripNetPnlUsdc
      : blindPnl;
  const riskUnit =
    input.riskUnitUsdc !== undefined && Number.isFinite(input.riskUnitUsdc) && input.riskUnitUsdc > 0
      ? input.riskUnitUsdc
      : null;
  const rMultiple =
    realizedNetPnl !== null && riskUnit !== null ? round(realizedNetPnl / riskUnit, 4) : null;

  const hasClosed = blindPnl !== null;
  let attributionStatus: ModelDecisionOutcomeRow['attribution_status'] = 'pending';
  if (hasClosed) attributionStatus = 'closed';
  else if (fwd.fwdRet24h !== null) attributionStatus = 'complete_24h';
  else if (fwd.fwdRet4h !== null) attributionStatus = 'partial_4h';
  else if (fwd.fwdRet1h !== null) attributionStatus = 'partial_1h';

  const attributionLabel: ModelDecisionOutcomeRow['attribution_label'] = hasClosed
    ? classifyAttributionLabel({
        blindPnlUsdc: blindPnl,
        finalSizeMultiplier: decision.final_size_multiplier,
        neutralThresholdUsdc: input.neutralThresholdUsdc,
      }).label
    : 'pending';

  const safeEntryPx =
    Number.isFinite(entryRefPx) && entryRefPx > 0 ? entryRefPx.toFixed(10) : '0.0000000000';

  return {
    decision_id: decision.decision_id,
    mode: decision.mode,
    experiment_round_id: decision.experiment_round_id,
    as_of_ms: decision.as_of_ms,
    attribution_status: attributionStatus,
    entry_ref_px: safeEntryPx,
    fwd_ret_1h: fwd.fwdRet1h,
    fwd_ret_4h: fwd.fwdRet4h,
    fwd_ret_24h: fwd.fwdRet24h,
    mfe_24h: fwd.mfe24h,
    mae_24h: fwd.mae24h,
    roundtrip_id: input.roundtripId ?? '',
    roundtrip_hold_sec:
      input.roundtripHoldSec !== undefined &&
      input.roundtripHoldSec !== null &&
      Number.isFinite(input.roundtripHoldSec)
        ? Math.max(0, Math.round(input.roundtripHoldSec))
        : null,
    realized_roundtrip_net_pnl_usdc: realizedNetPnl !== null ? round(realizedNetPnl, 6) : null,
    realized_roundtrip_r_multiple: rMultiple,
    blind_pnl_usdc: blindPnl,
    model_pnl_usdc: modelPnl,
    alpha_pnl_usdc: alphaPnl,
    attribution_label: attributionLabel,
    attributed_at_ms: attributionStatus !== 'pending' ? nowMs : null,
    updated_at_ms: nowMs,
  };
}

/**
 * 汇总实验级事后归因诊断：VW-FNR、VW-TNR、1.25x 放大净贡献、仓位熵、逐 Skill 归因与匿名 Top 10 错杀/漏拦案例
 */
export function summarizeExperimentAttribution(
  decisions: readonly ModelDecisionRow[],
  outcomes: readonly ModelDecisionOutcomeRow[],
  options?: { neutralThresholdUsdc?: number; topN?: number },
): ExperimentAttributionSummary {
  const outcomeById = new Map<string, ModelDecisionOutcomeRow>();
  for (const o of outcomes) outcomeById.set(o.decision_id, o);

  const topN = Math.max(1, options?.topN ?? 10);
  const labelCounts: Record<AttributionLabel | 'pending', number> = {
    good_follow: 0,
    good_boost: 0,
    good_skip: 0,
    false_negative_missed_winner: 0,
    false_positive_missed_trap: 0,
    neutral: 0,
    pending: 0,
  };
  const subLabelCounts: Record<AttributionSubLabel, number> = {
    true_positive_follow: 0,
    size_boost_win: 0,
    size_boost_loss: 0,
    true_negative_block: 0,
    size_cut_saved: 0,
    false_negative_missed_winner: 0,
    size_cut_missed: 0,
    false_positive_bad_follow: 0,
    neutral: 0,
  };

  let attributedDecisions = 0;
  let totalBlindWin = 0;
  let missedWinAmount = 0;
  let totalBlindLoss = 0;
  let savedLossAmount = 0;

  let boostCount = 0;
  let boostWin = 0;
  let boostLoss = 0;
  let boostBlindPnl = 0;
  let boostModelPnl = 0;
  let boostAlphaPnl = 0;

  const tiers: Record<string, number> = {
    '0%': 0,
    '25%': 0,
    '50%': 0,
    '75%': 0,
    '100%': 0,
    '125%': 0,
  };

  const skillAgg = new Map<
    string,
    {
      skillId: string;
      version: string;
      hitCount: number;
      multSum: number;
      followCount: number;
      reduceCount: number;
      skipCount: number;
      boostCount: number;
      blindPnlUsdc: number;
      modelPnlUsdc: number;
      alphaPnlUsdc: number;
      missedWinnerCount: number;
      missedTrapCount: number;
      goodSkipCount: number;
      goodBoostCount: number;
    }
  >();

  const missedWinners: AnonymizedAttributionCase[] = [];
  const missedTraps: AnonymizedAttributionCase[] = [];

  for (const d of decisions) {
    const mult = d.final_size_multiplier;
    const tierKey =
      mult <= 0.05
        ? '0%'
        : mult <= 0.37
          ? '25%'
          : mult <= 0.62
            ? '50%'
            : mult <= 0.87
              ? '75%'
              : mult <= 1.05
                ? '100%'
                : '125%';
    tiers[tierKey] = (tiers[tierKey] ?? 0) + 1;

    const outcome = outcomeById.get(d.decision_id);
    const blindPnl = outcome?.blind_pnl_usdc ?? null;
    const modelPnl = outcome?.model_pnl_usdc ?? null;
    const alphaPnl = outcome?.alpha_pnl_usdc ?? null;

    let label: AttributionLabel | 'pending' = 'pending';
    let subLabel: AttributionSubLabel = 'neutral';

    if (blindPnl !== null && modelPnl !== null && alphaPnl !== null) {
      attributedDecisions += 1;
      const cls = classifyAttributionLabel({
        blindPnlUsdc: blindPnl,
        finalSizeMultiplier: mult,
        neutralThresholdUsdc: options?.neutralThresholdUsdc,
      });
      label = cls.label;
      subLabel = cls.subLabel;
      subLabelCounts[subLabel] += 1;

      if (blindPnl > 0) {
        totalBlindWin += blindPnl;
        if (mult <= 0.25 + 1e-6) {
          missedWinAmount += (1 - mult) * blindPnl;
        }
      } else if (blindPnl < 0) {
        const absLoss = Math.abs(blindPnl);
        totalBlindLoss += absLoss;
        if (mult < 1.0) {
          savedLossAmount += (1 - mult) * absLoss;
        }
      }

      if (mult > 1.0 + 1e-6) {
        boostCount += 1;
        if (blindPnl > 0) boostWin += 1;
        else if (blindPnl < 0) boostLoss += 1;
        boostBlindPnl += blindPnl;
        boostModelPnl += modelPnl;
        boostAlphaPnl += alphaPnl;
      }

      if (label === 'false_negative_missed_winner') {
        missedWinners.push({
          decisionId: d.decision_id,
          assetClass: d.asset_class,
          side: d.side,
          signalAction: d.signal_action,
          matchedSkillIds: [...d.matched_skill_ids],
          finalAction: d.final_action,
          finalSizeMultiplier: mult,
          followProbability: d.follow_probability,
          riskScore1To5: d.risk_score_1_to_5,
          decisionBasis: d.decision_basis,
          blindPnlUsdc: round(blindPnl, 4),
          modelPnlUsdc: round(modelPnl, 4),
          alphaPnlUsdc: round(alphaPnl, 4),
          realizedRMultiple: outcome?.realized_roundtrip_r_multiple ?? null,
          fwdRet1h: outcome?.fwd_ret_1h ?? null,
          fwdRet4h: outcome?.fwd_ret_4h ?? null,
          fwdRet24h: outcome?.fwd_ret_24h ?? null,
          attributionLabel: label,
          subLabel,
        });
      } else if (label === 'false_positive_missed_trap') {
        missedTraps.push({
          decisionId: d.decision_id,
          assetClass: d.asset_class,
          side: d.side,
          signalAction: d.signal_action,
          matchedSkillIds: [...d.matched_skill_ids],
          finalAction: d.final_action,
          finalSizeMultiplier: mult,
          followProbability: d.follow_probability,
          riskScore1To5: d.risk_score_1_to_5,
          decisionBasis: d.decision_basis,
          blindPnlUsdc: round(blindPnl, 4),
          modelPnlUsdc: round(modelPnl, 4),
          alphaPnlUsdc: round(alphaPnl, 4),
          realizedRMultiple: outcome?.realized_roundtrip_r_multiple ?? null,
          fwdRet1h: outcome?.fwd_ret_1h ?? null,
          fwdRet4h: outcome?.fwd_ret_4h ?? null,
          fwdRet24h: outcome?.fwd_ret_24h ?? null,
          attributionLabel: label,
          subLabel,
        });
      }
    }

    labelCounts[label] += 1;

    // 逐 Skill 命中与盈亏归因
    const skills = d.matched_skill_ids.length > 0 ? d.matched_skill_ids : ['__base_neutral__'];
    const versions = d.matched_skill_ids.length > 0 ? d.skill_versions : ['0.0.2-baseline'];
    skills.forEach((skillId, idx) => {
      const version = versions[idx] ?? 'unknown';
      const key = `${skillId}@${version}`;
      let agg = skillAgg.get(key);
      if (!agg) {
        agg = {
          skillId,
          version,
          hitCount: 0,
          multSum: 0,
          followCount: 0,
          reduceCount: 0,
          skipCount: 0,
          boostCount: 0,
          blindPnlUsdc: 0,
          modelPnlUsdc: 0,
          alphaPnlUsdc: 0,
          missedWinnerCount: 0,
          missedTrapCount: 0,
          goodSkipCount: 0,
          goodBoostCount: 0,
        };
        skillAgg.set(key, agg);
      }
      agg.hitCount += 1;
      agg.multSum += mult;
      if (d.final_action === 'follow') agg.followCount += 1;
      else if (d.final_action === 'reduce') agg.reduceCount += 1;
      else agg.skipCount += 1;
      if (mult > 1.0 + 1e-6) agg.boostCount += 1;
      if (blindPnl !== null && modelPnl !== null && alphaPnl !== null) {
        agg.blindPnlUsdc += blindPnl;
        agg.modelPnlUsdc += modelPnl;
        agg.alphaPnlUsdc += alphaPnl;
      }
      if (label === 'false_negative_missed_winner') agg.missedWinnerCount += 1;
      if (label === 'false_positive_missed_trap') agg.missedTrapCount += 1;
      if (label === 'good_skip') agg.goodSkipCount += 1;
      if (label === 'good_boost') agg.goodBoostCount += 1;
    });
  }

  // 计算仓位分布香农熵与 0.50x 扎堆比
  const totalDec = decisions.length;
  let shannonEntropy = 0;
  let activeTierCount = 0;
  if (totalDec > 0) {
    for (const count of Object.values(tiers)) {
      if (count > 0) {
        activeTierCount += 1;
        const p = count / totalDec;
        shannonEntropy -= p * Math.log2(p);
      }
    }
  }
  const halfSizeClusterRatio = totalDec > 0 ? round((tiers['50%'] ?? 0) / totalDec, 4) : 0;

  missedWinners.sort((a, b) => a.alphaPnlUsdc - b.alphaPnlUsdc || b.blindPnlUsdc - a.blindPnlUsdc);
  missedTraps.sort((a, b) => a.modelPnlUsdc - b.modelPnlUsdc || a.blindPnlUsdc - b.blindPnlUsdc);

  const skillAttributions: SkillAttributionSummary[] = [...skillAgg.values()]
    .map((a) => ({
      skillId: a.skillId,
      version: a.version,
      hitCount: a.hitCount,
      avgMultiplier: a.hitCount > 0 ? round(a.multSum / a.hitCount, 4) : 0,
      followCount: a.followCount,
      reduceCount: a.reduceCount,
      skipCount: a.skipCount,
      boostCount: a.boostCount,
      blindPnlUsdc: round(a.blindPnlUsdc, 4),
      modelPnlUsdc: round(a.modelPnlUsdc, 4),
      alphaPnlUsdc: round(a.alphaPnlUsdc, 4),
      missedWinnerCount: a.missedWinnerCount,
      missedTrapCount: a.missedTrapCount,
      goodSkipCount: a.goodSkipCount,
      goodBoostCount: a.goodBoostCount,
    }))
    .sort((a, b) => b.hitCount - a.hitCount || a.skillId.localeCompare(b.skillId));

  return {
    totalDecisions: totalDec,
    attributedDecisions,
    labelCounts,
    subLabelCounts,
    vwFnr: totalBlindWin > 0 ? round(missedWinAmount / totalBlindWin, 4) : 0,
    vwTnr: totalBlindLoss > 0 ? round(savedLossAmount / totalBlindLoss, 4) : 0,
    boostStats: {
      count: boostCount,
      winCount: boostWin,
      lossCount: boostLoss,
      winRatePct: boostCount > 0 ? round((boostWin / boostCount) * 100, 2) : 0,
      blindPnlUsdc: round(boostBlindPnl, 4),
      modelPnlUsdc: round(boostModelPnl, 4),
      alphaPnlUsdc: round(boostAlphaPnl, 4),
      avgBlindPnlUsdc: boostCount > 0 ? round(boostBlindPnl / boostCount, 4) : 0,
    },
    positionDistribution: {
      tiers,
      halfSizeClusterRatio,
      shannonEntropy: round(shannonEntropy, 4),
      activeTierCount,
    },
    skillAttributions,
    topMissedWinners: missedWinners.slice(0, topN),
    topMissedTraps: missedTraps.slice(0, topN),
  };
}

/**
 * 基于权益曲线计算风险调整收益指标（Calmar 与年化 Sharpe）
 */
export function computeCurveRiskMetrics(params: {
  equityCurve: readonly CopyBacktestEquityPoint[];
  returnPct: number;
  maxDrawdownPct: number;
  effectiveDays: number;
}): { calmarRatio: number; sharpeRatio: number } {
  const days = Math.max(1, params.effectiveDays);
  const annualizedReturnPct = Math.max(-100, Math.min(10_000, params.returnPct * (365 / days)));

  let calmarRatio = 0;
  if (params.maxDrawdownPct > 0.01) {
    calmarRatio = annualizedReturnPct / params.maxDrawdownPct;
  } else if (params.returnPct > 0) {
    calmarRatio = Math.min(20, annualizedReturnPct / 1.0);
  }

  // 按 UTC 日桶采样计算日收益率 Sharpe
  const dailyClose = new Map<string, number>();
  for (const pt of params.equityCurve) {
    if (!Number.isFinite(pt.time) || !Number.isFinite(pt.equityUsdc) || pt.equityUsdc <= 0) continue;
    const day = new Date(pt.time * 1000).toISOString().slice(0, 10);
    dailyClose.set(day, pt.equityUsdc);
  }

  const series =
    dailyClose.size >= 3
      ? [...dailyClose.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, eq]) => eq)
      : params.equityCurve.map((p) => p.equityUsdc).filter((eq) => Number.isFinite(eq) && eq > 0);

  let sharpeRatio = 0;
  if (series.length >= 2) {
    const returns: number[] = [];
    for (let i = 1; i < series.length; i += 1) {
      const prev = series[i - 1]!;
      const curr = series[i]!;
      if (prev > 0) returns.push((curr - prev) / prev);
    }
    if (returns.length >= 2) {
      const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
      const variance =
        returns.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, returns.length - 1);
      const std = Math.sqrt(variance);
      if (std > 1e-9) {
        const periodsPerYear = dailyClose.size >= 3 ? 365 : Math.max(1, (returns.length / days) * 365);
        sharpeRatio = (mean / std) * Math.sqrt(periodsPerYear);
      }
    }
  }

  return {
    calmarRatio: round(calmarRatio, 4),
    sharpeRatio: round(sharpeRatio, 4),
  };
}

/**
 * ClickHouse 实验决策完整对话（37 列）与事后归因（21 列）批量写入器
 */
export class ClickHouseDecisionAuditWriter implements DecisionAuditWriter {
  private readonly chWrite: ClickHouseClient;

  constructor(chWrite: ClickHouseClient) {
    this.chWrite = chWrite;
  }

  async writeDecisions(rows: readonly ModelDecisionRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const sanitized = rows.map((r) => {
      if (r.final_action !== 'follow' && r.final_action !== 'reduce' && r.final_action !== 'skip') {
        throw new Error(`非法 final_action=${String(r.final_action)}，仅允许 follow|reduce|skip`);
      }
      return {
        ...r,
        risk_score_1_to_5:
          r.risk_score_1_to_5 !== null && Number.isFinite(r.risk_score_1_to_5)
            ? Math.min(5, Math.max(1, Math.round(r.risk_score_1_to_5)))
            : null,
        is_boosted: r.final_size_multiplier > 1.0 + 1e-6 ? 1 : 0,
      };
    });

    await this.chWrite.insert({
      table: 'echelonfi.model_decisions',
      values: sanitized,
      format: 'JSONEachRow',
    });
    return sanitized.length;
  }

  async writeOutcomes(rows: readonly ModelDecisionOutcomeRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    await this.chWrite.insert({
      table: 'echelonfi.model_decision_outcomes',
      values: [...rows],
      format: 'JSONEachRow',
    });
    return rows.length;
  }
}

/** 内存审计写入器（供单测与 dry-run 断言完整 37 列与 21 列） */
export class InMemoryDecisionAuditWriter implements DecisionAuditWriter {
  readonly decisions: ModelDecisionRow[] = [];
  readonly outcomes: ModelDecisionOutcomeRow[] = [];

  async writeDecisions(rows: readonly ModelDecisionRow[]): Promise<number> {
    this.decisions.push(...rows);
    return rows.length;
  }

  async writeOutcomes(rows: readonly ModelDecisionOutcomeRow[]): Promise<number> {
    this.outcomes.push(...rows);
    return rows.length;
  }
}
