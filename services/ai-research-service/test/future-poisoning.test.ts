import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PitFunding } from '@echelonfi/decision-core';
import {
  computeDecisionInputs,
  computeDecisionInputsAsync,
  simulateCopyPreview,
  type CopyBacktestCandle,
  type RawSimFill,
  type SimulateCopyPreviewInput,
} from '../src/copy-preview-simulator.js';

const W1 = '0x1111111111111111111111111111111111111111' as const;
const W2 = '0x2222222222222222222222222222222222222222' as const;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 1, 0, 0, 0);

function makeFlatCandles(n: number, px = 100, startMs = T0): CopyBacktestCandle[] {
  return Array.from({ length: n }, (_, i) => ({
    time: Math.floor((startMs + i * H) / 1000),
    open: px,
    high: px * 1.001,
    low: px * 0.999,
    close: px,
    volume: 100,
  }));
}

function makeFill(o: Partial<RawSimFill> & { timeMs: number; side: 'B' | 'A' }): RawSimFill {
  return {
    whaleAddress: W1,
    coin: 'BTC',
    px: 100,
    sz: 1,
    tid: o.timeMs,
    feeUsdc: 0,
    closedPnl: 0,
    ...o,
  };
}

function makeBaseInput(
  fills: RawSimFill[],
  candles: CopyBacktestCandle[],
  extra: Partial<SimulateCopyPreviewInput> = {},
): SimulateCopyPreviewInput {
  return {
    whaleAddress: W1,
    whaleAddresses: [W1],
    rangePreset: 'custom',
    riskPreference: 'balanced',
    useDecisionModel: true,
    requestedStartMs: T0,
    requestedEndMs: T0 + 200 * H,
    rawFills: fills,
    hitHl10kLimit: false,
    candlesByCoin: new Map([['BTC', candles]]),
    candleInterval: '1h',
    params: {
      initialCapitalUsdc: 1000,
      copyMode: 'fixed_amount',
      fixedMarginUsdc: 20,
      proportionalRatio: 1,
      maxLeverage: 5,
      stopLossPct: 0.08,
      takeProfitPct: null,
      dailyMaxLossPct: 0.5,
      delaySec: 15,
    },
    ...extra,
  };
}

describe('未来投毒（future-poisoning）不变量测试（基于 @echelonfi/decision-core）', () => {
  it('对每个决策点 t，篡改 t 之后的全部 K 线/锦鲤成交/资金费为极端值，promptInput、features、allocatedRatio 必须逐字节不变', async () => {
    // 构造 40h 热身 + 160h 回测期、多锦鲤多币种、含开/加/平仓与历史资金费
    const startMs = T0 - 40 * H;
    const mkCandles = (basePx: number) =>
      Array.from({ length: 240 }, (_, i) => {
        const px = basePx * (1 + 0.004 * Math.sin(i / 4));
        return {
          time: Math.floor((startMs + i * H) / 1000),
          open: px,
          high: px * 1.005,
          low: px * 0.995,
          close: px * 1.001,
          volume: 500,
        };
      });

    const baseFills: RawSimFill[] = [
      // 热身期历史成交（让锦鲤在回测一开始就有非空画像）
      ...Array.from({ length: 12 }, (_, i) =>
        makeFill({
          whaleAddress: i % 2 === 0 ? W1 : W2,
          coin: i % 2 === 0 ? 'BTC' : 'ETH',
          timeMs: T0 - (30 - i * 2) * H,
          side: i % 4 < 2 ? 'B' : 'A',
          px: i % 2 === 0 ? 100 : 200,
          sz: 1 + (i % 3),
          tid: 100 + i,
          closedPnl: i % 4 >= 2 ? (i % 6 === 2 ? 120 : -30) : 0,
        }),
      ),
      // 回测期内 8 个分布在不同小时和分钟的开/加/平仓信号
      makeFill({ whaleAddress: W1, coin: 'BTC', timeMs: T0 + 10 * H + 17 * 60_000, side: 'B', px: 100, sz: 2, tid: 1001, startPosition: 0 }),
      makeFill({ whaleAddress: W1, coin: 'BTC', timeMs: T0 + 25 * H + 42 * 60_000, side: 'A', px: 104, sz: 2, tid: 1002, closedPnl: 8, startPosition: 2 }),
      makeFill({ whaleAddress: W2, coin: 'ETH', timeMs: T0 + 40 * H + 5 * 60_000, side: 'A', px: 200, sz: 3, tid: 1003, startPosition: 0 }),
      makeFill({ whaleAddress: W1, coin: 'BTC', timeMs: T0 + 55 * H + 59 * 60_000, side: 'B', px: 101, sz: 1.5, tid: 1004, startPosition: 0 }),
      makeFill({ whaleAddress: W1, coin: 'BTC', timeMs: T0 + 70 * H + 12 * 60_000, side: 'B', px: 102, sz: 1, tid: 1005, startPosition: 1.5 }),
      makeFill({ whaleAddress: W2, coin: 'ETH', timeMs: T0 + 90 * H + 30 * 60_000, side: 'B', px: 195, sz: 3, tid: 1006, closedPnl: 15, startPosition: -3 }),
      makeFill({ whaleAddress: W2, coin: 'ETH', timeMs: T0 + 110 * H + 45 * 60_000, side: 'B', px: 196, sz: 4, tid: 1007, startPosition: 0 }),
      makeFill({ whaleAddress: W1, coin: 'BTC', timeMs: T0 + 130 * H + 1 * 60_000, side: 'A', px: 108, sz: 2.5, tid: 1008, closedPnl: 16, startPosition: 2.5 }),
    ];

    const baseFunding = new Map<string, PitFunding[]>([
      ['BTC', Array.from({ length: 240 }, (_, i) => ({ timeMs: startMs + i * H, rate: 0.0001 }))],
      ['ETH', Array.from({ length: 240 }, (_, i) => ({ timeMs: startMs + i * H, rate: -0.00005 }))],
    ]);

    const cleanInput = makeBaseInput(baseFills, mkCandles(100), {
      whaleAddresses: [W1, W2],
      candlesByCoin: new Map([
        ['BTC', mkCandles(100)],
        ['ETH', mkCandles(200)],
      ]),
      fundingByCoin: baseFunding,
    });

    const cleanDecisionsSync = computeDecisionInputs(cleanInput);
    const cleanDecisionsAsync = await computeDecisionInputsAsync(cleanInput);
    assert.ok(cleanDecisionsSync.length >= 5, `预期 >= 5 个决策点，实际 ${cleanDecisionsSync.length}`);
    // 同步与异步 decision-core 路径必须逐字节完全一致
    assert.deepStrictEqual(cleanDecisionsSync, cleanDecisionsAsync);

    // 逐个决策点 t 做未来投毒：把 t 之后的 K 线（包括包含 t 的未收盘 K 线！）、成交、资金费全改成极端值
    for (const target of cleanDecisionsSync) {
      const t = target.decisionTimeMs;
      const poisonCandles = (bars: CopyBacktestCandle[]) =>
        bars.map((b) =>
          (b.time + 3600) * 1000 > t
            ? { ...b, open: b.open * 9, high: b.high * 99, low: b.low * 0.01, close: b.close * 77 }
            : b,
        );
      const poisonedFills: RawSimFill[] = [
        ...baseFills.map((f) =>
          f.timeMs > t
            ? { ...f, px: 999_999, sz: 999_999, closedPnl: -9_999_999 }
            : f,
        ),
        // 额外在 t 之后 1 毫秒到 50 小时注入大量高频极端亏损成交
        ...Array.from({ length: 300 }, (_, k) =>
          makeFill({
            whaleAddress: k % 2 === 0 ? W1 : W2,
            coin: k % 2 === 0 ? 'BTC' : 'ETH',
            timeMs: t + 1 + k * 2_000,
            side: k % 2 === 0 ? 'A' : 'B',
            px: 123_456,
            sz: 500,
            tid: 900_000 + k,
            closedPnl: -50_000,
          }),
        ),
      ];
      const poisonedFunding = new Map<string, PitFunding[]>(
        [...baseFunding.entries()].map(([coin, rows]) => [
          coin,
          rows.map((r) => (r.timeMs > t ? { ...r, rate: 0.99 } : r)),
        ]),
      );

      const poisonedDecisions = computeDecisionInputs({
        ...cleanInput,
        rawFills: poisonedFills,
        candlesByCoin: new Map([
          ['BTC', poisonCandles(mkCandles(100))],
          ['ETH', poisonCandles(mkCandles(200))],
        ]),
        fundingByCoin: poisonedFunding,
      });

      const matched = poisonedDecisions.find((d) => d.signalKey === target.signalKey);
      assert.ok(matched, `投毒后应仍存在决策点 ${target.signalKey}`);
      assert.strictEqual(matched.promptInput, target.promptInput, `决策点 ${target.signalKey} promptInput 受未来投毒影响`);
      assert.deepStrictEqual(matched.features, target.features, `决策点 ${target.signalKey} features 受未来投毒影响`);
      assert.strictEqual(matched.allocatedRatio, target.allocatedRatio, `决策点 ${target.signalKey} allocatedRatio 受未来投毒影响`);
    }
  });

  it('反证测试：篡改 t 之前的历史 K 线或锦鲤盈亏必须真实改变决策输入与仓位分配', () => {
    const startMs = T0 - 40 * H;
    const tSignal = T0 + 10 * H + 30 * 60_000;
    const makePastFills = (pastPnl: number): RawSimFill[] => [
      ...Array.from({ length: 12 }, (_, i) =>
        makeFill({
          timeMs: T0 - (30 - i * 2) * H,
          side: i % 2 === 0 ? 'B' : 'A',
          px: 100,
          sz: 1,
          tid: 10 + i,
          closedPnl: i % 2 === 1 ? pastPnl : 0,
        }),
      ),
      makeFill({ timeMs: tSignal, side: 'B', px: 100, sz: 1, tid: 999, startPosition: 0 }),
    ];

    const cGood = makeFlatCandles(100, 100, startMs);
    const cCrash = makeFlatCandles(100, 100, startMs);
    // 篡改 tSignal 之前已收盘 K 线制造暴跌（tSignal 在 index 50 的半小时，index 49 为已收盘）
    cCrash[49] = { ...cCrash[49]!, close: 85, low: 85 };

    const winDecision = computeDecisionInputs(makeBaseInput(makePastFills(100), cGood))[0]!;
    const lossDecision = computeDecisionInputs(makeBaseInput(makePastFills(-100), cCrash))[0]!;

    assert.notStrictEqual(winDecision.promptInput, lossDecision.promptInput);
    assert.ok(
      winDecision.allocatedRatio > lossDecision.allocatedRatio,
      `历史高胜率稳态应比历史全亏+极端暴跌仓位更高：${winDecision.allocatedRatio} vs ${lossDecision.allocatedRatio}`,
    );
  });

  it('提示词严格匿名化：不含地址、真实币种名、绝对价格、绝对日期', () => {
    const startMs = T0 - 40 * H;
    const fills = [
      makeFill({ whaleAddress: W1, coin: 'BTC', timeMs: T0 + 10 * H + 15 * 60_000, px: 98765.43, sz: 1.234, side: 'B', tid: 1 }),
    ];
    const d = computeDecisionInputs(makeBaseInput(fills, makeFlatCandles(100, 98765.43, startMs)))[0]!;
    assert.ok(!d.promptInput.includes(W1), '提示词不得含锦鲤地址');
    assert.ok(!d.promptInput.includes('BTC'), '提示词不得含真实币种名');
    assert.ok(!d.promptInput.includes('98765'), '提示词不得含绝对价格');
    assert.ok(!d.promptInput.includes('2026-'), '提示词不得含绝对日期');
  });

  it('audit-leak 全部 9 项经典前视场景均为 0 泄露', () => {
    // 1. 进行中 K 线收盘价不影响 regime 与决策
    {
      const tSignal = T0 + 50 * H + 30 * 60_000;
      const fills = [makeFill({ timeMs: tSignal, side: 'B' })];
      const c1 = makeFlatCandles(200);
      const c2 = makeFlatCandles(200);
      c2[50] = { ...c2[50]!, close: 130, high: 130 };
      const a = simulateCopyPreview(makeBaseInput(fills, c1)).operations[0]!.decisionTrace!;
      const b = simulateCopyPreview(makeBaseInput(fills, c2)).operations[0]!.decisionTrace!;
      assert.strictEqual(a.promptInput, b.promptInput);
      assert.strictEqual(a.allocatedRatio, b.allocatedRatio);
    }

    // 2. 未来平仓 closedPnl 不影响当前 koiStats 与决策
    {
      const tSignal = T0 + 20 * H;
      const mk = (futurePnl: number) => [
        makeFill({ timeMs: tSignal, side: 'B' }),
        ...Array.from({ length: 10 }, (_, i) =>
          makeFill({ timeMs: tSignal + (i + 1) * 5 * H, side: i % 2 ? 'B' : 'A', closedPnl: i % 2 ? 0 : futurePnl }),
        ),
      ];
      const a = simulateCopyPreview(makeBaseInput(mk(50), makeFlatCandles(200))).operations[0]!.decisionTrace!;
      const b = simulateCopyPreview(makeBaseInput(mk(-50), makeFlatCandles(200))).operations[0]!.decisionTrace!;
      assert.strictEqual(a.promptInput, b.promptInput);
      assert.strictEqual(a.allocatedRatio, b.allocatedRatio);
    }

    // 3. 未来成交笔数不影响当前 tradesPerDay
    {
      const tSignal = T0 + 20 * H;
      const mk = (n: number) => [
        makeFill({ timeMs: tSignal, side: 'B' }),
        ...Array.from({ length: n }, (_, i) =>
          makeFill({ timeMs: tSignal + 2 * H + i * 60_000, side: i % 2 ? 'B' : 'A' }),
        ),
      ];
      const a = simulateCopyPreview(makeBaseInput(mk(2), makeFlatCandles(200))).operations[0]!.decisionTrace!;
      const b = simulateCopyPreview(makeBaseInput(mk(400), makeFlatCandles(200))).operations[0]!.decisionTrace!;
      assert.strictEqual(a.promptInput, b.promptInput);
    }

    // 4. 成交价不受所在 K 线未来收盘价影响
    {
      const tSignal = T0 + 50 * H + 5 * 60_000;
      const fills = [makeFill({ timeMs: tSignal, side: 'B' })];
      const c1 = makeFlatCandles(200);
      const c2 = makeFlatCandles(200);
      c2[50] = { ...c2[50]!, close: 90, low: 90 };
      const ra = simulateCopyPreview(makeBaseInput(fills, c1, { useDecisionModel: false }));
      const rb = simulateCopyPreview(makeBaseInput(fills, c2, { useDecisionModel: false }));
      assert.strictEqual(ra.operations[0]!.execPx, rb.operations[0]!.execPx);
    }

    // 5. 入场所在 K 线绝不以入场前开盘价止盈
    {
      const tSignal = T0 + 50 * H + 50 * 60_000;
      const fills = [makeFill({ timeMs: tSignal, side: 'B' })];
      const c = makeFlatCandles(200);
      c[50] = { time: c[50]!.time, open: 110, high: 110, low: 100, close: 100, volume: 1 };
      const r = simulateCopyPreview(
        makeBaseInput(fills, c, {
          useDecisionModel: false,
          params: { ...makeBaseInput([], []).params, takeProfitPct: 0.05 },
        }),
      );
      assert.equal(r.operations.find((o) => o.action === 'take_profit'), undefined);
    }

    // 6. 链式聚合不会把 t+4s..t+48s 成交混入 t 时刻决策
    {
      const tSignal = T0 + 50 * H;
      const mk = (laterPx: number) => [
        makeFill({ timeMs: tSignal, side: 'B', px: 100, sz: 1 }),
        ...Array.from({ length: 12 }, (_, i) =>
          makeFill({ timeMs: tSignal + (i + 1) * 4_000, side: 'B', px: laterPx, sz: 5 }),
        ),
      ];
      const a = simulateCopyPreview(makeBaseInput(mk(100), makeFlatCandles(200))).operations[0]!.decisionTrace!;
      const b = simulateCopyPreview(makeBaseInput(mk(200), makeFlatCandles(200))).operations[0]!.decisionTrace!;
      assert.strictEqual(a.promptInput, b.promptInput);
    }

    // 7. 无 K 线币种跳过开仓，绝不免止损成交
    {
      const tSignal = T0 + 50 * H;
      const fills = [
        makeFill({ timeMs: tSignal, side: 'B', coin: 'XYZ', px: 100 }),
        makeFill({ timeMs: tSignal + 3 * H, side: 'A', coin: 'XYZ', px: 50 }),
      ];
      const r = simulateCopyPreview(makeBaseInput(fills, makeFlatCandles(200), { useDecisionModel: false }));
      assert.equal(r.operations.filter((o) => o.action !== 'skipped').length, 0);
      assert.equal(r.dataCoverage.skippedNoCandleSignals, 1);
      assert.equal(r.summary.realizedPnlUsdc, 0);
    }

    // 8. 权益曲线在 bar 开盘时刻不反映该 bar 收盘价（改 60h bar 收盘价不影响 60h00m 权益）
    {
      const fills = [makeFill({ timeMs: T0 + 50 * H + 60_000, side: 'B' })];
      const c1 = makeFlatCandles(200);
      const c2 = makeFlatCandles(200);
      c2[60] = { ...c2[60]!, close: 80, low: 80 };
      c2[61] = { ...c2[61]!, open: 80, close: 100 };
      const p = { ...makeBaseInput([], []).params, stopLossPct: 0.5 };
      const r1 = simulateCopyPreview(makeBaseInput(fills, c1, { useDecisionModel: false, params: p }));
      const r2 = simulateCopyPreview(makeBaseInput(fills, c2, { useDecisionModel: false, params: p }));
      const pt1 = r1.equityCurve.find((pt) => pt.time === c1[60]!.time);
      const pt2 = r2.equityCurve.find((pt) => pt.time === c2[60]!.time);
      assert.ok(pt1 && pt2);
      assert.strictEqual(pt1.equityUsdc, pt2.equityUsdc);
    }

    // 9. 权益曲线历史采样点不用期末现金与持仓回填
    {
      const fills = [makeFill({ timeMs: T0 + 100 * H, side: 'B' }), makeFill({ timeMs: T0 + 150 * H, side: 'A' })];
      const c = makeFlatCandles(200);
      for (let i = 101; i < 200; i += 1) c[i] = { ...c[i]!, open: 130, high: 130.1, low: 129.9, close: 130 };
      const r = simulateCopyPreview(
        makeBaseInput(fills, c, {
          useDecisionModel: false,
          params: { ...makeBaseInput([], []).params, stopLossPct: 0.5 },
        }),
      );
      const early = r.equityCurve.find((pt) => pt.time === c[10]!.time);
      assert.ok(early);
      assert.strictEqual(early.equityUsdc, 1000);
    }
  });
});
