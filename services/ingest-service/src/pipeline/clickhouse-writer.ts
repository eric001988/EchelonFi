import type { ClickHouseClient } from '@clickhouse/client';
import type { MarketFillRow, MarketTradeSliceRow } from '../providers/types.js';

export interface ClickHouseWriterOptions {
  client: ClickHouseClient;
  batchSize: number;
  flushIntervalMs: number;
  maxBufferSize: number;
  onLog: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  /** 目标写入表名，默认兼容旧表 echelonfi.market_fills */
  table?: string;
}

/**
 * ClickHouse 通用异步批量写入器（默认兼容旧表 echelonfi.market_fills，支持优雅退出全量刷盘）
 */
export class ClickHouseBatchWriter<Row> {
  private readonly client: ClickHouseClient;
  private readonly table: string;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxBufferSize: number;
  private readonly onLog: ClickHouseWriterOptions['onLog'];

  private buffer: Row[] = [];
  private timer: NodeJS.Timeout | null = null;
  private activeFlush: Promise<void> | null = null;
  private stopped = false;

  public totalPersisted = 0;
  public totalFailed = 0;
  public lastPersistedAt: string | null = null;

  constructor(options: ClickHouseWriterOptions & { table: string }) {
    this.client = options.client;
    this.table = options.table;
    this.batchSize = options.batchSize;
    this.flushIntervalMs = options.flushIntervalMs;
    this.maxBufferSize = options.maxBufferSize;
    this.onLog = options.onLog;
  }

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
  }

  public enqueue(row: Row): void {
    if (this.stopped) return;
    if (this.buffer.length >= this.maxBufferSize) {
      const dropCount = Math.min(this.batchSize, this.buffer.length);
      this.buffer.splice(0, dropCount);
      this.totalFailed += dropCount;
      this.onLog('warn', `ClickHouse ${this.table} 缓冲队列达到上限，丢弃最旧一批数据以防止 OOM`, {
        table: this.table,
        dropped: dropCount,
        maxBufferSize: this.maxBufferSize,
      });
    }
    this.buffer.push(row);
    if (this.buffer.length >= this.batchSize) {
      void this.flush();
    }
  }

  public getBufferSize(): number {
    return this.buffer.length;
  }

  public async flush(): Promise<void> {
    if (this.activeFlush) {
      await this.activeFlush;
      if (this.buffer.length === 0) return;
    }

    if (this.buffer.length === 0) return;

    this.activeFlush = this.drainBuffer().finally(() => {
      this.activeFlush = null;
    });
    await this.activeFlush;
  }

  public async stopAndFlush(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  private async drainBuffer(): Promise<void> {
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, this.batchSize);
      try {
        await this.client.insert({
          table: this.table,
          values: batch,
          format: 'JSONEachRow',
        });
        this.totalPersisted += batch.length;
        this.lastPersistedAt = new Date().toISOString();
      } catch (err) {
        this.totalFailed += batch.length;
        this.onLog('error', `批量写入 ClickHouse ${this.table} 失败`, {
          table: this.table,
          batchSize: batch.length,
          error: err instanceof Error ? err.message : String(err),
        });
        break;
      }
    }
  }
}

/** 兼容旧接口：ClickHouse echelonfi.market_fills 批量写入器 */
export class ClickHouseMarketFillWriter extends ClickHouseBatchWriter<MarketFillRow> {
  constructor(options: ClickHouseWriterOptions) {
    super({ ...options, table: options.table ?? 'echelonfi.market_fills' });
  }
}

/** ClickHouse echelonfi.hl_market_trades_slice 批量写入器（ReplacingMergeTree 幂等去重） */
export class ClickHouseTradeSliceWriter extends ClickHouseBatchWriter<MarketTradeSliceRow> {
  constructor(options: ClickHouseWriterOptions) {
    super({ ...options, table: options.table ?? 'echelonfi.hl_market_trades_slice' });
  }
}
