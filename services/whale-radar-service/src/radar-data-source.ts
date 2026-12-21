import {
  CANDLE_INTERVAL_MS,
  ClickHousePitSource,
  ClickHouseQueryError,
  DEFAULT_CH_DATABASE,
  DEFAULT_CH_RO_USER,
  DEFAULT_CH_URL,
  PitViolationError,
  type PitCandle,
  type PitCandleInterval,
  type RichPitFill,
  type RichPitFunding,
  type PitPositionSnapshot,
} from '@echelonfi/decision-core';
import type { DependencyHealth, NetworkMode } from '@echelonfi/contracts';
import type {
  PitHourlyVolumePoint,
  TraderFundingPayment,
  TraderLedgerUpdate,
} from './radar-engine.js';

const DEFAULT_CH_RO_DEV_PASSWORD = 'echelonfi_ro_dev';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RadarClickHouseDataSourceOptions {
  url?: string;
  database?: string;
  username?: string;
  password?: string;
  network?: NetworkMode;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface TraderRawBundle {
  address: `0x${string}`;
  fills: RichPitFill[];
  fundingPayments: TraderFundingPayment[];
  ledgerUpdates: TraderLedgerUpdate[];
  positionSnapshots: PitPositionSnapshot[];
  coins: string[];
}

export interface MarketDataWindowCache {
  candles1hByCoin: Record<string, PitCandle[]>;
  candles15mByCoin: Record<string, PitCandle[]>;
  candles4hByCoin: Record<string, PitCandle[]>;
  pitVol1hByCoin: Record<string, PitHourlyVolumePoint[]>;
  fundingRatesByCoin: Record<string, RichPitFunding[]>;
  ensureCoinsLoaded: (coins: Iterable<string>) => Promise<void>;
}

function parseJsonEachRow<T extends Record<string, unknown>>(body: string): T[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  const rows: T[] = [];
  for (const line of trimmed.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    rows.push(JSON.parse(s) as T);
  }
  return rows;
}

function toNum(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 锦鲤雷达 V2 本地 ClickHouse 只读数据中心适配器：
 * - 强制通过只读账号 `echelon_research_ro` 查询 `echelonfi.*`（绝不接触 `echelonfi_raw.*`）；
 * - 直接复用 `@echelonfi/decision-core` 的 `ClickHousePitSource` 处理成交与资金费率，
 *   并补充账本、个人资金费、历史持仓快照序列与多周期区间 K 线的严格 PIT 零前视查询。
 */
export class RadarClickHouseDataSource {
  readonly url: string;
  readonly database: string;
  readonly username: string;
  readonly network: NetworkMode;
  private readonly password: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  readonly pitSource: ClickHousePitSource;

  constructor(options: RadarClickHouseDataSourceOptions = {}) {
    this.url = (options.url ?? process.env.CH_URL ?? DEFAULT_CH_URL).replace(/\/+$/, '');
    this.database = options.database ?? process.env.CH_DATABASE ?? DEFAULT_CH_DATABASE;
    this.username = options.username ?? process.env.CH_RO_USER ?? DEFAULT_CH_RO_USER;
    this.password =
      options.password ?? process.env.CH_RO_PASSWORD ?? DEFAULT_CH_RO_DEV_PASSWORD;
    this.network = options.network ?? 'mainnet';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 25_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pitSource = new ClickHousePitSource({
      url: this.url,
      database: this.database,
      username: this.username,
      password: this.password,
      network: this.network,
      requestTimeoutMs: this.requestTimeoutMs,
      fetchImpl: this.fetchImpl,
    });
  }

  private async queryJsonEachRow<T extends Record<string, unknown>>(
    sql: string,
    params: Record<string, string | number>,
  ): Promise<T[]> {
    const endpoint = new URL(this.url);
    endpoint.searchParams.set('database', this.database);
    for (const [key, val] of Object.entries(params)) {
      endpoint.searchParams.set(`param_${key}`, String(val));
    }
    const headers: Record<string, string> = {
      'content-type': 'text/plain; charset=utf-8',
      'X-ClickHouse-User': this.username,
      'X-ClickHouse-Database': this.database,
    };
    if (this.password !== '') {
      headers['X-ClickHouse-Key'] = this.password;
    }

    const res = await this.fetchImpl(endpoint.toString(), {
      method: 'POST',
      headers,
      body: sql,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new ClickHouseQueryError(res.status, text);
    }
    return parseJsonEachRow<T>(text);
  }

  /** 检测本地 ClickHouse 只读账号连通性 */
  async checkHealth(): Promise<DependencyHealth> {
    const start = Date.now();
    try {
      await this.queryJsonEachRow('SELECT 1 AS ok FORMAT JSONEachRow', {});
      return { status: 'up', latencyMs: Date.now() - start };
    } catch (err) {
      return {
        status: 'down',
        latencyMs: Date.now() - start,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** 查询交易者个人资金费收支（严格 funding_time_ms >= fromMs AND < asOfMs） */
  async fetchTraderFundingPayments(
    trader: `0x${string}`,
    fromMs: number,
    asOfMs: number,
  ): Promise<TraderFundingPayment[]> {
    if (fromMs >= asOfMs) return [];
    const traderAddress = trader.trim().toLowerCase();
    const sql = `
SELECT
    coin,
    funding_time_ms,
    toFloat64(usdc_amount) AS usdc_amount,
    toFloat64(szi) AS szi,
    toFloat64(funding_rate) AS funding_rate
FROM echelonfi.hl_trader_funding_payments FINAL
WHERE network = {network:String}
  AND trader_address = {traderAddress:String}
  AND funding_time_ms >= {fromMs:Int64}
  AND funding_time_ms < {asOfMs:Int64}
ORDER BY funding_time_ms ASC, coin ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      traderAddress,
      fromMs,
      asOfMs,
    });
    const out: TraderFundingPayment[] = [];
    for (const r of rows) {
      const fundingTimeMs = toNum(r.funding_time_ms, Number.NaN);
      if (!Number.isFinite(fundingTimeMs) || fundingTimeMs < fromMs || fundingTimeMs >= asOfMs) {
        throw new PitViolationError(
          'fetchTraderFundingPayments',
          asOfMs,
          `越界资金费时间戳 funding_time_ms=${String(r.funding_time_ms)}`,
        );
      }
      out.push({
        coin: String(r.coin ?? ''),
        fundingTimeMs,
        usdcAmount: toNum(r.usdc_amount),
        szi: toNum(r.szi),
        fundingRate: toNum(r.funding_rate),
      });
    }
    return out;
  }

  /** 查询交易者非资金费账本事件（充提/划转/强平，严格 event_time_ms >= fromMs AND < asOfMs） */
  async fetchTraderLedgerUpdates(
    trader: `0x${string}`,
    fromMs: number,
    asOfMs: number,
  ): Promise<TraderLedgerUpdate[]> {
    if (fromMs >= asOfMs) return [];
    const traderAddress = trader.trim().toLowerCase();
    const sql = `
SELECT
    event_time_ms,
    hash,
    delta_type,
    token,
    toFloat64(amount) AS amount,
    toFloat64(usdc_value) AS usdc_value,
    toFloat64(fee) AS fee,
    raw_delta_json
FROM echelonfi.hl_trader_ledger_updates FINAL
WHERE network = {network:String}
  AND trader_address = {traderAddress:String}
  AND event_time_ms >= {fromMs:Int64}
  AND event_time_ms < {asOfMs:Int64}
ORDER BY event_time_ms ASC, hash ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      traderAddress,
      fromMs,
      asOfMs,
    });
    const out: TraderLedgerUpdate[] = [];
    for (const r of rows) {
      const eventTimeMs = toNum(r.event_time_ms, Number.NaN);
      if (!Number.isFinite(eventTimeMs) || eventTimeMs < fromMs || eventTimeMs >= asOfMs) {
        throw new PitViolationError(
          'fetchTraderLedgerUpdates',
          asOfMs,
          `越界账本时间戳 event_time_ms=${String(r.event_time_ms)}`,
        );
      }
      out.push({
        eventTimeMs,
        hash: String(r.hash ?? ''),
        deltaType: String(r.delta_type ?? ''),
        token: String(r.token ?? 'USDC'),
        amount: toNum(r.amount),
        usdcValue: toNum(r.usdc_value),
        fee: toNum(r.fee),
        rawDeltaJson: String(r.raw_delta_json ?? '{}'),
      });
    }
    return out;
  }

  /** 查询交易者窗口内全部历史持仓快照（严格 snapshot_time_ms <= asOfMs，升序） */
  async fetchTraderPositionSnapshots(
    trader: `0x${string}`,
    fromMs: number,
    asOfMs: number,
  ): Promise<PitPositionSnapshot[]> {
    if (fromMs > asOfMs) return [];
    const traderAddress = trader.trim().toLowerCase();
    const sql = `
SELECT
    snapshot_time_ms,
    account_abstraction,
    toFloat64(account_value) AS account_value,
    toFloat64(spot_usdc_usd) AS spot_usdc_usd,
    toFloat64(spot_usdc_hold_usd) AS spot_usdc_hold_usd,
    toFloat64(spot_usdc_available_usd) AS spot_usdc_available_usd,
    toFloat64(effective_account_value) AS effective_account_value,
    toFloat64(total_ntl_pos) AS total_ntl_pos,
    toFloat64(total_margin_used) AS total_margin_used,
    toFloat64(total_unrealized_pnl) AS total_unrealized_pnl,
    unrealized_pnl_ratio,
    perp_unrealized_pnl_ratio,
    perp_net_delta_ratio,
    toFloat64(spot_non_usdc_ntl_usd) AS spot_non_usdc_ntl_usd,
    spot_perp_hedge_ratio,
    open_positions_count,
    max_position_leverage,
    positions_json
FROM echelonfi.hl_trader_position_snapshots FINAL
WHERE network = {network:String}
  AND trader_address = {traderAddress:String}
  AND snapshot_time_ms >= {fromMs:Int64}
  AND snapshot_time_ms <= {asOfMs:Int64}
ORDER BY snapshot_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      traderAddress,
      fromMs,
      asOfMs,
    });
    const out: PitPositionSnapshot[] = [];
    for (const r of rows) {
      const snapshotTimeMs = toNum(r.snapshot_time_ms, Number.NaN);
      if (!Number.isFinite(snapshotTimeMs) || snapshotTimeMs > asOfMs) {
        throw new PitViolationError(
          'fetchTraderPositionSnapshots',
          asOfMs,
          `越界持仓快照时间戳 snapshot_time_ms=${String(r.snapshot_time_ms)}`,
        );
      }
      out.push({
        snapshotTimeMs,
        accountAbstraction: String(r.account_abstraction ?? 'unknown'),
        accountValue: toNum(r.account_value),
        spotUsdcUsd: toNum(r.spot_usdc_usd),
        spotUsdcHoldUsd: toNum(r.spot_usdc_hold_usd),
        spotUsdcAvailableUsd: toNum(r.spot_usdc_available_usd),
        effectiveAccountValue: toNum(r.effective_account_value),
        totalNtlPos: toNum(r.total_ntl_pos),
        totalMarginUsed: toNum(r.total_margin_used),
        totalUnrealizedPnl: toNum(r.total_unrealized_pnl),
        unrealizedPnlRatio: toNum(r.unrealized_pnl_ratio),
        perpUnrealizedPnlRatio: toNum(r.perp_unrealized_pnl_ratio),
        perpNetDeltaRatio: toNullableNum(r.perp_net_delta_ratio),
        spotNonUsdcNtlUsd: toNum(r.spot_non_usdc_ntl_usd),
        spotPerpHedgeRatio: toNullableNum(r.spot_perp_hedge_ratio),
        openPositionsCount: toNum(r.open_positions_count),
        maxPositionLeverage: toNum(r.max_position_leverage),
        positionsJson: String(r.positions_json ?? '[]'),
      });
    }
    return out;
  }

  /** 按时间范围查询指定币种多周期已收盘 K 线（严格 is_closed=1 AND close_time_ms <= asOfMs） */
  async fetchClosedCandlesRange(
    coin: string,
    interval: PitCandleInterval,
    fromMs: number,
    asOfMs: number,
  ): Promise<PitCandle[]> {
    if (fromMs >= asOfMs) return [];
    const intervalMs = CANDLE_INTERVAL_MS[interval];
    const sql = `
SELECT
    open_time_ms,
    close_time_ms,
    toFloat64(open) AS open,
    toFloat64(high) AS high,
    toFloat64(low) AS low,
    toFloat64(close) AS close,
    is_closed
FROM echelonfi.hl_candles FINAL
WHERE network = {network:String}
  AND coin = {coin:String}
  AND interval = {interval:String}
  AND is_closed = 1
  AND open_time_ms >= {fromMs:Int64}
  AND close_time_ms <= {asOfMs:Int64}
ORDER BY close_time_ms ASC, open_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      coin: coin.trim(),
      interval,
      fromMs,
      asOfMs,
    });
    const out: PitCandle[] = [];
    for (const r of rows) {
      const openMs = toNum(r.open_time_ms, Number.NaN);
      const closeMs = toNum(r.close_time_ms, Number.NaN);
      if (
        Number(r.is_closed) !== 1 ||
        !Number.isFinite(openMs) ||
        !Number.isFinite(closeMs) ||
        closeMs <= openMs ||
        closeMs > asOfMs ||
        openMs + intervalMs > asOfMs
      ) {
        throw new PitViolationError(
          'fetchClosedCandlesRange',
          asOfMs,
          `越界或未收盘 K 线 coin=${coin} interval=${interval} open=${openMs} close=${closeMs}`,
        );
      }
      out.push({
        openMs,
        closeMs,
        open: toNum(r.open),
        high: toNum(r.high),
        low: toNum(r.low),
        close: toNum(r.close),
      });
    }
    return out;
  }

  /** 查询已收盘 1h 成交额序列（严格 is_closed=1 AND close_time_ms <= asOfMs，用于动态 PIT 滚动 24h 流动性） */
  async fetchClosedHourlyVolumeRange(
    coin: string,
    fromMs: number,
    asOfMs: number,
  ): Promise<PitHourlyVolumePoint[]> {
    if (fromMs >= asOfMs) return [];
    const intervalMs = CANDLE_INTERVAL_MS['1h'];
    const sql = `
SELECT
    open_time_ms,
    close_time_ms,
    toFloat64(quote_volume) AS quote_volume,
    is_closed
FROM echelonfi.hl_candles FINAL
WHERE network = {network:String}
  AND coin = {coin:String}
  AND interval = '1h'
  AND is_closed = 1
  AND open_time_ms >= {fromMs:Int64}
  AND close_time_ms <= {asOfMs:Int64}
ORDER BY close_time_ms ASC, open_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      coin: coin.trim(),
      fromMs,
      asOfMs,
    });
    const out: PitHourlyVolumePoint[] = [];
    for (const r of rows) {
      const openMs = toNum(r.open_time_ms, Number.NaN);
      const closeMs = toNum(r.close_time_ms, Number.NaN);
      if (
        Number(r.is_closed) !== 1 ||
        !Number.isFinite(openMs) ||
        !Number.isFinite(closeMs) ||
        closeMs <= openMs ||
        closeMs > asOfMs ||
        openMs + intervalMs > asOfMs
      ) {
        throw new PitViolationError(
          'fetchClosedHourlyVolumeRange',
          asOfMs,
          `越界或未收盘 1h 成交额 coin=${coin} open=${openMs} close=${closeMs}`,
        );
      }
      out.push({
        closeMs,
        quoteVolumeUsd: Math.max(0, toNum(r.quote_volume)),
      });
    }
    return out;
  }

  /** 并行拉取单个交易者在 [fromMs, asOfMs) 窗口的全部原始行为与快照数据 */
  async fetchTraderBundle(
    trader: `0x${string}`,
    fromMs: number,
    asOfMs: number,
  ): Promise<TraderRawBundle> {
    const addr = trader.trim().toLowerCase() as `0x${string}`;
    const [fills, fundingPayments, ledgerUpdates, positionSnapshots] = await Promise.all([
      this.pitSource.whaleFills(addr, fromMs, asOfMs),
      this.fetchTraderFundingPayments(addr, fromMs, asOfMs),
      this.fetchTraderLedgerUpdates(addr, fromMs, asOfMs),
      this.fetchTraderPositionSnapshots(addr, fromMs, asOfMs),
    ]);
    const coinSet = new Set<string>();
    for (const f of fills) {
      if (f.coin && !f.coin.startsWith('@')) {
        coinSet.add(f.coin);
      }
    }
    return {
      address: addr,
      fills,
      fundingPayments,
      ledgerUpdates,
      positionSnapshots,
      coins: Array.from(coinSet),
    };
  }

  /** 创建批量重算共用的多周期 K 线与资金费率内存缓存（避免 86+ 人扫描重复查同一币种） */
  createMarketDataCache(fromMs: number, asOfMs: number): MarketDataWindowCache {
    const candles1hByCoin: Record<string, PitCandle[]> = {};
    const candles15mByCoin: Record<string, PitCandle[]> = {};
    const candles4hByCoin: Record<string, PitCandle[]> = {};
    const pitVol1hByCoin: Record<string, PitHourlyVolumePoint[]> = {};
    const fundingRatesByCoin: Record<string, RichPitFunding[]> = {};
    const loadedCoins = new Set<string>();
    const inflight = new Map<string, Promise<void>>();

    // 预留前置热身 K 线窗口（1h 预留 48h，4h 预留 10d）确保窗口首笔开仓即可计算 24h 波动率与 4h EMA20
    const from1hMs = fromMs - 3 * DAY_MS;
    const from4hMs = fromMs - 14 * DAY_MS;
    const from15mMs = Math.max(fromMs - DAY_MS, asOfMs - 55 * DAY_MS);

    const loadOneCoin = async (coin: string) => {
      const [c1h, c15m, c4h, vol1h, fr] = await Promise.all([
        this.fetchClosedCandlesRange(coin, '1h', from1hMs, asOfMs),
        this.fetchClosedCandlesRange(coin, '15m', from15mMs, asOfMs),
        this.fetchClosedCandlesRange(coin, '4h', from4hMs, asOfMs),
        this.fetchClosedHourlyVolumeRange(coin, from1hMs, asOfMs).catch(() => [] as PitHourlyVolumePoint[]),
        this.pitSource.fundingHistory(coin, fromMs, asOfMs),
      ]);
      candles1hByCoin[coin] = c1h;
      candles15mByCoin[coin] = c15m;
      candles4hByCoin[coin] = c4h;
      pitVol1hByCoin[coin] = vol1h;
      fundingRatesByCoin[coin] = fr;
      loadedCoins.add(coin);
    };

    const ensureCoinsLoaded = async (coins: Iterable<string>) => {
      const pending: string[] = [];
      for (const raw of coins) {
        const coin = raw.trim();
        if (!coin || coin.startsWith('@') || loadedCoins.has(coin)) continue;
        pending.push(coin);
      }
      if (pending.length === 0) return;

      // 控制并发度为 6，对本地 CH 既高效又平稳
      const concurrency = 6;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < pending.length) {
          const coin = pending[cursor++]!;
          let task = inflight.get(coin);
          if (!task) {
            task = loadOneCoin(coin).finally(() => inflight.delete(coin));
            inflight.set(coin, task);
          }
          await task;
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, pending.length) }, () => runWorker()),
      );
    };

    return {
      candles1hByCoin,
      candles15mByCoin,
      candles4hByCoin,
      pitVol1hByCoin,
      fundingRatesByCoin,
      ensureCoinsLoaded,
    };
  }
}
