import { checkPgHealth, createPgPool, createServiceApp } from '@echelonfi/service-kit';
import { loadDecisionConfig } from './config.js';
import { GeminiShadowClient } from './gemini-shadow.js';
import { DecisionRepository } from './repository.js';
import { registerDecisionRoutes } from './routes.js';

async function main() {
  const config = loadDecisionConfig();
  const pool = createPgPool({ schema: 'decision' });
  const repo = new DecisionRepository(pool);
  const geminiClient = new GeminiShadowClient(config.geminiApiKey);

  const app = await createServiceApp({
    serviceName: 'decision-service',
    version: '0.0.1',
    network: config.network,
    healthCheck: async () => {
      const postgres = await checkPgHealth(pool);
      return { postgres };
    },
  });

  registerDecisionRoutes({
    app,
    config,
    repo,
    geminiClient,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, '正在关闭 decision-service...');
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    {
      port: config.port,
      network: config.network,
      geminiConfigured: Boolean(config.geminiApiKey),
      geminiTimeoutMs: config.geminiTimeoutMs,
    },
    'decision-service 已启动',
  );
}

main().catch((err) => {
  console.error('decision-service 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
