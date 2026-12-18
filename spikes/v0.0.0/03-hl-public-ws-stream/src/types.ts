export interface UniverseAsset {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated?: boolean;
  isDelisted?: boolean;
}

export interface AssetCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium?: string | null;
  oraclePx: string;
  markPx: string;
  midPx?: string | null;
}

export type MetaAndAssetCtxsResponse = [
  { universe: UniverseAsset[] },
  AssetCtx[],
];

export interface LeaderboardPerformance {
  pnl: string;
  roi: string;
  vlm: string;
}

export type LeaderboardWindowName = 'day' | 'week' | 'month' | 'allTime';

export interface LeaderboardRow {
  ethAddress: string;
  accountValue: string;
  windowPerformances: Array<[LeaderboardWindowName, LeaderboardPerformance]>;
  prize: number;
  displayName: string | null;
}

export interface LeaderboardResponse {
  leaderboardRows: LeaderboardRow[];
}

export interface ClearinghousePosition {
  coin: string;
  szi: string;
  entryPx?: string | null;
  positionValue: string;
  unrealizedPnl: string;
}

export interface ClearinghouseAssetPosition {
  type: 'oneWay' | string;
  position: ClearinghousePosition;
}

export interface ClearinghouseStateResponse {
  assetPositions: ClearinghouseAssetPosition[];
  time: number;
}

export type TradeSide = 'B' | 'A';

export interface HlTrade {
  coin: string;
  side: TradeSide;
  px: string;
  sz: string;
  time: number;
  hash: string;
  tid: number;
  users?: [string, string] | string[];
}

export interface HlUserFill {
  coin: string;
  px: string;
  sz: string;
  side: TradeSide;
  time: number;
  startPosition: string;
  dir: string;
  closedPnl: string;
  hash: string;
  oid: number;
  crossed: boolean;
  fee: string;
  tid: number;
  feeToken?: string;
}

export interface WsTradesMessage {
  channel: 'trades';
  data: HlTrade[];
}

export interface WsUserFillsMessage {
  channel: 'userFills';
  data: {
    isSnapshot?: boolean;
    user: string;
    fills: HlUserFill[];
  };
}

export interface WsSubscriptionResponse {
  channel: 'subscriptionResponse';
  data: {
    method: 'subscribe' | 'unsubscribe';
    subscription: WsSubscription;
  };
}

export interface WsPongMessage {
  channel: 'pong';
}

export type WsIncomingMessage =
  | WsTradesMessage
  | WsUserFillsMessage
  | WsSubscriptionResponse
  | WsPongMessage
  | { channel: string; data?: unknown };

export type WsSubscription =
  | { type: 'trades'; coin: string }
  | { type: 'userFills'; user: string };

export interface TopCoinInfo {
  coin: string;
  szDecimals: number;
  dayNtlVlm: number;
}

export interface SelectedTrader {
  address: string;
  source: 'leaderboard+recent' | 'recent' | 'leaderboard';
  dayVlmUsd: number;
  recentTradeHits: number;
  fillsLast5Min: number;
}

export type PositionAction = 'open' | 'add' | 'reduce' | 'close' | 'flip';

export interface ReconnectEvent {
  clientName: string;
  reason: 'manual-test' | 'unexpected';
  attempt: number;
  backoffMs: number;
  disconnectedAt: number;
  reconnectedAt: number;
  resubscribedAt: number;
  totalDowntimeMs: number;
}

export interface LatencySummary {
  count: number;
  min: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}
