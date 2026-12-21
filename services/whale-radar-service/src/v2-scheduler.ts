import type { NetworkMode } from '@echelonfi/contracts';
import type { WhaleRadarRepository } from './repository.js';
import type { RadarClickHouseDataSource } from './v2-data-source.js';
import type {
  CandidateSelectionMode,
  KoiRadarV2Repository,
  RescoreQueueStats,
} from './v2-repository.js';
import { runRadarV2Rescore } from './v2-rescore-runner.js';

export interface RadarV2RescoreSchedulerOptions {
  network: NetworkMode;
  batchSize: number;
  pollIntervalMs: number;
  drainDelayMs: number;
  staleAfterHours: number;
  concurrency: number;
  enabled: boolean;
  chSource: RadarClickHouseDataSource;
  v2Repo: KoiRadarV2Repository;
  legacyRepo: WhaleRadarRepository;
  onProjected?: () => Promise<void> | void;
  logger?: {
    info?: (obj: Record<string, unknown>, msg: string) => void;
    warn?: (obj: Record<string, unknown>, msg: string) => void;
    error?: (obj: Record<string, unknown>, msg: string) => void;
  };
}

export interface RadarV2RescoreSchedulerStatus {
  enabled: boolean;
  started: boolean;
  running: boolean;
  totalRuns: number;
  totalEvaluated: number;
  totalQualifiedProjected: number;
  failureCount: number;
  lastMode: CandidateSelectionMode | 'idle' | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  queueStats: RescoreQueueStats | null;
}

/**
 * 锦鲤雷达 V2 常驻增量结算调度器：
 * 1. 防重入：单实例严格串行执行，避免与上一轮积压批处理并发重叠；
 * 2. 优先消费 backfilled + anti_cheat_status='pending' 新回溯队列（短间隔 drainDelayMs 连续排空）；
 * 3. 队列清空后自动转入 stale_refresh，低频滚动复算过期已入池/已回溯候选的浮亏与活跃度；
 * 4. 顺带将已在数据中心漏斗预筛淘汰的旧排行榜 legacy_unchecked 记录同步标为 eliminated。
 */
export class RadarV2RescoreScheduler {
  private readonly opts: RadarV2RescoreSchedulerOptions;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private stopping = false;
  private running = false;
  private inflight: Promise<void> | null = null;

  private totalRuns = 0;
  private totalEvaluated = 0;
  private totalQualifiedProjected = 0;
  private failureCount = 0;
  private lastMode: CandidateSelectionMode | 'idle' | null = null;
  private lastStartedAt: string | null = null;
  private lastFinishedAt: string | null = null;
  private lastDurationMs: number | null = null;
  private lastError: string | null = null;
  private queueStats: RescoreQueueStats | null = null;

  constructor(opts: RadarV2RescoreSchedulerOptions) {
    this.opts = opts;
  }

  start(): void {
    if (!this.opts.enabled || this.started) return;
    this.started = true;
    this.stopping = false;
    this.opts.logger?.info?.(
      {
        network: this.opts.network,
        batchSize: this.opts.batchSize,
        pollIntervalMs: this.opts.pollIntervalMs,
        drainDelayMs: this.opts.drainDelayMs,
        staleAfterHours: this.opts.staleAfterHours,
      },
      '锦鲤雷达 V2 常驻增量结算调度器已启动',
    );
    this.scheduleNext(1_500);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflight) {
      await this.inflight.catch(() => undefined);
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopping || !this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runTick();
    }, delayMs);
    this.timer.unref?.();
  }

  async runTick(): Promise<{ skipped: boolean; mode: CandidateSelectionMode | 'idle'; nextDelayMs: number }> {
    if (this.running || this.stopping) {
      return { skipped: true, mode: 'idle', nextDelayMs: this.opts.pollIntervalMs };
    }
    this.running = true;
    const t0 = Date.now();
    this.lastStartedAt = new Date(t0).toISOString();
    let mode: CandidateSelectionMode | 'idle' = 'idle';
    let nextDelayMs = this.opts.pollIntervalMs;

    const work = async () => {
      try {
        const beforeStats = await this.opts.v2Repo.getRescoreQueueStats(
          this.opts.network,
          this.opts.staleAfterHours,
        );
        this.queueStats = beforeStats;

        if (beforeStats.pendingCount > 0) {
          mode = 'pending_first';
        } else if (beforeStats.staleCount > 0) {
          mode = 'stale_refresh';
        } else {
          mode = 'idle';
        }

        if (mode !== 'idle') {
          const output = await runRadarV2Rescore(
            {
              chSource: this.opts.chSource,
              v2Repo: this.opts.v2Repo,
              legacyRepo: this.opts.legacyRepo,
            },
            {
              network: this.opts.network,
              selectionMode: mode,
              staleAfterHours: this.opts.staleAfterHours,
              limit: this.opts.batchSize,
              concurrency: this.opts.concurrency,
              projectToWhales: true,
              persistToCandidates: true,
            },
          );
          const legacySynced = await this.opts.v2Repo.syncPreFilteredLegacyWhales(this.opts.network);

          this.totalRuns += 1;
          this.totalEvaluated += output.summary.evaluatedCount;
          this.totalQualifiedProjected += output.projectedQualifiedCount;
          this.lastError = null;

          if (
            output.projectedQualifiedCount > 0 ||
            output.updatedExistingRejectedCount > 0 ||
            legacySynced > 0
          ) {
            await this.opts.onProjected?.();
          }

          const afterStats = await this.opts.v2Repo.getRescoreQueueStats(
            this.opts.network,
            this.opts.staleAfterHours,
          );
          this.queueStats = afterStats;
          nextDelayMs =
            afterStats.pendingCount > 0 ? this.opts.drainDelayMs : this.opts.pollIntervalMs;

          this.opts.logger?.info?.(
            {
              mode,
              evaluated: output.summary.evaluatedCount,
              passed: output.summary.passedAntiCheatCount,
              projected: output.projectedQualifiedCount,
              legacySynced,
              pendingLeft: afterStats.pendingCount,
              durationMs: Date.now() - t0,
            },
            '锦鲤雷达 V2 增量结算完成一轮',
          );
        }
      } catch (err) {
        this.failureCount += 1;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.opts.logger?.warn?.({ err: this.lastError, mode }, '锦鲤雷达 V2 增量结算本轮失败（将自动重试）');
        nextDelayMs = this.opts.pollIntervalMs;
      } finally {
        this.lastMode = mode;
        const finished = Date.now();
        this.lastFinishedAt = new Date(finished).toISOString();
        this.lastDurationMs = finished - t0;
        this.running = false;
        this.inflight = null;
      }
    };

    this.inflight = work();
    await this.inflight;
    this.scheduleNext(nextDelayMs);
    return { skipped: false, mode, nextDelayMs };
  }

  getStatus(): RadarV2RescoreSchedulerStatus {
    return {
      enabled: this.opts.enabled,
      started: this.started,
      running: this.running,
      totalRuns: this.totalRuns,
      totalEvaluated: this.totalEvaluated,
      totalQualifiedProjected: this.totalQualifiedProjected,
      failureCount: this.failureCount,
      lastMode: this.lastMode,
      lastStartedAt: this.lastStartedAt,
      lastFinishedAt: this.lastFinishedAt,
      lastDurationMs: this.lastDurationMs,
      lastError: this.lastError,
      queueStats: this.queueStats,
    };
  }
}
