import {
  checkClickHouseHealth,
  checkRedisHealth,
  createClickHouseClient,
  createRedisClient,
  createServiceApp,
} from '@echelonfi/service-kit';
import { IntelCollector } from './collector.js';
import { loadIntelConfig } from './config.js';
import { registerIntelRoutes } from './routes.js';

async function main() {
  const config = loadIntelConfig();
  const clickhouse = createClickHouseClient({ mode: 'rw' });
  const redis = createRedisClient();
  const collector = new IntelCollector(clickhouse, redis, config);

  const app = await createServiceApp({
    serviceName: 'intel-service',
    version: '0.0.1',
    network: config.network,
    healthCheck: async () => {
      const [chHealth, redisHealth] = await Promise.all([
        checkClickHouseHealth(clickhouse),
        checkRedisHealth(redis),
      ]);
      return { clickhouse: chHealth, redis: redisHealth };
    },
  });

  registerIntelRoutes({ app, config, collector });

  let isPolling = false;
  const runPoll = async () => {
    if (isPolling) return;
    isPolling = true;
    try {
      const result = await collector.collectAndPersist();
      app.log.info(
        { network: config.pollNetwork, persistedCount: result.persistedCount },
        'intel-service 完成周期性快照采集',
      );
    } catch (err) {
      app.log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'intel-service 周期性快照采集失败',
      );
    } finally {
      isPolling = false;
    }
  };

  // 启动时后台触发首轮采集，不阻塞 HTTP 监听
  void runPoll();
  const timer = setInterval(() => {
    void runPoll();
  }, config.pollIntervalMs);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, '正在关闭 intel-service...');
    clearInterval(timer);
    await app.close();
    await Promise.allSettled([clickhouse.close(), redis.quit()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    { port: config.port, pollNetwork: config.pollNetwork, pollIntervalMs: config.pollIntervalMs },
    'intel-service 已启动',
  );
}

main().catch((err) => {
  console.error('intel-service 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
