import {
  CANDLE_INTERVAL_MS,
  DEFAULT_MACRO_INDEX_STALENESS_MS,
  DEFAULT_POSITION_SNAPSHOT_STALENESS_MS,
  type PitAnonymizedIntelBucket,
  type PitAssetClass,
  type PitCandleInterval,
  type RichPitCandle,
  type RichPitFill,
  type RichPitFunding,
  type PitMacroIndex,
  type PitPositionSnapshot,
  type RichPointInTimeSource,
} from './clickhouse-pit-source.js';
import { deriveTierPit, KOI_LOOKBACK_DAYS } from './features.js';
import { HOUR_MS, MAX_LOOKBACK_FILLS } from './pit-source.js';
import { classifyAssetClass } from './prompt.js';
import {
  classifyBehaviorIntent,
  reconstructRoundTrips,
  type ReconstructedRoundTrip,
  type RoundTripFillInput,
} from './round-trips.js';
import type {
  DecisionSignalInput,
  PitCandle,
  PitFill,
  PointInTimeSource,
  RiskPreference,
} from './types.js';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const EPS = 1e-9;

const MAX_STALENESS_15M_MS = 45 * MINUTE_MS;
const MAX_STALENESS_1H_MS = 2 * HOUR_MS;
const MAX_STALENESS_4H_MS = 8 * HOUR_MS;
const MAX_STALENESS_FUNDING_MS = 3 * HOUR_MS;
const LOGICAL_ADD_MERGE_WINDOW_MS = 5_000;
const FUNDING_CROWDING_ABS_FLOOR = 0.0002;
const EST_TAKER_FEE_PERP = 0.00045;
const EST_TAKER_FEE_HIP3 = 0.0009;
const MAX_HISTORY_REGIME_COINS = 8;

export type StyleTagPit =
  | 'trend_swing'
  | 'breakout_momentum'
  | 'mean_reversion_swing'
  | 'multi_asset_rotator'
  | 'single_asset_specialist'
  | 'unknown';

export type RegimeBucket1h = 'high_vol' | 'trend' | 'chop' | 'unknown';

/** 7 枚举数学完备互斥行为语义（对齐 DECISION_BOT_V2_SKILLS_DESIGN 第 2.2 节） */
export type BehaviorIntentV2 =
  | 'initial_open'
  | 'flip_entry'
  | 'add_unknown_basis'
  | 'losing_martingale_add'
  | 'winning_pyramid_add'
  | 'breakeven_scale_add'
  | 'flat_reentry_add';

export type MtfAlignment =
  | 'strong_aligned'
  | 'pullback_in_htf_trend'
  | 'counter_htf_trend'
  | 'chop_divergent'
  | 'unknown';

export type VolRegime = 'squeeze' | 'normal' | 'expansion' | 'shock' | 'unknown';

export type FundingCrowdingSide =
  | 'crowded_with_signal'
  | 'crowded_against_signal'
  | 'neutral';

export type BreakoutState =
  | 'fresh_breakout_with_signal'
  | 'near_favorable_sr'
  | 'mid_range_no_edge'
  | 'into_adverse_sr'
  | 'unknown';

export type MediaCoverageMode =
  | 'full_rss_and_macro'
  | 'macro_and_exchange_only'
  | 'unavailable';

export type EventCategory =
  | 'none'
  | 'macro_rate_cpi'
  | 'regulatory_enforcement'
  | 'exchange_or_protocol_hack'
  | 'stablecoin_depeg'
  | 'liquidation_cascade'
  | 'etf_or_institutional_flow'
  | 'market_structure_other';

export type EventDirectionalBias = 'tailwind' | 'headwind' | 'two_way_shock' | 'neutral';

export type FearGreedChangeDir = 'falling_fast' | 'falling' | 'flat' | 'rising' | 'rising_fast';

export interface SliceStats {
  rtCount: number;
  sampleSufficient: boolean;
  tradesPerDay: number;
  medianHoldMin: number | null;
  winRate: number | null;
  netProfitFactor: number | null;
  payoffRatio: number | null;
}

export interface KoiV2Features {
  lookbackDays: number;
  fillsTruncated: boolean;
  tierPit: 'S' | 'A' | 'B' | 'unknown';
  styleTagPit: StyleTagPit;
  overall: SliceStats;
  byAssetClass: SliceStats;
  byDirection: SliceStats;
  byRegime: SliceStats;
  currentRegimeBucket1h: RegimeBucket1h;
  recentForm: {
    last5Outcomes: Array<'W' | 'L'>;
    streak: number;
    drawdownFromPeak30dPct: number | null;
  };
  accountUnrealizedPnlRatio: number | null;
  lastFillTimeMs: number | null;
}

export interface BehaviorV2Features {
  intentType: BehaviorIntentV2;
  avgEntrySource: 'reconstructed' | 'unknown_preexisting' | 'none';
  unrealizedPnlAtSignalPct: number | null;
  adverseMoveAtr1h: number | null;
  pyramidAddCount: number;
  positionScaleRatio: number | null;
  chaseExtensionAtr1h: number | null;
  relSizeToMedian: number | null;
  relSizePctRank30d: number | null;
}

export interface TimeframeStats {
  interval: PitCandleInterval;
  closedBarCount: number;
  lastCloseMs: number;
  lagMinutes: number;
  retShort: number | null;
  emaSlopeBps: number | null;
  adx14: number | null;
  atrPct: number | null;
  direction: 'up' | 'down' | 'flat';
}

export interface MarketV2Features {
  tf15m: TimeframeStats | null;
  tf1h: TimeframeStats | null;
  tf4h: TimeframeStats | null;
  mtfAlignment: MtfAlignment;
  relativeStrengthVsBtc: {
    rs4hPct: number | null;
    rs24hPct: number | null;
    isBenchmark: boolean;
  } | null;
  volatility: {
    vol1hPctRank7d: number | null;
    bbWidthPctRank7d: number | null;
    volRegime: VolRegime;
  };
  funding: {
    hourlyRate: number;
    absHourlyRate: number;
    annualizedPct: number;
    pctRank7d: number | null;
    delta8h: number | null;
    crowdingSide: FundingCrowdingSide;
    fundingTimeMs: number;
  } | null;
  structure: {
    posInRange24h: number | null;
    posInRange7d: number | null;
    breakoutState: BreakoutState;
  };
}

export interface FearGreedBucket {
  rangeLabel: string;
  bucketLow: number;
  bucketHigh: number;
  classification: 'extreme_fear' | 'fear' | 'neutral' | 'greed' | 'extreme_greed';
  change24hDirection: FearGreedChangeDir;
}

export interface IntelV2Features {
  mediaCoverageMode: MediaCoverageMode;
  macroRiskLevel6h: 0 | 1 | 2 | 3 | 4 | null;
  assetOrSectorShock6h: 0 | 1 | 2 | 3 | 4 | null;
  dominantEventCategory6h: EventCategory;
  sentiment6h: number | null;
  sentiment24h: number | null;
  sentimentShift: number | null;
  newsVolumeZScore6h: number | null;
  eventDirectionalBias: EventDirectionalBias;
  fearGreedBucket: FearGreedBucket | null;
}

export interface PortfolioV2Features {
  riskPreference: RiskPreference;
  totalMarginUtilizationPct: number;
  sameDirectionExposurePct: number;
  sameAssetExistingExposurePct: number;
  openPositionsCount: number;
  dailyPnlPct: number;
  distanceToDailyCircuitBreakerPct: number;
  userMaxAllowedMultiplier: number;
}

export interface SkillDecisionFeatures {
  asOfMs: number;
  signal: {
    /** 仅供硬风控与匿名化扫描器比对，绝不写入 Prompt */
    coin: string;
    assetClass: PitAssetClass;
    side: 'buy' | 'sell';
    action: 'open' | 'add';
    whaleLeverage: number | null;
    /** 仅用于静态安检门校验绝对价格字面量，绝不写入 Prompt */
    whalePxRaw: number;
  };
  koiV2: KoiV2Features;
  behavior: BehaviorV2Features;
  marketV2: MarketV2Features;
  intelV2: IntelV2Features;
  portfolio: PortfolioV2Features;
  dataErrors: string[];
}

export interface DecisionSignalInputV2 extends DecisionSignalInput {
  tid?: string | number | null;
  oid?: string | number | null;
  twapId?: string | number | null;
  startPosition?: number | null;
  isFlip?: boolean;
  dir?: string | null;
  /** 显式覆盖媒体覆盖模式（回测或明确已知数据中心覆盖口径时传入） */
  mediaCoverageMode?: MediaCoverageMode;
}

export interface UserPortfolioContext {
  riskPreference: RiskPreference;
  totalMarginUtilizationPct?: number;
  sameDirectionExposurePct?: number;
  sameAssetExistingExposurePct?: number;
  openPositionsCount?: number;
  dailyPnlPct?: number;
  dailyMaxLossPct?: number;
  distanceToDailyCircuitBreakerPct?: number;
  userMaxAllowedMultiplier?: number;
}

/** 扩展 V2 点时源可选辅助方法（覆盖模式与历史起点） */
export interface ExtendedPointInTimeSource extends RichPointInTimeSource {
  intelCoverageModeAt?(asOfMs: number): Promise<MediaCoverageMode> | MediaCoverageMode;
}

/** 内存版匿名结构化情报条目（供 RichArrayPitSource 与未来投毒测试使用，不含任何原文） */
export interface ArrayPitIntelItem {
  itemId: string;
  publishedAtMs: number;
  ingestedAtMs: number;
  effectiveAvailableAtMs: number;
  eventCategory: EventCategory;
  impactScope: 'market_wide' | 'major_only' | 'altcoin_sector' | 'single_asset_isolated';
  severityLevel: 0 | 1 | 2 | 3 | 4;
  sentimentScore: number;
  eventDedupBucket: string;
  assetTags?: readonly string[];
  sourceCategory?: 'global_media' | 'zh_flash' | 'exchange_announcement' | 'macro_index';
}

export interface RichArrayPitSourceData {
  fills?: Record<string, readonly (RichPitFill | RoundTripFillInput | PitFill)[]>;
  candles15m?: Record<string, readonly (RichPitCandle | (PitCandle & { isClosed?: boolean }))[]>;
  candles1h?: Record<string, readonly (RichPitCandle | (PitCandle & { isClosed?: boolean }))[]>;
  candles4h?: Record<string, readonly (RichPitCandle | (PitCandle & { isClosed?: boolean }))[]>;
  funding?: Record<string, readonly (RichPitFunding | { timeMs: number; rate: number; premium?: number })[]>;
  positionSnapshots?: Record<string, readonly PitPositionSnapshot[]>;
  intelItems?: readonly ArrayPitIntelItem[];
  macroIndices?: Record<string, readonly PitMacroIndex[]>;
  mediaCoverageMode?: MediaCoverageMode;
  mediaCoverageModeAt?: (asOfMs: number) => MediaCoverageMode;
  dataStartMsByWhale?: Record<string, number>;
}

export interface RichArrayPitSource extends ExtendedPointInTimeSource {
  readonly kind: 'array_pit_v2';
}

const VALID_EVENT_CATEGORIES: ReadonlySet<string> = new Set<EventCategory>([
  'none',
  'macro_rate_cpi',
  'regulatory_enforcement',
  'exchange_or_protocol_hack',
  'stablecoin_depeg',
  'liquidation_cascade',
  'etf_or_institutional_flow',
  'market_structure_other',
]);

function round(v: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function percentileRank(series: readonly number[], value: number): number | null {
  if (series.length === 0 || !Number.isFinite(value)) return null;
  // 使用标准统计学中点秩（Mid-rank）：避免常数/近似常数波动序列全部 <= value 导致误报 P100
  let strictlyLess = 0;
  let equal = 0;
  for (const x of series) {
    if (Math.abs(x - value) <= 1e-12) equal += 1;
    else if (x < value) strictlyLess += 1;
  }
  return round(((strictlyLess + 0.5 * equal) / series.length) * 100, 2);
}

function normalizeCoinKey(coin: string): string {
  const trimmed = coin.trim();
  if (!trimmed) return '';
  if (trimmed.includes(':')) return trimmed;
  if (/^[a-z0-9_-]+$/.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

function deriveIntelAssetTag(coin: string): string {
  const trimmed = coin.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) return trimmed.slice(colonIdx + 1).toUpperCase();
  const kMatch = /^k([A-Z][A-Z0-9]*)$/.exec(trimmed);
  if (kMatch && kMatch[1]) return kMatch[1];
  return trimmed.toUpperCase();
}

function normalizeOptionalId(v: string | number | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s || s === '0') return null;
  return s;
}

function isSpotCoinOrFill(fill: { coin: string; marketType?: string; dir?: string | null }): boolean {
  const mt = fill.marketType?.trim().toLowerCase();
  if (mt === 'spot') return true;
  if (fill.coin.trim().startsWith('@')) return true;
  if (!mt && (fill.dir === 'Buy' || fill.dir === 'Sell')) return true;
  return false;
}

function isClosedBarAt(
  bar: PitCandle & { isClosed?: boolean },
  interval: PitCandleInterval,
  asOfMs: number,
): boolean {
  if ('isClosed' in bar && bar.isClosed === false) return false;
  const stepMs = CANDLE_INTERVAL_MS[interval];
  return (
    bar.closeMs > bar.openMs &&
    bar.openMs + stepMs <= asOfMs &&
    bar.closeMs <= asOfMs
  );
}

function normalizeEventCategory(raw: string): EventCategory {
  return VALID_EVENT_CATEGORIES.has(raw) ? (raw as EventCategory) : 'none';
}

function clampSeverity(n: number): 0 | 1 | 2 | 3 | 4 {
  const r = Math.round(clamp(n, 0, 4));
  return r as 0 | 1 | 2 | 3 | 4;
}

/** 计算指数移动平均序列（标准 EMA） */
export function computeEmaSeries(values: readonly number[], period: number): number[] {
  if (values.length === 0 || period <= 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]!];
  for (let i = 1; i < values.length; i += 1) {
    out.push(values[i]! * k + out[i - 1]! * (1 - k));
  }
  return out;
}

/** 计算 Wilder 14 周期 ATR（绝对价格口径），至少需 period + 1 根 K 线 */
export function computeAtr14(bars: readonly PitCandle[], period = 14): number | null {
  if (bars.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i += 1) {
    const cur = bars[i]!;
    const prevClose = bars[i - 1]!.close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose),
    );
    trs.push(tr);
  }
  let atr = 0;
  for (let i = 0; i < period; i += 1) atr += trs[i]!;
  atr /= period;
  for (let i = period; i < trs.length; i += 1) {
    atr = (atr * (period - 1) + trs[i]!) / period;
  }
  return Number.isFinite(atr) ? atr : null;
}

/** 计算标准 Wilder 14 周期 ADX（0..100），至少需 2 * period 根 K 线 */
export function computeAdx14(bars: readonly PitCandle[], period = 14): number | null {
  if (bars.length < period * 2) return null;
  const trs: number[] = [];
  const plusDms: number[] = [];
  const minusDms: number[] = [];
  for (let i = 1; i < bars.length; i += 1) {
    const cur = bars[i]!;
    const prev = bars[i - 1]!;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close),
    );
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    trs.push(tr);
    plusDms.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDms.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  for (let i = 0; i < period; i += 1) {
    smoothTr += trs[i]!;
    smoothPlus += plusDms[i]!;
    smoothMinus += minusDms[i]!;
  }

  const dxList: number[] = [];
  const calcDx = (tr: number, pDm: number, mDm: number): number => {
    if (tr <= EPS) return 0;
    const pDi = (100 * pDm) / tr;
    const mDi = (100 * mDm) / tr;
    const denom = pDi + mDi;
    return denom <= EPS ? 0 : (100 * Math.abs(pDi - mDi)) / denom;
  };
  dxList.push(calcDx(smoothTr, smoothPlus, smoothMinus));

  for (let i = period; i < trs.length; i += 1) {
    smoothTr = smoothTr - smoothTr / period + trs[i]!;
    smoothPlus = smoothPlus - smoothPlus / period + plusDms[i]!;
    smoothMinus = smoothMinus - smoothMinus / period + minusDms[i]!;
    dxList.push(calcDx(smoothTr, smoothPlus, smoothMinus));
  }

  if (dxList.length < period) return null;
  let adx = 0;
  for (let i = 0; i < period; i += 1) adx += dxList[i]!;
  adx /= period;
  for (let i = period; i < dxList.length; i += 1) {
    adx = (adx * (period - 1) + dxList[i]!) / period;
  }
  return Number.isFinite(adx) ? round(clamp(adx, 0, 100), 2) : null;
}

function computeRollingVol1hPctRank7d(bars1h: readonly PitCandle[]): number | null {
  if (bars1h.length < 14) return null;
  const rets: number[] = [];
  for (let i = 1; i < bars1h.length; i += 1) {
    const p0 = bars1h[i - 1]!.close;
    const p1 = bars1h[i]!.close;
    rets.push(p0 > EPS ? (p1 - p0) / p0 : 0);
  }
  const win = 6;
  if (rets.length < win + 2) return null;
  const rolling: number[] = [];
  for (let end = win; end <= rets.length; end += 1) {
    let sumSq = 0;
    for (let j = end - win; j < end; j += 1) {
      sumSq += rets[j]! * rets[j]!;
    }
    rolling.push(Math.sqrt(sumSq / win));
  }
  const recent = rolling.slice(-168);
  const current = recent[recent.length - 1];
  if (current === undefined) return null;
  return percentileRank(recent, current);
}

function computeBbWidthPctRank7d(bars1h: readonly PitCandle[], period = 20): number | null {
  if (bars1h.length < period + 2) return null;
  const widths: number[] = [];
  for (let end = period; end <= bars1h.length; end += 1) {
    let sum = 0;
    for (let i = end - period; i < end; i += 1) sum += bars1h[i]!.close;
    const mean = sum / period;
    if (mean <= EPS) {
      widths.push(0);
      continue;
    }
    let varSum = 0;
    for (let i = end - period; i < end; i += 1) {
      const d = bars1h[i]!.close - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / period);
    widths.push((4 * std) / mean);
  }
  const recent = widths.slice(-168);
  const current = recent[recent.length - 1];
  if (current === undefined) return null;
  return percentileRank(recent, current);
}

function computeVol24h(bars1h: readonly PitCandle[]): number | null {
  let sumSq = 0;
  let cnt = 0;
  for (let i = Math.max(1, bars1h.length - 24); i < bars1h.length; i += 1) {
    const p0 = bars1h[i - 1]!.close;
    if (p0 > EPS) {
      const r = (bars1h[i]!.close - p0) / p0;
      sumSq += r * r;
      cnt += 1;
    }
  }
  return cnt > 0 ? Math.sqrt(sumSq / cnt) : null;
}

/**
 * 唯一行情大类纯函数（当前信号与历史轮次开仓 100% 共用，对齐规范 2.2 节）：
 * 1. high_vol：vol1hPctRank7d >= 85 || |ret6h| >= 0.08 || vol24h >= 0.035
 * 2. trend（非 high_vol）：adx14_1h >= 22 && |ret6h| >= 0.015
 * 3. chop（其余）：adx14_1h < 22 || |ret6h| < 0.015
 */
export function classifyRegimeBucket1h(
  closedBars1h: readonly PitCandle[],
  asOfMs?: number,
): RegimeBucket1h {
  const valid = closedBars1h
    .filter((b) => (asOfMs === undefined ? b.closeMs > b.openMs : isClosedBarAt(b, '1h', asOfMs)))
    .sort((a, b) => a.openMs - b.openMs);

  if (valid.length < 7) return 'unknown';
  const last = valid[valid.length - 1]!;
  const prev6 = valid[valid.length - 7]!;
  const ret6h = prev6.close > EPS ? (last.close - prev6.close) / prev6.close : null;
  if (ret6h === null) return 'unknown';

  const vol24h = computeVol24h(valid);
  const vol1hPctRank7d = computeRollingVol1hPctRank7d(valid);

  if (
    (vol1hPctRank7d !== null && vol1hPctRank7d >= 85) ||
    Math.abs(ret6h) >= 0.08 ||
    (vol24h !== null && vol24h >= 0.035)
  ) {
    return 'high_vol';
  }

  const adx14 = computeAdx14(valid, 14);
  if (adx14 !== null) {
    return adx14 >= 22 && Math.abs(ret6h) >= 0.015 ? 'trend' : 'chop';
  }

  // K 线不足 28 根无法计算 ADX14 时：若 |ret6h| < 0.015 必然满足 chop，否则保守 unknown
  return Math.abs(ret6h) < 0.015 ? 'chop' : 'unknown';
}

function computeTimeframeStats(
  bars: readonly PitCandle[],
  interval: PitCandleInterval,
  asOfMs: number,
  maxStalenessMs: number,
  dataErrors: string[],
): TimeframeStats | null {
  if (bars.length === 0) return null;
  const last = bars[bars.length - 1]!;
  const lagMs = asOfMs - last.closeMs;
  if (lagMs > maxStalenessMs) {
    dataErrors.push(`${interval} 最近已收盘 K 线距决策时刻超过陈旧阈值，对应周期特征置空`);
    return null;
  }

  const retLookbackBars = interval === '15m' ? 8 : 6; // 15m:2h / 1h:6h / 4h:24h
  let retShort: number | null = null;
  if (bars.length > retLookbackBars) {
    const base = bars[bars.length - 1 - retLookbackBars]!.close;
    if (base > EPS) retShort = round((last.close - base) / base, 6);
  }

  let emaSlopeBps: number | null = null;
  if (bars.length >= 21) {
    const closes = bars.map((b) => b.close);
    const ema8 = computeEmaSeries(closes, 8);
    const ema21 = computeEmaSeries(closes, 21);
    const e8 = ema8[ema8.length - 1]!;
    const e21 = ema21[ema21.length - 1]!;
    if (e21 > EPS) emaSlopeBps = round(((e8 - e21) / e21) * 10_000, 2);
  }

  const adx14 = computeAdx14(bars, 14);
  const atr14 = computeAtr14(bars, 14);
  const atrPct = atr14 !== null && last.close > EPS ? round(atr14 / last.close, 6) : null;

  let direction: 'up' | 'down' | 'flat' = 'flat';
  if (emaSlopeBps !== null) {
    if (emaSlopeBps >= 10 || (emaSlopeBps >= 3 && (retShort ?? 0) >= 0.004)) {
      direction = 'up';
    } else if (emaSlopeBps <= -10 || (emaSlopeBps <= -3 && (retShort ?? 0) <= -0.004)) {
      direction = 'down';
    }
  } else if (retShort !== null) {
    if (retShort >= 0.008) direction = 'up';
    else if (retShort <= -0.008) direction = 'down';
  }

  return {
    interval,
    closedBarCount: bars.length,
    lastCloseMs: last.closeMs,
    lagMinutes: Math.max(0, Math.round(lagMs / MINUTE_MS)),
    retShort,
    emaSlopeBps,
    adx14,
    atrPct,
    direction,
  };
}

function computeMtfAlignment(
  side: 'buy' | 'sell',
  tf15m: TimeframeStats | null,
  tf1h: TimeframeStats | null,
  tf4h: TimeframeStats | null,
): MtfAlignment {
  if (!tf1h || !tf4h) return 'unknown';

  const sigDir = side === 'buy' ? 'up' : 'down';
  const oppDir = side === 'buy' ? 'down' : 'up';

  const adx1h = tf1h.adx14;
  const adx4h = tf4h.adx14;
  if (adx1h !== null && adx4h !== null && adx1h < 18 && adx4h < 18) {
    return 'chop_divergent';
  }

  const htfStrong = (adx1h !== null && adx1h >= 22) || (adx4h !== null && adx4h >= 22);

  // 逆 1h 与 4h 主趋势
  if (tf1h.direction === oppDir && tf4h.direction === oppDir) {
    return 'counter_htf_trend';
  }
  if (tf4h.direction === oppDir && (adx4h ?? 0) >= 22 && tf1h.direction !== sigDir) {
    return 'counter_htf_trend';
  }

  // 顺 1h 与 4h 主趋势（且至少一周期 ADX >= 22）
  if (tf1h.direction === sigDir && tf4h.direction === sigDir && htfStrong) {
    // 缺 15m 时优雅降级为 1h + 4h 双周期判定，不触发 pullback_in_htf_trend
    if (!tf15m) return 'strong_aligned';
    if (tf15m.direction === oppDir) return 'pullback_in_htf_trend';
    return 'strong_aligned';
  }

  return 'chop_divergent';
}

function computeRoundTripNetPnlUsdc(rt: ReconstructedRoundTrip): number {
  const feeRate = rt.marketType === 'hip3_perp' ? EST_TAKER_FEE_HIP3 : EST_TAKER_FEE_PERP;
  const estFee = (rt.entryNotionalUsdc + rt.exitNotionalUsdc) * feeRate;
  return rt.realizedPnlUsdc - estFee;
}

function computeSliceStats(rts: readonly ReconstructedRoundTrip[], spanDays: number): SliceStats {
  const rtCount = rts.length;
  if (rtCount === 0) {
    return {
      rtCount: 0,
      sampleSufficient: false,
      tradesPerDay: 0,
      medianHoldMin: null,
      winRate: null,
      netProfitFactor: null,
      payoffRatio: null,
    };
  }

  let winCount = 0;
  let lossCount = 0;
  let grossWin = 0;
  let grossLoss = 0;
  const holds: number[] = [];

  for (const rt of rts) {
    const netPnl = computeRoundTripNetPnlUsdc(rt);
    holds.push(rt.holdMinutes);
    if (netPnl > EPS) {
      winCount += 1;
      grossWin += netPnl;
    } else if (netPnl < -EPS) {
      lossCount += 1;
      grossLoss += -netPnl;
    }
  }

  const winRate = round(winCount / rtCount, 4);
  const netProfitFactor =
    grossLoss > EPS ? round(Math.min(99.9, grossWin / grossLoss), 3) : grossWin > EPS ? 99.9 : 0;
  const avgWin = winCount > 0 ? grossWin / winCount : null;
  const avgLoss = lossCount > 0 ? grossLoss / lossCount : null;
  const payoffRatio =
    avgWin !== null && avgLoss !== null && avgLoss > EPS
      ? round(Math.min(99.9, avgWin / avgLoss), 3)
      : avgWin !== null && avgLoss === null
        ? 99.9
        : null;
  const medHold = median(holds);

  return {
    rtCount,
    sampleSufficient: rtCount >= 3,
    tradesPerDay: round(rtCount / Math.max(1, spanDays), 2),
    medianHoldMin: medHold === null ? null : round(medHold, 1),
    winRate,
    netProfitFactor,
    payoffRatio,
  };
}

function deriveStyleTagPit(closedRts: readonly ReconstructedRoundTrip[], overall: SliceStats): StyleTagPit {
  if (closedRts.length < 4) return 'unknown';

  const notionalByCoin = new Map<string, number>();
  let totalNotional = 0;
  let martingaleRts = 0;

  for (const rt of closedRts) {
    const ntl = Math.max(rt.entryNotionalUsdc, rt.exitNotionalUsdc, 1);
    notionalByCoin.set(rt.coin, (notionalByCoin.get(rt.coin) ?? 0) + ntl);
    totalNotional += ntl;
    if (rt.martingaleAddCount > 0) martingaleRts += 1;
  }

  const distinctCoins = notionalByCoin.size;
  let hhi = 0;
  if (totalNotional > EPS) {
    for (const ntl of notionalByCoin.values()) {
      const share = ntl / totalNotional;
      hhi += share * share;
    }
  }

  if (distinctCoins === 1 || hhi >= 0.72) return 'single_asset_specialist';
  if (distinctCoins >= 5 && hhi <= 0.25) return 'multi_asset_rotator';

  const martingaleRatio = martingaleRts / closedRts.length;
  const wr = overall.winRate ?? 0;
  const payoff = overall.payoffRatio ?? 1;
  const medHold = overall.medianHoldMin ?? 0;

  if (martingaleRatio >= 0.35 || (wr >= 0.62 && payoff < 0.95)) {
    return 'mean_reversion_swing';
  }
  if (medHold >= 240 && payoff >= 1.3) {
    return 'trend_swing';
  }
  if (medHold < 240 && wr >= 0.45) {
    return 'breakout_momentum';
  }
  return payoff >= 1.0 ? 'trend_swing' : 'mean_reversion_swing';
}

function computeEffectiveAccountValue(snapshot: PitPositionSnapshot): number {
  const mode = snapshot.accountAbstraction.trim();
  if (mode === 'unifiedAccount' || mode === 'portfolioMargin') {
    const spotAvail = Math.max(0, snapshot.spotUsdcUsd - snapshot.spotUsdcHoldUsd);
    return snapshot.accountValue + spotAvail;
  }
  // 普通独立账户严格等于永续 account_value，绝不用闲置 Spot USDC 稀释永续浮亏
  return snapshot.accountValue;
}

function computeEventDirectionalBias(params: {
  mediaCoverageMode: MediaCoverageMode;
  side: 'buy' | 'sell';
  macroRiskLevel6h: number | null;
  assetOrSectorShock6h: number | null;
  dominantEventCategory6h: EventCategory;
  sentiment6h: number | null;
}): EventDirectionalBias {
  if (params.mediaCoverageMode === 'unavailable') return 'neutral';
  const sMax = Math.max(params.macroRiskLevel6h ?? 0, params.assetOrSectorShock6h ?? 0);
  const s6 = params.sentiment6h ?? 0;
  const dir = params.side === 'buy' ? 1 : -1;

  if (sMax === 0 && Math.abs(s6) < 0.25) return 'neutral';

  if (
    sMax >= 3 &&
    (params.dominantEventCategory6h === 'exchange_or_protocol_hack' ||
      params.dominantEventCategory6h === 'stablecoin_depeg' ||
      params.dominantEventCategory6h === 'macro_rate_cpi') &&
    Math.abs(s6) < 0.35
  ) {
    return 'two_way_shock';
  }

  if (dir * s6 <= -0.25 || (sMax >= 3 && dir * s6 < 0)) {
    return 'headwind';
  }

  const isSevereLongHazard =
    params.side === 'buy' &&
    (params.dominantEventCategory6h === 'exchange_or_protocol_hack' ||
      params.dominantEventCategory6h === 'stablecoin_depeg');

  if (dir * s6 >= 0.25 && !isSevereLongHazard) {
    return 'tailwind';
  }

  return 'neutral';
}

function buildFearGreedBucket(
  current: PitMacroIndex | null,
  prev24h: PitMacroIndex | null,
): FearGreedBucket | null {
  if (!current || !Number.isFinite(current.valueNum)) return null;
  const val = clamp(current.valueNum, 0, 100);
  const bucketLow = Math.min(95, Math.floor(val / 5) * 5);
  const bucketHigh = bucketLow + 5;
  const classification: FearGreedBucket['classification'] =
    val < 25
      ? 'extreme_fear'
      : val < 45
        ? 'fear'
        : val <= 55
          ? 'neutral'
          : val < 75
            ? 'greed'
            : 'extreme_greed';

  let change24hDirection: FearGreedChangeDir = 'flat';
  if (prev24h && Number.isFinite(prev24h.valueNum)) {
    const delta = val - clamp(prev24h.valueNum, 0, 100);
    if (delta <= -10) change24hDirection = 'falling_fast';
    else if (delta <= -3) change24hDirection = 'falling';
    else if (delta >= 10) change24hDirection = 'rising_fast';
    else if (delta >= 3) change24hDirection = 'rising';
  }

  return {
    rangeLabel: `${bucketLow}-${bucketHigh}`,
    bucketLow,
    bucketHigh,
    classification,
    change24hDirection,
  };
}

function isV2PitSource(source: PointInTimeSource | RichPointInTimeSource): source is ExtendedPointInTimeSource {
  const s = source as Partial<RichPointInTimeSource>;
  return (
    typeof s.fundingHistory === 'function' &&
    typeof s.positionSnapshotAt === 'function' &&
    typeof s.anonymizedIntelWindow === 'function' &&
    typeof s.macroIndexAt === 'function'
  );
}

function toRichPitFill(fill: RichPitFill | RoundTripFillInput | PitFill, idx: number): RichPitFill {
  const f = fill as Partial<RichPitFill>;
  const coin = normalizeCoinKey(fill.coin);
  const marketType =
    f.marketType === 'hip3_perp' || coin.includes(':') || coin.includes('/') ? 'hip3_perp' : 'perp';
  const dex = f.dex ?? (coin.includes(':') ? coin.slice(0, coin.indexOf(':')) : '');
  const notionalUsd =
    typeof f.notionalUsd === 'number' && Number.isFinite(f.notionalUsd)
      ? f.notionalUsd
      : Math.abs(fill.px * fill.sz);
  return {
    timeMs: fill.timeMs,
    tid: normalizeOptionalId(f.tid) ?? `synthetic-${fill.timeMs}-${idx}`,
    oid: normalizeOptionalId(f.oid),
    twapId: normalizeOptionalId(f.twapId),
    coin,
    marketType,
    dex,
    side: fill.side,
    dir: f.dir ?? '',
    px: fill.px,
    sz: fill.sz,
    notionalUsd,
    startPosition: typeof f.startPosition === 'number' && Number.isFinite(f.startPosition) ? f.startPosition : 0,
    closedPnl: fill.closedPnl,
    fee: typeof f.fee === 'number' && Number.isFinite(f.fee) ? f.fee : 0,
    feeToken: f.feeToken ?? 'USDC',
    crossed: typeof f.crossed === 'boolean' ? f.crossed : true,
    isSelfLiquidation: Boolean(f.isSelfLiquidation),
    hash: f.hash ?? '',
  };
}

/**
 * V2 点时数据源强制零前视包装器（双保险：无论底层是 ClickHouse 还是内存源，均在边界截断未来数据）。
 */
export function enforcePointInTimeV2(
  src: PointInTimeSource | ExtendedPointInTimeSource,
): ExtendedPointInTimeSource {
  const v2 = isV2PitSource(src) ? src : null;
  return {
    async whaleFills(whale, fromMs, asOfMs) {
      const rows = await src.whaleFills(whale, fromMs, asOfMs);
      return rows
        .filter((f) => f.timeMs >= fromMs && f.timeMs < asOfMs && !isSpotCoinOrFill(f))
        .map((f, idx) => toRichPitFill(f, idx))
        .sort((a, b) => a.timeMs - b.timeMs || a.tid.localeCompare(b.tid));
    },
    async closedCandles(coin, interval, count, asOfMs) {
      if (!v2 && interval !== '1h') return [];
      const rows = v2
        ? await v2.closedCandles(coin, interval, count, asOfMs)
        : await src.closedCandles(coin, '1h', count, asOfMs);
      return rows
        .filter((b) => isClosedBarAt(b, interval, asOfMs))
        .map((b) => ({
          openMs: b.openMs,
          closeMs: b.closeMs,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          interval,
          volume: 'volume' in b && typeof b.volume === 'number' ? b.volume : 0,
          quoteVolume: 'quoteVolume' in b && typeof b.quoteVolume === 'number' ? b.quoteVolume : 0,
          tradeCount: 'tradeCount' in b && typeof b.tradeCount === 'number' ? b.tradeCount : 0,
          isClosed: true as const,
        }))
        .sort((a, b) => a.openMs - b.openMs)
        .slice(-count);
    },
    async fundingHistory(coin, fromMs, asOfMs) {
      if (!v2) {
        const latest = await src.fundingAt(coin, asOfMs);
        if (!latest || latest.timeMs < fromMs || latest.timeMs > asOfMs) return [];
        return [{ timeMs: latest.timeMs, rate: latest.rate, premium: 0 }];
      }
      const rows = await v2.fundingHistory(coin, fromMs, asOfMs);
      return rows
        .filter((f) => f.timeMs >= fromMs && f.timeMs <= asOfMs)
        .sort((a, b) => a.timeMs - b.timeMs);
    },
    async fundingAt(coin, asOfMs) {
      const f = await src.fundingAt(coin, asOfMs);
      if (!f || f.timeMs > asOfMs) return null;
      return {
        timeMs: f.timeMs,
        rate: f.rate,
        premium: 'premium' in f && typeof f.premium === 'number' ? f.premium : 0,
      };
    },
    async positionSnapshotAt(trader, asOfMs, maxStalenessMs = DEFAULT_POSITION_SNAPSHOT_STALENESS_MS) {
      if (!v2) return null;
      const snap = await v2.positionSnapshotAt(trader, asOfMs, maxStalenessMs);
      if (!snap) return null;
      if (snap.snapshotTimeMs > asOfMs || snap.snapshotTimeMs < asOfMs - maxStalenessMs) return null;
      return snap;
    },
    async anonymizedIntelWindow(asOfMs, lookbackMs, assetClass, coin) {
      if (!v2) return [];
      const windowStartMs = asOfMs - lookbackMs;
      const rows = await v2.anonymizedIntelWindow(asOfMs, lookbackMs, assetClass, coin);
      return rows.filter(
        (b) =>
          b.latestPublishedAtMs >= windowStartMs &&
          b.latestPublishedAtMs <= asOfMs &&
          b.latestEffectiveAvailableAtMs <= asOfMs,
      );
    },
    async macroIndexAt(indexKey, asOfMs, maxStalenessMs = DEFAULT_MACRO_INDEX_STALENESS_MS) {
      if (!v2) return null;
      const idx = await v2.macroIndexAt(indexKey, asOfMs, maxStalenessMs);
      if (!idx) return null;
      if (
        idx.publishedAtMs > asOfMs ||
        idx.effectiveAvailableAtMs > asOfMs ||
        idx.publishedAtMs < asOfMs - maxStalenessMs
      ) {
        return null;
      }
      return idx;
    },
    whaleDataStartMs(whale, fromMs, asOfMs) {
      const raw = src.whaleDataStartMs?.(whale, fromMs, asOfMs);
      if (raw === null || raw === undefined || !Number.isFinite(raw) || raw > asOfMs) return null;
      return Math.max(fromMs, raw);
    },
    intelCoverageModeAt: v2?.intelCoverageModeAt
      ? (asOfMs) => v2.intelCoverageModeAt!(asOfMs)
      : undefined,
  };
}

/**
 * 构造 V2 内存点时数据源（供单测、未来投毒测试与快速本地回测使用）：
 * 完整支持 15m/1h/4h 多周期 K 线、7d 资金费率、持仓快照、Immutable First-Seen 匿名情报与宏观指数。
 */
export function createRichArrayPitSource(data: RichArrayPitSourceData): RichArrayPitSource {
  const fillsByWhale = new Map<string, RichPitFill[]>();
  for (const [k, list] of Object.entries(data.fills ?? {})) {
    const normalized = list
      .filter((f) => !isSpotCoinOrFill(f))
      .map((f, idx) => toRichPitFill(f, idx))
      .sort((a, b) => a.timeMs - b.timeMs || a.tid.localeCompare(b.tid));
    fillsByWhale.set(k.trim().toLowerCase(), normalized);
  }

  const buildCandleMap = (
    raw: Record<string, readonly (RichPitCandle | (PitCandle & { isClosed?: boolean }))[]> | undefined,
    interval: PitCandleInterval,
  ): Map<string, RichPitCandle[]> => {
    const m = new Map<string, RichPitCandle[]>();
    const stepMs = CANDLE_INTERVAL_MS[interval];
    for (const [k, list] of Object.entries(raw ?? {})) {
      const norm = normalizeCoinKey(k);
      const arr: RichPitCandle[] = list
        .filter((b) => b.closeMs > b.openMs && !('isClosed' in b && b.isClosed === false))
        .map((b) => ({
          openMs: b.openMs,
          closeMs: b.closeMs,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          interval,
          volume: 'volume' in b && typeof b.volume === 'number' ? b.volume : 0,
          quoteVolume: 'quoteVolume' in b && typeof b.quoteVolume === 'number' ? b.quoteVolume : 0,
          tradeCount: 'tradeCount' in b && typeof b.tradeCount === 'number' ? b.tradeCount : 0,
          isClosed: true as const,
        }))
        .sort((a, b) => Math.max(a.openMs + stepMs, a.closeMs) - Math.max(b.openMs + stepMs, b.closeMs));
      m.set(norm, arr);
    }
    return m;
  };

  const candlesByInterval: Record<PitCandleInterval, Map<string, RichPitCandle[]>> = {
    '15m': buildCandleMap(data.candles15m, '15m'),
    '1h': buildCandleMap(data.candles1h, '1h'),
    '4h': buildCandleMap(data.candles4h, '4h'),
  };

  const fundingByCoin = new Map<string, RichPitFunding[]>();
  for (const [k, list] of Object.entries(data.funding ?? {})) {
    const norm = normalizeCoinKey(k);
    fundingByCoin.set(
      norm,
      list
        .map((f) => ({ timeMs: f.timeMs, rate: f.rate, premium: f.premium ?? 0 }))
        .sort((a, b) => a.timeMs - b.timeMs),
    );
  }

  const snapshotsByTrader = new Map<string, PitPositionSnapshot[]>();
  for (const [k, list] of Object.entries(data.positionSnapshots ?? {})) {
    snapshotsByTrader.set(
      k.trim().toLowerCase(),
      [...list].sort((a, b) => a.snapshotTimeMs - b.snapshotTimeMs),
    );
  }

  const macroByKey = new Map<string, PitMacroIndex[]>();
  for (const [k, list] of Object.entries(data.macroIndices ?? {})) {
    macroByKey.set(
      k.trim(),
      [...list].sort((a, b) => a.publishedAtMs - b.publishedAtMs),
    );
  }

  const dataStartMap = new Map<string, number>();
  for (const [k, v] of Object.entries(data.dataStartMsByWhale ?? {})) {
    if (Number.isFinite(v)) dataStartMap.set(k.trim().toLowerCase(), v);
  }

  // Immutable First-Seen：相同 itemId 永远只保留最早入库（ingestedAtMs 最小）的首版，杜绝事后改稿穿透！
  const firstSeenByItemId = new Map<string, ArrayPitIntelItem>();
  for (const item of data.intelItems ?? []) {
    const existing = firstSeenByItemId.get(item.itemId);
    if (
      !existing ||
      item.ingestedAtMs < existing.ingestedAtMs ||
      (item.ingestedAtMs === existing.ingestedAtMs &&
        item.effectiveAvailableAtMs < existing.effectiveAvailableAtMs)
    ) {
      firstSeenByItemId.set(item.itemId, item);
    }
  }
  const immutableIntelItems = [...firstSeenByItemId.values()];

  const lookupCoinMap = <T>(m: Map<string, T>, coin: string): T | undefined => {
    const exact = m.get(coin.trim());
    if (exact !== undefined) return exact;
    const norm = m.get(normalizeCoinKey(coin));
    if (norm !== undefined) return norm;
    const upper = m.get(coin.trim().toUpperCase());
    if (upper !== undefined) return upper;
    const lowerTarget = coin.trim().toLowerCase();
    for (const [k, v] of m.entries()) {
      if (k.toLowerCase() === lowerTarget) return v;
    }
    return undefined;
  };

  return {
    kind: 'array_pit_v2',
    async whaleFills(whale, fromMs, asOfMs) {
      const arr = fillsByWhale.get(whale.trim().toLowerCase());
      if (!arr || fromMs >= asOfMs) return [];
      return arr.filter((f) => f.timeMs >= fromMs && f.timeMs < asOfMs);
    },
    async closedCandles(coin, interval, count, asOfMs) {
      const arr = lookupCoinMap(candlesByInterval[interval], coin);
      if (!arr || count <= 0) return [];
      return arr
        .filter((b) => isClosedBarAt(b, interval, asOfMs))
        .sort((a, b) => a.openMs - b.openMs)
        .slice(-count);
    },
    async fundingHistory(coin, fromMs, asOfMs) {
      const arr = lookupCoinMap(fundingByCoin, coin);
      if (!arr || fromMs > asOfMs) return [];
      return arr.filter((f) => f.timeMs >= fromMs && f.timeMs <= asOfMs);
    },
    async fundingAt(coin, asOfMs) {
      const arr = lookupCoinMap(fundingByCoin, coin);
      if (!arr) return null;
      let latest: RichPitFunding | null = null;
      for (const f of arr) {
        if (f.timeMs <= asOfMs && (!latest || f.timeMs > latest.timeMs)) latest = f;
      }
      return latest;
    },
    async positionSnapshotAt(trader, asOfMs, maxStalenessMs = DEFAULT_POSITION_SNAPSHOT_STALENESS_MS) {
      const arr = snapshotsByTrader.get(trader.trim().toLowerCase());
      if (!arr || maxStalenessMs < 0) return null;
      const minMs = asOfMs - maxStalenessMs;
      let latest: PitPositionSnapshot | null = null;
      for (const s of arr) {
        if (s.snapshotTimeMs <= asOfMs && s.snapshotTimeMs >= minMs) {
          if (!latest || s.snapshotTimeMs > latest.snapshotTimeMs) latest = s;
        }
      }
      return latest;
    },
    async anonymizedIntelWindow(asOfMs, lookbackMs, assetClass, coin) {
      if (lookbackMs < 0) return [];
      const windowStartMs = asOfMs - lookbackMs;
      const normCoin = normalizeCoinKey(coin);
      const assetTag = deriveIntelAssetTag(normCoin);

      const groups = new Map<
        string,
        {
          eventCategory: EventCategory;
          impactScope: string;
          maxSeverity: number;
          sentimentSum: number;
          itemCount: number;
          dedupBuckets: Set<string>;
          latestPublishedAtMs: number;
          latestEffectiveAvailableAtMs: number;
        }
      >();

      for (const item of immutableIntelItems) {
        if (
          item.publishedAtMs < windowStartMs ||
          item.publishedAtMs > asOfMs ||
          item.effectiveAvailableAtMs > asOfMs
        ) {
          continue;
        }
        const tags = (item.assetTags ?? []).map((t) => t.trim());
        const matchesAsset =
          tags.includes(normCoin) ||
          tags.includes(assetTag) ||
          tags.some((t) => t.toUpperCase() === assetTag);
        const matchesScope =
          item.impactScope === 'market_wide' ||
          (item.impactScope === 'major_only' && assetClass === 'major') ||
          (item.impactScope === 'altcoin_sector' && assetClass === 'altcoin') ||
          matchesAsset;
        if (!matchesScope) continue;

        const key = `${item.eventCategory}|${item.impactScope}`;
        const g = groups.get(key);
        if (!g) {
          groups.set(key, {
            eventCategory: item.eventCategory,
            impactScope: item.impactScope,
            maxSeverity: item.severityLevel,
            sentimentSum: item.sentimentScore,
            itemCount: 1,
            dedupBuckets: new Set([item.eventDedupBucket]),
            latestPublishedAtMs: item.publishedAtMs,
            latestEffectiveAvailableAtMs: item.effectiveAvailableAtMs,
          });
        } else {
          g.maxSeverity = Math.max(g.maxSeverity, item.severityLevel);
          g.sentimentSum += item.sentimentScore;
          g.itemCount += 1;
          g.dedupBuckets.add(item.eventDedupBucket);
          g.latestPublishedAtMs = Math.max(g.latestPublishedAtMs, item.publishedAtMs);
          g.latestEffectiveAvailableAtMs = Math.max(
            g.latestEffectiveAvailableAtMs,
            item.effectiveAvailableAtMs,
          );
        }
      }

      const out: PitAnonymizedIntelBucket[] = [];
      for (const g of groups.values()) {
        out.push({
          eventCategory: g.eventCategory,
          impactScope: g.impactScope,
          maxSeverity: g.maxSeverity,
          avgSentiment: round(g.sentimentSum / g.itemCount, 4),
          distinctEventCount: g.dedupBuckets.size,
          latestPublishedAtMs: g.latestPublishedAtMs,
          latestEffectiveAvailableAtMs: g.latestEffectiveAvailableAtMs,
        });
      }
      out.sort(
        (a, b) =>
          b.maxSeverity - a.maxSeverity ||
          a.eventCategory.localeCompare(b.eventCategory) ||
          a.impactScope.localeCompare(b.impactScope),
      );
      return out;
    },
    async macroIndexAt(indexKey, asOfMs, maxStalenessMs = DEFAULT_MACRO_INDEX_STALENESS_MS) {
      const arr = macroByKey.get(indexKey.trim());
      if (!arr || maxStalenessMs < 0) return null;
      const minMs = asOfMs - maxStalenessMs;
      let latest: PitMacroIndex | null = null;
      for (const idx of arr) {
        if (
          idx.publishedAtMs <= asOfMs &&
          idx.effectiveAvailableAtMs <= asOfMs &&
          idx.publishedAtMs >= minMs
        ) {
          if (!latest || idx.publishedAtMs > latest.publishedAtMs) latest = idx;
        }
      }
      return latest;
    },
    whaleDataStartMs(whale, fromMs, asOfMs) {
      const raw = dataStartMap.get(whale.trim().toLowerCase());
      if (raw === undefined || !Number.isFinite(raw) || raw > asOfMs) return null;
      return Math.max(fromMs, raw);
    },
    intelCoverageModeAt: data.mediaCoverageModeAt
      ? data.mediaCoverageModeAt
      : data.mediaCoverageMode
        ? () => data.mediaCoverageMode!
        : undefined,
  };
}

function normalizePortfolioContext(ctx?: UserPortfolioContext): PortfolioV2Features {
  const riskPreference: RiskPreference = ctx?.riskPreference ?? 'balanced';
  const totalMarginUtilizationPct = round(clamp(ctx?.totalMarginUtilizationPct ?? 0, 0, 5), 4);
  const sameDirectionExposurePct = round(clamp(ctx?.sameDirectionExposurePct ?? 0, 0, 5), 4);
  const sameAssetExistingExposurePct = round(clamp(ctx?.sameAssetExistingExposurePct ?? 0, 0, 5), 4);
  const openPositionsCount = Math.max(0, Math.round(ctx?.openPositionsCount ?? 0));
  const dailyPnlPct = round(ctx?.dailyPnlPct ?? 0, 4);

  let distanceToDailyCircuitBreakerPct: number;
  if (
    ctx?.distanceToDailyCircuitBreakerPct !== undefined &&
    Number.isFinite(ctx.distanceToDailyCircuitBreakerPct)
  ) {
    distanceToDailyCircuitBreakerPct = round(clamp(ctx.distanceToDailyCircuitBreakerPct, 0, 1), 4);
  } else if (ctx?.dailyMaxLossPct !== undefined && ctx.dailyMaxLossPct > EPS) {
    const raw = (ctx.dailyMaxLossPct + Math.min(0, dailyPnlPct)) / ctx.dailyMaxLossPct;
    distanceToDailyCircuitBreakerPct = round(clamp(raw, 0, 1), 4);
  } else {
    distanceToDailyCircuitBreakerPct = 1;
  }

  // 客观默认值恒为 1.25（严禁随 riskPreference 分叉，确保三档共享同一 promptHash；conservative 恒封顶 1.0x 在 combineSkillDecision 后处理执行）
  const userMaxAllowedMultiplier = round(
    clamp(ctx?.userMaxAllowedMultiplier ?? 1.25, 0, 1.25),
    4,
  );

  return {
    riskPreference,
    totalMarginUtilizationPct,
    sameDirectionExposurePct,
    sameAssetExistingExposurePct,
    openPositionsCount,
    dailyPnlPct,
    distanceToDailyCircuitBreakerPct,
    userMaxAllowedMultiplier,
  };
}

function computeIntelV2(params: {
  side: 'buy' | 'sell';
  buckets6h: readonly PitAnonymizedIntelBucket[];
  buckets24h: readonly PitAnonymizedIntelBucket[];
  buckets7d: readonly PitAnonymizedIntelBucket[];
  fgNow: PitMacroIndex | null;
  fgPrev24h: PitMacroIndex | null;
  explicitCoverageMode?: MediaCoverageMode;
  intelQueryFailed: boolean;
}): IntelV2Features {
  const {
    side,
    buckets6h,
    buckets24h,
    buckets7d,
    fgNow,
    fgPrev24h,
    explicitCoverageMode,
    intelQueryFailed,
  } = params;

  const total7dEvents = buckets7d.reduce((s, b) => s + b.distinctEventCount, 0);
  const total6hEvents = buckets6h.reduce((s, b) => s + b.distinctEventCount, 0);

  let mediaCoverageMode: MediaCoverageMode;
  if (explicitCoverageMode) {
    mediaCoverageMode = explicitCoverageMode;
  } else if (intelQueryFailed && !fgNow) {
    mediaCoverageMode = 'unavailable';
  } else if (total7dEvents === 0 && !fgNow) {
    mediaCoverageMode = 'unavailable';
  } else if (total7dEvents >= 10) {
    mediaCoverageMode = 'full_rss_and_macro';
  } else {
    mediaCoverageMode = 'macro_and_exchange_only';
  }

  const fearGreedBucket = buildFearGreedBucket(fgNow, fgPrev24h);

  if (mediaCoverageMode === 'unavailable') {
    return {
      mediaCoverageMode: 'unavailable',
      macroRiskLevel6h: null,
      assetOrSectorShock6h: null,
      dominantEventCategory6h: 'none',
      sentiment6h: null,
      sentiment24h: null,
      sentimentShift: null,
      newsVolumeZScore6h: null,
      eventDirectionalBias: 'neutral',
      fearGreedBucket,
    };
  }

  let macroMax = 0;
  let assetMax = 0;
  let dominantCat: EventCategory = 'none';
  let dominantSev = 0;
  let dominantCnt = 0;

  for (const b of buckets6h) {
    if (b.impactScope === 'market_wide' || b.impactScope === 'major_only') {
      macroMax = Math.max(macroMax, b.maxSeverity);
    } else if (b.impactScope === 'single_asset_isolated' || b.impactScope === 'altcoin_sector') {
      assetMax = Math.max(assetMax, b.maxSeverity);
    }
    const cat = normalizeEventCategory(b.eventCategory);
    if (
      b.maxSeverity > 0 &&
      (b.maxSeverity > dominantSev ||
        (b.maxSeverity === dominantSev && b.distinctEventCount > dominantCnt) ||
        (b.maxSeverity === dominantSev &&
          b.distinctEventCount === dominantCnt &&
          cat.localeCompare(dominantCat) < 0))
    ) {
      dominantSev = b.maxSeverity;
      dominantCnt = b.distinctEventCount;
      dominantCat = cat;
    }
  }

  const weightedSentiment = (buckets: readonly PitAnonymizedIntelBucket[]): number | null => {
    let wSum = 0;
    let totalW = 0;
    for (const b of buckets) {
      const w = Math.max(1, b.distinctEventCount);
      wSum += b.avgSentiment * w;
      totalW += w;
    }
    if (totalW === 0) return null;
    return round(clamp(wSum / totalW, -1, 1), 4);
  };

  const sentiment6h = weightedSentiment(buckets6h);
  const sentiment24h = weightedSentiment(buckets24h);
  const sentimentShift =
    sentiment6h !== null && sentiment24h !== null ? round(sentiment6h - sentiment24h, 4) : null;

  // 严格遵守规范 L147：仅在 full_rss_and_macro 模式下计算 newsVolumeZScore6h；
  // 在 macro_and_exchange_only（稀疏历史公告）下强制置 null，避免 2 条公告误触发突发警报！
  let newsVolumeZScore6h: number | null = null;
  if (mediaCoverageMode === 'full_rss_and_macro' && total7dEvents >= 5) {
    const baselineEvents = Math.max(0, total7dEvents - total6hEvents);
    const mean6h = baselineEvents / 27;
    const std6h = Math.max(1, Math.sqrt(Math.max(mean6h, 1)));
    newsVolumeZScore6h = round((total6hEvents - mean6h) / std6h, 2);
  }

  const macroRiskLevel6h = clampSeverity(macroMax);
  const assetOrSectorShock6h = clampSeverity(assetMax);
  const eventDirectionalBias = computeEventDirectionalBias({
    mediaCoverageMode,
    side,
    macroRiskLevel6h,
    assetOrSectorShock6h,
    dominantEventCategory6h: dominantCat,
    sentiment6h,
  });

  return {
    mediaCoverageMode,
    macroRiskLevel6h,
    assetOrSectorShock6h,
    dominantEventCategory6h: dominantCat,
    sentiment6h,
    sentiment24h,
    sentimentShift,
    newsVolumeZScore6h,
    eventDirectionalBias,
    fearGreedBucket,
  };
}

/**
 * 决策机器人 V2 零前视特征矩阵构造器（支持 ClickHousePitSource 与内存 RichArrayPitSource）：
 * - 全程无任何系统时钟调用，严格经 enforcePointInTimeV2 截断；
 * - 构造 5 大正交特征块（koiV2 / behavior / marketV2 / intelV2 / portfolio）；
 * - 任何缺失/陈旧特征保持 null，绝不静默臆测填充。
 */
export async function buildSkillDecisionFeatures(
  pitSource: PointInTimeSource | ExtendedPointInTimeSource,
  signalInput: DecisionSignalInputV2,
  portfolioCtx?: UserPortfolioContext,
): Promise<SkillDecisionFeatures> {
  const src = enforcePointInTimeV2(pitSource);
  const { asOfMs } = signalInput;
  const fromMs = asOfMs - KOI_LOOKBACK_DAYS * DAY_MS;
  const coin = normalizeCoinKey(signalInput.coin);
  const assetClass = classifyAssetClass(coin);
  const isBtcBenchmark = coin.toUpperCase() === 'BTC';
  const dataErrors: string[] = [];
  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const [
    rawFills,
    bars15m,
    bars1h,
    bars4h,
    btcBars1h,
    funding7d,
    positionSnapshot,
    intel6h,
    intel24h,
    intel7d,
    fgNow,
    fgPrev24h,
    sourceCoverageMode,
  ] = await Promise.all([
    src.whaleFills(signalInput.whale, fromMs, asOfMs).catch((e) => {
      dataErrors.push(`锦鲤历史成交获取失败: ${errMsg(e)}`);
      return null as RichPitFill[] | null;
    }),
    src.closedCandles(coin, '15m', 32, asOfMs).catch((e) => {
      dataErrors.push(`15m K 线获取失败: ${errMsg(e)}`);
      return [] as RichPitCandle[];
    }),
    src.closedCandles(coin, '1h', 168, asOfMs).catch((e) => {
      dataErrors.push(`1h K 线获取失败: ${errMsg(e)}`);
      return [] as RichPitCandle[];
    }),
    src.closedCandles(coin, '4h', 48, asOfMs).catch((e) => {
      dataErrors.push(`4h K 线获取失败: ${errMsg(e)}`);
      return [] as RichPitCandle[];
    }),
    isBtcBenchmark
      ? Promise.resolve([] as RichPitCandle[])
      : src.closedCandles('BTC', '1h', 25, asOfMs).catch((e) => {
          dataErrors.push(`BTC 基准 1h K 线获取失败: ${errMsg(e)}`);
          return [] as RichPitCandle[];
        }),
    src.fundingHistory(coin, asOfMs - 7 * DAY_MS, asOfMs).catch((e) => {
      dataErrors.push(`7d 资金费率历史获取失败: ${errMsg(e)}`);
      return [] as RichPitFunding[];
    }),
    src.positionSnapshotAt(signalInput.whale, asOfMs, DEFAULT_POSITION_SNAPSHOT_STALENESS_MS).catch(
      (e) => {
        dataErrors.push(`持仓快照获取失败: ${errMsg(e)}`);
        return null as PitPositionSnapshot | null;
      },
    ),
    src.anonymizedIntelWindow(asOfMs, 6 * HOUR_MS, assetClass, coin).catch((e) => {
      dataErrors.push(`6h 脱敏情报获取失败: ${errMsg(e)}`);
      return null as PitAnonymizedIntelBucket[] | null;
    }),
    src.anonymizedIntelWindow(asOfMs, 24 * HOUR_MS, assetClass, coin).catch(() => []),
    src.anonymizedIntelWindow(asOfMs, 7 * DAY_MS, assetClass, coin).catch(() => []),
    src.macroIndexAt('fear_greed_index', asOfMs, DEFAULT_MACRO_INDEX_STALENESS_MS).catch((e) => {
      dataErrors.push(`恐惧贪婪指数获取失败: ${errMsg(e)}`);
      return null as PitMacroIndex | null;
    }),
    src
      .macroIndexAt('fear_greed_index', asOfMs - 24 * HOUR_MS, DEFAULT_MACRO_INDEX_STALENESS_MS)
      .catch(() => null as PitMacroIndex | null),
    src.intelCoverageModeAt
      ? Promise.resolve(src.intelCoverageModeAt(asOfMs)).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  // 严格隔离当前信号成交本身（匹配 tid 或 timeMs >= asOfMs），绝不计入 koiV2 历史统计与 avgEntryPx
  const currentTid = normalizeOptionalId(signalInput.tid);
  const historicalFills = (rawFills ?? []).filter(
    (f) => f.timeMs < asOfMs && (currentTid === null || f.tid !== currentTid),
  );
  const fillsTruncated = historicalFills.length >= MAX_LOOKBACK_FILLS;

  // ---------- 域 C：多周期市场结构（先算以提供 atr1h / ema20 / currentRegimeBucket1h） ----------
  const tf15m = computeTimeframeStats(bars15m, '15m', asOfMs, MAX_STALENESS_15M_MS, dataErrors);
  const tf1h = computeTimeframeStats(bars1h, '1h', asOfMs, MAX_STALENESS_1H_MS, dataErrors);
  const tf4h = computeTimeframeStats(bars4h, '4h', asOfMs, MAX_STALENESS_4H_MS, dataErrors);
  const mtfAlignment = computeMtfAlignment(signalInput.side, tf15m, tf1h, tf4h);
  const currentRegimeBucket1h = tf1h ? classifyRegimeBucket1h(bars1h, asOfMs) : 'unknown';

  // 1h EMA(20) 与 ATR(14)（供追高偏离度与马丁不利偏离 ATR 使用）
  const atr1hAbs = tf1h ? computeAtr14(bars1h, 14) : null;
  const ema20_1h =
    tf1h && bars1h.length >= 20
      ? computeEmaSeries(
          bars1h.map((b) => b.close),
          20,
        )[bars1h.length - 1]!
      : null;

  // 相对 BTC 强弱 RS
  let relativeStrengthVsBtc: MarketV2Features['relativeStrengthVsBtc'];
  if (isBtcBenchmark) {
    relativeStrengthVsBtc = { rs4hPct: null, rs24hPct: null, isBenchmark: true };
  } else if (tf1h && btcBars1h.length > 0 && asOfMs - btcBars1h[btcBars1h.length - 1]!.closeMs <= MAX_STALENESS_1H_MS) {
    const retN = (arr: readonly PitCandle[], n: number): number | null => {
      if (arr.length <= n) return null;
      const p0 = arr[arr.length - 1 - n]!.close;
      const p1 = arr[arr.length - 1]!.close;
      return p0 > EPS ? (p1 - p0) / p0 : null;
    };
    const asset4 = retN(bars1h, 4);
    const btc4 = retN(btcBars1h, 4);
    const asset24 = retN(bars1h, 24);
    const btc24 = retN(btcBars1h, 24);
    relativeStrengthVsBtc = {
      rs4hPct: asset4 !== null && btc4 !== null ? round(asset4 - btc4, 6) : null,
      rs24hPct: asset24 !== null && btc24 !== null ? round(asset24 - btc24, 6) : null,
      isBenchmark: false,
    };
  } else {
    relativeStrengthVsBtc = null;
  }

  // 波动率与挤压分位
  const vol1hPctRank7d = tf1h ? computeRollingVol1hPctRank7d(bars1h) : null;
  const bbWidthPctRank7d = tf1h ? computeBbWidthPctRank7d(bars1h, 20) : null;
  const volRefRank = vol1hPctRank7d ?? bbWidthPctRank7d;
  const volRegime: VolRegime =
    volRefRank === null
      ? 'unknown'
      : volRefRank <= 20
        ? 'squeeze'
        : volRefRank <= 79
          ? 'normal'
          : volRefRank <= 94
            ? 'expansion'
            : 'shock';

  // 7d 资金费率分位 + 拥挤度（严格叠加 |rate| >= 0.0002 底线）
  let funding: MarketV2Features['funding'] = null;
  const latestFunding = funding7d.length > 0 ? funding7d[funding7d.length - 1]! : null;
  if (latestFunding) {
    if (asOfMs - latestFunding.timeMs > MAX_STALENESS_FUNDING_MS) {
      dataErrors.push('最近资金费率距决策时刻超过 3h，资金费特征置空');
    } else {
      const hourlyRate = latestFunding.rate;
      const absHourlyRate = Math.abs(hourlyRate);
      const annualizedPct = round(hourlyRate * 24 * 365 * 100, 2);
      const pctRank7d =
        funding7d.length >= 12
          ? percentileRank(
              funding7d.map((f) => f.rate),
              hourlyRate,
            )
          : null;
      let delta8h: number | null = null;
      const target8hMs = latestFunding.timeMs - 8 * HOUR_MS;
      for (let i = funding7d.length - 2; i >= 0; i -= 1) {
        if (funding7d[i]!.timeMs <= target8hMs) {
          delta8h = round(hourlyRate - funding7d[i]!.rate, 8);
          break;
        }
      }

      let crowdingSide: FundingCrowdingSide = 'neutral';
      if (absHourlyRate >= FUNDING_CROWDING_ABS_FLOOR && pctRank7d !== null) {
        if (signalInput.side === 'buy') {
          if (hourlyRate >= FUNDING_CROWDING_ABS_FLOOR && pctRank7d >= 90) {
            crowdingSide = 'crowded_with_signal';
          } else if (hourlyRate <= -FUNDING_CROWDING_ABS_FLOOR && pctRank7d <= 10) {
            crowdingSide = 'crowded_against_signal';
          }
        } else {
          if (hourlyRate <= -FUNDING_CROWDING_ABS_FLOOR && pctRank7d <= 10) {
            crowdingSide = 'crowded_with_signal';
          } else if (hourlyRate >= FUNDING_CROWDING_ABS_FLOOR && pctRank7d >= 90) {
            crowdingSide = 'crowded_against_signal';
          }
        }
      }

      funding = {
        hourlyRate: round(hourlyRate, 8),
        absHourlyRate: round(absHourlyRate, 8),
        annualizedPct,
        pctRank7d,
        delta8h,
        crowdingSide,
        fundingTimeMs: latestFunding.timeMs,
      };
    }
  }

  // 追高杀跌偏离度（供 behavior 与 structure 复用）
  const dirSign = signalInput.side === 'buy' ? 1 : -1;
  const chaseExtensionAtr1h =
    ema20_1h !== null && atr1hAbs !== null && atr1hAbs > EPS && Number.isFinite(signalInput.whalePx)
      ? round((dirSign * (signalInput.whalePx - ema20_1h)) / atr1hAbs, 3)
      : null;

  // 24h / 7d 区间支撑阻力位置
  const rangePos = (bars: readonly PitCandle[], lookback: number): number | null => {
    if (bars.length === 0 || !Number.isFinite(signalInput.whalePx)) return null;
    const slice = bars.slice(-lookback);
    let hi = -Infinity;
    let lo = Infinity;
    for (const b of slice) {
      if (b.high > hi) hi = b.high;
      if (b.low < lo) lo = b.low;
    }
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
    return round(clamp((signalInput.whalePx - lo) / Math.max(EPS, hi - lo), -0.2, 1.2), 4);
  };
  const posInRange24h = tf1h ? rangePos(bars1h, 24) : null;
  const posInRange7d = tf4h ? rangePos(bars4h, 42) : null;

  let breakoutState: BreakoutState = 'unknown';
  if (posInRange24h !== null || posInRange7d !== null) {
    const p24 = posInRange24h ?? posInRange7d!;
    const p7 = posInRange7d ?? posInRange24h!;
    if (signalInput.side === 'buy') {
      if (p24 >= 0.92 || p7 >= 0.95) {
        breakoutState =
          chaseExtensionAtr1h !== null && chaseExtensionAtr1h >= 2.0
            ? 'into_adverse_sr'
            : 'fresh_breakout_with_signal';
      } else if (p24 <= 0.25 || p7 <= 0.25) {
        breakoutState = 'near_favorable_sr';
      } else if (p24 >= 0.8 && p7 >= 0.8) {
        breakoutState = 'into_adverse_sr';
      } else {
        breakoutState = 'mid_range_no_edge';
      }
    } else {
      if (p24 <= 0.08 || p7 <= 0.05) {
        breakoutState =
          chaseExtensionAtr1h !== null && chaseExtensionAtr1h >= 2.0
            ? 'into_adverse_sr'
            : 'fresh_breakout_with_signal';
      } else if (p24 >= 0.75 || p7 >= 0.75) {
        breakoutState = 'near_favorable_sr';
      } else if (p24 <= 0.2 && p7 <= 0.2) {
        breakoutState = 'into_adverse_sr';
      } else {
        breakoutState = 'mid_range_no_edge';
      }
    }
  }

  // ---------- 域 A：锦鲤专项画像（复用 reconstructRoundTrips） ----------
  const allRoundTrips = reconstructRoundTrips(historicalFills, { asOfMs });
  const closedRts = allRoundTrips
    .filter((rt) => rt.closed && !rt.isPreExistingPosition && rt.closeTimeMs < asOfMs)
    .sort((a, b) => a.closeTimeMs - b.closeTimeMs || a.openTimeMs - b.openTimeMs);

  const dataStartMs = src.whaleDataStartMs?.(signalInput.whale, fromMs, asOfMs) ?? null;
  const firstFillMs = historicalFills[0]?.timeMs ?? asOfMs;
  const lastFillTimeMs =
    historicalFills.length > 0 ? historicalFills[historicalFills.length - 1]!.timeMs : null;
  const effectiveStartMs = fillsTruncated
    ? Math.max(fromMs, firstFillMs)
    : dataStartMs !== null
      ? Math.max(fromMs, Math.min(dataStartMs, firstFillMs))
      : Math.max(fromMs, firstFillMs);
  const effectiveEndMs = fillsTruncated ? (lastFillTimeMs ?? asOfMs) : asOfMs;
  const spanDays = Math.max(
    1,
    Math.min(KOI_LOOKBACK_DAYS, (effectiveEndMs - effectiveStartMs) / DAY_MS),
  );

  const overallStats = computeSliceStats(closedRts, spanDays);
  const byAssetClassRts = closedRts.filter((rt) => classifyAssetClass(rt.coin) === assetClass);
  const targetDir = signalInput.side === 'buy' ? 'long' : 'short';
  const byDirectionRts = closedRts.filter((rt) => rt.direction === targetDir);

  // 为历史已完结轮次标注开仓前 1h regime（仅对本地 V2 源有限拉取最多 8 个币，严禁发散请求 HL HTTP 防 429）
  const bars1hByCoin = new Map<string, PitCandle[]>();
  if (bars1h.length > 0) bars1hByCoin.set(coin, bars1h);
  if (currentRegimeBucket1h !== 'unknown' && isV2PitSource(pitSource) && closedRts.length > 0) {
    const freqByCoin = new Map<string, number>();
    for (const rt of closedRts) {
      freqByCoin.set(rt.coin, (freqByCoin.get(rt.coin) ?? 0) + 1);
    }
    const extraCoins = [...freqByCoin.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([c]) => c)
      .slice(0, MAX_HISTORY_REGIME_COINS);
    const earliestOpenMs = closedRts.reduce((m, rt) => Math.min(m, rt.openTimeMs), asOfMs);
    const neededBars = Math.min(800, Math.max(168, Math.ceil((asOfMs - earliestOpenMs) / HOUR_MS) + 48));

    await Promise.all(
      extraCoins.map(async (c) => {
        if (c === coin && bars1h.length >= neededBars) return;
        try {
          const histBars = await src.closedCandles(c, '1h', neededBars, asOfMs);
          if (histBars.length > 0) bars1hByCoin.set(c, histBars);
        } catch {
          // 缺失 K 线的长尾币静默归入 unknown，绝不阻塞主流程
        }
      }),
    );
  }

  const byRegimeRts =
    currentRegimeBucket1h === 'unknown'
      ? []
      : closedRts.filter((rt) => {
          const coinBars = bars1hByCoin.get(rt.coin);
          if (!coinBars || coinBars.length < 7) return false;
          // 严格零前视：仅使用该历史轮次开仓时刻 rt.openTimeMs 之前已收盘的 1h K 线
          return classifyRegimeBucket1h(coinBars, rt.openTimeMs) === currentRegimeBucket1h;
        });

  const last5Outcomes: Array<'W' | 'L'> = closedRts
    .slice(-5)
    .map((rt) => (computeRoundTripNetPnlUsdc(rt) > EPS ? 'W' : 'L'));

  let streak = 0;
  for (let i = closedRts.length - 1; i >= 0; i -= 1) {
    const isWin = computeRoundTripNetPnlUsdc(closedRts[i]!) > EPS;
    if (streak === 0) {
      streak = isWin ? 1 : -1;
    } else if ((streak > 0 && isWin) || (streak < 0 && !isWin)) {
      streak += isWin ? 1 : -1;
    } else {
      break;
    }
  }

  // 30d 累计净盈亏回撤比例
  const accountEffectiveValue = positionSnapshot ? computeEffectiveAccountValue(positionSnapshot) : null;
  const accountUnrealizedPnlRatio =
    positionSnapshot && accountEffectiveValue !== null && accountEffectiveValue > EPS
      ? round(positionSnapshot.totalUnrealizedPnl / accountEffectiveValue, 6)
      : null;

  let drawdownFromPeak30dPct: number | null = null;
  if (closedRts.length > 0 || positionSnapshot !== null) {
    const entryNotionals = closedRts.map((rt) => rt.entryNotionalUsdc).filter((v) => v > EPS);
    const medNtl = median(entryNotionals) ?? 0;
    let cum = 0;
    let peak = 0;
    for (const rt of closedRts) {
      cum += computeRoundTripNetPnlUsdc(rt);
      if (cum > peak) peak = cum;
    }
    if (positionSnapshot) {
      cum += positionSnapshot.totalUnrealizedPnl;
      if (cum > peak) peak = cum;
    }
    const baseEquity =
      accountEffectiveValue !== null && accountEffectiveValue > EPS
        ? accountEffectiveValue
        : Math.max(medNtl * 3, peak, 1);
    drawdownFromPeak30dPct = round(Math.min(0, (cum - peak) / baseEquity), 6);
  }

  const tierPit = deriveTierPit({
    closedTradeCount: overallStats.rtCount,
    winRate: overallStats.winRate,
    profitFactor: overallStats.netProfitFactor,
  });
  const styleTagPit = deriveStyleTagPit(closedRts, overallStats);

  // ---------- 域 B：操作行为语义（7 枚举 + 去碎单 pyramidAddCount） ----------
  const activeSameCoin = [...allRoundTrips]
    .reverse()
    .find((rt) => !rt.closed && rt.coin === coin);

  const inferredPrevNetPos = activeSameCoin
    ? activeSameCoin.direction === 'long'
      ? activeSameCoin.segments[activeSameCoin.segments.length - 1]?.qty ?? 0
      : -(activeSameCoin.segments[activeSameCoin.segments.length - 1]?.qty ?? 0)
    : 0;
  const prevNetPos =
    signalInput.startPosition !== undefined &&
    signalInput.startPosition !== null &&
    Number.isFinite(signalInput.startPosition)
      ? signalInput.startPosition
      : inferredPrevNetPos;

  const signedSignalDelta = signalInput.side === 'buy' ? Math.abs(signalInput.whaleSz) : -Math.abs(signalInput.whaleSz);
  const isFlip =
    Boolean(signalInput.isFlip) ||
    Boolean(signalInput.dir && signalInput.dir.includes('>')) ||
    (Math.abs(prevNetPos) > EPS &&
      prevNetPos * signedSignalDelta < 0 &&
      Math.abs(signalInput.whaleSz) > Math.abs(prevNetPos) + EPS);

  const isSameDirActive =
    activeSameCoin !== undefined && activeSameCoin.direction === targetDir;

  let behaviorAction: 'open' | 'flip' | 'add';
  if (isFlip) {
    behaviorAction = 'flip';
  } else if (signalInput.action === 'open' && Math.abs(prevNetPos) <= EPS) {
    behaviorAction = 'open';
  } else {
    behaviorAction = 'add';
  }

  let avgEntrySource: BehaviorV2Features['avgEntrySource'] = 'none';
  let unrealizedPnlAtSignalPct: number | null = null;
  let adverseMoveAtr1h: number | null = null;
  let pyramidAddCount = 0;
  let positionScaleRatio: number | null = null;
  let intentType: BehaviorIntentV2;

  if (behaviorAction === 'open') {
    intentType = 'initial_open';
  } else if (behaviorAction === 'flip') {
    intentType = 'flip_entry';
  } else {
    const absPrev = Math.abs(prevNetPos);
    if (absPrev > EPS) {
      positionScaleRatio = round((absPrev + Math.abs(signalInput.whaleSz)) / absPrev, 4);
    }

    if (isSameDirActive && activeSameCoin) {
      const lastEntryEvent = [...activeSameCoin.logicalEvents]
        .reverse()
        .find((ev) => ev.kind === 'open' || ev.kind === 'add');
      const sigOid = normalizeOptionalId(signalInput.oid);
      const sigTwapId = normalizeOptionalId(signalInput.twapId);
      const isSameLogicalOrder =
        lastEntryEvent !== undefined &&
        ((sigOid !== null && lastEntryEvent.oid !== null && sigOid === lastEntryEvent.oid) ||
          (sigTwapId !== null &&
            lastEntryEvent.twapId !== null &&
            sigTwapId === lastEntryEvent.twapId) ||
          (asOfMs - lastEntryEvent.firstFillMs >= 0 &&
            asOfMs - lastEntryEvent.firstFillMs <= LOGICAL_ADD_MERGE_WINDOW_MS));

      // 同单续成交不递增 pyramidAddCount；新独立逻辑加仓计数为历史独立加仓次数 + 1
      pyramidAddCount = isSameLogicalOrder ? activeSameCoin.addCount : activeSameCoin.addCount + 1;

      if (!activeSameCoin.isPreExistingPosition && activeSameCoin.avgEntryPx !== null && activeSameCoin.avgEntryPx > EPS) {
        avgEntrySource = 'reconstructed';
        const rawUpnl =
          signalInput.side === 'buy'
            ? (signalInput.whalePx - activeSameCoin.avgEntryPx) / activeSameCoin.avgEntryPx
            : (activeSameCoin.avgEntryPx - signalInput.whalePx) / activeSameCoin.avgEntryPx;
        unrealizedPnlAtSignalPct = round(rawUpnl, 6);
        if (tf1h?.atrPct !== null && tf1h?.atrPct !== undefined && tf1h.atrPct > EPS) {
          adverseMoveAtr1h = round(Math.max(0, -rawUpnl) / tf1h.atrPct, 3);
        }
      } else {
        avgEntrySource = 'unknown_preexisting';
      }

      const rawIntent = classifyBehaviorIntent({
        action: 'add',
        isPreExistingPosition: activeSameCoin.isPreExistingPosition,
        avgEntryPx: activeSameCoin.avgEntryPx,
        unrealizedPnlPct: unrealizedPnlAtSignalPct,
        adverseMoveAtr1h,
        msSinceOpen: asOfMs - activeSameCoin.openTimeMs,
      });
      intentType = rawIntent === 'unknown_preexisting' ? 'add_unknown_basis' : rawIntent;
    } else {
      avgEntrySource = 'unknown_preexisting';
      intentType = 'add_unknown_basis';
      pyramidAddCount = absPrev > EPS ? 1 : 0;
    }
  }

  // 相对规模中位数与 30d 百分位（基于历史逻辑开/加仓名义额）
  const entryNotionals30d: number[] = [];
  for (const rt of allRoundTrips) {
    for (const ev of rt.logicalEvents) {
      if ((ev.kind === 'open' || ev.kind === 'add') && ev.notionalUsdc > EPS) {
        entryNotionals30d.push(ev.notionalUsdc);
      }
    }
  }
  const refNotionals =
    entryNotionals30d.length > 0
      ? entryNotionals30d
      : historicalFills.map((f) => Math.abs(f.px * f.sz)).filter((v) => v > EPS);
  const signalNotional = Math.abs(signalInput.whalePx * signalInput.whaleSz);
  const medEntryNotional = median(refNotionals);
  const relSizeToMedian =
    medEntryNotional !== null && medEntryNotional > EPS && Number.isFinite(signalNotional)
      ? round(signalNotional / medEntryNotional, 3)
      : null;
  const relSizePctRank30d =
    refNotionals.length > 0 && Number.isFinite(signalNotional)
      ? percentileRank(refNotionals, signalNotional)
      : null;

  // ---------- 域 D：匿名情报与宏观情绪 ----------
  const intelV2 = computeIntelV2({
    side: signalInput.side,
    buckets6h: intel6h ?? [],
    buckets24h: intel24h,
    buckets7d: intel7d,
    fgNow,
    fgPrev24h,
    explicitCoverageMode: signalInput.mediaCoverageMode ?? sourceCoverageMode,
    intelQueryFailed: intel6h === null,
  });

  // ---------- 域 E：用户组合与风控状态 ----------
  const portfolio = normalizePortfolioContext(portfolioCtx);

  return {
    asOfMs,
    signal: {
      coin,
      assetClass,
      side: signalInput.side,
      action: signalInput.action,
      whaleLeverage:
        signalInput.whaleLeverage !== undefined &&
        signalInput.whaleLeverage !== null &&
        signalInput.whaleLeverage > 0
          ? signalInput.whaleLeverage
          : null,
      whalePxRaw: signalInput.whalePx,
    },
    koiV2: {
      lookbackDays: KOI_LOOKBACK_DAYS,
      fillsTruncated,
      tierPit,
      styleTagPit,
      overall: overallStats,
      byAssetClass: computeSliceStats(byAssetClassRts, spanDays),
      byDirection: computeSliceStats(byDirectionRts, spanDays),
      byRegime: computeSliceStats(byRegimeRts, spanDays),
      currentRegimeBucket1h,
      recentForm: {
        last5Outcomes,
        streak,
        drawdownFromPeak30dPct,
      },
      accountUnrealizedPnlRatio,
      lastFillTimeMs,
    },
    behavior: {
      intentType,
      avgEntrySource,
      unrealizedPnlAtSignalPct,
      adverseMoveAtr1h,
      pyramidAddCount,
      positionScaleRatio,
      chaseExtensionAtr1h,
      relSizeToMedian,
      relSizePctRank30d,
    },
    marketV2: {
      tf15m,
      tf1h,
      tf4h,
      mtfAlignment,
      relativeStrengthVsBtc,
      volatility: {
        vol1hPctRank7d,
        bbWidthPctRank7d,
        volRegime,
      },
      funding,
      structure: {
        posInRange24h,
        posInRange7d,
        breakoutState,
      },
    },
    intelV2,
    portfolio,
    dataErrors,
  };
}
