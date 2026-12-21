import {
  enforcePointInTime,
  enforcePointInTimeSync,
  HOUR_MS,
  MAX_LOOKBACK_FILLS,
} from './pit-source.js';
import type {
  DecisionFeatures,
  DecisionSignalInput,
  MarketRegime,
  PitCandle,
  PitFill,
  PitFunding,
  PointInTimeSource,
  SyncPointInTimeSource,
} from './types.js';

export const KOI_LOOKBACK_DAYS = 30;
const DAY_MS = 86_400_000;
/** 同币种同方向、间隔不超过该值的连续成交视为同一笔交易（拆单合并） */
const TRADE_MERGE_GAP_MS = 5_000;
/** 决策特征所需 1h 已收盘 K 线数量（6h 收益 + 24h 波动） */
const CANDLE_COUNT = 25;
/** 最近一根已收盘 K 线距 t 超过该值视为行情数据陈旧，不使用 */
const MAX_BAR_STALENESS_MS = 2 * HOUR_MS;
/** 资金费记录距 t 超过该值视为陈旧，不使用（HL 每小时结算） */
const MAX_FUNDING_STALENESS_MS = 3 * HOUR_MS;

interface MergedTrade {
  coin: string;
  side: 'B' | 'A';
  startMs: number;
  endMs: number;
  notional: number;
  closedPnl: number;
}

function mergeTrades(fills: readonly PitFill[]): MergedTrade[] {
  const trades: MergedTrade[] = [];
  const open = new Map<string, MergedTrade>();
  for (const f of fills) {
    const key = `${f.coin}:${f.side}`;
    const cur = open.get(key);
    const notional = Math.abs(f.px * f.sz);
    if (cur && f.timeMs - cur.endMs <= TRADE_MERGE_GAP_MS) {
      cur.endMs = f.timeMs;
      cur.notional += notional;
      cur.closedPnl += f.closedPnl;
    } else {
      const t: MergedTrade = {
        coin: f.coin,
        side: f.side,
        startMs: f.timeMs,
        endMs: f.timeMs,
        notional,
        closedPnl: f.closedPnl,
      };
      trades.push(t);
      open.set(key, t);
    }
  }
  return trades;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function round(v: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** 由按时点画像确定性推导锦鲤分级（实盘与回测同一实现） */
export function deriveTierPit(stats: {
  closedTradeCount: number;
  winRate: number | null;
  profitFactor: number | null;
}): DecisionFeatures['koi']['tierPit'] {
  if (stats.closedTradeCount < 5 || stats.winRate === null || stats.profitFactor === null) {
    return 'unknown';
  }
  if (stats.winRate >= 0.6 && stats.profitFactor >= 2) return 'S';
  if (stats.profitFactor < 1 || stats.winRate < 0.4) return 'B';
  return 'A';
}

function computeKoi(
  fills: readonly PitFill[],
  fromMs: number,
  asOfMs: number,
  dataStartMs: number | null,
): DecisionFeatures['koi'] & { trades: MergedTrade[] } {
  const trades = mergeTrades(fills);
  const fillsTruncated = fills.length >= MAX_LOOKBACK_FILLS;
  const firstFillMs = fills[0]?.timeMs ?? asOfMs;
  const lastFillMs = fills.length > 0 ? fills[fills.length - 1]!.timeMs : asOfMs;
  // 截断时使用实际拿到成交的真实时间跨度 [firstFillMs, lastFillMs]，防止缺数据时段稀释频率；
  // 未截断且数据源给出明确覆盖起点 dataStartMs 时，用 max(fromMs, min(dataStartMs, firstFillMs)) 作为有效回看起点。
  const effectiveStartMs = fillsTruncated
    ? Math.max(fromMs, firstFillMs)
    : dataStartMs !== null
      ? Math.max(fromMs, Math.min(dataStartMs, firstFillMs))
      : Math.max(fromMs, firstFillMs);
  const effectiveEndMs = fillsTruncated ? lastFillMs : asOfMs;
  const spanDays = Math.max(
    1,
    Math.min(KOI_LOOKBACK_DAYS, (effectiveEndMs - effectiveStartMs) / DAY_MS),
  );
  const closed = trades.filter((t) => Math.abs(t.closedPnl) > 1e-9);
  const wins = closed.filter((t) => t.closedPnl > 0);
  const grossWin = wins.reduce((s, t) => s + t.closedPnl, 0);
  const grossLoss = closed.filter((t) => t.closedPnl < 0).reduce((s, t) => s - t.closedPnl, 0);
  const winRate = closed.length > 0 ? round(wins.length / closed.length, 4) : null;
  const profitFactor =
    closed.length === 0 ? null : grossLoss > 0 ? round(Math.min(99.9, grossWin / grossLoss), 3) : 99.9;
  return {
    lookbackDays: KOI_LOOKBACK_DAYS,
    fillCount: fills.length,
    fillsTruncated,
    tradesPerDay: round(trades.length / spanDays, 2),
    closedTradeCount: closed.length,
    winRate,
    profitFactor,
    tierPit: deriveTierPit({ closedTradeCount: closed.length, winRate, profitFactor }),
    lastFillTimeMs: fills.length > 0 ? fills[fills.length - 1]!.timeMs : null,
    trades,
  };
}

/** 由已收盘 K 线计算市场状态（实盘与回测同一实现） */
export function computeMarket(
  bars: readonly PitCandle[],
  asOfMs: number,
): Pick<DecisionFeatures['market'], 'closedBarCount' | 'lastBarCloseMs' | 'ret6h' | 'vol24h' | 'regime'> {
  const last = bars[bars.length - 1];
  const base = { closedBarCount: bars.length, lastBarCloseMs: last?.closeMs ?? null };
  if (!last || asOfMs - last.closeMs > MAX_BAR_STALENESS_MS || bars.length < 7) {
    return { ...base, ret6h: null, vol24h: null, regime: 'unknown' };
  }
  const prev6 = bars[bars.length - 7]!;
  const ret6h = prev6.close > 0 ? (last.close - prev6.close) / prev6.close : null;
  let sumSq = 0;
  let cnt = 0;
  for (let i = Math.max(1, bars.length - 24); i < bars.length; i += 1) {
    const p0 = bars[i - 1]!.close;
    if (p0 > 0) {
      const r = (bars[i]!.close - p0) / p0;
      sumSq += r * r;
      cnt += 1;
    }
  }
  const vol24h = cnt > 0 ? Math.sqrt(sumSq / cnt) : null;
  let regime: MarketRegime = 'unknown';
  if (ret6h !== null) {
    regime =
      Math.abs(ret6h) >= 0.08 || (vol24h ?? 0) >= 0.035
        ? 'extreme'
        : ret6h >= 0.02
          ? 'uptrend'
          : ret6h <= -0.02
            ? 'downtrend'
            : 'chop';
  }
  return {
    ...base,
    ret6h: ret6h === null ? null : round(ret6h),
    vol24h: vol24h === null ? null : round(vol24h),
    regime,
  };
}

function assembleDecisionFeatures(params: {
  input: DecisionSignalInput;
  fromMs: number;
  fills: readonly PitFill[] | null;
  dataStartMs: number | null;
  bars: readonly PitCandle[];
  funding: PitFunding | null;
  dataErrors: string[];
}): DecisionFeatures {
  const { input, fromMs, fills, dataStartMs, bars, funding, dataErrors } = params;
  const { asOfMs } = input;

  const koiFull = fills
    ? computeKoi(fills, fromMs, asOfMs, dataStartMs)
    : {
        lookbackDays: KOI_LOOKBACK_DAYS,
        fillCount: 0,
        fillsTruncated: false,
        tradesPerDay: 0,
        closedTradeCount: 0,
        winRate: null,
        profitFactor: null,
        tierPit: 'unknown' as const,
        lastFillTimeMs: null,
        trades: [] as MergedTrade[],
      };
  const { trades, ...koi } = koiFull;

  const medianNotional = median(trades.map((t) => t.notional).filter((n) => n > 0));
  const signalNotional = Math.abs(input.whalePx * input.whaleSz);
  const relSize =
    medianNotional && Number.isFinite(signalNotional) ? round(signalNotional / medianNotional, 3) : null;

  const fundingFresh = funding !== null && asOfMs - funding.timeMs <= MAX_FUNDING_STALENESS_MS;
  if (bars.length > 0 && asOfMs - bars[bars.length - 1]!.closeMs > MAX_BAR_STALENESS_MS) {
    dataErrors.push('最近已收盘 K 线距决策时刻超过 2h，行情特征置空');
  }

  return {
    asOfMs,
    koi,
    market: {
      interval: '1h',
      ...computeMarket(bars, asOfMs),
      fundingRate: fundingFresh ? funding.rate : null,
      fundingTimeMs: fundingFresh ? funding.timeMs : null,
    },
    signal: {
      coin: input.coin.trim().toUpperCase(),
      side: input.side,
      action: input.action,
      whaleLeverage:
        input.whaleLeverage !== undefined && input.whaleLeverage !== null && input.whaleLeverage > 0
          ? input.whaleLeverage
          : null,
      relSize,
    },
    dataErrors,
  };
}

/**
 * 唯一的决策特征构造入口（异步版，实盘 / 回放 / 异步回测共用）。
 * 只通过 enforcePointInTime 包装后的数据源取数，函数内不读取任何「当前时间」。
 */
export async function buildDecisionFeatures(
  source: PointInTimeSource,
  input: DecisionSignalInput,
): Promise<DecisionFeatures> {
  const src = enforcePointInTime(source);
  const { asOfMs } = input;
  const fromMs = asOfMs - KOI_LOOKBACK_DAYS * DAY_MS;
  const dataErrors: string[] = [];
  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const [fills, bars, funding] = await Promise.all([
    src.whaleFills(input.whale, fromMs, asOfMs).catch((e) => {
      dataErrors.push(`锦鲤成交获取失败: ${errMsg(e)}`);
      return null;
    }),
    src.closedCandles(input.coin, '1h', CANDLE_COUNT, asOfMs).catch((e) => {
      dataErrors.push(`K 线获取失败: ${errMsg(e)}`);
      return [] as PitCandle[];
    }),
    src.fundingAt(input.coin, asOfMs).catch((e) => {
      dataErrors.push(`资金费获取失败: ${errMsg(e)}`);
      return null;
    }),
  ]);

  const dataStartMs = src.whaleDataStartMs?.(input.whale, fromMs, asOfMs) ?? null;
  return assembleDecisionFeatures({ input, fromMs, fills, dataStartMs, bars, funding, dataErrors });
}

/**
 * 同步版决策特征构造入口（供同步回测与单测调用），与异步版共用完全相同的截断与计算逻辑。
 */
export function buildDecisionFeaturesSync(
  source: SyncPointInTimeSource,
  input: DecisionSignalInput,
): DecisionFeatures {
  const src = enforcePointInTimeSync(source);
  const { asOfMs } = input;
  const fromMs = asOfMs - KOI_LOOKBACK_DAYS * DAY_MS;
  const fills = src.whaleFillsSync(input.whale, fromMs, asOfMs);
  const bars = src.closedCandlesSync(input.coin, '1h', CANDLE_COUNT, asOfMs);
  const funding = src.fundingAtSync(input.coin, asOfMs);
  const dataStartMs = src.whaleDataStartMs?.(input.whale, fromMs, asOfMs) ?? null;
  return assembleDecisionFeatures({ input, fromMs, fills, dataStartMs, bars, funding, dataErrors: [] });
}
