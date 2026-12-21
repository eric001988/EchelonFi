export * from './asset-matcher.js';
export * from './classifier.js';
export * from './rss-parser.js';
export * from './sources.js';
export * from './worker-tasks.js';
export * from './worker-pool.js';
export * from './media-collector.js';
export * from './scheduler.js';

import {
  MediaIntelCollector,
  type MediaIntelCollectorDeps,
  type SyncAllParallelResult,
} from './media-collector.js';

export type IntelParallelSyncOptions = Parameters<MediaIntelCollector['syncAllParallel']>[0];

/**
 * 供外部服务或 CLI 调用的零副作用多线程并发情报采集函数
 * - 复用调用方传入的 clickhouseRw / clickhouseRo / pg / redis 连接
 * - 绝不启动 HTTP 监听端口，调用结束后自动释放内部创建的临时工作线程
 */
export async function runIntelParallelSync(
  deps: MediaIntelCollectorDeps,
  options?: IntelParallelSyncOptions,
): Promise<SyncAllParallelResult> {
  const collector = new MediaIntelCollector(deps);
  try {
    return await collector.syncAllParallel(options);
  } finally {
    await collector.close();
  }
}
