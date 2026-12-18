import type { ClickHouseClient } from '@clickhouse/client';
import type { NetworkMode } from '@echelonfi/contracts';
import {
  createHlClients,
  getHlNetworkConfig,
  HlInfoReader,
  type LeaderboardRow,
} from '@echelonfi/hl-sdk';

/** 标准化单笔成交记录（融合 HL API / ClickHouse RO / S3 归档） */
export interface NormalizedFill {
  whaleAddress: `0x${string}`;
  coin: string;
  side: 'B' | 'A';
  px: number;
  sz: number;
  timeMs: number;
  tid: number;
  crossed: boolean;
  feeUsdc: number;
  closedPnl: number;
  startPosition: number;
  dir: string;
  source: 'hl_api' | 'clickhouse_ro' | 's3_archive';
}

/** 标准化分钟级 K 线数据点 */
export interface CandlePoint {
  t: number;
  T: number;
  o: number;
  c: number;
  h: number;
  l: number;
  v: number;
}

/** 候选鲸鱼基础档案 */
export interface CandidateWhaleProfile {
  address: `0x${string}`;
  displayName: string | null;
  accountValueUsd: number;
  leaderboardMonthPnl: number;
  leaderboardMonthRoi: number;
  leaderboardMonthVlm: number;
  estimatedAvgLeverage: number;
  hasRecentLiquidation: boolean;
}

/** S3 归档回补查询条件 */
export interface S3ArchiveQuery {
  whaleAddresses: `0x${string}`[];
  startTimeMs: number;
  endTimeMs: number;
}

/**
 * S3 历史归档扩展点（预留接入 AWS 东京区 hl-mainnet-node-data 回补能力）
 */
export interface S3ArchiveImporter {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  importFills(query: S3ArchiveQuery): Promise<NormalizedFill[]>;
}

/** 默认占位实现（开发与 0.0.1 阶段未挂载 S3 桶时安全跳过） */
export class NoopS3ArchiveImporter implements S3ArchiveImporter {
  public readonly name = 'noop-s3-archive-importer';

  async isAvailable(): Promise<boolean> {
    return false;
  }

  async importFills(_query: S3ArchiveQuery): Promise<NormalizedFill[]> {
    return [];
  }
}

export interface LoadHistoricalDatasetParams {
  startTimeMs: number;
  endTimeMs: number;
  candidateLimit?: number;
  whaleAddresses?: string[];
  maxCandleCoins?: number;
}

export interface LoadedHistoricalDataset {
  network: NetworkMode;
  requestedStartMs: number;
  requestedEndMs: number;
  candidates: CandidateWhaleProfile[];
  fillsByWhale: Map<`0x${string}`, NormalizedFill[]>;
  candlesByCoin: Map<string, CandlePoint[]>;
  dataSourceStats: {
    leaderboardCandidates: number;
    hlApiFills: number;
    clickhouseRoFills: number;
    s3ArchiveFills: number;
    dedupedTotalFills: number;
    candleCoins: string[];
    totalCandles: number;
  };
}

const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const LEADERBOARD_CACHE_TTL_MS = 10 * 60 * 1000;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const current = cursor;
      cursor += 1;
      const item = items[current];
      if (item !== undefined) {
        results[current] = await fn(item, current);
      }
    }
  }

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return results;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 在已按时间升序排列的 1m K 线中查找目标执行时刻的延迟成交参考价
 */
export function lookupDelayedPrice(
  candles: readonly CandlePoint[] | undefined,
  targetTimeMs: number,
): { px: number; matchedCandle: boolean } | null {
  if (!candles || candles.length === 0) {
    return null;
  }

  let lo = 0;
  let hi = candles.length - 1;
  let foundIdx = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = candles[mid]!;
    if (c.t <= targetTimeMs && targetTimeMs <= c.T) {
      foundIdx = mid;
      break;
    }
    if (targetTimeMs < c.t) {
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  if (foundIdx >= 0) {
    const c = candles[foundIdx]!;
    // 严格无前视：targetTimeMs 落入 [c.t, c.T] 时只取该 K 线最终可达收盘价 c.c，绝不混入信号发生前开盘价 c.o
    return { px: c.c, matchedCandle: true };
  }

  // 若目标时刻落在 K 线边界/微缺口处，仅向后查找首个 c.T >= targetTimeMs 的可达收盘价（15 分钟容差内）
  const nextIdx = Math.min(Math.max(lo, 0), candles.length - 1);
  const nextCandle = candles[nextIdx]!;
  if (nextCandle.T >= targetTimeMs && nextCandle.t - targetTimeMs <= 15 * 60 * 1000) {
    return { px: nextCandle.c, matchedCandle: false };
  }
  return null;
}

export class HistoryLoader {
  private readonly network: NetworkMode;
  private readonly leaderboardUrl: string;
  private readonly infoReader: HlInfoReader;
  private readonly chReadOnly: ClickHouseClient;
  private readonly s3Importer: S3ArchiveImporter;
  private readonly logger?: { warn: (msg: string) => void; info: (msg: string) => void };
  private leaderboardCache: { rows: LeaderboardRow[]; fetchedAt: number } | null = null;
  private rateLimitChain: Promise<void> = Promise.resolve();
  private lastHlCallAt = 0;

  constructor(params: {
    network: NetworkMode;
    chReadOnly: ClickHouseClient;
    s3Importer?: S3ArchiveImporter;
    logger?: { warn: (msg: string) => void; info: (msg: string) => void };
  }) {
    this.network = params.network;
    this.leaderboardUrl = getHlNetworkConfig(params.network).leaderboardUrl;
    const { infoClient, config } = createHlClients({
      network: params.network,
      timeoutMs: 15_000,
    });
    this.infoReader = new HlInfoReader(infoClient, config);
    this.chReadOnly = params.chReadOnly;
    this.s3Importer = params.s3Importer ?? new NoopS3ArchiveImporter();
    this.logger = params.logger;
  }

  /**
   * 串行节流器 + 429/502/503 退避重试，避免触达 HL REST IP 限流
   */
  private async callHlThrottled<T>(fn: () => Promise<T>, minGapMs = 110, retries = 3): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      await (this.rateLimitChain = this.rateLimitChain.then(async () => {
        const wait = minGapMs - (Date.now() - this.lastHlCallAt);
        if (wait > 0) {
          await sleep(wait);
        }
        this.lastHlCallAt = Date.now();
      }));

      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const isRateLimit = msg.includes('429');
        if (attempt < retries) {
          await sleep(isRateLimit ? 1500 * (attempt + 1) : 400 * (attempt + 1));
        }
      }
    }
    throw lastErr;
  }

  /**
   * 获取 HL 排行榜（带 90s 超时与 10 分钟短期内存缓存，应对 ~40MB 大报文）
   */
  private async fetchLeaderboardRows(): Promise<LeaderboardRow[]> {
    if (
      this.leaderboardCache &&
      Date.now() - this.leaderboardCache.fetchedAt < LEADERBOARD_CACHE_TTL_MS
    ) {
      return this.leaderboardCache.rows;
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetch(this.leaderboardUrl, {
          signal: AbortSignal.timeout(90_000),
        });
        if (!res.ok) {
          throw new Error(`HL leaderboard HTTP ${res.status}`);
        }
        const payload = (await res.json()) as {
          leaderboardRows?: Array<{
            ethAddress: string;
            displayName?: string | null;
            accountValue?: string;
            windowPerformances?: Array<[string, { pnl?: string; roi?: string; vlm?: string }]>;
          }>;
        };

        const parsed: LeaderboardRow[] = [];
        for (const row of payload.leaderboardRows ?? []) {
          if (!EVM_ADDRESS_RE.test(row.ethAddress)) continue;
          const windowPerformances: LeaderboardRow['windowPerformances'] = {};
          for (const [win, perf] of row.windowPerformances ?? []) {
            windowPerformances[win] = {
              pnl: Number(perf.pnl ?? 0),
              roi: Number(perf.roi ?? 0),
              vlm: Number(perf.vlm ?? 0),
            };
          }
          parsed.push({
            ethAddress: row.ethAddress.toLowerCase() as `0x${string}`,
            displayName: row.displayName ?? null,
            accountValue: Number(row.accountValue ?? 0),
            windowPerformances,
          });
        }

        this.leaderboardCache = { rows: parsed, fetchedAt: Date.now() };
        return parsed;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await sleep(1000);
      }
    }
    throw lastErr;
  }

  /**
   * 从 HL 主网排行榜挑选 Top 20–30 活跃且非纯刷单的候选鲸鱼
   */
  private async selectCandidates(
    limit: number,
    explicitAddresses?: string[],
  ): Promise<CandidateWhaleProfile[]> {
    if (explicitAddresses && explicitAddresses.length > 0) {
      return explicitAddresses
        .filter((a) => EVM_ADDRESS_RE.test(a))
        .map((a) => ({
          address: a.toLowerCase() as `0x${string}`,
          displayName: null,
          accountValueUsd: 0,
          leaderboardMonthPnl: 0,
          leaderboardMonthRoi: 0,
          leaderboardMonthVlm: 0,
          estimatedAvgLeverage: 0,
          hasRecentLiquidation: false,
        }));
    }

    const rows = await this.fetchLeaderboardRows();
    const scored = rows
      .map((row) => {
        const month = row.windowPerformances.month ?? { pnl: 0, roi: 0, vlm: 0 };
        const week = row.windowPerformances.week ?? { pnl: 0, roi: 0, vlm: 0 };
        // 优先挑选月净盈利为正、合理换手率（避开超高频做市商）的真实方向型聪明钱
        const turnoverRatio = row.accountValue > 0 ? month.vlm / row.accountValue : 9999;
        const turnoverPenalty = turnoverRatio > 300 ? -6 : turnoverRatio > 150 ? -2 : 2;
        const activityScore =
          turnoverPenalty +
          (month.pnl > 0 ? 4 : -2) +
          (week.pnl > 0 ? 2 : 0) +
          Math.min(4, Math.max(-1, month.roi * 5)) +
          Math.log10(Math.max(1, row.accountValue)) * 0.5 +
          Math.log10(Math.max(1, week.vlm)) * 0.25;
        return { row, month, week, activityScore };
      })
      .filter(
        (item) =>
          item.row.accountValue >= 10_000 &&
          item.month.vlm >= 50_000 &&
          item.week.vlm > 0 &&
          item.month.pnl > 0,
      )
      .sort((a, b) => b.activityScore - a.activityScore)
      .slice(0, limit);

    return scored.map(({ row, month }) => this.toCandidateProfile(row, month));
  }

  private toCandidateProfile(
    row: LeaderboardRow,
    month: { pnl: number; roi: number; vlm: number },
  ): CandidateWhaleProfile {
    return {
      address: row.ethAddress.toLowerCase() as `0x${string}`,
      displayName: row.displayName,
      accountValueUsd: row.accountValue,
      leaderboardMonthPnl: month.pnl,
      leaderboardMonthRoi: month.roi,
      leaderboardMonthVlm: month.vlm,
      estimatedAvgLeverage: 0,
      hasRecentLiquidation: false,
    };
  }

  /**
   * 拉取单地址真实历史成交（严格限制在有效回测区间，支持同毫秒去重）
   */
  private async fetchWhaleFillsFromHl(
    address: `0x${string}`,
    startTimeMs: number,
    endTimeMs: number,
  ): Promise<{
    fills: NormalizedFill[];
    estimatedAvgLeverage: number;
    accountValueUsd: number;
    hasLiquidation: boolean;
  }> {
    const collected: NormalizedFill[] = [];
    const seenKeys = new Set<string>();
    let cursorStart = startTimeMs;
    const minWindowStart = endTimeMs - MAX_LOOKBACK_MS;

    for (let page = 0; page < 5; page += 1) {
      let batch: Awaited<ReturnType<HlInfoReader['getUserFillsByTime']>> = [];
      try {
        batch = await this.callHlThrottled(() =>
          this.infoReader.getUserFillsByTime({
            user: address,
            startTime: cursorStart,
            endTime: endTimeMs,
            aggregateByTime: false,
          }),
        );
      } catch (err) {
        this.logger?.warn(
          `拉取鲸鱼 ${address.slice(0, 10)}... userFillsByTime 失败: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        break;
      }

      let newlyAdded = 0;
      for (const f of batch) {
        const key = `${f.coin}:${f.tid}:${f.time}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        newlyAdded += 1;
        collected.push({
          whaleAddress: address,
          coin: f.coin,
          side: f.side,
          px: Number(f.px),
          sz: Number(f.sz),
          timeMs: f.time,
          tid: f.tid,
          crossed: f.crossed,
          feeUsdc: Number(f.fee),
          closedPnl: Number(f.closedPnl),
          startPosition: Number(f.startPosition),
          dir: f.dir,
          source: 'hl_api',
        });
      }

      if (batch.length < 2000 || newlyAdded === 0) {
        break;
      }
      const lastTime = batch[batch.length - 1]?.time;
      if (!lastTime || lastTime < cursorStart || lastTime >= endTimeMs) {
        break;
      }
      cursorStart = lastTime;
    }

    if (collected.length === 0) {
      try {
        const recent = await this.callHlThrottled(() =>
          this.infoReader.getUserFills(address, false),
        );
        for (const f of recent) {
          if (f.time < minWindowStart || f.time > endTimeMs) continue;
          collected.push({
            whaleAddress: address,
            coin: f.coin,
            side: f.side,
            px: Number(f.px),
            sz: Number(f.sz),
            timeMs: f.time,
            tid: f.tid,
            crossed: f.crossed,
            feeUsdc: Number(f.fee),
            closedPnl: Number(f.closedPnl),
            startPosition: Number(f.startPosition),
            dir: f.dir,
            source: 'hl_api',
          });
        }
      } catch (err) {
        this.logger?.warn(
          `拉取鲸鱼 ${address.slice(0, 10)}... userFills 兜底失败: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    let estimatedAvgLeverage = 0;
    let accountValueUsd = 0;
    try {
      const state = await this.callHlThrottled(
        () => this.infoReader.getClearinghouseState(address),
        80,
        1,
      );
      accountValueUsd = Number(state.marginSummary.accountValue ?? 0);
      const totalNtlPos = Number(state.marginSummary.totalNtlPos ?? 0);
      if (accountValueUsd > 0 && totalNtlPos > 0) {
        estimatedAvgLeverage = totalNtlPos / accountValueUsd;
      }
    } catch {
      // 忽略只读状态超时
    }

    return {
      fills: collected,
      estimatedAvgLeverage,
      accountValueUsd,
      hasLiquidation: false,
    };
  }

  /**
   * 仅通过只读账号 echelon_research_ro 查询 ClickHouse market_fills 已落库历史成交
   */
  private async fetchClickHouseRoFills(
    addresses: `0x${string}`[],
    startTimeMs: number,
    endTimeMs: number,
  ): Promise<NormalizedFill[]> {
    if (addresses.length === 0) {
      return [];
    }
    const lowerAddrs = addresses.map((a) => a.toLowerCase());
    const targetSet = new Set(lowerAddrs);

    try {
      const resultSet = await this.chReadOnly.query({
        query: `
          SELECT
            tid,
            coin,
            side,
            toFloat64(px) AS px,
            toFloat64(sz) AS sz,
            lower(buyer) AS buyer,
            lower(seller) AS seller,
            toUnixTimestamp64Milli(fill_time) AS time_ms
          FROM echelonfi.market_fills
          WHERE network = {network:String}
            AND fill_time >= fromUnixTimestamp64Milli({startMs:Int64})
            AND fill_time <= fromUnixTimestamp64Milli({endMs:Int64})
            AND (lower(buyer) IN ({addrs:Array(String)}) OR lower(seller) IN ({addrs:Array(String)}))
          ORDER BY fill_time ASC
          LIMIT 50000
        `,
        query_params: {
          network: this.network,
          startMs: startTimeMs,
          endMs: endTimeMs,
          addrs: lowerAddrs,
        },
        format: 'JSONEachRow',
      });

      const rows = (await resultSet.json()) as Array<{
        tid: string | number;
        coin: string;
        side: string;
        px: number;
        sz: number;
        buyer: string;
        seller: string;
        time_ms: string | number;
      }>;

      const fills: NormalizedFill[] = [];
      for (const row of rows) {
        const timeMs = Number(row.time_ms);
        const tid = Number(row.tid);
        if (targetSet.has(row.buyer)) {
          fills.push({
            whaleAddress: row.buyer as `0x${string}`,
            coin: row.coin,
            side: 'B',
            px: Number(row.px),
            sz: Number(row.sz),
            timeMs,
            tid,
            crossed: row.side === 'B',
            feeUsdc: 0,
            closedPnl: 0,
            startPosition: 0,
            dir: 'ClickHouse Stream Buy',
            source: 'clickhouse_ro',
          });
        }
        if (targetSet.has(row.seller)) {
          fills.push({
            whaleAddress: row.seller as `0x${string}`,
            coin: row.coin,
            side: 'A',
            px: Number(row.px),
            sz: Number(row.sz),
            timeMs,
            tid,
            crossed: row.side === 'A',
            feeUsdc: 0,
            closedPnl: 0,
            startPosition: 0,
            dir: 'ClickHouse Stream Sell',
            source: 'clickhouse_ro',
          });
        }
      }
      return fills;
    } catch (err) {
      this.logger?.warn(
        `ClickHouse 只读查询 market_fills 降级跳过: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * 分片拉取某币种 1m 真实历史 K 线（覆盖 7–30 天，按时间戳升序去重，带限流保护）
   */
  private async fetchCoinCandles1m(
    coin: string,
    startTimeMs: number,
    endTimeMs: number,
  ): Promise<CandlePoint[]> {
    const safeStart = Math.max(startTimeMs, endTimeMs - MAX_LOOKBACK_MS);
    const byTime = new Map<number, CandlePoint>();

    for (let chunkStart = safeStart; chunkStart < endTimeMs; chunkStart += THREE_DAYS_MS) {
      const chunkEnd = Math.min(endTimeMs, chunkStart + THREE_DAYS_MS - 1);
      try {
        const raw = await this.callHlThrottled(() =>
          this.infoReader.getCandleSnapshot({
            coin,
            interval: '1m',
            startTime: chunkStart,
            endTime: chunkEnd,
          }),
        );
        for (const item of raw) {
          byTime.set(item.t, {
            t: item.t,
            T: item.T,
            o: Number(item.o),
            c: Number(item.c),
            h: Number(item.h),
            l: Number(item.l),
            v: Number(item.v),
          });
        }
      } catch (err) {
        this.logger?.warn(
          `拉取 ${coin} 1m K线分片失败 (${new Date(chunkStart).toISOString()}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return [...byTime.values()].sort((a, b) => a.t - b.t);
  }

  /**
   * 加载完整真实历史数据集（排行榜候选 + 历史成交 + ClickHouse RO + S3 扩展 + 1m K 线）
   */
  async loadDataset(params: LoadHistoricalDatasetParams): Promise<LoadedHistoricalDataset> {
    const candidateLimit = Math.min(30, Math.max(5, params.candidateLimit ?? 25));
    const maxCandleCoins = params.maxCandleCoins ?? 16;

    const candidates = await this.selectCandidates(candidateLimit, params.whaleAddresses);
    const addresses = candidates.map((c) => c.address);

    this.logger?.info(
      `[HistoryLoader] 已选出 ${candidates.length} 个 HL(${this.network}) 候选鲸鱼，开始节流拉取历史成交...`,
    );

    const hlResults = await mapWithConcurrency(candidates, 2, async (candidate) => {
      const res = await this.fetchWhaleFillsFromHl(
        candidate.address,
        params.startTimeMs,
        params.endTimeMs,
      );
      if (res.accountValueUsd > 0 && candidate.accountValueUsd === 0) {
        candidate.accountValueUsd = res.accountValueUsd;
      }
      candidate.estimatedAvgLeverage = res.estimatedAvgLeverage;
      candidate.hasRecentLiquidation = res.hasLiquidation;
      return res.fills;
    });

    const hlApiFills = hlResults.flat();
    const clickhouseRoFills = await this.fetchClickHouseRoFills(
      addresses,
      params.startTimeMs,
      params.endTimeMs,
    );

    let s3ArchiveFills: NormalizedFill[] = [];
    if (await this.s3Importer.isAvailable()) {
      s3ArchiveFills = await this.s3Importer.importFills({
        whaleAddresses: addresses,
        startTimeMs: params.startTimeMs,
        endTimeMs: params.endTimeMs,
      });
    }

    const dedupMap = new Map<string, NormalizedFill>();
    for (const fill of [...clickhouseRoFills, ...s3ArchiveFills, ...hlApiFills]) {
      if (!Number.isFinite(fill.px) || !Number.isFinite(fill.sz) || fill.sz <= 0 || fill.px <= 0) {
        continue;
      }
      const key = `${fill.whaleAddress}:${fill.coin}:${fill.tid}:${fill.timeMs}`;
      dedupMap.set(key, fill);
    }

    const fillsByWhale = new Map<`0x${string}`, NormalizedFill[]>();
    for (const addr of addresses) {
      fillsByWhale.set(addr, []);
    }

    const coinFrequency = new Map<string, number>();
    let earliestFillMs = params.startTimeMs;
    let latestFillMs = params.endTimeMs;

    for (const fill of dedupMap.values()) {
      const list = fillsByWhale.get(fill.whaleAddress);
      if (list) {
        list.push(fill);
      }
      // 仅对 HL 主站永续主力币种（不含现货 @ 索引与外部 HIP-3 dex 前缀 :）统计 K 线热度
      if (!fill.coin.startsWith('@') && !fill.coin.includes(':')) {
        coinFrequency.set(fill.coin, (coinFrequency.get(fill.coin) ?? 0) + 1);
      }
      if (fill.timeMs >= params.startTimeMs && fill.timeMs < earliestFillMs) {
        earliestFillMs = fill.timeMs;
      }
      if (fill.timeMs > latestFillMs) {
        latestFillMs = fill.timeMs;
      }
    }

    for (const list of fillsByWhale.values()) {
      list.sort((a, b) => a.timeMs - b.timeMs || a.tid - b.tid);
    }

    const rankedCoins = [...coinFrequency.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([coin]) => coin);
    const candleCoinSet = new Set<string>(rankedCoins.slice(0, maxCandleCoins));
    for (const major of ['BTC', 'ETH', 'SOL']) {
      if (candleCoinSet.size < maxCandleCoins || coinFrequency.has(major)) {
        candleCoinSet.add(major);
      }
    }
    const candleCoins = [...candleCoinSet];

    const candleStartMs = Math.max(params.startTimeMs, params.endTimeMs - MAX_LOOKBACK_MS);
    const candleEndMs = Math.max(params.endTimeMs, latestFillMs) + 5 * 60 * 1000;

    this.logger?.info(
      `[HistoryLoader] 成交拉取完成(去重 ${dedupMap.size} 笔)，开始节流拉取 ${candleCoins.length} 个主力币种 1m K线...`,
    );

    const candleEntries = await mapWithConcurrency(candleCoins, 2, async (coin) => {
      const points = await this.fetchCoinCandles1m(coin, candleStartMs, candleEndMs);
      return [coin, points] as const;
    });

    const candlesByCoin = new Map<string, CandlePoint[]>();
    let totalCandles = 0;
    for (const [coin, points] of candleEntries) {
      candlesByCoin.set(coin, points);
      totalCandles += points.length;
    }

    return {
      network: this.network,
      requestedStartMs: params.startTimeMs,
      requestedEndMs: params.endTimeMs,
      candidates,
      fillsByWhale,
      candlesByCoin,
      dataSourceStats: {
        leaderboardCandidates: candidates.length,
        hlApiFills: hlApiFills.length,
        clickhouseRoFills: clickhouseRoFills.length,
        s3ArchiveFills: s3ArchiveFills.length,
        dedupedTotalFills: dedupMap.size,
        candleCoins,
        totalCandles,
      },
    };
  }
}
