import path from 'node:path';
import {
  checkClickHouseHealth,
  checkPgHealth,
  createClickHouseClient,
  createPgPool,
  createServiceApp,
} from '@echelonfi/service-kit';
import { ClickHouseDecisionAuditWriter } from './attribution.js';
import { ChDatasetLoader } from './ch-dataset-loader.js';
import { loadAiResearchConfig } from './config.js';
import { OfflineGeminiDecisionCache } from './gemini-cache.js';
import { ExperimentRoundRepository } from './promotion-gate.js';
import { redactErrorText } from './security.js';
import { ResearchRepository } from './db.js';
import { HistoryLoader } from './history-loader.js';
import { ResearchAgentOrchestrator } from './research-agents.js';
import { registerResearchRoutes } from './routes.js';

async function bootstrap(): Promise<void> {
  const config = loadAiResearchConfig();

  // 物理隔离：仅连接 PostgreSQL research schema
  const pgPool = createPgPool({ schema: 'research' });

  // 强制只读隔离：访问 ClickHouse 必须且只能使用只读账号 echelon_research_ro
  const chReadOnlyUser = 'echelon_research_ro';
  if (config.infra.clickhouse.roUser !== chReadOnlyUser) {
    throw new Error(
      `安全护栏阻断：ai-research-service 只允许使用只读账号 ${chReadOnlyUser}，当前配置为 ${config.infra.clickhouse.roUser}`,
    );
  }
  const chReadOnly = createClickHouseClient({
    mode: 'ro',
    username: chReadOnlyUser,
    password: config.infra.clickhouse.roPassword,
    requestTimeoutMs: 20_000,
  });
  // 专用于落盘离线研究决策对话 (model_decisions 37列) 与事后归因 (model_decision_outcomes 21列)
  const chAuditWrite = createClickHouseClient({
    mode: 'rw',
    requestTimeoutMs: 20_000,
  });

  const app = await createServiceApp({
    serviceName: config.serviceName,
    version: config.version,
    network: config.network,
    healthCheck: async () => {
      const [postgres, clickhouseRo] = await Promise.all([
        checkPgHealth(pgPool),
        checkClickHouseHealth(chReadOnly),
      ]);
      return { postgres, clickhouseRo };
    },
  });

  const repo = new ResearchRepository(pgPool);
  const roundRepo = new ExperimentRoundRepository(pgPool);
  const chDatasetLoader = new ChDatasetLoader({
    url: config.infra.clickhouse.url,
    database: config.infra.clickhouse.database,
    username: chReadOnlyUser,
    password: config.infra.clickhouse.roPassword,
    network: config.historyNetwork,
    pgPool,
  });
  const geminiCache = new OfflineGeminiDecisionCache({
    filePath: path.resolve(process.cwd(), '.cache', 'gemini-decision-cache.jsonl'),
    chReadOnly,
  });
  const auditWriter = new ClickHouseDecisionAuditWriter(chAuditWrite);

  const historyLoader = new HistoryLoader({
    network: config.historyNetwork,
    chReadOnly,
    logger: {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
    },
  });

  const orchestrator = new ResearchAgentOrchestrator({
    geminiApiKey: config.geminiApiKey,
    researchModel: config.geminiResearchModel,
    decisionModel: config.geminiDecisionModel,
    logger: {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
    },
  });

  registerResearchRoutes({
    app,
    config,
    repo,
    historyLoader,
    orchestrator,
    pgPool,
    chReadOnly,
    chDatasetLoader,
    geminiCache,
    auditWriter,
    roundRepo,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`收到信号 ${signal}，开始优雅关闭 ai-research-service...`);
    await Promise.allSettled([app.close(), pgPool.end(), chReadOnly.close(), chAuditWrite.close()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    `ai-research-service 启动成功 | 端口=${config.port} | 历史数据源=${config.historyNetwork} | CH只读账号=${config.infra.clickhouse.roUser} | Gemini=${config.geminiApiKeyMasked || '未配置(使用回退)'}`,
  );
}

bootstrap().catch((err) => {
  const safeMsg = redactErrorText(err instanceof Error ? err.message : String(err));
  console.error('ai-research-service 启动失败:', safeMsg);
  process.exit(1);
});
