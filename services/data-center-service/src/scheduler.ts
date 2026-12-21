import { runIntelParallelSync } from '@echelonfi/intel-service';
import type { ClickHouseClient } from '@clickhouse/client';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { DataCenterServiceConfig } from './config.js';
import { syncCandlesForCoins } from './sync/candle-syncer.js';
import { runL1CandidateFunnel } from './sync/candidate-funnel.js';
import { syncFundingRatesForCoins } from './sync/funding-syncer.js';
import type { HlRestClient } from './sync/rate-limiter.js';
import { syncPositionSnapshotsBatch, UserAbstractionCache } from './sync/snapshot-syncer.js';
import {
  findTopNonSlicePerpCoins,
  runL2CandidateScreening,
  runL3TraderBackfillBatch,
} from './sync/trader-backfill.js';
import {
  defaultLog,
  type ClickHouseLike,
  type LogFn,
  type PgPoolLike,
  type SliceCoinTier,
  type SliceUniverseCoin,
} from './sync/types.js';
import {
  listActiveSliceCoins,
  syncFullPerpUniverse,
  upsertPinnedUniverseCoins,
} from './sync/universe-syncer.js';
import { recordCandidatePoolDailySnapshot } from './sync/watermarks.js';
import type { HlWsTradesDaemon } from './sync/ws-trades-daemon.js';

export type SyncJobName =
  | 'universe_refresh'
  | 'candles_15m'
  | 'l1_funnel'
  | 'hourly_market'
  | 'p1_backfill'
  | 'trader_rolling'
  | 'intel_sync'
  | 'daily_snapshot'
  | 'candles'
  | 'funding'
  | 'l2'
  | 'l3'
  | 'stage4c'
  | 'position_snapshots';

export const ALL_SYNC_JOB_NAMES: readonly SyncJobName[] = [
  'universe_refresh',
  'candles_15m',
  'l1_funnel',
  'hourly_market',
  'p1_backfill',
  'trader_rolling',
  'intel_sync',
  'daily_snapshot',
  'candles',
  'funding',
  'l2',
  'l3',
  'stage4c',
  'position_snapshots',
] as const;

export const P0_PRIORITY_TIERS: SliceCoinTier[] = [
  'core_anchor',
  'dynamic_top30',
  'whale_position_pinned',
  'candidate_backfill_pinned',
];

export interface JobRunMetrics {
  job: SyncJobName;
  running: boolean;
  runCount: number;
  skipCount: number;
  failureCount: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  lastSummary: Record<string, unknown> | null;
}

export interface TriggerJobResult {
  job: SyncJobName;
  triggered: boolean;
  reason?: 'already_running' | 'stopping';
  summary?: Record<string, unknown>;
  error?: string;
}

export interface DataCenterSchedulerDeps {
  config: DataCenterServiceConfig;
  pg: PgPoolLike;
  ch: ClickHouseLike;
  /** 仅 inprocess 情报采集使用（可选，未传或 http 模式时自动跳过/走 HTTP） */
  chRo?: ClickHouseClient;
  redis?: Redis;
  hlClient: HlRestClient;
  wsDaemon?: HlWsTradesDaemon;
  abstractionCache?: UserAbstractionCache;
  nowFn?: () => number;
  onLog?: LogFn;
  /** 单测可注入自定义任务实现覆盖默认外部 I/O */
  jobOverrides?: Partial<Record<SyncJobName, () => Promise<Record<string, unknown>>>>;
}

/** 判断指定 UTC 时间戳是否已到达或超过当日 UTC 00:05 快照触发点 */
export function isPastUtcDailySnapshotCutoff(nowMs: number): {
  utcDate: string;
  shouldTrigger: boolean;
} {
  const d = new Date(nowMs);
  const utcDate = d.toISOString().slice(0, 10);
  const minutesSinceUtcMidnight = d.getUTCHours() * 60 + d.getUTCMinutes();
  return {
    utcDate,
    shouldTrigger: minutesSinceUtcMidnight >= 5,
  };
}

/**
 * 独立常驻数据中心持续调度器：
 * - 多路定时并发循环 + 单任务防重入互斥锁（runningJobs）
 * - 分级优先队列（P0 Top 30 & 候选置顶优先，P1 全量 371+ 原生 & HIP-3 永续后台断点续传追平）
 * - 支持 SIGINT/SIGTERM 优雅关停并等待在途轻量清理
 */
export class DataCenterScheduler {
  private readonly config: DataCenterServiceConfig;
  private readonly pg: PgPoolLike;
  private readonly ch: ClickHouseLike;
  private readonly chRo?: ClickHouseClient;
  private readonly redis?: Redis;
  private readonly hlClient: HlRestClient;
  private readonly wsDaemon?: HlWsTradesDaemon;
  private readonly abstractionCache: UserAbstractionCache;
  private readonly nowFn: () => number;
  private readonly onLog: LogFn;
  private readonly jobOverrides: Partial<
    Record<SyncJobName, () => Promise<Record<string, unknown>>>
  >;

  private readonly runningJobs = new Set<SyncJobName>();
  private readonly inFlightPromises = new Map<SyncJobName, Promise<TriggerJobResult>>();
  private readonly metrics = new Map<SyncJobName, JobRunMetrics>();
  private readonly timers: NodeJS.Timeout[] = [];

  private allMarketCtxByCoin = new Map<string, SliceUniverseCoin>();
  private markPricesByCoin = new Map<string, number>();
  private lastDailySnapshotUtcDate: string | null = null;
  private started = false;
  private stopping = false;

  constructor(deps: DataCenterSchedulerDeps) {
    this.config = deps.config;
    this.pg = deps.pg;
    this.ch = deps.ch;
    this.chRo = deps.chRo;
    this.redis = deps.redis;
    this.hlClient = deps.hlClient;
    this.wsDaemon = deps.wsDaemon;
    this.abstractionCache = deps.abstractionCache ?? new UserAbstractionCache();
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.onLog = deps.onLog ?? defaultLog;
    this.jobOverrides = deps.jobOverrides ?? {};

    for (const job of ALL_SYNC_JOB_NAMES) {
      this.metrics.set(job, {
        job,
        running: false,
        runCount: 0,
        skipCount: 0,
        failureCount: 0,
        lastStartedAt: null,
        lastFinishedAt: null,
        lastDurationMs: null,
        lastError: null,
        lastSummary: null,
      });
    }
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;

    const schedulePeriodic = (job: SyncJobName, intervalMs: number): void => {
      const timer = setInterval(() => {
        if (this.stopping) return;
        void this.triggerJob(job);
      }, intervalMs);
      timer.unref();
      this.timers.push(timer);
    };

    schedulePeriodic('universe_refresh', this.config.universeRefreshIntervalMs);
    schedulePeriodic('candles_15m', this.config.candles15mIntervalMs);
    schedulePeriodic('l1_funnel', this.config.l1IntervalMs);
    schedulePeriodic('hourly_market', this.config.hourlyMarketIntervalMs);
    schedulePeriodic('p1_backfill', this.config.p1BackfillIntervalMs);
    schedulePeriodic('trader_rolling', this.config.traderRollingIntervalMs);
    if (this.config.enableEmbeddedIntel) {
      schedulePeriodic('intel_sync', this.config.intelIntervalMs);
    }

    // 每分钟检查是否已过当日 UTC 00:05 且尚未落盘今日候选池快照
    const dailyTimer = setInterval(() => {
      if (this.stopping) return;
      void this.checkAndTriggerDailySnapshot();
    }, this.config.dailySnapshotCheckIntervalMs);
    dailyTimer.unref();
    this.timers.push(dailyTimer);

    this.onLog('info', 'DataCenterScheduler 持续调度循环已启动', {
      network: this.config.network,
      concurrency: this.config.concurrency,
      rpm: this.config.rpm,
      enableEmbeddedIntel: this.config.enableEmbeddedIntel,
      intelSyncMode: this.config.intelSyncMode,
    });

    if (this.config.runInitialTickOnStart) {
      void this.triggerJob('universe_refresh').then(() => {
        if (this.stopping) return;
        if (this.config.enableEmbeddedIntel) {
          void this.triggerJob('intel_sync');
        }
        void this.triggerJob('p1_backfill');
      });
    }
  }

  public async stop(waitTimeoutMs = 5_000): Promise<void> {
    this.stopping = true;
    this.started = false;
    while (this.timers.length > 0) {
      const t = this.timers.pop();
      if (t) clearInterval(t);
    }

    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightPromises.values()]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitTimeoutMs);
          timer.unref();
        }),
      ]);
    }
  }

  /** 检查是否达到当日 UTC 00:05 并在未落盘时触发 daily_snapshot */
  public async checkAndTriggerDailySnapshot(): Promise<TriggerJobResult | null> {
    const { utcDate, shouldTrigger } = isPastUtcDailySnapshotCutoff(this.nowFn());
    if (!shouldTrigger || this.lastDailySnapshotUtcDate === utcDate) {
      return null;
    }
    const res = await this.triggerJob('daily_snapshot');
    if (res.triggered && !res.error) {
      this.lastDailySnapshotUtcDate = utcDate;
    }
    return res;
  }

  /** 防重入触发单个同步任务（若正在执行则直接跳过并累加 skipCount） */
  public triggerJob(job: SyncJobName): Promise<TriggerJobResult> {
    const stat = this.metrics.get(job)!;

    if (this.stopping) {
      stat.skipCount += 1;
      return Promise.resolve({ job, triggered: false, reason: 'stopping' });
    }

    if (this.runningJobs.has(job)) {
      stat.skipCount += 1;
      return Promise.resolve({ job, triggered: false, reason: 'already_running' });
    }

    this.runningJobs.add(job);
    stat.running = true;
    stat.runCount += 1;
    const startedMs = this.nowFn();
    stat.lastStartedAt = new Date(startedMs).toISOString();

    const p = (async (): Promise<TriggerJobResult> => {
      try {
        const summary = await this.executeJobBody(job);
        const finishedMs = this.nowFn();
        stat.lastFinishedAt = new Date(finishedMs).toISOString();
        stat.lastDurationMs = Math.max(0, finishedMs - startedMs);
        stat.lastError = null;
        stat.lastSummary = summary;
        return { job, triggered: true, summary };
      } catch (err) {
        const finishedMs = this.nowFn();
        const message = err instanceof Error ? err.message : String(err);
        stat.failureCount += 1;
        stat.lastFinishedAt = new Date(finishedMs).toISOString();
        stat.lastDurationMs = Math.max(0, finishedMs - startedMs);
        stat.lastError = message.slice(0, 500);
        this.onLog('error', `调度任务执行失败: ${job}`, { error: message });
        return { job, triggered: true, error: message };
      } finally {
        this.runningJobs.delete(job);
        this.inFlightPromises.delete(job);
        stat.running = false;
      }
    })();

    this.inFlightPromises.set(job, p);
    return p;
  }

  public isRunning(): boolean {
    return this.started && !this.stopping;
  }

  public getStatus(): {
    running: boolean;
    activeJobs: SyncJobName[];
    lastDailySnapshotUtcDate: string | null;
    jobs: Record<SyncJobName, JobRunMetrics>;
  } {
    const jobsObj = {} as Record<SyncJobName, JobRunMetrics>;
    for (const [k, v] of this.metrics) {
      jobsObj[k] = { ...v };
    }
    return {
      running: this.started && !this.stopping,
      activeJobs: [...this.runningJobs],
      lastDailySnapshotUtcDate: this.lastDailySnapshotUtcDate,
      jobs: jobsObj,
    };
  }

  private async ensureMarketContextLoaded(): Promise<void> {
    if (this.markPricesByCoin.size > 0 && this.allMarketCtxByCoin.size > 0) return;
    const res = await syncFullPerpUniverse({
      hlClient: this.hlClient,
      pg: this.pg,
      network: this.config.network,
      topLimit: this.config.topCoinsLimit,
      concurrency: this.config.concurrency,
      onLog: this.onLog,
    });
    this.allMarketCtxByCoin = res.allMarketCtxByCoin;
    this.markPricesByCoin = res.markPricesByCoin;
  }

  private async executeJobBody(job: SyncJobName): Promise<Record<string, unknown>> {
    const override = this.jobOverrides[job];
    if (override) {
      return override();
    }

    const net = this.config.network;
    const conc = this.config.concurrency;

    if (job === 'universe_refresh') {
      const res = await syncFullPerpUniverse({
        hlClient: this.hlClient,
        pg: this.pg,
        network: net,
        topLimit: this.config.topCoinsLimit,
        concurrency: conc,
        onLog: this.onLog,
      });
      this.allMarketCtxByCoin = res.allMarketCtxByCoin;
      this.markPricesByCoin = res.markPricesByCoin;

      // 新上币自动热订阅、下架币自动退订
      if (this.wsDaemon) {
        const allActive = await listActiveSliceCoins(this.pg, net);
        this.wsDaemon.updateCoins(allActive.map((c) => c.coin));
      }

      return {
        totalActiveCoins: res.totalActiveCoins,
        nativeActiveCount: res.nativeActiveCount,
        hip3ActiveCount: res.hip3ActiveCount,
        dexCount: res.dexNames.length,
        delistedMarkedCount: res.delistedMarkedCount,
      };
    }

    if (job === 'candles_15m') {
      // 优先同步全部已覆盖或 P0 币种的 15m 增量 K 线（已追平币通过水位线仅补新收盘柱）
      const activeCoins = await listActiveSliceCoins(this.pg, net);
      const p0Coins = activeCoins.filter((c) => P0_PRIORITY_TIERS.includes(c.tier)).map((c) => c.coin);
      const p1SyncedRes = await this.pg.query<{ coin: string }>(
        `SELECT DISTINCT split_part(scope_key, ':', 1) AS coin
           FROM data_center.sync_watermarks
          WHERE task_type = 'hl_candles'
            AND network = $1
            AND scope_key LIKE '%:15m'
            AND status = 'ok'`,
        [net],
      );
      const activeSet = new Set(activeCoins.map((c) => c.coin));
      const targetCoins = [
        ...new Set([
          ...p0Coins,
          ...p1SyncedRes.rows.map((r) => r.coin).filter((c) => activeSet.has(c)),
        ]),
      ];

      const res = await syncCandlesForCoins({
        hlClient: this.hlClient,
        ch: this.ch,
        pg: this.pg,
        network: net,
        coins: targetCoins,
        intervals: ['15m'],
        concurrency: conc,
        onLog: this.onLog,
      });
      return { ...res, targetCoinsCount: targetCoins.length };
    }

    if (job === 'l1_funnel') {
      const res = await runL1CandidateFunnel({
        ch: this.ch,
        pg: this.pg,
        network: net,
        windowHours: 24,
        onLog: this.onLog,
      });
      return { ...res };
    }

    if (job === 'hourly_market') {
      // 1) 刷新全量宇宙与 WS 热订阅
      const uniRes = await this.executeJobBody('universe_refresh');
      // 2) Stage 4C 刷新候选活跃置顶
      const s4cRes = await this.executeJobBody('stage4c');
      // 3) 并发追平 P0 全部 + 已建水位 P1 币种的 1h/4h K 线与资金费
      const activeCoins = await listActiveSliceCoins(this.pg, net);
      const p0Coins = activeCoins.filter((c) => P0_PRIORITY_TIERS.includes(c.tier)).map((c) => c.coin);
      const [candlesRes, fundingRes] = await Promise.all([
        syncCandlesForCoins({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          coins: p0Coins,
          intervals: ['1h', '4h'],
          concurrency: conc,
          onLog: this.onLog,
        }),
        syncFundingRatesForCoins({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          coins: p0Coins,
          lookbackDays: 95,
          concurrency: conc,
          onLog: this.onLog,
        }),
      ]);
      return {
        universe: uniRes,
        stage4c: s4cRes,
        p0CoinsCount: p0Coins.length,
        candles1h4h: candlesRes,
        funding: fundingRes,
      };
    }

    if (job === 'p1_backfill') {
      // 查找尚未完成全量 3 周期 K 线或资金费历史回溯的活跃币种（按 P0 → P1 & 成交额降序取下一批）
      const pendingRes = await this.pg.query<{ coin: string }>(
        `SELECT u.coin
           FROM data_center.slice_universe_coins u
          WHERE u.network = $1
            AND u.is_active = TRUE
            AND u.is_delisted = FALSE
            AND (
              (SELECT COUNT(*) FROM data_center.sync_watermarks w
                WHERE w.network = $1
                  AND w.task_type = 'hl_candles'
                  AND w.scope_key IN (u.coin || ':15m', u.coin || ':1h', u.coin || ':4h')
                  AND w.status IN ('ok', 'degraded')) < 3
              OR NOT EXISTS (
                SELECT 1 FROM data_center.sync_watermarks w2
                 WHERE w2.network = $1
                   AND w2.task_type = 'hl_funding'
                   AND w2.scope_key = u.coin
                   AND w2.status IN ('ok', 'degraded')
              )
            )
          ORDER BY CASE u.tier
            WHEN 'core_anchor' THEN 1
            WHEN 'dynamic_top30' THEN 2
            WHEN 'whale_position_pinned' THEN 3
            WHEN 'candidate_backfill_pinned' THEN 4
            WHEN 'full_perp_native' THEN 5
            ELSE 6
          END, COALESCE(u.day_ntl_vlm, u.day_ntl_vlm_usd::double precision, 0) DESC
          LIMIT $2`,
        [net, this.config.p1BackfillBatchSize],
      );

      const batchCoins = pendingRes.rows.map((r) => r.coin);
      if (batchCoins.length === 0) {
        return { batchCoinsCount: 0, status: 'all_active_coins_covered' };
      }

      const [candlesRes, fundingRes] = await Promise.all([
        syncCandlesForCoins({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          coins: batchCoins,
          intervals: ['15m', '1h', '4h'],
          concurrency: conc,
          onLog: this.onLog,
        }),
        syncFundingRatesForCoins({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          coins: batchCoins,
          lookbackDays: 95,
          concurrency: conc,
          onLog: this.onLog,
        }),
      ]);

      return {
        batchCoinsCount: batchCoins.length,
        batchCoinsSample: batchCoins.slice(0, 8),
        candles: candlesRes,
        funding: fundingRes,
      };
    }

    if (job === 'trader_rolling') {
      await this.ensureMarketContextLoaded();

      // 1) 滚动 L2 轻检新候选
      const l2Res = await runL2CandidateScreening({
        hlClient: this.hlClient,
        ch: this.ch,
        pg: this.pg,
        network: net,
        maxCandidates: this.config.l2BatchLimit,
        minCandidates: Math.min(5, this.config.l2BatchLimit),
        targetPassedTotal: 1_000_000,
        concurrency: conc,
        abstractionCache: this.abstractionCache,
        markPricesByCoin: this.markPricesByCoin,
        onLog: this.onLog,
      });

      // 2) 对新通过 L2 的地址执行 90d 逆向深度回溯；若无新地址则对已回溯活跃池做增量追平
      const l2PassedRes = await this.pg.query<{ address: string }>(
        `SELECT address FROM radar.trader_candidates
          WHERE network = $1 AND backfill_status = 'l2_passed'
          ORDER BY priority_score DESC
          LIMIT $2`,
        [net, this.config.l3BatchLimit],
      );

      let l3Summary: Record<string, unknown>;
      if (l2PassedRes.rows.length > 0) {
        const res = await runL3TraderBackfillBatch({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          explicitAddresses: l2PassedRes.rows.map((r) => r.address),
          incrementalOnly: false,
          concurrency: conc,
          abstractionCache: this.abstractionCache,
          markPricesByCoin: this.markPricesByCoin,
          onLog: this.onLog,
        });
        l3Summary = { mode: 'full_90d', ...res };
      } else {
        // 按水位线最久未追平的已回溯地址做增量追平
        const incRes = await this.pg.query<{ address: string }>(
          `SELECT c.address
             FROM radar.trader_candidates c
             LEFT JOIN data_center.sync_watermarks w
               ON w.network = c.network AND w.task_type = 'hl_trader_fills' AND w.scope_key = c.address
            WHERE c.network = $1 AND c.backfill_status = 'backfilled'
            ORDER BY w.last_run_finished_at ASC NULLS FIRST
            LIMIT $2`,
          [net, this.config.l3BatchLimit],
        );
        const res = await runL3TraderBackfillBatch({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          explicitAddresses: incRes.rows.map((r) => r.address),
          incrementalOnly: true,
          concurrency: conc,
          abstractionCache: this.abstractionCache,
          markPricesByCoin: this.markPricesByCoin,
          onLog: this.onLog,
        });
        l3Summary = { mode: 'incremental', ...res };
      }

      // 3) 刷新最活跃候选的持仓与浮亏快照
      const snapRes = await this.executeJobBody('position_snapshots');

      return {
        l2: {
          checkedCount: l2Res.checkedCount,
          passedCount: l2Res.passedCount,
          prunedCount: l2Res.prunedCount,
        },
        l3: l3Summary,
        positionSnapshots: snapRes,
      };
    }

    if (job === 'intel_sync') {
      if (this.config.intelSyncMode === 'http') {
        const url = `${this.config.intelServiceUrl.replace(/\/+$/, '')}/v1/intel/sync`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'realtime', concurrency: conc }),
          signal: AbortSignal.timeout(45_000),
        });
        if (!res.ok) {
          throw new Error(`HTTP 情报同步失败 ${res.status}: ${(await res.text()).slice(0, 200)}`);
        }
        return { mode: 'http', result: (await res.json()) as Record<string, unknown> };
      }

      if (!this.chRo || !this.redis) {
        return { mode: 'inprocess', skipped: true, reason: 'missing_chRo_or_redis' };
      }

      const res = await runIntelParallelSync(
        {
          clickhouseRw: this.ch as unknown as ClickHouseClient,
          clickhouseRo: this.chRo,
          pg: this.pg as unknown as Pool,
          redis: this.redis,
          network: net,
        },
        { mode: 'realtime', concurrency: conc },
      );
      return { mode: 'inprocess', result: res as unknown as Record<string, unknown> };
    }

    if (job === 'daily_snapshot') {
      const utcDate = new Date(this.nowFn()).toISOString().slice(0, 10);
      const res = await recordCandidatePoolDailySnapshot(this.pg, net, utcDate);
      return { ...res };
    }

    if (job === 'candles') {
      const activeCoins = await listActiveSliceCoins(this.pg, net, P0_PRIORITY_TIERS);
      const res = await syncCandlesForCoins({
        hlClient: this.hlClient,
        ch: this.ch,
        pg: this.pg,
        network: net,
        coins: activeCoins.map((c) => c.coin),
        intervals: ['15m', '1h', '4h'],
        concurrency: conc,
        onLog: this.onLog,
      });
      return { ...res };
    }

    if (job === 'funding') {
      const activeCoins = await listActiveSliceCoins(this.pg, net, P0_PRIORITY_TIERS);
      const res = await syncFundingRatesForCoins({
        hlClient: this.hlClient,
        ch: this.ch,
        pg: this.pg,
        network: net,
        coins: activeCoins.map((c) => c.coin),
        lookbackDays: 95,
        concurrency: conc,
        onLog: this.onLog,
      });
      return { ...res };
    }

    if (job === 'l2') {
      await this.ensureMarketContextLoaded();
      const res = await runL2CandidateScreening({
        hlClient: this.hlClient,
        ch: this.ch,
        pg: this.pg,
        network: net,
        maxCandidates: this.config.l2BatchLimit,
        minCandidates: Math.min(5, this.config.l2BatchLimit),
        targetPassedTotal: 1_000_000,
        concurrency: conc,
        abstractionCache: this.abstractionCache,
        markPricesByCoin: this.markPricesByCoin,
        onLog: this.onLog,
      });
      return { ...res };
    }

    if (job === 'l3') {
      await this.ensureMarketContextLoaded();
      const res = await runL3TraderBackfillBatch({
        hlClient: this.hlClient,
        ch: this.ch,
        pg: this.pg,
        network: net,
        maxTraders: this.config.l3BatchLimit,
        concurrency: conc,
        abstractionCache: this.abstractionCache,
        markPricesByCoin: this.markPricesByCoin,
        onLog: this.onLog,
      });
      return { ...res };
    }

    if (job === 'stage4c') {
      await this.ensureMarketContextLoaded();
      const extraCoins = await findTopNonSlicePerpCoins({
        ch: this.ch,
        pg: this.pg,
        network: net,
        limit: this.config.stage4cLimit,
      });
      const coinNames = extraCoins.map((c) => c.coin);
      if (coinNames.length === 0) {
        return { pinnedCoinsCount: 0 };
      }
      await upsertPinnedUniverseCoins({
        pg: this.pg,
        network: net,
        coins: coinNames,
        tier: 'candidate_backfill_pinned',
        allMarketCtxByCoin: this.allMarketCtxByCoin,
      });
      const [candles, funding] = await Promise.all([
        syncCandlesForCoins({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          coins: coinNames,
          intervals: ['1h', '4h', '15m'],
          concurrency: conc,
          onLog: this.onLog,
        }),
        syncFundingRatesForCoins({
          hlClient: this.hlClient,
          ch: this.ch,
          pg: this.pg,
          network: net,
          coins: coinNames,
          lookbackDays: 95,
          concurrency: conc,
          onLog: this.onLog,
        }),
      ]);
      return { pinnedCoinsCount: coinNames.length, candles, funding };
    }

    if (job === 'position_snapshots') {
      await this.ensureMarketContextLoaded();
      const targetsRes = await this.pg.query<{ address: string }>(
        `SELECT c.address
           FROM radar.trader_candidates c
           LEFT JOIN data_center.sync_watermarks w
             ON w.network = c.network AND w.task_type = 'hl_position_snapshots' AND w.scope_key = c.address
          WHERE c.network = $1
            AND c.backfill_status IN ('backfilled', 'l2_passed')
          ORDER BY w.last_run_finished_at ASC NULLS FIRST, c.priority_score DESC
          LIMIT $2`,
        [net, this.config.snapshotBatchLimit],
      );
      const res = await syncPositionSnapshotsBatch({
        hlClient: this.hlClient,
        ch: this.ch,
        pg: this.pg,
        network: net,
        addresses: targetsRes.rows.map((r) => r.address),
        concurrency: conc,
        abstractionCache: this.abstractionCache,
        markPricesByCoin: this.markPricesByCoin,
        onLog: this.onLog,
      });
      return { targetCount: targetsRes.rows.length, ...res };
    }

    throw new Error(`未知同步任务: ${String(job)}`);
  }
}
