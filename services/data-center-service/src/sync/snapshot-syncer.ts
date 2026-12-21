import type { NetworkMode } from '@echelonfi/contracts';
import {
  DEFAULT_SYNC_CONCURRENCY,
  runConcurrentPool,
  type HlRestClient,
  type RawHlClearinghouseState,
  type RawHlSpotClearinghouseState,
} from './rate-limiter.js';
import {
  defaultLog,
  formatDecimal,
  type AccountAbstractionMode,
  type ClickHouseLike,
  type HlTraderPositionSnapshotRow,
  type LogFn,
  type PgPoolLike,
} from './types.js';
import { upsertSyncWatermark } from './watermarks.js';

const USER_ABSTRACTION_TTL_MS = 24 * 60 * 60_000;
const STABLECOIN_SPOT_SET = new Set(['USDC', 'USDT', 'USDH', 'USDE', 'DAI', 'USDS']);
const EXPLICIT_SPOT_TO_PERP: Record<string, string> = {
  UBTC: 'BTC',
  UETH: 'ETH',
  USOL: 'SOL',
  UFART: 'FARTCOIN',
  UPUMP: 'PUMP',
  UXPL: 'XPL',
  WBTC: 'BTC',
  WETH: 'ETH',
};

/** 规范化 HL userAbstraction 返回值 */
export function parseUserAbstractionMode(raw: unknown): AccountAbstractionMode {
  const val =
    typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object' && 'abstraction' in raw && typeof raw.abstraction === 'string'
        ? raw.abstraction
        : '';

  if (
    val === 'disabled' ||
    val === 'unifiedAccount' ||
    val === 'portfolioMargin' ||
    val === 'dexAbstraction'
  ) {
    return val;
  }
  return 'unknown';
}

/** 24 小时内存缓存 userAbstraction，避免重复消耗 REST 配额 */
export class UserAbstractionCache {
  private readonly cache = new Map<string, { mode: AccountAbstractionMode; fetchedAtMs: number }>();
  private readonly ttlMs: number;

  constructor(ttlMs = USER_ABSTRACTION_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  public get(address: string, nowMs = Date.now()): AccountAbstractionMode | null {
    const entry = this.cache.get(address.toLowerCase());
    if (!entry) return null;
    if (nowMs - entry.fetchedAtMs > this.ttlMs) {
      this.cache.delete(address.toLowerCase());
      return null;
    }
    return entry.mode;
  }

  public set(address: string, mode: AccountAbstractionMode, nowMs = Date.now()): void {
    this.cache.set(address.toLowerCase(), { mode, fetchedAtMs: nowMs });
  }

  public async getOrFetch(
    hlClient: HlRestClient,
    address: string,
    nowMs = Date.now(),
  ): Promise<AccountAbstractionMode> {
    const lower = address.toLowerCase();
    const cached = this.get(lower, nowMs);
    if (cached !== null) return cached;

    try {
      const raw = await hlClient.getUserAbstraction(lower);
      const mode = parseUserAbstractionMode(raw);
      this.set(lower, mode, nowMs);
      return mode;
    } catch {
      return 'unknown';
    }
  }
}

export interface NormalizedPositionSummary {
  coin: string;
  szi: number;
  entryPx: number | null;
  positionValue: number;
  unrealizedPnl: number;
  liquidationPx: number | null;
  marginUsed: number;
  leverage: number;
  cumFundingAllTime: number;
}

export interface ComputedPositionSnapshot {
  row: HlTraderPositionSnapshotRow;
  accountValueNum: number;
  effectiveAccountValueNum: number;
  totalUnrealizedPnlNum: number;
  totalMarginUsedNum: number;
  totalPerpShortNtlUsd: number;
  worstPositionPricePnlRatio: number | null;
  positions: NormalizedPositionSummary[];
}

function mapSpotCoinToPerp(spotCoin: string, markPricesByCoin: Map<string, number>): string {
  const upper = spotCoin.toUpperCase();
  if (EXPLICIT_SPOT_TO_PERP[upper]) {
    return EXPLICIT_SPOT_TO_PERP[upper]!;
  }
  if (markPricesByCoin.has(spotCoin)) return spotCoin;
  if (markPricesByCoin.has(upper)) return upper;
  if (upper.startsWith('U') && upper.length > 2) {
    const stripped = upper.slice(1);
    if (markPricesByCoin.has(stripped)) return stripped;
  }
  return spotCoin;
}

/**
 * 严格按零双算公式计算交易者持仓与浮亏快照：
 * - 普通独立账户：effective_account_value === account_value（严禁混入 Spot USDC 稀释永续浮亏！）
 * - Unified Account / Portfolio Margin：effective_account_value = account_value + max(spot_usdc - spot_hold, 0)
 * - 双层防稀释浮亏率：账户级 unrealized_pnl_ratio + 永续保证金级 perp_unrealized_pnl_ratio
 */
export function computePositionSnapshot(params: {
  network: NetworkMode;
  traderAddress: string;
  clearinghouseState: RawHlClearinghouseState;
  accountAbstraction: AccountAbstractionMode;
  spotClearinghouseState: RawHlSpotClearinghouseState | null;
  markPricesByCoin?: Map<string, number>;
  ingestedAtMs?: number;
}): ComputedPositionSnapshot {
  const traderAddress = params.traderAddress.toLowerCase();
  const ingestedAtMs = params.ingestedAtMs ?? Date.now();
  const chs = params.clearinghouseState;
  const markPrices = params.markPricesByCoin ?? new Map<string, number>();

  const margin = chs.marginSummary ?? chs.crossMarginSummary;
  const accountValue = Number(margin?.accountValue ?? 0) || 0;
  const totalNtlPos = Number(margin?.totalNtlPos ?? 0) || 0;
  const totalRawUsd = Number(margin?.totalRawUsd ?? 0) || 0;
  const totalMarginUsed = Number(margin?.totalMarginUsed ?? 0) || 0;
  const crossMaintMarginUsed = Number(chs.crossMaintenanceMarginUsed ?? 0) || 0;
  const withdrawable = Number(chs.withdrawable ?? 0) || 0;
  const snapshotTimeMs =
    typeof chs.time === 'number' && Number.isFinite(chs.time) && chs.time > 0
      ? Math.trunc(chs.time)
      : ingestedAtMs;

  const positions: NormalizedPositionSummary[] = [];
  let totalUnrealizedPnl = 0;
  let signedPosValSum = 0;
  let grossPosValSum = 0;
  let maxPositionLeverage = 0;
  let totalPerpShortNtlUsd = 0;
  let worstPositionPricePnlRatio: number | null = null;
  const perpShortByCoin = new Map<string, number>();

  for (const item of chs.assetPositions ?? []) {
    const p = item?.position;
    if (!p) continue;
    const szi = Number(p.szi ?? 0);
    if (!Number.isFinite(szi) || Math.abs(szi) <= 1e-12) continue;

    const entryPxNum = p.entryPx !== null && p.entryPx !== undefined ? Number(p.entryPx) : null;
    const posValAbs = Math.abs(Number(p.positionValue ?? 0) || 0);
    const uPnl = Number(p.unrealizedPnl ?? 0) || 0;
    const liqPxNum =
      p.liquidationPx !== null && p.liquidationPx !== undefined ? Number(p.liquidationPx) : null;
    const marginUsed = Number(p.marginUsed ?? 0) || 0;
    const lev = Math.max(0, Math.min(65_535, Math.round(Number(p.leverage?.value ?? 0) || 0)));
    const cumFundingAll = Number(p.cumFunding?.allTime ?? 0) || 0;

    positions.push({
      coin: p.coin,
      szi,
      entryPx: entryPxNum !== null && Number.isFinite(entryPxNum) ? entryPxNum : null,
      positionValue: posValAbs,
      unrealizedPnl: uPnl,
      liquidationPx: liqPxNum !== null && Number.isFinite(liqPxNum) ? liqPxNum : null,
      marginUsed,
      leverage: lev,
      cumFundingAllTime: cumFundingAll,
    });

    totalUnrealizedPnl += uPnl;
    signedPosValSum += (szi > 0 ? 1 : -1) * posValAbs;
    grossPosValSum += posValAbs;
    if (lev > maxPositionLeverage) {
      maxPositionLeverage = lev;
    }
    if (szi < 0 && posValAbs > 0) {
      totalPerpShortNtlUsd += posValAbs;
      perpShortByCoin.set(p.coin, (perpShortByCoin.get(p.coin) ?? 0) + posValAbs);
    }
    if (posValAbs > 0) {
      const ratio = uPnl / posValAbs;
      if (worstPositionPricePnlRatio === null || ratio < worstPositionPricePnlRatio) {
        worstPositionPricePnlRatio = ratio;
      }
    }
  }

  let spotUsdcUsd = 0;
  let spotUsdcHoldUsd = 0;
  let spotNonUsdcNtlUsd = 0;
  let spotPerpHedgeRatio: number | null = null;

  if (params.spotClearinghouseState !== null) {
    const spotLongByCoin = new Map<string, number>();

    for (const bal of params.spotClearinghouseState.balances ?? []) {
      const coin = String(bal.coin ?? '').trim();
      const total = Number(bal.total ?? 0);
      const hold = Number(bal.hold ?? 0);
      if (!coin || !Number.isFinite(total) || total <= 0) continue;

      if (coin === 'USDC') {
        spotUsdcUsd += total;
        spotUsdcHoldUsd += Number.isFinite(hold) && hold > 0 ? hold : 0;
        continue;
      }

      if (STABLECOIN_SPOT_SET.has(coin.toUpperCase())) {
        continue;
      }

      const mappedPerpCoin = mapSpotCoinToPerp(coin, markPrices);
      const px = markPrices.get(mappedPerpCoin) ?? markPrices.get(coin) ?? 0;
      const entryNtl = Number(bal.entryNtl ?? 0);
      const estNotional =
        px > 0 ? total * px : Number.isFinite(entryNtl) && entryNtl > 0 ? entryNtl : 0;

      if (estNotional > 0) {
        spotNonUsdcNtlUsd += estNotional;
        spotLongByCoin.set(
          mappedPerpCoin,
          (spotLongByCoin.get(mappedPerpCoin) ?? 0) + estNotional,
        );
      }
    }

    if (totalPerpShortNtlUsd > 0) {
      let overlapUsd = 0;
      for (const [perpCoin, shortNtl] of perpShortByCoin) {
        const spotNtl = spotLongByCoin.get(perpCoin) ?? 0;
        if (spotNtl > 0) {
          overlapUsd += Math.min(spotNtl, shortNtl);
        }
      }
      spotPerpHedgeRatio = Math.min(1, overlapUsd / totalPerpShortNtlUsd);
    } else {
      spotPerpHedgeRatio = 0;
    }
  }

  const isUnified =
    params.accountAbstraction === 'unifiedAccount' ||
    params.accountAbstraction === 'portfolioMargin';
  const spotUsdcAvailableUsd = Math.max(spotUsdcUsd - spotUsdcHoldUsd, 0);
  const effectiveAccountValue = isUnified ? accountValue + spotUsdcAvailableUsd : accountValue;

  const unrealizedPnlRatio = totalUnrealizedPnl / Math.max(effectiveAccountValue, 1);
  const perpUnrealizedPnlRatio =
    totalUnrealizedPnl / Math.max(accountValue, totalMarginUsed, 1);
  const perpNetDeltaRatio =
    positions.length > 0 && grossPosValSum > 0
      ? Math.abs(signedPosValSum) / grossPosValSum
      : null;

  const row: HlTraderPositionSnapshotRow = {
    network: params.network,
    trader_address: traderAddress,
    snapshot_time_ms: snapshotTimeMs,
    ingested_at_ms: ingestedAtMs,
    account_abstraction: params.accountAbstraction,
    account_value: formatDecimal(accountValue, 6),
    spot_usdc_usd: formatDecimal(spotUsdcUsd, 6),
    spot_usdc_hold_usd: formatDecimal(spotUsdcHoldUsd, 6),
    spot_usdc_available_usd: formatDecimal(spotUsdcAvailableUsd, 6),
    effective_account_value: formatDecimal(effectiveAccountValue, 6),
    total_ntl_pos: formatDecimal(totalNtlPos, 6),
    total_raw_usd: formatDecimal(totalRawUsd, 6),
    total_margin_used: formatDecimal(totalMarginUsed, 6),
    cross_maintenance_margin_used: formatDecimal(crossMaintMarginUsed, 6),
    withdrawable: formatDecimal(withdrawable, 6),
    total_unrealized_pnl: formatDecimal(totalUnrealizedPnl, 6),
    unrealized_pnl_ratio: Number(unrealizedPnlRatio.toFixed(6)),
    perp_unrealized_pnl_ratio: Number(perpUnrealizedPnlRatio.toFixed(6)),
    perp_net_delta_ratio:
      perpNetDeltaRatio !== null ? Number(perpNetDeltaRatio.toFixed(6)) : null,
    spot_non_usdc_ntl_usd: formatDecimal(spotNonUsdcNtlUsd, 6),
    spot_perp_hedge_ratio:
      spotPerpHedgeRatio !== null ? Number(spotPerpHedgeRatio.toFixed(6)) : null,
    open_positions_count: positions.length,
    max_position_leverage: maxPositionLeverage,
    positions_json: JSON.stringify(positions),
    source: 'hl_clearinghouse_state',
  };

  return {
    row,
    accountValueNum: accountValue,
    effectiveAccountValueNum: effectiveAccountValue,
    totalUnrealizedPnlNum: totalUnrealizedPnl,
    totalMarginUsedNum: totalMarginUsed,
    totalPerpShortNtlUsd,
    worstPositionPricePnlRatio,
    positions,
  };
}

/** 判断是否需要按需补查 spotClearinghouseState */
export function shouldFetchSpotState(params: {
  accountAbstraction: AccountAbstractionMode;
  accountValue: number;
  hasPerpShort: boolean;
}): boolean {
  return (
    params.accountAbstraction === 'unifiedAccount' ||
    params.accountAbstraction === 'portfolioMargin' ||
    params.accountValue < 10_000 ||
    params.hasPerpShort
  );
}

/** 采集并落盘单个交易者的最新持仓与浮亏快照（2–3 次 REST，前 2 次并发发起） */
export async function syncTraderPositionSnapshot(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg?: PgPoolLike;
  network: NetworkMode;
  traderAddress: string;
  abstractionCache: UserAbstractionCache;
  markPricesByCoin?: Map<string, number>;
  persistToClickHouse?: boolean;
  onLog?: LogFn;
}): Promise<ComputedPositionSnapshot> {
  const addr = params.traderAddress.toLowerCase();
  const runStartedAt = new Date();

  const [accountAbstraction, chs] = await Promise.all([
    params.abstractionCache.getOrFetch(params.hlClient, addr),
    params.hlClient.getClearinghouseState(addr),
  ]);

  const accountValue = Number(chs.marginSummary?.accountValue ?? 0) || 0;
  const hasPerpShort = (chs.assetPositions ?? []).some(
    (p) => Number(p?.position?.szi ?? 0) < -1e-12,
  );

  let spotState: RawHlSpotClearinghouseState | null = null;
  if (shouldFetchSpotState({ accountAbstraction, accountValue, hasPerpShort })) {
    spotState = await params.hlClient.getSpotClearinghouseState(addr);
  }

  const computed = computePositionSnapshot({
    network: params.network,
    traderAddress: addr,
    clearinghouseState: chs,
    accountAbstraction,
    spotClearinghouseState: spotState,
    markPricesByCoin: params.markPricesByCoin,
    ingestedAtMs: Date.now(),
  });

  if (params.persistToClickHouse !== false) {
    await params.ch.insert({
      table: 'echelonfi.hl_trader_position_snapshots',
      values: [computed.row],
      format: 'JSONEachRow',
    });

    if (params.pg) {
      await upsertSyncWatermark(params.pg, {
        taskType: 'hl_position_snapshots',
        network: params.network,
        scopeKey: addr,
        lastSyncedTimeMs: computed.row.snapshot_time_ms,
        earliestCoveredTimeMs: computed.row.snapshot_time_ms,
        status: 'ok',
        recordsAdded: 1,
        runStartedAt,
        runFinishedAt: new Date(),
        meta: {
          accountAbstraction,
          fetchedSpot: spotState !== null,
          openPositionsCount: computed.row.open_positions_count,
        },
      });
    }
  }

  return computed;
}

/** 并发 Worker 池批量采集一组地址的定时持仓快照 */
export async function syncPositionSnapshotsBatch(params: {
  hlClient: HlRestClient;
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  addresses: string[];
  concurrency?: number;
  abstractionCache?: UserAbstractionCache;
  markPricesByCoin?: Map<string, number>;
  onLog?: LogFn;
}): Promise<{ synced: number; failed: number }> {
  const onLog = params.onLog ?? defaultLog;
  const cache = params.abstractionCache ?? new UserAbstractionCache();
  const concurrency = Math.max(1, params.concurrency ?? DEFAULT_SYNC_CONCURRENCY);
  let synced = 0;
  let failed = 0;

  await runConcurrentPool(params.addresses, concurrency, async (addr) => {
    try {
      await syncTraderPositionSnapshot({
        hlClient: params.hlClient,
        ch: params.ch,
        pg: params.pg,
        network: params.network,
        traderAddress: addr,
        abstractionCache: cache,
        markPricesByCoin: params.markPricesByCoin,
        onLog,
      });
      synced += 1;
    } catch (err) {
      failed += 1;
      onLog('warn', `同步持仓快照失败: ${addr}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return { synced, failed };
}
