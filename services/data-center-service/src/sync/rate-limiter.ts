import type { NetworkMode } from '@echelonfi/contracts';
import { getHlNetworkConfig } from '@echelonfi/hl-sdk';
import { defaultLog, type CandleInterval, type LogFn } from './types.js';

export const DEFAULT_SYNC_CONCURRENCY = 6;
export const DEFAULT_AIMD_RPM = 50;
export const DEFAULT_AIMD_MIN_RPM = 16;

export interface RateLimiterOptions {
  /** 目标上限请求速率，默认 50 req/min（可按环境调优） */
  requestsPerMinute?: number;
  /** AIMD 退避后最低速率下限，默认 16 req/min */
  minRequestsPerMinute?: number;
  /** 突发令牌桶容量，默认 8 */
  burstCapacity?: number;
  /** 最大并发在途请求数，默认 6 */
  maxConcurrency?: number;
  /** 429 指数退避序列（毫秒），默认 [1000, 2000, 4000, 8000] */
  backoffMsList?: number[];
  /** 最大重试次数（不含首次），默认 4 */
  maxRetries?: number;
  /** AIMD 乘性降速因子，默认 0.5（遇 429 速率半减） */
  aimdDecreaseFactor?: number;
  /** AIMD 加性回升步长（req/min），默认 +2 */
  aimdIncreaseStepRpm?: number;
  /** 连续成功多少次后触发一次平滑加性回升，默认 15 */
  aimdIncreaseWindow?: number;
  /** 可注入时钟与睡眠函数，便于单元测试零等待验证 */
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  onLog?: LogFn;
}

export interface RateLimiterMetrics {
  requestsPerMinute: number;
  currentRequestsPerMinute: number;
  maxRequestsPerMinute: number;
  minRequestsPerMinute: number;
  maxConcurrency: number;
  peakInFlight: number;
  aimdDecreaseCount: number;
  aimdIncreaseCount: number;
  totalRequests: number;
  successCount: number;
  failedCount: number;
  rateLimit429Count: number;
  retryCount: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  inFlight: number;
  availableTokens: number;
  cooldownRemainingMs: number;
}

export class HlHttpError extends Error {
  public readonly status: number;
  public readonly retryAfterMs: number | null;
  public readonly bodySnippet: string;

  constructor(status: number, bodySnippet: string, retryAfterMs: number | null = null) {
    super(`Hyperliquid HTTP ${status}: ${bodySnippet}`);
    this.name = 'HlHttpError';
    this.status = status;
    this.bodySnippet = bodySnippet;
    this.retryAfterMs = retryAfterMs;
  }
}

const DEFAULT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(err: unknown): { is429: boolean; retryAfterMs: number | null } {
  if (err instanceof HlHttpError) {
    return { is429: err.status === 429, retryAfterMs: err.retryAfterMs };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b429\b|rate.?limit|too many requests/i.test(msg)) {
    return { is429: true, retryAfterMs: null };
  }
  return { is429: false, retryAfterMs: null };
}

function isTransientError(err: unknown): boolean {
  if (err instanceof HlHttpError) {
    return err.status === 429 || err.status === 408 || err.status >= 500;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /timeout|timed out|abort|fetch failed|econnreset|etimedout|enotfound|socket|network/i.test(
    msg,
  );
}

/**
 * 通用有界并发 Worker 池：
 * - 严格保持最多 concurrency 个并发协程在途，避免突发海啸请求
 * - 支持 shouldStop 提前优雅停止领取新任务
 */
export async function runConcurrentPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options?: { shouldStop?: () => boolean },
): Promise<Array<R | undefined>> {
  if (items.length === 0) return [];
  const workerCount = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
  const results = new Array<R | undefined>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (options?.shouldStop?.()) return;
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * 全局单实例 AIMD 自适应令牌桶限速器：
 * - 默认上限 50 req/min、最大并发 6、突发桶深 8
 * - 遇 429 自动乘性半减速率（AIMD Decrease）+ 1s/2s/4s/8s 指数退避 + 全局退让窗口防并发雪崩
 * - 连续成功达窗口后平滑加性回升速率（AIMD Increase）直至恢复上限
 * - 完整记录并发峰值、429 计数、AIMD 调速次数与请求耗时统计
 */
export class HlTokenBucketRateLimiter {
  private readonly maxRequestsPerMinute: number;
  private readonly minRequestsPerMinute: number;
  private readonly burstCapacity: number;
  private readonly maxConcurrency: number;
  private readonly backoffMsList: number[];
  private readonly maxRetries: number;
  private readonly aimdDecreaseFactor: number;
  private readonly aimdIncreaseStepRpm: number;
  private readonly aimdIncreaseWindow: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly onLog: LogFn;

  private currentRequestsPerMinute: number;
  private tokens: number;
  private lastRefillMs: number;
  private globalCooldownUntilMs = 0;
  private inFlight = 0;
  private peakInFlight = 0;
  private acquireChain: Promise<void> = Promise.resolve();

  private consecutiveSuccesses = 0;
  private aimdDecreaseCount = 0;
  private aimdIncreaseCount = 0;
  private totalRequests = 0;
  private successCount = 0;
  private failedCount = 0;
  private rateLimit429Count = 0;
  private retryCount = 0;
  private totalLatencyMs = 0;
  private maxLatencyMs = 0;

  constructor(options: RateLimiterOptions = {}) {
    this.maxRequestsPerMinute = Math.max(1, options.requestsPerMinute ?? DEFAULT_AIMD_RPM);
    this.minRequestsPerMinute = Math.max(
      1,
      Math.min(this.maxRequestsPerMinute, options.minRequestsPerMinute ?? DEFAULT_AIMD_MIN_RPM),
    );
    this.currentRequestsPerMinute = this.maxRequestsPerMinute;
    this.burstCapacity = Math.max(1, options.burstCapacity ?? 8);
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_SYNC_CONCURRENCY);
    this.backoffMsList =
      options.backoffMsList && options.backoffMsList.length > 0
        ? options.backoffMsList
        : DEFAULT_BACKOFF_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? this.backoffMsList.length);
    this.aimdDecreaseFactor = Math.min(0.9, Math.max(0.1, options.aimdDecreaseFactor ?? 0.5));
    this.aimdIncreaseStepRpm = Math.max(1, options.aimdIncreaseStepRpm ?? 2);
    this.aimdIncreaseWindow = Math.max(1, options.aimdIncreaseWindow ?? 15);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.onLog = options.onLog ?? defaultLog;

    this.tokens = this.burstCapacity;
    this.lastRefillMs = this.nowFn();
  }

  private getTokensPerMs(): number {
    return this.currentRequestsPerMinute / 60_000;
  }

  private refillTokens(): void {
    const now = this.nowFn();
    const elapsed = Math.max(0, now - this.lastRefillMs);
    if (elapsed > 0) {
      this.tokens = Math.min(this.burstCapacity, this.tokens + elapsed * this.getTokensPerMs());
      this.lastRefillMs = now;
    }
  }

  private recordAimdSuccess(): void {
    if (this.currentRequestsPerMinute >= this.maxRequestsPerMinute) {
      this.consecutiveSuccesses = 0;
      return;
    }
    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= this.aimdIncreaseWindow) {
      this.refillTokens();
      const prev = this.currentRequestsPerMinute;
      this.currentRequestsPerMinute = Math.min(
        this.maxRequestsPerMinute,
        prev + this.aimdIncreaseStepRpm,
      );
      this.consecutiveSuccesses = 0;
      if (this.currentRequestsPerMinute > prev) {
        this.aimdIncreaseCount += 1;
        this.onLog('info', 'AIMD 限速器连续成功平滑回升速率', {
          prevRpm: prev,
          currentRpm: this.currentRequestsPerMinute,
          maxRpm: this.maxRequestsPerMinute,
        });
      }
    }
  }

  private recordAimd429(waitMs: number): void {
    this.refillTokens();
    const prev = this.currentRequestsPerMinute;
    const next = Math.max(
      this.minRequestsPerMinute,
      Math.floor(prev * this.aimdDecreaseFactor),
    );
    this.currentRequestsPerMinute = next;
    this.consecutiveSuccesses = 0;
    if (next < prev) {
      this.aimdDecreaseCount += 1;
    }
    this.applyGlobalCooldown(waitMs);
  }

  /** 串行排队获取 1 枚令牌与 1 个并发槽位，同时遵守全局 429 退让窗口 */
  private async acquireSlot(): Promise<void> {
    const prev = this.acquireChain;
    let releaseQueue!: () => void;
    this.acquireChain = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await prev;
    try {
      while (true) {
        this.refillTokens();
        const now = this.nowFn();
        const cooldownWait = this.globalCooldownUntilMs - now;
        if (cooldownWait > 0) {
          await this.sleepFn(cooldownWait);
          continue;
        }
        if (this.inFlight >= this.maxConcurrency) {
          await this.sleepFn(20);
          continue;
        }
        if (this.tokens >= 1) {
          this.tokens -= 1;
          this.inFlight += 1;
          if (this.inFlight > this.peakInFlight) {
            this.peakInFlight = this.inFlight;
          }
          return;
        }
        const needTokens = 1 - this.tokens;
        const waitMs = Math.max(10, Math.ceil(needTokens / this.getTokensPerMs()));
        await this.sleepFn(waitMs);
      }
    } finally {
      releaseQueue();
    }
  }

  /** 触发全局 429 冷却退让（清空余量令牌，所有调用方统一暂停至冷却结束） */
  public applyGlobalCooldown(waitMs: number): void {
    const target = this.nowFn() + Math.max(0, waitMs);
    if (target > this.globalCooldownUntilMs) {
      this.globalCooldownUntilMs = target;
    }
    this.tokens = 0;
    this.lastRefillMs = this.nowFn();
  }

  /** 限速调度执行一次外部 REST 请求（含 AIMD 自适应降速回升与指数退避） */
  public async schedule<T>(label: string, fn: () => Promise<T>): Promise<T> {
    let attempt = 0;

    while (true) {
      await this.acquireSlot();
      const startedAt = this.nowFn();
      this.totalRequests += 1;
      try {
        const result = await fn();
        const elapsed = Math.max(0, this.nowFn() - startedAt);
        this.totalLatencyMs += elapsed;
        if (elapsed > this.maxLatencyMs) {
          this.maxLatencyMs = elapsed;
        }
        this.successCount += 1;
        this.recordAimdSuccess();
        return result;
      } catch (err) {
        const elapsed = Math.max(0, this.nowFn() - startedAt);
        this.totalLatencyMs += elapsed;
        if (elapsed > this.maxLatencyMs) {
          this.maxLatencyMs = elapsed;
        }

        const { is429, retryAfterMs } = isRateLimitError(err);
        if (is429) {
          this.rateLimit429Count += 1;
        }

        if (attempt >= this.maxRetries || !isTransientError(err)) {
          if (is429) {
            this.recordAimd429(this.backoffMsList[this.backoffMsList.length - 1] ?? 1_000);
          }
          this.failedCount += 1;
          throw err;
        }

        const baseBackoff =
          this.backoffMsList[Math.min(attempt, this.backoffMsList.length - 1)] ?? 1_000;
        const waitMs =
          retryAfterMs !== null ? Math.max(baseBackoff, retryAfterMs) : baseBackoff;
        attempt += 1;
        this.retryCount += 1;

        if (is429) {
          this.recordAimd429(waitMs);
          this.onLog('warn', `HL REST 触发 429 限速，AIMD 半减并全局退让 ${waitMs}ms 后重试`, {
            label,
            attempt,
            maxRetries: this.maxRetries,
            currentRpm: this.currentRequestsPerMinute,
            rateLimit429Count: this.rateLimit429Count,
          });
        } else {
          this.onLog('warn', `HL REST 瞬态异常，等待 ${waitMs}ms 后重试`, {
            label,
            attempt,
            error: err instanceof Error ? err.message : String(err),
          });
          await this.sleepFn(waitMs);
        }
      } finally {
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    }
  }

  public getMetrics(): RateLimiterMetrics {
    this.refillTokens();
    const now = this.nowFn();
    return {
      requestsPerMinute: this.currentRequestsPerMinute,
      currentRequestsPerMinute: this.currentRequestsPerMinute,
      maxRequestsPerMinute: this.maxRequestsPerMinute,
      minRequestsPerMinute: this.minRequestsPerMinute,
      maxConcurrency: this.maxConcurrency,
      peakInFlight: this.peakInFlight,
      aimdDecreaseCount: this.aimdDecreaseCount,
      aimdIncreaseCount: this.aimdIncreaseCount,
      totalRequests: this.totalRequests,
      successCount: this.successCount,
      failedCount: this.failedCount,
      rateLimit429Count: this.rateLimit429Count,
      retryCount: this.retryCount,
      totalLatencyMs: this.totalLatencyMs,
      avgLatencyMs:
        this.totalRequests > 0 ? Math.round(this.totalLatencyMs / this.totalRequests) : 0,
      maxLatencyMs: this.maxLatencyMs,
      inFlight: this.inFlight,
      availableTokens: Number(this.tokens.toFixed(2)),
      cooldownRemainingMs: Math.max(0, this.globalCooldownUntilMs - now),
    };
  }
}

/* =========================== Hyperliquid REST 原始返回类型 =========================== */

export interface RawMetaUniverseItem {
  name: string;
  szDecimals: number;
  maxLeverage?: number;
  isDelisted?: boolean;
}

export interface RawAssetCtxItem {
  funding?: string;
  openInterest?: string;
  prevDayPx?: string;
  dayNtlVlm?: string;
  premium?: string;
  oraclePx?: string;
  markPx?: string;
  midPx?: string | null;
}

export interface RawPerpDexItem {
  name: string;
  fullName?: string;
  deployer?: string;
}

export type RawMetaAndAssetCtxsResponse = [{ universe: RawMetaUniverseItem[] }, RawAssetCtxItem[]];

export interface RawHlCandle {
  t: number;
  T: number;
  s: string;
  i: string;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
  n: number;
}

export interface RawHlFundingHistoryItem {
  coin: string;
  fundingRate: string;
  premium?: string;
  time: number;
}

export interface RawHlLiquidationInfo {
  liquidatedUser?: string;
  markPx?: string;
  method?: string;
}

export interface RawHlUserFill {
  coin: string;
  px: string;
  sz: string;
  side: 'B' | 'A';
  time: number;
  startPosition?: string;
  dir?: string;
  closedPnl?: string;
  hash?: string;
  oid?: number;
  crossed?: boolean;
  fee?: string;
  tid: number;
  feeToken?: string;
  builderFee?: string;
  twapId?: number | null;
  liquidation?: RawHlLiquidationInfo | null;
}

export interface RawHlPositionItem {
  type?: string;
  position: {
    coin: string;
    szi: string;
    entryPx: string | null;
    positionValue: string;
    unrealizedPnl: string;
    returnOnEquity?: string;
    liquidationPx?: string | null;
    marginUsed?: string;
    maxLeverage?: number;
    leverage?: { type?: string; value?: number; rawUsd?: string };
    cumFunding?: { allTime?: string; sinceOpen?: string; sinceChange?: string };
  };
}

export interface RawHlClearinghouseState {
  marginSummary?: {
    accountValue: string;
    totalNtlPos: string;
    totalRawUsd: string;
    totalMarginUsed: string;
  };
  crossMarginSummary?: {
    accountValue: string;
    totalNtlPos: string;
    totalRawUsd: string;
    totalMarginUsed: string;
  };
  crossMaintenanceMarginUsed?: string;
  withdrawable?: string;
  assetPositions?: RawHlPositionItem[];
  time?: number;
}

export interface RawHlSpotClearinghouseState {
  balances?: Array<{
    coin: string;
    token?: number;
    total: string;
    hold: string;
    entryNtl?: string;
  }>;
}

export interface RawHlLedgerUpdate {
  time: number;
  hash?: string;
  delta: {
    type: string;
    token?: string;
    amount?: string;
    usdc?: string;
    usdcValue?: string;
    fee?: string;
    [key: string]: unknown;
  };
}

export interface RawHlUserFundingItem {
  time: number;
  hash?: string;
  delta: {
    type?: string;
    coin?: string;
    usdc?: string;
    szi?: string;
    fundingRate?: string;
    nSamples?: number | null;
  };
}

export interface HlRestClientOptions {
  network: NetworkMode;
  apiUrl?: string;
  rateLimiter?: HlTokenBucketRateLimiter;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  onLog?: LogFn;
}

function parseRetryAfterHeader(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1_000);
  }
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

/**
 * 统一受全局 AIMD 令牌桶限速的 Hyperliquid REST /info 客户端
 */
export class HlRestClient {
  public readonly network: NetworkMode;
  public readonly infoUrl: string;
  public readonly rateLimiter: HlTokenBucketRateLimiter;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HlRestClientOptions) {
    this.network = options.network;
    const hlCfg = getHlNetworkConfig(options.network, { apiUrl: options.apiUrl });
    this.infoUrl = `${hlCfg.apiUrl.replace(/\/+$/, '')}/info`;
    this.rateLimiter =
      options.rateLimiter ?? new HlTokenBucketRateLimiter({ onLog: options.onLog });
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async postInfo<T>(body: Record<string, unknown>, label?: string): Promise<T> {
    const reqLabel = label ?? String(body.type ?? 'info');
    return this.rateLimiter.schedule(reqLabel, async () => {
      const res = await this.fetchFn(this.infoUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        const snippet = (await res.text().catch(() => '')).slice(0, 240);
        const retryAfterMs = parseRetryAfterHeader(res.headers.get('retry-after'));
        throw new HlHttpError(res.status, snippet, retryAfterMs);
      }

      return (await res.json()) as T;
    });
  }

  public getPerpDexs(): Promise<Array<RawPerpDexItem | null>> {
    return this.postInfo<Array<RawPerpDexItem | null>>({ type: 'perpDexs' }, 'perpDexs');
  }

  public getMetaAndAssetCtxs(dex?: string): Promise<RawMetaAndAssetCtxsResponse> {
    const body = dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' };
    const label = dex ? `metaAndAssetCtxs:${dex}` : 'metaAndAssetCtxs';
    return this.postInfo<RawMetaAndAssetCtxsResponse>(body, label);
  }

  public getAllMids(): Promise<Record<string, string>> {
    return this.postInfo<Record<string, string>>({ type: 'allMids' }, 'allMids');
  }

  public getCandleSnapshot(params: {
    coin: string;
    interval: CandleInterval;
    startTime: number;
    endTime: number;
  }): Promise<RawHlCandle[]> {
    return this.postInfo<RawHlCandle[]>(
      {
        type: 'candleSnapshot',
        req: {
          coin: params.coin,
          interval: params.interval,
          startTime: params.startTime,
          endTime: params.endTime,
        },
      },
      `candleSnapshot:${params.coin}:${params.interval}`,
    );
  }

  public getFundingHistory(params: {
    coin: string;
    startTime: number;
    endTime?: number;
  }): Promise<RawHlFundingHistoryItem[]> {
    return this.postInfo<RawHlFundingHistoryItem[]>(
      {
        type: 'fundingHistory',
        coin: params.coin,
        startTime: params.startTime,
        ...(params.endTime !== undefined ? { endTime: params.endTime } : {}),
      },
      `fundingHistory:${params.coin}`,
    );
  }

  public getUserFills(user: string, aggregateByTime = true): Promise<RawHlUserFill[]> {
    return this.postInfo<RawHlUserFill[]>(
      {
        type: 'userFills',
        user: user.toLowerCase(),
        aggregateByTime,
      },
      `userFills:${user.slice(0, 10)}`,
    );
  }

  public getUserFillsByTime(params: {
    user: string;
    startTime: number;
    endTime?: number;
    aggregateByTime?: boolean;
  }): Promise<RawHlUserFill[]> {
    return this.postInfo<RawHlUserFill[]>(
      {
        type: 'userFillsByTime',
        user: params.user.toLowerCase(),
        startTime: params.startTime,
        ...(params.endTime !== undefined ? { endTime: params.endTime } : {}),
        aggregateByTime: params.aggregateByTime ?? true,
      },
      `userFillsByTime:${params.user.slice(0, 10)}`,
    );
  }

  public getClearinghouseState(user: string): Promise<RawHlClearinghouseState> {
    return this.postInfo<RawHlClearinghouseState>(
      {
        type: 'clearinghouseState',
        user: user.toLowerCase(),
      },
      `clearinghouseState:${user.slice(0, 10)}`,
    );
  }

  public getSpotClearinghouseState(user: string): Promise<RawHlSpotClearinghouseState> {
    return this.postInfo<RawHlSpotClearinghouseState>(
      {
        type: 'spotClearinghouseState',
        user: user.toLowerCase(),
      },
      `spotClearinghouseState:${user.slice(0, 10)}`,
    );
  }

  public getUserAbstraction(user: string): Promise<unknown> {
    return this.postInfo<unknown>(
      {
        type: 'userAbstraction',
        user: user.toLowerCase(),
      },
      `userAbstraction:${user.slice(0, 10)}`,
    );
  }

  public getUserNonFundingLedgerUpdates(params: {
    user: string;
    startTime: number;
    endTime?: number;
  }): Promise<RawHlLedgerUpdate[]> {
    return this.postInfo<RawHlLedgerUpdate[]>(
      {
        type: 'userNonFundingLedgerUpdates',
        user: params.user.toLowerCase(),
        startTime: params.startTime,
        ...(params.endTime !== undefined ? { endTime: params.endTime } : {}),
      },
      `userNonFundingLedgerUpdates:${params.user.slice(0, 10)}`,
    );
  }

  public getUserFunding(params: {
    user: string;
    startTime: number;
    endTime?: number;
  }): Promise<RawHlUserFundingItem[]> {
    return this.postInfo<RawHlUserFundingItem[]>(
      {
        type: 'userFunding',
        user: params.user.toLowerCase(),
        startTime: params.startTime,
        ...(params.endTime !== undefined ? { endTime: params.endTime } : {}),
      },
      `userFunding:${params.user.slice(0, 10)}`,
    );
  }
}
