import {
  RedisStreamClient,
  checkClickHouseHealth,
  checkRedisHealth,
  createClickHouseClient,
  createRedisClient,
  createServiceApp,
  loadEnvFile,
} from '@echelonfi/service-kit';
import { loadIngestConfig } from './config.js';
import {
  ClickHouseMarketFillWriter,
  ClickHouseTradeSliceWriter,
} from './pipeline/clickhouse-writer.js';
import { IngestPipeline } from './pipeline/ingest-pipeline.js';
import { createMarketDataProvider } from './providers/factory.js';
import { registerIngestRoutes } from './routes/ingest-routes.js';

async function bootstrap(): Promise<void> {
  loadEnvFile();
  const config = loadIngestConfig();

  const chClient = createClickHouseClient({ mode: 'rw' });
  const redis = createRedisClient();
  const redisStream = new RedisStreamClient(redis);

  let providerRef: ReturnType<typeof createMarketDataProvider> | null = null;

  const app = await createServiceApp({
    serviceName: 'ingest-service',
    version: '0.0.2',
    network: config.network,
    healthCheck: async () => {
      const [clickhouse, redisHealth] = await Promise.all([
        checkClickHouseHealth(chClient),
        checkRedisHealth(redis),
      ]);
      const wsState = providerRef?.getConnectionState();
      return {
        clickhouse,
        redis: redisHealth,
        marketDataWs: {
          status: wsState?.connected ? 'up' : 'degraded',
          ...(wsState?.lastError ? { detail: wsState.lastError } : {}),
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

  const chWriter = new ClickHouseMarketFillWriter({
    client: chClient,
    batchSize: config.chFlushBatchSize,
    flushIntervalMs: config.chFlushIntervalMs,
    maxBufferSize: config.chMaxBufferSize,
    onLog: logHook,
  });

  const chSliceWriter = new ClickHouseTradeSliceWriter({
    client: chClient,
    batchSize: config.chFlushBatchSize,
    flushIntervalMs: config.chFlushIntervalMs,
    maxBufferSize: config.chMaxBufferSize,
    onLog: logHook,
  });

  const pipeline = new IngestPipeline({
    chWriter,
    chSliceWriter,
    redisStream,
    onLog: logHook,
  });

  const provider = createMarketDataProvider({
    providerType: config.providerType,
    network: config.network,
    topCoinsLimit: config.topCoinsLimit,
    maxUserFillsWhales: config.maxUserFillsWhales,
    initialWhales: config.initialWhales,
    hooks: {
      onMarketFill: (row) => pipeline.handleMarketFill(row),
      onMarketTradeSlice: (row) => pipeline.handleMarketTradeSlice(row),
      onWhaleFill: async (candidate) => {
        await pipeline.handleWhaleFill(candidate).catch(() => undefined);
      },
      onLog: logHook,
    },
  });
  providerRef = provider;

  registerIngestRoutes(app, {
    config,
    provider,
    pipeline,
  });

  pipeline.start();
  await provider.start();

  await app.listen({
    port: config.port,
    host: config.host,
  });

  app.log.info(
    {
      port: config.port,
      host: config.host,
      network: config.network,
      provider: config.providerType,
      allowTestInject: config.allowTestInject,
    },
    'ingest-service 启动成功',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    app.log.info({ signal }, '收到退出信号，开始优雅关闭 ingest-service');
    try {
      await provider.stop();
      await pipeline.stop();
      await app.close();
      await Promise.allSettled([redis.quit(), chClient.close()]);
      app.log.info('ingest-service 优雅退出完成');
      process.exit(0);
    } catch (err) {
      app.log.error(
        { error: err instanceof Error ? err.message : String(err) },
        'ingest-service 退出过程出现异常',
      );
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

bootstrap().catch((err) => {
  console.error('ingest-service 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
