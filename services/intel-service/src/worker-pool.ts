import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  compileAssetAliasMatcher,
  type AssetAliasRecord,
  type CompiledAssetMatcher,
} from './asset-matcher.js';
import type { FetchLike } from './sources.js';
import type { MainToWorkerMessage, WorkerToMainMessage } from './fetch-worker.js';
import {
  createDefaultMatcher,
  executeIntelWorkerTask,
  type WorkerTaskOutput,
  type WorkerTaskPayload,
} from './worker-tasks.js';

export const DEFAULT_INTEL_WORKER_THREADS = 4;

export interface IntelWorkerPoolOptions {
  /** 工作线程数，默认 4（可通过 INTEL_WORKER_THREADS 配置） */
  size?: number;
  /** 设为 false 时启用主线程直跑降级模式（供快速单测与 mockFetch 使用） */
  useWorkerThreads?: boolean;
  /** 初始资产别名表（支持 371+ 全量原生 + HIP-3 宇宙） */
  aliases?: readonly AssetAliasRecord[];
  /** 仅直跑模式下可注入自定义 fetch（工作线程内使用原生 fetch） */
  fetchFn?: FetchLike;
  /** 单任务超时毫秒（默认 45_000） */
  taskTimeoutMs?: number;
}

export interface IntelWorkerPoolStats {
  mode: 'worker_threads' | 'direct';
  poolSize: number;
  activeWorkers: number;
  busyWorkers: number;
  queuedTasks: number;
  completedTasks: number;
  failedTasks: number;
  restartedWorkers: number;
  aliasCount: number;
  threadIds: number[];
}

interface PendingTask {
  taskId: number;
  payload: WorkerTaskPayload;
  resolve: (output: WorkerTaskOutput) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTask: PendingTask | null;
}

function resolveWorkerScript(): { scriptPath: string; execArgv?: string[] } {
  const selfFile = fileURLToPath(import.meta.url);
  if (selfFile.endsWith('.js')) {
    return { scriptPath: path.join(path.dirname(selfFile), 'fetch-worker.js') };
  }
  // 在 tsx 直跑 src/*.ts 场景下：优先复用同包已构建的 dist/fetch-worker.js（启动极快），否则走 tsx loader
  const distWorker = path.resolve(path.dirname(selfFile), '../dist/fetch-worker.js');
  if (fs.existsSync(distWorker)) {
    return { scriptPath: distWorker };
  }
  return {
    scriptPath: path.join(path.dirname(selfFile), 'fetch-worker.ts'),
    execArgv: ['--import', 'tsx'],
  };
}

/**
 * 基于 node:worker_threads 的多线程情报采集与分类工作池
 * - 兼容生产 dist/ 与 tsx 源码运行
 * - 支持热更新 371+ 资产别名表、崩溃自动拉起与优雅 terminate
 * - 保留 direct 直跑降级模式，便于单测注入 mockFetch
 */
export class IntelWorkerPool {
  private readonly mode: 'worker_threads' | 'direct';
  private readonly poolSize: number;
  private readonly taskTimeoutMs: number;
  private readonly fetchFn?: FetchLike;
  private aliases: AssetAliasRecord[];
  private directMatcher: CompiledAssetMatcher;

  private readonly slots: WorkerSlot[] = [];
  private readonly queue: PendingTask[] = [];
  private nextTaskId = 1;
  private completedTasks = 0;
  private failedTasks = 0;
  private restartedWorkers = 0;
  private directBusy = 0;
  private closed = false;

  constructor(options: IntelWorkerPoolOptions = {}) {
    this.poolSize = Math.max(
      1,
      Math.min(16, Math.trunc(options.size ?? DEFAULT_INTEL_WORKER_THREADS) || 1),
    );
    this.mode = options.useWorkerThreads === false || Boolean(options.fetchFn)
      ? 'direct'
      : 'worker_threads';
    this.taskTimeoutMs = Math.max(1_000, options.taskTimeoutMs ?? 45_000);
    this.fetchFn = options.fetchFn;
    this.aliases = [...(options.aliases ?? [])];
    this.directMatcher = createDefaultMatcher(this.aliases);

    if (this.mode === 'worker_threads') {
      for (let i = 0; i < this.poolSize; i += 1) {
        this.spawnSlot();
      }
    }
  }

  /** 热更新全部工作线程中的 371+ 资产别名词典（零重启） */
  updateAliases(aliases: readonly AssetAliasRecord[]): void {
    this.aliases = [...aliases];
    this.directMatcher = compileAssetAliasMatcher(this.aliases);
    if (this.mode === 'worker_threads') {
      const msg: MainToWorkerMessage = { kind: 'update_aliases', aliases: this.aliases };
      for (const slot of this.slots) {
        slot.worker.postMessage(msg);
      }
    }
  }

  /** 向多线程池提交单条采集/分类任务 */
  async runTask<T extends WorkerTaskOutput>(payload: WorkerTaskPayload): Promise<T> {
    if (this.closed) {
      throw new Error('IntelWorkerPool 已关闭，拒绝新任务');
    }

    if (this.mode === 'direct') {
      this.directBusy += 1;
      try {
        const output = await executeIntelWorkerTask(payload, {
          matcher: this.directMatcher,
          workerThreadId: 0,
          fetchFn: this.fetchFn,
        });
        this.completedTasks += 1;
        return output as T;
      } catch (err) {
        this.failedTasks += 1;
        throw err;
      } finally {
        this.directBusy -= 1;
      }
    }

    return new Promise<T>((resolve, reject) => {
      const taskId = this.nextTaskId;
      this.nextTaskId += 1;

      const timer = setTimeout(() => {
        this.handleTaskTimeout(taskId);
      }, this.taskTimeoutMs);
      timer.unref();

      const pending: PendingTask = {
        taskId,
        payload,
        resolve: resolve as (output: WorkerTaskOutput) => void,
        reject,
        timer,
      };
      this.queue.push(pending);
      this.dispatchNext();
    });
  }

  /** 批量并发派发多个任务到线程池（隔离单任务异常） */
  async runBatch<T extends WorkerTaskOutput>(
    payloads: readonly WorkerTaskPayload[],
  ): Promise<Array<PromiseSettledResult<T>>> {
    return Promise.allSettled(payloads.map((p) => this.runTask<T>(p)));
  }

  getStats(): IntelWorkerPoolStats {
    return {
      mode: this.mode,
      poolSize: this.poolSize,
      activeWorkers: this.mode === 'worker_threads' ? this.slots.length : 0,
      busyWorkers:
        this.mode === 'worker_threads'
          ? this.slots.filter((s) => s.busy).length
          : this.directBusy,
      queuedTasks: this.queue.length,
      completedTasks: this.completedTasks,
      failedTasks: this.failedTasks,
      restartedWorkers: this.restartedWorkers,
      aliasCount: this.directMatcher.aliasCount,
      threadIds: this.slots.map((s) => s.worker.threadId),
    };
  }

  /** 优雅终止全部工作线程并释放资源 */
  async terminate(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      clearTimeout(item.timer);
      item.reject(new Error('IntelWorkerPool 正在关闭'));
    }

    const closingSlots = this.slots.splice(0, this.slots.length);
    await Promise.allSettled(
      closingSlots.map(async (slot) => {
        if (slot.currentTask) {
          clearTimeout(slot.currentTask.timer);
          slot.currentTask.reject(new Error('IntelWorkerPool 正在关闭'));
          slot.currentTask = null;
        }
        await slot.worker.terminate();
      }),
    );
  }

  private spawnSlot(): WorkerSlot {
    const { scriptPath, execArgv } = resolveWorkerScript();
    const worker = new Worker(scriptPath, {
      workerData: { aliases: this.aliases },
      ...(execArgv ? { execArgv } : {}),
    });

    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentTask: null,
    };

    worker.on('message', (msg: WorkerToMainMessage) => {
      if (msg.kind !== 'result') return;
      const task = slot.currentTask;
      if (!task || task.taskId !== msg.taskId) return;

      clearTimeout(task.timer);
      slot.currentTask = null;
      slot.busy = false;

      if (msg.ok) {
        this.completedTasks += 1;
        task.resolve(msg.output);
      } else {
        this.failedTasks += 1;
        task.reject(new Error(msg.error));
      }
      this.dispatchNext();
    });

    const handleCrash = (reason: string) => {
      const idx = this.slots.indexOf(slot);
      if (idx >= 0) {
        this.slots.splice(idx, 1);
      }
      if (slot.currentTask) {
        clearTimeout(slot.currentTask.timer);
        this.failedTasks += 1;
        slot.currentTask.reject(new Error(reason));
        slot.currentTask = null;
      }
      if (!this.closed) {
        this.restartedWorkers += 1;
        this.spawnSlot();
        this.dispatchNext();
      }
    };

    worker.on('error', (err) => {
      handleCrash(`Worker 线程异常: ${err.message}`);
    });

    worker.on('exit', (code) => {
      if (!this.closed && code !== 0) {
        handleCrash(`Worker 线程意外退出 (code=${code})`);
      }
    });

    this.slots.push(slot);
    return slot;
  }

  private dispatchNext(): void {
    if (this.closed || this.queue.length === 0) return;
    for (const slot of this.slots) {
      if (this.queue.length === 0) break;
      if (slot.busy) continue;

      const task = this.queue.shift()!;
      slot.busy = true;
      slot.currentTask = task;

      const msg: MainToWorkerMessage = {
        kind: 'run',
        taskId: task.taskId,
        payload: task.payload,
      };
      slot.worker.postMessage(msg);
    }
  }

  private handleTaskTimeout(taskId: number): void {
    const queuedIdx = this.queue.findIndex((t) => t.taskId === taskId);
    if (queuedIdx >= 0) {
      const [task] = this.queue.splice(queuedIdx, 1);
      if (task) {
        this.failedTasks += 1;
        task.reject(new Error(`IntelWorkerPool 排队超时 (${this.taskTimeoutMs}ms)`));
      }
      return;
    }

    const slot = this.slots.find((s) => s.currentTask?.taskId === taskId);
    if (slot && slot.currentTask) {
      const task = slot.currentTask;
      slot.currentTask = null;
      slot.busy = false;
      this.failedTasks += 1;
      task.reject(new Error(`Worker 任务执行超时 (${this.taskTimeoutMs}ms)`));
      void slot.worker.terminate();
    }
  }
}
