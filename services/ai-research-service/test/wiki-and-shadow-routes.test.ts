import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createServiceApp } from '@echelonfi/service-kit';
import type { ClickHouseClient } from '@clickhouse/client';
import type { AiResearchConfig } from '../src/config.js';
import type { ResearchRepository } from '../src/db.js';
import type { HistoryLoader } from '../src/history-loader.js';
import type { ResearchAgentOrchestrator } from '../src/research-agents.js';
import { registerResearchRoutes } from '../src/routes.js';

function createMockConfig(wikiDir: string): AiResearchConfig {
  return {
    serviceName: 'ai-research-service',
    version: '0.0.1',
    port: 0,
    host: '127.0.0.1',
    network: 'testnet',
    historyNetwork: 'mainnet',
    infra: {
      network: 'testnet',
      postgresUrl: 'postgres://unused',
      clickhouseUrl: 'http://127.0.0.1:18123',
      redisUrl: 'redis://127.0.0.1:16379',
    } as unknown as AiResearchConfig['infra'],
    geminiApiKey: undefined,
    geminiApiKeyMasked: 'unset',
    geminiResearchModel: 'gemini-3.5-flash-lite',
    geminiDecisionModel: 'gemini-decision-2',
    whaleRadarUrl: 'http://127.0.0.1:4103',
    radarAdminToken: undefined,
    copyEngineUrl: 'http://127.0.0.1:4106',
    dataCenterUrl: 'http://127.0.0.1:4108',
    defaultLookbackDays: 14,
    defaultCandidateLimit: 25,
    wikiDir,
  };
}

function createMockChReadOnly(): ClickHouseClient {
  return {
    query: async ({ query }: { query: string }) => {
      if (query.includes('GROUP BY d.assembler_version')) {
        return {
          json: async () => [
            {
              assemblerVersion: 'v3.1.0-arena-fusion',
              totalSignals: 20,
              modelOkCount: 20,
              followCount: 0,
              reduceCount: 0,
              skipCount: 20,
              boostedCount: 0,
              avgLatencyMs: 842.5,
              firstAsOfMs: 1797671000000,
              lastAsOfMs: 1797679000000,
              outcomeCount: 20,
              totalAlphaUsdc: 12.34,
              positiveAlphaCount: 12,
              negativeAlphaCount: 8,
            },
          ],
        };
      }
      if (query.includes('ARRAY JOIN d.matched_skill_ids')) {
        return {
          json: async () => [
            {
              skillId: 'news-macro-shock',
              hitCount: 20,
              skipCount: 20,
              reduceCount: 0,
              followCount: 0,
            },
          ],
        };
      }
      return {
        json: async () => [
          {
            decisionId: 'dec-1',
            signalId: 'sig-1',
            asOfMs: 1797671000000,
            assemblerVersion: 'v3.1.0-arena-fusion',
            assetClass: 'major',
            side: 'long',
            signalAction: 'open',
            matchedSkillIds: ['news-macro-shock'],
            finalAction: 'skip',
            finalSizeMultiplier: 0,
            followProbability: 0.25,
            riskScore1To5: 4,
            modelStatus: 'ok',
            latencyMs: 800,
            decisionBasis: 'test-basis',
            fwdRet1h: -0.01,
            fwdRet4h: -0.02,
            alphaPnlUsdc: 1.5,
            attributionLabel: 'saved_loss',
          },
        ],
      };
    },
  } as unknown as ClickHouseClient;
}

describe('ai-research-service Wiki & Shadow 只读路由', () => {
  let tmpWikiDir: string;

  before(() => {
    tmpWikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echelonfi-wiki-test-'));
    fs.mkdirSync(path.join(tmpWikiDir, 'skills'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWikiDir, 'README.md'),
      [
        '---',
        'doc_id: "wiki-home"',
        'doc_type: "overview"',
        'title: "知识库总览"',
        'version: "1.0.0"',
        'status: "active"',
        'anonymized_verified: true',
        'tags: ["overview", "anonymized"]',
        '---',
        '',
        '# 知识库总览',
        '',
        '测试总览正文。',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpWikiDir, 'skills', 'demo.md'),
      [
        '---',
        'doc_id: "skill-demo"',
        'doc_type: "skill"',
        'title: "示例 Skill"',
        'version: "3.1.0"',
        'status: "validation"',
        'anonymized_verified: true',
        'tags: ["skills", "regime_filter"]',
        '---',
        '',
        '# 示例 Skill',
        '',
        'v3.1.0-arena-fusion 精修测试内容。',
      ].join('\n'),
      'utf8',
    );
  });

  after(() => {
    fs.rmSync(tmpWikiDir, { recursive: true, force: true });
  });

  it('GET /v1/wiki/tree 与 GET /v1/wiki/doc 正常读取并严格拦截路径穿越', async () => {
    const app = await createServiceApp({ serviceName: 'ai-research-service', logger: false });
    registerResearchRoutes({
      app,
      config: createMockConfig(tmpWikiDir),
      repo: {} as ResearchRepository,
      historyLoader: {} as HistoryLoader,
      orchestrator: {} as ResearchAgentOrchestrator,
      chReadOnly: createMockChReadOnly(),
    });
    await app.ready();

    try {
      const treeRes = await app.inject({ method: 'GET', url: '/v1/wiki/tree' });
      assert.equal(treeRes.statusCode, 200);
      const tree = treeRes.json() as {
        totalDocs: number;
        groups: Array<{ group: string; count: number }>;
        items: Array<{ path: string; anonymizedVerified: boolean; tags: string[] }>;
      };
      assert.equal(tree.totalDocs, 2);
      assert.equal(tree.groups.length, 2);
      const demoItem = tree.items.find((i) => i.path === 'skills/demo.md');
      assert.ok(demoItem);
      assert.equal(demoItem.anonymizedVerified, true);
      assert.deepEqual(demoItem.tags, ['skills', 'regime_filter']);

      const docRes = await app.inject({ method: 'GET', url: '/v1/wiki/doc?path=skills/demo.md' });
      assert.equal(docRes.statusCode, 200);
      const doc = docRes.json() as {
        path: string;
        frontmatter: Record<string, unknown>;
        content: string;
      };
      assert.equal(doc.path, 'skills/demo.md');
      assert.equal(doc.frontmatter.doc_id, 'skill-demo');
      assert.match(doc.content, /v3\.1\.0-arena-fusion/);

      for (const badPath of ['../env', 'skills/../../secret.md', 'README.txt']) {
        const badRes = await app.inject({
          method: 'GET',
          url: `/v1/wiki/doc?path=${encodeURIComponent(badPath)}`,
        });
        assert.equal(badRes.statusCode, 400, `非法路径应返回 400: ${badPath}`);
      }

      const missingRes = await app.inject({
        method: 'GET',
        url: '/v1/wiki/doc?path=skills/not-found.md',
      });
      assert.equal(missingRes.statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it('GET /v1/research/shadow/summary 正常聚合并在无 CH 连接时优雅降级', async () => {
    const appWithCh = await createServiceApp({ serviceName: 'ai-research-service', logger: false });
    registerResearchRoutes({
      app: appWithCh,
      config: createMockConfig(tmpWikiDir),
      repo: {} as ResearchRepository,
      historyLoader: {} as HistoryLoader,
      orchestrator: {} as ResearchAgentOrchestrator,
      chReadOnly: createMockChReadOnly(),
    });
    await appWithCh.ready();

    try {
      const res = await appWithCh.inject({
        method: 'GET',
        url: '/v1/research/shadow/summary?assemblerVersion=v3.1.0-arena-fusion',
      });
      assert.equal(res.statusCode, 200);
      const body = res.json() as {
        sinceMs: number;
        assemblerVersion: string | null;
        versions: Array<{ assemblerVersion: string; totalSignals: number }>;
        skillHits: Array<{ skillId: string; hitCount: number }>;
        recentDecisions: Array<{ decisionId: string }>;
      };
      assert.equal(body.sinceMs, 1797670800000);
      assert.equal(body.assemblerVersion, 'v3.1.0-arena-fusion');
      assert.equal(body.versions[0]?.assemblerVersion, 'v3.1.0-arena-fusion');
      assert.equal(body.versions[0]?.totalSignals, 20);
      assert.equal(body.skillHits[0]?.skillId, 'news-macro-shock');
      assert.equal(body.recentDecisions.length, 1);
    } finally {
      await appWithCh.close();
    }

    const appNoCh = await createServiceApp({ serviceName: 'ai-research-service', logger: false });
    registerResearchRoutes({
      app: appNoCh,
      config: createMockConfig(tmpWikiDir),
      repo: {} as ResearchRepository,
      historyLoader: {} as HistoryLoader,
      orchestrator: {} as ResearchAgentOrchestrator,
    });
    await appNoCh.ready();

    try {
      const res = await appNoCh.inject({ method: 'GET', url: '/v1/research/shadow/summary' });
      assert.equal(res.statusCode, 200);
      const body = res.json() as {
        versions: unknown[];
        skillHits: unknown[];
        recentDecisions: unknown[];
      };
      assert.deepEqual(body.versions, []);
      assert.deepEqual(body.skillHits, []);
      assert.deepEqual(body.recentDecisions, []);
    } finally {
      await appNoCh.close();
    }
  });
});
