import type { NetworkMode } from '@echelonfi/contracts';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFn = (level: LogLevel, message: string, meta?: Record<string, unknown>) => void;

/** 最小 PostgreSQL 查询接口（兼容 pg.Pool 与单测 Mock） */
export interface PgQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount?: number | null;
}

export interface PgPoolLike {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<PgQueryResult<Row>>;
}

/** 最小 ClickHouse 接口（兼容 @clickhouse/client 与单测 Mock） */
export interface ClickHouseLike {
  insert(params: {
    table: string;
    values: unknown[];
    format: 'JSONEachRow';
  }): Promise<unknown>;
  query(params: {
    query: string;
    query_params?: Record<string, unknown>;
    format: 'JSONEachRow';
  }): Promise<{
    json<T>(): Promise<T[]>;
  }>;
}

export type SyncTaskType =
  | 'hl_candles'
  | 'hl_funding'
  | 'hl_trader_fills'
  | 'hl_trader_ledger'
  | 'hl_trader_funding'
  | 'hl_position_snapshots'
  | 'hl_trades_discovery'
  | 'intel_rss'
  | 'intel_binance_cms'
  | 'intel_macro_indices';

export type SyncWatermarkStatus =
  | 'idle'
  | 'running'
  | 'ok'
  | 'degraded'
  | 'rate_limited'
  | 'failed';

export interface SyncWatermarkRow {
  task_type: SyncTaskType;
  network: NetworkMode;
  scope_key: string;
  last_synced_time_ms: number | null;
  earliest_covered_time_ms: number | null;
  last_cursor: string | null;
  status: SyncWatermarkStatus;
  consecutive_failures: number;
  records_synced_total: number;
  last_error: string | null;
  meta_json: Record<string, unknown>;
  /** 水位线首次创建时间（毫秒） */
  created_at_ms?: number | null;
  /** 最近一次同步完成时间（毫秒） */
  last_run_finished_at_ms?: number | null;
}

export type SliceCoinTier =
  | 'core_anchor'
  | 'dynamic_top30'
  | 'full_perp_native'
  | 'full_perp_hip3'
  | 'whale_position_pinned'
  | 'candidate_backfill_pinned';

export type SliceAssetClass = 'major' | 'altcoin' | 'HIP-3';

export interface SliceUniverseCoin {
  network: NetworkMode;
  coin: string;
  tier: SliceCoinTier;
  assetClass: SliceAssetClass;
  dex: string;
  marketType: 'perp' | 'hip3_perp';
  isDelisted: boolean;
  isActive: boolean;
  dayNtlVlmUsd: number;
  openInterestUsd: number;
  maxLeverage: number | null;
  szDecimals: number | null;
  markPx: number;
}

export type CandleInterval = '15m' | '1h' | '4h';

export const CANDLE_INTERVAL_MS: Record<CandleInterval, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
};

/** ClickHouse echelonfi.hl_market_trades_slice 写入行 */
export interface HlMarketTradeSliceRow {
  network: NetworkMode;
  coin: string;
  tid: number;
  side: 'B' | 'A';
  px: string;
  sz: string;
  notional_usd: string;
  buyer: string;
  seller: string;
  taker_address: string;
  maker_address: string;
  hash: string;
  fill_time_ms: number;
  ingested_at_ms: number;
  is_ws_snapshot: 0 | 1;
  source: string;
}

/** ClickHouse echelonfi.hl_candles 写入行 */
export interface HlCandleRow {
  network: NetworkMode;
  coin: string;
  interval: CandleInterval;
  open_time_ms: number;
  close_time_ms: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  quote_volume: string;
  trade_count: number;
  is_closed: 1;
  ingested_at_ms: number;
  source: string;
}

/** ClickHouse echelonfi.hl_funding_rates 写入行 */
export interface HlFundingRateRow {
  network: NetworkMode;
  coin: string;
  funding_time_ms: number;
  funding_rate: string;
  premium: string;
  ingested_at_ms: number;
  source: string;
}

export type TraderFillMarketType = 'perp' | 'spot' | 'hip3_perp';

/** ClickHouse echelonfi.hl_trader_fills 写入行 */
export interface HlTraderFillRow {
  network: NetworkMode;
  trader_address: string;
  tid: number;
  oid: number;
  coin: string;
  market_type: TraderFillMarketType;
  dex: string;
  side: 'B' | 'A';
  dir: string;
  px: string;
  sz: string;
  notional_usd: string;
  start_position: string;
  closed_pnl: string;
  fee: string;
  fee_token: string;
  builder_fee: string | null;
  crossed: 0 | 1;
  is_self_liquidation: 0 | 1;
  liquidated_user: string;
  twap_id: number | null;
  hash: string;
  is_aggregated: 1;
  fill_time_ms: number;
  ingested_at_ms: number;
  source: string;
}

/** ClickHouse echelonfi.hl_trader_ledger_updates 写入行 */
export interface HlTraderLedgerUpdateRow {
  network: NetworkMode;
  trader_address: string;
  event_time_ms: number;
  hash: string;
  delta_type: string;
  token: string;
  amount: string;
  usdc_value: string;
  fee: string;
  raw_delta_json: string;
  ingested_at_ms: number;
  source: string;
}

/** ClickHouse echelonfi.hl_trader_funding_payments 写入行 */
export interface HlTraderFundingPaymentRow {
  network: NetworkMode;
  trader_address: string;
  coin: string;
  funding_time_ms: number;
  usdc_amount: string;
  szi: string;
  funding_rate: string;
  n_samples: number;
  ingested_at_ms: number;
  source: string;
}

export type AccountAbstractionMode =
  | 'disabled'
  | 'unifiedAccount'
  | 'portfolioMargin'
  | 'dexAbstraction'
  | 'unknown';

/** ClickHouse echelonfi.hl_trader_position_snapshots 写入行 */
export interface HlTraderPositionSnapshotRow {
  network: NetworkMode;
  trader_address: string;
  snapshot_time_ms: number;
  ingested_at_ms: number;
  account_abstraction: AccountAbstractionMode;
  account_value: string;
  spot_usdc_usd: string;
  spot_usdc_hold_usd: string;
  spot_usdc_available_usd: string;
  effective_account_value: string;
  total_ntl_pos: string;
  total_raw_usd: string;
  total_margin_used: string;
  cross_maintenance_margin_used: string;
  withdrawable: string;
  total_unrealized_pnl: string;
  unrealized_pnl_ratio: number;
  perp_unrealized_pnl_ratio: number;
  perp_net_delta_ratio: number | null;
  spot_non_usdc_ntl_usd: string;
  spot_perp_hedge_ratio: number | null;
  open_positions_count: number;
  max_position_leverage: number;
  positions_json: string;
  source: string;
}

export type CandidateBackfillStatus =
  | 'discovered'
  | 'queued'
  | 'l2_checking'
  | 'l2_pruned'
  | 'l2_passed'
  | 'backfilling'
  | 'backfilled'
  | 'excluded_pre_filter'
  | 'failed';

export type DiscoverySource = 'trades_slice_funnel' | 'manual' | 'legacy_migration';

/** 格式化数字为 ClickHouse Decimal 合法字符串（防 NaN / Infinity / 科学计数法） */
export function formatDecimal(value: number | string | null | undefined, scale: number): string {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(n)) {
    return (0).toFixed(scale);
  }
  const fixed = n.toFixed(scale);
  return fixed === `-0.${'0'.repeat(scale)}` || fixed === '-0' ? (0).toFixed(scale) : fixed;
}

export function defaultLog(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  const payload = meta ? ` ${JSON.stringify(meta)}` : '';
  if (level === 'error') {
    console.error(`[${ts}] [ERROR] ${message}${payload}`);
  } else if (level === 'warn') {
    console.warn(`[${ts}] [WARN] ${message}${payload}`);
  } else {
    console.log(`[${ts}] [INFO] ${message}${payload}`);
  }
}
