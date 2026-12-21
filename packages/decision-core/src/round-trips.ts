import type { PitCandle } from './types.js';

const EPS = 1e-9;
const DEFAULT_LOGICAL_MERGE_WINDOW_MS = 5_000;
const TWO_HOURS_MS = 2 * 3_600_000;
const MINUTE_MS = 60_000;

export type RoundTripMarketType = 'perp' | 'hip3_perp';
export type RoundTripDirection = 'long' | 'short';

/**
 * 7 枚举数学完备互斥行为语义分区（锦鲤雷达 V2 与决策 V2 唯一共用定义）
 */
export type BehaviorIntentType =
  | 'initial_open'
  | 'flip_entry'
  | 'winning_pyramid_add'
  | 'breakeven_scale_add'
  | 'flat_reentry_add'
  | 'losing_martingale_add'
  | 'unknown_preexisting';

/** 轮次重构输入成交（兼容 ClickHouse hl_trader_fills 与 RichPitFill） */
export interface RoundTripFillInput {
  timeMs: number;
  tid?: number | string | null;
  oid?: number | string | null;
  twapId?: number | string | null;
  coin: string;
  /** 若未传则按 coin/dir 推断：'@' 开头为 'spot'，含 ':' 或 '/' 为 'hip3_perp'，否则 'perp' */
  marketType?: 'perp' | 'spot' | 'hip3_perp' | string;
  side: 'B' | 'A';
  dir?: string | null;
  px: number;
  sz: number;
  /** HL 原生 startPosition（成交前带符号净持仓量） */
  startPosition: number;
  closedPnl: number;
  /** 允许负值（做市商返佣） */
  fee?: number;
  /** true = Taker 吃单，false = Maker 挂单 */
  crossed?: boolean;
  /** 仅当 lower(liquidation.liquidatedUser) == traderAddress 时为 true */
  isSelfLiquidation?: boolean;
}

/** 轮次内恒定仓位子区间（严格用于零前视分段 Fill-Implied MtM MAE/MFE 计算） */
export interface RoundTripSegment {
  startMs: number;
  endMs: number;
  /** 窗口前存量仓位因真实开仓成本价不可观测，严格为 null */
  avgEntryPx: number | null;
  /** 该子区间内绝对持仓数量 */
  qty: number;
  side: RoundTripDirection;
  /** 该子区间起点成交价 */
  startFillPx: number;
  /** 该子区间终点触发仓位变动/平仓的成交价（未平仓末段为 null） */
  endFillPx: number | null;
}

/** 去碎单合并后的逻辑开/加/减/平行为事件 */
export interface RoundTripLogicalEvent {
  kind: 'open' | 'add' | 'reduce' | 'close';
  /** open/add 携带 7 枚举行为语义；reduce/close 为 null */
  intentType: BehaviorIntentType | null;
  /** 逻辑事件首笔成交时间（固定非链式窗口锚点） */
  firstFillMs: number;
  lastFillMs: number;
  fillCount: number;
  oid: string | null;
  twapId: string | null;
  vwapPx: number;
  sz: number;
  notionalUsdc: number;
  /** 加仓瞬间（更新 avgEntryPx 前）既有持仓未实现盈亏率；首开/存量/减仓为 null */
  unrealizedPnlAtEventPct: number | null;
  /** 加仓瞬间不利偏离 ÷ 已收盘 1h ATR(14) 百分比；无 ATR 或非加仓为 null */
  adverseMoveAtr1h: number | null;
  /** 加仓后仓位 ÷ 加仓前仓位 */
  positionScaleRatio: number | null;
  isMartingale: boolean;
  isDeepEscalationMartingale: boolean;
}

/** 单段子区间零前视 MtM MAE/MFE 扫描明细 */
export interface RoundTripSegmentMtm {
  startMs: number;
  endMs: number;
  effectiveEndMs: number;
  avgEntryPx: number | null;
  qty: number;
  side: RoundTripDirection;
  scannedCandleCount: number;
  maePct: number | null;
  mfePct: number | null;
  maeUsdc: number | null;
  mfeUsdc: number | null;
}

/** 完整轮次零前视 MtM MAE/MFE 汇总 */
export interface RoundTripMtmSummary {
  maePct: number | null;
  mfePct: number | null;
  maeUsdc: number | null;
  mfeUsdc: number | null;
  scannedCandleCount: number;
  segments: RoundTripSegmentMtm[];
}

/** 统一完整持仓轮次输出结构（锦鲤雷达 V2 与决策 V2 100% 同源复用） */
export interface ReconstructedRoundTrip {
  coin: string;
  marketType: RoundTripMarketType;
  direction: RoundTripDirection;
  /** 窗口前已有存量仓位标记（绝不把存量平仓误判为反向开仓，且严禁计入完整闭环胜率/马丁检测） */
  isPreExistingPosition: boolean;
  /** 与 KOI_RADAR_V2 第 4.2 节对齐的同义字段，恒等于 isPreExistingPosition */
  openedBeforeWindow: boolean;
  closed: boolean;
  entryIntent: 'initial_open' | 'flip_entry' | 'unknown_preexisting';
  openTimeMs: number;
  closeTimeMs: number;
  holdMinutes: number;
  peakAbsSz: number;
  /** 永续加权移动平均入场价；存量仓位严格为 null */
  avgEntryPx: number | null;
  entryNotionalUsdc: number;
  exitNotionalUsdc: number;
  realizedPnlUsdc: number;
  /** 轮次内全部手续费之和（允许负值，保留做市商返佣） */
  totalFeeUsdc: number;
  makerNotionalRatio: number;
  entryMakerRatio: number;
  /** 独立逻辑同向加仓次数（经同 oid / 同非空 twapId / 固定 5s 非链式窗口去碎单） */
  addCount: number;
  /** 独立逻辑减仓次数（经同 oid / 同非空 twapId / 固定 5s 非链式窗口去碎单） */
  reduceCount: number;
  /** 满足 u_add <= -1.5% 或 adverseMoveAtr1h >= 0.8 的独立逻辑加仓次数 */
  martingaleAddCount: number;
  /** 是否存在浮亏 >= 3% 且本逻辑加仓额 >= 上次开/加仓额 1.2x */
  deepEscalationMartingale: boolean;
  hadSelfLiquidation: boolean;
  /** realizedPnlUsdc / max(entryNotionalUsdc, exitNotionalUsdc) * 10000（存量或名义额为 0 时为 0） */
  grossReturnBps: number;
  fillCount: number;
  /** 轮次内每次仓位变动恒定持仓子区间 */
  segments: RoundTripSegment[];
  /** 去碎单后的逻辑行为事件列表 */
  logicalEvents: RoundTripLogicalEvent[];
  /** 当 options.candlesByCoin 提供对应币种已收盘 K 线时自动计算的零前视分段 MtM 指标 */
  mtm: RoundTripMtmSummary | null;
}

export interface ReconstructRoundTripsOptions {
  /** 可选评估时刻上界：若提供，仅消费 timeMs < asOfMs 的成交，且 MtM 扫描上界截断至 <= asOfMs */
  asOfMs?: number;
  /** 逻辑加/减仓固定非链式合并窗口（ms），默认 5_000 */
  logicalMergeWindowMs?: number;
  /** 距首开小于该值的新同向加仓是否不计为独立加仓（ms），默认 0（雷达 V2 可传 60_000） */
  minAddGapFromOpenMs?: number;
  /** 可选：返回指定币种在 asOfMs 前已收盘 1h ATR(14)/close，用于马丁 adverseMoveAtr1h >= 0.8 检测 */
  atr1hPctAt?: (coin: string, asOfMs: number) => number | null;
  /** 可选：按币种提供已收盘 K 线（推荐 15m 或 1h），自动计算零前视分段 MtM MAE/MFE */
  candlesByCoin?: Readonly<Record<string, readonly PitCandle[]>>;
  /** 计算 MtM 时是否将子区间端点成交价（endFillPx，严格 <= min(seg.endMs, asOfMs)）纳入极值估算，默认 false */
  includeSegmentEndFillInMtm?: boolean;
}

function normalizeId(v: number | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s || s === '0') return null;
  return s;
}

/**
 * 保留 Hyperliquid 原生币种大小写（如 `kPEPE`、`kFLOKI`、`xyz:AMD`），
 * 仅在传入纯小写非 HIP-3 币名（如 `'btc'`）时转为大写 `'BTC'`。
 */
function normalizeCoinKey(coin: string): string {
  const trimmed = coin.trim();
  if (!trimmed) return '';
  if (trimmed.includes(':')) return trimmed;
  if (/^[a-z0-9_-]+$/.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

function isSpotFill(fill: RoundTripFillInput): boolean {
  const mt = fill.marketType?.trim().toLowerCase();
  if (mt === 'spot') return true;
  if (fill.coin.trim().startsWith('@')) return true;
  if (!mt && (fill.dir === 'Buy' || fill.dir === 'Sell')) return true;
  return false;
}

function inferMarketType(fill: RoundTripFillInput): RoundTripMarketType {
  const mt = fill.marketType?.trim().toLowerCase();
  if (mt === 'hip3_perp') return 'hip3_perp';
  if (mt === 'perp') return 'perp';
  const coin = fill.coin.trim();
  return coin.includes(':') || coin.includes('/') ? 'hip3_perp' : 'perp';
}

function compareTid(a: number | string | null | undefined, b: number | string | null | undefined): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  const na = typeof a === 'number' ? a : Number(a);
  const nb = typeof b === 'number' ? b : Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && Math.abs(na) < Number.MAX_SAFE_INTEGER && Math.abs(nb) < Number.MAX_SAFE_INTEGER) {
    return na - nb;
  }
  const sa = String(a);
  const sb = String(b);
  return sa.length !== sb.length ? sa.length - sb.length : sa.localeCompare(sb);
}

/**
 * 7 枚举完备互斥行为语义判定纯函数（零分类空洞，供 Round-Trip 与决策 V2 单源共用）。
 */
export function classifyBehaviorIntent(params: {
  action: 'open' | 'flip' | 'add';
  isPreExistingPosition?: boolean;
  avgEntryPx?: number | null;
  unrealizedPnlPct?: number | null;
  adverseMoveAtr1h?: number | null;
  msSinceOpen?: number | null;
}): BehaviorIntentType {
  if (params.action === 'open') return 'initial_open';
  if (params.action === 'flip') return 'flip_entry';
  if (
    params.isPreExistingPosition ||
    params.avgEntryPx === null ||
    params.avgEntryPx === undefined ||
    !Number.isFinite(params.avgEntryPx) ||
    params.avgEntryPx <= 0 ||
    params.unrealizedPnlPct === null ||
    params.unrealizedPnlPct === undefined ||
    !Number.isFinite(params.unrealizedPnlPct)
  ) {
    return 'unknown_preexisting';
  }
  const uPnl = params.unrealizedPnlPct;
  const adverseAtr = params.adverseMoveAtr1h ?? null;
  if (uPnl <= -0.015 || (adverseAtr !== null && Number.isFinite(adverseAtr) && adverseAtr >= 0.8)) {
    return 'losing_martingale_add';
  }
  if (uPnl >= 0.005) {
    return 'winning_pyramid_add';
  }
  const ageMs = params.msSinceOpen ?? 0;
  return ageMs <= TWO_HOURS_MS ? 'breakeven_scale_add' : 'flat_reentry_add';
}

/**
 * 严格零前视分段 Fill-Implied MtM MAE / MFE 计算纯函数：
 * - 每个子区间仅使用该子区间当时生效的 `seg.avgEntryPx` 与 `seg.qty`（绝不用轮次终态均价倒算前半段）；
 * - 严格只扫描 `candle.openMs >= seg.startMs && candle.closeMs <= min(seg.endMs, asOfMs)` 的已收盘 K 线（绝不扫入场 K 线、绝不越界前视）。
 */
export function computeRoundTripMtM(
  roundTrip: Pick<ReconstructedRoundTrip, 'isPreExistingPosition' | 'segments'>,
  candles: readonly PitCandle[],
  options?: {
    asOfMs?: number;
    includeSegmentEndFill?: boolean;
  },
): RoundTripMtmSummary {
  if (roundTrip.isPreExistingPosition) {
    return {
      maePct: null,
      mfePct: null,
      maeUsdc: null,
      mfeUsdc: null,
      scannedCandleCount: 0,
      segments: roundTrip.segments.map((seg) => ({
        startMs: seg.startMs,
        endMs: seg.endMs,
        effectiveEndMs:
          options?.asOfMs !== undefined ? Math.min(seg.endMs, options.asOfMs) : seg.endMs,
        avgEntryPx: null,
        qty: seg.qty,
        side: seg.side,
        scannedCandleCount: 0,
        maePct: null,
        mfePct: null,
        maeUsdc: null,
        mfeUsdc: null,
      })),
    };
  }

  const validCandles = candles.filter((c) => c.closeMs > c.openMs);
  let totalScanned = 0;
  let globalMaePct: number | null = null;
  let globalMfePct: number | null = null;
  let globalMaeUsdc: number | null = null;
  let globalMfeUsdc: number | null = null;

  const segmentResults: RoundTripSegmentMtm[] = [];

  for (const seg of roundTrip.segments) {
    const effectiveEndMs =
      options?.asOfMs !== undefined ? Math.min(seg.endMs, options.asOfMs) : seg.endMs;
    if (
      seg.avgEntryPx === null ||
      !Number.isFinite(seg.avgEntryPx) ||
      seg.avgEntryPx <= 0 ||
      seg.qty <= EPS ||
      effectiveEndMs <= seg.startMs
    ) {
      segmentResults.push({
        startMs: seg.startMs,
        endMs: seg.endMs,
        effectiveEndMs,
        avgEntryPx: seg.avgEntryPx,
        qty: seg.qty,
        side: seg.side,
        scannedCandleCount: 0,
        maePct: null,
        mfePct: null,
        maeUsdc: null,
        mfeUsdc: null,
      });
      continue;
    }

    const entryPx = seg.avgEntryPx;
    let segMaePct: number | null = null;
    let segMfePct: number | null = null;
    let segMaeUsdc: number | null = null;
    let segMfeUsdc: number | null = null;
    let scanned = 0;

    const observePrice = (adversePx: number, favorablePx: number) => {
      const advPct =
        seg.side === 'long'
          ? Math.max(0, (entryPx - adversePx) / entryPx)
          : Math.max(0, (adversePx - entryPx) / entryPx);
      const favPct =
        seg.side === 'long'
          ? Math.max(0, (favorablePx - entryPx) / entryPx)
          : Math.max(0, (entryPx - favorablePx) / entryPx);
      const advUsdc = -advPct * entryPx * seg.qty;
      const favUsdc = favPct * entryPx * seg.qty;

      segMaePct = segMaePct === null ? advPct : Math.max(segMaePct, advPct);
      segMfePct = segMfePct === null ? favPct : Math.max(segMfePct, favPct);
      segMaeUsdc = segMaeUsdc === null ? advUsdc : Math.min(segMaeUsdc, advUsdc);
      segMfeUsdc = segMfeUsdc === null ? favUsdc : Math.max(segMfeUsdc, favUsdc);
    };

    for (const c of validCandles) {
      // 严格入场后且已收盘边界：绝不扫入场所在 K 线，绝不越过 min(seg.endMs, asOfMs)
      if (c.openMs >= seg.startMs && c.closeMs <= effectiveEndMs) {
        scanned += 1;
        if (seg.side === 'long') {
          observePrice(c.low, c.high);
        } else {
          observePrice(c.high, c.low);
        }
      }
    }

    // 可选：当端点成交时刻 <= effectiveEndMs 时，将端点成交价纳入极值（补齐短于 1 根 K 线的子区间）
    if (
      options?.includeSegmentEndFill &&
      seg.endFillPx !== null &&
      seg.endMs <= effectiveEndMs &&
      Number.isFinite(seg.endFillPx) &&
      seg.endFillPx > 0
    ) {
      observePrice(seg.endFillPx, seg.endFillPx);
    }

    totalScanned += scanned;
    if (segMaePct !== null) {
      globalMaePct = globalMaePct === null ? segMaePct : Math.max(globalMaePct, segMaePct);
    }
    if (segMfePct !== null) {
      globalMfePct = globalMfePct === null ? segMfePct : Math.max(globalMfePct, segMfePct);
    }
    if (segMaeUsdc !== null) {
      globalMaeUsdc = globalMaeUsdc === null ? segMaeUsdc : Math.min(globalMaeUsdc, segMaeUsdc);
    }
    if (segMfeUsdc !== null) {
      globalMfeUsdc = globalMfeUsdc === null ? segMfeUsdc : Math.max(globalMfeUsdc, segMfeUsdc);
    }

    segmentResults.push({
      startMs: seg.startMs,
      endMs: seg.endMs,
      effectiveEndMs,
      avgEntryPx: entryPx,
      qty: seg.qty,
      side: seg.side,
      scannedCandleCount: scanned,
      maePct: segMaePct,
      mfePct: segMfePct,
      maeUsdc: segMaeUsdc,
      mfeUsdc: segMfeUsdc,
    });
  }

  return {
    maePct: globalMaePct,
    mfePct: globalMfePct,
    maeUsdc: globalMaeUsdc,
    mfeUsdc: globalMfeUsdc,
    scannedCandleCount: totalScanned,
    segments: segmentResults,
  };
}

interface ActiveRoundTripState {
  coin: string;
  marketType: RoundTripMarketType;
  direction: RoundTripDirection;
  isPreExistingPosition: boolean;
  entryIntent: 'initial_open' | 'flip_entry' | 'unknown_preexisting';
  openTimeMs: number;
  lastFillMs: number;
  signedQty: number;
  peakAbsSz: number;
  avgEntryPx: number | null;
  entryNotionalUsdc: number;
  exitNotionalUsdc: number;
  realizedPnlUsdc: number;
  totalFeeUsdc: number;
  totalNotionalUsdc: number;
  makerNotionalUsdc: number;
  entryMakerNotionalUsdc: number;
  addCount: number;
  reduceCount: number;
  martingaleAddCount: number;
  deepEscalationMartingale: boolean;
  hadSelfLiquidation: boolean;
  fillCount: number;
  segments: RoundTripSegment[];
  logicalEvents: RoundTripLogicalEvent[];
  /** 上一个已完成/前序开或加仓逻辑事件的名义额（用于检测 >=1.2x 深跌倍投） */
  prevEntryLogicalNotionalUsdc: number | null;
}

function canMergeLogicalEvent(
  last: RoundTripLogicalEvent | undefined,
  expectedKinds: readonly RoundTripLogicalEvent['kind'][],
  fillTimeMs: number,
  oid: string | null,
  twapId: string | null,
  windowMs: number,
): boolean {
  if (!last || !expectedKinds.includes(last.kind)) return false;
  if (oid !== null && last.oid !== null && oid === last.oid) return true;
  if (twapId !== null && last.twapId !== null && twapId === last.twapId) return true;
  // 固定非链式窗口：严格相对逻辑事件首笔 firstFillMs 计算，绝不滚动延长
  if (fillTimeMs - last.firstFillMs <= windowMs) return true;
  return false;
}

function mergeFillIntoLogicalEvent(
  ev: RoundTripLogicalEvent,
  fillTimeMs: number,
  px: number,
  sz: number,
  notional: number,
  oid: string | null,
  twapId: string | null,
): void {
  const newSz = ev.sz + sz;
  const newNotional = ev.notionalUsdc + notional;
  ev.lastFillMs = Math.max(ev.lastFillMs, fillTimeMs);
  ev.fillCount += 1;
  ev.sz = newSz;
  ev.notionalUsdc = newNotional;
  ev.vwapPx = newSz > EPS ? newNotional / newSz : px;
  if (ev.oid === null && oid !== null) ev.oid = oid;
  if (ev.twapId === null && twapId !== null) ev.twapId = twapId;
}

function pushSegmentTransition(
  state: ActiveRoundTripState,
  timeMs: number,
  newAvgEntryPx: number | null,
  newAbsQty: number,
  fillPx: number,
): void {
  const prev = state.segments[state.segments.length - 1];
  if (prev) {
    if (prev.startMs === timeMs) {
      // 同毫秒连续成交原地更新，避免产生零长度幽灵区间
      prev.avgEntryPx = newAvgEntryPx;
      prev.qty = newAbsQty;
      prev.endMs = timeMs;
      prev.startFillPx = fillPx;
      return;
    }
    prev.endMs = timeMs;
    prev.endFillPx = fillPx;
  }
  if (newAbsQty > EPS) {
    state.segments.push({
      startMs: timeMs,
      endMs: timeMs,
      avgEntryPx: newAvgEntryPx,
      qty: newAbsQty,
      side: state.direction,
      startFillPx: fillPx,
      endFillPx: null,
    });
  }
}

function resolveCandlesForCoin(
  coin: string,
  candlesByCoin?: Readonly<Record<string, readonly PitCandle[]>>,
): readonly PitCandle[] | null {
  if (!candlesByCoin) return null;
  if (coin in candlesByCoin) return candlesByCoin[coin] ?? null;
  const norm = normalizeCoinKey(coin);
  if (norm in candlesByCoin) return candlesByCoin[norm] ?? null;
  const upper = coin.toUpperCase();
  if (upper in candlesByCoin) return candlesByCoin[upper] ?? null;
  const targetLower = coin.trim().toLowerCase();
  for (const [k, v] of Object.entries(candlesByCoin)) {
    if (k.trim().toLowerCase() === targetLower) return v ?? null;
  }
  return null;
}

function finalizeRoundTrip(
  state: ActiveRoundTripState,
  closed: boolean,
  closeTimeMs: number,
  closeFillPx: number | null,
  options?: ReconstructRoundTripsOptions,
): ReconstructedRoundTrip {
  const lastSeg = state.segments[state.segments.length - 1];
  if (lastSeg) {
    lastSeg.endMs = Math.max(lastSeg.startMs, closeTimeMs);
    if (closed && closeFillPx !== null) {
      lastSeg.endFillPx = closeFillPx;
    }
  }
  const refNotional = Math.max(state.entryNotionalUsdc, state.exitNotionalUsdc);
  const grossReturnBps =
    !state.isPreExistingPosition && refNotional > EPS
      ? (state.realizedPnlUsdc / refNotional) * 10_000
      : 0;
  const makerNotionalRatio =
    state.totalNotionalUsdc > EPS ? state.makerNotionalUsdc / state.totalNotionalUsdc : 0;
  const entryMakerRatio =
    state.entryNotionalUsdc > EPS ? state.entryMakerNotionalUsdc / state.entryNotionalUsdc : 0;

  const base: ReconstructedRoundTrip = {
    coin: state.coin,
    marketType: state.marketType,
    direction: state.direction,
    isPreExistingPosition: state.isPreExistingPosition,
    openedBeforeWindow: state.isPreExistingPosition,
    closed,
    entryIntent: state.entryIntent,
    openTimeMs: state.openTimeMs,
    closeTimeMs,
    holdMinutes: Math.max(0, (closeTimeMs - state.openTimeMs) / MINUTE_MS),
    peakAbsSz: state.peakAbsSz,
    avgEntryPx: state.avgEntryPx,
    entryNotionalUsdc: state.entryNotionalUsdc,
    exitNotionalUsdc: state.exitNotionalUsdc,
    realizedPnlUsdc: state.realizedPnlUsdc,
    totalFeeUsdc: state.totalFeeUsdc,
    makerNotionalRatio,
    entryMakerRatio,
    addCount: state.addCount,
    reduceCount: state.reduceCount,
    martingaleAddCount: state.martingaleAddCount,
    deepEscalationMartingale: state.deepEscalationMartingale,
    hadSelfLiquidation: state.hadSelfLiquidation,
    grossReturnBps,
    fillCount: state.fillCount,
    segments: state.segments,
    logicalEvents: state.logicalEvents,
    mtm: null,
  };

  const coinCandles = resolveCandlesForCoin(state.coin, options?.candlesByCoin);
  if (coinCandles) {
    base.mtm = computeRoundTripMtM(base, coinCandles, {
      asOfMs: options?.asOfMs,
      includeSegmentEndFill: options?.includeSegmentEndFillInMtm,
    });
  }

  return base;
}

/**
 * 统一完整持仓轮次重构纯函数（锦鲤雷达 V2 与决策 V2 100% 同源复用）：
 * - 严格过滤现货（`marketType === 'spot'` 或 `@` 开头标的）；
 * - 基于 `startPosition` / `dir` 隔离窗口前存量仓位（`isPreExistingPosition = true`），绝不将存量平仓误判为反向开仓；
 * - 同 `oid` / 同非空 `twapId` / 固定 5s 非链式窗口逻辑加仓与减仓去碎单合并；
 * - 完整记录仓位变动子区间 `segments` 与 7 枚举行为语义 `intentType`，支持零前视分段 Fill-Implied MtM MAE/MFE。
 */
export function reconstructRoundTrips(
  fills: readonly RoundTripFillInput[],
  options?: ReconstructRoundTripsOptions,
): ReconstructedRoundTrip[] {
  const mergeWindowMs = options?.logicalMergeWindowMs ?? DEFAULT_LOGICAL_MERGE_WINDOW_MS;
  const minAddGapFromOpenMs = options?.minAddGapFromOpenMs ?? 0;

  // 1. 过滤现货、非正成交量与 >= asOfMs 的未来成交，并按 (timeMs ASC, tid ASC, 原始顺序 ASC) 稳定排序
  const indexed = fills
    .map((fill, idx) => ({ fill, idx }))
    .filter(({ fill }) => {
      if (isSpotFill(fill)) return false;
      if (!Number.isFinite(fill.timeMs) || !Number.isFinite(fill.px) || !Number.isFinite(fill.sz)) {
        return false;
      }
      if (fill.px <= 0 || Math.abs(fill.sz) <= EPS) return false;
      if (options?.asOfMs !== undefined && fill.timeMs >= options.asOfMs) return false;
      return true;
    })
    .sort((a, b) => {
      if (a.fill.timeMs !== b.fill.timeMs) return a.fill.timeMs - b.fill.timeMs;
      const tidCmp = compareTid(a.fill.tid, b.fill.tid);
      if (tidCmp !== 0) return tidCmp;
      return a.idx - b.idx;
    });

  const activeByCoin = new Map<string, ActiveRoundTripState>();
  const completed: ReconstructedRoundTrip[] = [];

  const startFreshRoundTrip = (
    coinKey: string,
    fill: RoundTripFillInput,
    entryIntent: 'initial_open' | 'flip_entry',
    openSz: number,
    openNotional: number,
    openFee: number,
  ): ActiveRoundTripState => {
    const direction: RoundTripDirection = fill.side === 'B' ? 'long' : 'short';
    const signedQty = direction === 'long' ? openSz : -openSz;
    const isMaker = fill.crossed === false;
    const oid = normalizeId(fill.oid);
    const twapId = normalizeId(fill.twapId);

    const openEvent: RoundTripLogicalEvent = {
      kind: 'open',
      intentType: entryIntent,
      firstFillMs: fill.timeMs,
      lastFillMs: fill.timeMs,
      fillCount: 1,
      oid,
      twapId,
      vwapPx: fill.px,
      sz: openSz,
      notionalUsdc: openNotional,
      unrealizedPnlAtEventPct: null,
      adverseMoveAtr1h: null,
      positionScaleRatio: null,
      isMartingale: false,
      isDeepEscalationMartingale: false,
    };

    const state: ActiveRoundTripState = {
      coin: coinKey,
      marketType: inferMarketType(fill),
      direction,
      isPreExistingPosition: false,
      entryIntent,
      openTimeMs: fill.timeMs,
      lastFillMs: fill.timeMs,
      signedQty,
      peakAbsSz: openSz,
      avgEntryPx: fill.px,
      entryNotionalUsdc: openNotional,
      exitNotionalUsdc: 0,
      realizedPnlUsdc: 0,
      totalFeeUsdc: openFee,
      totalNotionalUsdc: openNotional,
      makerNotionalUsdc: isMaker ? openNotional : 0,
      entryMakerNotionalUsdc: isMaker ? openNotional : 0,
      addCount: 0,
      reduceCount: 0,
      martingaleAddCount: 0,
      deepEscalationMartingale: false,
      hadSelfLiquidation: Boolean(fill.isSelfLiquidation),
      fillCount: 1,
      segments: [
        {
          startMs: fill.timeMs,
          endMs: fill.timeMs,
          avgEntryPx: fill.px,
          qty: openSz,
          side: direction,
          startFillPx: fill.px,
          endFillPx: null,
        },
      ],
      logicalEvents: [openEvent],
      prevEntryLogicalNotionalUsdc: null,
    };
    activeByCoin.set(coinKey, state);
    return state;
  };

  const initPreExistingState = (
    coinKey: string,
    fill: RoundTripFillInput,
    startPos: number,
  ): ActiveRoundTripState => {
    const direction: RoundTripDirection = startPos > 0 ? 'long' : 'short';
    const absStart = Math.abs(startPos);
    const state: ActiveRoundTripState = {
      coin: coinKey,
      marketType: inferMarketType(fill),
      direction,
      isPreExistingPosition: true,
      entryIntent: 'unknown_preexisting',
      openTimeMs: fill.timeMs,
      lastFillMs: fill.timeMs,
      signedQty: startPos,
      peakAbsSz: absStart,
      avgEntryPx: null,
      entryNotionalUsdc: 0,
      exitNotionalUsdc: 0,
      realizedPnlUsdc: 0,
      totalFeeUsdc: 0,
      totalNotionalUsdc: 0,
      makerNotionalUsdc: 0,
      entryMakerNotionalUsdc: 0,
      addCount: 0,
      reduceCount: 0,
      martingaleAddCount: 0,
      deepEscalationMartingale: false,
      hadSelfLiquidation: false,
      fillCount: 0,
      segments: [
        {
          startMs: fill.timeMs,
          endMs: fill.timeMs,
          avgEntryPx: null,
          qty: absStart,
          side: direction,
          startFillPx: fill.px,
          endFillPx: null,
        },
      ],
      logicalEvents: [],
      prevEntryLogicalNotionalUsdc: null,
    };
    activeByCoin.set(coinKey, state);
    return state;
  };

  for (const { fill } of indexed) {
    const coinKey = normalizeCoinKey(fill.coin);
    const absSz = Math.abs(fill.sz);
    const deltaQ = fill.side === 'B' ? absSz : -absSz;
    const rawStartPos = Number.isFinite(fill.startPosition) ? fill.startPosition : 0;
    const startPos = Math.abs(rawStartPos) <= EPS ? 0 : rawStartPos;
    const rawEndPos = startPos + deltaQ;
    const endPos = Math.abs(rawEndPos) <= EPS ? 0 : rawEndPos;
    const fee = Number.isFinite(fill.fee ?? 0) ? (fill.fee ?? 0) : 0;
    const closedPnl = Number.isFinite(fill.closedPnl) ? fill.closedPnl : 0;
    const notional = fill.px * absSz;
    const isMaker = fill.crossed === false;
    const oid = normalizeId(fill.oid);
    const twapId = normalizeId(fill.twapId);

    let active = activeByCoin.get(coinKey);

    // 情况 A：成交前空仓 -> 全新开仓
    if (startPos === 0) {
      if (active) {
        // 若此前存在未观测到平仓的残留活跃状态，先结案再开启新轮次
        completed.push(finalizeRoundTrip(active, false, active.lastFillMs, null, options));
        activeByCoin.delete(coinKey);
      }
      if (endPos !== 0) {
        startFreshRoundTrip(coinKey, fill, 'initial_open', Math.abs(endPos), notional, fee);
      }
      continue;
    }

    // 情况 B：成交前已有持仓，但本地尚无活跃轮次 -> 窗口前存量仓位隔离（绝不误判为新开反向仓位）
    if (!active) {
      active = initPreExistingState(coinKey, fill, startPos);
    } else if (
      (active.direction === 'long' && startPos < -EPS) ||
      (active.direction === 'short' && startPos > EPS)
    ) {
      // 数据断层导致方向切换：结案旧状态，并按存量仓位隔离当前方向
      completed.push(finalizeRoundTrip(active, false, active.lastFillMs, null, options));
      active = initPreExistingState(coinKey, fill, startPos);
    }

    // 情况 C：同向加仓 (startPos * deltaQ > 0)
    if (startPos * deltaQ > 0) {
      const prevAbs = Math.abs(startPos);
      const nextAbs = Math.abs(endPos);
      const lastEvent = active.logicalEvents[active.logicalEvents.length - 1];
      const mergedIntoPrevious = canMergeLogicalEvent(
        lastEvent,
        ['open', 'add'],
        fill.timeMs,
        oid,
        twapId,
        mergeWindowMs,
      );

      // 严格零前视：在更新 avgEntryPx 之前，基于当时既有成本价计算浮盈率与行为语义
      let uAdd: number | null = null;
      let adverseMoveAtr1h: number | null = null;
      if (!active.isPreExistingPosition && active.avgEntryPx !== null && active.avgEntryPx > 0) {
        const sgn = active.direction === 'long' ? 1 : -1;
        uAdd = (sgn * (fill.px - active.avgEntryPx)) / active.avgEntryPx;
        const atrPct = options?.atr1hPctAt?.(coinKey, fill.timeMs) ?? null;
        if (atrPct !== null && Number.isFinite(atrPct) && atrPct > 0) {
          adverseMoveAtr1h = Math.max(0, -uAdd) / atrPct;
        }
      }

      const intentType = classifyBehaviorIntent({
        action: 'add',
        isPreExistingPosition: active.isPreExistingPosition,
        avgEntryPx: active.avgEntryPx,
        unrealizedPnlPct: uAdd,
        adverseMoveAtr1h,
        msSinceOpen: fill.timeMs - active.openTimeMs,
      });

      const scaleRatio = prevAbs > EPS ? nextAbs / prevAbs : null;
      const isMartingale = !active.isPreExistingPosition && intentType === 'losing_martingale_add';

      if (mergedIntoPrevious && lastEvent) {
        mergeFillIntoLogicalEvent(lastEvent, fill.timeMs, fill.px, absSz, notional, oid, twapId);
        // 若被拆单的逻辑加仓在累计名义额后达到深跌倍投门槛（浮亏 >= 3% 且 >= 前次 1.2x），补标深跌倍投
        if (
          lastEvent.kind === 'add' &&
          !active.isPreExistingPosition &&
          lastEvent.unrealizedPnlAtEventPct !== null &&
          lastEvent.unrealizedPnlAtEventPct <= -0.03 &&
          active.prevEntryLogicalNotionalUsdc !== null &&
          active.prevEntryLogicalNotionalUsdc > EPS &&
          lastEvent.notionalUsdc >= active.prevEntryLogicalNotionalUsdc * 1.2
        ) {
          lastEvent.isDeepEscalationMartingale = true;
          active.deepEscalationMartingale = true;
        }
      } else {
        // 找到前一个逻辑开/加仓事件的总名义额作为倍投比对基准
        const prevEntryEvent = [...active.logicalEvents]
          .reverse()
          .find((e) => e.kind === 'open' || e.kind === 'add');
        const prevEntryNotional = prevEntryEvent ? prevEntryEvent.notionalUsdc : null;
        active.prevEntryLogicalNotionalUsdc = prevEntryNotional;

        const qualifiesAsIndependentAdd =
          !active.isPreExistingPosition &&
          fill.timeMs - active.openTimeMs >= minAddGapFromOpenMs;

        const isDeepEscalation =
          qualifiesAsIndependentAdd &&
          uAdd !== null &&
          uAdd <= -0.03 &&
          prevEntryNotional !== null &&
          prevEntryNotional > EPS &&
          notional >= prevEntryNotional * 1.2;

        active.logicalEvents.push({
          kind: 'add',
          intentType,
          firstFillMs: fill.timeMs,
          lastFillMs: fill.timeMs,
          fillCount: 1,
          oid,
          twapId,
          vwapPx: fill.px,
          sz: absSz,
          notionalUsdc: notional,
          unrealizedPnlAtEventPct: uAdd,
          adverseMoveAtr1h,
          positionScaleRatio: scaleRatio,
          isMartingale: qualifiesAsIndependentAdd && isMartingale,
          isDeepEscalationMartingale: isDeepEscalation,
        });

        if (qualifiesAsIndependentAdd) {
          active.addCount += 1;
          if (isMartingale) active.martingaleAddCount += 1;
          if (isDeepEscalation) active.deepEscalationMartingale = true;
        }
      }

      // 更新加权移动平均入场价（存量仓位保持 null，绝不虚构）
      if (!active.isPreExistingPosition && active.avgEntryPx !== null) {
        active.avgEntryPx = (prevAbs * active.avgEntryPx + absSz * fill.px) / (prevAbs + absSz);
      }

      active.signedQty = endPos;
      active.peakAbsSz = Math.max(active.peakAbsSz, nextAbs);
      active.entryNotionalUsdc += notional;
      active.totalNotionalUsdc += notional;
      active.totalFeeUsdc += fee;
      active.realizedPnlUsdc += closedPnl;
      if (isMaker) {
        active.makerNotionalUsdc += notional;
        active.entryMakerNotionalUsdc += notional;
      }
      if (fill.isSelfLiquidation) active.hadSelfLiquidation = true;
      active.lastFillMs = fill.timeMs;
      active.fillCount += 1;

      pushSegmentTransition(active, fill.timeMs, active.avgEntryPx, nextAbs, fill.px);
      continue;
    }

    // 情况 D：部分减仓 (startPos * deltaQ < 0 且未归零且未反手)
    if (startPos * endPos > 0) {
      const nextAbs = Math.abs(endPos);
      const lastEvent = active.logicalEvents[active.logicalEvents.length - 1];
      if (canMergeLogicalEvent(lastEvent, ['reduce'], fill.timeMs, oid, twapId, mergeWindowMs) && lastEvent) {
        mergeFillIntoLogicalEvent(lastEvent, fill.timeMs, fill.px, absSz, notional, oid, twapId);
      } else {
        active.reduceCount += 1;
        active.logicalEvents.push({
          kind: 'reduce',
          intentType: null,
          firstFillMs: fill.timeMs,
          lastFillMs: fill.timeMs,
          fillCount: 1,
          oid,
          twapId,
          vwapPx: fill.px,
          sz: absSz,
          notionalUsdc: notional,
          unrealizedPnlAtEventPct: null,
          adverseMoveAtr1h: null,
          positionScaleRatio: Math.abs(startPos) > EPS ? nextAbs / Math.abs(startPos) : null,
          isMartingale: false,
          isDeepEscalationMartingale: false,
        });
      }

      // 部分减仓保持 avgEntryPx 严格不变，不切分新 Round-Trip
      active.signedQty = endPos;
      active.exitNotionalUsdc += notional;
      active.totalNotionalUsdc += notional;
      active.realizedPnlUsdc += closedPnl;
      active.totalFeeUsdc += fee;
      if (isMaker) active.makerNotionalUsdc += notional;
      if (fill.isSelfLiquidation) active.hadSelfLiquidation = true;
      active.lastFillMs = fill.timeMs;
      active.fillCount += 1;

      pushSegmentTransition(active, fill.timeMs, active.avgEntryPx, nextAbs, fill.px);
      continue;
    }

    // 情况 E：完全平仓 (endPos === 0)
    if (endPos === 0) {
      const lastEvent = active.logicalEvents[active.logicalEvents.length - 1];
      if (canMergeLogicalEvent(lastEvent, ['reduce', 'close'], fill.timeMs, oid, twapId, mergeWindowMs) && lastEvent) {
        mergeFillIntoLogicalEvent(lastEvent, fill.timeMs, fill.px, absSz, notional, oid, twapId);
        lastEvent.kind = 'close';
      } else {
        active.logicalEvents.push({
          kind: 'close',
          intentType: null,
          firstFillMs: fill.timeMs,
          lastFillMs: fill.timeMs,
          fillCount: 1,
          oid,
          twapId,
          vwapPx: fill.px,
          sz: absSz,
          notionalUsdc: notional,
          unrealizedPnlAtEventPct: null,
          adverseMoveAtr1h: null,
          positionScaleRatio: 0,
          isMartingale: false,
          isDeepEscalationMartingale: false,
        });
      }

      active.signedQty = 0;
      active.exitNotionalUsdc += notional;
      active.totalNotionalUsdc += notional;
      active.realizedPnlUsdc += closedPnl;
      active.totalFeeUsdc += fee;
      if (isMaker) active.makerNotionalUsdc += notional;
      if (fill.isSelfLiquidation) active.hadSelfLiquidation = true;
      active.lastFillMs = fill.timeMs;
      active.fillCount += 1;

      completed.push(finalizeRoundTrip(active, true, fill.timeMs, fill.px, options));
      activeByCoin.delete(coinKey);
      continue;
    }

    // 情况 F：直接反手 (startPos * endPos < 0) —— 按平仓比例 alpha 原子拆分
    const closeSz = Math.abs(startPos);
    const openSz = Math.abs(endPos);
    const alpha = closeSz / absSz;
    const closeNotional = fill.px * closeSz;
    const openNotional = fill.px * openSz;
    const closeFee = fee * alpha;
    const openFee = fee * (1 - alpha);

    active.logicalEvents.push({
      kind: 'close',
      intentType: null,
      firstFillMs: fill.timeMs,
      lastFillMs: fill.timeMs,
      fillCount: 1,
      oid,
      twapId,
      vwapPx: fill.px,
      sz: closeSz,
      notionalUsdc: closeNotional,
      unrealizedPnlAtEventPct: null,
      adverseMoveAtr1h: null,
      positionScaleRatio: 0,
      isMartingale: false,
      isDeepEscalationMartingale: false,
    });
    active.signedQty = 0;
    active.exitNotionalUsdc += closeNotional;
    active.totalNotionalUsdc += closeNotional;
    active.realizedPnlUsdc += closedPnl;
    active.totalFeeUsdc += closeFee;
    if (isMaker) active.makerNotionalUsdc += closeNotional;
    if (fill.isSelfLiquidation) active.hadSelfLiquidation = true;
    active.lastFillMs = fill.timeMs;
    active.fillCount += 1;

    completed.push(finalizeRoundTrip(active, true, fill.timeMs, fill.px, options));
    activeByCoin.delete(coinKey);

    // 剩余 (1 - alpha) 原子开启反向全新非存量轮次（entryIntent = 'flip_entry'）
    startFreshRoundTrip(coinKey, fill, 'flip_entry', openSz, openNotional, openFee);
  }

  // 窗口终点尚未平仓的活跃轮次：标记 closed = false，末段延伸至 asOfMs（若有）或 lastFillMs
  for (const active of activeByCoin.values()) {
    const endTime =
      options?.asOfMs !== undefined ? Math.max(active.lastFillMs, options.asOfMs) : active.lastFillMs;
    completed.push(finalizeRoundTrip(active, false, endTime, null, options));
  }

  // 按开仓时间、平仓时间、币种确定性排序
  completed.sort(
    (a, b) =>
      a.openTimeMs - b.openTimeMs ||
      a.closeTimeMs - b.closeTimeMs ||
      a.coin.localeCompare(b.coin),
  );

  return completed;
}
