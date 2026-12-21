import type { KoiStyleTag } from '@echelonfi/contracts';
import type { PitCandle } from '@echelonfi/decision-core';
import type { CoinLiquidityInfo, KoiV2EvaluationResult } from './v2-engine.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const EPS = 1e-9;
const MAJOR_COINS = new Set(['BTC', 'ETH', 'SOL']);

export type PortfolioAssetSector =
  | 'MAJOR_BETA'
  | 'ALT_HIGH_LIQ'
  | 'HIP3_TRADFI'
  | 'ALT_LONG_TAIL';

/** 组合级 PIT 相关性与持仓时间重叠去重配置（融合 koi-exp-6 + koi-exp-7 共识） */
export interface DiversifiedKoiPortfolioOptions {
  /** 严格 PIT 截止时间戳（毫秒），缺省取候选集最小 asOfMs（绝不访问 >= asOfMs 数据） */
  asOfMs?: number;
  /** 评估回望窗口天数（缺省取候选集 windowDays） */
  windowDays?: number;
  /** 是否允许 B 级锦鲤进入组合候选池（默认 true） */
  allowTierB?: boolean;
  /** 最大推荐组合人数（默认 6） */
  maxPortfolioSize?: number;
  /** 每风格桶默认名额（默认 1） */
  maxPerStyleBucket?: number;
  /** 是否允许同风格极低相关且非高时间重叠的动态扩容（默认 true，上限 intraStyleHardCap） */
  allowLowCorrIntraStyleOverflow?: boolean;
  /** 同风格扩容允许的最大 6h MtM 相关性（默认 0.22） */
  intraStyleOverflowMaxMtmCorr?: number;
  /** 同风格扩容允许的最大综合冗余度（默认 0.30） */
  intraStyleOverflowMaxCompositeRedundancy?: number;
  /** 同风格扩容允许的最大持仓时间重叠度（默认 0.85） */
  intraStyleOverflowMaxTimeOverlap?: number;
  /** 同风格硬上限（默认 2） */
  intraStyleHardCap?: number;
  /** 同风格高持仓时间重叠去重红线（koi-exp-7，默认 0.90，精准识别 97.5% 同源克隆） */
  maxSameStyleTimeOverlapRatio?: number;
  /** 全局两两 6h MtM 收益相关性硬上限（默认 0.48） */
  maxPairwiseMtmCorr?: number;
  /** 全局两两四维综合冗余度硬上限（默认 0.52） */
  maxPairwiseCompositeRedundancy?: number;
  /** 全局两两 4h 同币同向持仓槽位重叠上限（默认 0.40） */
  maxPairwiseSlotOverlap?: number;
  /** 当组合人数 >= 3 时的单币平均暴露硬上限（默认 0.55） */
  maxPortfolioSingleCoinShareAt3Plus?: number;
  /** 四维综合冗余度权重 */
  corrWeights?: {
    mtm6h: number;
    signedCoin: number;
    signedSector: number;
    slot4hOverlap: number;
  };
  /** MGK 全局子集效用寻优参数 */
  divAlphaNeff?: number;
  styleBetaCoverage?: number;
  mddGammaPenalty?: number;
  /** 可选：已收盘 1h K 线映射（用于更精确的 6h 盯市收益相关性；未传时自动降级为轮次时间均摊 6h 收益相关，仍 100% 严格 PIT） */
  candles1hByCoin?: Readonly<Record<string, readonly PitCandle[]>>;
  /** 可选：币种流动性元数据映射（用于宏观板块 Beta 归类） */
  coinLiquidityByCoin?: Readonly<Record<string, CoinLiquidityInfo>>;
}

export interface PairwiseKoiCorrelation {
  addressA: `0x${string}`;
  addressB: `0x${string}`;
  mtm6hCorr: number;
  timeOverlapRatio: number;
  sameCoinOverlapRatio: number;
  sameCoinDirOverlapRatio: number;
  signedCoinCosine: number;
  signedSectorCosine: number;
  slot4hOverlap: number;
  compositeRedundancy: number;
}

export interface DiversifiedPortfolioSelectedItem {
  address: `0x${string}`;
  evaluation: KoiV2EvaluationResult;
  styleTag: KoiStyleTag;
  qualityScore: number;
  stylePurity: number;
  maxMtmCorrWithSelected: number;
  maxTimeOverlapWithSelected: number;
  maxCompositeRedundancyWithSelected: number;
}

export interface DiversifiedPortfolioRejectedItem {
  address: `0x${string}`;
  evaluation: KoiV2EvaluationResult;
  styleTag: KoiStyleTag;
  qualityScore: number;
  reason: string;
  conflictWith: `0x${string}` | null;
  mtm6hCorr: number;
  timeOverlapRatio: number;
  compositeRedundancy: number;
}

export interface DiversifiedKoiPortfolioResult {
  asOfMs: number;
  windowDays: number;
  qualifiedInputCount: number;
  selectedCount: number;
  selectedAddresses: `0x${string}`[];
  selected: DiversifiedPortfolioSelectedItem[];
  dedupRejected: DiversifiedPortfolioRejectedItem[];
  pairwiseMatrix: PairwiseKoiCorrelation[];
  diagnostics: {
    styleDistribution: Record<string, number>;
    distinctStylesCount: number;
    effectiveBetsNeff: number;
    avgPairwiseMtmCorr: number;
    maxPairwiseMtmCorr: number;
    avgPairwiseTimeOverlap: number;
    maxPairwiseTimeOverlap: number;
    avgPairwiseCompositeRedundancy: number;
    pitSyntheticMddPct: number;
    pitObjectiveUtility: number;
  };
}

interface CandidateProfile {
  evaluation: KoiV2EvaluationResult;
  styleTag: KoiStyleTag;
  qualityScore: number;
  stylePurity: number;
  coinShares: Map<string, number>;
  signedCoinShares: Map<string, number>;
  signedSectorShares: Map<PortfolioAssetSector, number>;
  mtm6hReturns: number[];
  slot4hHoldings: Set<string>;
  intervals: Array<{ startMs: number; endMs: number; coin: string; direction: 'long' | 'short' }>;
}

interface ResolvedOptions {
  allowTierB: boolean;
  maxPortfolioSize: number;
  maxPerStyleBucket: number;
  allowLowCorrIntraStyleOverflow: boolean;
  intraStyleOverflowMaxMtmCorr: number;
  intraStyleOverflowMaxCompositeRedundancy: number;
  intraStyleOverflowMaxTimeOverlap: number;
  intraStyleHardCap: number;
  maxSameStyleTimeOverlapRatio: number;
  maxPairwiseMtmCorr: number;
  maxPairwiseCompositeRedundancy: number;
  maxPairwiseSlotOverlap: number;
  maxPortfolioSingleCoinShareAt3Plus: number;
  corrWeights: {
    mtm6h: number;
    signedCoin: number;
    signedSector: number;
    slot4hOverlap: number;
  };
  divAlphaNeff: number;
  styleBetaCoverage: number;
  mddGammaPenalty: number;
}

const DEFAULT_OPTIONS: ResolvedOptions = {
  allowTierB: true,
  maxPortfolioSize: 6,
  maxPerStyleBucket: 1,
  allowLowCorrIntraStyleOverflow: true,
  intraStyleOverflowMaxMtmCorr: 0.22,
  intraStyleOverflowMaxCompositeRedundancy: 0.3,
  intraStyleOverflowMaxTimeOverlap: 0.85,
  intraStyleHardCap: 2,
  maxSameStyleTimeOverlapRatio: 0.9,
  maxPairwiseMtmCorr: 0.48,
  maxPairwiseCompositeRedundancy: 0.52,
  maxPairwiseSlotOverlap: 0.4,
  maxPortfolioSingleCoinShareAt3Plus: 0.55,
  corrWeights: {
    mtm6h: 0.5,
    signedCoin: 0.2,
    signedSector: 0.15,
    slot4hOverlap: 0.15,
  },
  divAlphaNeff: 0.45,
  styleBetaCoverage: 0.2,
  mddGammaPenalty: 0.35,
};

function round4(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10_000) / 10_000 : 0;
}

function classifySector(
  coin: string,
  marketType: 'perp' | 'hip3_perp',
  liqMap?: Readonly<Record<string, CoinLiquidityInfo>>,
): PortfolioAssetSector {
  const info = liqMap?.[coin] ?? liqMap?.[coin.toUpperCase()];
  if (
    marketType === 'hip3_perp' ||
    coin.includes(':') ||
    info?.assetClass === 'HIP-3' ||
    info?.marketType === 'hip3_perp'
  ) {
    return 'HIP3_TRADFI';
  }
  if (MAJOR_COINS.has(coin.trim().toUpperCase()) || info?.assetClass === 'major') {
    return 'MAJOR_BETA';
  }
  if (info && info.dayNtlVlmUsd >= 10_000_000) {
    return 'ALT_HIGH_LIQ';
  }
  return 'ALT_LONG_TAIL';
}

function getClosedPxAt(candles: readonly PitCandle[] | undefined, targetMs: number, asOfMs: number): number | null {
  if (!candles || candles.length === 0) return null;
  const cutoff = Math.min(targetMs, asOfMs);
  let lo = 0;
  let hi = candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (candles[mid]!.closeMs <= cutoff) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? candles[ans]!.close : null;
}

function buildPit6hMtmReturns(
  e: KoiV2EvaluationResult,
  windowStartMs: number,
  asOfMs: number,
  candles1hByCoin?: Readonly<Record<string, readonly PitCandle[]>>,
): number[] {
  const stepMs = 6 * HOUR_MS;
  const steps = Math.max(1, Math.floor((asOfMs - windowStartMs) / stepMs));
  const series = new Array<number>(steps).fill(0);

  for (const rt of e.roundTripBreakdowns) {
    if (rt.closeTimeMs >= asOfMs || rt.openTimeMs >= asOfMs) continue;
    const iStart = Math.max(0, Math.floor((rt.openTimeMs - windowStartMs) / stepMs));
    const iEnd = Math.min(steps - 1, Math.floor((rt.closeTimeMs - windowStartMs) / stepMs));
    const rtNet = Math.max(-850, Math.min(2_000, rt.trueSl8Net15sBps ?? rt.netAllIn15sBps));
    const rawBars = candles1hByCoin?.[rt.coin];
    const bars = rawBars
      ? rawBars
          .filter((c) => c.closeMs <= asOfMs && c.closeMs > c.openMs && c.close > 0)
          .sort((a, b) => a.closeMs - b.closeMs)
      : undefined;

    if (iStart === iEnd) {
      if (iEnd >= 0 && iEnd < steps) {
        series[iEnd] = (series[iEnd] ?? 0) + rtNet;
      }
      continue;
    }

    if (!bars || bars.length === 0) {
      // 无外部 K 线时按 6h 持仓格均摊收益，保持 100% 严格 PIT
      const spanSteps = Math.max(1, iEnd - iStart + 1);
      const perStep = rtNet / spanSteps;
      for (let i = iStart; i <= iEnd; i += 1) {
        series[i] = (series[i] ?? 0) + perStep;
      }
      continue;
    }

    const sgn = rt.direction === 'long' ? 1 : -1;
    let prevPx = getClosedPxAt(bars, rt.openTimeMs, asOfMs);
    let allocated = 0;
    for (let i = iStart; i < iEnd; i += 1) {
      const tGrid = Math.min(asOfMs, windowStartMs + (i + 1) * stepMs);
      const curPx = getClosedPxAt(bars, tGrid, asOfMs);
      if (prevPx && curPx && prevPx > 0) {
        const stepBps = Math.max(-800, Math.min(1_500, ((sgn * (curPx - prevPx)) / prevPx) * 10_000));
        series[i] = (series[i] ?? 0) + stepBps;
        allocated += stepBps;
        prevPx = curPx;
      }
    }
    const residual = Math.max(-800, Math.min(1_500, rtNet - allocated));
    series[iEnd] = (series[iEnd] ?? 0) + residual;
  }

  return series;
}

function pearsonCorr(x: readonly number[], y: readonly number[]): number {
  const n = Math.min(x.length, y.length);
  if (n < 4) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) {
    mx += x[i]!;
    my += y[i]!;
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = x[i]! - mx;
    const b = y[i]! - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx <= 1e-12 || dy <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, num / Math.sqrt(dx * dy)));
}

function mapCosine<K>(a: Map<K, number>, b: Map<K, number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  if (na <= 1e-12 || nb <= 1e-12) return 0;
  for (const [k, va] of a.entries()) {
    const vb = b.get(k);
    if (vb !== undefined) dot += va * vb;
  }
  return Math.max(-1, Math.min(1, dot / Math.sqrt(na * nb)));
}

function setOchiaiOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const k of small) {
    if (big.has(k)) inter += 1;
  }
  return inter / Math.sqrt(a.size * b.size);
}

function mergeTimeIntervals(
  ivs: ReadonlyArray<{ startMs: number; endMs: number }>,
): Array<{ startMs: number; endMs: number }> {
  if (ivs.length === 0) return [];
  const sorted = [...ivs].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: Array<{ startMs: number; endMs: number }> = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.startMs <= last.endMs) {
      if (cur.endMs > last.endMs) last.endMs = cur.endMs;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function computeIntervalsOverlapMetrics(
  aIvs: ReadonlyArray<{ startMs: number; endMs: number; coin: string; direction: 'long' | 'short' }>,
  bIvs: ReadonlyArray<{ startMs: number; endMs: number; coin: string; direction: 'long' | 'short' }>,
): { timeOverlapRatio: number; sameCoinOverlapRatio: number; sameCoinDirOverlapRatio: number } {
  const ma = mergeTimeIntervals(aIvs);
  const mb = mergeTimeIntervals(bIvs);
  const durA = ma.reduce((s, x) => s + (x.endMs - x.startMs), 0);
  const durB = mb.reduce((s, x) => s + (x.endMs - x.startMs), 0);
  const minDur = Math.min(durA, durB);
  if (minDur <= 0) {
    return { timeOverlapRatio: 0, sameCoinOverlapRatio: 0, sameCoinDirOverlapRatio: 0 };
  }

  let i = 0;
  let j = 0;
  let interMs = 0;
  while (i < ma.length && j < mb.length) {
    const s = Math.max(ma[i]!.startMs, mb[j]!.startMs);
    const e = Math.min(ma[i]!.endMs, mb[j]!.endMs);
    if (e > s) interMs += e - s;
    if (ma[i]!.endMs < mb[j]!.endMs) i += 1;
    else j += 1;
  }

  let sameCoinMs = 0;
  let sameCoinDirMs = 0;
  for (const ia of aIvs) {
    for (const ib of bIvs) {
      if (ia.coin !== ib.coin) continue;
      const s = Math.max(ia.startMs, ib.startMs);
      const e = Math.min(ia.endMs, ib.endMs);
      if (e > s) {
        sameCoinMs += e - s;
        if (ia.direction === ib.direction) {
          sameCoinDirMs += e - s;
        }
      }
    }
  }

  return {
    timeOverlapRatio: Math.min(1, interMs / minDur),
    sameCoinOverlapRatio: Math.min(1, sameCoinMs / minDur),
    sameCoinDirOverlapRatio: Math.min(1, sameCoinDirMs / minDur),
  };
}

function computeStylePurity(e: KoiV2EvaluationResult): number {
  const sd = e.styleDiagnostics;
  switch (e.styleTag) {
    case 'trend_swing': {
      const trFactor = Math.max(0, Math.min(1, (sd.trendAlignedRatio - 0.5) / 0.45));
      const holdFactor = Math.max(0, Math.min(1, Math.log10(Math.max(60, e.medianHoldMinutes)) / 4));
      return round4(0.85 + 0.2 * trFactor + 0.1 * holdFactor);
    }
    case 'breakout_momentum': {
      const brFactor = Math.max(0, Math.min(1, (sd.breakoutRatio - 0.35) / 0.4));
      return round4(0.85 + 0.25 * brFactor);
    }
    case 'mean_reversion_swing': {
      const mrFactor = Math.max(0, Math.min(1, (sd.meanReversionRatio - 0.35) / 0.4));
      return round4(0.85 + 0.25 * mrFactor);
    }
    case 'single_asset_specialist': {
      const mddClean = Math.max(0, Math.min(1, 1 - e.mtmMaxDrawdown / 0.2));
      const sampleFactor = Math.max(0, Math.min(1, e.completeRoundTrips / 25));
      return round4(0.85 + 0.15 * mddClean + 0.1 * sampleFactor);
    }
    case 'multi_asset_rotator': {
      const spreadFactor = Math.max(0, Math.min(1, (1 - sd.coinHhi - 0.5) / 0.4));
      const coinFactor = Math.max(0, Math.min(1, sd.distinctCoins / 10));
      return round4(0.85 + 0.15 * spreadFactor + 0.1 * coinFactor);
    }
    default:
      return 0.85;
  }
}

/** 有界规范化（0..100）桶内质量评分（融合净期望深度、True SL-8%、回撤洁净度、风格纯度与延迟留存） */
function computePortfolioQualityScore(e: KoiV2EvaluationResult, stylePurity: number): number {
  const baseScore = e.copyabilityScore > 0 ? Math.min(100, e.copyabilityScore) : 50;
  const trueSl8Bps = e.v3Diagnostics?.trueSl8ConservativeBps ?? e.netCopyExpectancy15sAllInBps;
  const effExp = Math.max(
    Math.min(e.netCopyExpectancy15sAllInBps, trueSl8Bps),
    trueSl8Bps * 0.9,
  );
  const expScore = Math.max(0, Math.min(100, (effExp / 120) * 100));
  const mddSafetyScore = Math.max(0, Math.min(100, (1 - e.mtmMaxDrawdown / 0.35) * 100));
  const holdScore =
    e.medianHoldMinutes >= 2_880
      ? 100
      : e.medianHoldMinutes >= 1_440
        ? 90
        : e.medianHoldMinutes >= 360
          ? 75
          : 55;
  const martRatio = e.v3Diagnostics?.realLossMartingaleAddRatio ?? e.martingaleAddRatio;
  const martCleanScore = Math.max(40, Math.min(100, (1 - martRatio * 1.2) * 100));
  const pfVal = e.v3Diagnostics?.trueSl8CopyPf ?? e.copyPfAllIn15s ?? 1;
  const pfScore = Math.max(0, Math.min(100, ((pfVal - 1) / 1.5) * 100));

  const calmarStability =
    0.4 * baseScore +
    0.28 * expScore +
    0.1 * mddSafetyScore +
    0.1 * holdScore +
    0.06 * martCleanScore +
    0.06 * pfScore;

  const delayRetain =
    e.v3Diagnostics?.effectiveRet60 ??
    (e.netCopyExpectancy15sAllInBps > 5
      ? Math.max(0.5, Math.min(1.0, e.netCopyExpectancy30sAllInBps / e.netCopyExpectancy15sAllInBps))
      : 0.75);
  const purityScore = Math.max(0, Math.min(100, ((stylePurity - 0.75) / 0.4) * 100));
  const delayScore = Math.max(0, Math.min(100, delayRetain * 100));

  return round4(0.84 * calmarStability + 0.1 * purityScore + 0.06 * delayScore);
}

/**
 * 纯函数：组合级 PIT 相关性与持仓时间重叠去重选拔器（v3.0.0-arena-fusion / koi-exp-6 + koi-exp-7）
 * - 严格零前视：仅使用 < asOfMs 的已闭环轮次与 <= asOfMs 的已收盘 K 线；
 * - 精准识别同源克隆（同风格高持仓时间重叠 >= 90% 或高 6h MtM 相关性），择优保留净期望与风格纯度更高者；
 * - 软分桶低相关动态扩容：同风格默认限 1 人，但极低相关（<= 0.22 且冗余度 <= 0.30 且时间重叠 < 0.85）允许扩容至 2 人；
 * - 使用有界规范化 Markowitz-Grinold-Kahn (MGK) 合成效用最大化组合独立下注数 N_eff 并压降组合 MDD。
 */
export function selectDiversifiedKoiPortfolio(
  candidates: readonly KoiV2EvaluationResult[],
  options: DiversifiedKoiPortfolioOptions = {},
): DiversifiedKoiPortfolioResult {
  const cfg: ResolvedOptions = {
    ...DEFAULT_OPTIONS,
    ...options,
    corrWeights: {
      ...DEFAULT_OPTIONS.corrWeights,
      ...(options.corrWeights ?? {}),
    },
  };

  const admittedEvals = candidates.filter(
    (e) =>
      e.passedAntiCheat &&
      (e.tier === 'S' || e.tier === 'A' || (cfg.allowTierB && e.tier === 'B')),
  );

  const asOfMs =
    options.asOfMs ??
    (admittedEvals.length > 0
      ? Math.min(...admittedEvals.map((e) => e.asOfMs))
      : candidates[0]?.asOfMs ?? 0);
  const windowDays = options.windowDays ?? admittedEvals[0]?.windowDays ?? candidates[0]?.windowDays ?? 90;
  const windowStartMs = asOfMs - windowDays * DAY_MS;

  if (admittedEvals.length === 0) {
    return {
      asOfMs,
      windowDays,
      qualifiedInputCount: 0,
      selectedCount: 0,
      selectedAddresses: [],
      selected: [],
      dedupRejected: [],
      pairwiseMatrix: [],
      diagnostics: {
        styleDistribution: {},
        distinctStylesCount: 0,
        effectiveBetsNeff: 0,
        avgPairwiseMtmCorr: 0,
        maxPairwiseMtmCorr: 0,
        avgPairwiseTimeOverlap: 0,
        maxPairwiseTimeOverlap: 0,
        avgPairwiseCompositeRedundancy: 0,
        pitSyntheticMddPct: 0,
        pitObjectiveUtility: 0,
      },
    };
  }

  // 1. 构建候选人严格 PIT 多维特征画像
  const SLOT_MS = 4 * HOUR_MS;
  const maxSlot = Math.max(1, Math.ceil((asOfMs - windowStartMs) / SLOT_MS));
  const pool: CandidateProfile[] = [];

  for (const e of admittedEvals) {
    const coinVol = new Map<string, number>();
    const signedCoinVol = new Map<string, number>();
    const signedSectorVol = new Map<PortfolioAssetSector, number>();
    const slot4hHoldings = new Set<string>();
    const intervals: CandidateProfile['intervals'] = [];
    let totalVol = 0;

    for (const rt of e.roundTripBreakdowns) {
      if (rt.closeTimeMs >= asOfMs || rt.openTimeMs >= asOfMs) continue;
      const start = Math.max(windowStartMs, rt.openTimeMs);
      const end = Math.min(asOfMs, rt.closeTimeMs);
      if (end > start) {
        intervals.push({ startMs: start, endMs: end, coin: rt.coin, direction: rt.direction });
      }
      const ntl = Math.max(rt.refNotionalUsdc, 0);
      totalVol += ntl;
      const sgn = rt.direction === 'long' ? 1 : -1;
      coinVol.set(rt.coin, (coinVol.get(rt.coin) ?? 0) + ntl);
      signedCoinVol.set(rt.coin, (signedCoinVol.get(rt.coin) ?? 0) + sgn * ntl);
      const sec = classifySector(rt.coin, rt.marketType, options.coinLiquidityByCoin);
      signedSectorVol.set(sec, (signedSectorVol.get(sec) ?? 0) + sgn * ntl);

      const s0 = Math.max(0, Math.floor((start - windowStartMs) / SLOT_MS));
      const s1 = Math.min(maxSlot - 1, Math.floor((end - windowStartMs) / SLOT_MS));
      for (let s = s0; s <= s1; s += 1) {
        slot4hHoldings.add(`${s}|${rt.coin}|${rt.direction}`);
      }
    }

    const coinShares = new Map<string, number>();
    const signedCoinShares = new Map<string, number>();
    const signedSectorShares = new Map<PortfolioAssetSector, number>();
    if (totalVol > EPS) {
      for (const [c, v] of coinVol.entries()) coinShares.set(c, v / totalVol);
      for (const [c, v] of signedCoinVol.entries()) signedCoinShares.set(c, v / totalVol);
      for (const [s, v] of signedSectorVol.entries()) signedSectorShares.set(s, v / totalVol);
    }

    const stylePurity = computeStylePurity(e);
    const qualityScore = computePortfolioQualityScore(e, stylePurity);
    pool.push({
      evaluation: e,
      styleTag: e.styleTag,
      qualityScore,
      stylePurity,
      coinShares,
      signedCoinShares,
      signedSectorShares,
      mtm6hReturns: buildPit6hMtmReturns(e, windowStartMs, asOfMs, options.candles1hByCoin),
      slot4hHoldings,
      intervals,
    });
  }

  pool.sort(
    (a, b) =>
      b.qualityScore - a.qualityScore ||
      b.evaluation.netCopyExpectancy15sAllInBps - a.evaluation.netCopyExpectancy15sAllInBps ||
      a.evaluation.address.localeCompare(b.evaluation.address),
  );

  // 2. 预计算两两相关性与时间重叠矩阵
  const corrCache = new Map<string, PairwiseKoiCorrelation>();
  const pairwiseMatrix: PairwiseKoiCorrelation[] = [];
  const getPairCorr = (a: CandidateProfile, b: CandidateProfile): PairwiseKoiCorrelation => {
    const ka = a.evaluation.address;
    const kb = b.evaluation.address;
    const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    let m = corrCache.get(key);
    if (!m) {
      const mtm6hCorr = pearsonCorr(a.mtm6hReturns, b.mtm6hReturns);
      const signedCoinCosine = mapCosine(a.signedCoinShares, b.signedCoinShares);
      const signedSectorCosine = mapCosine(a.signedSectorShares, b.signedSectorShares);
      const slot4hOverlap = setOchiaiOverlap(a.slot4hHoldings, b.slot4hHoldings);
      const ov = computeIntervalsOverlapMetrics(a.intervals, b.intervals);
      const compositeRedundancy =
        cfg.corrWeights.mtm6h * Math.max(0, mtm6hCorr) +
        cfg.corrWeights.signedCoin * Math.max(0, signedCoinCosine) +
        cfg.corrWeights.signedSector * Math.max(0, signedSectorCosine) +
        cfg.corrWeights.slot4hOverlap * slot4hOverlap;
      m = {
        addressA: ka < kb ? ka : kb,
        addressB: ka < kb ? kb : ka,
        mtm6hCorr: round4(mtm6hCorr),
        timeOverlapRatio: round4(ov.timeOverlapRatio),
        sameCoinOverlapRatio: round4(ov.sameCoinOverlapRatio),
        sameCoinDirOverlapRatio: round4(ov.sameCoinDirOverlapRatio),
        signedCoinCosine: round4(signedCoinCosine),
        signedSectorCosine: round4(signedSectorCosine),
        slot4hOverlap: round4(slot4hOverlap),
        compositeRedundancy: round4(compositeRedundancy),
      };
      corrCache.set(key, m);
    }
    return m;
  };

  for (let i = 0; i < pool.length; i += 1) {
    for (let j = i + 1; j < pool.length; j += 1) {
      pairwiseMatrix.push(getPairCorr(pool[i]!, pool[j]!));
    }
  }

  // 3. 组合合法性约束检查与 PIT 合成 MGK 效用函数
  const isFeasible = (subset: readonly CandidateProfile[]): boolean => {
    const k = subset.length;
    if (k === 0 || k > cfg.maxPortfolioSize) return false;

    const byStyle = new Map<KoiStyleTag, CandidateProfile[]>();
    for (const c of subset) {
      const arr = byStyle.get(c.styleTag) ?? [];
      arr.push(c);
      byStyle.set(c.styleTag, arr);
    }

    for (const [, members] of byStyle.entries()) {
      if (members.length > cfg.intraStyleHardCap) return false;
      if (members.length > cfg.maxPerStyleBucket) {
        if (!cfg.allowLowCorrIntraStyleOverflow) return false;
        for (let i = 0; i < members.length; i += 1) {
          for (let j = i + 1; j < members.length; j += 1) {
            const pm = getPairCorr(members[i]!, members[j]!);
            if (
              pm.timeOverlapRatio >= cfg.maxSameStyleTimeOverlapRatio ||
              pm.timeOverlapRatio > cfg.intraStyleOverflowMaxTimeOverlap ||
              pm.mtm6hCorr > cfg.intraStyleOverflowMaxMtmCorr ||
              pm.compositeRedundancy > cfg.intraStyleOverflowMaxCompositeRedundancy
            ) {
              return false;
            }
          }
        }
      }
    }

    for (let i = 0; i < k; i += 1) {
      for (let j = i + 1; j < k; j += 1) {
        const pm = getPairCorr(subset[i]!, subset[j]!);
        if (
          subset[i]!.styleTag === subset[j]!.styleTag &&
          pm.timeOverlapRatio >= cfg.maxSameStyleTimeOverlapRatio
        ) {
          return false;
        }
        if (pm.mtm6hCorr > cfg.maxPairwiseMtmCorr) return false;
        if (pm.compositeRedundancy > cfg.maxPairwiseCompositeRedundancy) return false;
        if (pm.slot4hOverlap > cfg.maxPairwiseSlotOverlap) return false;
      }
    }

    if (k >= 3 && cfg.maxPortfolioSingleCoinShareAt3Plus < 0.999) {
      const coinSums = new Map<string, number>();
      for (const c of subset) {
        for (const [coin, sh] of c.coinShares.entries()) {
          coinSums.set(coin, (coinSums.get(coin) ?? 0) + sh);
        }
      }
      for (const sumSh of coinSums.values()) {
        if (sumSh / k > cfg.maxPortfolioSingleCoinShareAt3Plus) return false;
      }
    }

    return true;
  };

  const evaluateSubset = (subset: readonly CandidateProfile[]) => {
    const k = subset.length;
    if (k === 0) {
      return {
        utility: -Infinity,
        neff: 0,
        distinctStyles: 0,
        pitMddPct: 0,
        avgPairMtm: 0,
        maxPairMtm: 0,
        avgPairTimeOv: 0,
        maxPairTimeOv: 0,
        avgPairComp: 0,
      };
    }

    let corrSum = k;
    let pairCount = 0;
    let sumMtm = 0;
    let maxMtm = 0;
    let sumTimeOv = 0;
    let maxTimeOv = 0;
    let sumComp = 0;
    for (let i = 0; i < k; i += 1) {
      for (let j = i + 1; j < k; j += 1) {
        const pm = getPairCorr(subset[i]!, subset[j]!);
        pairCount += 1;
        sumMtm += pm.mtm6hCorr;
        sumTimeOv += pm.timeOverlapRatio;
        sumComp += pm.compositeRedundancy;
        if (pm.mtm6hCorr > maxMtm) maxMtm = pm.mtm6hCorr;
        if (pm.timeOverlapRatio > maxTimeOv) maxTimeOv = pm.timeOverlapRatio;
        corrSum += 2 * Math.max(-0.35, pm.mtm6hCorr);
      }
    }
    const neff = (k * k) / Math.max(0.5, corrSum);

    const len = subset[0]!.mtm6hReturns.length;
    let eq = 1.0;
    let peak = 1.0;
    let maxDd = 0;
    for (let t = 0; t < len; t += 1) {
      let rBps = 0;
      for (let i = 0; i < k; i += 1) {
        rBps += subset[i]!.mtm6hReturns[t] ?? 0;
      }
      const r = rBps / k / 10_000;
      eq = Math.max(0.05, eq * (1 + Math.max(-0.5, Math.min(1.0, r))));
      if (eq > peak) peak = eq;
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }

    const avgQuality = subset.reduce((s, x) => s + x.qualityScore, 0) / k;
    const distinctStyles = new Set(subset.map((x) => x.styleTag)).size;
    const divBoost = Math.pow(Math.max(1, neff), cfg.divAlphaNeff);
    const styleBoost = 1 + cfg.styleBetaCoverage * ((distinctStyles - 1) / 4);
    const mddFactor = Math.max(0.4, 1 - cfg.mddGammaPenalty * maxDd);
    const utility = avgQuality * divBoost * styleBoost * mddFactor;

    return {
      utility: round4(utility),
      neff: round4(neff),
      distinctStyles,
      pitMddPct: Math.round(maxDd * 10_000) / 100,
      avgPairMtm: pairCount > 0 ? round4(sumMtm / pairCount) : 0,
      maxPairMtm: round4(maxMtm),
      avgPairTimeOv: pairCount > 0 ? round4(sumTimeOv / pairCount) : 0,
      maxPairTimeOv: round4(maxTimeOv),
      avgPairComp: pairCount > 0 ? round4(sumComp / pairCount) : 0,
    };
  };

  // 4. 组合寻优（候选池 <= 14 精确子集枚举；> 14 毫秒级贪婪求解）
  let selectedProfiles: CandidateProfile[] = [];
  if (pool.length <= 14) {
    let bestSubset: CandidateProfile[] = [];
    let bestUtility = -Infinity;
    const cur: CandidateProfile[] = [];

    const dfs = (idx: number) => {
      if (cur.length > 0) {
        const score = evaluateSubset(cur);
        if (score.utility > bestUtility) {
          bestUtility = score.utility;
          bestSubset = [...cur];
        }
      }
      if (cur.length >= cfg.maxPortfolioSize || idx >= pool.length) return;
      for (let i = idx; i < pool.length; i += 1) {
        cur.push(pool[i]!);
        if (isFeasible(cur)) {
          dfs(i + 1);
        }
        cur.pop();
      }
    };
    dfs(0);
    selectedProfiles = bestSubset;
  } else {
    const remaining = new Set<CandidateProfile>(pool);
    while (selectedProfiles.length < cfg.maxPortfolioSize && remaining.size > 0) {
      let bestCand: CandidateProfile | null = null;
      let bestUtil = -Infinity;
      for (const c of [...remaining]) {
        const trial = [...selectedProfiles, c];
        if (!isFeasible(trial)) {
          remaining.delete(c);
          continue;
        }
        const ev = evaluateSubset(trial);
        if (ev.utility > bestUtil) {
          bestUtil = ev.utility;
          bestCand = c;
        }
      }
      if (!bestCand) break;
      selectedProfiles.push(bestCand);
      remaining.delete(bestCand);
    }
  }

  selectedProfiles.sort(
    (a, b) =>
      b.qualityScore - a.qualityScore ||
      a.evaluation.address.localeCompare(b.evaluation.address),
  );

  // 5. 生成入选明细与去重归因
  const selectedSet = new Set(selectedProfiles.map((s) => s.evaluation.address));
  const selected: DiversifiedPortfolioSelectedItem[] = selectedProfiles.map((s) => {
    let maxMtm = 0;
    let maxOv = 0;
    let maxComp = 0;
    for (const other of selectedProfiles) {
      if (other.evaluation.address === s.evaluation.address) continue;
      const pm = getPairCorr(s, other);
      if (pm.mtm6hCorr > maxMtm) maxMtm = pm.mtm6hCorr;
      if (pm.timeOverlapRatio > maxOv) maxOv = pm.timeOverlapRatio;
      if (pm.compositeRedundancy > maxComp) maxComp = pm.compositeRedundancy;
    }
    return {
      address: s.evaluation.address,
      evaluation: s.evaluation,
      styleTag: s.styleTag,
      qualityScore: s.qualityScore,
      stylePurity: s.stylePurity,
      maxMtmCorrWithSelected: round4(maxMtm),
      maxTimeOverlapWithSelected: round4(maxOv),
      maxCompositeRedundancyWithSelected: round4(maxComp),
    };
  });

  const dedupRejected: DiversifiedPortfolioRejectedItem[] = [];
  for (const c of pool) {
    if (selectedSet.has(c.evaluation.address)) continue;
    let maxMtm = -1;
    let maxOv = 0;
    let maxComp = 0;
    let conflictAddr: `0x${string}` | null = null;
    let sameStyleMembers = 0;
    let sameStyleMaxOv = 0;
    let sameStyleMaxMtm = -1;

    for (const s of selectedProfiles) {
      const pm = getPairCorr(c, s);
      if (s.styleTag === c.styleTag) {
        sameStyleMembers += 1;
        if (pm.timeOverlapRatio > sameStyleMaxOv) sameStyleMaxOv = pm.timeOverlapRatio;
        if (pm.mtm6hCorr > sameStyleMaxMtm) sameStyleMaxMtm = pm.mtm6hCorr;
      }
      if (pm.timeOverlapRatio > maxOv) maxOv = pm.timeOverlapRatio;
      if (pm.compositeRedundancy > maxComp) maxComp = pm.compositeRedundancy;
      if (pm.mtm6hCorr > maxMtm) {
        maxMtm = pm.mtm6hCorr;
        conflictAddr = s.evaluation.address;
      }
    }

    let reason = 'lower_portfolio_marginal_utility';
    if (sameStyleMembers >= 1 && sameStyleMaxOv >= cfg.maxSameStyleTimeOverlapRatio) {
      reason = `same_style_time_overlap(${c.styleTag}:overlap=${(sameStyleMaxOv * 100).toFixed(1)}%)`;
    } else if (
      sameStyleMembers >= cfg.maxPerStyleBucket &&
      sameStyleMaxMtm > cfg.intraStyleOverflowMaxMtmCorr
    ) {
      reason = `style_bucket_mtm_corr(${c.styleTag}:corr=${sameStyleMaxMtm.toFixed(2)}>${cfg.intraStyleOverflowMaxMtmCorr})`;
    } else if (maxMtm > cfg.maxPairwiseMtmCorr) {
      reason = `pairwise_mtm_corr(${maxMtm.toFixed(2)}>${cfg.maxPairwiseMtmCorr})`;
    } else if (maxComp > cfg.maxPairwiseCompositeRedundancy) {
      reason = `pairwise_composite_redundancy(${maxComp.toFixed(2)}>${cfg.maxPairwiseCompositeRedundancy})`;
    }

    dedupRejected.push({
      address: c.evaluation.address,
      evaluation: c.evaluation,
      styleTag: c.styleTag,
      qualityScore: c.qualityScore,
      reason,
      conflictWith: conflictAddr,
      mtm6hCorr: round4(Math.max(0, maxMtm)),
      timeOverlapRatio: round4(maxOv),
      compositeRedundancy: round4(maxComp),
    });
  }

  const synth = evaluateSubset(selectedProfiles);
  const styleDistribution: Record<string, number> = {};
  for (const s of selectedProfiles) {
    styleDistribution[s.styleTag] = (styleDistribution[s.styleTag] ?? 0) + 1;
  }

  return {
    asOfMs,
    windowDays,
    qualifiedInputCount: pool.length,
    selectedCount: selected.length,
    selectedAddresses: selected.map((s) => s.address),
    selected,
    dedupRejected,
    pairwiseMatrix,
    diagnostics: {
      styleDistribution,
      distinctStylesCount: synth.distinctStyles,
      effectiveBetsNeff: synth.neff,
      avgPairwiseMtmCorr: synth.avgPairMtm,
      maxPairwiseMtmCorr: synth.maxPairMtm,
      avgPairwiseTimeOverlap: synth.avgPairTimeOv,
      maxPairwiseTimeOverlap: synth.maxPairTimeOv,
      avgPairwiseCompositeRedundancy: synth.avgPairComp,
      pitSyntheticMddPct: synth.pitMddPct,
      pitObjectiveUtility: synth.utility,
    },
  };
}
