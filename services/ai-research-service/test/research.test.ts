import assert from 'node:assert/strict';
import test from 'node:test';
import { WhaleFillEventSchema } from '@echelonfi/contracts';
import { splitDatasetThreeWays } from '../src/data-splitter.js';
import { runPartitionBacktest, BASELINE_MODEL_CONFIG } from '../src/backtest-simulator.js';
import {
  buildResearcherSandboxSummary,
  ResearchAgentOrchestrator,
} from '../src/research-agents.js';
import {
  lookupDelayedPrice,
  type LoadedHistoricalDataset,
  type NormalizedFill,
  type CandlePoint,
} from '../src/history-loader.js';
import { redactErrorText, sanitizeReportMarkdown } from '../src/security.js';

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

  const holdout = split.sealedHoldoutVault.consumeOnce();
  assert.equal(holdout.split, 'sealed_test');
  assert.equal(split.sealedHoldoutVault.isConsumed(), true);
  assert.throws(() => split.sealedHoldoutVault.consumeOnce(), /反泄漏沙箱阻断/);
});

test('无前视延迟查价仅取收盘价，且期末 MTM 严禁越界使用未来 K 线', () => {
  const candles: CandlePoint[] = [
    { t: 1_000_000, T: 1_059_999, o: 90, c: 110, h: 112, l: 89, v: 100 },
    { t: 1_060_000, T: 1_119_999, o: 110, c: 115, h: 116, l: 109, v: 100 },
    // 落在 partition.endTimeMs (1_120_000) 之后的 padAfter 未来 K 线（暴涨至 500）
    { t: 1_120_000, T: 1_179_999, o: 115, c: 500, h: 505, l: 115, v: 100 },
  ];

  // targetTimeMs 落在第一根内，必须取收盘价 110（不可混入开盘价 90）
  const delayed = lookupDelayedPrice(candles, 1_030_000);
  assert.ok(delayed);
  assert.equal(delayed.px, 110);
  assert.equal(delayed.matchedCandle, true);

  // 分区结束于 1_119_999，持未平仓多单进入 MTM，绝不能读到 c=500 的未来 K 线
  const whale = '0x2222222222222222222222222222222222222222' as const;
  const summary = runPartitionBacktest({
    partition: {
      split: 'train',
      startTimeMs: 1_000_000,
      endTimeMs: 1_119_999,
      candidates: [
        {
          address: whale,
          displayName: null,
          accountValueUsd: 1000,
          leaderboardMonthPnl: 0,
          leaderboardMonthRoi: 0,
          leaderboardMonthVlm: 0,
          estimatedAvgLeverage: 1,
          hasRecentLiquidation: false,
        },
      ],
      fillsByWhale: new Map([
        [
          whale,
          [
            {
              whaleAddress: whale,
              coin: 'BTC',
              side: 'B',
              px: 100,
              sz: 1,
              timeMs: 1_000_000,
              tid: 1,
              crossed: true,
              feeUsdc: 0.05,
              closedPnl: 0,
              startPosition: 0,
              dir: 'Open Long',
              source: 'hl_api',
            },
          ],
        ],
      ]),
      candlesByCoin: new Map([['BTC', candles]]),
      totalFills: 1,
    },
    delaysSec: [30],
    modelConfig: BASELINE_MODEL_CONFIG,
  });

  const metric = summary.metrics[0]!;
  // 若误读了 c=500 的未来 K 线，rawPnl 会达到 ~400 USDC；正确结算基于 c=115，rawPnl 约为 15
  assert.ok(metric.rawPnlUsdc < 30, `rawPnlUsdc=${metric.rawPnlUsdc} 不应读到未来 K 线`);
});

test('开仓手续费与 Builder Fee 准确摊销入单回合胜率统计', () => {
  const whale = '0x3333333333333333333333333333333333333333' as const;
  const start = 1_700_000_000_000;
  // 价格完全平盘 (100 -> 100.05)，毛利 +0.05%，但双边开平总成本 (3.5+5+5)*2 = 27 bps = 0.27% > 0.05%
  const candles: CandlePoint[] = [
    { t: start, T: start + 59_999, o: 100, c: 100, h: 100, l: 100, v: 100 },
    { t: start + 60_000, T: start + 119_999, o: 100, c: 100, h: 100, l: 100, v: 100 },
    {
      t: start + 3_600_000,
      T: start + 3_659_999,
      o: 100.05,
      c: 100.05,
      h: 100.05,
      l: 100.05,
      v: 100,
    },
    {
      t: start + 3_660_000,
      T: start + 3_719_999,
      o: 100.05,
      c: 100.05,
      h: 100.05,
      l: 100.05,
      v: 100,
    },
  ];
  const fills: NormalizedFill[] = [
    {
      whaleAddress: whale,
      coin: 'BTC',
      side: 'B',
      px: 100,
      sz: 10,
      timeMs: start,
      tid: 1,
      crossed: true,
      feeUsdc: 0.35,
      closedPnl: 0,
      startPosition: 0,
      dir: 'Open Long',
      source: 'hl_api',
    },
    {
      whaleAddress: whale,
      coin: 'BTC',
      side: 'A',
      px: 100.05,
      sz: 10,
      timeMs: start + 3_600_000,
      tid: 2,
      crossed: true,
      feeUsdc: 0.35,
      closedPnl: 0.5,
      startPosition: 10,
      dir: 'Close Long',
      source: 'hl_api',
    },
  ];

  const summary = runPartitionBacktest({
    partition: {
      split: 'train',
      startTimeMs: start,
      endTimeMs: start + 4_000_000,
      candidates: [
        {
          address: whale,
          displayName: null,
          accountValueUsd: 1000,
          leaderboardMonthPnl: 0,
          leaderboardMonthRoi: 0,
          leaderboardMonthVlm: 0,
          estimatedAvgLeverage: 1,
          hasRecentLiquidation: false,
        },
      ],
      fillsByWhale: new Map([[whale, fills]]),
      candlesByCoin: new Map([['BTC', candles]]),
      totalFills: 2,
    },
    delaysSec: [60],
    modelConfig: BASELINE_MODEL_CONFIG,
  });

  const metric = summary.metrics[0]!;
  assert.ok(metric.followerNetPnlUsdc < 0);
  assert.equal(metric.winRate, 0);
});

test('错误脱敏、Markdown XSS 清洗、静态护栏与 WhaleFillEvent 契约校验', async () => {
  const fakeKey = 'AIzaSyTestSecretKey1234567890ABCD';
  const rawErr = `HTTP 500 at https://example.com?key=${fakeKey} x-goog-api-key: ${fakeKey}`;
  const redacted = redactErrorText(rawErr, [fakeKey]);
  assert.equal(redacted.includes(fakeKey), false);
  assert.equal(redacted.includes('AIzaSyTest'), false);

  const dirtyMd = `# 报告\n<script>alert(1)</script><iframe src="x"></iframe>\n[click](javascript:alert(2)) onerror=alert(3) key=${fakeKey}`;
  const cleanMd = sanitizeReportMarkdown(dirtyMd, [fakeKey]);
  assert.equal(cleanMd.includes('<script'), false);
  assert.equal(cleanMd.includes('<iframe'), false);
  assert.equal(cleanMd.includes('javascript:'), false);
  assert.equal(cleanMd.includes(fakeKey), false);

  // 静态护栏必须拒绝突破 1.0 底线（持仓 < 15 分钟或杠杆 > 20x）
  const ds = makeMockDataset();
  const split = splitDatasetThreeWays(ds);
  const trainSummary = runPartitionBacktest({ partition: split.train, delaysSec: [60] });
  const valSummary = runPartitionBacktest({ partition: split.validation, delaysSec: [60] });
  const sandbox = buildResearcherSandboxSummary({
    trainSummary,
    valSummary,
    splitStartMs: split.boundaries.trainStartMs,
    trainEndMs: split.boundaries.trainEndMs,
    valEndMs: split.boundaries.valEndMs,
    basis: split.boundaries.basis,
  });
  const orchestrator = new ResearchAgentOrchestrator({
    researchModel: 'gemini-3.5-flash-lite',
    decisionModel: 'gemini-decision-2',
  });
  const reviewBad = await orchestrator.runReviewerAgent({
    sandbox,
    vault: split.sealedHoldoutVault,
    experimentIndex: 1,
    researcherOutcome: {
      source: 'deterministic_fallback',
      modelUsed: 'test',
      hypothesis: 'test',
      researcherReportMarkdown: '# ok',
      validationSummary: valSummary,
      baselineValidationSummary: valSummary,
      proposedConfig: {
        ...BASELINE_MODEL_CONFIG,
        eliminationRules: {
          ...BASELINE_MODEL_CONFIG.eliminationRules,
          minMedianHoldMinutes: 8,
          maxAvgLeverage: 25,
        },
      },
    },
  });
  assert.equal(reviewBad.staticGuardrailsPassed, false);
  assert.equal(reviewBad.approvedForHoldout, false);

  // 验证 WhaleFillEventSchema 映射对齐
  const evt = WhaleFillEventSchema.parse({
    eventId: 'replay-0x1111-BTC-1-1700000000000',
    source: 'rest_reconcile',
    network: 'testnet',
    whaleAddress: '0x1111111111111111111111111111111111111111',
    coin: 'BTC',
    side: 'B',
    dir: 'Open Long',
    px: '98',
    sz: '10',
    tid: 1,
    fillTimeMs: 1_700_000_000_000,
    ingestedAtMs: Date.now(),
  });
  assert.equal(evt.source, 'rest_reconcile');
});
