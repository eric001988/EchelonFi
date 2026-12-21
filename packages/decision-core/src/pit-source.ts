import type {
  ArrayPitSource,
  PitCandle,
  PitFill,
  PitFunding,
  PointInTimeSource,
  SyncPointInTimeSource,
} from './types.js';

export const HOUR_MS = 3_600_000;

function isValidClosedHourCandle(b: PitCandle, asOfMs: number): boolean {
  return b.closeMs > b.openMs && b.openMs + HOUR_MS <= asOfMs && b.closeMs <= asOfMs;
}

/** 返回第一个 key(arr[i]) >= target 的下标 */
function lowerBound<T>(arr: readonly T[], target: number, key: (x: T) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (key(arr[mid]!) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 返回第一个 key(arr[i]) > target 的下标 */
function upperBound<T>(arr: readonly T[], target: number, key: (x: T) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (key(arr[mid]!) <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function clampDataStart(raw: number | null | undefined, fromMs: number, asOfMs: number): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  if (raw > asOfMs) return null;
  return Math.max(fromMs, raw);
}

/**
 * 数据源层强制截断（异步版）：无论底层实现如何，只放行在 asOfMs 时刻已可观测的数据。
 * - 成交：fromMs <= timeMs < asOfMs
 * - K 线：openMs + 1h <= asOfMs && closeMs <= asOfMs（未收盘的 K 线一律丢弃）
 * - 资金费：timeMs <= asOfMs
 */
export function enforcePointInTime(src: PointInTimeSource): PointInTimeSource {
  return {
    async whaleFills(whale, fromMs, asOfMs) {
      const fills = await src.whaleFills(whale, fromMs, asOfMs);
      return fills
        .filter((f) => f.timeMs >= fromMs && f.timeMs < asOfMs)
        .sort((a, b) => a.timeMs - b.timeMs);
    },
    async closedCandles(coin, interval, count, asOfMs) {
      const bars = await src.closedCandles(coin, interval, count, asOfMs);
      return bars
        .filter((b) => isValidClosedHourCandle(b, asOfMs))
        .sort((a, b) => a.openMs - b.openMs)
        .slice(-count);
    },
    async fundingAt(coin, asOfMs) {
      const f = await src.fundingAt(coin, asOfMs);
      return f && f.timeMs <= asOfMs ? f : null;
    },
    whaleDataStartMs(whale, fromMs, asOfMs) {
      return clampDataStart(src.whaleDataStartMs?.(whale, fromMs, asOfMs), fromMs, asOfMs);
    },
  };
}

/** 数据源层强制截断（同步版） */
export function enforcePointInTimeSync(src: SyncPointInTimeSource): SyncPointInTimeSource {
  return {
    whaleFillsSync(whale, fromMs, asOfMs) {
      return src
        .whaleFillsSync(whale, fromMs, asOfMs)
        .filter((f) => f.timeMs >= fromMs && f.timeMs < asOfMs)
        .sort((a, b) => a.timeMs - b.timeMs);
    },
    closedCandlesSync(coin, interval, count, asOfMs) {
      return src
        .closedCandlesSync(coin, interval, count, asOfMs)
        .filter((b) => isValidClosedHourCandle(b, asOfMs))
        .sort((a, b) => a.openMs - b.openMs)
        .slice(-count);
    },
    fundingAtSync(coin, asOfMs) {
      const f = src.fundingAtSync(coin, asOfMs);
      return f && f.timeMs <= asOfMs ? f : null;
    },
    whaleDataStartMs(whale, fromMs, asOfMs) {
      return clampDataStart(src.whaleDataStartMs?.(whale, fromMs, asOfMs), fromMs, asOfMs);
    },
  };
}

/**
 * 回测用：基于预先拉取的数组构造时点数据源（预排序 + 二分查找，O(log M + K)）。
 * 同时支持同步（buildDecisionFeaturesSync）与异步（buildDecisionFeatures）调用。
 */
export function createArrayPitSource(data: {
  /** key 为小写或原始锦鲤地址 */
  fills: Record<string, readonly PitFill[]>;
  /** key 为大写或原始币种，1h K 线 */
  candles1h: Record<string, readonly PitCandle[]>;
  /** key 为大写或原始币种 */
  funding?: Record<string, readonly PitFunding[]>;
  /** 可选：每个锦鲤已拉取成交的最早覆盖时间（毫秒，key 为地址），用于准确计算 tradesPerDay 分母 */
  dataStartMsByWhale?: Record<string, number>;
}): ArrayPitSource {
  const sortedFills = new Map<string, PitFill[]>();
  for (const [k, list] of Object.entries(data.fills)) {
    sortedFills.set(k.toLowerCase(), [...list].sort((a, b) => a.timeMs - b.timeMs));
  }
  const sortedCandles = new Map<string, PitCandle[]>();
  for (const [k, list] of Object.entries(data.candles1h)) {
    // 按真实收盘上界 max(openMs + HOUR_MS, closeMs) 排序，便于二分查找所有已收盘 K 线
    sortedCandles.set(
      k.toUpperCase(),
      [...list]
        .filter((b) => b.closeMs > b.openMs)
        .sort((a, b) => Math.max(a.openMs + HOUR_MS, a.closeMs) - Math.max(b.openMs + HOUR_MS, b.closeMs)),
    );
  }
  const sortedFunding = new Map<string, PitFunding[]>();
  for (const [k, list] of Object.entries(data.funding ?? {})) {
    sortedFunding.set(k.toUpperCase(), [...list].sort((a, b) => a.timeMs - b.timeMs));
  }
  const dataStartMap = new Map<string, number>();
  for (const [k, v] of Object.entries(data.dataStartMsByWhale ?? {})) {
    if (Number.isFinite(v)) dataStartMap.set(k.toLowerCase(), v);
  }

  const whaleFillsSync = (whale: `0x${string}`, fromMs: number, asOfMs: number): PitFill[] => {
    const arr = sortedFills.get(whale.toLowerCase());
    if (!arr || arr.length === 0 || fromMs >= asOfMs) return [];
    const lo = lowerBound(arr, fromMs, (f) => f.timeMs);
    const hi = lowerBound(arr, asOfMs, (f) => f.timeMs);
    return arr.slice(lo, hi);
  };

  const closedCandlesSync = (
    coin: string,
    _interval: '1h',
    count: number,
    asOfMs: number,
  ): PitCandle[] => {
    const arr = sortedCandles.get(coin.toUpperCase());
    if (!arr || arr.length === 0 || count <= 0) return [];
    const hi = upperBound(arr, asOfMs, (b) => Math.max(b.openMs + HOUR_MS, b.closeMs));
    const lo = Math.max(0, hi - count);
    return arr.slice(lo, hi);
  };

  const fundingAtSync = (coin: string, asOfMs: number): PitFunding | null => {
    const arr = sortedFunding.get(coin.toUpperCase());
    if (!arr || arr.length === 0) return null;
    const hi = upperBound(arr, asOfMs, (f) => f.timeMs);
    return hi > 0 ? arr[hi - 1]! : null;
  };

  const whaleDataStartMs = (whale: `0x${string}`, fromMs: number, asOfMs: number): number | null =>
    clampDataStart(dataStartMap.get(whale.toLowerCase()), fromMs, asOfMs);

  return {
    whaleFillsSync,
    closedCandlesSync,
    fundingAtSync,
    whaleDataStartMs,
    async whaleFills(whale, fromMs, asOfMs) {
      return whaleFillsSync(whale, fromMs, asOfMs);
    },
    async closedCandles(coin, interval, count, asOfMs) {
      return closedCandlesSync(coin, interval, count, asOfMs);
    },
    async fundingAt(coin, asOfMs) {
      return fundingAtSync(coin, asOfMs);
    },
  };
}

const HL_INFO_URL = {
  mainnet: 'https://api.hyperliquid.xyz/info',
  testnet: 'https://api.hyperliquid-testnet.xyz/info',
} as const;

/** HL userFillsByTime 单次最多返回条数 */
const HL_FILLS_PAGE = 2000;
/** 单次决策回看成交上限（超过即标记 fillsTruncated） */
export const MAX_LOOKBACK_FILLS = 10_000;

/**
 * 实盘 / 历史回放用：直接查询 Hyperliquid info 接口的历史数据（按 asOfMs 截断）。
 * requestHangGuardMs 仅为单个 HTTP 请求的防挂死兜底，不是决策延迟预算。
 */
export function createHlHttpPitSource(opts: {
  network: 'mainnet' | 'testnet';
  fetchImpl?: typeof fetch;
  requestHangGuardMs?: number;
  /** 单次查询成交上限，默认 MAX_LOOKBACK_FILLS（10_000），可注入较小值用于单测 */
  maxLookbackFills?: number;
}): PointInTimeSource {
  const url = HL_INFO_URL[opts.network];
  const doFetch = opts.fetchImpl ?? fetch;
  const hangGuardMs = opts.requestHangGuardMs ?? 20_000;
  const maxFills = opts.maxLookbackFills ?? MAX_LOOKBACK_FILLS;

  const post = async <T>(body: Record<string, unknown>): Promise<T> => {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(hangGuardMs),
    });
    if (!res.ok) throw new Error(`HL info ${String(body.type)} HTTP ${res.status}`);
    return (await res.json()) as T;
  };

  return {
    async whaleFills(whale, fromMs, asOfMs) {
      type RawFill = {
        coin: string;
        side: 'B' | 'A';
        px: string;
        sz: string;
        time: number;
        closedPnl?: string;
        tid: number;
      };
      const fetchForward = async (start: number, end: number, limit: number): Promise<RawFill[]> => {
        const byTid = new Map<number, RawFill>();
        let cursor = start;
        while (cursor < end && byTid.size < limit) {
          const batch = await post<RawFill[]>({
            type: 'userFillsByTime',
            user: whale,
            startTime: cursor,
            endTime: end - 1,
            aggregateByTime: true,
          });
          if (batch.length === 0) break;
          let maxTime = cursor;
          for (const f of batch) {
            byTid.set(f.tid, f);
            if (f.time > maxTime) maxTime = f.time;
          }
          if (batch.length < HL_FILLS_PAGE || maxTime + 1 <= cursor) break;
          cursor = maxTime + 1;
        }
        return [...byTid.values()].sort((a, b) => a.time - b.time);
      };

      let rows = await fetchForward(fromMs, asOfMs, maxFills);
      // HL userFillsByTime 为正向分页：若高频账户在远期打满上限导致丢弃近期成交，
      // 按 7d -> 24h 阶梯收窄窗口补拉离决策时刻最近的成交，避免近端数据缺失
      for (const windowHours of [7 * 24, 24]) {
        const lastRow = rows[rows.length - 1];
        const recentStart = Math.max(fromMs, asOfMs - windowHours * HOUR_MS);
        if (rows.length >= maxFills && lastRow && lastRow.time < recentStart) {
          rows = await fetchForward(recentStart, asOfMs, maxFills);
        }
      }

      return rows.map((f) => ({
        timeMs: f.time,
        coin: f.coin,
        side: f.side,
        px: Number(f.px),
        sz: Number(f.sz),
        closedPnl: Number(f.closedPnl ?? 0),
      }));
    },
    async closedCandles(coin, _interval, count, asOfMs) {
      type RawCandle = { t: number; o: string; h: string; l: string; c: string };
      // 多留 6 小时裕量覆盖整点边界或零星缺口，由 enforcePointInTime 截取最近 count 根已收盘 K 线
      const raw = await post<RawCandle[]>({
        type: 'candleSnapshot',
        req: { coin, interval: '1h', startTime: asOfMs - (count + 6) * HOUR_MS, endTime: asOfMs },
      });
      return raw.map((c) => ({
        openMs: c.t,
        closeMs: c.t + HOUR_MS,
        open: Number(c.o),
        high: Number(c.h),
        low: Number(c.l),
        close: Number(c.c),
      }));
    },
    async fundingAt(coin, asOfMs) {
      type RawFunding = { fundingRate: string; time: number };
      const raw = await post<RawFunding[]>({
        type: 'fundingHistory',
        coin,
        startTime: asOfMs - 8 * HOUR_MS,
        endTime: asOfMs,
      });
      let latest: PitFunding | null = null;
      for (const f of raw) {
        if (f.time <= asOfMs && (!latest || f.time > latest.timeMs)) {
          latest = { timeMs: f.time, rate: Number(f.fundingRate) };
        }
      }
      return latest;
    },
  };
}
