import type { IntelCollector } from './collector.js';
import type { IntelConfig } from './config.js';
import type { MediaIntelCollector } from './media-collector.js';

export type IntelSchedulerJobName =
  | 'zh_flash'
  | 'global_rss'
  | 'exchange_announcements'
  | 'macro_indices'
  | 'alias_refresh'
  | 'market_snapshots';

export interface SchedulerJobMetrics {
  name: IntelSchedulerJobName;
  intervalMs: number;
  running: boolean;
  runCount: number;
  errorCount: number;
  lastStartedAt: string | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  lastSummary: Record<string, unknown> | null;
}

export interface IntelSchedulerState {
  started: boolean;
  startedAt: string | null;
  jobs: Record<IntelSchedulerJobName, SchedulerJobMetrics>;
}

export interface IntelSchedulerLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * 独立常驻 intel-service (4104) 持续调度器
 * - 中文快讯 (Odaily/PANews/WuBlockchain): 每 3m
 * - 全球英文 RSS (6 源): 每 5m
 * - Binance 公告 (仅不可变标题): 每 5m
 * - 宏观情绪 F&G: 每 15m
 * - 371+ 永续资产别名热同步: 每 30m
 * - 兼容保留行情快照轮询: 每 60s
 * 全部循环均配备独立防重入互斥锁与优雅停机清理
 */
export class IntelScheduler {
  private readonly config: IntelConfig;
  private readonly mediaCollector: MediaIntelCollector;
  private readonly snapshotCollector?: IntelCollector;
  private readonly logger: IntelSchedulerLogger;
  private readonly timers: Array<ReturnType<typeof setInterval>> = [];
  private readonly inflightPromises = new Map<IntelSchedulerJobName, Promise<unknown>>();
  private readonly metrics: Record<IntelSchedulerJobName, SchedulerJobMetrics>;
  private started = false;
  private stopped = false;
  private startedAt: string | null = null;

  constructor(params: {
    config: IntelConfig;
    mediaCollector: MediaIntelCollector;
    snapshotCollector?: IntelCollector;
    logger?: IntelSchedulerLogger;
  }) {
    this.config = params.config;
    this.mediaCollector = params.mediaCollector;
    this.snapshotCollector = params.snapshotCollector;
    this.logger = params.logger ?? {
      info: () => undefined,
      warn: (obj, msg) => console.warn(`[intel-scheduler] ${msg}`, obj),
    };

    const mk = (name: IntelSchedulerJobName, intervalMs: number): SchedulerJobMetrics => ({
      name,
      intervalMs,
      running: false,
      runCount: 0,
      errorCount: 0,
      lastStartedAt: null,
      lastSuccessAt: null,
      lastDurationMs: null,
      lastError: null,
      lastSummary: null,
    });

    this.metrics = {
      zh_flash: mk('zh_flash', this.config.zhFlashPollIntervalMs),
      global_rss: mk('global_rss', this.config.globalRssPollIntervalMs),
      exchange_announcements: mk('exchange_announcements', this.config.binancePollIntervalMs),
      macro_indices: mk('macro_indices', this.config.macroPollIntervalMs),
      alias_refresh: mk('alias_refresh', this.config.aliasRefreshIntervalMs),
      market_snapshots: mk('market_snapshots', this.config.pollIntervalMs),
    };
  }

  /** 启动持续调度循环（可选择是否立即执行首轮非阻塞预热） */
  start(options?: { runInitialCycle?: boolean }): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.startedAt = new Date().toISOString();

    const schedule = (name: IntelSchedulerJobName, intervalMs: number) => {
      const t = setInterval(() => {
        if (!this.stopped) {
          void this.triggerJob(name);
        }
      }, intervalMs);
      t.unref();
      this.timers.push(t);
    };

    if (this.config.enableSnapshotPolling && this.snapshotCollector) {
      schedule('market_snapshots', this.config.pollIntervalMs);
    }

    if (this.config.enableMediaPolling) {
      schedule('zh_flash', this.config.zhFlashPollIntervalMs);
      schedule('global_rss', this.config.globalRssPollIntervalMs);
      schedule('exchange_announcements', this.config.binancePollIntervalMs);
      schedule('macro_indices', this.config.macroPollIntervalMs);
      schedule('alias_refresh', this.config.aliasRefreshIntervalMs);
    }

    if (options?.runInitialCycle ?? true) {
      void this.runStartupWarmup();
    }
  }

  /** 防重入单作业执行：若该作业正在运行中直接返回 skipped，不重入 */
  async triggerJob(
    name: IntelSchedulerJobName,
  ): Promise<{ accepted: boolean; skipped?: boolean; summary?: Record<string, unknown>; error?: string }> {
    const m = this.metrics[name];
    if (m.running) {
      return { accepted: false, skipped: true };
    }

    m.running = true;
    m.runCount += 1;
    const t0 = Date.now();
    m.lastStartedAt = new Date(t0).toISOString();

    const taskPromise = (async () => {
      try {
        const summary = await this.executeJob(name);
        m.lastSuccessAt = new Date().toISOString();
        m.lastDurationMs = Date.now() - t0;
        m.lastError = null;
        m.lastSummary = summary;
        this.logger.info({ job: name, durationMs: m.lastDurationMs, ...summary }, `intel 作业完成: ${name}`);
        return { accepted: true, summary };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        m.errorCount += 1;
        m.lastDurationMs = Date.now() - t0;
        m.lastError = errMsg;
        this.logger.warn({ job: name, err: errMsg }, `intel 作业失败: ${name}`);
        return { accepted: true, error: errMsg };
      } finally {
        m.running = false;
        this.inflightPromises.delete(name);
      }
    })();

    this.inflightPromises.set(name, taskPromise);
    return taskPromise;
  }

  getState(): IntelSchedulerState {
    return {
      started: this.started,
      startedAt: this.startedAt,
      jobs: {
        zh_flash: { ...this.metrics.zh_flash },
        global_rss: { ...this.metrics.global_rss },
        exchange_announcements: { ...this.metrics.exchange_announcements },
        macro_indices: { ...this.metrics.macro_indices },
        alias_refresh: { ...this.metrics.alias_refresh },
        market_snapshots: { ...this.metrics.market_snapshots },
      },
    };
  }

  /** 优雅关停：清除所有定时器并等待当前在途作业完成（带超时保护） */
  async stop(graceTimeoutMs = 5_000): Promise<void> {
    this.stopped = true;
    this.started = false;
    while (this.timers.length > 0) {
      const t = this.timers.pop();
      if (t) clearInterval(t);
    }

    if (this.inflightPromises.size > 0) {
      const waitAll = Promise.allSettled([...this.inflightPromises.values()]);
      await Promise.race([
        waitAll,
        new Promise((resolve) => {
          const timer = setTimeout(resolve, graceTimeoutMs);
          timer.unref();
        }),
      ]);
    }
  }

  private async runStartupWarmup(): Promise<void> {
    // 先加载 371+ 宇宙资产别名表到全部工作线程，再并行执行首轮采集预热
    if (this.config.enableMediaPolling) {
      await this.triggerJob('alias_refresh');
      if (this.stopped) return;
      await Promise.allSettled([
        this.triggerJob('zh_flash'),
        this.triggerJob('global_rss'),
        this.triggerJob('exchange_announcements'),
        this.triggerJob('macro_indices'),
      ]);
    }
    if (!this.stopped && this.config.enableSnapshotPolling && this.snapshotCollector) {
      void this.triggerJob('market_snapshots');
    }
  }

  private async executeJob(name: IntelSchedulerJobName): Promise<Record<string, unknown>> {
    switch (name) {
      case 'alias_refresh': {
        const res = await this.mediaCollector.syncAssetAliasesFromUniverse();
        return { ...res };
      }
      case 'zh_flash': {
        const res = await this.mediaCollector.syncRssSources({ sourceCategory: 'zh_flash' });
        return {
          succeeded: res.succeededSources,
          failed: res.failedSources,
          fetched: res.totalFetched,
          inserted: res.totalInserted,
          assetEventsInserted: res.totalAssetEventsInserted,
        };
      }
      case 'global_rss': {
        const res = await this.mediaCollector.syncRssSources({ sourceCategory: 'global_media' });
        return {
          succeeded: res.succeededSources,
          failed: res.failedSources,
          fetched: res.totalFetched,
          inserted: res.totalInserted,
          assetEventsInserted: res.totalAssetEventsInserted,
        };
      }
      case 'exchange_announcements': {
        const res = await this.mediaCollector.syncBinanceCms({
          lookbackDays: 3,
          maxPagesPerCatalog: 2,
          isBackfill: false,
        });
        return {
          fetched: res.fetched,
          inserted: res.inserted,
          assetEventsInserted: res.assetEventsInserted,
          pagesFetched: res.pagesFetched,
          workerThreadIds: res.workerThreadIds,
        };
      }
      case 'macro_indices': {
        const res = await this.mediaCollector.syncFearAndGreed({
          limit: 7,
          isBackfill: false,
        });
        return { ...res };
      }
      case 'market_snapshots': {
        if (!this.snapshotCollector) {
          return { persistedCount: 0 };
        }
        const res = await this.snapshotCollector.collectAndPersist();
        return { persistedCount: res.persistedCount };
      }
    }
  }
}
