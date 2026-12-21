import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkClickHouseHealth,
  checkPgHealth,
  checkRedisHealth,
  createClickHouseClient,
  createPgPool,
  createRedisClient,
  createServiceApp,
} from '@echelonfi/service-kit';
import { IntelCollector } from './collector.js';
import { loadIntelConfig } from './config.js';
import { MediaIntelCollector } from './media-collector.js';
import { registerIntelRoutes } from './routes.js';
import { IntelScheduler } from './scheduler.js';
import { IntelWorkerPool } from './worker-pool.js';

export * from './exports.js';

async function main() {
  const config = loadIntelConfig();
  const clickhouseRw = createClickHouseClient({ mode: 'rw' });
  const clickhouseRo = createClickHouseClient({ mode: 'ro' });
  const pg = createPgPool();
  const redis = createRedisClient();

  const workerPool = new IntelWorkerPool({
    size: config.workerThreads,
    useWorkerThreads: config.useWorkerThreads,
  });

  const mediaCollector = new MediaIntelCollector({
    clickhouseRw,
    clickhouseRo,
    pg,
    redis,
    network: config.pollNetwork,
    workerPool,
  });
  const collector = new IntelCollector(clickhouseRw, redis, config, mediaCollector);
  const scheduler = new IntelScheduler({
    config,
    mediaCollector,
    snapshotCollector: collector,
  });

  const app = await createServiceApp({
    serviceName: 'intel-service',
    version: '0.0.2',
    network: config.network,
    healthCheck: async () => {
      const [chHealth, pgHealth, redisHealth] = await Promise.all([
        checkClickHouseHealth(clickhouseRw),
        checkPgHealth(pg),
        checkRedisHealth(redis),
      ]);
      const poolStats = workerPool.getStats();
      const schedState = scheduler.getState();
      return {
        clickhouse: chHealth,
        postgres: pgHealth,
        redis: redisHealth,
        workerPool: {
          status:
            poolStats.mode === 'direct' || poolStats.activeWorkers > 0 ? 'up' : 'down',
          detail: `mode=${poolStats.mode} active=${poolStats.activeWorkers}/${poolStats.poolSize} completed=${poolStats.completedTasks} aliases=${poolStats.aliasCount}`,
        },
        scheduler: {
          status: schedState.started ? 'up' : 'down',
          detail: `zh_flash=${schedState.jobs.zh_flash.runCount} global_rss=${schedState.jobs.global_rss.runCount} binance=${schedState.jobs.exchange_announcements.runCount} macro=${schedState.jobs.macro_indices.runCount}`,
        },
      };
    },
  });

  registerIntelRoutes({ app, config, collector, mediaCollector, scheduler });

  scheduler.start({ runInitialCycle: true });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, '正在优雅关闭 intel-service (4104)...');
    await scheduler.stop(5_000);
    await workerPool.terminate();
    await app.close();
    await Promise.allSettled([clickhouseRw.close(), clickhouseRo.close(), pg.end(), redis.quit()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    {
      port: config.port,
      pollNetwork: config.pollNetwork,
      workerThreads: config.workerThreads,
      useWorkerThreads: config.useWorkerThreads,
      zhFlashPollIntervalMs: config.zhFlashPollIntervalMs,
      globalRssPollIntervalMs: config.globalRssPollIntervalMs,
      binancePollIntervalMs: config.binancePollIntervalMs,
      macroPollIntervalMs: config.macroPollIntervalMs,
    },
    'intel-service 多线程常驻消息采集微服务已启动',
  );
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntry()) {
  main().catch((err) => {
    console.error('intel-service 启动失败:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
