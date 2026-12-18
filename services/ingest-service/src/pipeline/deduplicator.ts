/**
 * 鲸鱼成交去重器（用于合并 userFills 与 trades 本地过滤双通道，防止同一 tid 重复推送）
 */
export class WhaleFillDeduplicator {
  private readonly seen = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  public totalDeduplicated = 0;

  constructor(maxEntries = 100_000, ttlMs = 10 * 60_000) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  public buildKey(network: string, whaleAddress: string, coin: string, tid: number): string {
    return `${network}:${whaleAddress.toLowerCase()}:${coin}:${tid}`;
  }

  /**
   * 检查是否为首次出现；若是则记录并返回 true，若重复则递增去重计数并返回 false
   */
  public markIfNew(key: string, nowMs = Date.now()): boolean {
    const existingTs = this.seen.get(key);
    if (existingTs !== undefined && nowMs - existingTs <= this.ttlMs) {
      this.totalDeduplicated += 1;
      return false;
    }

    if (this.seen.size >= this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) {
        this.seen.delete(oldestKey);
      }
    }

    this.seen.set(key, nowMs);
    return true;
  }
}
