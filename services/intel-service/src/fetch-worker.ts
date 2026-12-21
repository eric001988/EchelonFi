import { parentPort, threadId, workerData } from 'node:worker_threads';
import {
  compileAssetAliasMatcher,
  type AssetAliasRecord,
  type CompiledAssetMatcher,
} from './asset-matcher.js';
import {
  createDefaultMatcher,
  executeIntelWorkerTask,
  type WorkerTaskOutput,
  type WorkerTaskPayload,
} from './worker-tasks.js';

export type MainToWorkerMessage =
  | { kind: 'run'; taskId: number; payload: WorkerTaskPayload }
  | { kind: 'update_aliases'; aliases: AssetAliasRecord[] };

export type WorkerToMainMessage =
  | { kind: 'result'; taskId: number; ok: true; output: WorkerTaskOutput }
  | { kind: 'result'; taskId: number; ok: false; error: string };

const initialData = (workerData ?? {}) as { aliases?: AssetAliasRecord[] };
let matcher: CompiledAssetMatcher = createDefaultMatcher(initialData.aliases);

if (!parentPort) {
  throw new Error('fetch-worker 只能在 node:worker_threads 工作线程内运行');
}

const port = parentPort;

port.on('message', (msg: MainToWorkerMessage) => {
  if (msg.kind === 'update_aliases') {
    matcher = compileAssetAliasMatcher(msg.aliases);
    return;
  }

  if (msg.kind === 'run') {
    void executeIntelWorkerTask(msg.payload, { matcher, workerThreadId: threadId })
      .then((output) => {
        const reply: WorkerToMainMessage = {
          kind: 'result',
          taskId: msg.taskId,
          ok: true,
          output,
        };
        port.postMessage(reply);
      })
      .catch((err) => {
        const reply: WorkerToMainMessage = {
          kind: 'result',
          taskId: msg.taskId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        port.postMessage(reply);
      });
  }
});
