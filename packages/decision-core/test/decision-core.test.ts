import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildDecisionFeatures,
  buildDecisionFeaturesSync,
  buildPrompt,
  classifyAssetClass,
  combineDecision,
  createArrayPitSource,
  createHlHttpPitSource,
  evaluateRules,
  evaluateWithModel,
  HOUR_MS,
  MODEL_HANG_GUARD_MS,
  MODEL_UNAVAILABLE_PREFIX,
  PROB_THRESHOLD,
  type DecisionsApi,
  type PitCandle,
  type PitFill,
  type PitFunding,
  type PointInTimeSource,
} from '../src/index.js';

const WHALE = '0xAbCdEf0123456789AbCdEf0123456789AbCdEf01' as const;
const T0 = Date.UTC(2026, 2, 15, 12, 30, 0); // 12:30:00Z，处于 [12:00, 13:00) K 线内
const BASE_HOUR = Date.UTC(2026, 2, 15, 12, 0, 0);

function makeClosedBars(count: number, endCloseMs: number, basePx = 100): PitCandle[] {
  const bars: PitCandle[] = [];
  for (let i = count; i >= 1; i -= 1) {
    const openMs = endCloseMs - i * HOUR_MS;
    const close = basePx * (1 + (count - i) * 0.002);
    bars.push({
      openMs,
      closeMs: openMs + HOUR_MS,
      open: close * 0.999,
      high: close * 1.003,
      low: close * 0.997,
      close,
    });
  }
  return bars;
}

function makePastFills(): PitFill[] {
  return Array.from({ length: 6 }, (_, idx) => ({
    timeMs: T0 - (6 - idx) * 6 * HOUR_MS,
    coin: 'BTC',
    side: idx % 2 === 0 ? 'B' : 'A',
    px: 88_123.45,
    sz: 0.5,
    closedPnl: idx % 3 === 0 ? -50 : 200,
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

describe('decision-core 时点截断与未来投毒不变量', () => {
  it('未来成交、未收盘 K 线、未来资金费被极端篡改时，特征/提示词/规则输出逐字节一致', async () => {
    const pastFills = makePastFills();
    const pastBars = makeClosedBars(25, BASE_HOUR);
    const pastFunding: PitFunding[] = [{ timeMs: BASE_HOUR, rate: 0.0001 }];

    const cleanSrc = createArrayPitSource({
      fills: { [WHALE.toLowerCase()]: pastFills },
      candles1h: { BTC: pastBars },
      funding: { BTC: pastFunding },
    });

    // 故意构造一个「不做任何截断、把未来数据全吐出来」的恶劣数据源，验证 enforcePointInTime 兜底
    const leakyPoisonedSrc: PointInTimeSource = {
      async whaleFills() {
        return [
          ...pastFills,
          // 恰好等于 asOfMs 以及之后的大额亏损平仓（若泄露会把 winRate/PF 打穿）
          { timeMs: T0, coin: 'BTC', side: 'A', px: 99_999, sz: 100, closedPnl: -999_999 },
          { timeMs: T0 + 1000, coin: 'BTC', side: 'A', px: 10_000, sz: 500, closedPnl: -888_888 },
        ];
      },
      async closedCandles() {
        return [
          ...pastBars,
          // 包含 T0（12:30）但 13:00 才收盘的进行中 K 线，故意给 10 倍暴涨 close
          {
            openMs: BASE_HOUR,
            closeMs: BASE_HOUR + HOUR_MS,
            open: 105,
            high: 999,
            low: 100,
            close: 999,
          },
          // 即使调用方伪造 closeMs = BASE_HOUR + 3599999（HL T 字段），也必须等整点收盘
          {
            openMs: BASE_HOUR,
            closeMs: BASE_HOUR + HOUR_MS - 1,
            open: 105,
            high: 888,
            low: 100,
            close: 888,
          },
        ];
      },
      async fundingAt() {
        // 返回未来的极端资金费（若泄露会触发硬风控否决）
        return { timeMs: T0 + 1, rate: 0.05 };
      },
    };

    const signal = {
      whale: WHALE,
      coin: 'BTC',
      side: 'buy' as const,
      action: 'open' as const,
      whalePx: 88_123.45,
      whaleSz: 1.0,
      whaleLeverage: 5,
      asOfMs: T0,
    };

    const fClean = await buildDecisionFeatures(cleanSrc, signal);
    const fPoison = await buildDecisionFeatures(leakyPoisonedSrc, signal);

    // 恶劣源的 fundingAt 返回未来记录，enforcePointInTime 应过滤为 null；
    // 验证 fills 和 candles 构造出的 koi / market(除 funding) 完全一致
    assert.deepEqual(fPoison.koi, fClean.koi);
    assert.equal(fPoison.market.ret6h, fClean.market.ret6h);
    assert.equal(fPoison.market.vol24h, fClean.market.vol24h);
    assert.equal(fPoison.market.regime, fClean.market.regime);
    assert.equal(fPoison.market.lastBarCloseMs, BASE_HOUR);
    assert.equal(fPoison.market.fundingRate, null);

    // 再用带历史+未来混合数据的 ArrayPitSource 做全量逐字节比对
    const arrayPoisonedSrc = createArrayPitSource({
      fills: {
        [WHALE.toLowerCase()]: [
          ...pastFills,
          { timeMs: T0, coin: 'BTC', side: 'A', px: 50_000, sz: 99, closedPnl: -999_999 },
          { timeMs: T0 + 60_000, coin: 'BTC', side: 'A', px: 50_000, sz: 99, closedPnl: -999_999 },
        ],
      },
      candles1h: {
        BTC: [
          ...pastBars,
          { openMs: BASE_HOUR, closeMs: BASE_HOUR + HOUR_MS, open: 105, high: 999, low: 50, close: 999 },
        ],
      },
      funding: {
        BTC: [...pastFunding, { timeMs: T0 + 1, rate: 0.05 }],
      },
    });
    const fArrPoison = await buildDecisionFeatures(arrayPoisonedSrc, signal);
    assert.deepEqual(fArrPoison, fClean);
    assert.deepEqual(buildPrompt(fArrPoison, 'balanced'), buildPrompt(fClean, 'balanced'));
    assert.deepEqual(
      evaluateRules(fArrPoison, { riskPreference: 'balanced', allowedCoins: new Set(['BTC']) }),
      evaluateRules(fClean, { riskPreference: 'balanced', allowedCoins: new Set(['BTC']) }),
    );
  });

  it('提示词匿名化：不含币种、地址、绝对日期、绝对价格或绝对数量', async () => {
    const src = createArrayPitSource({
      fills: { [WHALE.toLowerCase()]: makePastFills() },
      candles1h: { SOL: makeClosedBars(25, BASE_HOUR, 173.45) },
      funding: { SOL: [{ timeMs: BASE_HOUR, rate: 0.00012 }] },
    });
    const f = await buildDecisionFeatures(src, {
      whale: WHALE,
      coin: 'SOL',
      side: 'sell',
      action: 'add',
      whalePx: 88_123.45,
      whaleSz: 42.19,
      whaleLeverage: 7,
      asOfMs: T0,
    });
    const { input, promptInput } = buildPrompt(f, 'conservative');
    for (const forbidden of ['SOL', 'sol', WHALE, WHALE.toLowerCase(), '0xabcd', '2026', '88123', '88,123', '173.45', '42.19']) {
      assert.ok(!promptInput.includes(forbidden), `提示词不得包含敏感/记忆泄露字段: ${forbidden}`);
    }
    assert.ok(input.includes('30min ago'), '应使用相对时间表示最近收盘 K 线');
    assert.ok(input.includes('ADD SHORT on a major perpetual asset'));
    assert.ok(promptInput.includes('EVALUATION QUESTIONS'));
    assert.equal(classifyAssetClass('BTC'), 'major');
    assert.equal(classifyAssetClass('PEPE'), 'altcoin');
    assert.equal(classifyAssetClass('xyz:TSLA'), 'HIP-3');
  });

  it('buildDecisionFeaturesSync 与异步版结果一致，支持乱序二分查找及 dataStartMsByWhale', async () => {
    const fills = [...makePastFills()].reverse(); // 故意乱序
    const bars = [...makeClosedBars(25, BASE_HOUR)].reverse();
    const src = createArrayPitSource({
      fills: { [WHALE]: fills },
      candles1h: { btc: bars },
      funding: { btc: [{ timeMs: BASE_HOUR, rate: 0.0001 }] },
      dataStartMsByWhale: { [WHALE]: T0 - 12 * 86_400_000 },
    });
    const signal = {
      whale: WHALE,
      coin: 'BTC',
      side: 'buy' as const,
      action: 'open' as const,
      whalePx: 88_123.45,
      whaleSz: 0.5,
      asOfMs: T0,
    };
    const syncF = buildDecisionFeaturesSync(src, signal);
    const asyncF = await buildDecisionFeatures(src, signal);
    assert.deepEqual(syncF, asyncF);
    // 6 笔成交分布在 12 天覆盖窗口内 -> 6 / 12 = 0.5 次/天
    assert.equal(syncF.koi.tradesPerDay, 0.5);
  });

  it('decision-core 源码中禁止调用 Date.now() 或 new Date()', () => {
    const srcDir = path.resolve(import.meta.dirname, '../src');
    for (const file of fs.readdirSync(srcDir)) {
      if (!file.endsWith('.ts')) continue;
      const content = fs.readFileSync(path.join(srcDir, file), 'utf8');
      assert.ok(!/\bDate\.now\s*\(/.test(content), `${file} 不得调用 Date.now()`);
      assert.ok(!/\bnew\s+Date\s*\(/.test(content), `${file} 不得调用 new Date()`);
    }
  });
});

describe('decision-core 规则硬否决、无延迟预算模型调用与合成', () => {
  const baseFeatures = async () => {
    const src = createArrayPitSource({
      fills: { [WHALE.toLowerCase()]: makePastFills() },
      candles1h: { BTC: makeClosedBars(25, BASE_HOUR) },
      funding: { BTC: [{ timeMs: BASE_HOUR, rate: 0.0001 }] },
    });
    return buildDecisionFeatures(src, {
      whale: WHALE,
      coin: 'BTC',
      side: 'buy',
      action: 'open',
      whalePx: 88_123.45,
      whaleSz: 0.5,
      asOfMs: T0,
    });
  };

  it('防挂死兜底为 60s（非延迟预算），三档概率门槛符合规范', () => {
    assert.equal(MODEL_HANG_GUARD_MS, 60_000);
    assert.deepEqual(PROB_THRESHOLD, { conservative: 0.6, balanced: 0.45, aggressive: 0.3 });
  });

  it('规则层仅做硬风控否决（币种/状态/极端资金费）', async () => {
    const f = await baseFeatures();
    assert.equal(evaluateRules(f, { riskPreference: 'balanced', allowedCoins: new Set(['BTC']) }).hardVeto, false);
    assert.equal(evaluateRules(f, { riskPreference: 'balanced', allowedCoins: new Set(['ETH']) }).hardVeto, true);
    assert.equal(evaluateRules(f, { riskPreference: 'balanced', whaleStatus: 'demoted' }).hardVeto, true);
    const extremeFunding = { ...f, market: { ...f.market, fundingRate: -0.0015 } };
    assert.equal(evaluateRules(extremeFunding, { riskPreference: 'aggressive' }).hardVeto, true);
  });

  it('模型结果 + 用户门槛合成；无 key / 报错 / 解析失败 / 防挂死一律保守 skip', async () => {
    const f = await baseFeatures();
    const prompt = buildPrompt(f, 'conservative');
    const okRule = { hardVeto: false, vetoReasons: [] };

    // 无 API key
    const noKey = await evaluateWithModel(null, prompt, 'conservative');
    assert.equal(noKey.status, 'no_api_key');
    assert.ok(noKey.errorMessage?.startsWith(MODEL_UNAVAILABLE_PREFIX));
    assert.equal(combineDecision(okRule, noKey, 'conservative').action, 'skip');

    // SDK 报错含密钥脱敏
    const failApi: DecisionsApi = {
      create: async () => {
        throw new Error('401 key=AIzaSyTESTTESTTESTTESTTESTTEST custom-secret');
      },
    };
    const errVerdict = await evaluateWithModel(failApi, prompt, 'balanced', { redactApiKey: 'custom-secret' });
    assert.equal(errVerdict.status, 'error');
    assert.ok(errVerdict.errorMessage?.startsWith(MODEL_UNAVAILABLE_PREFIX));
    assert.ok(!errVerdict.errorMessage?.includes('AIzaSyTEST'));
    assert.ok(!errVerdict.errorMessage?.includes('custom-secret'));
    assert.equal(combineDecision(okRule, errVerdict, 'balanced').action, 'skip');

    // 缺少用户档位回答 -> 解析失败 -> skip（不得借用 balanced）
    const partialApi: DecisionsApi = {
      create: async () =>
        ({ answers: makeAnswers({ prob: 0.9, ratio: '100%', omit: ['allow_conservative'] }) }) as never,
    };
    const parseErr = await evaluateWithModel(partialApi, prompt, 'conservative');
    assert.equal(parseErr.status, 'parse_error');
    assert.ok(parseErr.errorMessage?.startsWith(MODEL_UNAVAILABLE_PREFIX));
    assert.equal(combineDecision(okRule, parseErr, 'conservative').action, 'skip');

    // 防挂死兜底（注入 40ms 验证）
    const hangApi: DecisionsApi = { create: () => new Promise(() => {}) };
    const hung = await evaluateWithModel(hangApi, prompt, 'aggressive', { hangGuardMs: 40 });
    assert.equal(hung.status, 'hang_guard');
    assert.equal(combineDecision(okRule, hung, 'aggressive').action, 'skip');

    // 正常响应：高于门槛采纳模型仓位系数，低于门槛或 0% 跳过，硬否决优先
    const goodApi = (prob: number, ratio: string): DecisionsApi => ({
      create: async () => ({ answers: makeAnswers({ prob, ratio }) }) as never,
    });
    const ok50 = await evaluateWithModel(goodApi(0.6, '50%'), prompt, 'conservative');
    assert.deepEqual(combineDecision(okRule, ok50, 'conservative'), {
      action: 'reduce',
      sizeMultiplier: 0.5,
      basis: 'model',
      threshold: 0.6,
    });
    const low = await evaluateWithModel(goodApi(0.59, '100%'), prompt, 'conservative');
    assert.equal(combineDecision(okRule, low, 'conservative').action, 'skip');
    const vetoed = combineDecision({ hardVeto: true, vetoReasons: ['币种禁止'] }, ok50, 'aggressive');
    assert.equal(vetoed.action, 'skip');
    assert.equal(vetoed.basis, 'hard_veto');
  });

  it('parseModelAnswers 严格拒绝 null / 空串 / boolean 隐式转 0，防止异常响应误判为 0 概率或 L1 低风险', async () => {
    const f = await baseFeatures();
    const prompt = buildPrompt(f, 'balanced');
    const okRule = { hardVeto: false, vetoReasons: [] };

    for (const badVal of [null, '', '   ', false, true, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badProbApi: DecisionsApi = {
        create: async () =>
          ({
            answers: {
              ...makeAnswers({ prob: 0.8, ratio: '100%' }),
              allow_balanced: { type: 'noul', noul: badVal },
            },
          }) as never,
      };
      const v = await evaluateWithModel(badProbApi, prompt, 'balanced');
      assert.equal(v.status, 'parse_error', `allow_balanced.noul=${String(badVal)} 必须触发 parse_error`);
      assert.equal(combineDecision(okRule, v, 'balanced').action, 'skip');
    }

    // risk_level.score 为 null / "" / false 时不得隐式转成 0+1=1（最低风险），应解析为 null
    for (const badRisk of [null, '', '  ', false, true]) {
      const badRiskApi: DecisionsApi = {
        create: async () =>
          ({
            answers: {
              ...makeAnswers({ prob: 0.8, ratio: '100%' }),
              risk_level: { type: 'score', score: badRisk },
            },
          }) as never,
      };
      const v = await evaluateWithModel(badRiskApi, prompt, 'balanced');
      assert.equal(v.status, 'ok');
      assert.equal(v.riskScore1To5, null, `risk_level.score=${String(badRisk)} 不得隐式转 0 变成 L1`);
    }

    // 合法 0 与非空数值串照常解析
    const stringNumApi: DecisionsApi = {
      create: async () =>
        ({
          answers: {
            ...makeAnswers({ prob: 0.72, ratio: '75%' }),
            allow_balanced: { type: 'noul', noul: ' 0.72 ' },
            risk_level: { type: 'score', score: '0' },
          },
        }) as never,
    };
    const okStr = await evaluateWithModel(stringNumApi, prompt, 'balanced');
    assert.equal(okStr.status, 'ok');
    assert.equal(okStr.followProbability, 0.72);
    assert.equal(okStr.riskScore1To5, 1);
  });

  it('createHlHttpPitSource 正确向 HL info 查询并按 asOfMs 截断', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (body.type === 'userFillsByTime') {
        return new Response(
          JSON.stringify([
            { coin: 'BTC', side: 'B', px: '88000', sz: '0.2', time: T0 - HOUR_MS, closedPnl: '120', tid: 1 },
            { coin: 'BTC', side: 'A', px: '99000', sz: '0.2', time: T0 + 1000, closedPnl: '-500', tid: 2 },
          ]),
        );
      }
      if (body.type === 'candleSnapshot') {
        const bars = makeClosedBars(8, BASE_HOUR).map((b) => ({
          t: b.openMs,
          o: String(b.open),
          h: String(b.high),
          l: String(b.low),
          c: String(b.close),
        }));
        bars.push({ t: BASE_HOUR, o: '105', h: '999', l: '100', c: '999' });
        return new Response(JSON.stringify(bars));
      }
      return new Response(
        JSON.stringify([
          { fundingRate: '0.0002', time: BASE_HOUR },
          { fundingRate: '0.09', time: T0 + 100 },
        ]),
      );
    };

    const src = createHlHttpPitSource({ network: 'mainnet', fetchImpl: mockFetch });
    const f = await buildDecisionFeatures(src, {
      whale: WHALE,
      coin: 'BTC',
      side: 'buy',
      action: 'open',
      whalePx: 88_000,
      whaleSz: 0.2,
      asOfMs: T0,
    });
    assert.equal(requests.length, 3);
    const fillReq = requests.find((r) => r.type === 'userFillsByTime');
    assert.equal(fillReq?.aggregateByTime, true, 'userFillsByTime 应启用 aggregateByTime 减少碎单截断');
    assert.equal(f.koi.fillCount, 1, '未来成交 tid=2 应被截断');
    assert.equal(f.market.lastBarCloseMs, BASE_HOUR, '未收盘 K 线应被截断');
    assert.equal(f.market.fundingRate, 0.0002, '未来资金费应被截断');
  });

  it('createHlHttpPitSource 高频触顶时按 30d -> 7d -> 24h 阶梯收窄，确保拿到近端成交', async () => {
    const fillStarts: number[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { type: string; startTime?: number };
      if (body.type === 'userFillsByTime') {
        const st = body.startTime!;
        fillStarts.push(st);
        // 第 1 次（30d 前）与第 2 次（7d 前）均在窗口前段打满 limit=2；第 3 次（24h 内）返回紧邻 T0 的成交
        if (fillStarts.length === 1) {
          return new Response(
            JSON.stringify([
              { coin: 'BTC', side: 'B', px: '80000', sz: '0.1', time: st + 1000, closedPnl: '10', tid: 1 },
              { coin: 'BTC', side: 'A', px: '80000', sz: '0.1', time: st + 2000, closedPnl: '10', tid: 2 },
            ]),
          );
        }
        if (fillStarts.length === 2) {
          return new Response(
            JSON.stringify([
              { coin: 'BTC', side: 'B', px: '82000', sz: '0.1', time: st + 1000, closedPnl: '20', tid: 3 },
              { coin: 'BTC', side: 'A', px: '82000', sz: '0.1', time: st + 2000, closedPnl: '20', tid: 4 },
            ]),
          );
        }
        return new Response(
          JSON.stringify([
            { coin: 'BTC', side: 'B', px: '88000', sz: '0.1', time: T0 - HOUR_MS, closedPnl: '300', tid: 5 },
          ]),
        );
      }
      return new Response(JSON.stringify([]));
    };

    const src = createHlHttpPitSource({ network: 'mainnet', fetchImpl: mockFetch, maxLookbackFills: 2 });
    const f = await buildDecisionFeatures(src, {
      whale: WHALE,
      coin: 'BTC',
      side: 'buy',
      action: 'open',
      whalePx: 88_000,
      whaleSz: 0.1,
      asOfMs: T0,
    });
    assert.equal(fillStarts.length, 3, '应触发 30d -> 7d -> 24h 三级收窄');
    assert.equal(f.koi.lastFillTimeMs, T0 - HOUR_MS, '应拿到紧邻 asOfMs 的近期成交');
  });
});
