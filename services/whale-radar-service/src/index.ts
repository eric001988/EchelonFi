import {
  checkPgHealth,
  checkRedisHealth,
  createPgPool,
  createRedisClient,
  createServiceApp,
  RedisStreamClient,
} from '@echelonfi/service-kit';
import { loadWhaleRadarConfig } from './config.js';
import { syncWhitelistToIngest } from './ingest-sync.js';
import { WhaleRadarRepository } from './repository.js';
import { registerWhaleRadarRoutes } from './routes.js';
import { RadarClickHouseDataSource } from './v2-data-source.js';
import { KoiRadarV2Repository } from './v2-repository.js';
import { RadarV2RescoreScheduler } from './v2-scheduler.js';

async function main() {
  const config = loadWhaleRadarConfig();
  const pool = createPgPool({ schema: 'radar' });
  const redis = createRedisClient();
  const streamClient = new RedisStreamClient(redis);
  const repo = new WhaleRadarRepository(pool, config.activityRules);
  const v2Repo = new KoiRadarV2Repository(pool, config.activityRules);
  const chSource = new RadarClickHouseDataSource({
    url: config.clickhouse.url,
    database: config.clickhouse.database,
    username: config.clickhouse.roUser,
    password: config.clickhouse.roPassword,
    network: config.dataCenterNetwork,
  });

  await Promise.all([repo.ensureBaselineModel(), v2Repo.ensureBaselineRuleset()]);

  let rescoreSchedulerRef: RadarV2RescoreScheduler | null = null;
  const app = await createServiceApp({
    serviceName: 'whale-radar-service',
    version: '0.0.1',
    network: config.network,
    healthCheck: async () => {
      const [postgres, redisHealth, clickhouse] = await Promise.all([
        checkPgHealth(pool),
        checkRedisHealth(redis),
        chSource.checkHealth(),
      ]);
      const st = rescoreSchedulerRef?.getStatus();
      const q = st?.queueStats;
      return {
        postgres,
        redis: redisHealth,
        clickhouse,
        autoRescoreScheduler: {
          status: !config.autoRescore.enabled || st?.started ? 'up' : 'degraded',
          detail: `enabled=${config.autoRescore.enabled} runs=${st?.totalRuns ?? 0} pending=${q?.pendingCount ?? '?'} evaluated=${q?.evaluatedCount ?? '?'} passed=${q?.passedCount ?? '?'}`,
        },
      };
    },
  });

  const rescoreScheduler = new RadarV2RescoreScheduler({
    network: config.dataCenterNetwork,
    batchSize: config.autoRescore.batchSize,
    pollIntervalMs: config.autoRescore.pollIntervalMs,
    drainDelayMs: config.autoRescore.drainDelayMs,
    staleAfterHours: config.autoRescore.staleAfterHours,
    concurrency: config.autoRescore.concurrency,
    enabled: config.autoRescore.enabled,
    chSource,
    v2Repo,
    legacyRepo: repo,
    onProjected: async () => {
      const whales = await repo.listWhitelistedAddresses();
      await redis.set('echelon:cache:whitelisted-whales', JSON.stringify(whales));
      await syncWhitelistToIngest({
        ingestServiceUrl: config.ingestServiceUrl,
        timeoutMs: config.ingestSyncTimeoutMs,
        whales,
        logger: app.log,
      });
    },
    logger: app.log,
  });
  rescoreSchedulerRef = rescoreScheduler;

  registerWhaleRadarRoutes({
    app,
    config,
    repo,
    v2Repo,
    chSource,
    rescoreScheduler,
    redis,
    streamClient,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, '正在关闭 whale-radar-service...');
    await rescoreScheduler.stop();
    await app.close();
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  rescoreScheduler.start();
  app.log.info(
    {
      port: config.port,
      network: config.network,
      dataCenterNetwork: config.dataCenterNetwork,
      autoRescoreEnabled: config.autoRescore.enabled,
      autoRescoreBatchSize: config.autoRescore.batchSize,
    },
    'whale-radar-service (V2 数据中心驱动 + 常驻增量结算) 已启动',
  );
}

main().catch((err) => {
  console.error(
    'whale-radar-service 启动失败:',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
