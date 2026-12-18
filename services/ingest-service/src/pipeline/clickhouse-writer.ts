import type { ClickHouseClient } from '@clickhouse/client';
import type { MarketFillRow } from '../providers/types.js';

export interface ClickHouseWriterOptions {
  client: ClickHouseClient;
  batchSize: number;
  flushIntervalMs: number;
  maxBufferSize: number;
  onLog: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

/**
 * ClickHouse market_fills 批量写入器（满足 1s 或 200 条触发批量落库，支持优雅退出全量刷盘）
 */
export class ClickHouseMarketFillWriter {
  private readonly client: ClickHouseClient;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxBufferSize: number;
  private readonly onLog: ClickHouseWriterOptions['onLog'];

  private buffer: MarketFillRow[] = [];
  private timer: NodeJS.Timeout | null = null;
  private activeFlush: Promise<void> | null = null;
  private stopped = false;

  public totalPersisted = 0;
  public totalFailed = 0;
  public lastPersistedAt: string | null = null;

  constructor(options: ClickHouseWriterOptions) {
    this.client = options.client;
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

  public enqueue(row: MarketFillRow): void {
    if (this.stopped) return;
    if (this.buffer.length >= this.maxBufferSize) {
      const dropCount = Math.min(this.batchSize, this.buffer.length);
      this.buffer.splice(0, dropCount);
      this.totalFailed += dropCount;
      this.onLog('warn', 'ClickHouse 缓冲队列达到上限，丢弃最旧一批数据以防止 OOM', {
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
          table: 'echelonfi.market_fills',
          values: batch,
          format: 'JSONEachRow',
        });
        this.totalPersisted += batch.length;
        this.lastPersistedAt = new Date().toISOString();
      } catch (err) {
        this.totalFailed += batch.length;
        this.onLog('error', '批量写入 ClickHouse echelonfi.market_fills 失败', {
          batchSize: batch.length,
          error: err instanceof Error ? err.message : String(err),
        });
        break;
      }
    }
  }
}
