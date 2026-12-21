import type { IngestProviderType, NetworkMode } from '@echelonfi/contracts';

/** ClickHouse echelonfi.hl_market_trades_slice 写入行结构 */
export interface MarketTradeSliceRow {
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

/** ClickHouse echelonfi.market_fills 写入行结构 */
export interface MarketFillRow {
  tid: number;
  coin: string;
  side: 'B' | 'A';
  px: string;
  sz: string;
  buyer: string;
  seller: string;
  fill_time: string;
  ingested_at: string;
  source: IngestProviderType;
  network: NetworkMode;
  hash: string;
}

/** 鲸鱼实时成交候选事件（去重并生成 eventId 后转为标准 WhaleFillEvent） */
export interface WhaleFillCandidate {
  source: IngestProviderType;
  network: NetworkMode;
  whaleAddress: string;
  coin: string;
  side: 'B' | 'A';
  dir?: string;
  px: string;
  sz: string;
  tid: number;
  oid?: number;
  hash?: string;
  closedPnl?: string;
  fee?: string;
  crossed?: boolean;
  fillTimeMs: number;
  ingestedAtMs: number;
}

export interface ProviderConnectionState {
  connected: boolean;
  reconnectCount: number;
  lastError?: string;
}

export interface ProviderSubscriptionSnapshot {
  whales: string[];
  coins: string[];
  userFillsWhales: string[];
  updatedAt: string;
}

export interface UpdateSubscriptionsResult {
  subscribedWhales: number;
  subscribedCoins: number;
  updatedAt: string;
}

export interface MarketDataProviderHooks {
  onMarketFill: (fill: MarketFillRow) => void;
  onMarketTradeSlice?: (row: MarketTradeSliceRow) => void;
  onWhaleFill: (candidate: WhaleFillCandidate) => Promise<void> | void;
  onLog: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

/**
 * 可插拔市场数据源统一接口（0.0.1 使用 HlOfficialWsProvider，0.4.0 无缝切换 QuickNode/Hydromancer）
 */
export interface MarketDataProvider {
  readonly providerType: IngestProviderType;
  readonly network: NetworkMode;

  start(): Promise<void>;
  stop(): Promise<void>;

  updateSubscriptions(
    whales: string[],
    coins?: string[],
  ): Promise<UpdateSubscriptionsResult>;

  getSubscriptions(): ProviderSubscriptionSnapshot;
  getConnectionState(): ProviderConnectionState;
}
