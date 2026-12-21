import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DecisionFeatures, DecisionsApi, PitFunding } from '@echelonfi/decision-core';
import type { HlInfoReader } from '@echelonfi/hl-sdk';
import {
  aggregateWhaleFills,
  runCopyPreviewBacktest,
  simulateCopyPreview,
  type CopyBacktestCandle,
  type CopyBacktestDecisionTrace,
  type RawSimFill,
} from '../src/copy-preview-simulator.js';

const WHALE = '0x1111111111111111111111111111111111111111' as const;
const BASE_SEC = Math.floor(Date.UTC(2026, 10, 1, 0, 0, 0) / 1000);
const BASE_MS = BASE_SEC * 1000;
const HOUR_MS = 3_600_000;

function makeHourlyCandles(prices: Array<[number, number, number, number]>, startSec = BASE_SEC): CopyBacktestCandle[] {
  return prices.map(([open, high, low, close], idx) => ({
    time: startSec + idx * 3600,
    open,
    high,
    low,
    close,
    volume: 100 + idx,
  }));
}

function makeStubFeatures(coin: string, asOfMs: number): DecisionFeatures {
  return {
    asOfMs,
    koi: {
      lookbackDays: 30,
      fillCount: 10,
      fillsTruncated: false,
      tradesPerDay: 2,
      closedTradeCount: 6,
      winRate: 0.7,
      profitFactor: 2.5,
      tierPit: 'S',
      lastFillTimeMs: asOfMs - 60_000,
    },
    market: {
      interval: '1h',
      closedBarCount: 25,
      lastBarCloseMs: asOfMs - 1000,
      ret6h: 0.03,
      vol24h: 0.01,
      regime: 'uptrend',
      fundingRate: 0.0001,
      fundingTimeMs: asOfMs - 60_000,
    },
    signal: { coin, side: 'buy', action: 'open', whaleLeverage: null, relSize: 1 },
    dataErrors: [],
  };
}

describe('copy-preview-simulator 跟单模拟回测引擎', () => {
  it('同 5 秒碎单按固定窗口聚合（不链式无限延长），过滤现货 @ 币种', () => {
    const fills: RawSimFill[] = [
      { coin: '@1', side: 'B', px: 10, sz: 1, timeMs: BASE_MS, tid: 1, feeUsdc: 0.01 },
      { coin: 'ETH', side: 'B', px: 3000, sz: 1, timeMs: BASE_MS + 1000, tid: 2, feeUsdc: 1 },
      { coin: 'ETH', side: 'B', px: 3010, sz: 3, timeMs: BASE_MS + 3000, tid: 3, feeUsdc: 3 },
      // 距离首笔 > 5s，虽距上一笔仅 4s，但固定窗口不允许链式并入
      { coin: 'ETH', side: 'B', px: 3020, sz: 1, timeMs: BASE_MS + 7000, tid: 4, feeUsdc: 1 },
    ];
    const signals = aggregateWhaleFills(fills);
    assert.equal(signals.length, 2);
    assert.equal(signals[0]!.sz, 4);
    assert.equal(signals[0]!.fillCount, 2);
    assert.equal(Math.round(signals[0]!.px * 100) / 100, 3007.5);
    assert.equal(signals[1]!.sz, 1);
  });

  it('固定保证金开多并盈利平仓，useDecisionModel=false 时仍返回盲跟结果且模型字段为 null', () => {
    const candlesByCoin = new Map<string, CopyBacktestCandle[]>([
      [
        'BTC',
        makeHourlyCandles([
          [100_000, 100_500, 99_800, 100_000],
          [100_000, 102_000, 99_900, 102_000],
          [102_000, 106_000, 101_500, 105_000],
          [105_000, 105_200, 104_500, 105_000],
        ]),
      ],
    ]);

    const fills: RawSimFill[] = [
      { coin: 'BTC', side: 'B', px: 100_000, sz: 0.5, timeMs: BASE_MS + 10_000, tid: 1, feeUsdc: 10 },
      { coin: 'BTC', side: 'A', px: 105_000, sz: 0.5, timeMs: BASE_MS + 2 * HOUR_MS + 10_000, tid: 2, feeUsdc: 10 },
    ];

    const res = simulateCopyPreview({
      whaleAddress: WHALE,
      rangePreset: '30d',
      requestedStartMs: BASE_MS,
      requestedEndMs: BASE_MS + 4 * HOUR_MS,
      nowMs: BASE_MS + 5 * HOUR_MS,
      rawFills: fills,
      hitHl10kLimit: false,
      useDecisionModel: false,
      candlesByCoin,
      candleInterval: '1h',
      params: {
        initialCapitalUsdc: 100,
        copyMode: 'fixed_amount',
        fixedMarginUsdc: 20,
        proportionalRatio: 1,
        maxLeverage: 5,
        stopLossPct: 0.08,
        takeProfitPct: null,
        dailyMaxLossPct: 0.1,
        delaySec: 15,
      },
    });

    assert.equal(res.selectedCoin, 'BTC');
    assert.equal(res.operations.length, 2);
    assert.equal(res.operations[0]!.action, 'open_long');
    assert.equal(res.operations[1]!.action, 'close_long');
    assert.ok(res.summary.netPnlUsdc > 4, `预期盈利 > 4 USDC，实际 ${res.summary.netPnlUsdc}`);
    assert.ok(res.summary.totalFeesUsdc > 0.18, `预期已扣除 4.5+5 bps 费用，实际 ${res.summary.totalFeesUsdc}`);
    assert.equal(res.summary.winRatePct, 100);
    // 盲跟/模型对比字段校验
    assert.equal(res.decisionEffect.useDecisionModel, false);
    assert.equal(res.decisionEffect.decisionEngine, 'none');
    assert.equal(res.decisionEffect.blindFinalEquityUsdc, res.summary.finalEquityUsdc);
    assert.equal(res.decisionEffect.blindReturnPct, res.summary.returnPct);
    assert.equal(res.decisionEffect.blindClosedTrades, 1);
    assert.equal(res.decisionEffect.modelFinalEquityUsdc, null);
    assert.equal(res.decisionEffect.modelReturnPct, null);
    assert.equal(res.decisionEffect.modelMaxDrawdownPct, null);
    assert.equal(res.decisionEffect.modelClosedTrades, null);
    assert.equal(res.decisionEffect.returnDiffPct, null);
    assert.equal(res.dataCoverage.inSampleOverlap, true);
    assert.ok(res.dataCoverage.realismNotes.length >= 4);

    for (let i = 1; i < res.candles.length; i += 1) {
      assert.ok(res.candles[i]!.time > res.candles[i - 1]!.time);
    }
    for (let i = 1; i < res.equityCurve.length; i += 1) {
      assert.ok(res.equityCurve[i]!.time > res.equityCurve[i - 1]!.time);
    }
  });

  it('K 线插针触发止损，以及后续完整 K 线止盈自动结算', () => {
    const candlesByCoin = new Map<string, CopyBacktestCandle[]>([
      [
        'ETH',
        makeHourlyCandles([
          [3000, 3020, 2990, 3000],
          [3000, 3010, 2700, 2950], // 插针跌穿 8% 止损 (2760)
          [2950, 2960, 2940, 2950],
          [2950, 3300, 2940, 3250], // 涨破 10% 止盈 (3245)
        ]),
      ],
    ]);

    const fills: RawSimFill[] = [
      { coin: 'ETH', side: 'B', px: 3000, sz: 1, timeMs: BASE_MS + 1000, tid: 1, feeUsdc: 1 },
      { coin: 'ETH', side: 'B', px: 2950, sz: 1, timeMs: BASE_MS + 2 * HOUR_MS + 1000, tid: 2, feeUsdc: 1 },
    ];

    const res = simulateCopyPreview({
      whaleAddress: WHALE,
      rangePreset: '7d',
      requestedStartMs: BASE_MS,
      requestedEndMs: BASE_MS + 4 * HOUR_MS,
      rawFills: fills,
      hitHl10kLimit: false,
      useDecisionModel: false,
      candlesByCoin,
      candleInterval: '1h',
      params: {
        initialCapitalUsdc: 100,
        copyMode: 'fixed_amount',
        fixedMarginUsdc: 20,
        proportionalRatio: 1,
        maxLeverage: 5,
        stopLossPct: 0.08,
        takeProfitPct: 0.1,
        dailyMaxLossPct: 0.5,
        delaySec: 15,
      },
    });

    assert.equal(res.summary.stopLossCount, 1);
    assert.equal(res.summary.takeProfitCount, 1);
    assert.deepEqual(
      res.operations.map((o) => o.action),
      ['open_long', 'stop_loss', 'open_long', 'take_profit'],
    );
  });

  it('触发单日熔断后跳过新开仓，但永久豁免平仓', () => {
    const candlesByCoin = new Map<string, CopyBacktestCandle[]>([
      [
        'SOL',
        makeHourlyCandles([
          [100, 101, 99, 100],
          [100, 100, 88, 90], // 止损亏损约 8+ USDC，触发 5% 熔断
          [90, 91, 89, 90],
        ]),
      ],
      [
        'BTC',
        makeHourlyCandles([
          [100_000, 100_500, 99_500, 100_000],
          [100_000, 100_500, 99_500, 100_000],
          [100_000, 101_000, 99_800, 101_000],
        ]),
      ],
    ]);

    const fills: RawSimFill[] = [
      { coin: 'BTC', side: 'B', px: 100_000, sz: 0.1, timeMs: BASE_MS + 1000, tid: 1, feeUsdc: 0.1 },
      { coin: 'SOL', side: 'B', px: 100, sz: 10, timeMs: BASE_MS + 2000, tid: 2, feeUsdc: 0.1 },
      { coin: 'SOL', side: 'B', px: 90, sz: 10, timeMs: BASE_MS + 2 * HOUR_MS + 1000, tid: 3, feeUsdc: 0.1 },
      { coin: 'BTC', side: 'A', px: 101_000, sz: 0.1, timeMs: BASE_MS + 2 * HOUR_MS + 2000, tid: 4, feeUsdc: 0.1 },
    ];

    const res = simulateCopyPreview({
      whaleAddress: WHALE,
      rangePreset: '7d',
      requestedStartMs: BASE_MS,
      requestedEndMs: BASE_MS + 3 * HOUR_MS,
      rawFills: fills,
      hitHl10kLimit: false,
      useDecisionModel: false,
      candlesByCoin,
      candleInterval: '1h',
      params: {
        initialCapitalUsdc: 100,
        copyMode: 'fixed_amount',
        fixedMarginUsdc: 20,
        proportionalRatio: 1,
        maxLeverage: 5,
        stopLossPct: 0.08,
        takeProfitPct: null,
        dailyMaxLossPct: 0.05,
        delaySec: 15,
      },
    });

    assert.equal(res.summary.stopLossCount, 1);
    assert.equal(res.summary.skippedCount, 1);
    const btcClose = res.operations.find((o) => o.coin === 'BTC' && o.action === 'close_long');
    assert.ok(btcClose, '单日熔断后已有仓位的平仓必须豁免执行');
  });

  it('多锦鲤组合 + 决策模型记录完整提示词与反馈，并输出盲跟 vs 模型收益对比字段', () => {
    const KOI_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
    const KOI_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
    const candlesByCoin = new Map<string, CopyBacktestCandle[]>([
      [
        'BTC',
        makeHourlyCandles([
          [100_000, 100_500, 99_500, 100_000],
          [100_000, 103_000, 99_800, 102_500],
          [102_500, 103_500, 101_000, 103_000],
        ]),
      ],
      [
        'ETH',
        makeHourlyCandles([
          [3000, 3020, 2980, 3000],
          [3000, 3010, 2700, 2750],
          [2750, 2800, 2700, 2780],
        ]),
      ],
    ]);
    const fills: RawSimFill[] = [
      { whaleAddress: KOI_A, coin: 'BTC', side: 'B', px: 100_000, sz: 0.1, timeMs: BASE_MS + 1000, tid: 1, feeUsdc: 1, closedPnl: 0 },
      { whaleAddress: KOI_A, coin: 'BTC', side: 'A', px: 103_000, sz: 0.1, timeMs: BASE_MS + 2 * HOUR_MS, tid: 2, feeUsdc: 1, closedPnl: 300 },
      { whaleAddress: KOI_B, coin: 'ETH', side: 'B', px: 3000, sz: 1, timeMs: BASE_MS + 2000, tid: 3, feeUsdc: 1, closedPnl: 0 },
      { whaleAddress: KOI_B, coin: 'ETH', side: 'A', px: 2750, sz: 1, timeMs: BASE_MS + 2 * HOUR_MS, tid: 4, feeUsdc: 1, closedPnl: -250 },
    ];
    const keyA = `${KOI_A}:BTC:${BASE_MS + 1000}:1`;
    const keyB = `${KOI_B}:ETH:${BASE_MS + 2000}:3`;
    const precomputed = new Map<string, CopyBacktestDecisionTrace>([
      [
        keyA,
        {
          signalKey: keyA,
          modelSource: 'gemini-decision-2',
          decisionTimeMs: BASE_MS + 1000,
          latencyMs: 650,
          decisionAction: 'follow',
          allocatedRatio: 1,
          followProbability: 0.88,
          riskLevel: 2,
          marketRegime: 'uptrend',
          promptInput: '=== TEST PROMPT KOI_A ===',
          features: makeStubFeatures('BTC', BASE_MS + 1000),
          modelFeedback: { answers: { position_ratio: { type: 'choice', choice: '100%' } } },
          summaryText: '高置信顺势全跟',
        },
      ],
      [
        keyB,
        {
          signalKey: keyB,
          modelSource: 'gemini-decision-2',
          decisionTimeMs: BASE_MS + 2000,
          latencyMs: 720,
          decisionAction: 'skip',
          allocatedRatio: 0,
          followProbability: 0.18,
          riskLevel: 5,
          marketRegime: 'extreme',
          promptInput: '=== TEST PROMPT KOI_B ===',
          features: makeStubFeatures('ETH', BASE_MS + 2000),
          modelFeedback: { answers: { position_ratio: { type: 'choice', choice: '0%' } } },
          summaryText: '低胜率拦截跳过',
        },
      ],
    ]);

    const res = simulateCopyPreview({
      whaleAddress: KOI_A,
      whaleAddresses: [KOI_A, KOI_B],
      rangePreset: '7d',
      riskPreference: 'balanced',
      useDecisionModel: true,
      requestedStartMs: BASE_MS,
      requestedEndMs: BASE_MS + 3 * HOUR_MS,
      rawFills: fills,
      hitHl10kLimit: false,
      candlesByCoin,
      candleInterval: '1h',
      precomputedDecisions: precomputed,
      params: {
        initialCapitalUsdc: 100,
        copyMode: 'fixed_amount',
        fixedMarginUsdc: 20,
        proportionalRatio: 1,
        maxLeverage: 5,
        stopLossPct: 0.08,
        takeProfitPct: null,
        dailyMaxLossPct: 0.5,
        delaySec: 15,
      },
    });

    assert.equal(res.decisionEffect.decisionEngine, 'gemini-decision-2');
    assert.equal(res.decisionEffect.modelEvaluatedSignals, 2);
    assert.equal(res.decisionEffect.geminiRealCallCount, 2);
    assert.equal(res.decisionEffect.skippedByModelSignals, 1);
    assert.equal(res.decisionEffect.modelFinalEquityUsdc, res.summary.finalEquityUsdc);
    assert.equal(res.decisionEffect.modelReturnPct, res.summary.returnPct);
    assert.equal(
      res.decisionEffect.returnDiffPct,
      Math.round((res.decisionEffect.modelReturnPct! - res.decisionEffect.blindReturnPct) * 100) / 100,
    );
    assert.ok(res.decisionEffect.alphaPnlUsdc > 5);
    assert.equal(
      res.operations.find((o) => o.coin === 'BTC' && o.action === 'open_long')?.decisionTrace?.promptInput,
      '=== TEST PROMPT KOI_A ===',
    );
    assert.equal(
      res.operations.find((o) => o.coin === 'ETH' && o.action === 'skipped')?.decisionTrace?.promptInput,
      '=== TEST PROMPT KOI_B ===',
    );
  });

  it('存量仓位（startPosition）平仓不会被误判为反向开仓', () => {
    const candlesByCoin = new Map<string, CopyBacktestCandle[]>([
      ['SOL', makeHourlyCandles([[100, 101, 99, 100], [100, 102, 99, 101], [101, 103, 100, 102]])],
    ]);
    // 窗口前已空 -100 SOL，窗口内买入 100 SOL 是平空，绝不能被误开多
    const fills: RawSimFill[] = [
      { coin: 'SOL', side: 'B', px: 100, sz: 100, timeMs: BASE_MS + 10_000, tid: 1, feeUsdc: 1, closedPnl: 500, startPosition: -100 },
    ];
    const res = simulateCopyPreview({
      whaleAddress: WHALE,
      rangePreset: '7d',
      requestedStartMs: BASE_MS,
      requestedEndMs: BASE_MS + 3 * HOUR_MS,
      rawFills: fills,
      hitHl10kLimit: false,
      useDecisionModel: false,
      candlesByCoin,
      candleInterval: '1h',
      params: {
        initialCapitalUsdc: 100,
        copyMode: 'fixed_amount',
        fixedMarginUsdc: 20,
        proportionalRatio: 1,
        maxLeverage: 5,
        stopLossPct: 0.08,
        takeProfitPct: null,
        dailyMaxLossPct: 0.2,
        delaySec: 15,
      },
    });
    assert.equal(res.operations.length, 0);
    assert.equal(res.summary.netPnlUsdc, 0);
  });

  it('延迟漂移随 delaySec 单调增加，真实 fundingHistory 区分多空方向且期末未平仓扣除应计成本', () => {
    const startSec = BASE_SEC - 30 * 3600;
    const candles = makeHourlyCandles(
      Array.from({ length: 40 }, (_, i) => {
        const p = 100 + (i % 2 === 0 ? 1.5 : -1.5);
        return [p, p + 1, p - 1, p] as [number, number, number, number];
      }),
      startSec,
    );
    const candlesByCoin = new Map<string, CopyBacktestCandle[]>([['BTC', candles]]);
    const fills: RawSimFill[] = [
      { coin: 'BTC', side: 'A', px: 100, sz: 1, timeMs: BASE_MS + 60_000, tid: 1, feeUsdc: 0, startPosition: 0 },
    ];
    // 连续 5 小时正资金费（+0.1%/h）：空头每小时收钱
    const fundingByCoin = new Map<string, PitFunding[]>([
      [
        'BTC',
        Array.from({ length: 5 }, (_, i) => ({
          timeMs: BASE_MS + (i + 1) * HOUR_MS,
          rate: 0.001,
        })),
      ],
    ]);
    const runWith = (delaySec: number, withFunding: boolean) =>
      simulateCopyPreview({
        whaleAddress: WHALE,
        rangePreset: 'custom',
        requestedStartMs: BASE_MS,
        requestedEndMs: BASE_MS + 6 * HOUR_MS,
        nowMs: BASE_MS + 90 * 86_400_000, // 样本外
        rawFills: fills,
        hitHl10kLimit: false,
        useDecisionModel: false,
        candlesByCoin,
        fundingByCoin: withFunding ? fundingByCoin : undefined,
        candleInterval: '1h',
        params: {
          initialCapitalUsdc: 100,
          copyMode: 'fixed_amount',
          fixedMarginUsdc: 20,
          proportionalRatio: 1,
          maxLeverage: 5,
          stopLossPct: 0.2,
          takeProfitPct: null,
          dailyMaxLossPct: 0.5,
          delaySec,
        },
      });

    const r0 = runWith(0, false);
    const r15 = runWith(15, false);
    const r300 = runWith(300, false);
    // 开空：延迟越长逆向漂移越大，成交价越低
    assert.ok(r0.operations[0]!.execPx > r15.operations[0]!.execPx);
    assert.ok(r15.operations[0]!.execPx > r300.operations[0]!.execPx);
    assert.equal(r0.dataCoverage.inSampleOverlap, false);

    // 真实正资金费下空头期末净值 > 恒定扣费
    const rRealFunding = runWith(0, true);
    assert.equal(rRealFunding.dataCoverage.usedRealFundingHistory, true);
    assert.ok(
      rRealFunding.summary.finalEquityUsdc > r0.summary.finalEquityUsdc,
      `空头应收到正资金费：${rRealFunding.summary.finalEquityUsdc} vs ${r0.summary.finalEquityUsdc}`,
    );
  });

  it('动态维持保证金率（3x 低杠杆标的 MMR=16.67%）与杠杆上限截断生效', () => {
    const candlesByCoin = new Map<string, CopyBacktestCandle[]>([
      [
        'ALT3X',
        makeHourlyCandles([
          [100, 100.5, 99.5, 100],
          [100, 100, 79, 82], // 跌 21%，3x 下保证金剩 37%，但跌至 ~79.9% 即触发 16.67% 维持保证金强平
          [82, 83, 81, 82],
        ]),
      ],
    ]);
    const fills: RawSimFill[] = [
      { coin: 'ALT3X', side: 'B', px: 100, sz: 1, timeMs: BASE_MS + 1000, tid: 1, feeUsdc: 0, startPosition: 0 },
    ];
    const res = simulateCopyPreview({
      whaleAddress: WHALE,
      rangePreset: 'custom',
      requestedStartMs: BASE_MS,
      requestedEndMs: BASE_MS + 3 * HOUR_MS,
      rawFills: fills,
      hitHl10kLimit: false,
      useDecisionModel: false,
      candlesByCoin,
      assetMaxLeverageByCoin: new Map([['ALT3X', 3]]),
      candleInterval: '1h',
      params: {
        initialCapitalUsdc: 100,
        copyMode: 'fixed_amount',
        fixedMarginUsdc: 20,
        proportionalRatio: 1,
        maxLeverage: 10, // 用户选 10x，必须被币种上限截断为 3x
        stopLossPct: 0.5, // 止损设很宽以验证强平
        takeProfitPct: null,
        dailyMaxLossPct: 0.9,
        delaySec: 0,
      },
    });
    const open = res.operations[0]!;
    assert.ok(open.notionalUsdc <= 60.1, `10x 应被截断为 3x（名义 <= 60U），实际 ${open.notionalUsdc}`);
    assert.equal(res.summary.liquidationCount, 1);
    assert.equal(res.operations[1]!.action, 'liquidation');
  });

  it('真实模型路径：无延迟预算、报错保守跳过不降级、maxGeminiCalls 超限单独标 not_evaluated', async () => {
    const startSec = BASE_SEC - 30 * 3600;
    const rawCandles = Array.from({ length: 40 }, (_, i) => ({
      t: (startSec + i * 3600) * 1000,
      T: (startSec + (i + 1) * 3600) * 1000 - 1,
      s: 'BTC',
      i: '1h',
      o: '100',
      h: '101',
      l: '99',
      c: '100',
      v: '10',
      n: 1,
    }));
    const rawFills = [
      { coin: 'BTC', side: 'B', px: '100', sz: '1', time: BASE_MS + 10_000, tid: 1, fee: '0', closedPnl: '0', startPosition: '0' },
      { coin: 'BTC', side: 'B', px: '100', sz: '1', time: BASE_MS + HOUR_MS + 10_000, tid: 2, fee: '0', closedPnl: '0', startPosition: '1' },
      { coin: 'BTC', side: 'B', px: '100', sz: '1', time: BASE_MS + 2 * HOUR_MS + 10_000, tid: 3, fee: '0', closedPnl: '0', startPosition: '2' },
    ];
    const mockReader = {
      async getUserFillsPaginated(p: { startTime: number }) {
        return p.startTime >= BASE_MS ? rawFills : [];
      },
      async getCandleSnapshot() {
        return rawCandles;
      },
      async getMetaAndAssetCtxs() {
        return [{ universe: [{ name: 'BTC', maxLeverage: 40 }] }, []];
      },
    } as unknown as HlInfoReader;

    let callSeq = 0;
    const mockApi: DecisionsApi = {
      async create() {
        callSeq += 1;
        if (callSeq === 1) {
          return {
            answers: {
              allow_balanced: { type: 'noul', noul: 0.8 },
              position_ratio: { type: 'choice', choice: '50%' },
              risk_level: { type: 'score', score: 1 },
              market_regime: { type: 'choice', choice: 'chop' },
            },
          } as never;
        }
        throw new Error('upstream 503');
      },
    };

    const res = await runCopyPreviewBacktest({
      reader: mockReader,
      decisionsApi: mockApi,
      request: {
        whaleAddress: WHALE,
        rangePreset: 'custom',
        startTimeMs: BASE_MS,
        endTimeMs: BASE_MS + 4 * HOUR_MS,
        useDecisionModel: true,
        useRealGemini: true,
        maxGeminiCalls: 2, // 第 1 笔成功 50%，第 2 笔报错保守 skip，第 3 笔超限 not_evaluated
        delaySec: 0,
      },
    });

    assert.equal(res.decisionEffect.decisionEngine, 'gemini-decision-2');
    assert.equal(res.decisionEffect.modelEvaluatedSignals, 1);
    assert.equal(res.decisionEffect.modelErrorSkippedSignals, 1);
    assert.equal(res.decisionEffect.notModelEvaluatedSignals, 1);
    assert.equal(res.decisionEffect.ruleEngineSignals, 0);
    assert.equal(res.operations[0]!.decisionTrace?.modelSource, 'gemini-decision-2');
    assert.equal(res.operations[0]!.allocatedRatio, 0.5);
    assert.equal(res.operations[1]!.action, 'skipped');
    assert.equal(res.operations[1]!.decisionTrace?.modelSource, 'model_error');
    assert.ok(res.operations[1]!.decisionTrace?.summaryText.startsWith('模型不可用，按用户限制保守跳过'));
    assert.equal(res.operations[2]!.decisionTrace?.modelSource, 'not_evaluated');
    assert.equal(res.operations[2]!.allocatedRatio, 1);
  });

  it('热身期与回测期分两段拉取：热身期触顶 10k 绝不吞掉回测期成交，回测期正向截尾收紧 simEndMs', async () => {
    const startSec = BASE_SEC - 30 * 3600;
    const rawCandles = Array.from({ length: 120 }, (_, i) => ({
      t: (startSec + i * 3600) * 1000,
      T: (startSec + (i + 1) * 3600) * 1000 - 1,
      s: 'BTC',
      i: '1h',
      o: '100',
      h: '101',
      l: '99',
      c: '100',
      v: '10',
      n: 1,
    }));
    const btFills = [
      { coin: 'BTC', side: 'B', px: '100', sz: '1', time: BASE_MS + 10_000, tid: 90_001, fee: '0', closedPnl: '0', startPosition: '0' },
      { coin: 'BTC', side: 'A', px: '105', sz: '1', time: BASE_MS + 2 * HOUR_MS, tid: 90_002, fee: '0', closedPnl: '5', startPosition: '1' },
    ];
    // 模拟热身期返回满 10,000 笔（旧代码合并拉取会把回测期全部挤成 0 笔）
    const warmupFills = Array.from({ length: 10_000 }, (_, i) => ({
      coin: 'BTC',
      side: i % 2 === 0 ? 'B' : 'A',
      px: '100',
      sz: '1',
      time: BASE_MS - 25 * 86_400_000 + i * 1000,
      tid: 1 + i,
      fee: '0',
      closedPnl: i % 2 === 1 ? '1' : '0',
      startPosition: i % 2 === 0 ? '0' : '1',
    }));

    let segmentCalls = 0;
    const mockReader = {
      async getUserFillsPaginated(p: { startTime: number; endTime: number }) {
        segmentCalls += 1;
        return p.startTime >= BASE_MS ? btFills : warmupFills;
      },
      async getCandleSnapshot() {
        return rawCandles;
      },
      async getMetaAndAssetCtxs() {
        return [{ universe: [{ name: 'BTC', maxLeverage: 40 }] }, []];
      },
    } as unknown as HlInfoReader;

    const res = await runCopyPreviewBacktest({
      reader: mockReader,
      request: {
        whaleAddress: '0x3333333333333333333333333333333333333333',
        rangePreset: 'custom',
        startTimeMs: BASE_MS,
        endTimeMs: BASE_MS + 4 * HOUR_MS,
        useDecisionModel: false,
        useRealGemini: false,
        delaySec: 0,
      },
    });
    assert.equal(segmentCalls, 2, '回测期与热身期必须分两段独立拉取');
    assert.equal(res.summary.closedTrades, 1, '热身期触顶 10k 不得吞掉回测期交易');
    assert.equal(res.dataCoverage.hitHl10kLimit, false);
  });
});
