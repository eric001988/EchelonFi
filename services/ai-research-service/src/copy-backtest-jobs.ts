import { randomUUID } from 'node:crypto';
import type {
  CopyBacktestDecisionTrace,
  CopyBacktestLiveSummary,
  CopyBacktestOperation,
  CopyBacktestResponse,
} from './copy-preview-simulator.js';

export type CopyBacktestJobStage = 'queued' | 'ensure_data' | 'load_local' | 'decision' | 'finalize' | 'done';
export type CopyBacktestJobStatus = 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

/** 精简后的真实决策审计详情（去除体积庞大的特征快照，保留全部提示词与模型反馈） */
export interface CopyBacktestDecisionTraceView {
  signalKey: string;
  modelSource: CopyBacktestDecisionTrace['modelSource'];
  decisionTimeMs: number;
  latencyMs: number;
  decisionAction: CopyBacktestDecisionTrace['decisionAction'];
  allocatedRatio: number;
  followProbability: number | null;
  riskLevel: number;
  marketRegime: string | null;
  promptInput: string;
  modelFeedback: Record<string, unknown>;
  summaryText: string;
  decisionEngineMode?: 'basic' | 'skill';
  assemblerVersion?: string;
  questionsSchemaVersion?: string;
  matchedSkillIds?: string[];
  skillVersions?: string[];
  promptHash?: string;
  isBoosted?: boolean;
  decisionBasis?: string;
  rawExpectedMultiplier?: number | null;
  questionsJson?: string;
  rawResponseJson?: string;
  errorMessage?: string;
  hardVetoReasons?: string[];
}

/** 推送给前端的轻量交易记录（完整提示词/模型反馈通过详情接口按需获取） */
export interface CopyBacktestLiveOperation {
  id: number;
  timeMs: number;
  whaleAddress: string;
  coin: string;
  action: CopyBacktestOperation['action'];
  side: CopyBacktestOperation['side'];
  execPx: number;
  notionalUsdc: number;
  marginUsdc: number;
  allocatedRatio: number;
  realizedPnlUsdc: number | null;
  equityAfterUsdc: number;
  reason: string;
  decision: {
    modelSource: string;
    decisionAction: string;
    allocatedRatio: number;
    followProbability: number | null;
    summaryText: string;
    latencyMs: number;
    hasDetail: boolean;
  } | null;
}

export interface CopyBacktestJobProgress {
  stage: CopyBacktestJobStage;
  stageLabel: string;
  processedEvents: number;
  totalEvents: number;
  modelCalls: number;
  cacheHits: number;
  startedAtMs: number;
  updatedAtMs: number;
}

export interface CopyBacktestJobHandle {
  signal: AbortSignal;
  waitIfPaused: () => Promise<void>;
  setStage: (stage: CopyBacktestJobStage, label: string) => void;
  updateProgress: (patch: Partial<Pick<CopyBacktestJobProgress, 'processedEvents' | 'totalEvents' | 'modelCalls' | 'cacheHits'>>) => void;
  updateLiveSummary: (summary: CopyBacktestLiveSummary) => void;
  pushOperations: (ops: CopyBacktestOperation[]) => void;
}

interface JobRecord {
  id: string;
  status: CopyBacktestJobStatus;
  progress: CopyBacktestJobProgress;
  liveSummary: CopyBacktestLiveSummary | null;
  operations: CopyBacktestLiveOperation[];
  traceByOpId: Map<number, CopyBacktestDecisionTrace>;
  result: CopyBacktestResponse | null;
  error: string | null;
  controller: AbortController;
  pausedAtMs: number | null;
  totalPausedMs: number;
  pauseWaiters: Array<() => void>;
  finishedAtMs: number | null;
}

function toDecisionTraceView(trace: CopyBacktestDecisionTrace): CopyBacktestDecisionTraceView {
  const { features: _features, richFeatures: _richFeatures, ...rest } = trace;
  return rest;
}

function wakePauseWaiters(job: JobRecord): void {
  if (job.pauseWaiters.length === 0) return;
  const waiters = job.pauseWaiters.splice(0, job.pauseWaiters.length);
  for (const resolve of waiters) resolve();
}

export function toLiveOperation(op: CopyBacktestOperation): CopyBacktestLiveOperation {
  const t = op.decisionTrace;
  return {
    id: op.id,
    timeMs: op.timeMs,
    whaleAddress: op.whaleAddress,
    coin: op.coin,
    action: op.action,
    side: op.side,
    execPx: op.execPx,
    notionalUsdc: op.notionalUsdc,
    marginUsdc: op.marginUsdc,
    allocatedRatio: op.allocatedRatio,
    realizedPnlUsdc: op.realizedPnlUsdc,
    equityAfterUsdc: op.equityAfterUsdc,
    reason: op.reason,
    decision: t
      ? {
          modelSource: t.modelSource,
          decisionAction: t.decisionAction,
          allocatedRatio: t.allocatedRatio,
          followProbability: t.followProbability ?? null,
          summaryText: t.summaryText,
          latencyMs: t.latencyMs,
          hasDetail: true,
        }
      : null,
  };
}

/**
 * 回测任务管理器（进程内）：异步执行、进度与逐笔交易记录推送、取消。
 * 最多保留 maxJobs 个任务，结束的任务 ttlMs 后清理。
 */
export class CopyBacktestJobManager {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly maxJobs: number;
  private readonly ttlMs: number;

  constructor(options: { maxJobs?: number; ttlMs?: number } = {}) {
    this.maxJobs = options.maxJobs ?? 20;
    this.ttlMs = options.ttlMs ?? 30 * 60 * 1000;
  }

  create(
    runner: (handle: CopyBacktestJobHandle) => Promise<CopyBacktestResponse>,
    errorFormatter: (err: unknown) => string = (err) => (err instanceof Error ? err.message : String(err)),
  ): string {
    this.cleanup();
    const id = randomUUID();
    const now = Date.now();
    const controller = new AbortController();
    const job: JobRecord = {
      id,
      status: 'running',
      progress: {
        stage: 'queued',
        stageLabel: '排队中',
        processedEvents: 0,
        totalEvents: 0,
        modelCalls: 0,
        cacheHits: 0,
        startedAtMs: now,
        updatedAtMs: now,
      },
      liveSummary: null,
      operations: [],
      traceByOpId: new Map(),
      result: null,
      error: null,
      controller,
      pausedAtMs: null,
      totalPausedMs: 0,
      pauseWaiters: [],
      finishedAtMs: null,
    };
    this.jobs.set(id, job);

    const handle: CopyBacktestJobHandle = {
      signal: controller.signal,
      waitIfPaused: () => {
        if (controller.signal.aborted || job.status !== 'paused') return Promise.resolve();
        return new Promise<void>((resolve) => {
          job.pauseWaiters.push(resolve);
        });
      },
      setStage: (stage, label) => {
        job.progress.stage = stage;
        job.progress.stageLabel = label;
        job.progress.updatedAtMs = Date.now();
      },
      updateProgress: (patch) => {
        Object.assign(job.progress, patch);
        job.progress.updatedAtMs = Date.now();
      },
      updateLiveSummary: (summary) => {
        job.liveSummary = summary;
        job.progress.updatedAtMs = Date.now();
      },
      pushOperations: (ops) => {
        for (const op of ops) {
          job.operations.push(toLiveOperation(op));
          if (op.decisionTrace) {
            job.traceByOpId.set(op.id, op.decisionTrace);
          }
        }
        job.progress.updatedAtMs = Date.now();
      },
    };

    void runner(handle)
      .then((result) => {
        if (controller.signal.aborted || job.status === 'cancelled') return;
        if (job.pausedAtMs !== null) {
          job.totalPausedMs += Date.now() - job.pausedAtMs;
          job.pausedAtMs = null;
        }
        job.result = result;
        job.status = 'completed';
        job.progress.stage = 'done';
        job.progress.stageLabel = '完成';
      })
      .catch((err: unknown) => {
        if (job.pausedAtMs !== null) {
          job.totalPausedMs += Date.now() - job.pausedAtMs;
          job.pausedAtMs = null;
        }
        if (controller.signal.aborted || job.status === 'cancelled') {
          job.status = 'cancelled';
          job.progress.stageLabel = '已取消';
        } else {
          job.status = 'failed';
          job.error = errorFormatter(err);
          job.progress.stageLabel = '失败';
        }
      })
      .finally(() => {
        wakePauseWaiters(job);
        job.finishedAtMs = Date.now();
        job.progress.updatedAtMs = job.finishedAtMs;
      });

    return id;
  }

  get(id: string, sinceOp = 0) {
    const job = this.jobs.get(id);
    if (!job) return null;
    const from = Math.max(0, Math.min(job.operations.length, Math.floor(sinceOp)));
    const effectiveNow =
      job.status === 'paused' ? (job.pausedAtMs ?? Date.now()) : (job.finishedAtMs ?? Date.now());
    const elapsedMs = Math.max(0, effectiveNow - job.progress.startedAtMs - job.totalPausedMs);
    return {
      jobId: job.id,
      status: job.status,
      progress: { ...job.progress, elapsedMs },
      liveSummary: job.liveSummary,
      operations: job.operations.slice(from),
      operationsTotal: job.operations.length,
      result: job.status === 'completed' ? job.result : null,
      error: job.error,
    };
  }

  has(id: string): boolean {
    return this.jobs.has(id);
  }

  getStatus(id: string): CopyBacktestJobStatus | null {
    return this.jobs.get(id)?.status ?? null;
  }

  pause(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return false;
    job.status = 'paused';
    job.pausedAtMs = Date.now();
    job.progress.updatedAtMs = job.pausedAtMs;
    return true;
  }

  resume(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'paused') return false;
    const now = Date.now();
    job.totalPausedMs += now - (job.pausedAtMs ?? now);
    job.pausedAtMs = null;
    job.status = 'running';
    job.progress.updatedAtMs = now;
    wakePauseWaiters(job);
    return true;
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || (job.status !== 'running' && job.status !== 'paused')) return false;
    if (job.pausedAtMs !== null) {
      job.totalPausedMs += Date.now() - job.pausedAtMs;
      job.pausedAtMs = null;
    }
    job.status = 'cancelled';
    job.progress.stageLabel = '已取消';
    job.controller.abort();
    wakePauseWaiters(job);
    return true;
  }

  getOperationTrace(id: string, opId: number): CopyBacktestDecisionTraceView | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    const trace =
      job.traceByOpId.get(opId) ??
      job.result?.operations.find((op) => op.id === opId)?.decisionTrace ??
      null;
    return trace ? toDecisionTraceView(trace) : null;
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (job.finishedAtMs !== null && now - job.finishedAtMs > this.ttlMs) this.jobs.delete(id);
    }
    if (this.jobs.size >= this.maxJobs) {
      const finished = [...this.jobs.values()]
        .filter((j) => j.finishedAtMs !== null)
        .sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
      while (this.jobs.size >= this.maxJobs && finished.length > 0) {
        this.jobs.delete(finished.shift()!.id);
      }
    }
  }
}
