import {
  checkClickHouseHealth,
  checkPgHealth,
  createClickHouseClient,
  createPgPool,
  createServiceApp,
} from '@echelonfi/service-kit';
import { loadDecisionConfig } from './config.js';
import { ClickHouseConversationStore } from './conversation-store.js';
import { GeminiShadowClient } from './gemini-shadow.js';
import { createLiveHybridPitSource, loadDynamicUniverseTickers } from './live-pit-source.js';
import { DecisionRepository } from './repository.js';
import { registerDecisionRoutes } from './routes.js';
import { PromptSkillsRepository } from './skills-repository.js';

async function main() {
  const config = loadDecisionConfig();
  const pool = createPgPool({ schema: 'decision' });
  const chRwClient = createClickHouseClient({ mode: 'rw' });
  const repo = new DecisionRepository(pool);
  const conversationStore = new ClickHouseConversationStore(chRwClient);

  let dynamicTickers = await loadDynamicUniverseTickers(pool, config.network);
  const skillsRepo = new PromptSkillsRepository(pool, {
    dynamicTickersProvider: () => dynamicTickers,
  });

  // 启动自动幂等灌入 8 套 0.0.2-baseline 正交核心 Skill
  const seedResult = await skillsRepo.seedDefaultSkills();
  const geminiClient = new GeminiShadowClient(config.geminiApiKey);

  const app = await createServiceApp({
    serviceName: 'decision-service',
    version: '0.0.2',
    network: config.network,
    healthCheck: async () => {
      const [postgres, clickhouse] = await Promise.all([
        checkPgHealth(pool),
        checkClickHouseHealth(chRwClient),
      ]);
      return { postgres, clickhouse };
    },
  });

  // 定期刷新动态 371+ 币种表缓存（供静态匿名化安检门实时同步新上线合约）
  const tickerRefreshTimer = setInterval(() => {
    void loadDynamicUniverseTickers(pool, config.network).then((list) => {
      if (list.length > 0) dynamicTickers = list;
    });
  }, 15 * 60_000);
  tickerRefreshTimer.unref();

  registerDecisionRoutes({
    app,
    config,
    repo,
    geminiClient,
    skillsStore: skillsRepo,
    conversationStore,
    dynamicTickersProvider: () => dynamicTickers,
    enableSkillEngineOnDefaultEvaluate: config.enableSkillEngineOnDefaultEvaluate ?? true,
    richPitSourceFactory: (network) =>
      createLiveHybridPitSource({
        network,
        hotWindowEnabled: config.chHotWindowEnabled ?? true,
      }),
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(tickerRefreshTimer);
    app.log.info({ signal }, '正在关闭 decision-service...');
    await app.close();
    await chRwClient.close();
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
      shadowMode: config.shadowMode,
      seededSkills: seedResult,
      dynamicTickerCount: dynamicTickers.length,
    },
    'decision-service V2 已启动',
  );
}

main().catch((err) => {
  console.error('decision-service 启动失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
