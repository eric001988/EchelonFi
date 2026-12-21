import type { NetworkMode } from '@echelonfi/contracts';
import {
  DEFAULT_SYNC_CONCURRENCY,
  runConcurrentPool,
  type HlRestClient,
  type RawHlLedgerUpdate,
  type RawHlUserFill,
  type RawHlUserFundingItem,
} from './rate-limiter.js';
import {
  syncTraderPositionSnapshot,
  UserAbstractionCache,
  type ComputedPositionSnapshot,
} from './snapshot-syncer.js';
import {
  defaultLog,
  formatDecimal,
  type ClickHouseLike,
  type HlTraderFillRow,
  type HlTraderFundingPaymentRow,
  type HlTraderLedgerUpdateRow,
  type LogFn,
  type PgPoolLike,
  type TraderFillMarketType,
} from './types.js';
import { getSyncWatermark, upsertSyncWatermark } from './watermarks.js';

const DAY_MS = 86_400_000;
const HL_USER_FILLS_PAGE_LIMIT = 2_000;
const HL_USER_FILLS_HARD_CAP = 10_000;
const HL_USER_FUNDING_PAGE_LIMIT = 500;
const EPS = 1e-9;

export interface ReverseSegment {
  index: number;
  startTimeMs: number;
  endTimeMs: number;
  label: string;
}

/**
 * 构造逆向分段 90d 时间窗口：[T-30d, T] → [T-60d, T-30d) → [T-90d, T-60d)
 * 保证即使账户触及 HL 10,000 笔历史硬上限，也绝不丢失近端核心评估/盲测期成交。
 */
export function buildReverseBackfillSegments(
  nowMs: number,
  totalDays = 90,
  segmentDays = 30,
): ReverseSegment[] {
  const segments: ReverseSegment[] = [];
  const segCount = Math.max(1, Math.ceil(totalDays / segmentDays));

  for (let i = 0; i < segCount; i += 1) {
    const fromDaysAgo = Math.min(totalDays, (i + 1) * segmentDays);
    const toDaysAgo = i * segmentDays;
    const startTimeMs = nowMs - fromDaysAgo * DAY_MS;
    const endTimeMs = i === 0 ? nowMs : nowMs - toDaysAgo * DAY_MS - 1;
    if (endTimeMs < startTimeMs) continue;
    segments.push({
      index: i,
      startTimeMs,
      endTimeMs,
      label: `[T-${fromDaysAgo}d, T-${toDaysAgo}d${i === 0 ? ']' : ')'}`,
    });
  }

  return segments;
}

/** 拆解成交币种的 market_type 与 HIP-3 dex 前缀 */
export function parseMarketTypeAndDex(coin: string): {
  marketType: TraderFillMarketType;
  dex: string;
} {
  if (coin.startsWith('@') || coin.includes('/')) {
    return { marketType: 'spot', dex: '' };
  }
  const colonIdx = coin.indexOf(':');
  if (colonIdx > 0) {
    return { marketType: 'hip3_perp', dex: coin.slice(0, colonIdx) };
  }
  return { marketType: 'perp', dex: '' };
}

/**
 * 规范化单条 REST userFillsByTime(aggregateByTime: true) 成交为 hl_trader_fills 行：
 * - 精确拆分 market_type / dex
 * - 严格按 lower(liquidation.liquidatedUser) === traderAddress 判定 is_self_liquidation，绝不误判接爆仓对手方
 * - 完整保留负值 fee（做市商返佣指纹，严禁取绝对值）
 * - is_aggregated 恒为 1（唯一写入口径）
 */
export function normalizeHlTraderFill(params: {
  raw: RawHlUserFill;
  network: NetworkMode;
  traderAddress: string;
  ingestedAtMs: number;
  source?: string;
}): HlTraderFillRow | null {
  const raw = params.raw;
  if (!raw || typeof raw.coin !== 'string' || (raw.side !== 'B' && raw.side !== 'A')) {
    return null;
  }

  const pxNum = Number(raw.px);
  const szNum = Number(raw.sz);
  const tidNum = Math.trunc(Number(raw.tid));
  const fillTimeMs = Math.trunc(Number(raw.time));
  if (
    !Number.isFinite(pxNum) ||
    pxNum <= 0 ||
    !Number.isFinite(szNum) ||
    szNum <= 0 ||
    !Number.isFinite(tidNum) ||
    tidNum < 0 ||
    !Number.isFinite(fillTimeMs) ||
    fillTimeMs <= 0
  ) {
    return null;
  }

  const traderLower = params.traderAddress.toLowerCase();
  const { marketType, dex } = parseMarketTypeAndDex(raw.coin);
  const notionalUsd = pxNum * szNum;

  const liquidatedUser =
    raw.liquidation &&
    typeof raw.liquidation === 'object' &&
    typeof raw.liquidation.liquidatedUser === 'string'
      ? raw.liquidation.liquidatedUser.trim().toLowerCase()
      : '';
  const isSelfLiquidation: 0 | 1 =
    liquidatedUser !== '' && liquidatedUser === traderLower ? 1 : 0;

  const builderFeeRaw = raw.builderFee;
  const builderFee =
    builderFeeRaw !== undefined && builderFeeRaw !== null && builderFeeRaw !== ''
      ? formatDecimal(builderFeeRaw, 8)
      : null;

  const twapId =
    typeof raw.twapId === 'number' && Number.isFinite(raw.twapId) && raw.twapId >= 0
      ? Math.trunc(raw.twapId)
      : null;

  return {
    network: params.network,
    trader_address: traderLower,
    tid: tidNum,
    oid:
      typeof raw.oid === 'number' && Number.isFinite(raw.oid) && raw.oid >= 0
        ? Math.trunc(raw.oid)
        : 0,
    coin: raw.coin,
    market_type: marketType,
    dex,
    side: raw.side,
    dir: typeof raw.dir === 'string' ? raw.dir : '',
    px: formatDecimal(pxNum, 10),
    sz: formatDecimal(szNum, 10),
    notional_usd: formatDecimal(notionalUsd, 6),
    start_position: formatDecimal(raw.startPosition ?? 0, 10),
    closed_pnl: formatDecimal(raw.closedPnl ?? 0, 8),
    fee: formatDecimal(raw.fee ?? 0, 8),
    fee_token: typeof raw.feeToken === 'string' && raw.feeToken ? raw.feeToken : 'USDC',
    builder_fee: builderFee,
    crossed: raw.crossed ? 1 : 0,
    is_self_liquidation: isSelfLiquidation,
    liquidated_user: liquidatedUser,
    twap_id: twapId,
    hash: typeof raw.hash === 'string' ? raw.hash : '',
    is_aggregated: 1,
    fill_time_ms: fillTimeMs,
    ingested_at_ms: params.ingestedAtMs,
    source: params.source ?? 'hl_user_fills_by_time',
  };
}

export function normalizeHlLedgerUpdate(params: {
  raw: RawHlLedgerUpdate;
  network: NetworkMode;
  traderAddress: string;
  ingestedAtMs: number;
}): HlTraderLedgerUpdateRow | null {
  const raw = params.raw;
  if (!raw || !raw.delta || typeof raw.delta.type !== 'string') return null;
  const eventTimeMs = Math.trunc(Number(raw.time));
  if (!Number.isFinite(eventTimeMs) || eventTimeMs <= 0) return null;

  const delta = raw.delta;
  const token = typeof delta.token === 'string' && delta.token ? delta.token : 'USDC';
  const amountRaw = delta.amount ?? delta.usdc ?? delta.usdcValue ?? 0;
  const usdcRaw =
    delta.usdcValue ??
    delta.usdc ??
    (token.toUpperCase() === 'USDC' ? (delta.amount ?? 0) : 0);
  const feeRaw = delta.fee ?? 0;

  return {
    network: params.network,
    trader_address: params.traderAddress.toLowerCase(),
    event_time_ms: eventTimeMs,
    hash: typeof raw.hash === 'string' ? raw.hash : '',
    delta_type: delta.type,
    token,
    amount: formatDecimal(amountRaw, 10),
    usdc_value: formatDecimal(usdcRaw, 6),
    fee: formatDecimal(feeRaw, 8),
    raw_delta_json: JSON.stringify(delta),
    ingested_at_ms: params.ingestedAtMs,
    source: 'hl_non_funding_ledger',
  };
}

export function normalizeHlUserFundingPayment(params: {
  raw: RawHlUserFundingItem;
  network: NetworkMode;
  traderAddress: string;
  ingestedAtMs: number;
}): HlTraderFundingPaymentRow | null {
  const raw = params.raw;
  if (!raw || !raw.delta || typeof raw.delta.coin !== 'string' || !raw.delta.coin) return null;
  const fundingTimeMs = Math.trunc(Number(raw.time));
  if (!Number.isFinite(fundingTimeMs) || fundingTimeMs <= 0) return null;

  return {
    network: params.network,
    trader_address: params.traderAddress.toLowerCase(),
    coin: raw.delta.coin,
    funding_time_ms: fundingTimeMs,
    usdc_amount: formatDecimal(raw.delta.usdc ?? 0, 8),
    szi: formatDecimal(raw.delta.szi ?? 0, 10),
    funding_rate: formatDecimal(raw.delta.fundingRate ?? 0, 10),
    n_samples: Math.max(0, Math.min(65_535, Math.trunc(Number(raw.delta.nSamples ?? 0)))),
    ingested_at_ms: params.ingestedAtMs,
    source: 'hl_user_funding',
  };
}

/* =========================== L2 轻检剪枝 =========================== */

export interface L2ScreenResult {
  passed: boolean;
  pruneReasons: string[];
  metrics: {
    pageFillCount: number;
    perpFillCount: number;
    spanDays: number;
    rebateRatio: number;
    opsPerDay: number;
    completeRtCount30d: number;
    pageCompleteRtCount: number;
    hasRecent7dPerpFill: boolean;
    hasRecent12dPerpFill: boolean;
    selfLiquidationCount: number;
    coarseGrossEqBps: number;
    coarseGrossNtlBps: number;
    l2TotalAdds: number;
    l2LosingAddRatio: number;
    effectiveAccountValue: number;
    accountValue: number;
    unrealizedPnlRatio: number;
    perpUnrealizedPnlRatio: number;
    worstPositionPricePnlRatio: number | null;
    spotPerpHedgeRatio: number | null;
    perpNetDeltaRatio: number | null;
  };
}

interface L2PerpFillLite {
  coin: string;
  side: 'B' | 'A';
  px: number;
  sz: number;
  startPos: number;
  closedPnl: number;
  fee: number;
  timeMs: number;
  isSelfLiq: boolean;
}

interface L2RoundTripStats {
  completeRtCount30d: number;
  pageCompleteRtCount: number;
  coarseGrossEqBps: number;
  coarseGrossNtlBps: number;
  totalAdds: number;
  losingAdds: number;
}

/**
 * L2 零额外 REST 单页轻量轮次重建（统计近 30d 闭环数、页内粗毛利与纯成交重度马丁初检）
 * 严格避免误杀轻度正常分批：仅将距开仓 >= 60s、5s 合并后且当前浮亏 <= -1.5% 的逆势加仓计为亏损加仓。
 */
function analyzeL2RoundTrips(
  sortedPerpFills: readonly L2PerpFillLite[],
  cutoff30dMs: number,
): L2RoundTripStats {
  interface OpenRtState {
    openedBefore: boolean;
    openTimeMs: number;
    direction: 'long' | 'short';
    qty: number;
    avgEntryPx: number;
    entryNotional: number;
    realizedPnl: number;
    lastAddMs: number;
    addCount: number;
    losingAddCount: number;
  }

  const openByCoin = new Map<string, OpenRtState>();
  const completeGrossList: Array<{ grossBps: number; refNotional: number; closeTimeMs: number }> = [];
  let totalAdds = 0;
  let losingAdds = 0;

  const finalizeRt = (st: OpenRtState, closeTimeMs: number) => {
    if (!st.openedBefore && st.entryNotional > EPS) {
      const grossBps = (st.realizedPnl / st.entryNotional) * 10_000;
      completeGrossList.push({
        grossBps,
        refNotional: st.entryNotional,
        closeTimeMs,
      });
      totalAdds += st.addCount;
      losingAdds += st.losingAddCount;
    }
  };

  for (const f of sortedPerpFills) {
    const dq = f.side === 'B' ? f.sz : -f.sz;
    const endPos = f.startPos + dq;
    let st = openByCoin.get(f.coin);

    if (!st) {
      const openedBefore = Math.abs(f.startPos) > EPS;
      const dir: 'long' | 'short' =
        Math.abs(f.startPos) > EPS ? (f.startPos > 0 ? 'long' : 'short') : dq >= 0 ? 'long' : 'short';
      const initQty = openedBefore ? Math.abs(f.startPos) : Math.abs(dq);
      st = {
        openedBefore,
        openTimeMs: f.timeMs,
        direction: dir,
        qty: initQty,
        avgEntryPx: f.px,
        entryNotional: openedBefore ? Math.abs(f.startPos) * f.px : f.px * f.sz,
        realizedPnl: f.closedPnl,
        lastAddMs: f.timeMs,
        addCount: 0,
        losingAddCount: 0,
      };
      if (Math.abs(endPos) <= EPS) {
        finalizeRt(st, f.timeMs);
      } else {
        openByCoin.set(f.coin, st);
      }
      continue;
    }

    const isSameDir =
      (st.direction === 'long' && dq > 0) || (st.direction === 'short' && dq < 0);
    const flipped = f.startPos * endPos < -EPS;
    const closedFlat = Math.abs(endPos) <= EPS;

    if (isSameDir) {
      // 距离开仓 >= 60s 且与上次加仓间隔 > 5s 视为独立加仓逻辑事件
      if (f.timeMs - st.openTimeMs >= 60_000 && f.timeMs - st.lastAddMs > 5_000) {
        st.addCount += 1;
        st.lastAddMs = f.timeMs;
        if (st.avgEntryPx > EPS) {
          const sgn = st.direction === 'long' ? 1 : -1;
          const uPct = (sgn * (f.px - st.avgEntryPx)) / st.avgEntryPx;
          if (uPct <= -0.015) {
            st.losingAddCount += 1;
          }
        }
      }
      const nextQty = st.qty + f.sz;
      if (nextQty > EPS) {
        st.avgEntryPx = (st.avgEntryPx * st.qty + f.px * f.sz) / nextQty;
      }
      st.qty = nextQty;
      st.entryNotional += f.px * f.sz;
      st.realizedPnl += f.closedPnl;
    } else if (closedFlat) {
      st.realizedPnl += f.closedPnl;
      finalizeRt(st, f.timeMs);
      openByCoin.delete(f.coin);
    } else if (flipped) {
      const closeRatio = Math.min(1, Math.abs(f.startPos) / Math.max(f.sz, EPS));
      st.realizedPnl += f.closedPnl * closeRatio;
      finalizeRt(st, f.timeMs);
      const newQty = Math.abs(endPos);
      openByCoin.set(f.coin, {
        openedBefore: false,
        openTimeMs: f.timeMs,
        direction: endPos > 0 ? 'long' : 'short',
        qty: newQty,
        avgEntryPx: f.px,
        entryNotional: newQty * f.px,
        realizedPnl: 0,
        lastAddMs: f.timeMs,
        addCount: 0,
        losingAddCount: 0,
      });
    } else {
      st.qty = Math.abs(endPos);
      st.realizedPnl += f.closedPnl;
    }
  }

  // 未平仓轮次中的独立加仓也纳入马丁统计
  for (const st of openByCoin.values()) {
    if (!st.openedBefore) {
      totalAdds += st.addCount;
      losingAdds += st.losingAddCount;
    }
  }

  const pageCompleteRtCount = completeGrossList.length;
  const completeRtCount30d = completeGrossList.filter((r) => r.closeTimeMs >= cutoff30dMs).length;
  const coarseGrossEqBps =
    pageCompleteRtCount > 0
      ? completeGrossList.reduce((s, r) => s + r.grossBps, 0) / pageCompleteRtCount
      : 0;
  const ntlSum = completeGrossList.reduce((s, r) => s + r.refNotional, 0);
  const coarseGrossNtlBps =
    ntlSum > EPS
      ? completeGrossList.reduce((s, r) => s + r.refNotional * r.grossBps, 0) / ntlSum
      : coarseGrossEqBps;

  return {
    completeRtCount30d,
    pageCompleteRtCount,
    coarseGrossEqBps,
    coarseGrossNtlBps,
    totalAdds,
    losingAdds,
  };
}

/**
 * L2-V3 轻量初检纯函数（零额外 REST 五重止血剪枝，v3.0.0-arena-fusion / koi-exp-10）：
 * 复用单页 2000 笔 fills 拦截 span<14d / ops>15 / selfLiq>0 / 粗毛利<15bps / 重度马丁>=50%，
 * 同时将低频静默期放宽至 12d 防误杀大波段真锦鲤。
 */
export function evaluateL2Screen(params: {
  rawFillsPage: RawHlUserFill[];
  snapshot: ComputedPositionSnapshot;
  nowMs: number;
  traderAddress?: string;
}): L2ScreenResult {
  const { rawFillsPage, snapshot, nowMs } = params;
  const traderLower = params.traderAddress?.trim().toLowerCase() ?? '';
  const pruneReasons: string[] = [];

  const perpFills: L2PerpFillLite[] = [];

  let rebateCount = 0;
  let selfLiquidationCount = 0;
  let minTimeMs = Infinity;
  let maxTimeMs = 0;

  for (const f of rawFillsPage) {
    const t = Number(f.time);
    const fee = Number(f.fee ?? 0);
    if (Number.isFinite(t) && t > 0) {
      if (t < minTimeMs) minTimeMs = t;
      if (t > maxTimeMs) maxTimeMs = t;
    }
    if (Number.isFinite(fee) && fee < 0) {
      rebateCount += 1;
    }

    const liqUser =
      f.liquidation &&
      typeof f.liquidation === 'object' &&
      typeof f.liquidation.liquidatedUser === 'string'
        ? f.liquidation.liquidatedUser.trim().toLowerCase()
        : '';
    const isSelfLiq = traderLower !== '' && liqUser !== '' && liqUser === traderLower;
    if (isSelfLiq) {
      selfLiquidationCount += 1;
    }

    const { marketType } = parseMarketTypeAndDex(String(f.coin ?? ''));
    if (marketType === 'spot') continue;

    const px = Number(f.px);
    const sz = Number(f.sz);
    const startPos = Number(f.startPosition ?? 0);
    const closedPnl = Number(f.closedPnl ?? 0);
    if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(sz) || sz <= 0 || !Number.isFinite(t) || t <= 0) {
      continue;
    }
    perpFills.push({
      coin: f.coin,
      side: f.side === 'B' ? 'B' : 'A',
      px,
      sz,
      startPos: Number.isFinite(startPos) ? startPos : 0,
      closedPnl: Number.isFinite(closedPnl) ? closedPnl : 0,
      fee: Number.isFinite(fee) ? fee : 0,
      timeMs: t,
      isSelfLiq,
    });
  }

  const pageFillCount = rawFillsPage.length;
  const spanDays =
    pageFillCount >= 2 && Number.isFinite(minTimeMs) && maxTimeMs > minTimeMs
      ? (maxTimeMs - minTimeMs) / DAY_MS
      : 0;
  const rebateRatio = pageFillCount > 0 ? rebateCount / pageFillCount : 0;

  const sortedPerp = [...perpFills].sort((a, b) => a.timeMs - b.timeMs);
  const lastOpByCoinSide = new Map<string, number>();
  let opsCount = 0;
  for (const f of sortedPerp) {
    const key = `${f.coin}:${f.side}`;
    const prev = lastOpByCoinSide.get(key);
    if (prev === undefined || f.timeMs - prev > 5_000) {
      opsCount += 1;
      lastOpByCoinSide.set(key, f.timeMs);
    }
  }
  const effectiveSpanDays = Math.max(spanDays, 1);
  const opsPerDay = opsCount / effectiveSpanDays;

  const hasRecent7dPerpFill = sortedPerp.some((f) => f.timeMs >= nowMs - 7 * DAY_MS);
  const hasRecent12dPerpFill = sortedPerp.some((f) => f.timeMs >= nowMs - 12 * DAY_MS);
  const rtStats = analyzeL2RoundTrips(sortedPerp, nowMs - 30 * DAY_MS);
  const completeRtCount30d = rtStats.completeRtCount30d;
  const l2LosingAddRatio =
    rtStats.totalAdds > 0 ? rtStats.losingAdds / rtStats.totalAdds : 0;

  if (pageFillCount >= HL_USER_FILLS_PAGE_LIMIT && spanDays < 10) {
    pruneReasons.push('l2_2k_span_lt_10d');
  }
  if (pageFillCount > 0 && spanDays < 14) {
    pruneReasons.push('l2_span_lt_14d');
  }
  if (rebateRatio >= 0.25) {
    pruneReasons.push('l2_rebate_mm');
  }
  if (opsPerDay > 15) {
    pruneReasons.push('l2_ops_per_day_gt_15');
  }
  if (selfLiquidationCount > 0) {
    pruneReasons.push('l2_self_liquidation');
  }
  if (
    rtStats.pageCompleteRtCount >= 5 &&
    Math.max(rtStats.coarseGrossEqBps, rtStats.coarseGrossNtlBps) < 15
  ) {
    pruneReasons.push('l2_coarse_gross_lt_15bps');
  }
  if (rtStats.totalAdds >= 6 && l2LosingAddRatio >= 0.5) {
    pruneReasons.push('l2_heavy_martingale');
  }
  if (snapshot.effectiveAccountValueNum < 10_000) {
    pruneReasons.push('l2_effective_av_lt_10k');
  }
  if (snapshot.row.unrealized_pnl_ratio <= -0.15) {
    pruneReasons.push('l2_floating_loss_account');
  }
  if (
    snapshot.row.perp_unrealized_pnl_ratio <= -0.25 &&
    Math.abs(snapshot.totalUnrealizedPnlNum) >= 5_000
  ) {
    pruneReasons.push('l2_floating_loss_perp_margin');
  }
  if (
    snapshot.worstPositionPricePnlRatio !== null &&
    snapshot.worstPositionPricePnlRatio <= -0.12
  ) {
    pruneReasons.push('l2_floating_loss_single_pos');
  }
  if (
    snapshot.row.spot_perp_hedge_ratio !== null &&
    snapshot.row.spot_perp_hedge_ratio >= 0.35
  ) {
    pruneReasons.push('l2_spot_perp_hedge');
  }
  if (!hasRecent12dPerpFill) {
    pruneReasons.push('l2_no_recent_12d_perp_fills');
  }
  if (completeRtCount30d < 3) {
    pruneReasons.push('l2_complete_rt_30d_lt_3');
  }

  return {
    passed: pruneReasons.length === 0,
    pruneReasons,
    metrics: {
      pageFillCount,
      perpFillCount: perpFills.length,
      spanDays: Number(spanDays.toFixed(2)),
      rebateRatio: Number(rebateRatio.toFixed(4)),
      opsPerDay: Number(opsPerDay.toFixed(2)),
      completeRtCount30d,
      pageCompleteRtCount: rtStats.pageCompleteRtCount,
      hasRecent7dPerpFill,
      hasRecent12dPerpFill,
      selfLiquidationCount,
      coarseGrossEqBps: Number(rtStats.coarseGrossEqBps.toFixed(2)),
      coarseGrossNtlBps: Number(rtStats.coarseGrossNtlBps.toFixed(2)),
      l2TotalAdds: rtStats.totalAdds,
      l2LosingAddRatio: Number(l2LosingAddRatio.toFixed(4)),
      effectiveAccountValue: Number(snapshot.effectiveAccountValueNum.toFixed(2)),
      accountValue: Number(snapshot.accountValueNum.toFixed(2)),
      unrealizedPnlRatio: snapshot.row.unrealized_pnl_ratio,
      perpUnrealizedPnlRatio: snapshot.row.perp_unrealized_pnl_ratio,
      worstPositionPricePnlRatio:
        snapshot.worstPositionPricePnlRatio !== null
          ? Number(snapshot.worstPositionPricePnlRatio.toFixed(4))
          : null,
      spotPerpHedgeRatio: snapshot.row.spot_perp_hedge_ratio,
      perpNetDeltaRatio: snapshot.row.perp_net_delta_ratio,
    },
  };
}

export interface RunL2BatchResult {
  checkedCount: number;
  passedCount: number;
  prunedCount: number;
  failedCount: number;
  passedAddresses: string[];
}

/**
 * 并发 Worker 池运行 L2 轻检剪枝：
 * - 单地址内 userFills + userAbstraction + clearinghouseState 并发发起
 * - 多地址间按 concurrency 并发推进，全局 AIMD 令牌桶统一控流
 */
export async function runL2CandidateScreening(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  maxCandidates?: number;
  minCandidates?: number;
  targetPassedTotal?: number;
  concurrency?: number;
  /** L2 剪枝地址冷却重入天数（默认 14d，期满后可随最新优先级重新进入 L2 评估） */
  prunedCooldownDays?: number;
  nowMs?: number;
  abstractionCache?: UserAbstractionCache;
  markPricesByCoin?: Map<string, number>;
  onLog?: LogFn;
}): Promise<RunL2BatchResult> {
  const onLog = params.onLog ?? defaultLog;
  const maxCandidates = Math.max(1, params.maxCandidates ?? 150);
  const minCandidates = Math.min(maxCandidates, params.minCandidates ?? 120);
  const targetPassedTotal = params.targetPassedTotal ?? 70;
  const concurrency = Math.max(1, params.concurrency ?? DEFAULT_SYNC_CONCURRENCY);
  const prunedCooldownDays = Math.max(1, params.prunedCooldownDays ?? 14);
  const batchNowMs = params.nowMs ?? Date.now();
  const cooldownCutoffMs = batchNowMs - prunedCooldownDays * DAY_MS;
  const cache = params.abstractionCache ?? new UserAbstractionCache();

  const existingRes = await params.pg.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
       FROM radar.trader_candidates
      WHERE network = $1
        AND discovery_source = 'trades_slice_funnel'
        AND backfill_status IN ('l2_passed', 'backfilled')`,
    [params.network],
  );
  let totalPassedSoFar = Number(existingRes.rows[0]?.cnt ?? 0);

  const queueRes = await params.pg.query<{
    address: string;
    discovery_source: string;
    priority_score: number;
  }>(
    `SELECT address, discovery_source, priority_score
       FROM radar.trader_candidates
      WHERE network = $1
        AND (
          backfill_status IN ('discovered', 'queued')
          OR (
            backfill_status = 'l2_pruned'
            AND COALESCE((metrics_snapshot->>'l2CheckedAtMs')::bigint, 0) <= $3
          )
        )
      ORDER BY CASE WHEN backfill_status IN ('discovered', 'queued') THEN 0 ELSE 1 END ASC,
               CASE WHEN discovery_source = 'trades_slice_funnel' THEN 0 ELSE 1 END ASC,
               priority_score DESC
      LIMIT $2`,
    [params.network, maxCandidates, cooldownCutoffMs],
  );

  let checkedCount = 0;
  let passedCount = 0;
  let prunedCount = 0;
  let failedCount = 0;
  const passedAddresses: string[] = [];

  await runConcurrentPool(
    queueRes.rows,
    concurrency,
    async (item) => {
      const addr = item.address.toLowerCase();
      try {
        await params.pg.query(
          `UPDATE radar.trader_candidates
              SET backfill_status = 'l2_checking',
                  backfill_attempts = backfill_attempts + 1,
                  updated_at = NOW()
            WHERE network = $1 AND address = $2`,
          [params.network, addr],
        );

        const [rawFillsPage, snapshot] = await Promise.all([
          params.hlClient.getUserFills(addr, true),
          syncTraderPositionSnapshot({
            hlClient: params.hlClient,
            ch: params.ch,
            pg: params.pg,
            network: params.network,
            traderAddress: addr,
            abstractionCache: cache,
            markPricesByCoin: params.markPricesByCoin,
            onLog,
          }),
        ]);

        const nowMs = Date.now();
        const screen = evaluateL2Screen({
          rawFillsPage: Array.isArray(rawFillsPage) ? rawFillsPage : [],
          snapshot,
          nowMs,
          traderAddress: addr,
        });

        const nextStatus = screen.passed ? 'l2_passed' : 'l2_pruned';
        await params.pg.query(
          `UPDATE radar.trader_candidates
              SET backfill_status = $3,
                  metrics_snapshot = radar.trader_candidates.metrics_snapshot || $4::jsonb,
                  updated_at = NOW()
            WHERE network = $1 AND address = $2`,
          [
            params.network,
            addr,
            nextStatus,
            JSON.stringify({
              l2CheckedAtMs: nowMs,
              l2Passed: screen.passed,
              l2PruneReasons: screen.pruneReasons,
              l2Metrics: screen.metrics,
            }),
          ],
        );

        checkedCount += 1;
        if (screen.passed) {
          passedCount += 1;
          if (item.discovery_source === 'trades_slice_funnel') {
            totalPassedSoFar += 1;
          }
          passedAddresses.push(addr);
        } else {
          prunedCount += 1;
        }

        if (checkedCount % 20 === 0) {
          onLog('info', `L2 并发轻检进度: ${checkedCount}/${queueRes.rows.length}`, {
            concurrency,
            passedCount,
            prunedCount,
            totalPassedSoFar,
            limiter: params.hlClient.rateLimiter.getMetrics(),
          });
        }
      } catch (err) {
        failedCount += 1;
        const message = err instanceof Error ? err.message : String(err);
        onLog('warn', `L2 轻检地址异常: ${addr}`, { error: message });
        await params.pg.query(
          `UPDATE radar.trader_candidates
              SET backfill_status = 'discovered',
                  metrics_snapshot = radar.trader_candidates.metrics_snapshot || $3::jsonb,
                  updated_at = NOW()
            WHERE network = $1 AND address = $2`,
          [params.network, addr, JSON.stringify({ l2LastError: message.slice(0, 300) })],
        );
      }
    },
    {
      shouldStop: () => checkedCount >= minCandidates && totalPassedSoFar >= targetPassedTotal,
    },
  );

  onLog('info', 'L2 并发轻检剪枝批次完成', {
    concurrency,
    checkedCount,
    passedCount,
    prunedCount,
    failedCount,
    totalPassedSoFar,
  });

  return {
    checkedCount,
    passedCount,
    prunedCount,
    failedCount,
    passedAddresses,
  };
}

/* =========================== L3 逆向分段 90d 深度回溯 =========================== */

export interface ReverseFillsBackfillResult {
  rows: HlTraderFillRow[];
  earliestMs: number | null;
  latestMs: number | null;
  truncated: boolean;
  segmentsCompleted: number;
  pagesFetched: number;
}

/**
 * 纯调度核心：逆向分段拉取单个交易者 90d 聚合历史成交（[T-30d,T] → [T-60d,T-30d) → [T-90d,T-60d)）
 * 唯一调用 userFillsByTime(aggregateByTime: true)，触达 10,000 条硬上限立即停更远段保护近端
 */
export async function fetchTraderFillsReverse90d(params: {
  fetchSegmentPage: (args: {
    user: string;
    startTime: number;
    endTime: number;
    aggregateByTime: true;
  }) => Promise<RawHlUserFill[]>;
  network: NetworkMode;
  traderAddress: string;
  nowMs?: number;
  totalDays?: number;
  segmentDays?: number;
  maxTotalFills?: number;
}): Promise<ReverseFillsBackfillResult> {
  const nowMs = params.nowMs ?? Date.now();
  const maxTotalFills = params.maxTotalFills ?? HL_USER_FILLS_HARD_CAP;
  const segments = buildReverseBackfillSegments(
    nowMs,
    params.totalDays ?? 90,
    params.segmentDays ?? 30,
  );
  const ingestedAtMs = nowMs;
  const byTid = new Map<number, HlTraderFillRow>();

  let truncated = false;
  let segmentsCompleted = 0;
  let pagesFetched = 0;

  for (const seg of segments) {
    if (byTid.size >= maxTotalFills) {
      truncated = true;
      break;
    }

    let cursor = seg.startTimeMs;
    let segPages = 0;

    while (cursor <= seg.endTimeMs && segPages < 6) {
      if (byTid.size >= maxTotalFills) {
        truncated = true;
        break;
      }

      segPages += 1;
      pagesFetched += 1;
      const batch = await params.fetchSegmentPage({
        user: params.traderAddress.toLowerCase(),
        startTime: cursor,
        endTime: seg.endTimeMs,
        aggregateByTime: true,
      });

      if (!Array.isArray(batch) || batch.length === 0) {
        break;
      }

      let maxTimeInBatch = cursor;
      for (const raw of batch) {
        const normalized = normalizeHlTraderFill({
          raw,
          network: params.network,
          traderAddress: params.traderAddress,
          ingestedAtMs,
        });
        if (!normalized) continue;
        if (normalized.fill_time_ms > maxTimeInBatch) {
          maxTimeInBatch = normalized.fill_time_ms;
        }
        if (byTid.size < maxTotalFills || byTid.has(normalized.tid)) {
          byTid.set(normalized.tid, normalized);
        } else {
          truncated = true;
        }
      }

      if (byTid.size >= maxTotalFills) {
        truncated = true;
        break;
      }

      if (batch.length < HL_USER_FILLS_PAGE_LIMIT) {
        break;
      }

      const nextCursor = maxTimeInBatch + 1;
      if (nextCursor <= cursor) {
        truncated = true;
        break;
      }
      cursor = nextCursor;
    }

    if (segPages >= 6 && cursor <= seg.endTimeMs) {
      truncated = true;
    }
    segmentsCompleted += 1;
    if (truncated) break;
  }

  const rows = [...byTid.values()].sort(
    (a, b) => a.fill_time_ms - b.fill_time_ms || a.tid - b.tid,
  );
  const earliestMs = rows.length > 0 ? rows[0]!.fill_time_ms : null;
  const latestMs = rows.length > 0 ? rows[rows.length - 1]!.fill_time_ms : null;

  return {
    rows,
    earliestMs,
    latestMs,
    truncated,
    segmentsCompleted,
    pagesFetched,
  };
}

export interface BackfillSingleTraderResult {
  traderAddress: string;
  fillsWritten: number;
  ledgerWritten: number;
  fundingWritten: number;
  earliestFillMs: number | null;
  latestFillMs: number | null;
  fillsTruncated: boolean;
}

/**
 * 对单个地址执行 L3 完整/增量深度回溯（单地址内 fills + ledger + userFunding + snapshot 并行拉取！）
 */
export async function backfillSingleTrader90d(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  traderAddress: string;
  abstractionCache?: UserAbstractionCache;
  markPricesByCoin?: Map<string, number>;
  ensureSnapshot?: boolean;
  incrementalOnly?: boolean;
  /** 完整回溯天数（默认 90，钉制 1..365；仅 full 模式生效） */
  totalDays?: number;
  nowMs?: number;
  onLog?: LogFn;
}): Promise<BackfillSingleTraderResult> {
  const addr = params.traderAddress.toLowerCase();
  const nowMs = params.nowMs ?? Date.now();
  const totalDays = Math.max(1, Math.min(365, Math.round(params.totalDays ?? 90)));
  const runStartedAt = new Date();
  const ingestedAtMs = Date.now();

  if (!params.incrementalOnly) {
    await params.pg.query(
      `UPDATE radar.trader_candidates
          SET backfill_status = 'backfilling',
              backfill_attempts = backfill_attempts + 1,
              updated_at = NOW()
        WHERE network = $1 AND address = $2`,
      [params.network, addr],
    );
  }

  const fillsTask = async (): Promise<ReverseFillsBackfillResult> => {
    if (params.incrementalOnly) {
      const wm = await getSyncWatermark(params.pg, 'hl_trader_fills', params.network, addr);
      const startTime =
        wm?.last_synced_time_ms && wm.last_synced_time_ms > 0
          ? Math.max(nowMs - 90 * DAY_MS, wm.last_synced_time_ms + 1)
          : nowMs - 30 * DAY_MS;
      const batch = await params.hlClient.getUserFillsByTime({
        user: addr,
        startTime,
        endTime: nowMs,
        aggregateByTime: true,
      });
      const rows: HlTraderFillRow[] = [];
      for (const raw of Array.isArray(batch) ? batch : []) {
        const normalized = normalizeHlTraderFill({
          raw,
          network: params.network,
          traderAddress: addr,
          ingestedAtMs,
        });
        if (normalized) rows.push(normalized);
      }
      rows.sort((a, b) => a.fill_time_ms - b.fill_time_ms || a.tid - b.tid);
      return {
        rows,
        earliestMs: rows[0]?.fill_time_ms ?? null,
        latestMs: rows[rows.length - 1]?.fill_time_ms ?? null,
        truncated: false,
        segmentsCompleted: 1,
        pagesFetched: 1,
      };
    }

    return fetchTraderFillsReverse90d({
      fetchSegmentPage: (args) => params.hlClient.getUserFillsByTime(args),
      network: params.network,
      traderAddress: addr,
      nowMs,
      totalDays,
    });
  };

  const ledgerTask = async (): Promise<HlTraderLedgerUpdateRow[]> => {
    const wm = params.incrementalOnly
      ? await getSyncWatermark(params.pg, 'hl_trader_ledger', params.network, addr)
      : null;
    const startTime =
      wm?.last_synced_time_ms && wm.last_synced_time_ms > 0
        ? wm.last_synced_time_ms + 1
        : nowMs - 180 * DAY_MS;

    const ledgerRaw = await params.hlClient.getUserNonFundingLedgerUpdates({
      user: addr,
      startTime,
      endTime: nowMs,
    });
    const ledgerRows: HlTraderLedgerUpdateRow[] = [];
    for (const item of Array.isArray(ledgerRaw) ? ledgerRaw : []) {
      const row = normalizeHlLedgerUpdate({
        raw: item,
        network: params.network,
        traderAddress: addr,
        ingestedAtMs,
      });
      if (row) ledgerRows.push(row);
    }
    ledgerRows.sort((a, b) => a.event_time_ms - b.event_time_ms);
    return ledgerRows;
  };

  const fundingTask = async (): Promise<{
    rows: HlTraderFundingPaymentRow[];
    pages: number;
  }> => {
    const wm = params.incrementalOnly
      ? await getSyncWatermark(params.pg, 'hl_trader_funding', params.network, addr)
      : null;
    let fundingCursor =
      wm?.last_synced_time_ms && wm.last_synced_time_ms > 0
        ? wm.last_synced_time_ms + 1
        : nowMs - Math.max(90, totalDays) * DAY_MS;
    const fundingMap = new Map<string, HlTraderFundingPaymentRow>();
    let fundingPages = 0;

    while (fundingCursor <= nowMs && fundingPages < 12) {
      fundingPages += 1;
      const batch = await params.hlClient.getUserFunding({
        user: addr,
        startTime: fundingCursor,
        endTime: nowMs,
      });
      if (!Array.isArray(batch) || batch.length === 0) break;

      let maxTime = fundingCursor;
      for (const item of batch) {
        const row = normalizeHlUserFundingPayment({
          raw: item,
          network: params.network,
          traderAddress: addr,
          ingestedAtMs,
        });
        if (!row) continue;
        if (row.funding_time_ms > maxTime) maxTime = row.funding_time_ms;
        fundingMap.set(`${row.funding_time_ms}:${row.coin}`, row);
      }

      if (batch.length < HL_USER_FUNDING_PAGE_LIMIT) break;
      const nextCursor = maxTime + 1;
      if (nextCursor <= fundingCursor) break;
      fundingCursor = nextCursor;
    }

    return {
      rows: [...fundingMap.values()].sort((a, b) => a.funding_time_ms - b.funding_time_ms),
      pages: fundingPages,
    };
  };

  const snapshotTask = async (): Promise<void> => {
    if (!params.ensureSnapshot) return;
    const existingSnap = await getSyncWatermark(
      params.pg,
      'hl_position_snapshots',
      params.network,
      addr,
    );
    if (!existingSnap) {
      await syncTraderPositionSnapshot({
        hlClient: params.hlClient,
        ch: params.ch,
        pg: params.pg,
        network: params.network,
        traderAddress: addr,
        abstractionCache: params.abstractionCache ?? new UserAbstractionCache(),
        markPricesByCoin: params.markPricesByCoin,
        onLog: params.onLog,
      });
    }
  };

  // 单地址内 4 条互不冲突的子请求并发拉取（共用全局 AIMD 令牌桶）
  const [fillsRes, ledgerRows, fundingRes] = await Promise.all([
    fillsTask(),
    ledgerTask(),
    fundingTask(),
    snapshotTask(),
  ]);

  for (let i = 0; i < fillsRes.rows.length; i += 1_000) {
    await params.ch.insert({
      table: 'echelonfi.hl_trader_fills',
      values: fillsRes.rows.slice(i, i + 1_000),
      format: 'JSONEachRow',
    });
  }
  for (let i = 0; i < ledgerRows.length; i += 1_000) {
    await params.ch.insert({
      table: 'echelonfi.hl_trader_ledger_updates',
      values: ledgerRows.slice(i, i + 1_000),
      format: 'JSONEachRow',
    });
  }
  for (let i = 0; i < fundingRes.rows.length; i += 1_000) {
    await params.ch.insert({
      table: 'echelonfi.hl_trader_funding_payments',
      values: fundingRes.rows.slice(i, i + 1_000),
      format: 'JSONEachRow',
    });
  }

  await Promise.all([
    upsertSyncWatermark(params.pg, {
      taskType: 'hl_trader_fills',
      network: params.network,
      scopeKey: addr,
      earliestCoveredTimeMs: fillsRes.earliestMs,
      lastSyncedTimeMs: fillsRes.latestMs,
      status: 'ok',
      recordsAdded: fillsRes.rows.length,
      runStartedAt,
      runFinishedAt: new Date(),
      meta: {
        truncated: fillsRes.truncated,
        segmentsCompleted: fillsRes.segmentsCompleted,
        pagesFetched: fillsRes.pagesFetched,
        ...(params.incrementalOnly ? {} : { coverageStartMs: nowMs - totalDays * DAY_MS }),
      },
    }),
    upsertSyncWatermark(params.pg, {
      taskType: 'hl_trader_ledger',
      network: params.network,
      scopeKey: addr,
      earliestCoveredTimeMs: ledgerRows[0]?.event_time_ms ?? null,
      lastSyncedTimeMs: ledgerRows[ledgerRows.length - 1]?.event_time_ms ?? null,
      status: 'ok',
      recordsAdded: ledgerRows.length,
      runStartedAt,
      runFinishedAt: new Date(),
    }),
    upsertSyncWatermark(params.pg, {
      taskType: 'hl_trader_funding',
      network: params.network,
      scopeKey: addr,
      earliestCoveredTimeMs: fundingRes.rows[0]?.funding_time_ms ?? null,
      lastSyncedTimeMs: fundingRes.rows[fundingRes.rows.length - 1]?.funding_time_ms ?? null,
      status: 'ok',
      recordsAdded: fundingRes.rows.length,
      runStartedAt,
      runFinishedAt: new Date(),
      meta: { pages: fundingRes.pages },
    }),
  ]);

  if (params.incrementalOnly) {
    await params.pg.query(
      `UPDATE radar.trader_candidates
          SET fills_earliest_ms = CASE
                WHEN $3::bigint IS NULL THEN fills_earliest_ms
                WHEN fills_earliest_ms IS NULL THEN $3::bigint
                ELSE LEAST(fills_earliest_ms, $3::bigint)
              END,
              fills_latest_ms = CASE
                WHEN $4::bigint IS NULL THEN fills_latest_ms
                WHEN fills_latest_ms IS NULL THEN $4::bigint
                ELSE GREATEST(fills_latest_ms, $4::bigint)
              END,
              fills_count_90d = fills_count_90d + $5,
              updated_at = NOW()
        WHERE network = $1 AND address = $2`,
      [params.network, addr, fillsRes.earliestMs, fillsRes.latestMs, fillsRes.rows.length],
    );
  } else {
    await params.pg.query(
      `UPDATE radar.trader_candidates
          SET backfill_status = 'backfilled',
              fills_earliest_ms = $3,
              fills_latest_ms = $4,
              fills_count_90d = $5,
              fills_truncated = $6,
              updated_at = NOW()
        WHERE network = $1 AND address = $2`,
      [
        params.network,
        addr,
        fillsRes.earliestMs,
        fillsRes.latestMs,
        fillsRes.rows.length,
        fillsRes.truncated,
      ],
    );
  }

  return {
    traderAddress: addr,
    fillsWritten: fillsRes.rows.length,
    ledgerWritten: ledgerRows.length,
    fundingWritten: fundingRes.rows.length,
    earliestFillMs: fillsRes.earliestMs,
    latestFillMs: fillsRes.latestMs,
    fillsTruncated: fillsRes.truncated,
  };
}

export interface RunL3BatchResult {
  tradersBackfilled: number;
  tradersSkippedAlreadyDone: number;
  tradersFailed: number;
  totalFillsWritten: number;
  totalLedgerWritten: number;
  totalFundingWritten: number;
  truncatedTraders: number;
}

/** 并发 Worker 池批量运行 L3 深度回溯 */
export async function runL3TraderBackfillBatch(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  maxTraders?: number;
  legacyAnchorsLimit?: number;
  concurrency?: number;
  /** 若提供具体地址列表则直接针对这批地址回溯（常用于增量/指定锚点补采） */
  explicitAddresses?: string[];
  incrementalOnly?: boolean;
  abstractionCache?: UserAbstractionCache;
  markPricesByCoin?: Map<string, number>;
  onLog?: LogFn;
}): Promise<RunL3BatchResult> {
  const onLog = params.onLog ?? defaultLog;
  const maxTraders = Math.max(1, params.maxTraders ?? 80);
  const legacyAnchorsLimit = Math.max(0, Math.min(maxTraders, params.legacyAnchorsLimit ?? 20));
  const concurrency = Math.max(1, params.concurrency ?? DEFAULT_SYNC_CONCURRENCY);
  const cache = params.abstractionCache ?? new UserAbstractionCache();

  let targets: Array<{ address: string; needsSnapshot: boolean }> = [];
  let alreadyDoneCount = 0;

  if (params.explicitAddresses && params.explicitAddresses.length > 0) {
    targets = [...new Set(params.explicitAddresses.map((a) => a.toLowerCase()))].map((address) => ({
      address,
      needsSnapshot: !params.incrementalOnly,
    }));
  } else {
    const alreadyDoneRes = await params.pg.query<{ address: string }>(
      `SELECT address FROM radar.trader_candidates
        WHERE network = $1 AND backfill_status = 'backfilled'`,
      [params.network],
    );
    const alreadyDoneSet = new Set(alreadyDoneRes.rows.map((r) => r.address.toLowerCase()));
    alreadyDoneCount = alreadyDoneSet.size;
    const remainBudget = Math.max(0, maxTraders - alreadyDoneSet.size);

    if (remainBudget === 0) {
      onLog('info', `L3 已有 ${alreadyDoneSet.size} 名已回溯候选，达到目标 ${maxTraders}，跳过`);
      return {
        tradersBackfilled: 0,
        tradersSkippedAlreadyDone: alreadyDoneSet.size,
        tradersFailed: 0,
        totalFillsWritten: 0,
        totalLedgerWritten: 0,
        totalFundingWritten: 0,
        truncatedTraders: 0,
      };
    }

    const picked = new Set<string>(alreadyDoneSet);

    const l2PassedRes = await params.pg.query<{ address: string }>(
      `SELECT address
         FROM radar.trader_candidates
        WHERE network = $1
          AND backfill_status = 'l2_passed'
        ORDER BY priority_score DESC
        LIMIT $2`,
      [params.network, remainBudget],
    );
    for (const r of l2PassedRes.rows) {
      const addr = r.address.toLowerCase();
      if (!picked.has(addr) && targets.length < remainBudget) {
        picked.add(addr);
        targets.push({ address: addr, needsSnapshot: false });
      }
    }

    if (legacyAnchorsLimit > 0 && targets.length < remainBudget) {
      const legacyNeed = Math.min(legacyAnchorsLimit, remainBudget - targets.length);
      const legacyRes = await params.pg.query<{ address: string }>(
        `SELECT address
           FROM radar.trader_candidates
          WHERE network = $1
            AND (discovery_source = 'legacy_migration' OR (metrics_snapshot->>'legacyWhaleAnchor') = 'true')
            AND backfill_status <> 'backfilled'
          ORDER BY COALESCE((metrics_snapshot->>'legacyScore')::double precision, priority_score) DESC
          LIMIT $2`,
        [params.network, legacyNeed * 2],
      );
      let addedLegacy = 0;
      for (const r of legacyRes.rows) {
        const addr = r.address.toLowerCase();
        if (!picked.has(addr) && addedLegacy < legacyNeed && targets.length < remainBudget) {
          picked.add(addr);
          targets.push({ address: addr, needsSnapshot: true });
          addedLegacy += 1;
        }
      }
    }

    if (targets.length < remainBudget) {
      const extraNeed = remainBudget - targets.length;
      const fallbackRes = await params.pg.query<{ address: string }>(
        `SELECT address
           FROM radar.trader_candidates
          WHERE network = $1
            AND backfill_status IN ('discovered', 'l2_pruned')
            AND COALESCE((metrics_snapshot->'l2Metrics'->>'rebateRatio')::double precision, 0) < 0.25
            AND COALESCE((metrics_snapshot->'l2Metrics'->>'opsPerDay')::double precision, 0) <= 15
            AND COALESCE((metrics_snapshot->'l2Metrics'->>'selfLiquidationCount')::integer, 0) = 0
          ORDER BY CASE WHEN backfill_status = 'discovered' THEN 0 ELSE 1 END ASC,
                   COALESCE((metrics_snapshot->'l2Metrics'->>'effectiveAccountValue')::double precision, 0) DESC,
                   priority_score DESC
          LIMIT $2`,
        [params.network, extraNeed * 2],
      );
      for (const r of fallbackRes.rows) {
        const addr = r.address.toLowerCase();
        if (!picked.has(addr) && targets.length < remainBudget) {
          picked.add(addr);
          targets.push({ address: addr, needsSnapshot: true });
        }
      }
    }
  }

  onLog('info', '开始 L3 并发逆向分段 90d 深度回溯', {
    targetCount: targets.length,
    concurrency,
    alreadyBackfilled: alreadyDoneCount,
    incrementalOnly: Boolean(params.incrementalOnly),
  });

  let tradersBackfilled = 0;
  let tradersFailed = 0;
  let totalFillsWritten = 0;
  let totalLedgerWritten = 0;
  let totalFundingWritten = 0;
  let truncatedTraders = 0;

  await runConcurrentPool(targets, concurrency, async (t) => {
    try {
      const res = await backfillSingleTrader90d({
        hlClient: params.hlClient,
        ch: params.ch,
        pg: params.pg,
        network: params.network,
        traderAddress: t.address,
        abstractionCache: cache,
        markPricesByCoin: params.markPricesByCoin,
        ensureSnapshot: t.needsSnapshot,
        incrementalOnly: params.incrementalOnly,
        onLog,
      });

      tradersBackfilled += 1;
      totalFillsWritten += res.fillsWritten;
      totalLedgerWritten += res.ledgerWritten;
      totalFundingWritten += res.fundingWritten;
      if (res.fillsTruncated) truncatedTraders += 1;

      if (tradersBackfilled % 10 === 0) {
        onLog('info', `L3 并发深度回溯进度: ${tradersBackfilled}/${targets.length}`, {
          totalFillsWritten,
          totalLedgerWritten,
          totalFundingWritten,
          truncatedTraders,
          limiter: params.hlClient.rateLimiter.getMetrics(),
        });
      }
    } catch (err) {
      tradersFailed += 1;
      const message = err instanceof Error ? err.message : String(err);
      onLog('warn', `L3 回溯失败: ${t.address}`, { error: message });
      if (!params.incrementalOnly) {
        await params.pg.query(
          `UPDATE radar.trader_candidates
              SET backfill_status = 'failed',
                  metrics_snapshot = radar.trader_candidates.metrics_snapshot || $3::jsonb,
                  updated_at = NOW()
            WHERE network = $1 AND address = $2`,
          [params.network, t.address, JSON.stringify({ l3LastError: message.slice(0, 300) })],
        );
      }
    }
  });

  onLog('info', 'L3 并发逆向分段 90d 深度回溯批次完成', {
    concurrency,
    tradersBackfilled,
    tradersSkippedAlreadyDone: alreadyDoneCount,
    tradersFailed,
    totalFillsWritten,
    totalLedgerWritten,
    totalFundingWritten,
    truncatedTraders,
  });

  return {
    tradersBackfilled,
    tradersSkippedAlreadyDone: alreadyDoneCount,
    tradersFailed,
    totalFillsWritten,
    totalLedgerWritten,
    totalFundingWritten,
    truncatedTraders,
  };
}

/* =========================== Stage 4C：非 Top 30 补采币种统计 =========================== */

export interface NonTop30ActiveCoin {
  coin: string;
  marketType: 'perp' | 'hip3_perp';
  totalNotionalUsd90d: number;
  distinctTraders: number;
  fillCount: number;
}

/** 统计 L3 已回溯候选池 90d 永续成交额中位于 Top 30 之外的最活跃非 Top 30 / HIP-3 币种 */
export async function findTopNonSlicePerpCoins(params: {
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  limit?: number;
  nowMs?: number;
}): Promise<NonTop30ActiveCoin[]> {
  const limit = Math.max(1, params.limit ?? 30);
  const nowMs = params.nowMs ?? Date.now();
  const fromMs = nowMs - 90 * DAY_MS;

  const coreRes = await params.pg.query<{ coin: string }>(
    `SELECT coin
       FROM data_center.slice_universe_coins
      WHERE network = $1
        AND is_active = TRUE
        AND tier IN ('core_anchor', 'dynamic_top30')`,
    [params.network],
  );
  const coreSet = new Set(coreRes.rows.map((r) => r.coin));

  const chRes = await params.ch.query({
    query: `
      SELECT
        coin,
        any(market_type) AS coin_market_type,
        round(sum(toFloat64(notional_usd)), 2) AS total_notional_usd_90d,
        toUInt32(uniqExact(trader_address)) AS distinct_traders,
        toUInt32(count()) AS fill_count
      FROM echelonfi.hl_trader_fills FINAL
      WHERE network = {network:String}
        AND market_type IN ('perp', 'hip3_perp')
        AND fill_time_ms >= {fromMs:Int64}
        AND fill_time_ms <= {nowMs:Int64}
      GROUP BY coin
      ORDER BY total_notional_usd_90d DESC
      LIMIT 120
    `,
    query_params: {
      network: params.network,
      fromMs,
      nowMs,
    },
    format: 'JSONEachRow',
  });

  const rows = await chRes.json<{
    coin: string;
    coin_market_type: 'perp' | 'hip3_perp';
    total_notional_usd_90d: string | number;
    distinct_traders: string | number;
    fill_count: string | number;
  }>();

  const result: NonTop30ActiveCoin[] = [];
  for (const r of rows) {
    if (!r.coin || coreSet.has(r.coin)) continue;
    result.push({
      coin: r.coin,
      marketType: r.coin_market_type === 'hip3_perp' ? 'hip3_perp' : 'perp',
      totalNotionalUsd90d: Number(r.total_notional_usd_90d ?? 0),
      distinctTraders: Number(r.distinct_traders ?? 0),
      fillCount: Number(r.fill_count ?? 0),
    });
    if (result.length >= limit) break;
  }

  return result;
}
