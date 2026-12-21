import {
  computeRoundTripMtM,
  reconstructRoundTrips,
  type PitCandle,
  type PitFillV2,
  type PitFundingV2,
  type PitPositionSnapshot,
  type ReconstructedRoundTrip,
  type RoundTripMtmSummary,
} from '@echelonfi/decision-core';
import type {
  AntiCheatStatus,
  KoiStyleTag,
  WhaleTier,
} from '@echelonfi/contracts';
import {
  DEFAULT_KOI_RULESET_V2_BASELINE,
  type KoiCopyabilityConfig,
  type KoiFilterRulesetConfig,
  type KoiStyleClassifierConfig,
} from './v2-ruleset.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const OPS_AGGREGATE_GAP_MS = 5_000;
const EPS = 1e-9;

const TIER1_MAJOR_COINS = new Set(['BTC', 'ETH', 'SOL']);

/** 交易者个人资金费流水（来自 CH hl_trader_funding_payments） */
export interface TraderFundingPayment {
  coin: string;
  fundingTimeMs: number;
  usdcAmount: number;
  szi: number;
  fundingRate: number;
}

/** 交易者非资金费账本事件（来自 CH hl_trader_ledger_updates） */
export interface TraderLedgerUpdate {
  eventTimeMs: number;
  hash: string;
  deltaType: string;
  token: string;
  amount: number;
  usdcValue: number;
  fee: number;
  rawDeltaJson: string;
}

/** 币种流动性元数据（来自 PG data_center.slice_universe_coins） */
export interface CoinLiquidityInfo {
  coin: string;
  assetClass: 'major' | 'altcoin' | 'HIP-3' | string;
  marketType: 'perp' | 'hip3_perp' | string;
  dayNtlVlmUsd: number;
}

/** 严格 PIT 已收盘 1h 成交额观测点（来自 CH hl_candles.quote_volume，closeMs <= asOfMs） */
export interface PitHourlyVolumePoint {
  closeMs: number;
  quoteVolumeUsd: number;
}

/** 可选实时切片延迟滑损查询回调（命中 hl_market_trades_slice 时直接返回真实延迟滑损 bps >= 0） */
export type SliceDelayedSlippageLookup = (params: {
  coin: string;
  legTimeMs: number;
  delaySec: 15 | 30;
  direction: 'long' | 'short';
  isEntry: boolean;
  refPx: number;
}) => number | null;

/** 单交易者锦鲤雷达 V2 评估输入（严格 PIT，零系统时钟依赖） */
export interface KoiV2EvaluationInput {
  address: `0x${string}`;
  /** 严格评估点时上界（毫秒时间戳）；所有输入均强制截断于此之前 */
  asOfMs: number;
  /** 评估回望窗口天数（默认 90，Walk-Forward 可设 42 / 30） */
  windowDays?: number;
  fills: readonly PitFillV2[];
  fundingPayments: readonly TraderFundingPayment[];
  ledgerUpdates: readonly TraderLedgerUpdate[];
  positionSnapshots: readonly PitPositionSnapshot[];
  candles1hByCoin: Readonly<Record<string, readonly PitCandle[]>>;
  candles15mByCoin?: Readonly<Record<string, readonly PitCandle[]>>;
  candles4hByCoin?: Readonly<Record<string, readonly PitCandle[]>>;
  fundingRatesByCoin?: Readonly<Record<string, readonly PitFundingV2[]>>;
  coinLiquidityByCoin?: Readonly<Record<string, CoinLiquidityInfo>>;
  /** 可选：严格 PIT 1h 成交额序列（closeMs <= asOfMs），用于动态 PIT 滚动 24h 流动性分档 */
  pitVol1hByCoin?: Readonly<Record<string, readonly PitHourlyVolumePoint[]>>;
  sliceDelayedSlippageLookup?: SliceDelayedSlippageLookup;
  /** 来自 trader_candidates.fills_truncated 的上游 10k 截断标记 */
  fillsTruncated?: boolean;
  ruleset?: KoiFilterRulesetConfig;
}

/** 账户防洗白有效净值与双层浮亏解剖 */
export interface AccountEquityGuardMetrics {
  hasSnapshot: boolean;
  snapshotTimeMs: number | null;
  accountAbstraction: string;
  isUnifiedAccount: boolean;
  accountValueUsd: number;
  spotUsdcUsd: number;
  spotUsdcHoldUsd: number;
  spotUsdcAvailableUsd: number;
  effectiveAccountValueUsd: number;
  totalNtlPosUsd: number;
  totalMarginUsedUsd: number;
  totalUnrealizedPnlUsd: number;
  accountUnrealizedPnlRatio: number;
  perpUnrealizedPnlRatio: number;
  worstPositionPricePnlRatio: number | null;
  perpNetDeltaRatio: number | null;
  spotPerpHedgeRatio: number | null;
  openPositionsCount: number;
  maxPositionLeverage: number;
  perpShortNotionalUsd: number;
}

/** 单完整轮次可跟单摩擦明细 */
export interface RoundTripCopyCostBreakdown {
  coin: string;
  marketType: 'perp' | 'hip3_perp';
  direction: 'long' | 'short';
  openTimeMs: number;
  closeTimeMs: number;
  holdMinutes: number;
  refNotionalUsdc: number;
  grossReturnBps: number;
  feeBps: number;
  builderFeeBps: number;
  slippageBps: number;
  delay15sBps: number;
  delay30sBps: number;
  delay60sBps?: number;
  fundingBps: number;
  netRaw15sBps: number;
  netAllIn15sBps: number;
  netRaw30sBps: number;
  netAllIn30sBps: number;
  netAllIn60sBps?: number;
  trueSl8Net15sBps?: number;
  reboundIllusion?: boolean;
  candleCovered: boolean;
  maePct: number | null;
}

/** v3.0.0-arena-fusion 跨流派共识诊断明细（严格 PIT 零前视） */
export interface KoiV3FusionDiagnostics {
  // 1. 反作弊零容忍 + 真实行为纪律 (koi-exp-3 + koi-exp-9)
  allHistorySelfLiqCount: number;
  realLossTotalAdds: number;
  realLossMartingaleAdds: number;
  realLossMartingaleAddRatio: number;
  fillImpliedBothSideRatio: number;
  fillImpliedDeltaNeutralRatio: number;
  lossRtCount: number;
  p50LossBps: number;
  p90LossBps: number;
  tailLossRatio: number;

  // 2. True SL-8% 截断跟单视角 + 影子 8% 止损回撤 (koi-exp-2)
  sl8TriggerCount: number;
  sl8TriggerRate: number;
  reboundIllusionCount: number;
  trueSl8EqBps: number;
  trueSl8NtlBps: number;
  trueSl8ConservativeBps: number;
  trueSl8CopyPf: number;
  shadowSl8ReturnPct: number;
  shadowSl8MddPct: number;
  shadowSl8UlcerIndex: number;
  shadowSl8Sortino: number;
  shadowSl8Calmar: number;

  // 3. 微结构执行与 60s 强延迟抗性 (koi-exp-4)
  pitAllIn60sEqBps: number;
  pitAllIn60sNtlBps: number;
  pitAllIn60sBps: number;
  ret60vs15: number;
  effectiveRet60: number;
  pitHighLiqShare: number;
  majorShare: number;
  hip3Share: number;
  rtsPerDay: number;
  avgCost30sBps: number;
  rtDailyFrictionBurnBps: number;
  usedPitRollingVolCount: number;

  // 4. 快慢双半衰期热手衰退拦截与冷连败冷却 (koi-exp-8)
  ewMainHalfLifeDays: number;
  essMain: number;
  essShrinkFactor: number;
  ewMainAll15ConsBps: number;
  ewMainAll15ShrunkBps: number;
  ewFastAll15ConsBps: number;
  ewSlowAll15ConsBps: number;
  momentumFastMinusSlowBps: number;
  recent14dRtCount: number;
  recent14dConsBps: number | null;
  trailingLosses: number;
  currentDrawdownPct: number;
  hotHandState: 'hot_steady' | 'neutral' | 'cooling_streak' | 'decaying_slump';
  hotHandScore: number;
}

/** 确定性 PIT 6 枚举风格分类诊断结果 */
export interface KoiStyleClassificationResult {
  styleTag: KoiStyleTag;
  coinHhi: number;
  top1Coin: string | null;
  top1CoinShare: number;
  distinctCoins: number;
  medianHoldMinutes: number;
  candleMatchRatio: number;
  trendAlignedRatio: number;
  breakoutRatio: number;
  meanReversionRatio: number;
}

/** 五维可跟单性评分明细 */
export interface CopyabilityScoreBreakdown {
  expectancyScore: number;
  riskScore: number;
  consistencyScore: number;
  executionScore: number;
  recencyScore: number;
  softPenaltyTotal: number;
  rawWeightedScore: number;
  finalScore: number;
}

/** 锦鲤雷达 V2 完整评估输出 */
export interface KoiV2EvaluationResult {
  address: `0x${string}`;
  asOfMs: number;
  windowDays: number;
  rulesetVersion: string;
  snapshotCoverageMode: 'live_snapshots_enabled' | 'fill_implied_mtm_fallback';

  antiCheatStatus: AntiCheatStatus;
  passedAntiCheat: boolean;
  rejectReasons: string[];
  softWarnings: string[];
  tierRejectReasons: string[];

  tier: WhaleTier;
  copyabilityScore: number;
  scoreBreakdown: CopyabilityScoreBreakdown;
  styleTag: KoiStyleTag;
  styleDiagnostics: KoiStyleClassificationResult;

  // 双口径可跟单净期望值（严格 min(E_eq, E_ntl)）
  netCopyExpectancy15sRawBps: number;
  netCopyExpectancy15sAllInBps: number;
  netCopyExpectancy30sRawBps: number;
  netCopyExpectancy30sAllInBps: number;
  copyPfRaw15s: number;
  copyPfAllIn15s: number;
  retentionRaw30s: number;
  retentionAllIn30s: number;
  avgGrossEqBps: number;
  avgGrossNtlBps: number;
  weightedBaseFrictionRawBps: number;
  weightedBaseFrictionAllInBps: number;
  b5DynamicFloorBps: number;

  // 轮次、回撤、活跃与覆盖率指标
  totalPerpFills: number;
  completeRoundTrips: number;
  openRoundTrips: number;
  preExistingRoundTrips: number;
  rtWinRate: number | null;
  realizedProfitFactor: number | null;
  payoffRatio: number | null;
  realizedPnlUsdc: number;
  netFundingUsdc: number;
  fundingDominanceShare: number;
  opsPerDay: number;
  recentOps7d: number;
  activeDays: number;
  lastFillTimeMs: number | null;
  medianHoldMinutes: number;
  rebateRatio: number;
  makerNotionalRatio: number;
  twapNotionalRatio: number;
  top1ProfitShare: number;
  exTop1NetCopyPnlRawUsdc: number;
  exTop1NetCopyPnlAllInUsdc: number;
  candleCoverageRatio: number;

  // 风险、扛单、马丁与强平指标
  equityGuard: AccountEquityGuardMetrics;
  mtmMaxDrawdown: number;
  fillImpliedMtmMdd: number;
  twrMaxDrawdown: number | null;
  medianRtMaePct: number;
  totalAdds: number;
  martingaleAdds: number;
  martingaleAddRatio: number;
  deepEscalationRtRatio: number;
  selfLiqFillCount: number;
  selfLiqLedgerCount: number;
  selfLiquidationCount: number;
  estimatedAvgLeverage: number | null;
  weeklyPositiveRatio: number;
  recent14dNetAllInBps: number;
  coldStreakPenalty: number;

  /** 供调试与单测核验的轮次摩擦明细 */
  roundTripBreakdowns: RoundTripCopyCostBreakdown[];
  /** v3.0.0-arena-fusion 跨流派共识诊断明细（严格 PIT） */
  v3Diagnostics?: KoiV3FusionDiagnostics;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function normLinear(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v) || hi <= lo) return 0;
  return clamp((v - lo) / (hi - lo), 0, 1);
}

function round(v: number, digits = 4): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function median(values: readonly number[]): number {
  const valid = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return 0;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return valid[mid]!;
  return (valid[mid - 1]! + valid[mid]!) / 2;
}

function sortedQuantile(sortedAsc: readonly number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  const pos = (sortedAsc.length - 1) * clamp(q, 0, 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sortedAsc[lo]! : sortedAsc[lo]! * (hi - pos) + sortedAsc[hi]! * (pos - lo);
}

/** 严格 PIT：整理并截断 1h 成交额序列（仅保留 closeMs <= asOfMs） */
function sanitizePitVol1hMap(
  raw: Readonly<Record<string, readonly PitHourlyVolumePoint[]>> | undefined,
  asOfMs: number,
): Record<string, PitHourlyVolumePoint[]> {
  const out: Record<string, PitHourlyVolumePoint[]> = {};
  if (!raw) return out;
  for (const [coin, list] of Object.entries(raw)) {
    const clean = list
      .filter(
        (p) =>
          Number.isFinite(p.closeMs) &&
          p.closeMs <= asOfMs &&
          Number.isFinite(p.quoteVolumeUsd) &&
          p.quoteVolumeUsd >= 0,
      )
      .sort((a, b) => a.closeMs - b.closeMs);
    out[coin] = clean;
  }
  return out;
}

/** 严格 PIT：仅使用 closeMs <= min(atMs, asOfMs) 的已收盘 1h 成交额计算滚动 24h 成交额 */
function computePitRolling24hVolUsd(
  volSeries: readonly PitHourlyVolumePoint[] | undefined,
  atMs: number,
  asOfMs: number,
): number | null {
  if (!volSeries || volSeries.length === 0) return null;
  const cutoff = Math.min(atMs, asOfMs);
  let lo = 0;
  let hi = volSeries.length - 1;
  let end = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (volSeries[mid]!.closeMs <= cutoff) {
      end = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (end < 0) return null;
  const fromMs = cutoff - DAY_MS;
  let sum = 0;
  let cnt = 0;
  for (let i = end; i >= 0; i -= 1) {
    if (volSeries[i]!.closeMs <= fromMs) break;
    sum += volSeries[i]!.quoteVolumeUsd;
    cnt += 1;
  }
  if (cnt === 0) return null;
  return cnt < 24 ? (sum / cnt) * 24 : sum;
}

/** 严格 PIT：基于 closeMs <= min(atMs, asOfMs) 的近 4h 15m 已收盘 K 线估算局部等效 1h 实现波动率 */
function computeLocal15mSigma1hAt(
  candles15m: readonly PitCandle[] | undefined,
  atMs: number,
  asOfMs: number,
): number | null {
  if (!candles15m || candles15m.length < 8) return null;
  const validCutoff = Math.min(atMs, asOfMs);
  const preIdx = findLastClosedCandleIndex(candles15m, validCutoff);
  if (preIdx < 8) return null;
  const rets: number[] = [];
  for (let i = Math.max(1, preIdx - 15); i <= preIdx; i += 1) {
    const prev = candles15m[i - 1]!;
    const cur = candles15m[i]!;
    if (cur.closeMs <= validCutoff && prev.close > 0 && cur.close > 0) {
      rets.push(Math.log(cur.close / prev.close));
    }
  }
  if (rets.length < 6) return null;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return 2 * Math.sqrt(Math.max(0, variance));
}

/** 严格 PIT：计算指数时间衰减保守净期望（半衰期 halfLifeDays）与 Kish ESS 有效样本数 */
function computeExpWeightedMetrics(
  rts: readonly RoundTripCopyCostBreakdown[],
  asOfMs: number,
  halfLifeDays: number,
  useTrueSl8 = false,
): { all15Cons: number; all30Cons: number; copyPf: number; ess: number } {
  if (rts.length === 0) {
    return { all15Cons: 0, all30Cons: 0, copyPf: 0, ess: 0 };
  }
  const hl = Math.max(0.5, halfLifeDays);
  let wSum = 0;
  let w2Sum = 0;
  let ntlWSum = 0;
  let eqAll15 = 0;
  let ntlAll15 = 0;
  let eqAll30 = 0;
  let ntlAll30 = 0;
  let posW = 0;
  let negW = 0;
  for (const b of rts) {
    const ageDays = Math.max(0, (asOfMs - b.closeTimeMs) / DAY_MS);
    const w = Math.exp((-Math.LN2 * ageDays) / hl);
    const wn = w * Math.max(b.refNotionalUsdc, 1);
    const v15 = useTrueSl8 && b.trueSl8Net15sBps !== undefined ? b.trueSl8Net15sBps : b.netAllIn15sBps;
    const v30 =
      useTrueSl8 && b.trueSl8Net15sBps !== undefined
        ? v15 - Math.max(0, b.delay30sBps - b.delay15sBps)
        : b.netAllIn30sBps;
    wSum += w;
    w2Sum += w * w;
    ntlWSum += wn;
    eqAll15 += w * v15;
    ntlAll15 += wn * v15;
    eqAll30 += w * v30;
    ntlAll30 += wn * v30;
    if (v15 > 0) posW += w * v15;
    else if (v15 < 0) negW += w * -v15;
  }
  const dEq = Math.max(wSum, EPS);
  const dNtl = Math.max(ntlWSum, EPS);
  const ess = w2Sum > EPS ? (wSum * wSum) / w2Sum : 0;
  const copyPf = negW > EPS ? Math.min(99, posW / negW) : posW > 0 ? 99 : 0;
  return {
    all15Cons: Math.min(eqAll15 / dEq, ntlAll15 / dNtl),
    all30Cons: Math.min(eqAll30 / dEq, ntlAll30 / dNtl),
    copyPf,
    ess,
  };
}

function resolveCoinMapValue<T>(
  coin: string,
  map?: Readonly<Record<string, T>>,
): T | undefined {
  if (!map) return undefined;
  if (coin in map) return map[coin];
  const trimmed = coin.trim();
  if (trimmed in map) return map[trimmed];
  const upper = trimmed.toUpperCase();
  if (upper in map) return map[upper];
  const lower = trimmed.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.trim().toLowerCase() === lower) return v;
  }
  return undefined;
}

/** 二分查找满足 closeMs <= targetMs 的最后一根已收盘 K 线下标（要求 candles 按 closeMs 升序） */
function findLastClosedCandleIndex(candles: readonly PitCandle[], targetMs: number): number {
  let lo = 0;
  let hi = candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (candles[mid]!.closeMs <= targetMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** 严格过滤并按 closeMs 升序整理各币种已收盘 K 线（防未来函数二次兜底） */
function sanitizeCandlesMap(
  raw: Readonly<Record<string, readonly PitCandle[]>> | undefined,
  asOfMs: number,
): Record<string, PitCandle[]> {
  const out: Record<string, PitCandle[]> = {};
  if (!raw) return out;
  for (const [coin, list] of Object.entries(raw)) {
    const clean = list
      .filter(
        (c) =>
          Number.isFinite(c.openMs) &&
          Number.isFinite(c.closeMs) &&
          c.closeMs > c.openMs &&
          c.closeMs <= asOfMs &&
          Number.isFinite(c.open) &&
          Number.isFinite(c.high) &&
          Number.isFinite(c.low) &&
          Number.isFinite(c.close) &&
          c.close > 0,
      )
      .sort((a, b) => a.closeMs - b.closeMs || a.openMs - b.openMs);
    out[coin] = clean;
  }
  return out;
}

/** 严格零前视计算 1h ATR(14)/close（仅使用 closeMs <= atMs 的已收盘 K 线） */
function computeAtrPctAt(candles: readonly PitCandle[] | undefined, atMs: number): number | null {
  if (!candles || candles.length < 5) return null;
  const endIdx = findLastClosedCandleIndex(candles, atMs);
  if (endIdx < 4) return null;
  const startIdx = Math.max(1, endIdx - 13);
  let trSum = 0;
  let count = 0;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const cur = candles[i]!;
    const prev = candles[i - 1]!;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close),
    );
    if (Number.isFinite(tr) && tr >= 0) {
      trSum += tr;
      count += 1;
    }
  }
  const latestClose = candles[endIdx]!.close;
  if (count === 0 || latestClose <= 0) return null;
  return trSum / count / latestClose;
}

/** 严格零前视计算 24h 1h 对数收益率标准差 sigma_1h（仅用 closeMs <= atMs 的已收盘 K 线） */
function computeHourlyLogReturnStdAt(
  candles: readonly PitCandle[] | undefined,
  atMs: number,
  lookbackBars = 24,
): number | null {
  if (!candles || candles.length < 5) return null;
  const endIdx = findLastClosedCandleIndex(candles, atMs);
  if (endIdx < 4) return null;
  const startIdx = Math.max(1, endIdx - lookbackBars + 1);
  const rets: number[] = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    const prev = candles[i - 1]!.close;
    const cur = candles[i]!.close;
    if (prev > 0 && cur > 0) {
      rets.push(Math.log(cur / prev));
    }
  }
  if (rets.length < 4) return null;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance =
    rets.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(Math.max(0, variance));
}

/** 严格零前视计算 EMA(period) 序列（仅基于 <= endIdx 的已收盘 K 线） */
function computeEmaEndingAt(
  candles: readonly PitCandle[],
  endIdx: number,
  period: number,
): { current: number; prev: number } | null {
  if (endIdx < period) return null;
  const startIdx = Math.max(0, endIdx - period * 3);
  const k = 2 / (period + 1);
  let ema = candles[startIdx]!.close;
  let prevEma = ema;
  for (let i = startIdx + 1; i <= endIdx; i += 1) {
    prevEma = ema;
    ema = candles[i]!.close * k + ema * (1 - k);
  }
  return { current: ema, prev: prevEma };
}

/**
 * 纯函数：严格按规范 2.4 / 5.3 节计算账户防洗白有效净值与三道浮亏指标
 * - unifiedAccount / portfolioMargin：account_value + max(0, spot_usdc_usd - spot_usdc_hold_usd)（零双算 hold）
 * - 普通分账账户：严格等于 account_value（严禁混入闲置 Spot USDC 稀释浮亏）
 */
export function computeAccountEquityGuard(
  snapshot: PitPositionSnapshot | null,
): AccountEquityGuardMetrics {
  if (!snapshot) {
    return {
      hasSnapshot: false,
      snapshotTimeMs: null,
      accountAbstraction: 'unknown',
      isUnifiedAccount: false,
      accountValueUsd: 0,
      spotUsdcUsd: 0,
      spotUsdcHoldUsd: 0,
      spotUsdcAvailableUsd: 0,
      effectiveAccountValueUsd: 0,
      totalNtlPosUsd: 0,
      totalMarginUsedUsd: 0,
      totalUnrealizedPnlUsd: 0,
      accountUnrealizedPnlRatio: 0,
      perpUnrealizedPnlRatio: 0,
      worstPositionPricePnlRatio: null,
      perpNetDeltaRatio: null,
      spotPerpHedgeRatio: null,
      openPositionsCount: 0,
      maxPositionLeverage: 0,
      perpShortNotionalUsd: 0,
    };
  }

  const abstraction = (snapshot.accountAbstraction || 'unknown').trim();
  const isUnified = abstraction === 'unifiedAccount' || abstraction === 'portfolioMargin';
  const accountValueUsd = Number.isFinite(snapshot.accountValue) ? snapshot.accountValue : 0;
  const spotUsdcUsd = Number.isFinite(snapshot.spotUsdcUsd) ? Math.max(0, snapshot.spotUsdcUsd) : 0;
  const spotUsdcHoldUsd = Number.isFinite(snapshot.spotUsdcHoldUsd)
    ? Math.max(0, snapshot.spotUsdcHoldUsd)
    : 0;
  const spotUsdcAvailableUsd = Math.max(0, spotUsdcUsd - spotUsdcHoldUsd);
  const effectiveAccountValueUsd = isUnified
    ? accountValueUsd + spotUsdcAvailableUsd
    : accountValueUsd;

  const totalMarginUsedUsd = Number.isFinite(snapshot.totalMarginUsed)
    ? Math.max(0, snapshot.totalMarginUsed)
    : 0;
  const totalUnrealizedPnlUsd = Number.isFinite(snapshot.totalUnrealizedPnl)
    ? snapshot.totalUnrealizedPnl
    : 0;

  const accountUnrealizedPnlRatio =
    totalUnrealizedPnlUsd / Math.max(effectiveAccountValueUsd, 1);
  const perpUnrealizedPnlRatio =
    totalUnrealizedPnlUsd / Math.max(accountValueUsd, totalMarginUsedUsd, 1);

  let worstPositionPricePnlRatio: number | null = null;
  let perpShortNotionalUsd = 0;
  let totalAbsPosVal = 0;
  let signedPosVal = 0;
  let parsedOpenCount = 0;

  if (snapshot.positionsJson && snapshot.positionsJson.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(snapshot.positionsJson) as Array<Record<string, unknown>>;
      if (Array.isArray(parsed)) {
        for (const p of parsed) {
          const szi = Number(p.szi ?? 0);
          const posVal = Math.abs(Number(p.positionValue ?? 0));
          const uPnl = Number(p.unrealizedPnl ?? 0);
          if (!Number.isFinite(szi) || Math.abs(szi) <= EPS || !Number.isFinite(posVal) || posVal <= EPS) {
            continue;
          }
          parsedOpenCount += 1;
          totalAbsPosVal += posVal;
          signedPosVal += szi > 0 ? posVal : -posVal;
          if (szi < 0) perpShortNotionalUsd += posVal;
          if (Number.isFinite(uPnl)) {
            const ratio = uPnl / posVal;
            worstPositionPricePnlRatio =
              worstPositionPricePnlRatio === null
                ? ratio
                : Math.min(worstPositionPricePnlRatio, ratio);
          }
        }
      }
    } catch {
      // 快照 JSON 异常时降级使用快照汇总列
    }
  }

  const computedNetDelta =
    totalAbsPosVal > EPS ? Math.abs(signedPosVal) / totalAbsPosVal : null;
  const perpNetDeltaRatio =
    snapshot.perpNetDeltaRatio !== null && Number.isFinite(snapshot.perpNetDeltaRatio)
      ? snapshot.perpNetDeltaRatio
      : computedNetDelta;

  return {
    hasSnapshot: true,
    snapshotTimeMs: snapshot.snapshotTimeMs,
    accountAbstraction: abstraction,
    isUnifiedAccount: isUnified,
    accountValueUsd: round(accountValueUsd, 2),
    spotUsdcUsd: round(spotUsdcUsd, 2),
    spotUsdcHoldUsd: round(spotUsdcHoldUsd, 2),
    spotUsdcAvailableUsd: round(spotUsdcAvailableUsd, 2),
    effectiveAccountValueUsd: round(effectiveAccountValueUsd, 2),
    totalNtlPosUsd: round(Math.max(snapshot.totalNtlPos || 0, totalAbsPosVal), 2),
    totalMarginUsedUsd: round(totalMarginUsedUsd, 2),
    totalUnrealizedPnlUsd: round(totalUnrealizedPnlUsd, 2),
    accountUnrealizedPnlRatio: round(accountUnrealizedPnlRatio, 6),
    perpUnrealizedPnlRatio: round(perpUnrealizedPnlRatio, 6),
    worstPositionPricePnlRatio:
      worstPositionPricePnlRatio !== null ? round(worstPositionPricePnlRatio, 6) : null,
    perpNetDeltaRatio: perpNetDeltaRatio !== null ? round(perpNetDeltaRatio, 6) : null,
    spotPerpHedgeRatio:
      snapshot.spotPerpHedgeRatio !== null && Number.isFinite(snapshot.spotPerpHedgeRatio)
        ? round(snapshot.spotPerpHedgeRatio, 6)
        : null,
    openPositionsCount: Math.max(snapshot.openPositionsCount || 0, parsedOpenCount),
    maxPositionLeverage: snapshot.maxPositionLeverage || 0,
    perpShortNotionalUsd: round(perpShortNotionalUsd, 2),
  };
}

/** 解析单笔账本事件的外部资金流向（正=流入账户净值，负=流出账户净值；支持 user vs destination 精确方向解析） */
export function parseExternalCashFlowUsd(
  update: TraderLedgerUpdate,
  isUnifiedAccount: boolean,
  options?: { traderAddress?: string; usePreciseDirection?: boolean },
): number {
  const rawVal = Math.abs(Number.isFinite(update.usdcValue) ? update.usdcValue : 0);
  const t = update.deltaType;
  const usePrecise = Boolean(options?.usePreciseDirection);
  let parsed: Record<string, unknown> = {};
  if (usePrecise || t === 'accountClassTransfer') {
    try {
      if (update.rawDeltaJson) {
        parsed = JSON.parse(update.rawDeltaJson) as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  }

  if (t === 'deposit') {
    const val = rawVal > EPS ? rawVal : Math.abs(Number(parsed.usdc ?? 0));
    return val > EPS ? val : 0;
  }
  if (t === 'withdraw') {
    const val = rawVal > EPS ? rawVal : Math.abs(Number(parsed.usdc ?? 0));
    return val > EPS ? -val : 0;
  }
  if (t === 'vaultWithdraw') {
    const val =
      rawVal > EPS
        ? rawVal
        : Math.abs(Number(parsed.netWithdrawnUsd ?? parsed.requestedUsd ?? 0));
    return val > EPS ? val : 0;
  }
  if (t === 'vaultDeposit') {
    const val = rawVal > EPS ? rawVal : Math.abs(Number(parsed.usdc ?? 0));
    return val > EPS ? -val : 0;
  }
  if (t === 'accountClassTransfer') {
    // Unified Account 内部 Spot<->Perp 划转不改变总有效净值；普通账户仅 toPerp 改变永续账户净值
    if (isUnifiedAccount) return 0;
    const val = rawVal > EPS ? rawVal : Math.abs(Number(parsed.usdc ?? 0));
    if (val <= EPS) return 0;
    if (parsed.toPerp === true) return val;
    if (parsed.toPerp === false) return -val;
    return 0;
  }
  if (t === 'send' || t === 'spotTransfer' || t === 'subAccountTransfer') {
    if (usePrecise && options?.traderAddress) {
      const val =
        rawVal > EPS
          ? rawVal
          : Math.abs(
              Number(
                parsed.usdcValue ??
                  parsed.usdc ??
                  (update.token === 'USDC' ? update.amount : 0),
              ),
            );
      if (val <= EPS) return 0;
      const addr = options.traderAddress.trim().toLowerCase();
      const user = String(parsed.user ?? '').trim().toLowerCase();
      const dest = String(parsed.destination ?? '').trim().toLowerCase();
      if (user === addr && dest === addr) {
        if (isUnifiedAccount) return 0;
        const srcDex = String(parsed.sourceDex ?? '').toLowerCase();
        const dstDex = String(parsed.destinationDex ?? '').toLowerCase();
        if (srcDex === 'spot' && dstDex !== 'spot') return val;
        if (srcDex !== 'spot' && dstDex === 'spot') return -val;
        return 0;
      }
      if (dest === addr && user !== addr) return val;
      if (user === addr && dest !== addr) return -val;
      return 0;
    }
    if (rawVal <= EPS) return 0;
    // 旧模式兼容：无法确定方向时按原始 usdcValue 符号保守处理
    return Number.isFinite(update.usdcValue) ? update.usdcValue : 0;
  }
  return 0;
}

/**
 * 纯函数：结合定时持仓快照与非资金费账本事件计算 TWR 充提剥离最大回撤
 * （在每笔 deposit / withdraw / accountClassTransfer / send / transfer 时刻切分子区间剥离外部资金流，封杀充钱洗白亏损）
 */
export function computeTwrMaxDrawdown(
  snapshots: readonly PitPositionSnapshot[],
  ledgerUpdates: readonly TraderLedgerUpdate[],
  options?: { traderAddress?: string; usePreciseDirection?: boolean },
): number | null {
  if (snapshots.length < 2) return null;
  const sorted = [...snapshots].sort((a, b) => a.snapshotTimeMs - b.snapshotTimeMs);

  let nav = 1.0;
  let peak = 1.0;
  let maxDd = 0;
  let validSteps = 0;

  for (let i = 1; i < sorted.length; i += 1) {
    const prevSnap = computeAccountEquityGuard(sorted[i - 1]!);
    const curSnap = computeAccountEquityGuard(sorted[i]!);
    const prevEq = prevSnap.effectiveAccountValueUsd;
    const curEq = curSnap.effectiveAccountValueUsd;
    if (prevEq <= 100 && curEq <= 100) continue;

    let netCashFlow = 0;
    for (const u of ledgerUpdates) {
      if (u.eventTimeMs > sorted[i - 1]!.snapshotTimeMs && u.eventTimeMs <= sorted[i]!.snapshotTimeMs) {
        netCashFlow += parseExternalCashFlowUsd(u, curSnap.isUnifiedAccount, options);
      }
    }

    const denom = Math.max(prevEq + Math.max(0, netCashFlow), 100);
    const periodRet = clamp((curEq - prevEq - netCashFlow) / denom, -0.99, 5.0);
    nav *= 1 + periodRet;
    if (nav > peak) peak = nav;
    const dd = peak > EPS ? (peak - nav) / peak : 0;
    if (dd > maxDd) maxDd = dd;
    validSteps += 1;
  }

  return validSteps > 0 ? round(clamp(maxDd, 0, 1), 6) : null;
}

/** 解析流动性四档分档及单边滑点（bps） */
function resolveLiquidityTier(
  coin: string,
  marketType: 'perp' | 'hip3_perp',
  liquidity: CoinLiquidityInfo | undefined,
  cfg: KoiCopyabilityConfig,
): { tier: 1 | 2 | 3 | 4; slippagePerSideBps: number; fallbackSigma1h: number } {
  const isHip3 =
    marketType === 'hip3_perp' ||
    coin.includes(':') ||
    liquidity?.assetClass === 'HIP-3' ||
    liquidity?.marketType === 'hip3_perp';
  if (isHip3) {
    return { tier: 4, slippagePerSideBps: cfg.slippageTier4BpsPerSide, fallbackSigma1h: 0.025 };
  }
  if (TIER1_MAJOR_COINS.has(coin.trim().toUpperCase()) || liquidity?.assetClass === 'major') {
    return { tier: 1, slippagePerSideBps: cfg.slippageTier1BpsPerSide, fallbackSigma1h: 0.005 };
  }
  if (liquidity && liquidity.dayNtlVlmUsd >= cfg.tier2MinDayNtlVlmUsd) {
    return { tier: 2, slippagePerSideBps: cfg.slippageTier2BpsPerSide, fallbackSigma1h: 0.012 };
  }
  return { tier: 3, slippagePerSideBps: cfg.slippageTier3BpsPerSide, fallbackSigma1h: 0.02 };
}

/** 计算单轮真实方向性资金费成本（bps，正=付费支出，负=收资金费补贴） */
function computeRoundTripFundingBps(
  rt: ReconstructedRoundTrip,
  fundingRates: readonly PitFundingV2[] | undefined,
  cfg: KoiCopyabilityConfig,
): number {
  const sgn = rt.direction === 'long' ? 1 : -1;
  if (fundingRates && fundingRates.length > 0) {
    let rateSum = 0;
    let matched = 0;
    for (const fr of fundingRates) {
      if (fr.timeMs > rt.openTimeMs && fr.timeMs <= rt.closeTimeMs) {
        rateSum += fr.rate;
        matched += 1;
      }
    }
    if (matched > 0) {
      return sgn * rateSum * 10_000;
    }
    // 若轮次持续 < 1 小时且落于两小时整点之间（未跨过整点结算），实际资金费为 0
    const openHour = Math.floor(rt.openTimeMs / HOUR_MS);
    const closeHour = Math.floor(rt.closeTimeMs / HOUR_MS);
    if (openHour === closeHour) {
      return 0;
    }
  }
  // 本地无该币种资金费覆盖时，严格按规范回退：多头 +1 bps/8h，空头 0 bps（不给虚构补贴）
  const holdHours = Math.max(0, rt.holdMinutes / 60);
  return rt.direction === 'long'
    ? (holdHours / 8) * cfg.fallbackLongFundingBpsPer8h
    : (holdHours / 8) * cfg.fallbackShortFundingBpsPer8h;
}

/** 融合 15m 优先 + 1h 兜底的零前视分段 MtM（100% 委托 @echelonfi/decision-core 的 computeRoundTripMtM） */
function computeHybridRoundTripMtM(
  rt: ReconstructedRoundTrip,
  candles1h: readonly PitCandle[] | undefined,
  candles15m: readonly PitCandle[] | undefined,
  asOfMs: number,
): RoundTripMtmSummary {
  const mtm1h = computeRoundTripMtM(rt, candles1h ?? [], {
    asOfMs,
    includeSegmentEndFill: true,
  });
  if (!candles15m || candles15m.length === 0) {
    return mtm1h;
  }
  const mtm15m = computeRoundTripMtM(rt, candles15m, {
    asOfMs,
    includeSegmentEndFill: true,
  });
  // 合并各段最不利偏移（15m 覆盖短子区间，1h 覆盖超过 52d 的历史段，两者均严格零前视）
  let maePct = mtm1h.maePct;
  if (mtm15m.maePct !== null) {
    maePct = maePct === null ? mtm15m.maePct : Math.max(maePct, mtm15m.maePct);
  }
  let mfePct = mtm1h.mfePct;
  if (mtm15m.mfePct !== null) {
    mfePct = mfePct === null ? mtm15m.mfePct : Math.max(mfePct, mtm15m.mfePct);
  }
  let maeUsdc = mtm1h.maeUsdc;
  if (mtm15m.maeUsdc !== null) {
    maeUsdc = maeUsdc === null ? mtm15m.maeUsdc : Math.min(maeUsdc, mtm15m.maeUsdc);
  }
  let mfeUsdc = mtm1h.mfeUsdc;
  if (mtm15m.mfeUsdc !== null) {
    mfeUsdc = mfeUsdc === null ? mtm15m.mfeUsdc : Math.max(mfeUsdc, mtm15m.mfeUsdc);
  }
  return {
    maePct,
    mfePct,
    maeUsdc,
    mfeUsdc,
    scannedCandleCount: mtm1h.scannedCandleCount + mtm15m.scannedCandleCount,
    segments: mtm15m.scannedCandleCount > 0 ? mtm15m.segments : mtm1h.segments,
  };
}

/**
 * 纯函数：严格 PIT 确定性 6 枚举风格自动分类树（KOI_RADAR_V2_DESIGN.md 第 6.3 节）
 * 仅消费 closeTimeMs < asOfMs 的已完结完整轮次及开仓前 closeMs <= rt.openTimeMs 的已收盘 1h/4h K 线。
 */
export function classifyKoiStylePit(params: {
  completeRoundTrips: readonly ReconstructedRoundTrip[];
  candles1hByCoin: Readonly<Record<string, readonly PitCandle[]>>;
  candles4hByCoin?: Readonly<Record<string, readonly PitCandle[]>>;
  asOfMs: number;
  config?: KoiStyleClassifierConfig;
}): KoiStyleClassificationResult {
  const cfg = params.config ?? DEFAULT_KOI_RULESET_V2_BASELINE.styleClassifier;
  const rts = params.completeRoundTrips.filter(
    (rt) => !rt.openedBeforeWindow && rt.closed && rt.closeTimeMs < params.asOfMs,
  );

  if (rts.length === 0) {
    return {
      styleTag: 'unknown',
      coinHhi: 0,
      top1Coin: null,
      top1CoinShare: 0,
      distinctCoins: 0,
      medianHoldMinutes: 0,
      candleMatchRatio: 0,
      trendAlignedRatio: 0,
      breakoutRatio: 0,
      meanReversionRatio: 0,
    };
  }

  // 1. 币种集中度（HHI）、主币占比、去重币种数、中位持仓时长
  const volByCoin = new Map<string, number>();
  let totalVol = 0;
  for (const rt of rts) {
    const v = Math.max(rt.entryNotionalUsdc, rt.exitNotionalUsdc);
    volByCoin.set(rt.coin, (volByCoin.get(rt.coin) ?? 0) + v);
    totalVol += v;
  }

  let coinHhi = 0;
  let top1Coin: string | null = null;
  let top1CoinShare = 0;
  for (const [coin, vol] of volByCoin.entries()) {
    const share = totalVol > EPS ? vol / totalVol : 0;
    coinHhi += share * share;
    if (share > top1CoinShare) {
      top1CoinShare = share;
      top1Coin = coin;
    }
  }
  const distinctCoins = volByCoin.size;
  const medianHoldMinutes = median(rts.map((r) => r.holdMinutes));

  // 2. 逐轮计算顺势、突破、反转均值回归特征（严格 <= rt.openTimeMs 已收盘 K 线）
  let matchedCandles = 0;
  let trendCount = 0;
  let breakoutCount = 0;
  let reversionCount = 0;

  for (const rt of rts) {
    const c1h = resolveCoinMapValue(rt.coin, params.candles1hByCoin);
    const c4h = resolveCoinMapValue(rt.coin, params.candles4hByCoin);
    if (!c1h || c1h.length < 25) continue;

    const idx1h = findLastClosedCandleIndex(c1h, rt.openTimeMs);
    if (idx1h < 24) continue;
    matchedCandles += 1;

    const latest1h = c1h[idx1h]!;
    const openPx = rt.segments[0]?.startFillPx ?? rt.avgEntryPx ?? latest1h.close;
    const isLong = rt.direction === 'long';

    // 顺势判定：开仓方向与 4h EMA20 严格斜率（无 4h 时降级 1h EMA20 斜率，横盘零斜率不计为顺势）及 1h close 相对 1h EMA20 位置一致
    const ema1h = computeEmaEndingAt(c1h, idx1h, 20);
    const slopeSign = (ema: { current: number; prev: number } | null): 1 | -1 | 0 => {
      if (!ema || ema.prev <= EPS) return 0;
      const rel = (ema.current - ema.prev) / ema.prev;
      if (rel > 1e-6) return 1;
      if (rel < -1e-6) return -1;
      return 0;
    };
    let primarySlopeDir: 1 | -1 | 0 = 0;
    let has4hSlope = false;
    if (c4h && c4h.length >= 21) {
      const idx4h = findLastClosedCandleIndex(c4h, rt.openTimeMs);
      if (idx4h >= 20) {
        const ema4h = computeEmaEndingAt(c4h, idx4h, 20);
        if (ema4h) {
          primarySlopeDir = slopeSign(ema4h);
          has4hSlope = true;
        }
      }
    }
    if (!has4hSlope) {
      primarySlopeDir = slopeSign(ema1h);
    }
    const above1hEma = ema1h ? latest1h.close >= ema1h.current : null;
    const isTrendAligned =
      primarySlopeDir !== 0 &&
      (isLong
        ? primarySlopeDir > 0 && (above1hEma === null || above1hEma)
        : primarySlopeDir < 0 && (above1hEma === null || !above1hEma));
    if (isTrendAligned) trendCount += 1;

    // 突破判定：开仓价突破前 24 根已收盘 1h 高/低点，且最近 4 根 1h 波幅相对前 20 根扩张
    let high24 = -Infinity;
    let low24 = Infinity;
    let recentRangeSum = 0;
    let priorRangeSum = 0;
    for (let i = idx1h - 23; i <= idx1h; i += 1) {
      const bar = c1h[i]!;
      if (bar.high > high24) high24 = bar.high;
      if (bar.low < low24) low24 = bar.low;
      const rangePct = bar.close > 0 ? (bar.high - bar.low) / bar.close : 0;
      if (i > idx1h - 4) recentRangeSum += rangePct;
      else priorRangeSum += rangePct;
    }
    const volExpanded = recentRangeSum / 4 >= (priorRangeSum / 20) * 1.05;
    const brokeChannel = isLong ? openPx >= high24 * 0.999 : openPx <= low24 * 1.001;
    if (brokeChannel && volExpanded) breakoutCount += 1;

    // 反转均值回归判定：开仓前 6h 收益与方向相反，且偏离 1h EMA20 >= 1.2 * ATR1h
    const atrPct = computeAtrPctAt(c1h, rt.openTimeMs);
    if (idx1h >= 6 && ema1h && atrPct !== null && atrPct > EPS) {
      const close6hAgo = c1h[idx1h - 6]!.close;
      const ret6h = close6hAgo > 0 ? (latest1h.close - close6hAgo) / close6hAgo : 0;
      const distFromEmaPct = ema1h.current > 0 ? (openPx - ema1h.current) / ema1h.current : 0;
      const counterRet = isLong ? ret6h < 0 : ret6h > 0;
      const stretchedAtr = isLong
        ? -distFromEmaPct / atrPct >= cfg.meanReversionAtrThreshold
        : distFromEmaPct / atrPct >= cfg.meanReversionAtrThreshold;
      if (counterRet && stretchedAtr) reversionCount += 1;
    }
  }

  const candleMatchRatio = matchedCandles / rts.length;
  const trendAlignedRatio = matchedCandles > 0 ? trendCount / matchedCandles : 0;
  const breakoutRatio = matchedCandles > 0 ? breakoutCount / matchedCandles : 0;
  const meanReversionRatio = matchedCandles > 0 ? reversionCount / matchedCandles : 0;

  // 确定性优先判定树（优先级 0 -> 6）
  let styleTag: KoiStyleTag = 'unknown';
  if (rts.length < cfg.minCompleteRts || candleMatchRatio < cfg.minCandleMatchRatio) {
    styleTag = 'unknown';
  } else if (coinHhi >= cfg.singleAssetHhiMin || top1CoinShare >= cfg.singleAssetTop1ShareMin) {
    styleTag = 'single_asset_specialist';
  } else if (breakoutRatio >= cfg.breakoutRatioMin && trendAlignedRatio >= cfg.breakoutTrendMin) {
    styleTag = 'breakout_momentum';
  } else if (
    trendAlignedRatio >= cfg.trendSwingRatioMin &&
    medianHoldMinutes >= cfg.trendSwingMinHoldMinutes
  ) {
    styleTag = 'trend_swing';
  } else if (
    meanReversionRatio >= cfg.meanReversionRatioMin &&
    trendAlignedRatio < cfg.meanReversionMaxTrendRatio
  ) {
    styleTag = 'mean_reversion_swing';
  } else if (distinctCoins >= cfg.multiAssetMinCoins && coinHhi <= cfg.multiAssetMaxHhi) {
    styleTag = 'multi_asset_rotator';
  } else if (trendAlignedRatio >= cfg.fallbackTrendRatioMin) {
    styleTag = 'trend_swing';
  } else {
    styleTag = 'unknown';
  }

  return {
    styleTag,
    coinHhi: round(coinHhi, 4),
    top1Coin,
    top1CoinShare: round(top1CoinShare, 4),
    distinctCoins,
    medianHoldMinutes: round(medianHoldMinutes, 2),
    candleMatchRatio: round(candleMatchRatio, 4),
    trendAlignedRatio: round(trendAlignedRatio, 4),
    breakoutRatio: round(breakoutRatio, 4),
    meanReversionRatio: round(meanReversionRatio, 4),
  };
}

/** 5 秒同币同向事件聚合计数（与全仓统一的操作频次口径） */
function countAggregatedOps(fills: readonly PitFillV2[]): {
  totalOps: number;
  recentOps7d: number;
  ops: Array<{ coin: string; side: 'B' | 'A'; startMs: number; endMs: number }>;
} {
  const ops: Array<{ coin: string; side: 'B' | 'A'; startMs: number; endMs: number }> = [];
  for (const f of fills) {
    const prev = ops[ops.length - 1];
    if (
      prev &&
      prev.coin === f.coin &&
      prev.side === f.side &&
      f.timeMs - prev.endMs <= OPS_AGGREGATE_GAP_MS
    ) {
      prev.endMs = f.timeMs;
    } else {
      ops.push({ coin: f.coin, side: f.side, startMs: f.timeMs, endMs: f.timeMs });
    }
  }
  return { totalOps: ops.length, recentOps7d: 0, ops };
}

/** 持仓时长执行友好度评分（0..1，60m-2880m 满分 1.0，15m-60m 线性 0.4->1.0，>7d 线性微降至 0.6） */
function scoreHoldDuration(medHoldMinutes: number): number {
  if (medHoldMinutes <= 0) return 0;
  if (medHoldMinutes < 15) {
    return clamp((medHoldMinutes / 15) * 0.4, 0, 0.4);
  }
  if (medHoldMinutes < 60) {
    return 0.4 + ((medHoldMinutes - 15) / 45) * 0.6;
  }
  if (medHoldMinutes <= 2_880) {
    return 1.0;
  }
  if (medHoldMinutes <= 10_080) {
    // 2d -> 7d 平滑微降 1.0 -> 0.85
    return 1.0 - ((medHoldMinutes - 2_880) / (10_080 - 2_880)) * 0.15;
  }
  // > 7d 线性微降至 0.60
  return Math.max(0.6, 0.85 - ((medHoldMinutes - 10_080) / 20_160) * 0.25);
}

/**
 * 纯函数：锦鲤雷达 V2 单交易者全链路评估引擎（严格 PIT 零前视）
 * 直接复用 @echelonfi/decision-core 的 reconstructRoundTrips 与 computeRoundTripMtM，
 * 完成四大反作弊检测器、双口径全摩擦净可跟单期望、五维评分、S/A/B 分级与 6 枚举风格标签计算。
 */
export function evaluateKoiCandidateV2(input: KoiV2EvaluationInput): KoiV2EvaluationResult {
  const ruleset = input.ruleset ?? DEFAULT_KOI_RULESET_V2_BASELINE;
  const ac = ruleset.antiCheat;
  const cp = ruleset.copyability;
  const windowDays = input.windowDays ?? 90;
  const asOfMs = input.asOfMs;
  const windowStartMs = asOfMs - windowDays * DAY_MS;

  // 1. 严格 PIT 截断全部输入流（绝不触碰 >= asOfMs 未来成交与 > asOfMs 未来 K 线/快照）
  // 全可观测历史（严格 < asOfMs）自身强平计数，防老爆仓户出窗洗白
  let allHistorySelfLiqFillCount = 0;
  for (const f of input.fills) {
    if (f.timeMs < asOfMs && f.isSelfLiquidation) {
      allHistorySelfLiqFillCount += 1;
    }
  }
  let allHistorySelfLiqLedgerCount = 0;
  for (const u of input.ledgerUpdates) {
    if (u.eventTimeMs < asOfMs && u.deltaType === 'liquidation') {
      allHistorySelfLiqLedgerCount += 1;
    }
  }
  const allHistorySelfLiqCount = Math.max(allHistorySelfLiqFillCount, allHistorySelfLiqLedgerCount);

  const perpFills = input.fills
    .filter(
      (f) =>
        (f.marketType as string) !== 'spot' &&
        !f.coin.startsWith('@') &&
        f.timeMs >= windowStartMs &&
        f.timeMs < asOfMs &&
        Number.isFinite(f.px) &&
        f.px > 0 &&
        Number.isFinite(f.sz) &&
        Math.abs(f.sz) > EPS,
    )
    .sort((a, b) => a.timeMs - b.timeMs || String(a.tid).localeCompare(String(b.tid)));

  const fundingPayments = input.fundingPayments.filter(
    (p) => p.fundingTimeMs >= windowStartMs && p.fundingTimeMs < asOfMs,
  );
  const ledgerUpdates = input.ledgerUpdates.filter(
    (u) => u.eventTimeMs >= windowStartMs && u.eventTimeMs < asOfMs,
  );
  const pitSnapshots = input.positionSnapshots
    .filter((s) => s.snapshotTimeMs <= asOfMs)
    .sort((a, b) => a.snapshotTimeMs - b.snapshotTimeMs);
  const windowSnapshots = pitSnapshots.filter((s) => s.snapshotTimeMs >= windowStartMs);
  const latestSnapshot = pitSnapshots.length > 0 ? pitSnapshots[pitSnapshots.length - 1]! : null;

  const candles1h = sanitizeCandlesMap(input.candles1hByCoin, asOfMs);
  const candles15m = sanitizeCandlesMap(input.candles15mByCoin, asOfMs);
  const candles4h = sanitizeCandlesMap(input.candles4hByCoin, asOfMs);
  const pitVol1h = sanitizePitVol1hMap(input.pitVol1hByCoin, asOfMs);

  const fundingRatesMap: Record<string, PitFundingV2[]> = {};
  if (input.fundingRatesByCoin) {
    for (const [coin, list] of Object.entries(input.fundingRatesByCoin)) {
      fundingRatesMap[coin] = list
        .filter((r) => r.timeMs <= asOfMs && Number.isFinite(r.rate))
        .sort((a, b) => a.timeMs - b.timeMs);
    }
  }

  // 2. 直接调用共享内核 reconstructRoundTrips（零前视 1h ATR 查找器用于同口径马丁检测）
  const roundTrips = reconstructRoundTrips(perpFills, {
    asOfMs,
    logicalMergeWindowMs: OPS_AGGREGATE_GAP_MS,
    minAddGapFromOpenMs: 60_000,
    atr1hPctAt: (coin, t) => computeAtrPctAt(resolveCoinMapValue(coin, candles1h), t),
  });

  const completeRts = roundTrips.filter((rt) => !rt.openedBeforeWindow && rt.closed);
  const openRts = roundTrips.filter((rt) => !rt.openedBeforeWindow && !rt.closed);
  const preExistingRts = roundTrips.filter((rt) => rt.openedBeforeWindow);

  // 3. 基础频次、返佣、Maker 占比、TWAP 占比、活跃天数
  const { totalOps, ops } = countAggregatedOps(perpFills);
  const lastFillTimeMs = perpFills.length > 0 ? perpFills[perpFills.length - 1]!.timeMs : null;
  const firstFillTimeMs = perpFills.length > 0 ? perpFills[0]!.timeMs : null;
  const recent7dCutoff = asOfMs - 7 * DAY_MS;
  const recentOps7d = ops.filter((o) => o.startMs >= recent7dCutoff).length;

  const activeDaySet = new Set<number>();
  let totalNotionalAll = 0;
  let makerNotionalAll = 0;
  let twapNotionalAll = 0;
  let rebateFillCount = 0;
  let selfLiqFillCount = 0;
  let fills30dCount = 0;
  let volume30dUsdc = 0;
  const cutoff30d = asOfMs - 30 * DAY_MS;

  for (const f of perpFills) {
    activeDaySet.add(Math.floor(f.timeMs / DAY_MS));
    const ntl = f.notionalUsd > 0 ? f.notionalUsd : Math.abs(f.px * f.sz);
    totalNotionalAll += ntl;
    if (!f.crossed) makerNotionalAll += ntl;
    if (f.twapId !== null && f.twapId !== '') twapNotionalAll += ntl;
    if (f.fee < -EPS) rebateFillCount += 1;
    if (f.isSelfLiquidation) selfLiqFillCount += 1;
    if (f.timeMs >= cutoff30d) {
      fills30dCount += 1;
      volume30dUsdc += ntl;
    }
  }

  const activeDays = activeDaySet.size;
  const spanDays =
    firstFillTimeMs !== null
      ? Math.max(1, (asOfMs - Math.max(windowStartMs, firstFillTimeMs)) / DAY_MS)
      : windowDays;
  const fillsSpanDays =
    firstFillTimeMs !== null && lastFillTimeMs !== null
      ? Math.max(1 / 24, (lastFillTimeMs - firstFillTimeMs) / DAY_MS)
      : windowDays;
  const opsPerDay =
    input.fillsTruncated && fillsSpanDays < windowDays
      ? totalOps / fillsSpanDays
      : totalOps / spanDays;

  const rebateRatio = perpFills.length > 0 ? rebateFillCount / perpFills.length : 0;
  const makerNotionalRatio = totalNotionalAll > EPS ? makerNotionalAll / totalNotionalAll : 0;
  const twapNotionalRatio = totalNotionalAll > EPS ? twapNotionalAll / totalNotionalAll : 0;

  const selfLiqLedgerCount = ledgerUpdates.filter((u) => u.deltaType === 'liquidation').length;
  const selfLiquidationCount = Math.max(selfLiqFillCount, selfLiqLedgerCount);

  // 4. 计算账户有效净值与三道防洗白浮亏护栏指标
  const equityGuard = computeAccountEquityGuard(latestSnapshot);
  const snapshotCoverageMode = equityGuard.hasSnapshot
    ? 'live_snapshots_enabled'
    : 'fill_implied_mtm_fallback';

  // 5. 逐完整轮次计算：零前视分段 MtM、K 线定价覆盖率、四层摩擦成本（含 PIT 滚动 24h 流动性与 60s 强延迟）与 True SL-8% 视角
  const rtBreakdowns: RoundTripCopyCostBreakdown[] = [];
  let coveredNotional = 0;
  let totalRtNotional = 0;
  let weightedBaseFrictionRawNum = 0;
  let weightedBaseFrictionAllInNum = 0;
  let majorNtlSum = 0;
  let pitHighLiqNtlSum = 0;
  let hip3NtlSum = 0;
  let cost30sWeightedNum = 0;
  let usedPitRollingVolCount = 0;
  let eqAll60Sum = 0;
  let ntlAll60Num = 0;
  let eqSlc15Sum = 0;
  let eqSlc60Sum = 0;
  const trueSlPct = Math.max(0.01, ac.trueSl8StopLossPct || cp.scoreStopLossCapPct || 0.08);
  const trueSlBps = trueSlPct * 10_000;

  for (const rt of completeRts) {
    const c1h = resolveCoinMapValue(rt.coin, candles1h);
    const c15m = resolveCoinMapValue(rt.coin, candles15m);
    const frList = resolveCoinMapValue(rt.coin, fundingRatesMap);
    const liqInfo = resolveCoinMapValue(rt.coin, input.coinLiquidityByCoin);
    const volSeries = resolveCoinMapValue(rt.coin, pitVol1h);

    const refNotional = Math.max(rt.entryNotionalUsdc, rt.exitNotionalUsdc);
    const openCandleIdx = c1h ? findLastClosedCandleIndex(c1h, rt.openTimeMs) : -1;
    const closeCandleIdx = c1h ? findLastClosedCandleIndex(c1h, rt.closeTimeMs) : -1;
    const candleCovered = openCandleIdx >= 0 && closeCandleIdx >= 0;

    totalRtNotional += refNotional;
    if (candleCovered) coveredNotional += refNotional;

    const mtm = computeHybridRoundTripMtM(rt, c1h, c15m, asOfMs);

    const feePerSide =
      rt.marketType === 'hip3_perp' ? cp.hip3TakerFeeBpsPerSide : cp.takerFeeBpsPerSide;
    const feeBps = 2 * feePerSide;
    const builderFeeBps = 2 * cp.builderFeeBpsPerSide;

    // 优先使用严格 PIT 滚动 24h 成交额判定流动性分档（koi-exp-4），无 PIT 成交额时回退 coinLiquidityByCoin
    let effectiveLiqInfo = liqInfo;
    if (cp.usePitRolling24hLiquidity) {
      const pitVol24h = computePitRolling24hVolUsd(volSeries, rt.openTimeMs, asOfMs);
      if (pitVol24h !== null) {
        usedPitRollingVolCount += 1;
        effectiveLiqInfo = {
          coin: rt.coin,
          assetClass:
            rt.marketType === 'hip3_perp' || rt.coin.includes(':')
              ? 'HIP-3'
              : TIER1_MAJOR_COINS.has(rt.coin.trim().toUpperCase())
                ? 'major'
                : 'altcoin',
          marketType: rt.marketType,
          dayNtlVlmUsd: pitVol24h,
        };
      }
    }
    const liqTier = resolveLiquidityTier(rt.coin, rt.marketType, effectiveLiqInfo, cp);
    const slippageBps = 2 * liqTier.slippagePerSideBps;

    weightedBaseFrictionRawNum += refNotional * (feeBps + slippageBps);
    weightedBaseFrictionAllInNum += refNotional * (feeBps + slippageBps + builderFeeBps);

    if (liqTier.tier === 1) majorNtlSum += refNotional;
    if (liqTier.tier <= 2) pitHighLiqNtlSum += refNotional;
    if (liqTier.tier === 4) hip3NtlSum += refNotional;

    // 精确反推平仓腿 maker 占比（避免把开仓腿 maker 混淆为平仓腿）
    const totalNtl = rt.entryNotionalUsdc + rt.exitNotionalUsdc;
    const totalMakerNtl = rt.makerNotionalRatio * totalNtl;
    const entryMakerNtl = rt.entryMakerRatio * rt.entryNotionalUsdc;
    const exitMakerRatio =
      rt.exitNotionalUsdc > EPS
        ? clamp((totalMakerNtl - entryMakerNtl) / rt.exitNotionalUsdc, 0, 1)
        : rt.makerNotionalRatio;
    const kappaOpen = rt.entryMakerRatio < 0.5 ? cp.delayKappaTaker : cp.delayKappaMaker;
    const kappaClose = exitMakerRatio < 0.5 ? cp.delayKappaTaker : cp.delayKappaMaker;

    const openPx = rt.segments[0]?.startFillPx ?? rt.avgEntryPx ?? 0;
    const closePx =
      rt.segments[rt.segments.length - 1]?.endFillPx ?? rt.avgEntryPx ?? openPx;
    const sigmaOpen1h = computeHourlyLogReturnStdAt(c1h, rt.openTimeMs) ?? liqTier.fallbackSigma1h;
    const sigmaClose1h =
      computeHourlyLogReturnStdAt(c1h, rt.closeTimeMs) ?? liqTier.fallbackSigma1h;
    const sigmaOpen1s = sigmaOpen1h / 60;
    const sigmaClose1s = sigmaClose1h / 60;

    const computeLegDelay = (
      delaySec: 15 | 30,
      isEntry: boolean,
      legTimeMs: number,
      refPx: number,
      kappa: number,
      sigma1s: number,
    ): number => {
      if (input.sliceDelayedSlippageLookup && refPx > 0) {
        const realSlip = input.sliceDelayedSlippageLookup({
          coin: rt.coin,
          legTimeMs,
          delaySec,
          direction: rt.direction,
          isEntry,
          refPx,
        });
        if (realSlip !== null && Number.isFinite(realSlip) && realSlip >= 0) {
          return realSlip;
        }
      }
      return kappa * sigma1s * Math.sqrt(delaySec) * 10_000;
    };

    const delay15sBps =
      computeLegDelay(15, true, rt.openTimeMs, openPx, kappaOpen, sigmaOpen1s) +
      computeLegDelay(15, false, rt.closeTimeMs, closePx, kappaClose, sigmaClose1s);
    const delay30sBps =
      computeLegDelay(30, true, rt.openTimeMs, openPx, kappaOpen, sigmaOpen1s) +
      computeLegDelay(30, false, rt.closeTimeMs, closePx, kappaClose, sigmaClose1s);

    // 60s 强延迟压力（结合 15m 局部 4h 实现波动率增强，防波动爆发瞬间低估延迟漂移）
    const d60Base = Math.max(delay30sBps * Math.SQRT2, delay15sBps * 2);
    let delay60sBps = d60Base;
    if (cp.localVolStressBlend > 0) {
      const localSigma1h = computeLocal15mSigma1hAt(c15m, rt.openTimeMs, asOfMs);
      if (localSigma1h !== null) {
        const localD60 =
          2 * cp.delayKappaTaker * (localSigma1h / 60) * Math.sqrt(60) * 10_000;
        const blend = clamp(cp.localVolStressBlend, 0, 1);
        delay60sBps = Math.max(
          d60Base,
          d60Base * (1 - blend) + Math.max(d60Base, localD60) * blend,
        );
      }
    }

    const fundingBps = computeRoundTripFundingBps(rt, frList, cp);
    const netRaw15sBps = rt.grossReturnBps - feeBps - slippageBps - delay15sBps - fundingBps;
    const netAllIn15sBps = netRaw15sBps - builderFeeBps;
    const netRaw30sBps = rt.grossReturnBps - feeBps - slippageBps - delay30sBps - fundingBps;
    const netAllIn30sBps = netRaw30sBps - builderFeeBps;
    const netAllIn60sBps =
      rt.grossReturnBps - feeBps - builderFeeBps - slippageBps - delay60sBps - fundingBps;

    const cost30s = feeBps + builderFeeBps + slippageBps + delay30sBps;
    cost30sWeightedNum += refNotional * cost30s;
    eqAll60Sum += netAllIn60sBps;
    ntlAll60Num += refNotional * netAllIn60sBps;

    // True SL-8% 真实 8% 跟单止损截断视角（彻底消除扛单反弹幻觉：一旦盘中 MAE>=8% 即刻止损出局！）
    const hitTrueSl8 = mtm.maePct !== null && mtm.maePct >= trueSlPct;
    const reboundIllusion = hitTrueSl8 && netAllIn15sBps > 0;
    const friction15ForSl =
      feeBps + builderFeeBps + slippageBps + delay15sBps + Math.max(0, fundingBps);
    const friction60ForSl =
      feeBps + builderFeeBps + slippageBps + delay60sBps + Math.max(0, fundingBps);
    const trueSl8Net15sBps = hitTrueSl8 ? -trueSlBps - friction15ForSl : netAllIn15sBps;
    const trueSl8Net60sBps = hitTrueSl8 ? -trueSlBps - friction60ForSl : netAllIn60sBps;
    eqSlc15Sum += trueSl8Net15sBps;
    eqSlc60Sum += trueSl8Net60sBps;

    rtBreakdowns.push({
      coin: rt.coin,
      marketType: rt.marketType,
      direction: rt.direction,
      openTimeMs: rt.openTimeMs,
      closeTimeMs: rt.closeTimeMs,
      holdMinutes: round(rt.holdMinutes, 2),
      refNotionalUsdc: round(refNotional, 2),
      grossReturnBps: round(rt.grossReturnBps, 4),
      feeBps: round(feeBps, 4),
      builderFeeBps: round(builderFeeBps, 4),
      slippageBps: round(slippageBps, 4),
      delay15sBps: round(delay15sBps, 4),
      delay30sBps: round(delay30sBps, 4),
      delay60sBps: round(delay60sBps, 4),
      fundingBps: round(fundingBps, 4),
      netRaw15sBps: round(netRaw15sBps, 4),
      netAllIn15sBps: round(netAllIn15sBps, 4),
      netRaw30sBps: round(netRaw30sBps, 4),
      netAllIn30sBps: round(netAllIn30sBps, 4),
      netAllIn60sBps: round(netAllIn60sBps, 4),
      trueSl8Net15sBps: round(trueSl8Net15sBps, 4),
      reboundIllusion,
      candleCovered,
      maePct: mtm.maePct !== null ? round(mtm.maePct, 6) : null,
    });
  }

  // 若无完整闭环轮次，使用全部永续成交统计本地 K 线定价覆盖率
  let candleCoverageRatio = 0;
  if (totalRtNotional > EPS) {
    candleCoverageRatio = coveredNotional / totalRtNotional;
  } else if (totalNotionalAll > EPS) {
    let fillCovNtl = 0;
    for (const f of perpFills) {
      const c1h = resolveCoinMapValue(f.coin, candles1h);
      if (c1h && findLastClosedCandleIndex(c1h, f.timeMs) >= 0) {
        fillCovNtl += f.notionalUsd > 0 ? f.notionalUsd : Math.abs(f.px * f.sz);
      }
    }
    candleCoverageRatio = fillCovNtl / totalNotionalAll;
  }

  // 6. 计算双口径净可跟单期望 min(E_eq, E_ntl)、CopyPF 与 30s 收益留存率
  const aggregateExpectancy = (getter: (b: RoundTripCopyCostBreakdown) => number) => {
    if (rtBreakdowns.length === 0) return { eq: 0, ntl: 0, conservative: 0 };
    const eq = rtBreakdowns.reduce((s, b) => s + getter(b), 0) / rtBreakdowns.length;
    const ntlSum = rtBreakdowns.reduce((s, b) => s + b.refNotionalUsdc, 0);
    const ntl =
      ntlSum > EPS
        ? rtBreakdowns.reduce((s, b) => s + b.refNotionalUsdc * getter(b), 0) / ntlSum
        : eq;
    return { eq, ntl, conservative: Math.min(eq, ntl) };
  };

  const grossAgg = aggregateExpectancy((b) => b.grossReturnBps);
  const raw15sAgg = aggregateExpectancy((b) => b.netRaw15sBps);
  const allIn15sAgg = aggregateExpectancy((b) => b.netAllIn15sBps);
  const raw30sAgg = aggregateExpectancy((b) => b.netRaw30sBps);
  const allIn30sAgg = aggregateExpectancy((b) => b.netAllIn30sBps);

  const computeCopyPf = (getter: (b: RoundTripCopyCostBreakdown) => number): number => {
    if (rtBreakdowns.length === 0) return 0;
    let pos = 0;
    let neg = 0;
    for (const b of rtBreakdowns) {
      const v = getter(b);
      if (v > 0) pos += v;
      else if (v < 0) neg += -v;
    }
    return pos / Math.max(neg, 1);
  };

  const copyPfRaw15s = computeCopyPf((b) => b.netRaw15sBps);
  const copyPfAllIn15s = computeCopyPf((b) => b.netAllIn15sBps);
  const grossConservativeDenom = Math.max(grossAgg.conservative, 1);
  const retentionRaw30s = raw30sAgg.conservative / grossConservativeDenom;
  const retentionAllIn30s = allIn30sAgg.conservative / grossConservativeDenom;

  const weightedBaseFrictionRawBps =
    totalRtNotional > EPS ? weightedBaseFrictionRawNum / totalRtNotional : 0;
  const weightedBaseFrictionAllInBps =
    totalRtNotional > EPS ? weightedBaseFrictionAllInNum / totalRtNotional : 0;
  const b5Base = ac.b5IncludeBuilderFeeInHardReject
    ? weightedBaseFrictionAllInBps
    : weightedBaseFrictionRawBps;
  const b5DynamicFloorBps = ac.b5BaseFrictionMultiplier * b5Base;

  // 7. 已实现收益、胜率、单笔暴击 Top1 占比、Ex-Top1 检验与资金费占比
  const realizedPnlAllUsdc = roundTrips.reduce((s, rt) => s + rt.realizedPnlUsdc, 0);
  const netFundingUsdc = fundingPayments.reduce((s, p) => s + p.usdcAmount, 0);
  const fundingDominanceShare =
    netFundingUsdc / Math.max(Math.abs(realizedPnlAllUsdc) + Math.abs(netFundingUsdc), 1);

  const rtWins = completeRts.filter((rt) => rt.realizedPnlUsdc > 0);
  const rtLosses = completeRts.filter((rt) => rt.realizedPnlUsdc < 0);
  const realizedGrossWinUsdc = rtWins.reduce((s, rt) => s + rt.realizedPnlUsdc, 0);
  const realizedGrossLossUsdc = rtLosses.reduce((s, rt) => s + Math.abs(rt.realizedPnlUsdc), 0);
  const rtWinRate = completeRts.length > 0 ? rtWins.length / completeRts.length : null;
  const realizedProfitFactor =
    completeRts.length === 0
      ? null
      : realizedGrossLossUsdc > EPS
        ? Math.min(99.9, realizedGrossWinUsdc / realizedGrossLossUsdc)
        : realizedGrossWinUsdc > 0
          ? 99.9
          : 0;
  const payoffRatio =
    rtWins.length > 0 && rtLosses.length > 0
      ? Math.min(
          99.9,
          realizedGrossWinUsdc / rtWins.length / (realizedGrossLossUsdc / rtLosses.length),
        )
      : realizedGrossLossUsdc <= EPS && rtWins.length > 0
        ? 99.9
        : null;

  let maxSingleWinUsdc = 0;
  let maxSingleWinIdx = -1;
  completeRts.forEach((rt, idx) => {
    if (rt.realizedPnlUsdc > maxSingleWinUsdc) {
      maxSingleWinUsdc = rt.realizedPnlUsdc;
      maxSingleWinIdx = idx;
    }
  });
  const top1ProfitShare =
    realizedGrossWinUsdc > EPS ? maxSingleWinUsdc / realizedGrossWinUsdc : 0;

  let exTop1NetCopyPnlRawUsdc = 0;
  let exTop1NetCopyPnlAllInUsdc = 0;
  let exTop1RawBpsSum = 0;
  let exTop1Count = 0;
  rtBreakdowns.forEach((b, idx) => {
    if (idx === maxSingleWinIdx) return;
    exTop1NetCopyPnlRawUsdc += (b.refNotionalUsdc * b.netRaw15sBps) / 10_000;
    exTop1NetCopyPnlAllInUsdc += (b.refNotionalUsdc * b.netAllIn15sBps) / 10_000;
    exTop1RawBpsSum += b.netRaw15sBps;
    exTop1Count += 1;
  });
  const exTop1EqNetRawBps = exTop1Count > 0 ? exTop1RawBpsSum / exTop1Count : 0;

  // 8. 含浮亏真实最大回撤（C2：零前视分段 Fill-Implied MtM + 未平仓 MtM + TWR 充提剥离）
  const openRtMaeList: number[] = [];
  let openMtmLossPctSum = 0;
  let openNtlTotal = 0;
  let openWeightedLossNum = 0;
  let maxSingleOpenLossPct = 0;
  for (const ort of openRts) {
    const c1h = resolveCoinMapValue(ort.coin, candles1h);
    const c15m = resolveCoinMapValue(ort.coin, candles15m);
    const mtm = computeHybridRoundTripMtM(ort, c1h, c15m, asOfMs);
    if (mtm.maePct !== null) openRtMaeList.push(mtm.maePct);
    const openNtl = Math.max(ort.entryNotionalUsdc, 0);
    openNtlTotal += openNtl;
    if (ort.avgEntryPx !== null && ort.avgEntryPx > 0 && c1h && c1h.length > 0) {
      const latestIdx = findLastClosedCandleIndex(c1h, asOfMs);
      if (latestIdx >= 0) {
        const markPx = c1h[latestIdx]!.close;
        const sgn = ort.direction === 'long' ? 1 : -1;
        const uPct = (sgn * (markPx - ort.avgEntryPx)) / ort.avgEntryPx;
        if (uPct < 0) {
          const lossPct = -uPct;
          openMtmLossPctSum += lossPct;
          openWeightedLossNum += openNtl * lossPct;
          if (lossPct > maxSingleOpenLossPct) maxSingleOpenLossPct = lossPct;
        }
      }
    }
  }
  const effectiveOpenMtmLossPct = ac.useWeightedOpenMtmLoss
    ? Math.max(
        openNtlTotal > EPS ? openWeightedLossNum / openNtlTotal : 0,
        maxSingleOpenLossPct * 0.5,
      )
    : openMtmLossPctSum;

  const allMaePcts = [
    ...rtBreakdowns.map((b) => b.maePct).filter((v): v is number => v !== null),
    ...openRtMaeList,
  ];
  const medianRtMaePct = median(allMaePcts);

  // 标准化跟单 3x 等效口径 Fill-Implied MtM 资金曲线（单笔默认 1.0x 名义等效 = 33.3% 保证金 × 3x；若真实单笔相对有效净值更高则按真实倍数封顶 3.0x）
  const sortedBreakdowns = [...rtBreakdowns].sort(
    (a, b) => a.closeTimeMs - b.closeTimeMs || a.openTimeMs - b.openTimeMs,
  );
  let simEquity = 1.0;
  let simPeak = 1.0;
  let fillImpliedMtmMdd = 0;
  for (const b of sortedBreakdowns) {
    const realLevScale =
      equityGuard.effectiveAccountValueUsd > 1_000
        ? clamp(b.refNotionalUsdc / equityGuard.effectiveAccountValueUsd, 1.0, 3.0)
        : 1.0;
    const intraDd = b.maePct !== null ? clamp(b.maePct * realLevScale, 0, 0.99) : 0;
    const trough = simEquity * (1 - intraDd);
    if (simPeak > EPS) {
      const ddIntra = (simPeak - trough) / simPeak;
      if (ddIntra > fillImpliedMtmMdd) fillImpliedMtmMdd = ddIntra;
    }
    const netRet = clamp((b.netAllIn15sBps / 10_000) * realLevScale, -0.95, 5.0);
    simEquity = Math.max(0.01, simEquity * (1 + netRet));
    if (simEquity > simPeak) simPeak = simEquity;
    const ddClose = (simPeak - simEquity) / simPeak;
    if (ddClose > fillImpliedMtmMdd) fillImpliedMtmMdd = ddClose;
  }
  // 叠加窗口终点尚未平仓轮次的未实现浮亏（严格按 asOfMs 已收盘价）
  if (effectiveOpenMtmLossPct > EPS) {
    const openTrough = simEquity * Math.max(0.01, 1 - clamp(effectiveOpenMtmLossPct, 0, 0.99));
    const ddOpen = (simPeak - openTrough) / Math.max(simPeak, EPS);
    if (ddOpen > fillImpliedMtmMdd) fillImpliedMtmMdd = ddOpen;
  }
  const twrMaxDrawdown = computeTwrMaxDrawdown(windowSnapshots, ledgerUpdates, {
    traderAddress: input.address,
    usePreciseDirection: ac.usePreciseLedgerDirectionTwr,
  });
  const currentAccountFloatingDd =
    equityGuard.hasSnapshot && equityGuard.accountUnrealizedPnlRatio < 0
      ? Math.abs(equityGuard.accountUnrealizedPnlRatio)
      : 0;
  const mtmMaxDrawdown = clamp(
    Math.max(fillImpliedMtmMdd, twrMaxDrawdown ?? 0, currentAccountFloatingDd),
    0,
    1,
  );

  // 9. 马丁加仓统计（原生 ATR 口径 + v3 真实价格浮亏 u <= -1.5% 口径）
  const nonPreExistingRts = [...completeRts, ...openRts];
  const totalAdds = nonPreExistingRts.reduce((s, rt) => s + rt.addCount, 0);
  const martingaleAdds = nonPreExistingRts.reduce((s, rt) => s + rt.martingaleAddCount, 0);
  const martingaleAddRatio = totalAdds > 0 ? martingaleAdds / totalAdds : 0;
  const deepEscalationRtCount = completeRts.filter((rt) => rt.deepEscalationMartingale).length;
  const deepEscalationRtRatio =
    completeRts.length > 0 ? deepEscalationRtCount / completeRts.length : 0;

  // [koi-exp-3] 真实价格浮亏马丁统计（修复 BTC 低 ATR 正常分批误杀）
  let realLossTotalAdds = 0;
  let realLossMartingaleAdds = 0;
  for (const rt of nonPreExistingRts) {
    realLossTotalAdds += rt.addCount;
    for (const lev of rt.logicalEvents) {
      if (
        lev.kind === 'add' &&
        lev.firstFillMs - rt.openTimeMs >= 60_000 &&
        lev.unrealizedPnlAtEventPct !== null &&
        lev.unrealizedPnlAtEventPct <= ac.realLossMartingaleThreshold
      ) {
        realLossMartingaleAdds += 1;
      }
    }
  }
  const realLossMartingaleAddRatio =
    realLossTotalAdds > 0 ? realLossMartingaleAdds / realLossTotalAdds : 0;
  const effectiveMartingaleRatio = ac.useRealLossMartingaleGate
    ? realLossMartingaleAddRatio
    : martingaleAddRatio;

  // [koi-exp-3] 无快照 Fill-Implied 多空镜像对冲 / Delta-Neutral 扫描线（严格 [windowStartMs, asOfMs)）
  const hedgeEvents: Array<{ t: number; dl: number; ds: number; dOpen: number }> = [];
  for (const rt of roundTrips) {
    const start = Math.max(windowStartMs, rt.openTimeMs);
    const end = rt.closed ? Math.min(asOfMs, rt.closeTimeMs) : asOfMs;
    if (end <= start) continue;
    const ntl = Math.max(rt.entryNotionalUsdc, rt.exitNotionalUsdc);
    if (ntl <= EPS) continue;
    if (rt.direction === 'long') {
      hedgeEvents.push({ t: start, dl: ntl, ds: 0, dOpen: 1 });
      hedgeEvents.push({ t: end, dl: -ntl, ds: 0, dOpen: -1 });
    } else {
      hedgeEvents.push({ t: start, dl: 0, ds: ntl, dOpen: 1 });
      hedgeEvents.push({ t: end, dl: 0, ds: -ntl, dOpen: -1 });
    }
  }
  hedgeEvents.sort((a, b) => a.t - b.t);
  let curLongNtl = 0;
  let curShortNtl = 0;
  let curOpenCnt = 0;
  let totalHoldWindowMs = 0;
  let bothSideHoldMs = 0;
  let deltaNeutralHoldMs = 0;
  for (let i = 0; i < hedgeEvents.length; i += 1) {
    const ev = hedgeEvents[i]!;
    if (i > 0) {
      const dt = ev.t - hedgeEvents[i - 1]!.t;
      if (dt > 0 && curOpenCnt > 0) {
        const l = Math.max(0, curLongNtl);
        const s = Math.max(0, curShortNtl);
        const gross = l + s;
        if (gross > EPS) {
          totalHoldWindowMs += dt;
          if (l > EPS && s > EPS) {
            bothSideHoldMs += dt;
            if (Math.abs(l - s) / gross <= 0.3) {
              deltaNeutralHoldMs += dt;
            }
          }
        }
      }
    }
    curLongNtl += ev.dl;
    curShortNtl += ev.ds;
    curOpenCnt += ev.dOpen;
  }
  const fillImpliedBothSideRatio =
    totalHoldWindowMs > 0 ? bothSideHoldMs / totalHoldWindowMs : 0;
  const fillImpliedDeltaNeutralRatio =
    totalHoldWindowMs > 0 ? deltaNeutralHoldMs / totalHoldWindowMs : 0;

  // [koi-exp-9] 止损尾损断裂红线指标（p90LossBps / max(p50LossBps, 25)）
  const lossAbsBpsSorted = completeRts
    .filter((rt) => rt.grossReturnBps < 0)
    .map((rt) => -rt.grossReturnBps)
    .sort((a, b) => a - b);
  const p50LossBps = sortedQuantile(lossAbsBpsSorted, 0.5);
  const p90LossBps = sortedQuantile(lossAbsBpsSorted, 0.9);
  const tailLossRatio =
    lossAbsBpsSorted.length >= 2 ? p90LossBps / Math.max(p50LossBps, 25) : 1.0;

  // [koi-exp-2] True SL-8% 截断跟单视角 + PIT 影子 8% 止损回撤曲线（按 12% 单仓名义权重 = 4% 保证金 × 3x）
  const shadowPositionWeight = 0.12;
  let sl8TriggerCount = 0;
  let reboundIllusionCount = 0;
  let trueSl8EqSum = 0;
  let trueSl8NtlSum = 0;
  let trueSl8NtlNum = 0;
  let trueSl8PosSum = 0;
  let trueSl8NegSum = 0;
  let trueSl8DownsideSqSum = 0;
  let shadowEq = 1.0;
  let shadowPeak = 1.0;
  let shadowMaxDd = 0;
  let shadowDdSqSum = 0;
  for (const b of sortedBreakdowns) {
    const mae = b.maePct ?? 0;
    const hitSl = b.maePct !== null && b.maePct >= trueSlPct;
    if (hitSl) sl8TriggerCount += 1;
    if (b.reboundIllusion) reboundIllusionCount += 1;
    const retBps = b.trueSl8Net15sBps ?? b.netAllIn15sBps;
    trueSl8EqSum += retBps;
    trueSl8NtlSum += b.refNotionalUsdc;
    trueSl8NtlNum += b.refNotionalUsdc * retBps;
    if (retBps > 0) trueSl8PosSum += retBps;
    else if (retBps < 0) {
      trueSl8NegSum += -retBps;
      trueSl8DownsideSqSum += retBps * retBps;
    }
    const cappedMae = Math.min(mae, trueSlPct);
    const intraEq = shadowEq * (1 - cappedMae * shadowPositionWeight);
    const ddIntra = shadowPeak > EPS ? (shadowPeak - intraEq) / shadowPeak : 0;
    if (ddIntra > shadowMaxDd) shadowMaxDd = ddIntra;
    const tradePortRet = clamp((retBps / 10_000) * shadowPositionWeight, -0.5, 2.0);
    shadowEq = Math.max(0.01, shadowEq * (1 + tradePortRet));
    if (shadowEq > shadowPeak) shadowPeak = shadowEq;
    const ddClose = shadowPeak > EPS ? (shadowPeak - shadowEq) / shadowPeak : 0;
    if (ddClose > shadowMaxDd) shadowMaxDd = ddClose;
    shadowDdSqSum += ddClose * ddClose;
  }
  const rtCnt = sortedBreakdowns.length;
  const trueSl8EqBps = rtCnt > 0 ? trueSl8EqSum / rtCnt : 0;
  const trueSl8NtlBps = trueSl8NtlSum > EPS ? trueSl8NtlNum / trueSl8NtlSum : trueSl8EqBps;
  const trueSl8ConservativeBps = Math.min(trueSl8EqBps, trueSl8NtlBps);
  const trueSl8CopyPf = rtCnt > 0 ? trueSl8PosSum / Math.max(trueSl8NegSum, 1) : 0;
  const sl8TriggerRate = rtCnt > 0 ? sl8TriggerCount / rtCnt : 0;
  const shadowSl8ReturnPct = (shadowEq - 1) * 100;
  const shadowSl8MddPct = shadowMaxDd * 100;
  const shadowSl8UlcerIndex = rtCnt > 0 ? Math.sqrt(shadowDdSqSum / rtCnt) * 100 : 0;
  const tradesPerYear = (rtCnt / Math.max(spanDays, 14)) * 365;
  const trueSl8DownsideDev = rtCnt > 0 ? Math.sqrt(trueSl8DownsideSqSum / rtCnt) : 0;
  const shadowSl8Sortino =
    trueSl8DownsideDev > 1e-6
      ? (trueSl8EqBps / trueSl8DownsideDev) * Math.sqrt(tradesPerYear)
      : trueSl8EqBps > 0
        ? 20
        : 0;
  const shadowSl8Calmar =
    ((shadowEq - 1) * (365 / Math.max(spanDays, 14))) / Math.max(shadowMaxDd, 0.01);

  // [koi-exp-4] 微结构 60s 强延迟、PIT 高流动占比与真实轮次日耗 rtDailyFrictionBurnBps
  const pitAllIn60sEqBps = rtCnt > 0 ? eqAll60Sum / rtCnt : 0;
  const pitAllIn60sNtlBps = totalRtNotional > EPS ? ntlAll60Num / totalRtNotional : pitAllIn60sEqBps;
  const pitAllIn60sBps = Math.min(pitAllIn60sEqBps, pitAllIn60sNtlBps);
  const ret60vs15 =
    allIn15sAgg.conservative > EPS ? pitAllIn60sBps / allIn15sAgg.conservative : 0;
  const slcEq15 = rtCnt > 0 ? eqSlc15Sum / rtCnt : 0;
  const slcEq60 = rtCnt > 0 ? eqSlc60Sum / rtCnt : 0;
  const slcRet60 = slcEq15 > EPS ? clamp(slcEq60 / slcEq15, 0, 1) : 0;
  const effectiveRet60 = pitAllIn60sBps > 0 ? Math.max(ret60vs15, slcRet60) : 0;
  const pitHighLiqShare = totalRtNotional > EPS ? pitHighLiqNtlSum / totalRtNotional : 0;
  const majorShare = totalRtNotional > EPS ? majorNtlSum / totalRtNotional : 0;
  const hip3Share = totalRtNotional > EPS ? hip3NtlSum / totalRtNotional : 0;
  const avgCost30sBps = totalRtNotional > EPS ? cost30sWeightedNum / totalRtNotional : 0;
  const firstRtOpenMs =
    rtBreakdowns.length > 0 ? Math.min(...rtBreakdowns.map((b) => b.openTimeMs)) : asOfMs;
  const rtSpanDays = Math.max(7, (asOfMs - firstRtOpenMs) / DAY_MS);
  const rtsPerDay = rtCnt > 0 ? rtCnt / rtSpanDays : 0;
  const rtDailyFrictionBurnBps = rtsPerDay * avgCost30sBps;

  // 10. 确定性 PIT 6 枚举风格分类
  const styleDiagnostics = classifyKoiStylePit({
    completeRoundTrips: completeRts,
    candles1hByCoin: candles1h,
    candles4hByCoin: candles4h,
    asOfMs,
    config: ruleset.styleClassifier,
  });
  const medianHoldMinutes = median(completeRts.map((r) => r.holdMinutes));

  // 11. 执行四大硬核反作弊检测器（A / B / C / D）与软告警扣分
  interface HardRejectItem {
    category: Exclude<AntiCheatStatus, 'pending' | 'passed'>;
    code: string;
  }
  const hardRejects: HardRejectItem[] = [];
  const softWarnings: string[] = [];
  let softPenaltyTotal = 0;

  // --- 检测器 A：对冲 / 期现 / 资金费套利 ---
  // A1 站内期现套利
  if (
    equityGuard.hasSnapshot &&
    equityGuard.spotPerpHedgeRatio !== null &&
    equityGuard.spotPerpHedgeRatio >= ac.spotPerpHedgeRatioMin &&
    (equityGuard.perpShortNotionalUsd >= ac.spotPerpShortNotionalMinUsd ||
      equityGuard.totalNtlPosUsd >= ac.spotPerpShortNotionalMinUsd)
  ) {
    hardRejects.push({
      category: 'rejected_arb_hedge',
      code: `A1_spot_perp_hedge:${(equityGuard.spotPerpHedgeRatio * 100).toFixed(1)}%`,
    });
  }

  // A2 永续多空镜像 Delta-Neutral
  const qualifiedDeltaSnaps = windowSnapshots
    .map((s) => computeAccountEquityGuard(s))
    .filter(
      (g) =>
        g.totalNtlPosUsd >= ac.perpDeltaMinNotionalUsd &&
        g.openPositionsCount >= ac.perpDeltaMinPositionsMultiSnap &&
        g.perpNetDeltaRatio !== null,
    );
  if (qualifiedDeltaSnaps.length >= 2) {
    const lowDeltaCount = qualifiedDeltaSnaps.filter(
      (g) => g.perpNetDeltaRatio! <= ac.perpNetDeltaMax,
    ).length;
    const share = lowDeltaCount / qualifiedDeltaSnaps.length;
    if (share >= ac.perpDeltaBreachShareMin) {
      hardRejects.push({
        category: 'rejected_arb_hedge',
        code: `A2_perp_delta_neutral:${(share * 100).toFixed(0)}%_snaps`,
      });
    }
  } else if (
    equityGuard.hasSnapshot &&
    equityGuard.totalNtlPosUsd >= ac.perpDeltaMinNotionalUsd &&
    equityGuard.openPositionsCount >= ac.perpDeltaMinPositionsSingleSnap &&
    equityGuard.perpNetDeltaRatio !== null &&
    equityGuard.perpNetDeltaRatio <= ac.perpNetDeltaMax
  ) {
    hardRejects.push({
      category: 'rejected_arb_hedge',
      code: `A2_perp_delta_neutral:delta=${equityGuard.perpNetDeltaRatio.toFixed(3)}_pos=${equityGuard.openPositionsCount}`,
    });
  }

  // A3 资金费率收益主导比
  if (
    netFundingUsdc > ac.fundingDominanceMinNetUsd &&
    fundingDominanceShare >= ac.fundingDominanceShareMin &&
    realizedPnlAllUsdc <= netFundingUsdc
  ) {
    hardRejects.push({
      category: 'rejected_arb_hedge',
      code: `A3_funding_dominant:share=${(fundingDominanceShare * 100).toFixed(1)}%_fund=$${netFundingUsdc.toFixed(0)}`,
    });
  }

  // A4 极低换手长期锁仓收费
  const avgOpenNtlUsd =
    windowSnapshots.length > 0
      ? windowSnapshots.reduce((s, x) => s + Math.max(0, x.totalNtlPos), 0) / windowSnapshots.length
      : equityGuard.totalNtlPosUsd;
  const turnover30d = avgOpenNtlUsd > EPS ? volume30dUsdc / avgOpenNtlUsd : Number.POSITIVE_INFINITY;
  if (
    netFundingUsdc > ac.lowTurnoverFundingMinNetUsd &&
    completeRts.length < ac.lowTurnoverMaxCompleteRts &&
    turnover30d < ac.lowTurnover30dMax
  ) {
    hardRejects.push({
      category: 'rejected_arb_hedge',
      code: `A4_low_turnover_funding_lock:rt=${completeRts.length}_turn=${turnover30d.toFixed(2)}`,
    });
  }

  // 跨平台隐蔽对冲间接行为指纹（4 项侧面指纹）
  let crossVenueSignals = 0;
  const longRtNtl = nonPreExistingRts
    .filter((r) => r.direction === 'long')
    .reduce((s, r) => s + r.entryNotionalUsdc, 0);
  const shortRtNtl = nonPreExistingRts
    .filter((r) => r.direction === 'short')
    .reduce((s, r) => s + r.entryNotionalUsdc, 0);
  const uniDirShare =
    longRtNtl + shortRtNtl > EPS
      ? Math.max(longRtNtl, shortRtNtl) / (longRtNtl + shortRtNtl)
      : 0;
  if (
    uniDirShare >= ac.crossVenueUniDirShareMin &&
    medianHoldMinutes >= ac.crossVenueMedHoldDaysMin * 24 * 60
  ) {
    crossVenueSignals += 1;
  }
  const depositCount = ledgerUpdates.filter((u) => u.deltaType === 'deposit').length;
  if (mtmMaxDrawdown >= 0.2 && depositCount >= 3) {
    crossVenueSignals += 1;
  }
  if (netFundingUsdc > 200 && realizedPnlAllUsdc <= 0) {
    crossVenueSignals += 1;
  }
  if (
    makerNotionalRatio >= ac.crossVenueMakerRatioMin ||
    twapNotionalRatio >= ac.crossVenueTwapRatioMin
  ) {
    crossVenueSignals += 1;
  }
  if (crossVenueSignals >= ac.crossVenueHardMinSignals && allIn15sAgg.conservative <= 0) {
    hardRejects.push({
      category: 'rejected_arb_hedge',
      code: `A5_suspected_cross_venue_hedge:signals=${crossVenueSignals}`,
    });
  } else if (crossVenueSignals >= ac.crossVenueSoftMinSignals) {
    softWarnings.push(`suspected_cross_venue_hedge(${crossVenueSignals}/4)`);
    softPenaltyTotal += ac.crossVenueSoftPenalty;
  }

  // A6 [koi-exp-3] 无快照 Fill-Implied 多空镜像对冲零容忍
  if (ac.enableFillImpliedHedgeGuard) {
    if (fillImpliedDeltaNeutralRatio > ac.maxFillImpliedDeltaNeutralRatio) {
      hardRejects.push({
        category: 'rejected_arb_hedge',
        code: `A6_fill_implied_delta_neutral:${(fillImpliedDeltaNeutralRatio * 100).toFixed(1)}%`,
      });
    }
    if (fillImpliedBothSideRatio > ac.maxFillImpliedBothSideRatio) {
      hardRejects.push({
        category: 'rejected_arb_hedge',
        code: `A6_fill_implied_both_side_hedge:${(fillImpliedBothSideRatio * 100).toFixed(1)}%`,
      });
    }
  }

  // --- 检测器 B：做市 / 高频 / 微利机器人 ---
  if (rebateRatio >= ac.rebateRatioMin) {
    hardRejects.push({
      category: 'rejected_mm',
      code: `B1_negative_fee_rebate:${(rebateRatio * 100).toFixed(1)}%`,
    });
  }
  if (makerNotionalRatio >= ac.makerHftRatioMin && opsPerDay >= ac.makerHftOpsPerDayMin) {
    hardRejects.push({
      category: 'rejected_mm',
      code: `B2_high_freq_maker:maker=${(makerNotionalRatio * 100).toFixed(1)}%_ops=${opsPerDay.toFixed(1)}/d`,
    });
  }
  const truncatedWithin30d =
    fills30dCount >= ac.fills30dTruncatedCap ||
    (Boolean(input.fillsTruncated) && fillsSpanDays <= 35);
  if (opsPerDay > ac.maxOpsPerDay || truncatedWithin30d) {
    hardRejects.push({
      category: 'rejected_mm',
      code: `B3_hft_ops_or_10k_cap:ops=${opsPerDay.toFixed(1)}/d_30dFills=${fills30dCount}`,
    });
  }
  if (completeRts.length >= ac.minRtsForHoldCheck && medianHoldMinutes < ac.minMedianHoldMinutes) {
    hardRejects.push({
      category: 'rejected_mm',
      code: `B4_scalper_short_hold:medHold=${medianHoldMinutes.toFixed(1)}m`,
    });
  }
  if (
    completeRts.length >= ac.b5MinCompleteRts &&
    grossAgg.ntl < b5DynamicFloorBps &&
    grossAgg.eq < b5DynamicFloorBps
  ) {
    hardRejects.push({
      category: 'rejected_mm',
      code: `B5_thin_gross_below_dynamic_floor:grossEq=${grossAgg.eq.toFixed(1)}bps_grossNtl=${grossAgg.ntl.toFixed(1)}bps_floor=${b5DynamicFloorBps.toFixed(1)}bps`,
    });
  }
  if (
    equityGuard.hasSnapshot &&
    equityGuard.openPositionsCount >= ac.quoteMatrixOpenPositionsMin &&
    makerNotionalRatio >= ac.quoteMatrixMakerRatioMin
  ) {
    hardRejects.push({
      category: 'rejected_mm',
      code: `B6_quote_inventory_matrix:pos=${equityGuard.openPositionsCount}_maker=${(makerNotionalRatio * 100).toFixed(1)}%`,
    });
  }
  // B7 [koi-exp-4] 真实轮次日摩擦消耗与轮次换手率红线（区分大资金分批慢拆单 vs 高频开平仓磨损）
  if (ac.enableMicrostructureResilienceGate) {
    if (rtDailyFrictionBurnBps > ac.maxRtDailyFrictionBurnBps) {
      hardRejects.push({
        category: 'rejected_mm',
        code: `B7_rt_daily_friction_burn_high:${rtDailyFrictionBurnBps.toFixed(1)}bps/d`,
      });
    }
    if (rtsPerDay > ac.maxRtsPerDay) {
      hardRejects.push({
        category: 'rejected_mm',
        code: `B7_rts_per_day_high:${rtsPerDay.toFixed(2)}/d`,
      });
    }
  }

  // --- 检测器 C：扛单浮亏 / 爆仓 / 马丁炸弹 ---
  // C1 三道防洗白未实现浮亏护栏
  if (equityGuard.hasSnapshot) {
    if (equityGuard.accountUnrealizedPnlRatio <= ac.maxAccountUnrealizedLossRatio) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C1_account_floating_loss:${(equityGuard.accountUnrealizedPnlRatio * 100).toFixed(1)}%`,
      });
    }
    if (
      equityGuard.perpUnrealizedPnlRatio <= ac.maxPerpUnrealizedLossRatio &&
      Math.abs(equityGuard.totalUnrealizedPnlUsd) >= ac.perpUnrealizedLossMinUsd
    ) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C1_perp_margin_floating_loss:${(equityGuard.perpUnrealizedPnlRatio * 100).toFixed(1)}%_uPnL=$${equityGuard.totalUnrealizedPnlUsd.toFixed(0)}`,
      });
    }
    if (
      equityGuard.worstPositionPricePnlRatio !== null &&
      equityGuard.worstPositionPricePnlRatio <= ac.maxSinglePositionPriceLossRatio
    ) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C1_single_position_price_loss:${(equityGuard.worstPositionPricePnlRatio * 100).toFixed(1)}%`,
      });
    }
    if (
      rtWinRate !== null &&
      rtWinRate >= ac.fakeWinRateThreshold &&
      equityGuard.totalUnrealizedPnlUsd < 0 &&
      realizedGrossWinUsdc > EPS &&
      Math.abs(equityGuard.totalUnrealizedPnlUsd) >=
        ac.fakeWinRateUnrealizedToGrossWinRatio * realizedGrossWinUsdc
    ) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C1_fake_high_winrate_scissors:wr=${(rtWinRate * 100).toFixed(1)}%_uPnL=$${equityGuard.totalUnrealizedPnlUsd.toFixed(0)}`,
      });
    }
  }

  // C2 含浮亏真实最大回撤与中位 MAE
  if (mtmMaxDrawdown > ac.maxMtmDrawdown) {
    hardRejects.push({
      category: 'rejected_floating_loss',
      code: `C2_mtm_max_drawdown:${(mtmMaxDrawdown * 100).toFixed(1)}%`,
    });
  }
  if (allMaePcts.length >= 3 && medianRtMaePct > ac.maxMedianRtMaePct) {
    hardRejects.push({
      category: 'rejected_floating_loss',
      code: `C2_median_rt_mae_exceeded:${(medianRtMaePct * 100).toFixed(1)}%`,
    });
  }

  // C3 同口径马丁加仓检测（v3 启用真实价格浮亏 u <= -1.5% <= 12% 修复 BTC 低 ATR 误杀 + 深跌倍投 < 5%）
  if (ac.useRealLossMartingaleGate) {
    if (
      realLossTotalAdds >= ac.realLossMartingaleMinAdds &&
      realLossMartingaleAddRatio > ac.realLossMartingaleMaxRatio
    ) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C3_real_loss_martingale_ratio:${(realLossMartingaleAddRatio * 100).toFixed(1)}%(${realLossMartingaleAdds}/${realLossTotalAdds})`,
      });
    } else if (
      completeRts.length > 0 &&
      deepEscalationRtRatio >= ac.deepEscalationRtRatioHardReject
    ) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C3_deep_escalation_martingale:${(deepEscalationRtRatio * 100).toFixed(1)}%`,
      });
    } else if (realLossTotalAdds >= 2 && realLossMartingaleAddRatio >= 0.05) {
      const ratioRange = Math.max(ac.realLossMartingaleMaxRatio - 0.05, 0.04);
      const penalty =
        clamp((realLossMartingaleAddRatio - 0.05) / ratioRange, 0, 1) *
        (ac.martingaleSoftMaxPenalty * 0.5);
      softPenaltyTotal += penalty;
      softWarnings.push(
        `real_loss_averaging_down(${(realLossMartingaleAddRatio * 100).toFixed(1)}%,-${penalty.toFixed(1)}pts)`,
      );
    }
  } else if (
    totalAdds >= ac.martingaleMinTotalAdds &&
    martingaleAddRatio >= ac.martingaleAddRatioHardReject
  ) {
    hardRejects.push({
      category: 'rejected_floating_loss',
      code: `C3_martingale_add_ratio:${(martingaleAddRatio * 100).toFixed(1)}%(${martingaleAdds}/${totalAdds})`,
    });
  } else if (
    completeRts.length > 0 &&
    deepEscalationRtRatio >= ac.deepEscalationRtRatioHardReject
  ) {
    hardRejects.push({
      category: 'rejected_floating_loss',
      code: `C3_deep_escalation_martingale:${(deepEscalationRtRatio * 100).toFixed(1)}%`,
    });
  } else if (totalAdds >= 2 && martingaleAddRatio >= ac.martingaleSoftRatioStart) {
    const ratioRange = Math.max(ac.martingaleAddRatioHardReject - ac.martingaleSoftRatioStart, 0.05);
    const penalty =
      clamp((martingaleAddRatio - ac.martingaleSoftRatioStart) / ratioRange, 0, 1) *
      ac.martingaleSoftMaxPenalty;
    softPenaltyTotal += penalty;
    softWarnings.push(
      `moderate_averaging_down(${(martingaleAddRatio * 100).toFixed(1)}%,-${penalty.toFixed(1)}pts)`,
    );
  }

  // C4 自身强平硬红线（绝不误判对手方爆仓；v3 开启全历史零自身强平防出窗洗白）
  if (selfLiquidationCount > ac.maxSelfLiquidationCount) {
    hardRejects.push({
      category: 'rejected_floating_loss',
      code: `C4_self_liquidation:fills=${selfLiqFillCount}_ledger=${selfLiqLedgerCount}`,
    });
  } else if (ac.zeroSelfLiqAllObservedHistory && allHistorySelfLiqCount > ac.maxSelfLiquidationCount) {
    hardRejects.push({
      category: 'rejected_floating_loss',
      code: `C4_all_history_self_liquidation:${allHistorySelfLiqCount}`,
    });
  }

  // C5 [koi-exp-9] 止损尾损断裂红线（封杀选择性撤止损死扛大单；需同时满足绝对大尾损门槛，避免误杀平时极快小损自律交易者）
  if (
    ac.maxTailLossRatio > 0 &&
    lossAbsBpsSorted.length >= 3 &&
    p90LossBps >= ac.tailLossMinP90Bps &&
    tailLossRatio > ac.maxTailLossRatio
  ) {
    hardRejects.push({
      category: 'rejected_floating_loss',
      code: `C5_tail_loss_breakdown:${tailLossRatio.toFixed(2)}x(p90=${p90LossBps.toFixed(0)}/p50=${p50LossBps.toFixed(0)})`,
    });
  }

  // C6 [koi-exp-2] True SL-8% 零扛单反弹幻觉 + PIT 影子 8% 止损回撤护栏
  if (ac.enableTrueSl8Gate && rtCnt > 0) {
    if (reboundIllusionCount > ac.maxReboundIllusionCount) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C6_true_sl8_rebound_illusion:cnt=${reboundIllusionCount}`,
      });
    }
    if (shadowSl8MddPct > ac.maxShadowSl8MddPct) {
      hardRejects.push({
        category: 'rejected_floating_loss',
        code: `C6_shadow_sl8_mdd_exceeded:${shadowSl8MddPct.toFixed(1)}%`,
      });
    }
  }

  // --- 检测器 D：活跃度 / 样本量 / 运气暴击 / 资金体量 / K 线覆盖率 ---
  const observedHistorySpanDays =
    firstFillTimeMs !== null && lastFillTimeMs !== null
      ? Math.max(0, (lastFillTimeMs - firstFillTimeMs) / DAY_MS)
      : 0;
  const isShortWindow = windowDays <= ac.shortWindowMaxDays;
  const isLowFreqSwingProfile =
    completeRts.length >= 3 && medianHoldMinutes >= ac.lowFreqHoldMinutesThreshold;

  // D3 近期活跃硬门槛（24h+ 超低频大波段按规则集允许更长耐心空仓/持仓静默期）
  const idleDays = lastFillTimeMs !== null ? (asOfMs - lastFillTimeMs) / DAY_MS : Number.POSITIVE_INFINITY;
  const effectiveMaxIdleDays =
    isLowFreqSwingProfile && ac.lowFreqMaxIdleDays > ac.maxIdleDays
      ? ac.lowFreqMaxIdleDays
      : ac.maxIdleDays;
  const effectiveMinRecentOps7d =
    isLowFreqSwingProfile && ac.lowFreqMaxIdleDays > ac.maxIdleDays
      ? ac.lowFreqMinRecentOps7d
      : ac.minRecentOps7d;
  if (
    lastFillTimeMs === null ||
    idleDays > effectiveMaxIdleDays ||
    recentOps7d < effectiveMinRecentOps7d
  ) {
    hardRejects.push({
      category: 'rejected_inactive',
      code:
        lastFillTimeMs === null
          ? 'D3_inactive:no_perp_fills'
          : `D3_inactive:idle=${idleDays.toFixed(1)}d_ops7d=${recentOps7d}`,
    });
  }

  // D1 最低历史观察跨度（防两周暴冲高频新号）+ 最低闭环样本与活跃天数
  const minHistorySpanDays = isShortWindow
    ? ac.minHistorySpanDaysShort
    : ac.minHistorySpanDaysLong;
  if (minHistorySpanDays > 0 && observedHistorySpanDays < minHistorySpanDays) {
    hardRejects.push({
      category: 'rejected_lucky_sparse',
      code: `D1_short_history_span:${observedHistorySpanDays.toFixed(1)}d/${minHistorySpanDays}d`,
    });
  }

  const minCompleteRts = isShortWindow
    ? ac.minCompleteRtsShortWindow
    : ac.minCompleteRtsLongWindow;
  const qualifiedLowFreqShortWindow =
    isShortWindow &&
    ac.lowFreqShortWindowMinRts < ac.minCompleteRtsShortWindow &&
    isLowFreqSwingProfile &&
    observedHistorySpanDays >= Math.max(14, minHistorySpanDays) &&
    completeRts.length >= ac.lowFreqShortWindowMinRts &&
    activeDays >= ac.lowFreqShortWindowMinActiveDays &&
    allIn15sAgg.conservative >= ac.lowFreqShortWindowMinAllIn15sBps &&
    exTop1NetCopyPnlAllInUsdc > 0 &&
    effectiveMartingaleRatio <= ac.fatTailMaxMartingaleRatio &&
    selfLiquidationCount === 0;

  if (!qualifiedLowFreqShortWindow && (completeRts.length < minCompleteRts || activeDays < ac.minActiveDays)) {
    hardRejects.push({
      category: 'rejected_lucky_sparse',
      code: `D1_sparse_sample:rts=${completeRts.length}/${minCompleteRts}_activeDays=${activeDays}/${ac.minActiveDays}`,
    });
  }

  // D2 单笔暴击集中度与 Ex-Top1 检验（兼容趋势肥尾高盈亏比保护与大样本固定保证金等权兜底）
  const winAllInRtCount = rtBreakdowns.filter((b) => b.netAllIn15sBps > 0).length;
  if (completeRts.length >= 2 && realizedGrossWinUsdc > EPS) {
    if (completeRts.length < ac.largeSampleCompleteRtMin) {
      if (top1ProfitShare > ac.top1ProfitShareMaxSmallSample) {
        const fatTailRegularPass =
          ac.enableFatTailTrendD2Guard &&
          top1ProfitShare <= ac.fatTailMaxTop1Share &&
          (realizedProfitFactor ?? 0) >= ac.fatTailMinPf &&
          exTop1NetCopyPnlAllInUsdc > 0 &&
          winAllInRtCount >= ac.fatTailMinWinRts &&
          effectiveMartingaleRatio <= ac.fatTailMaxMartingaleRatio &&
          selfLiquidationCount === 0 &&
          medianHoldMinutes >= ac.fatTailMinHoldMinutes;
        const fatTailLongSpanPass =
          ac.enableFatTailTrendD2Guard &&
          ac.fatTailLongSpanMaxTop1Share > ac.fatTailMaxTop1Share &&
          observedHistorySpanDays >= 30 &&
          top1ProfitShare <= ac.fatTailLongSpanMaxTop1Share &&
          (realizedProfitFactor ?? 0) >= 3.0 &&
          exTop1NetCopyPnlAllInUsdc > 0 &&
          winAllInRtCount >= 4 &&
          effectiveMartingaleRatio <= ac.fatTailMaxMartingaleRatio &&
          selfLiquidationCount === 0 &&
          medianHoldMinutes >= ac.lowFreqHoldMinutesThreshold;
        const lowFreqShortWinPass =
          qualifiedLowFreqShortWindow &&
          completeRts.length <= 5 &&
          top1ProfitShare <= 0.8;
        if (!fatTailRegularPass && !fatTailLongSpanPass && !lowFreqShortWinPass) {
          hardRejects.push({
            category: 'rejected_lucky_sparse',
            code: `D2_top1_lucky_hit:${(top1ProfitShare * 100).toFixed(1)}%_rts=${completeRts.length}`,
          });
        }
      }
    } else {
      if (top1ProfitShare > ac.top1ProfitShareMaxLargeSample) {
        hardRejects.push({
          category: 'rejected_lucky_sparse',
          code: `D2_top1_lucky_hit:${(top1ProfitShare * 100).toFixed(1)}%_rts=${completeRts.length}`,
        });
      } else if (ac.requireExTop1PositiveLargeSample && exTop1NetCopyPnlRawUsdc <= 0) {
        const eqFallbackPass =
          ac.enableExTop1EqFallbackLargeSample &&
          top1ProfitShare <= ac.exTop1EqFallbackMaxTop1Share &&
          exTop1EqNetRawBps > 0 &&
          allIn15sAgg.conservative > 0;
        if (eqFallbackPass) {
          softWarnings.push(
            `ex_top1_usd_neg_but_eq_positive(top1=${(top1ProfitShare * 100).toFixed(1)}%,ex1Eq=+${exTop1EqNetRawBps.toFixed(1)}bps)`,
          );
        } else {
          hardRejects.push({
            category: 'rejected_lucky_sparse',
            code: `D2_ex_top1_net_non_positive:exTop1Raw=$${exTop1NetCopyPnlRawUsdc.toFixed(1)}`,
          });
        }
      }
    }
  }

  // D4 有效资金体量门槛（兼容 Unified Account 零双算 + 历史无快照中位名义代理）
  const medianRtEntryNotional = median(completeRts.map((r) => r.entryNotionalUsdc));
  if (equityGuard.hasSnapshot) {
    if (equityGuard.effectiveAccountValueUsd < ac.minEffectiveAccountValueUsd) {
      hardRejects.push({
        category: 'rejected_lucky_sparse',
        code: `D4_low_effective_equity:$${equityGuard.effectiveAccountValueUsd.toFixed(0)}`,
      });
    }
  } else {
    const proxyCap = medianRtEntryNotional / Math.max(ac.fallbackMedianEntryNotionalDivisor, 1);
    if (proxyCap < ac.fallbackMinProxyCapitalUsd) {
      hardRejects.push({
        category: 'rejected_lucky_sparse',
        code: `D4_low_proxy_capital:$${proxyCap.toFixed(0)}`,
      });
    }
  }

  // D5 本地 K 线定价覆盖率硬门槛
  if (candleCoverageRatio < ac.minCandleCoverageHardReject) {
    hardRejects.push({
      category: 'rejected_price_coverage',
      code: `D5_candle_coverage_insufficient:${(candleCoverageRatio * 100).toFixed(1)}%`,
    });
  } else if (candleCoverageRatio < ac.minCandleCoverageForAS) {
    softWarnings.push(
      `candle_coverage_below_as_floor(${(candleCoverageRatio * 100).toFixed(1)}%)`,
    );
  }

  // 确定主反作弊状态（优先级：对冲 > 扛单/强平/马丁 > 做市/高频 > 覆盖率不足 > 休眠 > 稀疏/运气）
  const CATEGORY_PRIORITY: ReadonlyArray<Exclude<AntiCheatStatus, 'pending' | 'passed'>> = [
    'rejected_arb_hedge',
    'rejected_floating_loss',
    'rejected_mm',
    'rejected_price_coverage',
    'rejected_inactive',
    'rejected_lucky_sparse',
  ];
  let antiCheatStatus: AntiCheatStatus = 'passed';
  for (const cat of CATEGORY_PRIORITY) {
    if (hardRejects.some((r) => r.category === cat)) {
      antiCheatStatus = cat;
      break;
    }
  }
  const passedAntiCheat = antiCheatStatus === 'passed';
  const rejectReasons = hardRejects.map((r) => r.code);

  // 12. 五维 Copyability 综合评分（0–100，严格 6.2 节）
  // 估算周度正收益比例
  const weeklyPnl = new Map<number, number>();
  for (const b of sortedBreakdowns) {
    const weekIdx = Math.floor(b.closeTimeMs / (7 * DAY_MS));
    weeklyPnl.set(weekIdx, (weeklyPnl.get(weekIdx) ?? 0) + b.netAllIn15sBps);
  }
  const weeklyPositiveRatio =
    weeklyPnl.size > 0
      ? Array.from(weeklyPnl.values()).filter((v) => v > 0).length / weeklyPnl.size
      : 0;

  // 近期 14 天全摩擦净期望、冷连败与 [koi-exp-8] 快慢双半衰期热手衰退拦截 SlumpGuard
  const recent14dCutoff = asOfMs - 14 * DAY_MS;
  const recent14dRts = sortedBreakdowns.filter((b) => b.closeTimeMs >= recent14dCutoff);
  const recent14dNetAllInBps =
    recent14dRts.length > 0
      ? recent14dRts.reduce((s, b) => s + b.netAllIn15sBps, 0) / recent14dRts.length
      : allIn15sAgg.conservative;
  const recent14dConsBps = (() => {
    if (recent14dRts.length === 0) return null;
    const eq = recent14dRts.reduce((s, b) => s + b.netAllIn15sBps, 0) / recent14dRts.length;
    const nSum = recent14dRts.reduce((s, b) => s + b.refNotionalUsdc, 0);
    const ntl =
      nSum > EPS
        ? recent14dRts.reduce((s, b) => s + b.refNotionalUsdc * b.netAllIn15sBps, 0) / nSum
        : eq;
    return Math.min(eq, ntl);
  })();

  let trailingLosses = 0;
  for (let i = sortedBreakdowns.length - 1; i >= 0; i -= 1) {
    if (sortedBreakdowns[i]!.netAllIn15sBps < 0) trailingLosses += 1;
    else break;
  }
  const coldStreakPenalty = clamp(Math.max(0, trailingLosses - 2) * 0.25, 0, 1);

  const ewMain = computeExpWeightedMetrics(sortedBreakdowns, asOfMs, cp.ewMainHalfLifeDays, false);
  const ewFast = computeExpWeightedMetrics(sortedBreakdowns, asOfMs, cp.ewFastHalfLifeDays, false);
  const ewSlow = computeExpWeightedMetrics(sortedBreakdowns, asOfMs, cp.ewSlowHalfLifeDays, false);
  const essShrinkFactor = cp.enableEssShrinkage
    ? ewMain.ess / (ewMain.ess + Math.max(cp.essShrinkageK, 0.01))
    : 1.0;
  const ewMainAll15ShrunkBps = ewMain.all15Cons * essShrinkFactor;
  const momentumFastMinusSlowBps = ewFast.all15Cons - ewSlow.all15Cons;

  let curCurveEq = 1.0;
  let curCurvePeak = 1.0;
  for (const b of sortedBreakdowns) {
    curCurveEq = Math.max(0.01, curCurveEq * (1 + clamp(b.netAllIn15sBps / 10_000, -0.5, 3.0)));
    if (curCurveEq > curCurvePeak) curCurvePeak = curCurveEq;
  }
  const currentDrawdownPct = curCurvePeak > EPS ? (curCurvePeak - curCurveEq) / curCurvePeak : 0;
  const ddRecoveryRatio = clamp(
    1 - currentDrawdownPct / Math.max(mtmMaxDrawdown, 0.01),
    0,
    1,
  );

  const isDecayingSlump =
    recent14dRts.length >= cp.slumpMinRecent14dRts &&
    recent14dConsBps !== null &&
    recent14dConsBps <= 0 &&
    ewFast.all15Cons <= 0 &&
    momentumFastMinusSlowBps <= 0;
  const isCoolingStreak =
    trailingLosses >= cp.coldStreakMinTrailingLosses &&
    ewFast.all15Cons < ewMain.all15Cons;

  const hotHandState: KoiV3FusionDiagnostics['hotHandState'] = isDecayingSlump
    ? 'decaying_slump'
    : isCoolingStreak
      ? 'cooling_streak'
      : ewMain.all15Cons > 0 && momentumFastMinusSlowBps >= 0
        ? 'hot_steady'
        : 'neutral';

  const hotHandScore =
    100 *
    (0.4 * normLinear(ewMainAll15ShrunkBps, -15, 80) +
      0.25 * normLinear(momentumFastMinusSlowBps, -40, 80) +
      0.2 * ddRecoveryRatio +
      0.15 * clamp(1 - Math.max(0, trailingLosses - 1) * 0.2, 0, 1));

  // 年化等效 Calmar（基于 3x 等效 MtM 回撤；V3 启用 True SL-8% 杜绝扛单反弹幻觉，V2.1/V2.2 保持向后兼容）
  let scoreAll15Bps = allIn15sAgg.conservative;
  let scoreAll30Bps = allIn30sAgg.conservative;
  let scoreCopyPf = copyPfAllIn15s;
  let scoreSimReturn = simEquity - 1.0;

  if (ac.enableTrueSl8Gate && sortedBreakdowns.length > 0) {
    // True SL-8% 真实止损截断视角：绝不把盘中 MAE>=8% 硬扛回来的单子算盈利
    const sl30Agg = aggregateExpectancy((b) =>
      b.trueSl8Net15sBps !== undefined
        ? b.trueSl8Net15sBps - Math.max(0, b.delay30sBps - b.delay15sBps)
        : b.netAllIn30sBps,
    );
    const ewAlpha = clamp(cp.ewBlendAlpha, 0, 1);
    const ewTrue = computeExpWeightedMetrics(sortedBreakdowns, asOfMs, cp.ewMainHalfLifeDays, true);
    const ewTrue15Shrunk = ewTrue.all15Cons * essShrinkFactor;
    const ewTrue30Shrunk = ewTrue.all30Cons * essShrinkFactor;
    scoreAll15Bps =
      ewAlpha > EPS
        ? ewAlpha * ewTrue15Shrunk + (1 - ewAlpha) * trueSl8ConservativeBps
        : trueSl8ConservativeBps;
    scoreAll30Bps =
      ewAlpha > EPS
        ? ewAlpha * ewTrue30Shrunk + (1 - ewAlpha) * sl30Agg.conservative
        : sl30Agg.conservative;
    scoreCopyPf =
      ewAlpha > EPS
        ? ewAlpha * ewTrue.copyPf + (1 - ewAlpha) * trueSl8CopyPf
        : trueSl8CopyPf;
    scoreSimReturn = Math.max(scoreSimReturn, shadowEq - 1.0);
  } else if (cp.useCalibratedV21Scoring && sortedBreakdowns.length > 0) {
    const slCapBps = Math.max(100, cp.scoreStopLossCapPct * 10_000);
    let slSum15 = 0;
    let slSum30 = 0;
    let slNtlSum = 0;
    let slNtl15Num = 0;
    let slNtl30Num = 0;
    let slPos15 = 0;
    let slNeg15 = 0;
    let slEq = 1.0;
    for (const b of sortedBreakdowns) {
      const hitSl = b.maePct !== null && b.maePct >= cp.scoreStopLossCapPct;
      const cap15 = hitSl
        ? Math.max(b.netAllIn15sBps, -slCapBps - b.feeBps - b.builderFeeBps - b.slippageBps - b.delay15sBps - b.fundingBps)
        : b.netAllIn15sBps;
      const cap30 = hitSl
        ? Math.max(b.netAllIn30sBps, -slCapBps - b.feeBps - b.builderFeeBps - b.slippageBps - b.delay30sBps - b.fundingBps)
        : b.netAllIn30sBps;
      slSum15 += cap15;
      slSum30 += cap30;
      slNtlSum += b.refNotionalUsdc;
      slNtl15Num += b.refNotionalUsdc * cap15;
      slNtl30Num += b.refNotionalUsdc * cap30;
      if (cap15 > 0) slPos15 += cap15;
      else if (cap15 < 0) slNeg15 += -cap15;
      slEq = Math.max(0.01, slEq * (1 + clamp(cap15 / 10_000, -0.5, 3.0)));
    }
    const n = sortedBreakdowns.length;
    const eq15 = slSum15 / n;
    const ntl15 = slNtlSum > EPS ? slNtl15Num / slNtlSum : eq15;
    const eq30 = slSum30 / n;
    const ntl30 = slNtlSum > EPS ? slNtl30Num / slNtlSum : eq30;
    scoreAll15Bps = Math.max(allIn15sAgg.conservative, Math.min(eq15, ntl15));
    scoreAll30Bps = Math.max(allIn30sAgg.conservative, Math.min(eq30, ntl30));
    scoreCopyPf = Math.max(copyPfAllIn15s, slPos15 / Math.max(slNeg15, 1));
    scoreSimReturn = Math.max(scoreSimReturn, slEq - 1.0);
  }

  const annualizedReturn = scoreSimReturn * (365 / Math.max(spanDays, 14));
  const copyCalmarMtm = annualizedReturn / Math.max(mtmMaxDrawdown, 0.05);

  const dim1Expectancy = cp.useCalibratedV21Scoring
    ? 100 *
      (0.55 * normLinear(scoreAll15Bps, 0, 45) +
        0.3 * normLinear(scoreAll30Bps, 0, 38) +
        0.15 *
          normLinear(
            scoreAll15Bps > EPS ? clamp(scoreAll30Bps / scoreAll15Bps, 0, 1) : 0,
            0.4,
            0.95,
          ))
    : 100 *
      (0.5 * normLinear(allIn15sAgg.conservative, 0, 70) +
        0.3 * normLinear(allIn30sAgg.conservative, 0, 60) +
        0.2 * normLinear(retentionAllIn30s, 0.25, 0.8));
  const dim2Risk =
    100 *
    (0.55 * normLinear(1 - mtmMaxDrawdown / ac.maxMtmDrawdown, 0, 1) +
      0.45 * normLinear(copyCalmarMtm, 0, 3.0));
  const top1ConsistencyFactor = cp.useCalibratedV21Scoring
    ? top1ProfitShare <= ac.top1ProfitShareMaxLargeSample
      ? normLinear(1 - top1ProfitShare / ac.top1ProfitShareMaxLargeSample, 0, 1)
      : exTop1NetCopyPnlAllInUsdc > 0
        ? 0.35
        : 0
    : normLinear(1 - top1ProfitShare / ac.top1ProfitShareMaxLargeSample, 0, 1);
  const dim3Consistency = cp.useCalibratedV21Scoring
    ? 100 *
      (0.45 * normLinear(scoreCopyPf, 1.0, 2.5) +
        0.3 * top1ConsistencyFactor +
        0.25 * clamp(weeklyPositiveRatio, 0, 1))
    : 100 *
      (0.4 * normLinear(copyPfAllIn15s, 1.0, 2.5) +
        0.35 * top1ConsistencyFactor +
        0.25 * clamp(weeklyPositiveRatio, 0, 1));
  const dim4Execution = ac.enableMicrostructureResilienceGate
    ? 100 *
      (0.4 * scoreHoldDuration(medianHoldMinutes) +
        0.35 * clamp(candleCoverageRatio, 0, 1) +
        0.25 * clamp(pitHighLiqShare, 0, 1))
    : 100 *
      (0.55 * scoreHoldDuration(medianHoldMinutes) + 0.45 * clamp(candleCoverageRatio, 0, 1));
  const dim5Recency = cp.enableHotHandSlumpGuard
    ? hotHandScore
    : 100 *
      (0.5 * normLinear(recent14dNetAllInBps, -30, 50) + 0.5 * (1 - coldStreakPenalty));

  const rawWeightedScore =
    cp.expectancyWeight * dim1Expectancy +
    cp.riskWeight * dim2Risk +
    cp.consistencyWeight * dim3Consistency +
    cp.executionWeight * dim4Execution +
    cp.recencyWeight * dim5Recency;

  const finalScore = passedAntiCheat
    ? round(clamp(rawWeightedScore - softPenaltyTotal, 0, 100), 2)
    : 0;

  // 13. S / A / B / eliminated 准入分级（含 V3 True SL-8%、微结构 60s 延迟抗性与快慢热手衰退/冷连败拦截）
  const tierRejectReasons: string[] = [];
  let tier: WhaleTier = 'eliminated';

  const v3AdmissionRejects: string[] = [];
  if (passedAntiCheat) {
    if (
      cp.minTrueSl8ConservativeBps > -9_000 &&
      trueSl8ConservativeBps < cp.minTrueSl8ConservativeBps
    ) {
      v3AdmissionRejects.push(
        `true_sl8_expectancy_below_floor:${trueSl8ConservativeBps.toFixed(1)}<${cp.minTrueSl8ConservativeBps}bps`,
      );
    }
    if (cp.minPitAllIn60sBps > -9_000 && pitAllIn60sBps < cp.minPitAllIn60sBps) {
      v3AdmissionRejects.push(
        `micro_pit_all60_below_floor:${pitAllIn60sBps.toFixed(1)}<${cp.minPitAllIn60sBps}bps`,
      );
    }
    if (cp.minEffectiveRet60 > 0 && effectiveRet60 < cp.minEffectiveRet60) {
      v3AdmissionRejects.push(
        `micro_eff_ret60_below_floor:${(effectiveRet60 * 100).toFixed(0)}%<${(cp.minEffectiveRet60 * 100).toFixed(0)}%`,
      );
    }
    if (cp.minPitHighLiqShare > 0 && pitHighLiqShare < cp.minPitHighLiqShare) {
      v3AdmissionRejects.push(
        `micro_pit_high_liq_below_floor:${(pitHighLiqShare * 100).toFixed(0)}%<${(cp.minPitHighLiqShare * 100).toFixed(0)}%`,
      );
    }
    if (cp.enableHotHandSlumpGuard && isDecayingSlump) {
      v3AdmissionRejects.push(
        `hot_hand_decay_slump:r14=${recent14dConsBps?.toFixed(1)}bps_fast=${ewFast.all15Cons.toFixed(1)}bps_mom=${momentumFastMinusSlowBps.toFixed(1)}bps`,
      );
    }
    if (cp.enableColdStreakGuard && isCoolingStreak) {
      v3AdmissionRejects.push(
        `cold_streak_cooldown:trL=${trailingLosses}_fast=${ewFast.all15Cons.toFixed(1)}<main=${ewMain.all15Cons.toFixed(1)}`,
      );
    }
  }

  if (!passedAntiCheat) {
    tier = 'eliminated';
    tierRejectReasons.push(`anti_cheat_${antiCheatStatus}`);
  } else if (v3AdmissionRejects.length > 0) {
    tier = 'eliminated';
    tierRejectReasons.push(...v3AdmissionRejects);
  } else if (raw15sAgg.conservative <= cp.tierB.minRaw15sBps) {
    tier = 'eliminated';
    tierRejectReasons.push(
      `net_copy_expectancy_15s_raw_non_positive:${raw15sAgg.conservative.toFixed(2)}bps`,
    );
  } else if (allIn15sAgg.conservative < cp.tierB.minAllIn15sBps) {
    tier = 'eliminated';
    tierRejectReasons.push(
      `net_copy_expectancy_15s_all_in_below_b_floor:${allIn15sAgg.conservative.toFixed(2)}bps`,
    );
  } else if (finalScore < cp.tierB.minScore) {
    tier = 'eliminated';
    tierRejectReasons.push(`copyability_score_below_b_floor:${finalScore.toFixed(2)}`);
  } else {
    const tierCopyPf = cp.useCalibratedV21Scoring ? scoreCopyPf : copyPfAllIn15s;
    const opsAllowedForAS = opsPerDay <= cp.maxOpsPerDayForAS;

    const meetsS =
      finalScore >= cp.tierS.minScore &&
      allIn15sAgg.conservative >= cp.tierS.minAllIn15sBps &&
      allIn30sAgg.conservative >= cp.tierS.minAllIn30sBps &&
      tierCopyPf >= cp.tierS.minCopyPfAllIn15s &&
      mtmMaxDrawdown <= cp.tierS.maxMtmMdd &&
      completeRts.length >= cp.tierS.minCompleteRts &&
      candleCoverageRatio >= cp.tierS.minCandleCoverage &&
      opsAllowedForAS;

    const meetsA =
      finalScore >= cp.tierA.minScore &&
      allIn15sAgg.conservative >= cp.tierA.minAllIn15sBps &&
      allIn30sAgg.conservative > cp.tierA.minAllIn30sBps &&
      tierCopyPf >= cp.tierA.minCopyPfAllIn15s &&
      mtmMaxDrawdown <= cp.tierA.maxMtmMdd &&
      completeRts.length >= cp.tierA.minCompleteRts &&
      candleCoverageRatio >= cp.tierA.minCandleCoverage &&
      opsAllowedForAS;

    if (meetsS) {
      tier = 'S';
    } else if (meetsA) {
      tier = 'A';
    } else {
      tier = 'B';
      if (allIn15sAgg.conservative < cp.tierA.minAllIn15sBps) {
        tierRejectReasons.push(
          `all_in_15s_below_a_floor:${allIn15sAgg.conservative.toFixed(2)}bps`,
        );
      }
      if (candleCoverageRatio < cp.tierA.minCandleCoverage) {
        tierRejectReasons.push(
          `candle_coverage_below_as_floor:${(candleCoverageRatio * 100).toFixed(1)}%`,
        );
      }
      if (mtmMaxDrawdown > cp.tierA.maxMtmMdd) {
        tierRejectReasons.push(`mtm_mdd_above_a_floor:${(mtmMaxDrawdown * 100).toFixed(1)}%`);
      }
      if (!opsAllowedForAS) {
        tierRejectReasons.push(`ops_per_day_above_as_floor:${opsPerDay.toFixed(1)}/d`);
      }
    }
  }

  // 估算均杠杆
  let estimatedAvgLeverage: number | null = null;
  if (equityGuard.hasSnapshot && equityGuard.maxPositionLeverage > 0) {
    estimatedAvgLeverage = equityGuard.maxPositionLeverage;
  } else if (equityGuard.effectiveAccountValueUsd > 0 && completeRts.length > 0) {
    const avgNtl = totalRtNotional / completeRts.length;
    estimatedAvgLeverage = round(
      clamp(avgNtl / (equityGuard.effectiveAccountValueUsd * 0.25), 1, 50),
      1,
    );
  }

  return {
    address: input.address.toLowerCase() as `0x${string}`,
    asOfMs,
    windowDays,
    rulesetVersion: ruleset.rulesetVersion,
    snapshotCoverageMode,

    antiCheatStatus,
    passedAntiCheat,
    rejectReasons,
    softWarnings,
    tierRejectReasons,

    tier,
    copyabilityScore: finalScore,
    scoreBreakdown: {
      expectancyScore: round(dim1Expectancy, 2),
      riskScore: round(dim2Risk, 2),
      consistencyScore: round(dim3Consistency, 2),
      executionScore: round(dim4Execution, 2),
      recencyScore: round(dim5Recency, 2),
      softPenaltyTotal: round(softPenaltyTotal, 2),
      rawWeightedScore: round(rawWeightedScore, 2),
      finalScore,
    },
    styleTag: styleDiagnostics.styleTag,
    styleDiagnostics,

    netCopyExpectancy15sRawBps: round(raw15sAgg.conservative, 4),
    netCopyExpectancy15sAllInBps: round(allIn15sAgg.conservative, 4),
    netCopyExpectancy30sRawBps: round(raw30sAgg.conservative, 4),
    netCopyExpectancy30sAllInBps: round(allIn30sAgg.conservative, 4),
    copyPfRaw15s: round(copyPfRaw15s, 4),
    copyPfAllIn15s: round(copyPfAllIn15s, 4),
    retentionRaw30s: round(retentionRaw30s, 4),
    retentionAllIn30s: round(retentionAllIn30s, 4),
    avgGrossEqBps: round(grossAgg.eq, 4),
    avgGrossNtlBps: round(grossAgg.ntl, 4),
    weightedBaseFrictionRawBps: round(weightedBaseFrictionRawBps, 4),
    weightedBaseFrictionAllInBps: round(weightedBaseFrictionAllInBps, 4),
    b5DynamicFloorBps: round(b5DynamicFloorBps, 4),

    totalPerpFills: perpFills.length,
    completeRoundTrips: completeRts.length,
    openRoundTrips: openRts.length,
    preExistingRoundTrips: preExistingRts.length,
    rtWinRate: rtWinRate !== null ? round(rtWinRate, 4) : null,
    realizedProfitFactor: realizedProfitFactor !== null ? round(realizedProfitFactor, 4) : null,
    payoffRatio: payoffRatio !== null ? round(payoffRatio, 4) : null,
    realizedPnlUsdc: round(realizedPnlAllUsdc, 2),
    netFundingUsdc: round(netFundingUsdc, 2),
    fundingDominanceShare: round(fundingDominanceShare, 4),
    opsPerDay: round(opsPerDay, 2),
    recentOps7d,
    activeDays,
    lastFillTimeMs,
    medianHoldMinutes: round(medianHoldMinutes, 2),
    rebateRatio: round(rebateRatio, 4),
    makerNotionalRatio: round(makerNotionalRatio, 4),
    twapNotionalRatio: round(twapNotionalRatio, 4),
    top1ProfitShare: round(top1ProfitShare, 4),
    exTop1NetCopyPnlRawUsdc: round(exTop1NetCopyPnlRawUsdc, 2),
    exTop1NetCopyPnlAllInUsdc: round(exTop1NetCopyPnlAllInUsdc, 2),
    candleCoverageRatio: round(candleCoverageRatio, 4),

    equityGuard,
    mtmMaxDrawdown: round(mtmMaxDrawdown, 6),
    fillImpliedMtmMdd: round(fillImpliedMtmMdd, 6),
    twrMaxDrawdown,
    medianRtMaePct: round(medianRtMaePct, 6),
    totalAdds,
    martingaleAdds,
    martingaleAddRatio: round(martingaleAddRatio, 4),
    deepEscalationRtRatio: round(deepEscalationRtRatio, 4),
    selfLiqFillCount,
    selfLiqLedgerCount,
    selfLiquidationCount,
    estimatedAvgLeverage,
    weeklyPositiveRatio: round(weeklyPositiveRatio, 4),
    recent14dNetAllInBps: round(recent14dNetAllInBps, 4),
    coldStreakPenalty: round(coldStreakPenalty, 4),

    roundTripBreakdowns: rtBreakdowns,
    v3Diagnostics: {
      allHistorySelfLiqCount,
      realLossTotalAdds,
      realLossMartingaleAdds,
      realLossMartingaleAddRatio: round(realLossMartingaleAddRatio, 4),
      fillImpliedBothSideRatio: round(fillImpliedBothSideRatio, 4),
      fillImpliedDeltaNeutralRatio: round(fillImpliedDeltaNeutralRatio, 4),
      lossRtCount: lossAbsBpsSorted.length,
      p50LossBps: round(p50LossBps, 2),
      p90LossBps: round(p90LossBps, 2),
      tailLossRatio: round(tailLossRatio, 4),

      sl8TriggerCount,
      sl8TriggerRate: round(sl8TriggerRate, 4),
      reboundIllusionCount,
      trueSl8EqBps: round(trueSl8EqBps, 2),
      trueSl8NtlBps: round(trueSl8NtlBps, 2),
      trueSl8ConservativeBps: round(trueSl8ConservativeBps, 2),
      trueSl8CopyPf: round(trueSl8CopyPf, 4),
      shadowSl8ReturnPct: round(shadowSl8ReturnPct, 2),
      shadowSl8MddPct: round(shadowSl8MddPct, 2),
      shadowSl8UlcerIndex: round(shadowSl8UlcerIndex, 3),
      shadowSl8Sortino: round(shadowSl8Sortino, 4),
      shadowSl8Calmar: round(shadowSl8Calmar, 4),

      pitAllIn60sEqBps: round(pitAllIn60sEqBps, 2),
      pitAllIn60sNtlBps: round(pitAllIn60sNtlBps, 2),
      pitAllIn60sBps: round(pitAllIn60sBps, 2),
      ret60vs15: round(ret60vs15, 4),
      effectiveRet60: round(effectiveRet60, 4),
      pitHighLiqShare: round(pitHighLiqShare, 4),
      majorShare: round(majorShare, 4),
      hip3Share: round(hip3Share, 4),
      rtsPerDay: round(rtsPerDay, 4),
      avgCost30sBps: round(avgCost30sBps, 2),
      rtDailyFrictionBurnBps: round(rtDailyFrictionBurnBps, 2),
      usedPitRollingVolCount,

      ewMainHalfLifeDays: cp.ewMainHalfLifeDays,
      essMain: round(ewMain.ess, 2),
      essShrinkFactor: round(essShrinkFactor, 4),
      ewMainAll15ConsBps: round(ewMain.all15Cons, 2),
      ewMainAll15ShrunkBps: round(ewMainAll15ShrunkBps, 2),
      ewFastAll15ConsBps: round(ewFast.all15Cons, 2),
      ewSlowAll15ConsBps: round(ewSlow.all15Cons, 2),
      momentumFastMinusSlowBps: round(momentumFastMinusSlowBps, 2),
      recent14dRtCount: recent14dRts.length,
      recent14dConsBps: recent14dConsBps !== null ? round(recent14dConsBps, 2) : null,
      trailingLosses,
      currentDrawdownPct: round(currentDrawdownPct, 4),
      hotHandState,
      hotHandScore: round(hotHandScore, 2),
    },
  };
}

export {
  selectDiversifiedKoiPortfolio,
  type DiversifiedKoiPortfolioOptions,
  type DiversifiedKoiPortfolioResult,
  type DiversifiedPortfolioRejectedItem,
  type DiversifiedPortfolioSelectedItem,
  type PairwiseKoiCorrelation,
  type PortfolioAssetSector,
} from './v3-portfolio.js';
