import { randomUUID } from 'node:crypto';
import {
  REDIS_STREAMS,
  WhaleFillEventSchema,
  type NetworkMode,
  type WhaleFillEvent,
} from '@echelonfi/contracts';
import type { RedisStreamClient } from '@echelonfi/service-kit';
import { formatClickHouseDateTime64 } from '../providers/hl-official-ws-provider.js';
import type {
  MarketFillRow,
  MarketTradeSliceRow,
  WhaleFillCandidate,
} from '../providers/types.js';
import type {
  ClickHouseMarketFillWriter,
  ClickHouseTradeSliceWriter,
} from './clickhouse-writer.js';
import { WhaleFillDeduplicator } from './deduplicator.js';

export interface InjectFillInput {
  network: NetworkMode;
  source?: WhaleFillEvent['source'];
  whaleAddress: string;
  coin: string;
  side: 'B' | 'A';
  dir?: string;
  px: string;
  sz: string;
  tid?: number;
  oid?: number;
  hash?: string;
  closedPnl?: string;
  fee?: string;
  crossed?: boolean;
  fillTimeMs?: number;
  persistToClickHouse?: boolean;
}

export interface IngestPipelineOptions {
  chWriter: ClickHouseMarketFillWriter;
  chSliceWriter?: ClickHouseTradeSliceWriter;
  redisStream: RedisStreamClient;
  deduplicator?: WhaleFillDeduplicator;
  onLog: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

/**
 * 数据接入核心管线：
 * 1) 全网 market_fills 与 v2 切片表 hl_market_trades_slice 异步批量写入 ClickHouse
 * 2) 白名单鲸鱼成交去重、Schema 校验并推送至 Redis Stream (echelon:stream:whale-fills)
 */
export class IngestPipeline {
  private readonly chWriter: ClickHouseMarketFillWriter;
  private readonly chSliceWriter: ClickHouseTradeSliceWriter | null;
  private readonly redisStream: RedisStreamClient;
  private readonly deduplicator: WhaleFillDeduplicator;
  private readonly onLog: IngestPipelineOptions['onLog'];

  public totalMarketFillsReceived = 0;
  public totalTradeSliceReceived = 0;
  public totalWhaleFillsPublished = 0;
  public lastFillAt: string | null = null;

  constructor(options: IngestPipelineOptions) {
    this.chWriter = options.chWriter;
    this.chSliceWriter = options.chSliceWriter ?? null;
    this.redisStream = options.redisStream;
    this.deduplicator = options.deduplicator ?? new WhaleFillDeduplicator();
    this.onLog = options.onLog;
  }

  public start(): void {
    this.chWriter.start();
    this.chSliceWriter?.start();
  }

  public async stop(): Promise<void> {
    await Promise.all([
      this.chWriter.stopAndFlush(),
      this.chSliceWriter ? this.chSliceWriter.stopAndFlush() : Promise.resolve(),
    ]);
  }

  public handleMarketFill(row: MarketFillRow): void {
    this.totalMarketFillsReceived += 1;
    this.lastFillAt = new Date().toISOString();
    this.chWriter.enqueue(row);
  }

  public handleMarketTradeSlice(row: MarketTradeSliceRow): void {
    this.totalTradeSliceReceived += 1;
    this.lastFillAt = new Date().toISOString();
    this.chSliceWriter?.enqueue(row);
  }

  public async handleWhaleFill(candidate: WhaleFillCandidate): Promise<string | null> {
    const key = this.deduplicator.buildKey(
      candidate.network,
      candidate.whaleAddress,
      candidate.coin,
      candidate.tid,
    );
    if (!this.deduplicator.markIfNew(key)) {
      return null;
    }

    const event: WhaleFillEvent = WhaleFillEventSchema.parse({
      eventId: randomUUID(),
      source: candidate.source,
      network: candidate.network,
      whaleAddress: candidate.whaleAddress.toLowerCase(),
      coin: candidate.coin,
      side: candidate.side,
      ...(candidate.dir !== undefined ? { dir: candidate.dir } : {}),
      px: candidate.px,
      sz: candidate.sz,
      tid: candidate.tid,
      ...(candidate.oid !== undefined ? { oid: candidate.oid } : {}),
      ...(candidate.hash !== undefined ? { hash: candidate.hash } : {}),
      ...(candidate.closedPnl !== undefined ? { closedPnl: candidate.closedPnl } : {}),
      ...(candidate.fee !== undefined ? { fee: candidate.fee } : {}),
      ...(candidate.crossed !== undefined ? { crossed: candidate.crossed } : {}),
      fillTimeMs: candidate.fillTimeMs,
      ingestedAtMs: candidate.ingestedAtMs,
    });

    try {
      const streamId = await this.redisStream.publish(REDIS_STREAMS.WHALE_FILLS, event);
      this.totalWhaleFillsPublished += 1;
      this.lastFillAt = new Date(event.ingestedAtMs).toISOString();
      return streamId;
    } catch (err) {
      this.onLog('error', '推送 WhaleFillEvent 到 Redis Stream 失败', {
        whaleAddress: event.whaleAddress,
        coin: event.coin,
        tid: event.tid,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * 仅供测试/回放模式通过 /v1/internal/inject-fill 注入测试信号
   */
  public async injectFill(input: InjectFillInput): Promise<{
    event: WhaleFillEvent;
    streamId: string;
    deduplicated: boolean;
  }> {
    const now = Date.now();
    const tid = input.tid ?? now;
    const fillTimeMs = input.fillTimeMs ?? now;
    const whaleAddress = input.whaleAddress.toLowerCase();
    const source = input.source ?? 'hl_official_ws';

    const event: WhaleFillEvent = WhaleFillEventSchema.parse({
      eventId: randomUUID(),
      source,
      network: input.network,
      whaleAddress,
      coin: input.coin,
      side: input.side,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
      px: input.px,
      sz: input.sz,
      tid,
      ...(input.oid !== undefined ? { oid: input.oid } : {}),
      ...(input.hash !== undefined ? { hash: input.hash } : {}),
      ...(input.closedPnl !== undefined ? { closedPnl: input.closedPnl } : {}),
      ...(input.fee !== undefined ? { fee: input.fee } : {}),
      ...(input.crossed !== undefined ? { crossed: input.crossed } : {}),
      fillTimeMs,
      ingestedAtMs: now,
    });

    if (input.persistToClickHouse) {
      this.handleMarketFill({
        tid: event.tid,
        coin: event.coin,
        side: event.side,
        px: event.px,
        sz: event.sz,
        buyer: event.side === 'B' ? whaleAddress : '',
        seller: event.side === 'A' ? whaleAddress : '',
        fill_time: formatClickHouseDateTime64(event.fillTimeMs),
        ingested_at: formatClickHouseDateTime64(event.ingestedAtMs),
        source: 'hl_official_ws',
        network: event.network,
        hash: event.hash ?? '',
      });
    }

    const dedupKey = this.deduplicator.buildKey(
      event.network,
      event.whaleAddress,
      event.coin,
      event.tid,
    );
    const isNew = this.deduplicator.markIfNew(dedupKey);
    if (!isNew) {
      return { event, streamId: '', deduplicated: true };
    }

    const streamId = await this.redisStream.publish(REDIS_STREAMS.WHALE_FILLS, event);
    this.totalWhaleFillsPublished += 1;
    this.lastFillAt = new Date(event.ingestedAtMs).toISOString();
    return { event, streamId, deduplicated: false };
  }

  public getStats() {
    return {
      totalMarketFillsReceived: this.totalMarketFillsReceived,
      totalMarketFillsPersisted: this.chWriter.totalPersisted,
      totalMarketFillsFailed: this.chWriter.totalFailed,
      marketFillsBufferSize: this.chWriter.getBufferSize(),
      totalTradeSliceReceived: this.totalTradeSliceReceived,
      totalTradeSlicePersisted: this.chSliceWriter?.totalPersisted ?? 0,
      totalTradeSliceFailed: this.chSliceWriter?.totalFailed ?? 0,
      tradeSliceBufferSize: this.chSliceWriter?.getBufferSize() ?? 0,
      lastPersistedAt: this.chSliceWriter?.lastPersistedAt ?? this.chWriter.lastPersistedAt,
      totalWhaleFillsPublished: this.totalWhaleFillsPublished,
      totalWhaleFillsDeduplicated: this.deduplicator.totalDeduplicated,
      lastFillAt: this.lastFillAt,
    };
  }
}
