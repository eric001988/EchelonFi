import { lookupDelayedPrice, type NormalizedFill } from './history-loader.js';
import type { SplitPartitionData } from './data-splitter.js';

/** 不可篡改的基础跟单摩擦成本参数（吃单 0.035% + Builder 0.05% + 滑点 5 bps + 资金费） */
export interface SimulatorCostParams {
  takerFeeBps: number; // 默认 3.5 bps = 0.035%
  builderFeeBps: number; // 默认 5 bps = 0.05%
  slippageBps: number; // 默认 5 bps = 0.05%
  fundingRatePer8hBps: number; // 默认 1 bps = 0.01% / 8h
  followerCapitalUsdc: number; // 标准化跟单资金（默认 1000 USDC）
}

export const DEFAULT_SIMULATOR_COSTS: SimulatorCostParams = {
  takerFeeBps: 3.5,
  builderFeeBps: 5,
  slippageBps: 5,
  fundingRatePer8hBps: 1,
  followerCapitalUsdc: 1000,
};

/** 研究员 AI 可提议优化的筛选规则与评分权重参数 */
export interface ScoringModelConfig {
  version: string;
  eliminationRules: {
    maxMakerRatio: number; // 默认 0.70（做市商挂单比例上限）
    minMedianHoldMinutes: number; // 默认 15（高频/剥头皮剔除门槛，分钟）
    maxAvgLeverage: number; // 默认 20（高杠杆赌徒剔除上限）
    minTradeCount: number; // 默认 8（当前窗口最小成交笔数）
    minActiveDays: number; // 默认 2（当前窗口最小活跃天数）
    maxSingleProfitShare: number; // 默认 0.50（单笔暴利占比上限，防运气型）
    minRetentionRate60s: number; // 默认 0.35（60s 最低收益保留率）
    maxAllowedDrawdown: number; // 默认 0.35（最大回撤硬上限）
  };
  tierThresholds: {
    sTierMinScore: number;
    aTierMinScore: number;
    minWinRateForS: number;
    minRetentionForS: number;
    maxDrawdownForS: number;
  };
  weights: {
    netPnlWeight: number;
    retentionWeight: number;
    winRateWeight: number;
    drawdownPenaltyWeight: number;
    sharpeWeight: number;
  };
}

export const BASELINE_MODEL_CONFIG: ScoringModelConfig = {
  version: 'v1.0.0-baseline',
  eliminationRules: {
    maxMakerRatio: 0.7,
    minMedianHoldMinutes: 15,
    maxAvgLeverage: 20,
    minTradeCount: 8,
    minActiveDays: 2,
    maxSingleProfitShare: 0.5,
    minRetentionRate60s: 0.35,
    maxAllowedDrawdown: 0.35,
  },
  tierThresholds: {
    sTierMinScore: 72,
    aTierMinScore: 52,
    minWinRateForS: 0.5,
    minRetentionForS: 0.6,
    maxDrawdownForS: 0.18,
  },
  weights: {
    netPnlWeight: 0.3,
    retentionWeight: 0.3,
    winRateWeight: 0.15,
    drawdownPenaltyWeight: 0.15,
    sharpeWeight: 0.1,
  },
};

export interface WhaleSingleDelayResult {
  whaleAddress: `0x${string}`;
  delaySec: number;
  rawPnlUsdc: number;
  followerNetPnlUsdc: number;
  retentionRate: number;
  maxDrawdown: number;
  winRate: number;
  sharpeRatio: number | null;
  tradeCount: number;
  roundTripCount: number;
  activeDays: number;
  makerRatio: number;
  medianHoldMinutes: number;
  avgLeverage: number;
  maxSingleProfitShare: number;
  candleMatchRate: number;
  score: number;
  eliminatedReason: string | null;
  recommendedTier: 'S' | 'A' | 'B' | 'eliminated';
  styleTag: string;
}

export interface PartitionBacktestSummary {
  split: SplitPartitionData['split'];
  delaysSec: number[];
  totalWhalesEvaluated: number;
  qualifiedCount: number;
  sTierCount: number;
  aTierCount: number;
  bTierCount: number;
  eliminatedCount: number;
  eliminatedByRule: Record<string, number>;
  avgFollowerNetPnlUsdc60s: number;
  avgRetentionRate60s: number;
  avgMaxDrawdown60s: number;
  avgWinRate60s: number;
  metrics: WhaleSingleDelayResult[];
  /** 按 60s 延迟（或首档延迟）汇总的每头鲸鱼表现 */
  primaryWhaleMetrics: WhaleSingleDelayResult[];
}

interface PositionState {
  qty: number; // 正=多，负=空
  rawAvgPx: number;
  followerAvgPx: number;
  openedAtMs: number;
  lastUpdatedAtMs: number;
  accumulatedEntryCostUsdc: number;
  accumulatedFundingCostUsdc: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function classifyStyle(medianHoldMin: number): string {
  if (medianHoldMin < 15) return '高频剥头皮';
  if (medianHoldMin < 120) return '分钟级波段';
  if (medianHoldMin < 720) return '日内趋势';
  return '多日波段';
}

/**
 * 模拟单头鲸鱼在指定分区、指定跟单延迟下的真实跟单表现
 */
function simulateWhaleAtDelay(
  whaleAddress: `0x${string}`,
  fills: readonly NormalizedFill[],
  partition: SplitPartitionData,
  delaySec: number,
  costs: SimulatorCostParams,
  modelConfig: ScoringModelConfig,
  estimatedAvgLeverage: number,
  accountValueUsd: number,
  hasRecentLiquidation: boolean,
): WhaleSingleDelayResult {
  const tradeCount = fills.length;
  const activeDaySet = new Set<string>();
  let makerCount = 0;
  let totalNotional = 0;
  let maxNotional = 0;

  for (const f of fills) {
    activeDaySet.add(new Date(f.timeMs).toISOString().slice(0, 10));
    if (!f.crossed) {
      makerCount += 1;
    }
    const ntl = f.px * f.sz;
    totalNotional += ntl;
    if (ntl > maxNotional) {
      maxNotional = ntl;
    }
  }

  const activeDays = activeDaySet.size;
  const makerRatio = tradeCount > 0 ? makerCount / tradeCount : 0;

  // 若资金体量已知，按 1000 USDC 跟单账户与鲸鱼净值比进行等比例缩放；否则按峰值单笔敞口缩放到 200 USDC 单笔
  const effectiveAccountValue =
    accountValueUsd > 0 ? accountValueUsd : Math.max(5_000, maxNotional * 3);
  const scaleFactor = clamp(costs.followerCapitalUsdc / effectiveAccountValue, 0.0001, 1);

  const takerFeeRate = costs.takerFeeBps / 10_000;
  const builderFeeRate = costs.builderFeeBps / 10_000;
  const slippageRate = costs.slippageBps / 10_000;
  const fundingRatePerMs = costs.fundingRatePer8hBps / 10_000 / (8 * 3600 * 1000);

  const positions = new Map<string, PositionState>();
  const holdDurationsMin: number[] = [];
  const roundTripFollowerPnls: number[] = [];
  const equityCurve: number[] = [costs.followerCapitalUsdc];

  let rawPnlUsdc = 0;
  let followerNetPnlUsdc = 0;
  let candleMatchedCount = 0;
  let candleLookupCount = 0;
  let peakNtl = 0;

  for (const f of fills) {
    const signedDelta = f.side === 'B' ? f.sz : -f.sz;
    const targetTimeMs = f.timeMs + delaySec * 1000;
    const candles = partition.candlesByCoin.get(f.coin);
    candleLookupCount += 1;
    const delayed = lookupDelayedPrice(candles, targetTimeMs);
    const baseExecPx = delayed ? delayed.px : f.px;
    if (delayed?.matchedCandle) {
      candleMatchedCount += 1;
    }

    // 额外惩罚无 K 线对齐时的价格不确定性
    const extraSlippage = delayed ? 0 : slippageRate;
    const totalSlip = slippageRate + extraSlippage;
    const followerExecPx = f.side === 'B' ? baseExecPx * (1 + totalSlip) : baseExecPx * (1 - totalSlip);

    const pos = positions.get(f.coin) ?? {
      qty: 0,
      rawAvgPx: f.px,
      followerAvgPx: followerExecPx,
      openedAtMs: f.timeMs,
      lastUpdatedAtMs: f.timeMs,
      accumulatedEntryCostUsdc: 0,
      accumulatedFundingCostUsdc: 0,
    };

    const followerOrderSz = f.sz * scaleFactor;
    const followerOrderNtl = followerExecPx * followerOrderSz;
    const orderCosts = followerOrderNtl * (takerFeeRate + builderFeeRate);

    // 估算持仓期间资金费
    let fundingCost = 0;
    if (pos.qty !== 0 && f.timeMs > pos.lastUpdatedAtMs) {
      const heldNtl = Math.abs(pos.qty) * scaleFactor * followerExecPx;
      fundingCost = heldNtl * (f.timeMs - pos.lastUpdatedAtMs) * fundingRatePerMs;
    }

    // 扣除本笔交易吃单费、Builder Fee 与累计资金费
    followerNetPnlUsdc -= orderCosts + fundingCost;
    rawPnlUsdc -= f.feeUsdc * scaleFactor;

    const sameDir = pos.qty === 0 || (pos.qty > 0 && signedDelta > 0) || (pos.qty < 0 && signedDelta < 0);

    if (sameDir) {
      const prevAbs = Math.abs(pos.qty);
      const addAbs = Math.abs(signedDelta);
      const newAbs = prevAbs + addAbs;
      pos.rawAvgPx = newAbs > 0 ? (pos.rawAvgPx * prevAbs + f.px * addAbs) / newAbs : f.px;
      pos.followerAvgPx =
        newAbs > 0 ? (pos.followerAvgPx * prevAbs + followerExecPx * addAbs) / newAbs : followerExecPx;
      if (pos.qty === 0) {
        pos.openedAtMs = f.timeMs;
      }
      pos.qty += signedDelta;
      pos.lastUpdatedAtMs = f.timeMs;
      pos.accumulatedEntryCostUsdc += orderCosts;
      pos.accumulatedFundingCostUsdc += fundingCost;
      positions.set(f.coin, pos);
    } else {
      // 减仓、平仓或反手
      const prevAbs = Math.abs(pos.qty);
      const deltaAbs = Math.abs(signedDelta);
      const closeAbs = Math.min(prevAbs, deltaAbs);
      const closePosRatio = prevAbs > 0 ? closeAbs / prevAbs : 1;
      const closeOrderCostShare = deltaAbs > 0 ? orderCosts * (closeAbs / deltaAbs) : orderCosts;
      const newFlipEntryCost = orderCosts - closeOrderCostShare;
      const directionSign = pos.qty > 0 ? 1 : -1;

      const rawRealized = directionSign * (f.px - pos.rawAvgPx) * closeAbs * scaleFactor;
      const followerRealized =
        directionSign * (followerExecPx - pos.followerAvgPx) * closeAbs * scaleFactor;

      rawPnlUsdc += rawRealized;
      followerNetPnlUsdc += followerRealized;

      const allocatedEntryCost = pos.accumulatedEntryCostUsdc * closePosRatio;
      const allocatedFundingCost = (pos.accumulatedFundingCostUsdc + fundingCost) * closePosRatio;
      pos.accumulatedEntryCostUsdc = Math.max(0, pos.accumulatedEntryCostUsdc - allocatedEntryCost);
      pos.accumulatedFundingCostUsdc = Math.max(
        0,
        pos.accumulatedFundingCostUsdc + fundingCost - allocatedFundingCost,
      );

      // 单回合净盈亏全口径扣减：平仓滑点后已实现毛利 - 按比例摊销的开仓手续费/Builder费 - 平仓手续费/Builder费 - 资金费
      const netRoundTrip =
        followerRealized - closeOrderCostShare - allocatedEntryCost - allocatedFundingCost;
      roundTripFollowerPnls.push(netRoundTrip);
      holdDurationsMin.push(Math.max(0, (f.timeMs - pos.openedAtMs) / 60_000));

      const remaining = pos.qty + signedDelta;
      if (Math.abs(remaining) < 1e-10) {
        positions.delete(f.coin);
      } else if ((remaining > 0 && pos.qty < 0) || (remaining < 0 && pos.qty > 0)) {
        // 反手：剩余部分作为反向新开仓，并携带反手开仓分摊成本
        positions.set(f.coin, {
          qty: remaining,
          rawAvgPx: f.px,
          followerAvgPx: followerExecPx,
          openedAtMs: f.timeMs,
          lastUpdatedAtMs: f.timeMs,
          accumulatedEntryCostUsdc: newFlipEntryCost,
          accumulatedFundingCostUsdc: 0,
        });
      } else {
        pos.qty = remaining;
        pos.lastUpdatedAtMs = f.timeMs;
        positions.set(f.coin, pos);
      }
    }

    // 追踪峰值敞口和净值曲线
    let currentNtl = 0;
    for (const [c, p] of positions.entries()) {
      const refPx = c === f.coin ? f.px : p.rawAvgPx;
      currentNtl += Math.abs(p.qty) * refPx;
    }
    if (currentNtl > peakNtl) {
      peakNtl = currentNtl;
    }
    equityCurve.push(costs.followerCapitalUsdc + followerNetPnlUsdc);
  }

  // 对窗口结束仍持有的未平仓位按分区期末（严格 <= partition.endTimeMs）最后一根可达 K 线市价结算（Mark-to-Market）
  for (const [coin, pos] of positions.entries()) {
    const candles = partition.candlesByCoin.get(coin);
    let lastCandle = undefined;
    if (candles && candles.length > 0) {
      for (let i = candles.length - 1; i >= 0; i -= 1) {
        const c = candles[i]!;
        if (c.T <= partition.endTimeMs) {
          lastCandle = c;
          break;
        }
      }
      if (!lastCandle) {
        for (let i = candles.length - 1; i >= 0; i -= 1) {
          const c = candles[i]!;
          if (c.t <= partition.endTimeMs) {
            lastCandle = c;
            break;
          }
        }
      }
    }
    const markPx = lastCandle ? lastCandle.c : pos.rawAvgPx;
    const directionSign = pos.qty > 0 ? 1 : -1;
    const absQty = Math.abs(pos.qty);
    const closeCost = absQty * scaleFactor * markPx * (takerFeeRate + builderFeeRate + slippageRate);
    const rawMtm = directionSign * (markPx - pos.rawAvgPx) * absQty * scaleFactor;
    const followerMtm = directionSign * (markPx - pos.followerAvgPx) * absQty * scaleFactor - closeCost;

    rawPnlUsdc += rawMtm;
    followerNetPnlUsdc += followerMtm;
    roundTripFollowerPnls.push(
      followerMtm - pos.accumulatedEntryCostUsdc - pos.accumulatedFundingCostUsdc,
    );
    holdDurationsMin.push(Math.max(0, (partition.endTimeMs - pos.openedAtMs) / 60_000));
    equityCurve.push(costs.followerCapitalUsdc + followerNetPnlUsdc);
  }

  // 计算最大回撤（相对净值峰值，截断于 [0, 1]）
  let peakEq = equityCurve[0] ?? costs.followerCapitalUsdc;
  let maxDrawdown = 0;
  for (const eq of equityCurve) {
    if (eq > peakEq) {
      peakEq = eq;
    }
    if (peakEq > 0) {
      const dd = (peakEq - eq) / peakEq;
      if (dd > maxDrawdown) {
        maxDrawdown = dd;
      }
    }
  }
  maxDrawdown = clamp(maxDrawdown, 0, 1);

  const roundTripCount = roundTripFollowerPnls.length;
  const winCount = roundTripFollowerPnls.filter((p) => p > 0).length;
  const winRate = roundTripCount > 0 ? winCount / roundTripCount : 0;

  const totalPositiveProfit = roundTripFollowerPnls
    .filter((p) => p > 0)
    .reduce((acc, v) => acc + v, 0);
  const maxSingleProfit = roundTripFollowerPnls.reduce((mx, v) => (v > mx ? v : mx), 0);
  const maxSingleProfitShare =
    totalPositiveProfit > 0 ? clamp(maxSingleProfit / totalPositiveProfit, 0, 1) : 0;

  // 收益保留率 = 跟单者净收益 / 鲸鱼同比例原始收益（若原始收益 <= 0，按稳健比例处理）
  let retentionRate = 0;
  if (rawPnlUsdc > 0.01) {
    retentionRate = clamp(followerNetPnlUsdc / rawPnlUsdc, -2, 1.5);
  } else if (rawPnlUsdc < -0.01 && followerNetPnlUsdc < 0) {
    retentionRate = 0;
  }

  // 简化夏普比率（按单回合收益率序列估算）
  let sharpeRatio: number | null = null;
  if (roundTripFollowerPnls.length >= 3) {
    const returns = roundTripFollowerPnls.map((p) => p / costs.followerCapitalUsdc);
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance =
      returns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / Math.max(1, returns.length - 1);
    const std = Math.sqrt(variance);
    if (std > 1e-8) {
      sharpeRatio = Number(((mean / std) * Math.sqrt(returns.length)).toFixed(4));
    }
  }

  const medianHoldMinutes = median(holdDurationsMin);
  const inferredLeverage =
    estimatedAvgLeverage > 0
      ? estimatedAvgLeverage
      : effectiveAccountValue > 0
        ? peakNtl / effectiveAccountValue
        : 0;
  const avgLeverage = Number(clamp(inferredLeverage, 0, 100).toFixed(2));

  // 硬性剔除规则判定（按分区实际时间跨度自适应折算样本数门槛，防止短期 20% 分片误杀低频波段鲸鱼）
  const rules = modelConfig.eliminationRules;
  const partitionDays = Math.max(1, (partition.endTimeMs - partition.startTimeMs) / 86_400_000);
  const windowScale = clamp(partitionDays / 10, 0.2, 1);
  const effectiveMinTrades = Math.max(2, Math.round(rules.minTradeCount * windowScale));
  const effectiveMinDays = Math.max(1, Math.round(rules.minActiveDays * windowScale));

  let eliminatedReason: string | null = null;
  if (tradeCount < effectiveMinTrades || activeDays < effectiveMinDays) {
    eliminatedReason = `样本不足(成交${tradeCount}笔/${activeDays}天)`;
  } else if (makerRatio > rules.maxMakerRatio && medianHoldMinutes < 10) {
    eliminatedReason = `疑似做市商(挂单占比${(makerRatio * 100).toFixed(1)}%)`;
  } else if (medianHoldMinutes < rules.minMedianHoldMinutes) {
    eliminatedReason = `高频剥头皮(持仓中位数${medianHoldMinutes.toFixed(1)}分钟)`;
  } else if (avgLeverage > rules.maxAvgLeverage || hasRecentLiquidation) {
    eliminatedReason = `高杠杆风险(平均杠杆${avgLeverage.toFixed(1)}x)`;
  } else if (
    roundTripCount >= 4 &&
    maxSingleProfitShare > rules.maxSingleProfitShare &&
    roundTripCount < 20
  ) {
    eliminatedReason = `运气型集中盈利(单笔贡献${(maxSingleProfitShare * 100).toFixed(1)}%)`;
  } else if (followerNetPnlUsdc <= 0) {
    eliminatedReason = `扣费后跟单净收益为负(${followerNetPnlUsdc.toFixed(2)} USDC)`;
  } else if (retentionRate < rules.minRetentionRate60s) {
    eliminatedReason = `延迟收益保留率过低(${(retentionRate * 100).toFixed(1)}%)`;
  } else if (maxDrawdown > rules.maxAllowedDrawdown) {
    eliminatedReason = `最大回撤超限(${(maxDrawdown * 100).toFixed(1)}%)`;
  }

  // 综合评分（0-100）
  const w = modelConfig.weights;
  const roiNorm = clamp((followerNetPnlUsdc / costs.followerCapitalUsdc) * 400, 0, 100);
  const retNorm = clamp(retentionRate * 100, 0, 100);
  const winNorm = clamp(winRate * 100, 0, 100);
  const ddSafetyNorm = clamp((1 - maxDrawdown / 0.5) * 100, 0, 100);
  const sharpeNorm = sharpeRatio !== null ? clamp((sharpeRatio / 3) * 100, 0, 100) : 40;

  const score = Number(
    clamp(
      roiNorm * w.netPnlWeight +
        retNorm * w.retentionWeight +
        winNorm * w.winRateWeight +
        ddSafetyNorm * w.drawdownPenaltyWeight +
        sharpeNorm * w.sharpeWeight,
      0,
      100,
    ).toFixed(2),
  );

  let recommendedTier: 'S' | 'A' | 'B' | 'eliminated' = 'eliminated';
  if (!eliminatedReason) {
    const t = modelConfig.tierThresholds;
    if (
      score >= t.sTierMinScore &&
      winRate >= t.minWinRateForS &&
      retentionRate >= t.minRetentionForS &&
      maxDrawdown <= t.maxDrawdownForS
    ) {
      recommendedTier = 'S';
    } else if (score >= t.aTierMinScore) {
      recommendedTier = 'A';
    } else {
      recommendedTier = 'B';
    }
  }

  return {
    whaleAddress,
    delaySec,
    rawPnlUsdc: Number(rawPnlUsdc.toFixed(6)),
    followerNetPnlUsdc: Number(followerNetPnlUsdc.toFixed(6)),
    retentionRate: Number(retentionRate.toFixed(4)),
    maxDrawdown: Number(maxDrawdown.toFixed(4)),
    winRate: Number(winRate.toFixed(4)),
    sharpeRatio,
    tradeCount,
    roundTripCount,
    activeDays,
    makerRatio: Number(makerRatio.toFixed(4)),
    medianHoldMinutes: Number(medianHoldMinutes.toFixed(2)),
    avgLeverage,
    maxSingleProfitShare: Number(maxSingleProfitShare.toFixed(4)),
    candleMatchRate: candleLookupCount > 0 ? Number((candleMatchedCount / candleLookupCount).toFixed(4)) : 0,
    score,
    eliminatedReason,
    recommendedTier,
    styleTag: classifyStyle(medianHoldMinutes),
  };
}

/**
 * 对某个时间分区（Train / Validation / Sealed Holdout）执行多档延迟标准化跟单回测
 */
export function runPartitionBacktest(params: {
  partition: SplitPartitionData;
  delaysSec?: number[];
  costs?: Partial<SimulatorCostParams>;
  modelConfig?: ScoringModelConfig;
}): PartitionBacktestSummary {
  const delaysSec = params.delaysSec && params.delaysSec.length > 0 ? params.delaysSec : [30, 60, 180];
  const costs: SimulatorCostParams = {
    ...DEFAULT_SIMULATOR_COSTS,
    ...params.costs,
  };
  const modelConfig = params.modelConfig ?? BASELINE_MODEL_CONFIG;

  const allMetrics: WhaleSingleDelayResult[] = [];
  const primaryMetrics: WhaleSingleDelayResult[] = [];
  const primaryDelay = delaysSec.includes(60) ? 60 : delaysSec[0]!;

  for (const candidate of params.partition.candidates) {
    const fills = params.partition.fillsByWhale.get(candidate.address) ?? [];
    for (const delaySec of delaysSec) {
      const result = simulateWhaleAtDelay(
        candidate.address,
        fills,
        params.partition,
        delaySec,
        costs,
        modelConfig,
        candidate.estimatedAvgLeverage,
        candidate.accountValueUsd,
        candidate.hasRecentLiquidation,
      );
      allMetrics.push(result);
      if (delaySec === primaryDelay) {
        primaryMetrics.push(result);
      }
    }
  }

  const eliminatedByRule: Record<string, number> = {};
  let sTierCount = 0;
  let aTierCount = 0;
  let bTierCount = 0;
  let eliminatedCount = 0;

  for (const m of primaryMetrics) {
    if (m.recommendedTier === 'S') sTierCount += 1;
    else if (m.recommendedTier === 'A') aTierCount += 1;
    else if (m.recommendedTier === 'B') bTierCount += 1;
    else {
      eliminatedCount += 1;
      const bucket = (m.eliminatedReason ?? '其他原因').split('(')[0]!;
      eliminatedByRule[bucket] = (eliminatedByRule[bucket] ?? 0) + 1;
    }
  }

  const count = Math.max(1, primaryMetrics.length);
  const avgFollowerNetPnlUsdc60s = Number(
    (primaryMetrics.reduce((a, m) => a + m.followerNetPnlUsdc, 0) / count).toFixed(4),
  );
  const avgRetentionRate60s = Number(
    (primaryMetrics.reduce((a, m) => a + m.retentionRate, 0) / count).toFixed(4),
  );
  const avgMaxDrawdown60s = Number(
    (primaryMetrics.reduce((a, m) => a + m.maxDrawdown, 0) / count).toFixed(4),
  );
  const avgWinRate60s = Number(
    (primaryMetrics.reduce((a, m) => a + m.winRate, 0) / count).toFixed(4),
  );

  return {
    split: params.partition.split,
    delaysSec,
    totalWhalesEvaluated: primaryMetrics.length,
    qualifiedCount: sTierCount + aTierCount + bTierCount,
    sTierCount,
    aTierCount,
    bTierCount,
    eliminatedCount,
    eliminatedByRule,
    avgFollowerNetPnlUsdc60s,
    avgRetentionRate60s,
    avgMaxDrawdown60s,
    avgWinRate60s,
    metrics: allMetrics,
    primaryWhaleMetrics: primaryMetrics,
  };
}
