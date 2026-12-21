import WebSocket, { type RawData } from 'ws';
import type { IngestProviderType, NetworkMode } from '@echelonfi/contracts';
import { createHlClients, HlInfoReader, type HlNetworkConfig } from '@echelonfi/hl-sdk';
import type {
  MarketDataProvider,
  MarketDataProviderHooks,
  MarketFillRow,
  MarketTradeSliceRow,
  ProviderConnectionState,
  ProviderSubscriptionSnapshot,
  UpdateSubscriptionsResult,
} from './types.js';

const CORE_ANCHOR_COINS = [
  'BTC',
  'ETH',
  'SOL',
  'HYPE',
  'XRP',
  'DOGE',
  'BNB',
  'SUI',
  'ADA',
  'LTC',
  'AVAX',
  'LINK',
  'AAVE',
  'UNI',
  'ARB',
] as const;

export function isWsTradeSnapshot(params: {
  tradeTimeMs: number;
  subscribedAtMs: number;
  isFirstMessageForCoin: boolean;
  snapshotGraceMs?: number;
}): boolean {
  const graceMs = params.snapshotGraceMs ?? 10_000;
  return params.isFirstMessageForCoin || params.tradeTimeMs < params.subscribedAtMs - graceMs;
}

export function buildMarketTradeSliceRow(params: {
  network: NetworkMode;
  coin: string;
  tid: number;
  side: 'B' | 'A';
  px: string;
  sz: string;
  users?: unknown;
  hash?: string;
  fillTimeMs: number;
  ingestedAtMs: number;
  isSnapshot: boolean;
  source?: string;
}): MarketTradeSliceRow {
  const users = Array.isArray(params.users) ? params.users : [];
  const buyer =
    typeof users[0] === 'string' && EVM_ADDRESS_RE.test(users[0]) ? users[0].toLowerCase() : '';
  const seller =
    typeof users[1] === 'string' && EVM_ADDRESS_RE.test(users[1]) ? users[1].toLowerCase() : '';
  const pxNum = Number(params.px);
  const szNum = Number(params.sz);
  const notional = Number.isFinite(pxNum * szNum) ? pxNum * szNum : 0;

  return {
    network: params.network,
    coin: params.coin,
    tid: Math.trunc(params.tid),
    side: params.side,
    px: Number.isFinite(pxNum) ? pxNum.toFixed(10) : '0.0000000000',
    sz: Number.isFinite(szNum) ? szNum.toFixed(10) : '0.0000000000',
    notional_usd: notional.toFixed(6),
    buyer,
    seller,
    taker_address: params.side === 'B' ? buyer : seller,
    maker_address: params.side === 'B' ? seller : buyer,
    hash: typeof params.hash === 'string' ? params.hash : '',
    fill_time_ms: Math.trunc(params.fillTimeMs),
    ingested_at_ms: Math.trunc(params.ingestedAtMs),
    is_ws_snapshot: params.isSnapshot ? 1 : 0,
    source: params.source ?? 'hl_official_ws',
  };
}

const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const PING_INTERVAL_MS = 25_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

interface HlTradeMsgItem {
  coin: string;
  side: 'B' | 'A';
  px: string;
  sz: string;
  time: number;
  hash?: string;
  tid: number;
  users?: unknown;
}

interface HlUserFillMsgItem {
  coin: string;
  px: string;
  sz: string;
  side: 'B' | 'A';
  time: number;
  dir?: string;
  closedPnl?: string;
  hash?: string;
  oid?: number;
  crossed?: boolean;
  fee?: string;
  tid: number;
}

interface HlWsPayload {
  channel?: string;
  data?: unknown;
}

type WsSubscription =
  | { type: 'trades'; coin: string }
  | { type: 'userFills'; user: string };

export function formatClickHouseDateTime64(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface HlOfficialWsProviderOptions {
  network: NetworkMode;
  topCoinsLimit: number;
  maxUserFillsWhales: number;
  initialWhales?: string[];
  hooks: MarketDataProviderHooks;
}

/**
 * Hyperliquid 官方公开 WebSocket 数据源实现
 * - 动态拉取 meta 按日成交额排序订阅 Top 50 永续币种 trades（全量落库 ClickHouse）
 * - 支持最多 10 个白名单地址 userFills 订阅 + trades 本地过滤兜底全量白名单
 * - 支持断线指数退避自动重连与订阅热更新
 */
export class HlOfficialWsProvider implements MarketDataProvider {
  public readonly providerType: IngestProviderType = 'hl_official_ws';
  public readonly network: NetworkMode;

  private readonly topCoinsLimit: number;
  private readonly maxUserFillsWhales: number;
  private readonly hooks: MarketDataProviderHooks;
  private readonly hlConfig: HlNetworkConfig;
  private readonly infoReader: HlInfoReader;

  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private connected = false;
  private reconnectAttempt = 0;
  private reconnectCount = 0;
  private lastError: string | undefined;

  private topCoins: string[] = [];
  private customCoins: string[] = [];
  private subscribedCoins: string[] = [];
  private whitelistedWhales = new Set<string>();
  private userFillsWhales: string[] = [];
  private updatedAt = new Date().toISOString();
  private coinSubscribedAtMs = new Map<string, number>();
  private seenFirstBatchCoins = new Set<string>();

  constructor(options: HlOfficialWsProviderOptions) {
    this.network = options.network;
    this.topCoinsLimit = options.topCoinsLimit;
    this.maxUserFillsWhales = options.maxUserFillsWhales;
    this.hooks = options.hooks;

    const { config, infoClient } = createHlClients({ network: this.network });
    this.hlConfig = config;
    this.infoReader = new HlInfoReader(infoClient, config);

    if (options.initialWhales && options.initialWhales.length > 0) {
      for (const addr of options.initialWhales) {
        if (EVM_ADDRESS_RE.test(addr)) {
          this.whitelistedWhales.add(addr.toLowerCase());
        }
      }
      this.userFillsWhales = [...this.whitelistedWhales].slice(0, this.maxUserFillsWhales);
    }
  }

  public async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.topCoins = await this.fetchTopPerpCoinsWithRetry();
    this.recomputeSubscribedCoins();
    this.hooks.onLog('info', 'HL 动态 Top 永续币种拉取完成', {
      network: this.network,
      count: this.subscribedCoins.length,
      sample: this.subscribedCoins.slice(0, 10),
    });
    this.connect();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    this.clearTimers();

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.removeAllListeners();
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(1000, 'service shutdown');
      }
    }
  }

  public async updateSubscriptions(
    whales: string[],
    coins?: string[],
  ): Promise<UpdateSubscriptionsResult> {
    const normalizedWhales: string[] = [];
    const seenWhales = new Set<string>();
    for (const raw of whales) {
      const lower = raw.trim().toLowerCase();
      if (EVM_ADDRESS_RE.test(lower) && !seenWhales.has(lower)) {
        seenWhales.add(lower);
        normalizedWhales.push(lower);
      }
    }

    const prevUserFills = new Set(this.userFillsWhales);
    const prevCoins = new Set(this.subscribedCoins);

    this.whitelistedWhales = seenWhales;
    this.userFillsWhales = normalizedWhales.slice(0, this.maxUserFillsWhales);

    if (coins !== undefined) {
      const uniqueCoins = new Set<string>();
      for (const coin of coins) {
        const trimmed = coin.trim();
        if (trimmed) uniqueCoins.add(trimmed);
      }
      this.customCoins = [...uniqueCoins];
      this.recomputeSubscribedCoins();
    }

    const nextUserFills = new Set(this.userFillsWhales);
    const nextCoins = new Set(this.subscribedCoins);

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      for (const addr of prevUserFills) {
        if (!nextUserFills.has(addr)) {
          this.sendSubscription('unsubscribe', { type: 'userFills', user: addr });
        }
      }
      for (const addr of nextUserFills) {
        if (!prevUserFills.has(addr)) {
          this.sendSubscription('subscribe', { type: 'userFills', user: addr });
        }
      }
      for (const coin of prevCoins) {
        if (!nextCoins.has(coin)) {
          this.coinSubscribedAtMs.delete(coin);
          this.seenFirstBatchCoins.delete(coin);
          this.sendSubscription('unsubscribe', { type: 'trades', coin });
        }
      }
      for (const coin of nextCoins) {
        if (!prevCoins.has(coin)) {
          this.coinSubscribedAtMs.set(coin, Date.now());
          this.seenFirstBatchCoins.delete(coin);
          this.sendSubscription('subscribe', { type: 'trades', coin });
        }
      }
    }

    this.updatedAt = new Date().toISOString();
    this.hooks.onLog('info', '更新白名单与行情订阅完成', {
      whales: this.whitelistedWhales.size,
      userFillsWhales: this.userFillsWhales.length,
      coins: this.subscribedCoins.length,
    });

    return {
      subscribedWhales: this.whitelistedWhales.size,
      subscribedCoins: this.subscribedCoins.length,
      updatedAt: this.updatedAt,
    };
  }

  public getSubscriptions(): ProviderSubscriptionSnapshot {
    return {
      whales: [...this.whitelistedWhales],
      coins: [...this.subscribedCoins],
      userFillsWhales: [...this.userFillsWhales],
      updatedAt: this.updatedAt,
    };
  }

  public getConnectionState(): ProviderConnectionState {
    return {
      connected: this.connected,
      reconnectCount: this.reconnectCount,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private recomputeSubscribedCoins(): void {
    const merged = new Set<string>(this.topCoins);
    for (const coin of this.customCoins) {
      merged.add(coin);
    }
    this.subscribedCoins = [...merged];
  }

  private async fetchTopPerpCoinsWithRetry(): Promise<string[]> {
    const maxAttempts = 3;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const [meta, ctxs] = await this.infoReader.getMetaAndAssetCtxs();
        const anchorSet = new Set<string>(CORE_ANCHOR_COINS);
        const anchors: string[] = [];
        const ranked: Array<{ coin: string; score: number }> = [];

        for (let i = 0; i < meta.universe.length; i += 1) {
          const asset = meta.universe[i];
          const ctx = ctxs[i];
          if (!asset || !ctx || asset.isDelisted) continue;
          const vlm = Number(ctx.dayNtlVlm);
          const markPx = Number(ctx.markPx ?? 0);
          const oiUsd = Number(ctx.openInterest ?? 0) * (Number.isFinite(markPx) ? markPx : 0);
          if (!Number.isFinite(vlm)) continue;
          if (anchorSet.has(asset.name)) {
            anchors.push(asset.name);
          } else {
            ranked.push({ coin: asset.name, score: vlm + (Number.isFinite(oiUsd) ? oiUsd : 0) });
          }
        }

        ranked.sort((a, b) => b.score - a.score);
        const dynamicCount = Math.max(0, this.topCoinsLimit - anchors.length);
        const selected = [
          ...anchors.slice(0, this.topCoinsLimit),
          ...ranked.slice(0, dynamicCount).map((item) => item.coin),
        ];
        if (selected.length === 0) {
          throw new Error('HL metaAndAssetCtxs 返回可用永续币种为空');
        }
        return selected;
      } catch (err) {
        lastErr = err;
        this.hooks.onLog('warn', `拉取 HL Top ${this.topCoinsLimit} 永续币种失败 (${attempt}/${maxAttempts})`, {
          error: err instanceof Error ? err.message : String(err),
        });
        if (attempt < maxAttempts) {
          await sleep(attempt * 1_000);
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();

    const ws = new WebSocket(this.hlConfig.wsUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      this.reconnectAttempt = 0;
      this.lastError = undefined;

      this.hooks.onLog('info', 'HL WebSocket 已建立连接，开始发送订阅', {
        wsUrl: this.hlConfig.wsUrl,
        coins: this.subscribedCoins.length,
        userFillsWhales: this.userFillsWhales.length,
      });

      const subAt = Date.now();
      this.coinSubscribedAtMs.clear();
      this.seenFirstBatchCoins.clear();
      for (const coin of this.subscribedCoins) {
        this.coinSubscribedAtMs.set(coin, subAt);
        this.sendSubscription('subscribe', { type: 'trades', coin });
      }
      for (const user of this.userFillsWhales) {
        this.sendSubscription('subscribe', { type: 'userFills', user });
      }

      this.pingTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ method: 'ping' }));
        }
      }, PING_INTERVAL_MS);
    });

    ws.on('message', (raw: RawData) => {
      const receivedAtMs = Date.now();
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      let parsed: HlWsPayload;
      try {
        parsed = JSON.parse(text) as HlWsPayload;
      } catch (err) {
        this.hooks.onLog('warn', 'WS 消息 JSON 解析失败', {
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (parsed.channel === 'trades' && Array.isArray(parsed.data)) {
        this.handleTradesMessage(parsed.data as HlTradeMsgItem[], receivedAtMs);
        return;
      }

      if (parsed.channel === 'userFills' && parsed.data && typeof parsed.data === 'object') {
        this.handleUserFillsMessage(
          parsed.data as { isSnapshot?: boolean; user?: string; fills?: HlUserFillMsgItem[] },
          receivedAtMs,
        );
      }
    });

    ws.on('error', (err) => {
      this.lastError = err.message;
      this.hooks.onLog('error', 'HL WebSocket 错误', { error: err.message });
    });

    ws.on('close', (code, reason) => {
      this.clearPingTimer();
      this.connected = false;
      this.ws = null;
      if (this.stopped) return;

      const backoffMs = Math.min(BASE_BACKOFF_MS * 2 ** this.reconnectAttempt, MAX_BACKOFF_MS);
      this.reconnectAttempt += 1;
      this.reconnectCount += 1;
      const reasonText = reason.length > 0 ? reason.toString('utf8') : 'none';

      this.hooks.onLog('warn', 'HL WebSocket 连接断开，准备指数退避重连', {
        code,
        reason: reasonText,
        backoffMs,
        reconnectCount: this.reconnectCount,
      });

      this.reconnectTimer = setTimeout(() => {
        this.connect();
      }, backoffMs);
    });
  }

  private sendSubscription(method: 'subscribe' | 'unsubscribe', subscription: WsSubscription): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ method, subscription }));
  }

  private handleTradesMessage(trades: HlTradeMsgItem[], receivedAtMs: number): void {
    const ingestedAtStr = formatClickHouseDateTime64(receivedAtMs);
    const coinsInThisMsg = new Set<string>();

    for (const trade of trades) {
      if (
        !trade ||
        typeof trade.coin !== 'string' ||
        (trade.side !== 'B' && trade.side !== 'A') ||
        typeof trade.px !== 'string' ||
        typeof trade.sz !== 'string' ||
        typeof trade.tid !== 'number' ||
        typeof trade.time !== 'number'
      ) {
        continue;
      }

      const firstForCoin = !this.seenFirstBatchCoins.has(trade.coin);
      coinsInThisMsg.add(trade.coin);
      const subscribedAtMs = this.coinSubscribedAtMs.get(trade.coin) ?? receivedAtMs;
      const snapshot = isWsTradeSnapshot({
        tradeTimeMs: trade.time,
        subscribedAtMs,
        isFirstMessageForCoin: firstForCoin,
      });

      const sliceRow = buildMarketTradeSliceRow({
        network: this.network,
        coin: trade.coin,
        tid: trade.tid,
        side: trade.side,
        px: trade.px,
        sz: trade.sz,
        users: trade.users,
        hash: typeof trade.hash === 'string' ? trade.hash : '',
        fillTimeMs: trade.time,
        ingestedAtMs: receivedAtMs,
        isSnapshot: snapshot,
        source: this.providerType,
      });

      this.hooks.onMarketTradeSlice?.(sliceRow);

      const row: MarketFillRow = {
        tid: trade.tid,
        coin: trade.coin,
        side: trade.side,
        px: trade.px,
        sz: trade.sz,
        buyer: sliceRow.buyer,
        seller: sliceRow.seller,
        fill_time: formatClickHouseDateTime64(trade.time),
        ingested_at: ingestedAtStr,
        source: this.providerType,
        network: this.network,
        hash: sliceRow.hash,
      };

      this.hooks.onMarketFill(row);

      // 订阅首包或滞后历史快照严禁触发实时跟单信号，防止服务重启误跟历史旧单
      if (snapshot) {
        continue;
      }

      if (sliceRow.buyer && this.whitelistedWhales.has(sliceRow.buyer)) {
        void this.hooks.onWhaleFill({
          source: this.providerType,
          network: this.network,
          whaleAddress: sliceRow.buyer,
          coin: trade.coin,
          side: 'B',
          px: trade.px,
          sz: trade.sz,
          tid: trade.tid,
          ...(sliceRow.hash ? { hash: sliceRow.hash } : {}),
          fillTimeMs: trade.time,
          ingestedAtMs: receivedAtMs,
        });
      }

      if (sliceRow.seller && this.whitelistedWhales.has(sliceRow.seller)) {
        void this.hooks.onWhaleFill({
          source: this.providerType,
          network: this.network,
          whaleAddress: sliceRow.seller,
          coin: trade.coin,
          side: 'A',
          px: trade.px,
          sz: trade.sz,
          tid: trade.tid,
          ...(sliceRow.hash ? { hash: sliceRow.hash } : {}),
          fillTimeMs: trade.time,
          ingestedAtMs: receivedAtMs,
        });
      }
    }

    for (const coin of coinsInThisMsg) {
      this.seenFirstBatchCoins.add(coin);
    }
  }

  private handleUserFillsMessage(
    payload: { isSnapshot?: boolean; user?: string; fills?: HlUserFillMsgItem[] },
    receivedAtMs: number,
  ): void {
    // 跳过建连初期下发的历史快照，防止重启时重复跟单历史成交
    if (payload.isSnapshot) return;
    if (typeof payload.user !== 'string' || !Array.isArray(payload.fills)) return;

    const whaleAddress = payload.user.toLowerCase();
    if (!this.whitelistedWhales.has(whaleAddress)) return;

    for (const fill of payload.fills) {
      if (
        !fill ||
        typeof fill.coin !== 'string' ||
        (fill.side !== 'B' && fill.side !== 'A') ||
        typeof fill.px !== 'string' ||
        typeof fill.sz !== 'string' ||
        typeof fill.tid !== 'number' ||
        typeof fill.time !== 'number'
      ) {
        continue;
      }

      void this.hooks.onWhaleFill({
        source: this.providerType,
        network: this.network,
        whaleAddress,
        coin: fill.coin,
        side: fill.side,
        ...(typeof fill.dir === 'string' ? { dir: fill.dir } : {}),
        px: fill.px,
        sz: fill.sz,
        tid: fill.tid,
        ...(typeof fill.oid === 'number' ? { oid: fill.oid } : {}),
        ...(typeof fill.hash === 'string' && fill.hash ? { hash: fill.hash } : {}),
        ...(typeof fill.closedPnl === 'string' ? { closedPnl: fill.closedPnl } : {}),
        ...(typeof fill.fee === 'string' ? { fee: fill.fee } : {}),
        ...(typeof fill.crossed === 'boolean' ? { crossed: fill.crossed } : {}),
        fillTimeMs: fill.time,
        ingestedAtMs: receivedAtMs,
      });
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearPingTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
