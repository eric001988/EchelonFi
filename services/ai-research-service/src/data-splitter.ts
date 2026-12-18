import type { DatasetSplit } from '@echelonfi/contracts';
import type {
  CandidateWhaleProfile,
  CandlePoint,
  LoadedHistoricalDataset,
  NormalizedFill,
} from './history-loader.js';

/** 写死不可篡改的评估指标清单（AI 无权修改或替换） */
export const IMMUTABLE_EVALUATION_METRICS = Object.freeze([
  'followerNetPnlUsdc',
  'retentionRate',
  'maxDrawdown',
  'winRate',
] as const);

export type ImmutableEvaluationMetric = (typeof IMMUTABLE_EVALUATION_METRICS)[number];

/** 单个时间分区数据切片 */
export interface SplitPartitionData {
  split: DatasetSplit;
  startTimeMs: number;
  endTimeMs: number;
  candidates: CandidateWhaleProfile[];
  fillsByWhale: Map<`0x${string}`, NormalizedFill[]>;
  candlesByCoin: Map<string, CandlePoint[]>;
  totalFills: number;
}

/** 切分时间边界元数据 */
export interface SplitBoundaries {
  basis: 'requested_window' | 'effective_fills_window';
  trainStartMs: number;
  trainEndMs: number;
  valStartMs: number;
  valEndMs: number;
  holdoutStartMs: number;
  holdoutEndMs: number;
}

/** 研究员 AI 沙箱视图（仅含 Train + Validation 脱敏摘要，物理隔离 Sealed Holdout） */
export interface ResearcherSandboxSummary {
  splitBoundaries: {
    basis: SplitBoundaries['basis'];
    trainStartMs: number;
    trainEndMs: number;
    valStartMs: number;
    valEndMs: number;
    // 明确告知 Holdout 已被物理封存，不泄露任何 Holdout 明细与边界数据
    holdoutSealed: true;
  };
  immutableMetrics: readonly ImmutableEvaluationMetric[];
  trainStats: {
    totalFills: number;
    activeWhales: number;
    qualifiedCount: number;
    eliminatedByRule: Record<string, number>;
    avgRetention60s: number;
    avgFollowerNetPnlUsdc: number;
    avgMaxDrawdown: number;
    avgWinRate: number;
  };
  validationStats: {
    totalFills: number;
    activeWhales: number;
    qualifiedCount: number;
    eliminatedByRule: Record<string, number>;
    avgRetention60s: number;
    avgFollowerNetPnlUsdc: number;
    avgMaxDrawdown: number;
    avgWinRate: number;
  };
  /** 仅提供 Train+Val 阶段聚合后的候选特征（不含 Holdout 明细，不含原始逐笔成交） */
  candidateAggregates: Array<{
    whaleId: string; // 脱敏序号，防止模型过拟合特定已知地址名
    trainNetPnlUsdc: number;
    valNetPnlUsdc: number;
    valRetention60s: number;
    valMaxDrawdown: number;
    valWinRate: number;
    valTradeCount: number;
    valMakerRatio: number;
    valMedianHoldMin: number;
    valAvgLeverage: number;
    eliminatedReason: string | null;
    tier: 'S' | 'A' | 'B' | 'eliminated';
  }>;
}

/**
 * 封存测试集保险箱：仅允许评审 AI 通过后由验收器一次性消费，禁止任何重复访问或研究员读取
 */
export interface SealedHoldoutVault {
  readonly isConsumed: () => boolean;
  readonly getTimeBounds: () => { startTimeMs: number; endTimeMs: number };
  readonly consumeOnce: () => SplitPartitionData;
}

export interface ThreeWaySplitResult {
  boundaries: SplitBoundaries;
  train: SplitPartitionData;
  validation: SplitPartitionData;
  sealedHoldoutVault: SealedHoldoutVault;
}

function slicePartition(
  dataset: LoadedHistoricalDataset,
  split: DatasetSplit,
  startTimeMs: number,
  endTimeMs: number,
  inclusiveEnd: boolean,
): SplitPartitionData {
  const fillsByWhale = new Map<`0x${string}`, NormalizedFill[]>();
  let totalFills = 0;

  for (const [addr, fills] of dataset.fillsByWhale.entries()) {
    const filtered = fills.filter((f) =>
      inclusiveEnd
        ? f.timeMs >= startTimeMs && f.timeMs <= endTimeMs
        : f.timeMs >= startTimeMs && f.timeMs < endTimeMs,
    );
    fillsByWhale.set(addr, filtered);
    totalFills += filtered.length;
  }

  // K 线包含前后 5 分钟缓冲以便延迟 30/60/180s 查价，但绝不跨越分区的未来信息（仅允许用于延迟执行时刻 <= partitionEnd + 180s 的开平仓查价）
  const candlesByCoin = new Map<string, CandlePoint[]>();
  for (const [coin, candles] of dataset.candlesByCoin.entries()) {
    const padAfter = 5 * 60 * 1000;
    candlesByCoin.set(
      coin,
      candles.filter((c) => c.T >= startTimeMs && c.t <= endTimeMs + padAfter),
    );
  }

  return {
    split,
    startTimeMs,
    endTimeMs,
    candidates: dataset.candidates,
    fillsByWhale,
    candlesByCoin,
    totalFills,
  };
}

/**
 * 严格按时间顺序切分为 Train (60%) / Validation (20%) / Sealed Holdout (20%)
 * 并把 Sealed Holdout 封装进一次性消费保险箱
 */
export function splitDatasetThreeWays(dataset: LoadedHistoricalDataset): ThreeWaySplitResult {
  let startMs = dataset.requestedStartMs;
  let endMs = dataset.requestedEndMs;
  let basis: SplitBoundaries['basis'] = 'requested_window';

  // 检查请求窗口内前 60%（Train）是否有足够成交样本；若高活跃鲸鱼近期 2000 笔全落在窗口末段，则锚定到有效成交时间跨度后再做严格 60/20/20 时序切分
  const reqSpan = Math.max(1, endMs - startMs);
  const reqTrainEnd = startMs + Math.floor(reqSpan * 0.6);
  let reqTrainCount = 0;
  let minFillTime = Number.POSITIVE_INFINITY;
  let maxFillTime = 0;

  for (const fills of dataset.fillsByWhale.values()) {
    for (const f of fills) {
      if (f.timeMs >= startMs && f.timeMs < reqTrainEnd) {
        reqTrainCount += 1;
      }
      if (f.timeMs < minFillTime) minFillTime = f.timeMs;
      if (f.timeMs > maxFillTime) maxFillTime = f.timeMs;
    }
  }

  if (reqTrainCount < 20 && Number.isFinite(minFillTime) && maxFillTime > minFillTime + 60_000) {
    startMs = minFillTime;
    endMs = maxFillTime;
    basis = 'effective_fills_window';
  }

  const totalSpan = Math.max(300_000, endMs - startMs);
  const trainEndMs = startMs + Math.floor(totalSpan * 0.6);
  const valEndMs = startMs + Math.floor(totalSpan * 0.8);

  const boundaries: SplitBoundaries = {
    basis,
    trainStartMs: startMs,
    trainEndMs,
    valStartMs: trainEndMs,
    valEndMs,
    holdoutStartMs: valEndMs,
    holdoutEndMs: endMs,
  };

  const train = slicePartition(dataset, 'train', startMs, trainEndMs, false);
  const validation = slicePartition(dataset, 'validation', trainEndMs, valEndMs, false);
  const holdoutRaw = slicePartition(dataset, 'sealed_test', valEndMs, endMs, true);

  let consumed = false;
  const sealedHoldoutVault: SealedHoldoutVault = {
    isConsumed: () => consumed,
    getTimeBounds: () => ({
      startTimeMs: boundaries.holdoutStartMs,
      endTimeMs: boundaries.holdoutEndMs,
    }),
    consumeOnce: () => {
      if (consumed) {
        throw new Error(
          '反泄漏沙箱阻断：Sealed Holdout 数据集已被消费，严禁在同一轮研究中重复读取或调参',
        );
      }
      consumed = true;
      return holdoutRaw;
    },
  };

  return {
    boundaries,
    train,
    validation,
    sealedHoldoutVault,
  };
}
