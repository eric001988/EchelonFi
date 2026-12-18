import assert from 'node:assert/strict';
import test from 'node:test';
import { splitDatasetThreeWays } from '../src/data-splitter.js';
import { runPartitionBacktest, BASELINE_MODEL_CONFIG } from '../src/backtest-simulator.js';
import { buildResearcherSandboxSummary } from '../src/research-agents.js';
import type { LoadedHistoricalDataset, NormalizedFill, CandlePoint } from '../src/history-loader.js';

function makeMockDataset(): LoadedHistoricalDataset {
  const whaleA = '0x1111111111111111111111111111111111111111' as const;
  const start = 1_700_000_000_000;
  const end = start + 10 * 24 * 60 * 60 * 1000;

  const fills: NormalizedFill[] = [];
  const candles: CandlePoint[] = [];

  for (let m = 0; m <= 10 * 24 * 60; m += 1) {
    const t = start + m * 60_000;
    const basePx = 100 + Math.sin(m / 60) * 5;
    candles.push({
      t,
      T: t + 59_999,
      o: basePx,
      c: basePx + 0.1,
      h: basePx + 0.5,
      l: basePx - 0.5,
      v: 1000,
    });
  }

  // 在 Train (0..6天), Val (6..8天), Holdout (8..10天) 各构造若干开平仓回合，持仓 60 分钟
  for (let i = 0; i < 30; i += 1) {
    const openTime = start + i * 7 * 3600_000 + 3600_000;
    const closeTime = openTime + 60 * 60_000;
    if (closeTime >= end) break;
    fills.push({
      whaleAddress: whaleA,
      coin: 'BTC',
      side: 'B',
      px: 98,
      sz: 10,
      timeMs: openTime,
      tid: i * 2 + 1,
      crossed: true,
      feeUsdc: 0.35,
      closedPnl: 0,
      startPosition: 0,
      dir: 'Open Long',
      source: 'hl_api',
    });
    fills.push({
      whaleAddress: whaleA,
      coin: 'BTC',
      side: 'A',
      px: 104,
      sz: 10,
      timeMs: closeTime,
      tid: i * 2 + 2,
      crossed: true,
      feeUsdc: 0.35,
      closedPnl: 60,
      startPosition: 10,
      dir: 'Close Long',
      source: 'hl_api',
    });
  }

  return {
    network: 'mainnet',
    requestedStartMs: start,
    requestedEndMs: end,
    candidates: [
      {
        address: whaleA,
        displayName: 'TestWhale',
        accountValueUsd: 5000,
        leaderboardMonthPnl: 500,
        leaderboardMonthRoi: 0.1,
        leaderboardMonthVlm: 50000,
        estimatedAvgLeverage: 2,
        hasRecentLiquidation: false,
      },
    ],
    fillsByWhale: new Map([[whaleA, fills]]),
    candlesByCoin: new Map([['BTC', candles]]),
    dataSourceStats: {
      leaderboardCandidates: 1,
      hlApiFills: fills.length,
      clickhouseRoFills: 0,
      s3ArchiveFills: 0,
      dedupedTotalFills: fills.length,
      candleCoins: ['BTC'],
      totalCandles: candles.length,
    },
  };
}

test('三分区切分严格按时间隔离且 Sealed Holdout 仅可消费一次', () => {
  const ds = makeMockDataset();
  const split = splitDatasetThreeWays(ds);

  assert.ok(split.boundaries.trainEndMs > split.boundaries.trainStartMs);
  assert.ok(split.boundaries.valEndMs > split.boundaries.valStartMs);
  assert.ok(split.boundaries.holdoutEndMs > split.boundaries.holdoutStartMs);
  assert.equal(split.boundaries.trainEndMs, split.boundaries.valStartMs);
  assert.equal(split.boundaries.valEndMs, split.boundaries.holdoutStartMs);
  assert.equal(split.sealedHoldoutVault.isConsumed(), false);

  const trainSummary = runPartitionBacktest({
    partition: split.train,
    delaysSec: [30, 60, 180],
    modelConfig: BASELINE_MODEL_CONFIG,
  });
  const valSummary = runPartitionBacktest({
    partition: split.validation,
    delaysSec: [30, 60, 180],
    modelConfig: BASELINE_MODEL_CONFIG,
  });

  const sandbox = buildResearcherSandboxSummary({
    trainSummary,
    valSummary,
    splitStartMs: split.boundaries.trainStartMs,
    trainEndMs: split.boundaries.trainEndMs,
    valEndMs: split.boundaries.valEndMs,
    basis: split.boundaries.basis,
  });

  assert.equal(sandbox.splitBoundaries.holdoutSealed, true);
  assert.equal('holdoutStartMs' in sandbox.splitBoundaries, false);
  assert.equal(split.sealedHoldoutVault.isConsumed(), false);

  // 第一次消费成功
  const holdout = split.sealedHoldoutVault.consumeOnce();
  assert.equal(holdout.split, 'sealed_test');
  assert.equal(split.sealedHoldoutVault.isConsumed(), true);

  // 第二次消费必须抛出反泄漏错误
  assert.throws(() => split.sealedHoldoutVault.consumeOnce(), /反泄漏沙箱阻断/);
});

test('回测模拟器正确扣费并返回 30/60/180s 三档延迟指标', () => {
  const ds = makeMockDataset();
  const split = splitDatasetThreeWays(ds);
  const summary = runPartitionBacktest({
    partition: split.train,
    delaysSec: [30, 60, 180],
    modelConfig: BASELINE_MODEL_CONFIG,
  });

  assert.equal(summary.metrics.length, 3);
  for (const m of summary.metrics) {
    assert.ok([30, 60, 180].includes(m.delaySec));
    assert.ok(m.candleMatchRate > 0.9);
    assert.ok(m.rawPnlUsdc > m.followerNetPnlUsdc);
  }
});
