import {
  checkPgHealth,
  checkRedisHealth,
  createPgPool,
  createRedisClient,
  createServiceApp,
  RedisStreamClient,
} from '@echelonfi/service-kit';
import { loadWhaleRadarConfig } from './config.js';
import { WhaleRadarRepository } from './repository.js';
import { registerWhaleRadarRoutes } from './routes.js';

async function main() {
  const config = loadWhaleRadarConfig();
  const pool = createPgPool({ schema: 'radar' });
  const redis = createRedisClient();
  const streamClient = new RedisStreamClient(redis);
  const repo = new WhaleRadarRepository(pool);

  await repo.ensureBaselineModel();

  const app = await createServiceApp({
    serviceName: 'whale-radar-service',
    version: '0.0.1',
    network: config.network,
    healthCheck: async () => {
      const [postgres, redisHealth] = await Promise.all([
        checkPgHealth(pool),
        checkRedisHealth(redis),
      ]);
      return { postgres, redis: redisHealth };
    },
  });

  registerWhaleRadarRoutes({
    app,
    config,
    repo,
    redis,
    streamClient,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, '正在关闭 whale-radar-service...');
    await app.close();
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info({ port: config.port, network: config.network }, 'whale-radar-service 已启动');
}

main().catch((err) => {
  console.error(
    'whale-radar-service 启动失败:',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
