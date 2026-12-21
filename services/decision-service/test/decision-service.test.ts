import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { EvaluateResponseSchema, type MarketSnapshotDto } from '@echelonfi/contracts';
import {
  createArrayPitSource,
  HOUR_MS,
  MODEL_HANG_GUARD_MS,
  MODEL_UNAVAILABLE_PREFIX,
  PROB_THRESHOLD,
  type DecisionsApi,
  type PitCandle,
  type PitFill,
} from '@echelonfi/decision-core';
import type { DecisionConfig } from '../src/config.js';
import { GeminiShadowClient } from '../src/gemini-shadow.js';
import { resolveMarketSnapshot, validateSnapshotAt } from '../src/intel-client.js';
import { DecisionRepository, type InsertDecisionInput } from '../src/repository.js';
import { registerDecisionRoutes } from '../src/routes.js';

const WHALE = '0x3333333333333333333333333333333333333333' as const;
const T0 = Date.UTC(2026, 2, 20, 14, 30, 0);
const BASE_HOUR = Date.UTC(2026, 2, 20, 14, 0, 0);

function makeClosedBars(count: number, endCloseMs: number): PitCandle[] {
  return Array.from({ length: count }, (_, idx) => {
    const openMs = endCloseMs - (count - idx) * HOUR_MS;
    const close = 100 * (1 + idx * 0.001);
    return { openMs, closeMs: openMs + HOUR_MS, open: close, high: close * 1.002, low: close * 0.998, close };
  });
}

function makePastFills(): PitFill[] {
  return Array.from({ length: 6 }, (_, idx) => ({
    timeMs: T0 - (6 - idx) * 4 * HOUR_MS,
    coin: 'BTC',
    side: idx % 2 === 0 ? 'B' : 'A',
    px: 85_000,
    sz: 0.2,
    closedPnl: idx === 0 ? -20 : 120,
  }));
}

function makeAnswers(opts: { prob: number; ratio: string; omit?: string[] }) {
  const all: Record<string, unknown> = {
    allow_conservative: { type: 'noul', noul: opts.prob },
    allow_balanced: { type: 'noul', noul: opts.prob },
    allow_aggressive: { type: 'noul', noul: opts.prob },
    risk_level: { type: 'score', score: 1 },
    position_ratio: { type: 'choice', choice: opts.ratio },
    market_regime: { type: 'choice', choice: 'uptrend' },
  };
  for (const k of opts.omit ?? []) delete all[k];
  return all;
}

function makeConfig(overrides: Partial<DecisionConfig> = {}): DecisionConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    network: 'testnet',
    intelServiceUrl: 'http://127.0.0.1:1',
    intelFetchTimeoutMs: 5_000,
    maxSnapshotAgeMs: 120_000,
    geminiApiKey: 'test-key',
    shadowMode: false,
    modelVersion: 'decision-core-v1+gemini-decision-2',
    allowedCoins: new Set(['BTC', 'ETH']),
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MarketSnapshotDto> = {}): MarketSnapshotDto {
  return {
    coin: 'BTC',
    network: 'testnet',
    markPx: '85000',
    midPx: '85000.5',
    fundingRate: '0.0001',
    openInterest: '100000',
    dayNtlVlm: '5000000',
    volatility1h: 0.01,
    hlCexSpreadBps: 1.2,
    regime: 'uptrend',
    snapshotTime: new Date(T0 - 15_000).toISOString(),
    ...overrides,
  };
}

function makeBasePayload(overrides: Record<string, unknown> = {}) {
  return {
    signalId: 'sig-1',
    network: 'testnet',
    whaleAddress: WHALE,
    coin: 'BTC',
    action: 'open',
    side: 'buy',
    whalePx: '85000',
    whaleSz: '0.2',
    whaleLeverage: 5,
    riskPreference: 'balanced',
    signalTimeMs: T0 - 500,
    asOfMs: T0,
    ...overrides,
  };
}

async function createTestApp(opts: {
  decisionsApi?: DecisionsApi | null;
  hangGuardMs?: number;
  config?: Partial<DecisionConfig>;
  fills?: PitFill[];
  candles?: PitCandle[];
  fundingRate?: number;
  nowMs?: number;
  snapshotFetchImpl?: typeof fetch;
}) {
  const inserted: InsertDecisionInput[] = [];
  const app = Fastify();
  const pit = createArrayPitSource({
    fills: { [WHALE]: opts.fills ?? makePastFills() },
    candles1h: { BTC: opts.candles ?? makeClosedBars(25, BASE_HOUR) },
    funding: { BTC: [{ timeMs: BASE_HOUR, rate: opts.fundingRate ?? 0.0001 }] },
  });
  const geminiClient =
    opts.decisionsApi === null
      ? new GeminiShadowClient(null)
      : new GeminiShadowClient('test-key', {
          decisionsApi: opts.decisionsApi,
          hangGuardMs: opts.hangGuardMs,
        });
  registerDecisionRoutes({
    app,
    config: makeConfig(opts.config),
    repo: {
      insertDecision: async (input) => {
        inserted.push(input);
        return { id: `dec-${inserted.length}`, createdAt: new Date(opts.nowMs ?? T0).toISOString() };
      },
      listDecisions: async () => ({ items: [], total: 0 }),
    },
    geminiClient,
    pitSourceFactory: () => pit,
    nowFn: () => opts.nowMs ?? T0,
    snapshotFetchImpl:
      opts.snapshotFetchImpl ??
      (async () => new Response(JSON.stringify(makeSnapshot()), { status: 200 })),
  });
  return { app, inserted };
}

describe('decision-service 无延迟预算 + decision-core 统一裁决', () => {
  it('防挂死兜底为 60s（非延迟预算），三档概率门槛符合规范', () => {
    assert.equal(MODEL_HANG_GUARD_MS, 60_000);
    assert.deepEqual(PROB_THRESHOLD, { conservative: 0.6, balanced: 0.45, aggressive: 0.3 });
  });

  it('慢于旧 300ms 延迟预算的真实模型响应照常采纳，完整记录匿名提示词与时点审计字段', async () => {
    const { app, inserted } = await createTestApp({
      decisionsApi: {
        create: async () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ answers: makeAnswers({ prob: 0.72, ratio: '75%' }) } as never), 350),
          ),
      },
    });
    try {
      const res = await app.inject({ method: 'POST', url: '/v1/evaluate', payload: makeBasePayload() });
      assert.equal(res.statusCode, 200);
      const body = EvaluateResponseSchema.parse(res.json());
      assert.equal(body.action, 'reduce');
      assert.equal(body.sizeMultiplier, 0.75);
      assert.equal(body.degradedToRuleLayer, false);
      assert.equal(body.asOfMs, T0);
      assert.equal(body.signalTimeMs, T0 - 500);
      assert.equal(body.snapshotTime, new Date(T0 - 15_000).toISOString());
      assert.ok(body.shadowModel?.latencyMs && body.shadowModel.latencyMs >= 300);
      assert.ok(body.shadowModel?.promptInput?.includes('EVALUATION QUESTIONS'));
      assert.ok(!body.shadowModel?.promptInput?.includes('BTC'), '提示词不得包含真实币种名');
      assert.ok(!body.shadowModel?.promptInput?.includes(WHALE), '提示词不得包含真实地址');
      assert.ok((body.shadowModel?.rawFeedback as { answers?: unknown }).answers);
      assert.equal(inserted.length, 1);
      assert.equal(inserted[0]!.asOfMs, T0);
      assert.equal(inserted[0]!.snapshotTime, new Date(T0 - 15_000).toISOString());
    } finally {
      await app.close();
    }
  });

  it('按用户风险偏好门槛裁决（conservative 0.60 / balanced 0.45 / aggressive 0.30），模型建议 0% 则 skip', async () => {
    let prob = 0.59;
    let ratio = '100%';
    const { app } = await createTestApp({
      decisionsApi: { create: async () => ({ answers: makeAnswers({ prob, ratio }) }) as never },
    });
    try {
      const evalPref = async (riskPreference: string, p: number, r = '50%') => {
        prob = p;
        ratio = r;
        const res = await app.inject({
          method: 'POST',
          url: '/v1/evaluate',
          payload: makeBasePayload({ riskPreference }),
        });
        return EvaluateResponseSchema.parse(res.json());
      };
      assert.equal((await evalPref('conservative', 0.59)).action, 'skip');
      assert.equal((await evalPref('conservative', 0.6)).action, 'reduce');
      assert.equal((await evalPref('balanced', 0.44)).action, 'skip');
      assert.equal((await evalPref('balanced', 0.45)).action, 'reduce');
      assert.equal((await evalPref('aggressive', 0.29)).action, 'skip');
      assert.equal((await evalPref('aggressive', 0.3, '100%')).action, 'follow');
      assert.equal((await evalPref('aggressive', 0.9, '0%')).action, 'skip');
    } finally {
      await app.close();
    }
  });

  it('硬风控否决（币种不可交易 / 锦鲤淘汰 / 极端资金费）优先于模型放行', async () => {
    const okApi: DecisionsApi = {
      create: async () => ({ answers: makeAnswers({ prob: 0.99, ratio: '100%' }) }) as never,
    };
    const { app } = await createTestApp({ decisionsApi: okApi, fundingRate: 0.0001 });
    try {
      const badCoin = EvaluateResponseSchema.parse(
        (await app.inject({ method: 'POST', url: '/v1/evaluate', payload: makeBasePayload({ coin: 'DOGE' }) })).json(),
      );
      assert.equal(badCoin.action, 'skip');
      assert.equal(badCoin.ruleLayer.hardVeto, true);

      const demoted = EvaluateResponseSchema.parse(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/evaluate',
            payload: makeBasePayload({ whaleStatus: 'demoted' }),
          })
        ).json(),
      );
      assert.equal(demoted.action, 'skip');
      assert.equal(demoted.ruleLayer.hardVeto, true);
    } finally {
      await app.close();
    }

    const { app: appFunding } = await createTestApp({ decisionsApi: okApi, fundingRate: 0.002 });
    try {
      const extreme = EvaluateResponseSchema.parse(
        (await appFunding.inject({ method: 'POST', url: '/v1/evaluate', payload: makeBasePayload() })).json(),
      );
      assert.equal(extreme.action, 'skip');
      assert.equal(extreme.ruleLayer.hardVeto, true);
    } finally {
      await appFunding.close();
    }
  });

  it('无 key / SDK 报错 / 解析失败 / 防挂死兜底：一律保守 skip，reason 与 errorMessage 明确标注', async () => {
    const cases: Array<{ name: string; opts: Parameters<typeof createTestApp>[0] }> = [
      { name: 'no_api_key', opts: { decisionsApi: null } },
      {
        name: 'sdk_error',
        opts: {
          decisionsApi: {
            create: async () => {
              throw new Error('503 key=AIzaSySECRETSECRETSECRETSECRET');
            },
          },
        },
      },
      {
        name: 'parse_error',
        opts: {
          decisionsApi: {
            create: async () =>
              ({ answers: makeAnswers({ prob: 0.9, ratio: '100%', omit: ['allow_balanced'] }) }) as never,
          },
        },
      },
      {
        name: 'hang_guard',
        opts: {
          decisionsApi: { create: () => new Promise(() => {}) },
          hangGuardMs: 40,
        },
      },
    ];

    for (const c of cases) {
      const { app } = await createTestApp(c.opts);
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/evaluate',
          payload: makeBasePayload({ riskPreference: 'balanced' }),
        });
        assert.equal(res.statusCode, 200, c.name);
        const body = EvaluateResponseSchema.parse(res.json());
        assert.equal(body.action, 'skip', c.name);
        assert.equal(body.sizeMultiplier, 0, c.name);
        assert.equal(body.degradedToRuleLayer, false, c.name);
        assert.ok(body.reason.includes(MODEL_UNAVAILABLE_PREFIX), c.name);
        assert.ok(body.shadowModel?.errorMessage?.startsWith(MODEL_UNAVAILABLE_PREFIX), c.name);
        assert.ok(!body.shadowModel?.errorMessage?.includes('AIzaSySECRET'), c.name);
        assert.ok(body.shadowModel?.promptInput?.includes('EVALUATION QUESTIONS'), c.name);
      } finally {
        await app.close();
      }
    }
  });
});

describe('decision-service 时点校验、快照新鲜度与零迁移日志审计', () => {
  it('拒绝晚于当前时间 >5s 的未来 asOfMs，且历史时点请求绝不拉取当前 intel 快照', async () => {
    let intelCalls = 0;
    const { app } = await createTestApp({
      nowMs: T0,
      decisionsApi: {
        create: async () => ({ answers: makeAnswers({ prob: 0.8, ratio: '100%' }) }) as never,
      },
      snapshotFetchImpl: async () => {
        intelCalls += 1;
        return new Response(JSON.stringify(makeSnapshot()), { status: 200 });
      },
    });
    try {
      const futureRes = await app.inject({
        method: 'POST',
        url: '/v1/evaluate',
        payload: makeBasePayload({ asOfMs: T0 + 10_000 }),
      });
      assert.equal(futureRes.statusCode, 400);

      // 历史回放时点（1 天前）：绝不能调用 intel-service 拉取当前快照
      const histAsOf = T0 - 24 * HOUR_MS;
      const histRes = await app.inject({
        method: 'POST',
        url: '/v1/evaluate',
        payload: makeBasePayload({ asOfMs: histAsOf, signalTimeMs: histAsOf - 1000 }),
      });
      assert.equal(histRes.statusCode, 200);
      const body = EvaluateResponseSchema.parse(histRes.json());
      assert.equal(intelCalls, 0, '历史时点绝不允许拉取当前 intel 快照');
      assert.equal(body.snapshotTime, null);
      assert.ok(body.reason.includes('历史时点决策'));
    } finally {
      await app.close();
    }
  });

  it('快照时间校验：拒绝未来快照、超龄快照与跨网络快照', async () => {
    const futureCheck = validateSnapshotAt(
      makeSnapshot({ snapshotTime: new Date(T0 + 1_000).toISOString() }),
      { asOfMs: T0, expectedNetwork: 'testnet', maxSnapshotAgeMs: 120_000 },
    );
    assert.equal(futureCheck.ok, false);
    if (!futureCheck.ok) assert.equal(futureCheck.source, 'rejected_future');

    const staleCheck = validateSnapshotAt(
      makeSnapshot({ snapshotTime: new Date(T0 - 300_000).toISOString() }),
      { asOfMs: T0, expectedNetwork: 'testnet', maxSnapshotAgeMs: 120_000 },
    );
    assert.equal(staleCheck.ok, false);
    if (!staleCheck.ok) assert.equal(staleCheck.source, 'rejected_stale');

    const netCheck = validateSnapshotAt(makeSnapshot({ network: 'mainnet' }), {
      asOfMs: T0,
      expectedNetwork: 'testnet',
      maxSnapshotAgeMs: 120_000,
    });
    assert.equal(netCheck.ok, false);
    if (!netCheck.ok) assert.equal(netCheck.source, 'rejected_network_mismatch');

    const resolved = await resolveMarketSnapshot({
      provided: makeSnapshot({ snapshotTime: new Date(T0 + 5_000).toISOString() }),
      coin: 'BTC',
      network: 'testnet',
      intelServiceUrl: 'http://127.0.0.1:1',
      timeoutMs: 1000,
      asOfMs: T0,
      maxSnapshotAgeMs: 120_000,
      nowMs: T0,
      logger: { warn: () => {} },
    });
    assert.equal(resolved.snapshot, null);
    assert.equal(resolved.snapshotTime, null);
  });

  it('未来投毒测试：篡改 asOfMs 之后的成交与未收盘 K 线，发给模型的提示词逐字节一致', async () => {
    const capturedPrompts: string[] = [];
    const capturingApi: DecisionsApi = {
      create: async (req) => {
        capturedPrompts.push(String(req.input));
        return { answers: makeAnswers({ prob: 0.8, ratio: '100%' }) } as never;
      },
    };
    const clean = await createTestApp({ decisionsApi: capturingApi });
    const poisoned = await createTestApp({
      decisionsApi: capturingApi,
      fills: [
        ...makePastFills(),
        { timeMs: T0, coin: 'BTC', side: 'A', px: 99_999, sz: 100, closedPnl: -999_999 },
      ],
      candles: [
        ...makeClosedBars(25, BASE_HOUR),
        { openMs: BASE_HOUR, closeMs: BASE_HOUR + HOUR_MS, open: 105, high: 999, low: 50, close: 999 },
      ],
    });
    try {
      await clean.app.inject({ method: 'POST', url: '/v1/evaluate', payload: makeBasePayload() });
      await poisoned.app.inject({ method: 'POST', url: '/v1/evaluate', payload: makeBasePayload() });
      assert.equal(capturedPrompts.length, 2);
      assert.equal(capturedPrompts[1], capturedPrompts[0]);
    } finally {
      await clean.app.close();
      await poisoned.app.close();
    }
  });

  it('DecisionRepository 零表结构变更：_audit 写入 rule_layer_result 并可在 listDecisions 还原', async () => {
    const storedRows: Array<Record<string, unknown>> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO decision.decisions')) {
          const row = {
            id: 'row-1',
            signal_id: params[0],
            network: params[1],
            whale_address: params[2],
            coin: params[3],
            action: params[4],
            size_multiplier: params[5],
            risk_level: params[6],
            shadow_mode: params[7],
            degraded_to_rule_layer: params[8],
            reason: params[9],
            model_version: params[10],
            latency_ms: params[11],
            rule_layer_result: JSON.parse(String(params[12])),
            shadow_model_result: params[13] ? JSON.parse(String(params[13])) : null,
            created_at: new Date(T0),
          };
          storedRows.push(row);
          return { rows: [{ id: row.id, created_at: row.created_at }] };
        }
        if (sql.includes('COUNT(*)')) {
          return { rows: [{ total: String(storedRows.length) }] };
        }
        return { rows: storedRows };
      },
    };
    const repo = new DecisionRepository(mockPool as never);
    await repo.insertDecision({
      signalId: 'sig-audit',
      network: 'testnet',
      whaleAddress: WHALE,
      coin: 'BTC',
      action: 'follow',
      sizeMultiplier: 1,
      riskLevel: 2,
      shadowMode: false,
      degradedToRuleLayer: false,
      reason: 'ok',
      modelVersion: 'decision-core-v1+gemini-decision-2',
      latencyMs: 500,
      ruleLayer: { passed: true, hardVeto: false, vetoReason: null, baseScore: 100, baseSizeMultiplier: 1 },
      shadowModel: null,
      asOfMs: T0,
      signalTimeMs: T0 - 500,
      snapshotTime: new Date(T0 - 15_000).toISOString(),
      features: { asOfMs: T0 },
    });

    const list = await repo.listDecisions({ limit: 10, offset: 0 });
    assert.equal(list.total, 1);
    assert.equal(list.items[0]!.asOfMs, T0);
    assert.equal(list.items[0]!.signalTimeMs, T0 - 500);
    assert.equal(list.items[0]!.snapshotTime, new Date(T0 - 15_000).toISOString());
    assert.deepEqual(list.items[0]!.features, { asOfMs: T0 });
    assert.equal('_audit' in (list.items[0]!.ruleLayer as Record<string, unknown>), false);
  });
});
