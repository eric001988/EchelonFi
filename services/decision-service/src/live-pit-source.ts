import type { Pool } from 'pg';
import type { NetworkMode } from '@echelonfi/contracts';
import {
  createClickHousePitSource,
  enforceRichPointInTime,
  type ExtendedPointInTimeSource,
  type RichPitFill,
} from '@echelonfi/decision-core';

const HL_INFO_URL: Record<NetworkMode, string> = {
  mainnet: 'https://api.hyperliquid.xyz/info',
  testnet: 'https://api.hyperliquid-testnet.xyz/info',
};

const HOT_WINDOW_NEAR_LIVE_MS = 20 * 60_000;
const HOT_WINDOW_CH_GAP_TRIGGER_MS = 30_000;
const HOT_WINDOW_LOOKBACK_MS = 20 * 60_000;

interface RawHlFill {
  coin: string;
  side: 'B' | 'A';
  dir?: string;
  px: string;
  sz: string;
  startPosition?: string;
  closedPnl?: string;
  fee?: string;
  feeToken?: string;
  crossed?: boolean;
  time: number;
  tid: number;
  oid?: number;
  twapId?: number | null;
  hash?: string;
  liquidation?: { liquidatedUser?: string } | null;
}

/**
 * 从 PG data_center.slice_universe_coins 加载全量 371+ 动态币种列表，供匿名化安检门动态扫描。
 */
export async function loadDynamicUniverseTickers(
  pool: Pool,
  network: NetworkMode,
): Promise<string[]> {
  try {
    const res = await pool.query<{ coin: string }>(
      `SELECT coin FROM data_center.slice_universe_coins
       WHERE network = $1 AND is_active = TRUE
       ORDER BY coin ASC`,
      [network],
    );
    return res.rows.map((r) => r.coin);
  } catch {
    return [];
  }
}

/**
 * 生产用混合零前视点时数据源：
 * - 优先走 ClickHousePitSource（只读账号 echelon_research_ro，毫秒级本地高速读取）；
 * - 仅在接近实时（nowMs - asOfMs <= 20min）且 CH 成交水位线滞后 > 30s 时，
 *   用同口径 HL REST userFillsByTime(aggregateByTime: true, endTime: asOfMs - 1) 补齐近端热窗成交；
 * - 全链路再经 enforceRichPointInTime 二次强制零前视截断。
 */
export function createLiveHybridPitSource(opts: {
  network: NetworkMode;
  clickhouseUrl?: string;
  clickhouseDatabase?: string;
  clickhouseRoUser?: string;
  clickhouseRoPassword?: string;
  hotWindowEnabled?: boolean;
  nowFn?: () => number;
  fetchImpl?: typeof fetch;
}): ExtendedPointInTimeSource {
  const chSource = createClickHousePitSource({
    network: opts.network,
    url: opts.clickhouseUrl,
    database: opts.clickhouseDatabase,
    username: opts.clickhouseRoUser,
    password: opts.clickhouseRoPassword,
    fetchImpl: opts.fetchImpl,
  });
  const hotWindowEnabled = opts.hotWindowEnabled ?? true;
  const nowFn = opts.nowFn ?? Date.now;
  const doFetch = opts.fetchImpl ?? fetch;

  const hybrid: ExtendedPointInTimeSource = {
    async whaleFills(whale, fromMs, asOfMs): Promise<RichPitFill[]> {
      const chFills = await chSource.whaleFills(whale, fromMs, asOfMs);
      if (!hotWindowEnabled) return chFills;

      const nowMs = nowFn();
      const isNearLive = nowMs - asOfMs <= HOT_WINDOW_NEAR_LIVE_MS;
      if (!isNearLive) return chFills;

      const latestChTimeMs =
        chFills.length > 0 ? chFills[chFills.length - 1]!.timeMs : asOfMs - HOT_WINDOW_LOOKBACK_MS;
      if (asOfMs - latestChTimeMs <= HOT_WINDOW_CH_GAP_TRIGGER_MS) {
        return chFills;
      }

      const hotStartMs = Math.max(fromMs, latestChTimeMs + 1, asOfMs - HOT_WINDOW_LOOKBACK_MS);
      if (hotStartMs >= asOfMs) return chFills;

      try {
        const res = await doFetch(HL_INFO_URL[opts.network], {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'userFillsByTime',
            user: whale,
            startTime: hotStartMs,
            endTime: asOfMs - 1,
            aggregateByTime: true,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return chFills;

        const rawList = (await res.json()) as RawHlFill[];
        if (!Array.isArray(rawList) || rawList.length === 0) return chFills;

        const byTid = new Map<string, RichPitFill>();
        for (const f of chFills) byTid.set(f.tid, f);

        const traderLower = whale.trim().toLowerCase();
        for (const raw of rawList) {
          if (raw.time < fromMs || raw.time >= asOfMs) continue;
          if (!raw.coin || raw.coin.startsWith('@') || raw.dir === 'Buy' || raw.dir === 'Sell') {
            continue;
          }
          const px = Number(raw.px);
          const sz = Number(raw.sz);
          if (!Number.isFinite(px) || !Number.isFinite(sz) || px <= 0 || sz <= 0) continue;
          const tid = String(raw.tid);
          const marketType = raw.coin.includes(':') || raw.coin.includes('/') ? 'hip3_perp' : 'perp';
          const liqUser = raw.liquidation?.liquidatedUser?.trim().toLowerCase() ?? '';
          byTid.set(tid, {
            timeMs: raw.time,
            tid,
            oid: raw.oid ? String(raw.oid) : null,
            twapId: raw.twapId !== undefined && raw.twapId !== null ? String(raw.twapId) : null,
            coin: raw.coin,
            marketType,
            dex: raw.coin.includes(':') ? raw.coin.slice(0, raw.coin.indexOf(':')) : '',
            side: raw.side,
            dir: raw.dir ?? '',
            px,
            sz,
            notionalUsd: Math.abs(px * sz),
            startPosition: Number(raw.startPosition ?? 0),
            closedPnl: Number(raw.closedPnl ?? 0),
            fee: Number(raw.fee ?? 0),
            feeToken: raw.feeToken ?? 'USDC',
            crossed: raw.crossed !== false,
            isSelfLiquidation: liqUser !== '' && liqUser === traderLower,
            hash: raw.hash ?? '',
          });
        }
        return [...byTid.values()].sort((a, b) => a.timeMs - b.timeMs || a.tid.localeCompare(b.tid));
      } catch {
        // 实时热窗补齐失败时保守使用本地 CH 已有成交，不阻断决策主链路
        return chFills;
      }
    },
    closedCandles: (coin, interval, count, asOfMs) =>
      chSource.closedCandles(coin, interval, count, asOfMs),
    fundingHistory: (coin, fromMs, asOfMs) => chSource.fundingHistory(coin, fromMs, asOfMs),
    fundingAt: (coin, asOfMs) => chSource.fundingAt(coin, asOfMs),
    positionSnapshotAt: (trader, asOfMs, maxStalenessMs) =>
      chSource.positionSnapshotAt(trader, asOfMs, maxStalenessMs),
    anonymizedIntelWindow: (asOfMs, lookbackMs, assetClass, coin) =>
      chSource.anonymizedIntelWindow(asOfMs, lookbackMs, assetClass, coin),
    macroIndexAt: (indexKey, asOfMs, maxStalenessMs) =>
      chSource.macroIndexAt(indexKey, asOfMs, maxStalenessMs),
  };

  return enforceRichPointInTime(hybrid);
}
