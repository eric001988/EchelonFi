/// <reference path="../types/ws.d.ts" />
import WebSocket, { type RawData } from 'ws';
import type { NetworkMode } from '@echelonfi/contracts';
import { getHlNetworkConfig } from '@echelonfi/hl-sdk';
import {
  defaultLog,
  type ClickHouseLike,
  type HlMarketTradeSliceRow,
  type LogFn,
} from './types.js';
import { buildMarketTradeSliceRow, isWsTradeSnapshot } from './universe-syncer.js';

const PING_INTERVAL_MS = 25_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
export const DEFAULT_MAX_COINS_PER_WS_SHARD = 100;

interface RawWsTradeItem {
  coin?: unknown;
  side?: unknown;
  px?: unknown;
  sz?: unknown;
  time?: unknown;
  tid?: unknown;
  hash?: unknown;
  users?: unknown;
}

/** 将币种列表按单连接上限（默认 <=100 币）自动分片，保持原顺序与大小写 */
export function partitionCoinsIntoShards(
  coins: readonly string[],
  maxCoinsPerShard = DEFAULT_MAX_COINS_PER_WS_SHARD,
): string[][] {
  const cap = Math.max(1, Math.trunc(maxCoinsPerShard));
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of coins) {
    const c = raw.trim();
    if (c && !seen.has(c)) {
      seen.add(c);
      unique.push(c);
    }
  }
  const shards: string[][] = [];
  for (let i = 0; i < unique.length; i += cap) {
    shards.push(unique.slice(i, i + cap));
  }
  return shards;
}

export interface WsShardState {
  shardId: number;
  connected: boolean;
  coinCount: number;
  coinsSample: string[];
  reconnectCount: number;
  lastError: string | null;
}

export interface WsTradesDaemonState {
  running: boolean;
  connected: boolean;
  connectedShards: number;
  totalShards: number;
  maxCoinsPerShard: number;
  subscribedCoinsCount: number;
  subscriptionCoverageRatio: number;
  subscribedCoinsSample: string[];
  reconnectCount: number;
  totalReceived: number;
  totalPersisted: number;
  totalSnapshotTrades: number;
  totalRealtimeTrades: number;
  totalFlushFailures: number;
  bufferSize: number;
  lastTradeAt: string | null;
  lastPersistedAt: string | null;
  lastError: string | null;
  shards: WsShardState[];
}

export interface WsTradesDaemonOptions {
  ch: ClickHouseLike;
  network: NetworkMode;
  initialCoins?: string[];
  maxCoinsPerShard?: number;
  flushIntervalMs?: number;
  flushBatchSize?: number;
  maxBufferSize?: number;
  onLog?: LogFn;
}

interface ShardRuntime {
  shardId: number;
  coins: string[];
  ws: WebSocket | null;
  pingTimer: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  connected: boolean;
  reconnectAttempt: number;
  reconnectCount: number;
  lastError: string | null;
  coinSubscribedAtMs: Map<string, number>;
  seenFirstBatchCoins: Set<string>;
}

/**
 * 多连接分片 HL 全量永续 WS trades 守护流：
 * - 按每片 <=100 币自动分片（全量 371+ 币自动起 4–5 条并发 WS 连接），100% 订阅原生 + HIP-3 trades
 * - 单分片独立重连与心跳，互不阻塞；支持新上币动态热订阅与下架币退订
 * - 严格区分首包 is_ws_snapshot 与实时增量，派生 taker_address / maker_address 批量落盘 hl_market_trades_slice
 */
export class HlWsTradesDaemon {
  private readonly ch: ClickHouseLike;
  private readonly network: NetworkMode;
  private readonly wsUrl: string;
  private readonly maxCoinsPerShard: number;
  private readonly flushIntervalMs: number;
  private readonly flushBatchSize: number;
  private readonly maxBufferSize: number;
  private readonly onLog: LogFn;

  private shards: ShardRuntime[] = [];
  private nextShardId = 1;
  private flushTimer: NodeJS.Timeout | null = null;
  private activeFlush: Promise<void> | null = null;

  private running = false;
  private lastError: string | null = null;
  private buffer: HlMarketTradeSliceRow[] = [];

  private totalReceived = 0;
  private totalPersisted = 0;
  private totalSnapshotTrades = 0;
  private totalRealtimeTrades = 0;
  private totalFlushFailures = 0;
  private lastTradeAt: string | null = null;
  private lastPersistedAt: string | null = null;
  private initialCoins: string[];

  constructor(options: WsTradesDaemonOptions) {
    this.ch = options.ch;
    this.network = options.network;
    this.wsUrl = getHlNetworkConfig(options.network).wsUrl;
    this.maxCoinsPerShard = Math.max(
      1,
      options.maxCoinsPerShard ?? DEFAULT_MAX_COINS_PER_WS_SHARD,
    );
    this.flushIntervalMs = options.flushIntervalMs ?? 1_000;
    this.flushBatchSize = options.flushBatchSize ?? 500;
    this.maxBufferSize = options.maxBufferSize ?? 40_000;
    this.onLog = options.onLog ?? defaultLog;
    this.initialCoins = [...new Set(options.initialCoins ?? ['BTC', 'ETH', 'SOL'])];
  }

  public start(coins?: string[]): void {
    if (this.running) return;
    if (coins && coins.length > 0) {
      this.initialCoins = [...new Set(coins)];
    }
    this.running = true;
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref();

    const groups = partitionCoinsIntoShards(this.initialCoins, this.maxCoinsPerShard);
    for (const group of groups) {
      const shard = this.createShard(group);
      this.shards.push(shard);
      this.connectShard(shard);
    }
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    for (const shard of this.shards) {
      this.closeShard(shard);
    }
    this.shards = [];

    await this.flush(true);
  }

  /** 动态热更新订阅币种池（新上币增量热订阅/自动扩分片，下架币退订） */
  public updateCoins(nextCoins: string[]): void {
    const unique = [...new Set(nextCoins.map((c) => c.trim()).filter(Boolean))];
    if (unique.length === 0) return;
    this.initialCoins = unique;
    if (!this.running) return;

    const targetSet = new Set(unique);
    const assigned = new Set<string>();

    // 1) 从各分片退订已下架/移除的币种
    for (const shard of this.shards) {
      const kept: string[] = [];
      for (const coin of shard.coins) {
        if (targetSet.has(coin)) {
          kept.push(coin);
          assigned.add(coin);
        } else {
          shard.coinSubscribedAtMs.delete(coin);
          shard.seenFirstBatchCoins.delete(coin);
          if (shard.ws && shard.ws.readyState === WebSocket.OPEN) {
            shard.ws.send(
              JSON.stringify({ method: 'unsubscribe', subscription: { type: 'trades', coin } }),
            );
          }
        }
      }
      shard.coins = kept;
    }

    // 2) 移除已变空的旧分片
    const nonEmpty: ShardRuntime[] = [];
    for (const shard of this.shards) {
      if (shard.coins.length === 0) {
        this.closeShard(shard);
      } else {
        nonEmpty.push(shard);
      }
    }
    this.shards = nonEmpty;

    // 3) 将新上币优先分配至有空位的现有分片，溢出部分自动新开分片
    const newlyAdded = unique.filter((c) => !assigned.has(c));
    if (newlyAdded.length === 0) return;

    const now = Date.now();
    const overflow: string[] = [];

    for (const coin of newlyAdded) {
      const slot = this.shards.find((s) => s.coins.length < this.maxCoinsPerShard);
      if (slot) {
        slot.coins.push(coin);
        slot.coinSubscribedAtMs.set(coin, now);
        slot.seenFirstBatchCoins.delete(coin);
        if (slot.ws && slot.ws.readyState === WebSocket.OPEN) {
          slot.ws.send(
            JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }),
          );
        }
      } else {
        overflow.push(coin);
      }
    }

    if (overflow.length > 0) {
      const newGroups = partitionCoinsIntoShards(overflow, this.maxCoinsPerShard);
      for (const group of newGroups) {
        const shard = this.createShard(group);
        this.shards.push(shard);
        this.connectShard(shard);
      }
    }

    this.onLog('info', 'WS 多分片守护流已热更新订阅池', {
      newlyAdded: newlyAdded.length,
      totalShards: this.shards.length,
      totalSubscribedCoins: this.shards.reduce((acc, s) => acc + s.coins.length, 0),
    });
  }

  public getState(): WsTradesDaemonState {
    const totalSubscribed = this.shards.reduce((acc, s) => acc + s.coins.length, 0);
    const connectedCoins = this.shards.reduce(
      (acc, s) => acc + (s.connected ? s.coins.length : 0),
      0,
    );
    const connectedShards = this.shards.filter((s) => s.connected).length;
    const totalReconnects = this.shards.reduce((acc, s) => acc + s.reconnectCount, 0);
    const sampleCoins = this.shards.flatMap((s) => s.coins).slice(0, 12);

    return {
      running: this.running,
      connected: connectedShards > 0,
      connectedShards,
      totalShards: this.shards.length,
      maxCoinsPerShard: this.maxCoinsPerShard,
      subscribedCoinsCount: totalSubscribed,
      subscriptionCoverageRatio:
        totalSubscribed > 0 ? Number((connectedCoins / totalSubscribed).toFixed(4)) : 0,
      subscribedCoinsSample: sampleCoins,
      reconnectCount: totalReconnects,
      totalReceived: this.totalReceived,
      totalPersisted: this.totalPersisted,
      totalSnapshotTrades: this.totalSnapshotTrades,
      totalRealtimeTrades: this.totalRealtimeTrades,
      totalFlushFailures: this.totalFlushFailures,
      bufferSize: this.buffer.length,
      lastTradeAt: this.lastTradeAt,
      lastPersistedAt: this.lastPersistedAt,
      lastError: this.lastError,
      shards: this.shards.map((s) => ({
        shardId: s.shardId,
        connected: s.connected,
        coinCount: s.coins.length,
        coinsSample: s.coins.slice(0, 5),
        reconnectCount: s.reconnectCount,
        lastError: s.lastError,
      })),
    };
  }

  public async flush(drainAll = false): Promise<void> {
    if (this.activeFlush) {
      await this.activeFlush;
      if (!drainAll || this.buffer.length === 0) return;
    }
    if (this.buffer.length === 0) return;

    this.activeFlush = (async () => {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.flushBatchSize);
        try {
          await this.ch.insert({
            table: 'echelonfi.hl_market_trades_slice',
            values: batch,
            format: 'JSONEachRow',
          });
          this.totalPersisted += batch.length;
          this.lastPersistedAt = new Date().toISOString();
        } catch (err) {
          this.totalFlushFailures += 1;
          this.lastError = err instanceof Error ? err.message : String(err);
          this.onLog('error', 'WS 切片守护流写入 hl_market_trades_slice 失败', {
            batchSize: batch.length,
            error: this.lastError,
          });
          break;
        }
        if (!drainAll && this.buffer.length < this.flushBatchSize) {
          break;
        }
      }
    })().finally(() => {
      this.activeFlush = null;
    });

    await this.activeFlush;
  }

  private createShard(coins: string[]): ShardRuntime {
    const shardId = this.nextShardId;
    this.nextShardId += 1;
    return {
      shardId,
      coins: [...coins],
      ws: null,
      pingTimer: null,
      reconnectTimer: null,
      connected: false,
      reconnectAttempt: 0,
      reconnectCount: 0,
      lastError: null,
      coinSubscribedAtMs: new Map(),
      seenFirstBatchCoins: new Set(),
    };
  }

  private clearShardTimers(shard: ShardRuntime): void {
    if (shard.pingTimer) {
      clearInterval(shard.pingTimer);
      shard.pingTimer = null;
    }
    if (shard.reconnectTimer) {
      clearTimeout(shard.reconnectTimer);
      shard.reconnectTimer = null;
    }
  }

  private closeShard(shard: ShardRuntime): void {
    shard.connected = false;
    this.clearShardTimers(shard);
    if (shard.ws) {
      const socket = shard.ws;
      shard.ws = null;
      socket.removeAllListeners();
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(1000, 'data-center shutdown');
      }
    }
  }

  private connectShard(shard: ShardRuntime): void {
    if (!this.running || shard.coins.length === 0) return;
    this.clearShardTimers(shard);

    const ws = new WebSocket(this.wsUrl);
    shard.ws = ws;

    ws.on('open', () => {
      shard.connected = true;
      shard.reconnectAttempt = 0;
      shard.lastError = null;
      shard.coinSubscribedAtMs.clear();
      shard.seenFirstBatchCoins.clear();

      const subAt = Date.now();
      for (const coin of shard.coins) {
        shard.coinSubscribedAtMs.set(coin, subAt);
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
      }

      this.onLog('info', `DataCenter WS 分片 #${shard.shardId} 已建立连接`, {
        shardId: shard.shardId,
        coins: shard.coins.length,
        sample: shard.coins.slice(0, 5),
      });

      shard.pingTimer = setInterval(() => {
        if (shard.ws && shard.ws.readyState === WebSocket.OPEN) {
          shard.ws.send(JSON.stringify({ method: 'ping' }));
        }
      }, PING_INTERVAL_MS);
      shard.pingTimer.unref();
    });

    ws.on('message', (raw: RawData) => {
      const receivedAtMs = Date.now();
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      let parsed: { channel?: string; data?: unknown };
      try {
        parsed = JSON.parse(text) as { channel?: string; data?: unknown };
      } catch {
        return;
      }
      if (parsed.channel !== 'trades' || !Array.isArray(parsed.data)) return;

      const items = parsed.data as RawWsTradeItem[];
      const coinsInMsg = new Set<string>();

      for (const item of items) {
        if (
          !item ||
          typeof item.coin !== 'string' ||
          (item.side !== 'B' && item.side !== 'A') ||
          typeof item.px !== 'string' ||
          typeof item.sz !== 'string' ||
          typeof item.tid !== 'number' ||
          typeof item.time !== 'number'
        ) {
          continue;
        }

        const firstForCoin = !shard.seenFirstBatchCoins.has(item.coin);
        coinsInMsg.add(item.coin);
        const subAt = shard.coinSubscribedAtMs.get(item.coin) ?? receivedAtMs;
        const snapshot = isWsTradeSnapshot({
          tradeTimeMs: item.time,
          subscribedAtMs: subAt,
          isFirstMessageForCoin: firstForCoin,
        });

        const row = buildMarketTradeSliceRow({
          network: this.network,
          coin: item.coin,
          tid: item.tid,
          side: item.side,
          px: item.px,
          sz: item.sz,
          users: item.users,
          hash: typeof item.hash === 'string' ? item.hash : '',
          fillTimeMs: item.time,
          ingestedAtMs: receivedAtMs,
          isSnapshot: snapshot,
          source: 'hl_data_center_ws',
        });

        if (this.buffer.length >= this.maxBufferSize) {
          this.buffer.splice(0, this.flushBatchSize);
        }
        this.buffer.push(row);
        this.totalReceived += 1;
        if (snapshot) {
          this.totalSnapshotTrades += 1;
        } else {
          this.totalRealtimeTrades += 1;
        }
        this.lastTradeAt = new Date(receivedAtMs).toISOString();
      }

      for (const coin of coinsInMsg) {
        shard.seenFirstBatchCoins.add(coin);
      }

      if (this.buffer.length >= this.flushBatchSize) {
        void this.flush();
      }
    });

    ws.on('error', (err: Error) => {
      shard.lastError = err.message;
      this.lastError = `shard#${shard.shardId}: ${err.message}`;
      this.onLog('warn', `DataCenter WS 分片 #${shard.shardId} 错误`, { error: err.message });
    });

    ws.on('close', (code: number) => {
      this.clearShardTimers(shard);
      shard.connected = false;
      shard.ws = null;
      if (!this.running || shard.coins.length === 0) return;

      const backoffMs = Math.min(BASE_BACKOFF_MS * 2 ** shard.reconnectAttempt, MAX_BACKOFF_MS);
      shard.reconnectAttempt += 1;
      shard.reconnectCount += 1;
      this.onLog('warn', `DataCenter WS 分片 #${shard.shardId} 断开，准备独立重连`, {
        shardId: shard.shardId,
        code,
        backoffMs,
        reconnectCount: shard.reconnectCount,
      });

      shard.reconnectTimer = setTimeout(() => {
        this.connectShard(shard);
      }, backoffMs);
      shard.reconnectTimer.unref();
    });
  }
}
