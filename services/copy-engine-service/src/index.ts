import {
  checkPgHealth,
  checkRedisHealth,
  createClickHouseClient,
  createPgPool,
  createRedisClient,
  recordUserOperationLog,
} from '@echelonfi/service-kit';
import { createCopyEngineApp } from './app.js';
import { HttpAccountClient } from './clients/account-client.js';
import { JwksJwtVerifier } from './clients/auth-verifier.js';
import { HttpDecisionClient } from './clients/decision-client.js';
import {
  DryRunExecutionAdapter,
  RealHlExecutionAdapter,
  type ExecutionAdapter,
} from './clients/execution-adapter.js';
import { loadCopyEngineConfig } from './config.js';
import { CopyEngine } from './engine/copy-engine.js';
import { PositionReconciler } from './engine/reconciler.js';
import {
  RedisExecutionReportPublisher,
  WhaleFillStreamConsumer,
} from './engine/stream-consumer.js';
import { PgEngineRepository } from './repository/pg-engine-repository.js';

async function main(): Promise<void> {
  const config = loadCopyEngineConfig();
  const pool = createPgPool({ schema: 'engine' });
  const redis = createRedisClient();
  // 独立的阻塞读连接用于 XREADGROUP BLOCK，避免阻塞普通命令与 PUBLISH/XADD
  const consumerRedis = createRedisClient();

  const repo = new PgEngineRepository(pool);
  const decisionClient = new HttpDecisionClient({
    baseUrl: config.decisionServiceUrl,
  });

  const accountClient = new HttpAccountClient({
    baseUrl: config.accountServiceUrl,
    internalToken: config.internalServiceToken,
  });

  const adapter: ExecutionAdapter =
    config.executionMode === 'real_hl'
      ? new RealHlExecutionAdapter({
          accountSignerProvider: accountClient,
          hlApiUrl: config.hlApiUrl,
        })
      : new DryRunExecutionAdapter({
          enableRemoteInfo: true,
          hlApiUrl: config.hlApiUrl,
        });

  const publisher = new RedisExecutionReportPublisher(redis);
  const jwtVerifier = new JwksJwtVerifier(config.accountServiceUrl);
  const clickhouseRw = createClickHouseClient({ mode: 'rw' });
  const engine = new CopyEngine({
    config,
    repo,
    adapter,
    decisionEvaluator: decisionClient,
    streamPublisher: publisher,
    accountSignerProvider: accountClient,
    operationLogRecorder: (input) =>
      recordUserOperationLog(input, {
        clickhouse: clickhouseRw,
        onWarn: (message, meta) => console.warn(`[copy-engine][operation-logger] ${message}`, meta ?? {}),
      }),
  });

  // 启动时自动同步并恢复活跃订阅与持仓状态
  try {
    await engine.bootstrap();
  } catch (err) {
    console.warn(
      '启动持仓同步出现异常，将在后台对账周期继续恢复:',
      err instanceof Error ? err.message : String(err),
    );
  }

  const streamConsumer = new WhaleFillStreamConsumer({
    redis: consumerRedis,
    engine,
    groupName: config.streamGroup,
    consumerName: config.consumerName,
  });

  const reconciler = new PositionReconciler({
    engine,
    intervalMs: config.reconcileIntervalMs,
  });

  const app = await createCopyEngineApp({
    config,
    engine,
    jwtVerifier,
    realReplayAdapter:
      config.executionMode === 'real_hl' ? adapter : undefined,
    healthCheck: async () => {
      const [postgres, redisHealth] = await Promise.all([
        checkPgHealth(pool),
        checkRedisHealth(redis),
      ]);
      return { postgres, redis: redisHealth };
    },
  });

  if (config.enableStreamConsumer) {
    await streamConsumer.start();
  }
  if (config.enableReconciler) {
    reconciler.start();
  }

  await app.listen({ port: config.port, host: config.host });
  console.log(
    `copy-engine-service 已启动 -> http://${config.host}:${config.port} (network=${config.network}, mode=${config.executionMode})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`收到 ${signal}，正在优雅关闭 copy-engine-service...`);
    reconciler.stop();
    await streamConsumer.stop();
    await app.close();
    await Promise.allSettled([consumerRedis.quit(), redis.quit(), pool.end(), clickhouseRw.close()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('copy-engine-service 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
