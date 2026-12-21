import type { RoundTripFillInput, RoundTripMarketType } from './round-trips.js';
import type {
  PitCandle,
  PitFill,
  PitFunding,
  PointInTimeSource,
} from './types.js';

/** 支持的 K 线周期 */
export type PitCandleInterval = '15m' | '1h' | '4h';

/** 资产匿名类别（与 decision-core / ClickHouse 枚举一致） */
export type PitAssetClass = 'major' | 'altcoin' | 'HIP-3';

export const CANDLE_INTERVAL_MS: Readonly<Record<PitCandleInterval, number>> = {
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
};

export const DEFAULT_CH_URL = 'http://127.0.0.1:18123';
export const DEFAULT_CH_DATABASE = 'echelonfi';
/** 强制默认只读研究账号（无权直查 echelonfi_raw.*） */
export const DEFAULT_CH_RO_USER = 'echelon_research_ro';
const DEFAULT_CH_RO_DEV_PASSWORD = 'echelonfi_ro_dev';
export const DEFAULT_POSITION_SNAPSHOT_STALENESS_MS = 15 * 60_000;
export const DEFAULT_MACRO_INDEX_STALENESS_MS = 48 * 3_600_000;
const DAY_MS = 86_400_000;

/**
 * V2 点时交易者成交明细（向上兼容 V1 PitFill 与 RoundTripFillInput，可直接喂给 reconstructRoundTrips）
 */
export interface RichPitFill extends PitFill, RoundTripFillInput {
  tid: string;
  oid: string | null;
  twapId: string | null;
  marketType: RoundTripMarketType;
  dex: string;
  dir: string;
  notionalUsd: number;
  startPosition: number;
  fee: number;
  feeToken: string;
  crossed: boolean;
  isSelfLiquidation: boolean;
  hash: string;
}

/** V2 点时已收盘 K 线（向上兼容 V1 PitCandle） */
export interface RichPitCandle extends PitCandle {
  interval: PitCandleInterval;
  volume: number;
  quoteVolume: number;
  tradeCount: number;
  isClosed: true;
}

/** V2 点时资金费率记录（向上兼容 V1 PitFunding） */
export interface RichPitFunding extends PitFunding {
  premium: number;
}

/** V2 点时持仓与浮亏快照（含 Unified Account 零双算字段与永续防稀释浮亏率） */
export interface PitPositionSnapshot {
  snapshotTimeMs: number;
  accountAbstraction: string;
  accountValue: number;
  spotUsdcUsd: number;
  spotUsdcHoldUsd: number;
  spotUsdcAvailableUsd: number;
  effectiveAccountValue: number;
  totalNtlPos: number;
  totalMarginUsed: number;
  totalUnrealizedPnl: number;
  unrealizedPnlRatio: number;
  perpUnrealizedPnlRatio: number;
  perpNetDeltaRatio: number | null;
  spotNonUsdcNtlUsd: number;
  spotPerpHedgeRatio: number | null;
  openPositionsCount: number;
  maxPositionLeverage: number;
  positionsJson: string;
}

/** V2 匿名化行业/媒体情报窗口聚合行（仅来自 echelonfi.v_intel_media_anonymized，物理隔离原文） */
export interface PitAnonymizedIntelBucket {
  eventCategory: string;
  impactScope: string;
  maxSeverity: number;
  avgSentiment: number;
  distinctEventCount: number;
  latestPublishedAtMs: number;
  latestEffectiveAvailableAtMs: number;
}

/** V2 点时宏观情绪/流动性指数（来自 echelonfi.intel_macro_indices） */
export interface PitMacroIndex {
  indexName: string;
  valueNum: number;
  classification: string;
  publishedAtMs: number;
  effectiveAvailableAtMs: number;
  isBackfilled: boolean;
  source: string;
}

/** 扩展 V2 点时数据源契约（完全向后兼容 V1 PointInTimeSource） */
export interface RichPointInTimeSource extends PointInTimeSource {
  whaleFills(whale: `0x${string}`, fromMs: number, asOfMs: number): Promise<RichPitFill[]>;
  closedCandles(
    coin: string,
    interval: PitCandleInterval,
    count: number,
    asOfMs: number,
  ): Promise<RichPitCandle[]>;
  fundingHistory(coin: string, fromMs: number, asOfMs: number): Promise<RichPitFunding[]>;
  fundingAt(coin: string, asOfMs: number): Promise<RichPitFunding | null>;
  positionSnapshotAt(
    trader: `0x${string}`,
    asOfMs: number,
    maxStalenessMs?: number,
  ): Promise<PitPositionSnapshot | null>;
  anonymizedIntelWindow(
    asOfMs: number,
    lookbackMs: number,
    assetClass: PitAssetClass,
    coin: string,
  ): Promise<PitAnonymizedIntelBucket[]>;
  macroIndexAt(
    indexKey: string,
    asOfMs: number,
    maxStalenessMs?: number,
  ): Promise<PitMacroIndex | null>;
}

/** ClickHouse 点时数据源构造配置 */
export interface ClickHousePitSourceOptions {
  /** ClickHouse HTTP 地址，默认 http://127.0.0.1:18123 */
  url?: string;
  /** 数据库名，默认 echelonfi */
  database?: string;
  /** 默认强制只读账号 echelon_research_ro */
  username?: string;
  /** 只读账号密码（未传时依次取环境变量 CH_RO_PASSWORD 与本地开发默认口令） */
  password?: string;
  /** 网络标识，默认 mainnet */
  network?: 'mainnet' | 'testnet';
  /** 单次 HTTP 查询防挂死超时（ms），默认 20_000 */
  requestTimeoutMs?: number;
  /** positionSnapshotAt 默认最大陈旧度（ms），默认 15 分钟 */
  maxPositionSnapshotStalenessMs?: number;
  /** macroIndexAt 默认最大陈旧度（ms），默认 48 小时 */
  maxMacroIndexStalenessMs?: number;
  /** 可注入自定义 fetch（单测或代理） */
  fetchImpl?: typeof fetch;
}

/** JS 侧防前视二次校验违例异常（数据库或中间层吐出越界数据时立即阻断） */
export class PitViolationError extends Error {
  readonly method: string;
  readonly asOfMs: number;

  constructor(method: string, asOfMs: number, detail: string) {
    super(`PIT 零前视断言失败 [${method}] (asOfMs=${asOfMs}): ${detail}`);
    this.name = 'PitViolationError';
    this.method = method;
    this.asOfMs = asOfMs;
  }
}

/** ClickHouse HTTP 查询异常 */
export class ClickHouseQueryError extends Error {
  readonly status: number;
  readonly responseBody: string;

  constructor(status: number, responseBody: string) {
    super(`ClickHouse HTTP ${status}: ${responseBody.slice(0, 500)}`);
    this.name = 'ClickHouseQueryError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/**
 * 保留 Hyperliquid 原生币种大小写（如 `kPEPE`、`kFLOKI`、`xyz:AMD`、`vntl:OpenAI`）；
 * 仅在调用方传入纯小写非 HIP-3 币名（如 `'btc'`）时转为大写 `'BTC'`。
 */
function normalizeCoin(coin: string): string {
  const trimmed = coin.trim();
  if (!trimmed) return '';
  if (trimmed.includes(':')) return trimmed;
  if (/^[a-z0-9_-]+$/.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

/**
 * 推导用于匹配 `intel_media_items.asset_tags` 的大写基础 Ticker：
 * - `'xyz:AMD'` -> `'AMD'`
 * - `'kPEPE'` / `'kFLOKI'` -> `'PEPE'` / `'FLOKI'`
 * - `'btc'` -> `'BTC'`
 */
function deriveIntelAssetTag(coin: string): string {
  const trimmed = coin.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    return trimmed.slice(colonIdx + 1).toUpperCase();
  }
  const kMatch = /^k([A-Z][A-Z0-9]*)$/.exec(trimmed);
  if (kMatch && kMatch[1]) {
    return kMatch[1];
  }
  return trimmed.toUpperCase();
}

function toFiniteNumber(value: unknown, field: string, method: string, asOfMs: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new PitViolationError(method, asOfMs, `字段 ${field} 不是合法有限数值: ${String(value)}`);
  }
  return n;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function toNullableId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s || s === '0') return null;
  return s;
}

function assertValidTimestamp(value: number, label: string, method: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new PitViolationError(method, value, `参数 ${label} 必须为有限整数毫秒时间戳: ${value}`);
  }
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

/**
 * ClickHouse 严格零前视点时数据源（基于 Node 24 原生 fetch + 参数化 HTTP JSONEachRow）：
 * - 强制默认使用只读账号 `echelon_research_ro`（物理隔离，无权直查 `echelonfi_raw.*`）；
 * - 实现规范第 7.1 节全部 6 类点时查询，并向下兼容 V1 `PointInTimeSource`；
 * - 所有返回结果在 JS 侧二次执行防前视断言（SQL + JS 双保险），源码零系统时钟依赖。
 */
export class ClickHousePitSource implements RichPointInTimeSource {
  readonly url: string;
  readonly database: string;
  readonly username: string;
  readonly network: 'mainnet' | 'testnet';
  private readonly password: string;
  private readonly requestTimeoutMs: number;
  private readonly maxPositionSnapshotStalenessMs: number;
  private readonly maxMacroIndexStalenessMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClickHousePitSourceOptions = {}) {
    this.url = (options.url ?? process.env.CH_URL ?? DEFAULT_CH_URL).replace(/\/+$/, '');
    this.database = options.database ?? process.env.CH_DATABASE ?? DEFAULT_CH_DATABASE;
    this.username = options.username ?? process.env.CH_RO_USER ?? DEFAULT_CH_RO_USER;
    this.password =
      options.password ?? process.env.CH_RO_PASSWORD ?? DEFAULT_CH_RO_DEV_PASSWORD;
    this.network = options.network ?? 'mainnet';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    this.maxPositionSnapshotStalenessMs =
      options.maxPositionSnapshotStalenessMs ?? DEFAULT_POSITION_SNAPSHOT_STALENESS_MS;
    this.maxMacroIndexStalenessMs =
      options.maxMacroIndexStalenessMs ?? DEFAULT_MACRO_INDEX_STALENESS_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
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

  /**
   * 1. 交易者历史成交（严格 fill_time_ms >= fromMs AND fill_time_ms < asOfMs AND market_type != 'spot'）
   */
  async whaleFills(
    whale: `0x${string}`,
    fromMs: number,
    asOfMs: number,
  ): Promise<RichPitFill[]> {
    assertValidTimestamp(fromMs, 'fromMs', 'whaleFills');
    assertValidTimestamp(asOfMs, 'asOfMs', 'whaleFills');
    if (fromMs >= asOfMs) return [];

    const traderAddress = whale.trim().toLowerCase();
    const sql = `
SELECT
    toString(tid) AS tid,
    toString(oid) AS oid,
    coin,
    market_type,
    dex,
    side,
    dir,
    toFloat64(px) AS px,
    toFloat64(sz) AS sz,
    toFloat64(notional_usd) AS notional_usd,
    toFloat64(start_position) AS start_position,
    toFloat64(closed_pnl) AS closed_pnl,
    toFloat64(fee) AS fee,
    fee_token,
    crossed,
    is_self_liquidation,
    twap_id,
    hash,
    fill_time_ms
FROM echelonfi.hl_trader_fills FINAL
WHERE network = {network:String}
  AND trader_address = {traderAddress:String}
  AND market_type != 'spot'
  AND market_type IN ('perp', 'hip3_perp')
  AND fill_time_ms >= {fromMs:Int64}
  AND fill_time_ms < {asOfMs:Int64}
ORDER BY fill_time_ms ASC, tid ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      traderAddress,
      fromMs,
      asOfMs,
    });

    const out: RichPitFill[] = [];
    for (const r of rows) {
      const timeMs = toFiniteNumber(r.fill_time_ms, 'fill_time_ms', 'whaleFills', asOfMs);
      const coin = String(r.coin ?? '');
      const rawMt = String(r.market_type ?? '');

      // JS 侧双保险零前视与现货隔离断言
      if (timeMs < fromMs || timeMs >= asOfMs) {
        throw new PitViolationError(
          'whaleFills',
          asOfMs,
          `返回越界成交时间 fill_time_ms=${timeMs}，要求 [${fromMs}, ${asOfMs})`,
        );
      }
      if (rawMt === 'spot' || (rawMt !== 'perp' && rawMt !== 'hip3_perp') || coin.startsWith('@')) {
        throw new PitViolationError(
          'whaleFills',
          asOfMs,
          `返回非法市场类型成交 coin=${coin}, market_type=${rawMt}`,
        );
      }

      const side = String(r.side ?? '');
      if (side !== 'B' && side !== 'A') {
        throw new PitViolationError('whaleFills', asOfMs, `返回非法成交方向 side=${side}`);
      }

      out.push({
        timeMs,
        tid: String(r.tid ?? ''),
        oid: toNullableId(r.oid),
        twapId: toNullableId(r.twap_id),
        coin,
        marketType: rawMt,
        dex: String(r.dex ?? ''),
        side,
        dir: String(r.dir ?? ''),
        px: toFiniteNumber(r.px, 'px', 'whaleFills', asOfMs),
        sz: toFiniteNumber(r.sz, 'sz', 'whaleFills', asOfMs),
        notionalUsd: toFiniteNumber(r.notional_usd, 'notional_usd', 'whaleFills', asOfMs),
        startPosition: toFiniteNumber(r.start_position, 'start_position', 'whaleFills', asOfMs),
        closedPnl: toFiniteNumber(r.closed_pnl, 'closed_pnl', 'whaleFills', asOfMs),
        fee: toFiniteNumber(r.fee, 'fee', 'whaleFills', asOfMs),
        feeToken: String(r.fee_token ?? 'USDC'),
        crossed: Number(r.crossed) === 1,
        isSelfLiquidation: Number(r.is_self_liquidation) === 1,
        hash: String(r.hash ?? ''),
      });
    }

    return out;
  }

  /**
   * 2. 多周期已收盘 K 线（严格 is_closed = 1 AND close_time_ms <= asOfMs AND open_time_ms + intervalMs <= asOfMs）
   */
  async closedCandles(
    coin: string,
    interval: PitCandleInterval,
    count: number,
    asOfMs: number,
  ): Promise<RichPitCandle[]> {
    assertValidTimestamp(asOfMs, 'asOfMs', 'closedCandles');
    if (!Number.isInteger(count) || count <= 0) return [];
    const intervalMs = CANDLE_INTERVAL_MS[interval];
    if (!intervalMs) {
      throw new PitViolationError('closedCandles', asOfMs, `不支持的 K 线周期: ${String(interval)}`);
    }

    const normCoin = normalizeCoin(coin);
    const sql = `
SELECT
    open_time_ms,
    close_time_ms,
    toFloat64(open) AS open,
    toFloat64(high) AS high,
    toFloat64(low) AS low,
    toFloat64(close) AS close,
    toFloat64(volume) AS volume,
    toFloat64(quote_volume) AS quote_volume,
    trade_count,
    is_closed
FROM (
    SELECT *
    FROM echelonfi.hl_candles FINAL
    WHERE network = {network:String}
      AND coin = {coin:String}
      AND interval = {interval:String}
      AND is_closed = 1
      AND close_time_ms <= {asOfMs:Int64}
    ORDER BY close_time_ms DESC
    LIMIT {count:UInt32}
)
ORDER BY open_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      coin: normCoin,
      interval,
      asOfMs,
      count,
    });

    const out: RichPitCandle[] = [];
    for (const r of rows) {
      const openMs = toFiniteNumber(r.open_time_ms, 'open_time_ms', 'closedCandles', asOfMs);
      const closeMs = toFiniteNumber(r.close_time_ms, 'close_time_ms', 'closedCandles', asOfMs);
      const isClosed = Number(r.is_closed) === 1;

      // JS 侧双保险零前视断言：绝不放行未收盘或跨过 asOfMs 的进行中 K 线
      if (!isClosed || closeMs <= openMs || closeMs > asOfMs || openMs + intervalMs > asOfMs) {
        throw new PitViolationError(
          'closedCandles',
          asOfMs,
          `返回未收盘或未来 K 线 coin=${normCoin} interval=${interval} openMs=${openMs} closeMs=${closeMs} isClosed=${String(r.is_closed)}`,
        );
      }

      out.push({
        interval,
        openMs,
        closeMs,
        open: toFiniteNumber(r.open, 'open', 'closedCandles', asOfMs),
        high: toFiniteNumber(r.high, 'high', 'closedCandles', asOfMs),
        low: toFiniteNumber(r.low, 'low', 'closedCandles', asOfMs),
        close: toFiniteNumber(r.close, 'close', 'closedCandles', asOfMs),
        volume: toFiniteNumber(r.volume, 'volume', 'closedCandles', asOfMs),
        quoteVolume: toFiniteNumber(r.quote_volume, 'quote_volume', 'closedCandles', asOfMs),
        tradeCount: toFiniteNumber(r.trade_count ?? 0, 'trade_count', 'closedCandles', asOfMs),
        isClosed: true,
      });
    }

    return out;
  }

  /**
   * 3a. 币种资金费率历史序列（严格 fromMs <= funding_time_ms <= asOfMs，升序）
   */
  async fundingHistory(
    coin: string,
    fromMs: number,
    asOfMs: number,
  ): Promise<RichPitFunding[]> {
    assertValidTimestamp(fromMs, 'fromMs', 'fundingHistory');
    assertValidTimestamp(asOfMs, 'asOfMs', 'fundingHistory');
    if (fromMs > asOfMs) return [];

    const normCoin = normalizeCoin(coin);
    const sql = `
SELECT
    funding_time_ms,
    toFloat64(funding_rate) AS funding_rate,
    toFloat64(premium) AS premium
FROM echelonfi.hl_funding_rates FINAL
WHERE network = {network:String}
  AND coin = {coin:String}
  AND funding_time_ms >= {fromMs:Int64}
  AND funding_time_ms <= {asOfMs:Int64}
ORDER BY funding_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      coin: normCoin,
      fromMs,
      asOfMs,
    });

    const out: RichPitFunding[] = [];
    for (const r of rows) {
      const timeMs = toFiniteNumber(r.funding_time_ms, 'funding_time_ms', 'fundingHistory', asOfMs);
      if (timeMs < fromMs || timeMs > asOfMs) {
        throw new PitViolationError(
          'fundingHistory',
          asOfMs,
          `返回越界资金费时间 funding_time_ms=${timeMs}，要求 [${fromMs}, ${asOfMs}]`,
        );
      }
      out.push({
        timeMs,
        rate: toFiniteNumber(r.funding_rate, 'funding_rate', 'fundingHistory', asOfMs),
        premium: toFiniteNumber(r.premium ?? 0, 'premium', 'fundingHistory', asOfMs),
      });
    }
    return out;
  }

  /**
   * 3b. 最近一条资金费率（严格 funding_time_ms <= asOfMs）
   */
  async fundingAt(coin: string, asOfMs: number): Promise<RichPitFunding | null> {
    assertValidTimestamp(asOfMs, 'asOfMs', 'fundingAt');
    const normCoin = normalizeCoin(coin);
    const sql = `
SELECT
    funding_time_ms,
    toFloat64(funding_rate) AS funding_rate,
    toFloat64(premium) AS premium
FROM echelonfi.hl_funding_rates FINAL
WHERE network = {network:String}
  AND coin = {coin:String}
  AND funding_time_ms <= {asOfMs:Int64}
ORDER BY funding_time_ms DESC
LIMIT 1
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      coin: normCoin,
      asOfMs,
    });

    const r = rows[0];
    if (!r) return null;
    const timeMs = toFiniteNumber(r.funding_time_ms, 'funding_time_ms', 'fundingAt', asOfMs);
    if (timeMs > asOfMs) {
      throw new PitViolationError(
        'fundingAt',
        asOfMs,
        `返回未来资金费时间 funding_time_ms=${timeMs} > asOfMs=${asOfMs}`,
      );
    }
    return {
      timeMs,
      rate: toFiniteNumber(r.funding_rate, 'funding_rate', 'fundingAt', asOfMs),
      premium: toFiniteNumber(r.premium ?? 0, 'premium', 'fundingAt', asOfMs),
    };
  }

  /**
   * 4. 交易者定时持仓与浮亏快照（严格 snapshot_time_ms <= asOfMs 且未超陈旧上限；无历史快照诚实返回 null）
   */
  async positionSnapshotAt(
    trader: `0x${string}`,
    asOfMs: number,
    maxStalenessMs = this.maxPositionSnapshotStalenessMs,
  ): Promise<PitPositionSnapshot | null> {
    assertValidTimestamp(asOfMs, 'asOfMs', 'positionSnapshotAt');
    assertValidTimestamp(maxStalenessMs, 'maxStalenessMs', 'positionSnapshotAt');
    if (maxStalenessMs < 0) return null;

    const traderAddress = trader.trim().toLowerCase();
    const minSnapshotMs = asOfMs - maxStalenessMs;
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
  AND snapshot_time_ms <= {asOfMs:Int64}
  AND snapshot_time_ms >= {minSnapshotMs:Int64}
ORDER BY snapshot_time_ms DESC
LIMIT 1
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      traderAddress,
      asOfMs,
      minSnapshotMs,
    });

    const r = rows[0];
    if (!r) return null;

    const snapshotTimeMs = toFiniteNumber(
      r.snapshot_time_ms,
      'snapshot_time_ms',
      'positionSnapshotAt',
      asOfMs,
    );
    if (snapshotTimeMs > asOfMs || snapshotTimeMs < minSnapshotMs) {
      throw new PitViolationError(
        'positionSnapshotAt',
        asOfMs,
        `返回越界持仓快照时间 snapshot_time_ms=${snapshotTimeMs}，要求 [${minSnapshotMs}, ${asOfMs}]`,
      );
    }

    return {
      snapshotTimeMs,
      accountAbstraction: String(r.account_abstraction ?? 'unknown'),
      accountValue: toFiniteNumber(r.account_value, 'account_value', 'positionSnapshotAt', asOfMs),
      spotUsdcUsd: toFiniteNumber(r.spot_usdc_usd ?? 0, 'spot_usdc_usd', 'positionSnapshotAt', asOfMs),
      spotUsdcHoldUsd: toFiniteNumber(
        r.spot_usdc_hold_usd ?? 0,
        'spot_usdc_hold_usd',
        'positionSnapshotAt',
        asOfMs,
      ),
      spotUsdcAvailableUsd: toFiniteNumber(
        r.spot_usdc_available_usd ?? 0,
        'spot_usdc_available_usd',
        'positionSnapshotAt',
        asOfMs,
      ),
      effectiveAccountValue: toFiniteNumber(
        r.effective_account_value,
        'effective_account_value',
        'positionSnapshotAt',
        asOfMs,
      ),
      totalNtlPos: toFiniteNumber(r.total_ntl_pos ?? 0, 'total_ntl_pos', 'positionSnapshotAt', asOfMs),
      totalMarginUsed: toFiniteNumber(
        r.total_margin_used ?? 0,
        'total_margin_used',
        'positionSnapshotAt',
        asOfMs,
      ),
      totalUnrealizedPnl: toFiniteNumber(
        r.total_unrealized_pnl ?? 0,
        'total_unrealized_pnl',
        'positionSnapshotAt',
        asOfMs,
      ),
      unrealizedPnlRatio: toFiniteNumber(
        r.unrealized_pnl_ratio ?? 0,
        'unrealized_pnl_ratio',
        'positionSnapshotAt',
        asOfMs,
      ),
      perpUnrealizedPnlRatio: toFiniteNumber(
        r.perp_unrealized_pnl_ratio ?? 0,
        'perp_unrealized_pnl_ratio',
        'positionSnapshotAt',
        asOfMs,
      ),
      perpNetDeltaRatio: toNullableNumber(r.perp_net_delta_ratio),
      spotNonUsdcNtlUsd: toFiniteNumber(
        r.spot_non_usdc_ntl_usd ?? 0,
        'spot_non_usdc_ntl_usd',
        'positionSnapshotAt',
        asOfMs,
      ),
      spotPerpHedgeRatio: toNullableNumber(r.spot_perp_hedge_ratio),
      openPositionsCount: toFiniteNumber(
        r.open_positions_count ?? 0,
        'open_positions_count',
        'positionSnapshotAt',
        asOfMs,
      ),
      maxPositionLeverage: toFiniteNumber(
        r.max_position_leverage ?? 0,
        'max_position_leverage',
        'positionSnapshotAt',
        asOfMs,
      ),
      positionsJson: String(r.positions_json ?? '[]'),
    };
  }

  /**
   * 5. 匿名化行业/媒体情报窗口聚合（走高速前缀索引脱敏表 echelonfi.intel_asset_category_events）：
   * - 表按 (asset_symbol, event_category, effective_available_at_ms, item_id) 建前缀索引且物理不含原文/标题/URL；
   * - 严格红队两层 SQL：内层先利用 asset_symbol 前缀索引裁剪并按 ORDER BY ingested_at_ms ASC LIMIT 1 BY item_id 锁不可变首版，
   *   外层再施加 published_at_ms / effective_available_at_ms <= asOfMs 与 4 分支 impact_scope + uniqExact(event_dedup_bucket) 跨语种去重。
   */
  async anonymizedIntelWindow(
    asOfMs: number,
    lookbackMs: number,
    assetClass: PitAssetClass,
    coin: string,
  ): Promise<PitAnonymizedIntelBucket[]> {
    assertValidTimestamp(asOfMs, 'asOfMs', 'anonymizedIntelWindow');
    assertValidTimestamp(lookbackMs, 'lookbackMs', 'anonymizedIntelWindow');
    if (lookbackMs < 0) return [];

    const windowStartMs = asOfMs - lookbackMs;
    const outerFromMs = windowStartMs - DAY_MS;
    const outerToMs = asOfMs + DAY_MS;
    const normCoin = normalizeCoin(coin);
    const assetTag = deriveIntelAssetTag(normCoin);

    const sql = `
SELECT
    event_category,
    impact_scope,
    max(severity_level) AS max_severity,
    round(avg(sentiment_score), 4) AS avg_sentiment,
    uniqExact(event_dedup_bucket) AS distinct_event_count,
    max(published_at_ms) AS latest_published_at_ms,
    max(effective_available_at_ms) AS latest_effective_available_at_ms
FROM (
    SELECT
        item_id,
        asset_symbol,
        event_category,
        impact_scope,
        severity_level,
        sentiment_score,
        event_dedup_bucket,
        published_at_ms,
        ingested_at_ms,
        effective_available_at_ms
    FROM echelonfi.intel_asset_category_events
    WHERE asset_symbol IN ('MARKET', {coin:String}, {assetTag:String})
      AND published_at_ms >= {outerFromMs:Int64}
      AND published_at_ms <= {outerToMs:Int64}
    ORDER BY
        ingested_at_ms ASC,
        effective_available_at_ms ASC,
        if(asset_symbol IN ({coin:String}, {assetTag:String}), 0, 1) ASC
    LIMIT 1 BY item_id
)
WHERE published_at_ms >= {windowStartMs:Int64}
  AND published_at_ms <= {asOfMs:Int64}
  AND effective_available_at_ms <= {asOfMs:Int64}
  AND (
    impact_scope = 'market_wide'
    OR (impact_scope = 'major_only' AND {assetClass:String} = 'major')
    OR (impact_scope = 'altcoin_sector' AND {assetClass:String} = 'altcoin')
    OR asset_symbol IN ({coin:String}, {assetTag:String})
  )
GROUP BY event_category, impact_scope
ORDER BY max_severity DESC, event_category ASC, impact_scope ASC
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      outerFromMs,
      outerToMs,
      windowStartMs,
      asOfMs,
      assetClass,
      coin: normCoin,
      assetTag,
    });

    const out: PitAnonymizedIntelBucket[] = [];
    for (const r of rows) {
      // 物理脱敏双保险：禁止任何原文列透传
      if ('raw_title' in r || 'raw_summary' in r || 'canonical_url' in r) {
        throw new PitViolationError(
          'anonymizedIntelWindow',
          asOfMs,
          '返回结果包含禁止透传的原文列（raw_title / raw_summary / canonical_url）',
        );
      }

      const latestPublishedAtMs = toFiniteNumber(
        r.latest_published_at_ms,
        'latest_published_at_ms',
        'anonymizedIntelWindow',
        asOfMs,
      );
      const latestEffectiveAvailableAtMs = toFiniteNumber(
        r.latest_effective_available_at_ms,
        'latest_effective_available_at_ms',
        'anonymizedIntelWindow',
        asOfMs,
      );

      if (
        latestPublishedAtMs < windowStartMs ||
        latestPublishedAtMs > asOfMs ||
        latestEffectiveAvailableAtMs > asOfMs
      ) {
        throw new PitViolationError(
          'anonymizedIntelWindow',
          asOfMs,
          `返回越界情报时间戳 latest_published_at_ms=${latestPublishedAtMs} latest_effective_available_at_ms=${latestEffectiveAvailableAtMs}`,
        );
      }

      out.push({
        eventCategory: String(r.event_category ?? 'none'),
        impactScope: String(r.impact_scope ?? 'market_wide'),
        maxSeverity: toFiniteNumber(r.max_severity, 'max_severity', 'anonymizedIntelWindow', asOfMs),
        avgSentiment: toFiniteNumber(
          r.avg_sentiment,
          'avg_sentiment',
          'anonymizedIntelWindow',
          asOfMs,
        ),
        distinctEventCount: toFiniteNumber(
          r.distinct_event_count,
          'distinct_event_count',
          'anonymizedIntelWindow',
          asOfMs,
        ),
        latestPublishedAtMs,
        latestEffectiveAvailableAtMs,
      });
    }

    return out;
  }

  /**
   * 6. 点时宏观情绪/流动性指数（严格 published_at_ms <= asOfMs AND effective_available_at_ms <= asOfMs）
   */
  async macroIndexAt(
    indexKey: string,
    asOfMs: number,
    maxStalenessMs = this.maxMacroIndexStalenessMs,
  ): Promise<PitMacroIndex | null> {
    assertValidTimestamp(asOfMs, 'asOfMs', 'macroIndexAt');
    assertValidTimestamp(maxStalenessMs, 'maxStalenessMs', 'macroIndexAt');
    if (maxStalenessMs < 0) return null;

    const minPublishedMs = asOfMs - maxStalenessMs;
    const sql = `
SELECT
    index_name,
    value_num,
    classification,
    published_at_ms,
    effective_available_at_ms,
    is_backfilled,
    source
FROM echelonfi.intel_macro_indices FINAL
WHERE index_name = {indexKey:String}
  AND published_at_ms <= {asOfMs:Int64}
  AND effective_available_at_ms <= {asOfMs:Int64}
  AND published_at_ms >= {minPublishedMs:Int64}
ORDER BY published_at_ms DESC
LIMIT 1
FORMAT JSONEachRow
`.trim();

    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      indexKey: indexKey.trim(),
      asOfMs,
      minPublishedMs,
    });

    const r = rows[0];
    if (!r) return null;

    const publishedAtMs = toFiniteNumber(
      r.published_at_ms,
      'published_at_ms',
      'macroIndexAt',
      asOfMs,
    );
    const effectiveAvailableAtMs = toFiniteNumber(
      r.effective_available_at_ms,
      'effective_available_at_ms',
      'macroIndexAt',
      asOfMs,
    );

    if (
      publishedAtMs > asOfMs ||
      publishedAtMs < minPublishedMs ||
      effectiveAvailableAtMs > asOfMs
    ) {
      throw new PitViolationError(
        'macroIndexAt',
        asOfMs,
        `返回越界宏观指数时间 published_at_ms=${publishedAtMs} effective_available_at_ms=${effectiveAvailableAtMs}`,
      );
    }

    return {
      indexName: String(r.index_name ?? indexKey),
      valueNum: toFiniteNumber(r.value_num, 'value_num', 'macroIndexAt', asOfMs),
      classification: String(r.classification ?? 'numeric'),
      publishedAtMs,
      effectiveAvailableAtMs,
      isBackfilled: Number(r.is_backfilled) === 1,
      source: String(r.source ?? ''),
    };
  }
}

/** 构造 ClickHouse 点时数据源的工厂函数（与 createArrayPitSource / createHlHttpPitSource 风格一致） */
export function createClickHousePitSource(
  options?: ClickHousePitSourceOptions,
): ClickHousePitSource {
  return new ClickHousePitSource(options);
}
