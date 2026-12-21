import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import {
  checkClickHouseHealth,
  checkPgHealth,
  checkRedisHealth,
  createClickHouseClient,
  createPgPool,
  createRedisClient,
  createServiceApp,
  loadEnvFile,
} from '@echelonfi/service-kit';
import { loadDataCenterConfig, type DataCenterServiceConfig } from './config.js';
import { registerDataCenterRoutes } from './routes.js';
import { DataCenterScheduler } from './scheduler.js';
import { HlRestClient, HlTokenBucketRateLimiter } from './sync/rate-limiter.js';
import { UserAbstractionCache } from './sync/snapshot-syncer.js';
import { listActiveSliceCoins } from './sync/universe-syncer.js';
import { HlWsTradesDaemon } from './sync/ws-trades-daemon.js';

export interface DataCenterRuntime {
  app: FastifyInstance;
  config: DataCenterServiceConfig;
  rateLimiter: HlTokenBucketRateLimiter;
  scheduler: DataCenterScheduler;
  wsDaemon: HlWsTradesDaemon;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

/** 构造完整 data-center-service (4108) 实例（支持集成测试零副作用创建与优雅关停） */
export async function createDataCenterRuntime(
  overrideConfig?: Partial<DataCenterServiceConfig>,
): Promise<DataCenterRuntime> {
  loadEnvFile();
  const config: DataCenterServiceConfig = {
    ...loadDataCenterConfig(),
    ...overrideConfig,
  };

  const pg = createPgPool({ max: Math.max(10, config.concurrency + 4) });
  const chRw = createClickHouseClient({ mode: 'rw', requestTimeoutMs: 60_000 });
  const chRo = createClickHouseClient({ mode: 'ro', requestTimeoutMs: 30_000 });
  const redis = createRedisClient();

  let wsDaemonRef: HlWsTradesDaemon | null = null;
  let schedulerRef: DataCenterScheduler | null = null;

  const app = await createServiceApp({
    serviceName: 'data-center-service',
    version: '0.0.1',
    network: config.network,
    healthCheck: async () => {
      const [postgres, clickhouse, redisHealth] = await Promise.all([
        checkPgHealth(pg),
        checkClickHouseHealth(chRw),
        checkRedisHealth(redis),
      ]);
      const wsState = wsDaemonRef?.getState();
      return {
        postgres,
        clickhouse,
        redis: redisHealth,
        wsTradesDaemon: {
          status: !config.enableWsDaemon
            ? 'up'
            : wsState?.connected
              ? 'up'
              : 'degraded',
          ...(wsState
            ? {
                detail: `shards=${wsState.connectedShards}/${wsState.totalShards} coins=${wsState.subscribedCoinsCount}`,
              }
            : {}),
        },
        scheduler: {
          status: !config.enableScheduler || schedulerRef?.isRunning() ? 'up' : 'degraded',
        },
      };
    },
  });

  const logHook = (
    level: 'info' | 'warn' | 'error',
    message: string,
    meta?: Record<string, unknown>,
  ): void => {
    if (level === 'error') {
      app.log.error(meta ?? {}, message);
    } else if (level === 'warn') {
      app.log.warn(meta ?? {}, message);
    } else {
      app.log.info(meta ?? {}, message);
    }
  };

  const rateLimiter = new HlTokenBucketRateLimiter({
    requestsPerMinute: config.rpm,
    minRequestsPerMinute: config.minRpm,
    burstCapacity: config.burstCapacity,
    maxConcurrency: config.concurrency,
    onLog: logHook,
  });

  const hlClient = new HlRestClient({
    network: config.network,
    rateLimiter,
    onLog: logHook,
  });

  const wsDaemon = new HlWsTradesDaemon({
    ch: chRw,
    network: config.network,
    maxCoinsPerShard: config.wsMaxCoinsPerShard,
    onLog: logHook,
  });
  wsDaemonRef = wsDaemon;

  const scheduler = new DataCenterScheduler({
    config,
    pg,
    ch: chRw,
    chRo,
    redis,
    hlClient,
    wsDaemon,
    abstractionCache: new UserAbstractionCache(),
    onLog: logHook,
  });
  schedulerRef = scheduler;

  registerDataCenterRoutes(app, {
    config,
    pg,
    ch: chRw,
    rateLimiter,
    scheduler,
    wsDaemon,
    hlClient,
  });

  let started = false;
  let stopped = false;

  const start = async (): Promise<void> => {
    if (started) return;
    started = true;
    stopped = false;

    if (config.enableWsDaemon) {
      let coins: string[] = ['BTC', 'ETH', 'SOL'];
      try {
        const active = await listActiveSliceCoins(pg, config.network);
        if (active.length > 0) {
          coins = active.map((c) => c.coin);
        }
      } catch (err) {
        logHook('warn', '读取初始切片币种失败，回退默认 BTC/ETH/SOL 启动 WS 分片守护', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      wsDaemon.start(coins);
    }

    if (config.enableScheduler) {
      scheduler.start();
    }

    await app.listen({
      port: config.port,
      host: config.host,
    });

    app.log.info(
      {
        port: config.port,
        host: config.host,
        network: config.network,
        concurrency: config.concurrency,
        rpm: config.rpm,
        wsShards: wsDaemon.getState().totalShards,
        wsCoins: wsDaemon.getState().subscribedCoinsCount,
        intelSyncMode: config.intelSyncMode,
      },
      'data-center-service 启动成功',
    );
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await scheduler.stop();
    await wsDaemon.stop();
    await app.close();
    await Promise.allSettled([pg.end(), chRw.close(), chRo.close(), redis.quit()]);
  };

  return { app, config, rateLimiter, scheduler, wsDaemon, start, stop };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectEntry()) {
  createDataCenterRuntime()
    .then(async (runtime) => {
      await runtime.start();

      let shuttingDown = false;
      const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) return;
        shuttingDown = true;
        runtime.app.log.info({ signal }, '收到退出信号，开始优雅关闭 data-center-service');
        try {
          await runtime.stop();
          process.exit(0);
        } catch (err) {
          runtime.app.log.error(
            { error: err instanceof Error ? err.message : String(err) },
            'data-center-service 优雅关闭异常',
          );
          process.exit(1);
        }
      };

      process.on('SIGINT', () => void shutdown('SIGINT'));
      process.on('SIGTERM', () => void shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error(
        'data-center-service 启动失败:',
        err instanceof Error ? err.message : String(err),
      );
      process.exit(1);
    });
}
