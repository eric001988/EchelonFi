import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import {
  EvaluateResponseSchema,
  ModelConversationDtoSchema,
  PromptSkillDtoSchema,
} from '@echelonfi/contracts';
import {
  REFINED_BASE_SKILLS,
  REFINED_BASE_SKILL_VERSION,
  createRichArrayPitSource,
  DEFAULT_DECISION_SKILLS,
  HOUR_MS,
  MODEL_UNAVAILABLE_PREFIX,
  type DecisionsApi,
  type PitCandle,
  type RichPitFill,
} from '@echelonfi/decision-core';
import { createClickHouseClient, createPgPool } from '@echelonfi/service-kit';
import type { DecisionConfig } from '../src/config.js';
import {
  ClickHouseConversationStore,
  createInMemoryConversationStore,
} from '../src/conversation-store.js';
import { GeminiShadowClient } from '../src/gemini-shadow.js';
import { DecisionRepository, type InsertDecisionInput } from '../src/repository.js';
import { registerDecisionRoutes } from '../src/routes.js';
import {
  createInMemoryPromptSkillsStore,
  PromptSkillsRepository,
} from '../src/skills-repository.js';

const WHALE = '0x513b8629fe1234567890abcdef12345678904ff1' as const;
const T0 = Date.UTC(2026, 2, 20, 14, 30, 0);
const BASE_HOUR = Date.UTC(2026, 2, 20, 14, 0, 0);
const BASE_15M = Date.UTC(2026, 2, 20, 14, 15, 0);
const BASE_4H = Date.UTC(2026, 2, 20, 12, 0, 0);

function makeTrendBars(count: number, endCloseMs: number, stepMs: number, startPx: number, stepRet: number): PitCandle[] {
  let px = startPx;
  return Array.from({ length: count }, (_, i) => {
    const openMs = endCloseMs - (count - i) * stepMs;
    const nextPx = px * (1 + stepRet);
    const bar: PitCandle = {
      openMs,
      closeMs: openMs + stepMs,
      open: px,
      high: Math.max(px, nextPx) * 1.012,
      low: Math.min(px, nextPx) * 0.988,
      close: nextPx,
    };
    px = nextPx;
    return bar;
  });
}

function makePastWinningFills(coin = 'SOL'): RichPitFill[] {
  const fills: RichPitFill[] = [];
  for (let i = 0; i < 8; i += 1) {
    const openMs = T0 - (16 - i * 2) * 12 * HOUR_MS;
    const closeMs = openMs + 5 * HOUR_MS;
    const openPx = 100 + i;
    const closePx = openPx * 1.06;
    fills.push(
      {
        timeMs: openMs,
        tid: `v2-o-${i}`,
        oid: `v2-oid-o-${i}`,
        twapId: null,
        coin,
        marketType: 'perp',
        dex: '',
        side: 'B',
        dir: 'Open Long',
        px: openPx,
        sz: 10,
        notionalUsd: openPx * 10,
        startPosition: 0,
        closedPnl: 0,
        fee: 0.45,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xo${i}`,
      },
      {
        timeMs: closeMs,
        tid: `v2-c-${i}`,
        oid: `v2-oid-c-${i}`,
        twapId: null,
        coin,
        marketType: 'perp',
        dex: '',
        side: 'A',
        dir: 'Close Long',
        px: closePx,
        sz: 10,
        notionalUsd: closePx * 10,
        startPosition: 10,
        closedPnl: (closePx - openPx) * 10,
        fee: 0.48,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xc${i}`,
      },
    );
  }
  return fills;
}

function makeV2ModelResponse(opts: { edge?: number; trap?: number; rr?: number; probs?: Record<string, number> } = {}) {
  return {
    responseId: 'mock-v2-resp-001',
    answers: {
      follow_edge: { type: 'noul', noul: opts.edge ?? 0.88, confidence: 0.88 },
      trap_risk: { type: 'noul', noul: opts.trap ?? 0.08, confidence: 0.92 },
      expected_rr_bucket: { type: 'score', score: opts.rr ?? 3.6, probabilities: { '3': 0.4, '4': 0.6 }, confidence: 0.8 },
      position_tier: {
        type: 'choice',
        choice: '125%',
        probabilities: opts.probs ?? {
          '0%': 0,
          '25%': 0,
          '50%': 0.02,
          '75%': 0.05,
          '100%': 0.23,
          '125%': 0.7,
        },
        confidence: 0.7,
      },
      risk_severity: { type: 'score', score: 1.0, probabilities: { '1': 0.8, '2': 0.2 }, confidence: 0.8 },
    },
  };
}

function makeConfig(overrides: Partial<DecisionConfig> = {}): DecisionConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    network: 'mainnet',
    intelServiceUrl: 'http://127.0.0.1:1',
    intelFetchTimeoutMs: 5_000,
    maxSnapshotAgeMs: 120_000,
    geminiApiKey: 'test-key',
    shadowMode: false,
    modelVersion: 'decision-core-v2+gemini-decision-2',
    allowedCoins: new Set(['BTC', 'ETH', 'SOL', 'ARB']),
    ...overrides,
  };
}

describe('decision-service V2 端到端 Mock 单测（零本地 DB/CH 污染）', () => {
  async function setupMockV2App(opts: {
    decisionsApi?: DecisionsApi | null;
    hangGuardMs?: number;
    config?: Partial<DecisionConfig>;
  }) {
    const bars1h = makeTrendBars(168, BASE_HOUR, HOUR_MS, 100, 0.004);
    const bars4h = makeTrendBars(48, BASE_4H, 4 * HOUR_MS, 80, 0.014);
    const bars15m = makeTrendBars(32, BASE_15M, 900_000, bars1h[bars1h.length - 1]!.close * 1.01, -0.001);
    const btc1h = makeTrendBars(25, BASE_HOUR, HOUR_MS, 80_000, 0.0005);
    const lastPx = bars1h[bars1h.length - 1]!.close;

    const pitV2 = createRichArrayPitSource({
      fills: { [WHALE]: makePastWinningFills('SOL') },
      candles15m: { SOL: bars15m },
      candles1h: { SOL: bars1h, BTC: btc1h },
      candles4h: { SOL: bars4h },
      funding: {
        SOL: Array.from({ length: 168 }, (_, i) => ({
          timeMs: BASE_HOUR - (167 - i) * HOUR_MS,
          rate: 0.00008,
          premium: 0.0001,
        })),
      },
      mediaCoverageMode: 'full_rss_and_macro',
    });

    const insertedPg: InsertDecisionInput[] = [];
    const skillsStore = createInMemoryPromptSkillsStore();
    const conversationStore = createInMemoryConversationStore();
    const geminiClient =
      opts.decisionsApi === null
        ? new GeminiShadowClient(null)
        : new GeminiShadowClient('test-key', {
            decisionsApi: opts.decisionsApi ?? {
              create: async () => makeV2ModelResponse() as never,
            },
            hangGuardMs: opts.hangGuardMs,
          });

    const app = Fastify();
    registerDecisionRoutes({
      app,
      config: makeConfig(opts.config),
      repo: {
        insertDecision: async (input) => {
          insertedPg.push(input);
          return { id: input.id ?? `dec-${insertedPg.length}`, createdAt: new Date(T0).toISOString() };
        },
        listDecisions: async () => ({ items: [], total: 0 }),
      },
      geminiClient,
      richPitSourceFactory: () => pitV2,
      skillsStore,
      conversationStore,
      dynamicTickersProvider: () => ['BTC', 'ETH', 'SOL', 'ARB', 'xyz:NVDA', 'STABLE', 'xyz:COST'],
      nowFn: () => T0,
      snapshotFetchImpl: async () => new Response('not found', { status: 404 }),
    });

    return { app, insertedPg, skillsStore, conversationStore, lastPx };
  }

  it('POST /v1/decisions/evaluate 走完整 V2 链路：命中 Skill、输出 1.25x 放大且三档共享 promptHash，37 列对话同步落盘', async () => {
    const { app, insertedPg, conversationStore, lastPx } = await setupMockV2App({});
    try {
      const payloadBase = {
        signalId: 'sig-v2-001',
        userId: 'user-v2-1',
        subscriptionId: 'sub-v2-1',
        network: 'mainnet',
        whaleAddress: WHALE,
        coin: 'SOL',
        action: 'open',
        side: 'buy',
        whalePx: String(Number(lastPx.toFixed(2))),
        whaleSz: '10',
        whaleLeverage: 5,
        signalTimeMs: T0 - 500,
        asOfMs: T0,
      };

      const resBal = await app.inject({
        method: 'POST',
        url: '/v1/decisions/evaluate',
        payload: { ...payloadBase, riskPreference: 'balanced' },
      });
      assert.equal(resBal.statusCode, 200);
      const bodyBal = EvaluateResponseSchema.parse(resBal.json());
      assert.equal(bodyBal.action, 'follow');
      assert.equal(bodyBal.sizeMultiplier, 1.25);
      assert.equal(bodyBal.isBoosted, true);
      assert.equal(bodyBal.decisionBasis, 'model_conviction_boost');
      assert.deepEqual(bodyBal.matchedSkillIds, ['trend-resonance', 'high-conviction-sizing']);
      assert.deepEqual(bodyBal.skillVersions, ['0.0.2-baseline', '0.0.2-baseline']);
      assert.equal(bodyBal.assemblerVersion, '0.0.2-baseline');
      assert.ok(bodyBal.promptHash && bodyBal.promptHash.length === 64);
      assert.ok(bodyBal.questionsJson && bodyBal.questionsJson.includes('follow_edge'));

      // conservative 同信号必须共享 promptHash，但后处理恒封顶 1.0x
      const resCons = await app.inject({
        method: 'POST',
        url: '/v1/decisions/evaluate',
        payload: { ...payloadBase, signalId: 'sig-v2-002', riskPreference: 'conservative' },
      });
      assert.equal(resCons.statusCode, 200);
      const bodyCons = EvaluateResponseSchema.parse(resCons.json());
      assert.equal(bodyCons.promptHash, bodyBal.promptHash, 'conservative 与 balanced 必须共享 promptHash');
      assert.equal(bodyCons.action, 'follow');
      assert.equal(bodyCons.sizeMultiplier, 1.0);
      assert.equal(bodyCons.isBoosted, false);

      // 核验 PG 血缘字段与 CH 37 列全部填实
      assert.equal(insertedPg.length, 2);
      assert.equal(insertedPg[0]!.decisionBasis, 'model_conviction_boost');
      assert.equal(conversationStore.rows.length, 2);
      const row0 = conversationStore.rows[0]!;
      assert.equal(Object.keys(row0).length, 37, 'CH model_decisions 记录必须恰好填实全部 37 列');
      assert.equal(row0.user_id, 'user-v2-1');
      assert.equal(row0.subscription_id, 'sub-v2-1');
      assert.equal(row0.mode, 'live');
      assert.equal(row0.is_boosted, 1);
      assert.equal(row0.final_action, 'follow');
      assert.equal(row0.final_size_multiplier, 1.25);
      assert.ok(row0.raw_response_json.includes('mock-v2-resp-001'));
      assert.ok(row0.questions_json.includes('position_tier'));
      assert.ok(!row0.assembled_prompt_input.includes('SOL'));
      assert.ok(!row0.assembled_prompt_input.includes(WHALE));

      // 查询 GET /v1/decisions/conversations
      const convRes = await app.inject({
        method: 'GET',
        url: `/v1/decisions/conversations?userId=user-v2-1&decisionId=${bodyBal.decisionId}`,
      });
      assert.equal(convRes.statusCode, 200);
      const convJson = convRes.json() as { items: unknown[]; total: number };
      assert.equal(convJson.total, 1);
      const dto = ModelConversationDtoSchema.parse(convJson.items[0]);
      assert.equal(dto.decisionId, bodyBal.decisionId);
      assert.equal(dto.isBoosted, true);
      assert.equal(dto.promptHash, bodyBal.promptHash);
    } finally {
      await app.close();
    }
  });

  it('硬风控否决、模型不可用、未来 asOfMs 拒绝与 Skill 版本管理路由全部正常', async () => {
    const { app, conversationStore, lastPx } = await setupMockV2App({ decisionsApi: null });
    try {
      // 1. 未来 asOfMs 严格拒绝 HTTP 400
      const futureRes = await app.inject({
        method: 'POST',
        url: '/v1/decisions/evaluate',
        payload: {
          signalId: 'sig-future',
          network: 'mainnet',
          whaleAddress: WHALE,
          coin: 'SOL',
          action: 'open',
          side: 'buy',
          whalePx: String(lastPx),
          whaleSz: '1',
          asOfMs: T0 + 10_000,
        },
      });
      assert.equal(futureRes.statusCode, 400);

      // 2. 模型无 key 不可用 -> 保守 skip (0%) 且依然写入完整 CH 对话记录（含 error_message）
      const noKeyRes = await app.inject({
        method: 'POST',
        url: '/v1/decisions/evaluate',
        payload: {
          signalId: 'sig-nokey',
          network: 'mainnet',
          whaleAddress: WHALE,
          coin: 'SOL',
          action: 'open',
          side: 'buy',
          whalePx: String(lastPx),
          whaleSz: '1',
          asOfMs: T0,
        },
      });
      assert.equal(noKeyRes.statusCode, 200);
      const noKeyBody = EvaluateResponseSchema.parse(noKeyRes.json());
      assert.equal(noKeyBody.action, 'skip');
      assert.equal(noKeyBody.sizeMultiplier, 0);
      assert.equal(noKeyBody.decisionBasis, 'model_unavailable');
      assert.ok(noKeyBody.reason.includes(MODEL_UNAVAILABLE_PREFIX));
      assert.equal(conversationStore.rows.length, 1);
      assert.equal(conversationStore.rows[0]!.model_status, 'no_api_key');
      assert.ok(conversationStore.rows[0]!.error_message.includes(MODEL_UNAVAILABLE_PREFIX));

      // 3. 硬风控否决（非法币种）-> skip (0%) 且落盘 hard_veto_reasons
      const vetoRes = await app.inject({
        method: 'POST',
        url: '/v1/decisions/evaluate',
        payload: {
          signalId: 'sig-veto',
          network: 'mainnet',
          whaleAddress: WHALE,
          coin: 'DOGE',
          action: 'open',
          side: 'buy',
          whalePx: '0.25',
          whaleSz: '100',
          asOfMs: T0,
        },
      });
      assert.equal(vetoRes.statusCode, 200);
      const vetoBody = EvaluateResponseSchema.parse(vetoRes.json());
      assert.equal(vetoBody.action, 'skip');
      assert.equal(vetoBody.decisionBasis, 'hard_veto');
      assert.equal(conversationStore.rows.length, 2);
      assert.equal(conversationStore.rows[1]!.model_status, 'skipped_hard_veto');
      assert.ok(conversationStore.rows[1]!.hard_veto_reasons.length > 0);

      // 4. Skill 管理路由：GET /v1/skills -> POST /v1/skills -> POST /v1/skills/:skillId/activate
      const listRes = await app.inject({ method: 'GET', url: '/v1/skills?status=active' });
      assert.equal(listRes.statusCode, 200);
      const listJson = listRes.json() as { items: unknown[]; total: number };
      assert.equal(listJson.total, 8);
      PromptSkillDtoSchema.parse(listJson.items[0]);

      // 非法白名单外 DSL 字段必拒 400
      const badDslRes = await app.inject({
        method: 'POST',
        url: '/v1/skills',
        payload: {
          skillId: 'trend-resonance',
          version: 'v2.1.0-bad',
          name: 'bad',
          category: 'trend',
          status: 'draft',
          priority: 70,
          triggerDsl: { field: 'future.nextClosePx', op: 'gt', value: 0 },
          promptBlockEn: '[SKILL: trend-resonance] Valid anonymous block.',
          counterExamplesEn: '',
          incompatibleSkills: [],
          maxTokens: 120,
        },
      });
      assert.equal(badDslRes.statusCode, 400);

      // 合法新版本 v2.1.0 创建并切换激活
      const createRes = await app.inject({
        method: 'POST',
        url: '/v1/skills',
        payload: {
          skillId: 'trend-resonance',
          version: 'v2.1.0',
          name: '多周期顺势共振增强版',
          category: 'trend',
          status: 'draft',
          priority: 70,
          triggerDsl: DEFAULT_DECISION_SKILLS[6]!.triggerDsl,
          promptBlockEn: DEFAULT_DECISION_SKILLS[6]!.promptBlockEn,
          counterExamplesEn: DEFAULT_DECISION_SKILLS[6]!.counterExamplesEn,
          incompatibleSkills: [...DEFAULT_DECISION_SKILLS[6]!.incompatibleSkills],
          maxTokens: 155,
          parentVersion: '0.0.2-baseline',
        },
      });
      assert.equal(createRes.statusCode, 201);

      const actRes = await app.inject({
        method: 'POST',
        url: '/v1/skills/trend-resonance/activate',
        payload: { version: 'v2.1.0' },
      });
      assert.equal(actRes.statusCode, 200);
      const actDto = PromptSkillDtoSchema.parse(actRes.json());
      assert.equal(actDto.status, 'active');
      assert.equal(actDto.version, 'v2.1.0');
    } finally {
      await app.close();
    }
  });
});

describe('本地真实 PG decision.prompt_skills 8 套种子落盘与 CH echelonfi.model_decisions 37 列冒烟验证（测试行全清理）', () => {
  it('幂等灌入 8 套基线种子 Skill 到真实 PG，端到端真实写查 CH 37 列并彻底清理测试行', async () => {
    const pool = createPgPool({ schema: 'decision' });
    const chClient = createClickHouseClient({ mode: 'rw' });
    const skillsRepo = new PromptSkillsRepository(pool);
    const decisionRepo = new DecisionRepository(pool);
    const chStore = new ClickHouseConversationStore(chClient);

    const smokeSignalId = `smoke-v2-${randomUUID()}`;
    const smokeTempSkillVersion = `0.0.2-smoke-${Date.now()}`;
    let smokeDecisionId = '';

    try {
      // 1. 幂等灌入 8 套基线种子 Skill（连跑两次验证幂等性）
      await skillsRepo.seedDefaultSkills();
      const secondSeed = await skillsRepo.seedDefaultSkills();
      assert.equal(secondSeed.inserted, 0, '第二次幂等灌入应 0 新增');
      assert.equal(secondSeed.skipped, 8, '第二次幂等灌入应 8 跳过');

      const activeSkills = await skillsRepo.listSkills({ status: 'active' });
      const activeIds = activeSkills.map((s) => s.skillId).sort();
      assert.deepEqual(
        activeIds,
        DEFAULT_DECISION_SKILLS.map((s) => s.skillId).sort(),
        'PG decision.prompt_skills 必须落盘全部 8 套正交活跃 Skill',
      );
      const activeVersion = activeSkills[0]!.version;
      for (const s of activeSkills) {
        assert.equal(s.version, activeVersion);
      }

      // 2. 验证真实 PG 创建临时版本 -> 事务切换激活 -> 切回原活跃版本
      const createdTemp = await skillsRepo.createSkill({
        skillId: 'trend-resonance',
        version: smokeTempSkillVersion,
        name: '冒烟临时版本',
        category: 'trend',
        status: 'draft',
        priority: 70,
        triggerDsl: DEFAULT_DECISION_SKILLS[6]!.triggerDsl as unknown as Record<string, unknown>,
        promptBlockEn: DEFAULT_DECISION_SKILLS[6]!.promptBlockEn,
        counterExamplesEn: DEFAULT_DECISION_SKILLS[6]!.counterExamplesEn,
        incompatibleSkills: [...DEFAULT_DECISION_SKILLS[6]!.incompatibleSkills],
        maxTokens: 155,
        parentVersion: activeVersion,
      });
      assert.equal(createdTemp.status, 'draft');

      const activatedTemp = await skillsRepo.activateSkillVersion(
        'trend-resonance',
        smokeTempSkillVersion,
      );
      assert.equal(activatedTemp.status, 'active');

      const restored = await skillsRepo.activateSkillVersion('trend-resonance', activeVersion);
      assert.equal(restored.status, 'active');

      // 3. 真实端到端 POST /v1/decisions/evaluate（mock Gemini + 真实 PG + 真实 CH 37 列写入与查询）
      const bars1h = makeTrendBars(168, BASE_HOUR, HOUR_MS, 100, 0.004);
      const bars4h = makeTrendBars(48, BASE_4H, 4 * HOUR_MS, 80, 0.014);
      const bars15m = makeTrendBars(32, BASE_15M, 900_000, bars1h[bars1h.length - 1]!.close * 1.01, -0.001);
      const btc1h = makeTrendBars(25, BASE_HOUR, HOUR_MS, 80_000, 0.0005);
      const lastPx = bars1h[bars1h.length - 1]!.close;

      const pitV2 = createRichArrayPitSource({
        fills: { [WHALE]: makePastWinningFills('SOL') },
        candles15m: { SOL: bars15m },
        candles1h: { SOL: bars1h, BTC: btc1h },
        candles4h: { SOL: bars4h },
        funding: {
          SOL: Array.from({ length: 168 }, (_, i) => ({
            timeMs: BASE_HOUR - (167 - i) * HOUR_MS,
            rate: 0.00008,
            premium: 0.0001,
          })),
        },
        mediaCoverageMode: 'full_rss_and_macro',
      });

      const app = Fastify();
      registerDecisionRoutes({
        app,
        config: makeConfig(),
        repo: decisionRepo,
        geminiClient: new GeminiShadowClient('mock-key', {
          decisionsApi: { create: async () => makeV2ModelResponse() as never },
        }),
        richPitSourceFactory: () => pitV2,
        skillsStore: skillsRepo,
        conversationStore: chStore,
        nowFn: () => T0,
        snapshotFetchImpl: async () => new Response('not found', { status: 404 }),
      });

      try {
        const evalRes = await app.inject({
          method: 'POST',
          url: '/v1/decisions/evaluate',
          payload: {
            signalId: smokeSignalId,
            userId: 'smoke-user-1',
            subscriptionId: 'smoke-sub-1',
            network: 'mainnet',
            whaleAddress: WHALE,
            coin: 'SOL',
            action: 'open',
            side: 'buy',
            whalePx: String(Number(lastPx.toFixed(2))),
            whaleSz: '10',
            whaleLeverage: 5,
            riskPreference: 'balanced',
            signalTimeMs: T0 - 500,
            asOfMs: T0,
          },
        });
        assert.equal(evalRes.statusCode, 200);
        const evalBody = EvaluateResponseSchema.parse(evalRes.json());
        smokeDecisionId = evalBody.decisionId;
        assert.equal(evalBody.action, 'follow');
        assert.equal(evalBody.sizeMultiplier, 1.25);
        assert.equal(evalBody.isBoosted, true);
        assert.equal(evalBody.decisionBasis, 'model_conviction_boost');

        // 4. 通过 GET /v1/decisions/conversations 从真实 CH 查回 37 列完整对话记录并断言非空
        const convRes = await app.inject({
          method: 'GET',
          url: `/v1/decisions/conversations?decisionId=${smokeDecisionId}`,
        });
        assert.equal(convRes.statusCode, 200);
        const convPayload = convRes.json() as { items: unknown[]; total: number };
        assert.equal(convPayload.total, 1);
        const dto = ModelConversationDtoSchema.parse(convPayload.items[0]);
        assert.equal(dto.decisionId, smokeDecisionId);
        assert.equal(dto.signalId, smokeSignalId);
        assert.equal(dto.userId, 'smoke-user-1');
        assert.equal(dto.subscriptionId, 'smoke-sub-1');
        assert.equal(dto.mode, 'live');
        assert.deepEqual(dto.matchedSkillIds, ['trend-resonance', 'high-conviction-sizing']);
        assert.deepEqual(dto.skillVersions, [activeVersion, activeVersion]);
        assert.equal(dto.assemblerVersion, '0.0.2-baseline');
        assert.equal(dto.questionsSchemaVersion, '0.0.2-baseline');
        assert.equal(dto.promptHash, evalBody.promptHash);
        assert.ok(dto.featuresJson.length > 200);
        assert.ok(dto.assembledPromptInput.includes('=== [6] ACTIVE DECISION SKILLS'));
        assert.ok(dto.questionsJson.includes('follow_edge'));
        assert.ok(dto.rawAnswersJson.includes('position_tier'));
        assert.ok(dto.rawResponseJson.includes('mock-v2-resp-001'));
        assert.equal(dto.finalAction, 'follow');
        assert.equal(dto.finalSizeMultiplier, 1.25);
        assert.equal(dto.isBoosted, true);
        assert.equal(dto.decisionBasis, 'model_conviction_boost');
      } finally {
        await app.close();
      }
    } finally {
      // 严格清理所有冒烟测试脏数据（仅保留 8 套正式种子 Skill）
      await pool.query(
        `DELETE FROM decision.prompt_skills WHERE skill_id = 'trend-resonance' AND version = $1`,
        [smokeTempSkillVersion],
      );
      await pool.query(`DELETE FROM decision.decisions WHERE signal_id = $1`, [smokeSignalId]);
      if (smokeDecisionId) {
        await chClient.command({
          query: `ALTER TABLE echelonfi.model_decisions DELETE WHERE decision_id = {id:String} SETTINGS mutations_sync = 1`,
          query_params: { id: smokeDecisionId },
        });
        const verifyRes = await chClient.query({
          query: `SELECT count() AS cnt FROM echelonfi.model_decisions WHERE decision_id = {id:String}`,
          query_params: { id: smokeDecisionId },
          format: 'JSONEachRow',
        });
        const rows = await verifyRes.json<{ cnt: string | number }>();
        assert.equal(Number(rows[0]?.cnt ?? -1), 0, 'CH 测试行必须被彻底清理归零');
      }
      await chClient.close();
      await pool.end();
    }
  });
});

describe('decision-service 0.0.2-portfolio 自动路由切换端到端单测', () => {
  it('当活跃 Skill 全部为 0.0.2-portfolio 时，自动切换双槽位精炼 Assembler 与 5 题 Rubric 并完整落盘 37 列', async () => {
    const bars1h = makeTrendBars(168, BASE_HOUR, HOUR_MS, 100, 0.004);
    const bars4h = makeTrendBars(48, BASE_4H, 4 * HOUR_MS, 80, 0.014);
    const bars15m = makeTrendBars(32, BASE_15M, 900_000, bars1h[bars1h.length - 1]!.close * 1.01, -0.001);
    const btc1h = makeTrendBars(25, BASE_HOUR, HOUR_MS, 80_000, 0.0005);
    const lastPx = bars1h[bars1h.length - 1]!.close;

    const pitV2 = createRichArrayPitSource({
      fills: { [WHALE]: makePastWinningFills('SOL') },
      candles15m: { SOL: bars15m },
      candles1h: { SOL: bars1h, BTC: btc1h },
      candles4h: { SOL: bars4h },
      funding: {
        SOL: Array.from({ length: 168 }, (_, i) => ({
          timeMs: BASE_HOUR - (167 - i) * HOUR_MS,
          rate: -0.00004,
          premium: -0.00005,
        })),
      },
      mediaCoverageMode: 'full_rss_and_macro',
    });

    const skillsStore = createInMemoryPromptSkillsStore();
    for (const s of REFINED_BASE_SKILLS) {
      await skillsStore.createSkill({
        skillId: s.skillId,
        version: s.version,
        name: s.name,
        category: s.category,
        status: 'active',
        priority: s.priority,
        triggerDsl: s.triggerDsl as unknown as Record<string, unknown>,
        promptBlockEn: s.promptBlockEn,
        counterExamplesEn: s.counterExamplesEn,
        incompatibleSkills: [...s.incompatibleSkills],
        maxTokens: s.maxTokens,
      });
    }

    const conversationStore = createInMemoryConversationStore();
    const app = Fastify();
    registerDecisionRoutes({
      app,
      config: makeConfig(),
      repo: {
        insertDecision: async (input) => ({
          id: input.id ?? 'dec-v3-1',
          createdAt: new Date(T0).toISOString(),
        }),
        listDecisions: async () => ({ items: [], total: 0 }),
      },
      geminiClient: new GeminiShadowClient('test-key', {
        decisionsApi: { create: async () => makeV2ModelResponse({ edge: 0.86, trap: 0.1, rr: 2.2 }) as never },
      }),
      richPitSourceFactory: () => pitV2,
      skillsStore,
      conversationStore,
      dynamicTickersProvider: () => ['BTC', 'ETH', 'SOL', 'ARB', 'xyz:NVDA', 'STABLE', 'xyz:COST'],
      nowFn: () => T0,
      snapshotFetchImpl: async () => new Response('not found', { status: 404 }),
    });

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/decisions/evaluate',
        payload: {
          signalId: 'sig-v3-fusion-route-1',
          userId: 'u-v3-1',
          subscriptionId: 'sub-v3-1',
          network: 'mainnet',
          whaleAddress: WHALE,
          coin: 'SOL',
          action: 'open',
          side: 'buy',
          whalePx: String(Number(lastPx.toFixed(2))),
          whaleSz: '10',
          whaleLeverage: 5,
          riskPreference: 'balanced',
          signalTimeMs: T0 - 500,
          asOfMs: T0,
        },
      });
      assert.equal(res.statusCode, 200);
      const body = EvaluateResponseSchema.parse(res.json());
      assert.ok(body.matchedSkillIds.length <= 2, '0.0.2-portfolio 必须严格限制 <= 2 个命中 Skill');

      const convRes = await app.inject({
        method: 'GET',
        url: `/v1/decisions/conversations?decisionId=${body.decisionId}`,
      });
      assert.equal(convRes.statusCode, 200);
      const convPayload = convRes.json() as { items: unknown[]; total: number };
      assert.equal(convPayload.total, 1);
      const dto = ModelConversationDtoSchema.parse(convPayload.items[0]);
      assert.equal(dto.assemblerVersion, REFINED_BASE_SKILL_VERSION);
      assert.equal(dto.questionsSchemaVersion, REFINED_BASE_SKILL_VERSION);
      assert.ok(dto.assembledPromptInput.includes('[GATE]'));
      assert.ok(!dto.assembledPromptInput.includes('SOL'), 'Prompt 不得泄露币种名 SOL');
    } finally {
      await app.close();
    }
  });
});
