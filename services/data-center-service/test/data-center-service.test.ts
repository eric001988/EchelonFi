import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServiceApp } from '@echelonfi/service-kit';
import {
  backfillSingleTrader90d,
  buildMarketTradeSliceRow,
  buildReverseBackfillSegments,
  computePositionSnapshot,
  DataCenterScheduler,
  evaluateL1Candidate,
  evaluateL2Screen,
  fetchTraderFillsReverse90d,
  HlHttpError,
  HlRestClient,
  HlTokenBucketRateLimiter,
  isPastUtcDailySnapshotCutoff,
  isWsTradeSnapshot,
  loadDataCenterConfig,
  normalizeClosedCandles,
  normalizeHlTraderFill,
  partitionCoinsIntoShards,
  registerDataCenterRoutes,
  runConcurrentPool,
  selectFullPerpUniverseCoins,
  shouldFetchSpotState,
  type ClickHouseLike,
  type PgPoolLike,
  type RawHlUserFill,
} from '../src/exports.js';

describe('1. AIMD 自适应令牌桶限速器与有界并发 Worker 池', () => {
  it('遇 429 自动触发 AIMD 乘性半减 + 1s/2s/4s/8s 指数退避，连续成功后平滑加性回升', async () => {
    let fakeNow = 1_000_000;
    const sleeps: number[] = [];

    const limiter = new HlTokenBucketRateLimiter({
      requestsPerMinute: 50,
      minRequestsPerMinute: 16,
      burstCapacity: 6,
      maxConcurrency: 4,
      backoffMsList: [1_000, 2_000, 4_000, 8_000],
      maxRetries: 4,
      aimdDecreaseFactor: 0.5,
      aimdIncreaseStepRpm: 5,
      aimdIncreaseWindow: 4,
      nowFn: () => fakeNow,
      sleepFn: async (ms: number) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
      onLog: () => undefined,
    });

    // 连续 2 次 429：速率应由 50 -> 25 -> 16(minRpm)，退避包含 1000ms 与 2000ms
    let attempts = 0;
    const ok = await limiter.schedule('aimd-429', async () => {
      attempts += 1;
      fakeNow += 30;
      if (attempts <= 2) {
        throw new HlHttpError(429, 'rate limited');
      }
      return 'recovered';
    });

    assert.equal(ok, 'recovered');
    assert.equal(attempts, 3);
    assert.ok(sleeps.includes(1_000));
    assert.ok(sleeps.includes(2_000));

    const afterDrop = limiter.getMetrics();
    assert.equal(afterDrop.rateLimit429Count, 2);
    assert.equal(afterDrop.currentRequestsPerMinute, 16);
    assert.equal(afterDrop.aimdDecreaseCount, 2);

    // 后续连续成功 8 次（加上刚才那 1 次共 9 次，触发两次窗口=4 的加性回升：16 -> 21 -> 26）
    for (let i = 0; i < 7; i += 1) {
      await limiter.schedule(`ok-${i}`, async () => {
        fakeNow += 20;
        return i;
      });
    }

    const afterRecover = limiter.getMetrics();
    assert.equal(afterRecover.currentRequestsPerMinute, 26);
    assert.equal(afterRecover.aimdIncreaseCount, 2);
    assert.equal(afterRecover.successCount, 8);
  });

  it('runConcurrentPool 严格遵守并发上限且真实并行执行、支持早停', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 18 }, (_, i) => i);

    const results = await runConcurrentPool(items, 5, async (item) => {
      active += 1;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 8));
      active -= 1;
      return item * 2;
    });

    assert.equal(results.length, 18);
    assert.equal(results[17], 34);
    assert.ok(peak > 1, `应真实并发执行，实际峰值: ${peak}`);
    assert.ok(peak <= 5, `不得超过并发上限 5，实际峰值: ${peak}`);

    // 早停验证
    let executed = 0;
    await runConcurrentPool(
      items,
      2,
      async () => {
        executed += 1;
        await new Promise((r) => setTimeout(r, 5));
        return true;
      },
      { shouldStop: () => executed >= 4 },
    );
    assert.ok(executed <= 6, `早停应限制已执行任务数，实际: ${executed}`);
  });
});

describe('2. 全量原生 + HIP-3 永续宇宙发现与多连接 WS 分片', () => {
  it('selectFullPerpUniverseCoins 精确分类原生 Top30/full_perp_native 与 HIP-3 full_perp_hip3 并剔除下架币', () => {
    const nativeResponse: Parameters<typeof selectFullPerpUniverseCoins>[0]['nativeResponse'] = [
      {
        universe: [
          { name: 'BTC', szDecimals: 5, maxLeverage: 50 },
          { name: 'ETH', szDecimals: 4, maxLeverage: 50 },
          { name: 'SOL', szDecimals: 2, maxLeverage: 20 },
          { name: 'kPEPE', szDecimals: 0, maxLeverage: 10 },
          { name: 'LONGTAIL', szDecimals: 1, maxLeverage: 5 },
          { name: 'DEADCOIN', szDecimals: 1, maxLeverage: 5, isDelisted: true },
        ],
      },
      [
        { dayNtlVlm: '900000000', openInterest: '10000', markPx: '90000' },
        { dayNtlVlm: '500000000', openInterest: '100000', markPx: '3200' },
        { dayNtlVlm: '200000000', openInterest: '500000', markPx: '180' },
        { dayNtlVlm: '80000000', openInterest: '100000000', markPx: '0.01' },
        { dayNtlVlm: '50000', openInterest: '1000', markPx: '1' },
        { dayNtlVlm: '99999999', openInterest: '1000', markPx: '10' },
      ],
    ];

    const hip3DexResponses: Parameters<typeof selectFullPerpUniverseCoins>[0]['hip3DexResponses'] = [
      {
        dex: 'xyz',
        response: [
          {
            universe: [
              { name: 'xyz:NVDA', szDecimals: 3, maxLeverage: 10 },
              { name: 'GOLD', szDecimals: 2, maxLeverage: 20 },
              { name: 'xyz:OLD', szDecimals: 2, maxLeverage: 10, isDelisted: true },
            ],
          },
          [
            { dayNtlVlm: '120000000', openInterest: '50000', markPx: '140' },
            { dayNtlVlm: '90000000', openInterest: '20000', markPx: '2650' },
            { dayNtlVlm: '1000', openInterest: '0', markPx: '1' },
          ],
        ],
      },
    ];

    const res = selectFullPerpUniverseCoins({
      nativeResponse,
      hip3DexResponses,
      network: 'mainnet',
      topLimit: 4,
    });

    assert.equal(res.nativeActiveCount, 5);
    assert.equal(res.hip3ActiveCount, 2);
    assert.equal(res.activeCoins.length, 7);
    assert.deepEqual(res.delistedCoins.sort(), ['DEADCOIN', 'xyz:OLD']);

    const byCoin = res.allMarketCtxByCoin;
    assert.equal(byCoin.get('BTC')?.tier, 'core_anchor');
    assert.equal(byCoin.get('kPEPE')?.tier, 'dynamic_top30');
    assert.equal(byCoin.get('kPEPE')?.coin, 'kPEPE'); // 保留原生大小写
    assert.equal(byCoin.get('LONGTAIL')?.tier, 'full_perp_native');
    assert.equal(byCoin.get('xyz:NVDA')?.tier, 'full_perp_hip3');
    assert.equal(byCoin.get('xyz:NVDA')?.dex, 'xyz');
    assert.equal(byCoin.get('xyz:NVDA')?.marketType, 'hip3_perp');
    assert.equal(byCoin.get('xyz:GOLD')?.tier, 'full_perp_hip3');
    assert.equal(byCoin.get('xyz:GOLD')?.dex, 'xyz');
  });

  it('partitionCoinsIntoShards 将 371 个币精确切分为 4 片（每片 <=100 币）且去重保留大小写', () => {
    const coins = [
      ...Array.from({ length: 180 }, (_, i) => (i === 0 ? 'kPEPE' : `COIN${i}`)),
      ...Array.from({ length: 191 }, (_, i) => `xyz:STOCK${i}`),
      'kPEPE', // 重复项应自动去重
    ];
    const shards = partitionCoinsIntoShards(coins, 100);
    assert.equal(shards.length, 4);
    assert.deepEqual(
      shards.map((s) => s.length),
      [100, 100, 100, 71],
    );
    assert.equal(shards[0]?.[0], 'kPEPE');
    assert.equal(shards[3]?.[70], 'xyz:STOCK190');
  });

  it('WS trades 严格区分首包快照并正确派生 taker/maker', () => {
    const subAt = 1_700_000_000_000;
    assert.equal(
      isWsTradeSnapshot({
        tradeTimeMs: subAt,
        subscribedAtMs: subAt,
        isFirstMessageForCoin: true,
      }),
      true,
    );
    assert.equal(
      isWsTradeSnapshot({
        tradeTimeMs: subAt + 500,
        subscribedAtMs: subAt,
        isFirstMessageForCoin: false,
      }),
      false,
    );

    const buyer = '0x1111111111111111111111111111111111111111';
    const seller = '0x2222222222222222222222222222222222222222';
    const row = buildMarketTradeSliceRow({
      network: 'mainnet',
      coin: 'xyz:NVDA',
      tid: 1001,
      side: 'B',
      px: '140',
      sz: '10',
      users: [buyer, seller],
      fillTimeMs: subAt + 200,
      ingestedAtMs: subAt + 250,
      isSnapshot: false,
    });
    assert.equal(row.taker_address, buyer);
    assert.equal(row.maker_address, seller);
    assert.equal(row.notional_usd, '1400.000000');
  });
});

describe('3. L1 漏斗、Unified Account 零双算、is_self_liquidation 与 K 线已收盘截断', () => {
  it('L1 放行单次大单扫簿拆单与低频限价大户，拦截尘埃与多币做市矩阵', () => {
    assert.equal(
      evaluateL1Candidate({
        fillCount24h: 85,
        activeMinutes24h: 3,
        distinctCoins24h: 1,
        totalNotionalUsd24h: 1_000_000,
        maxSingleNotionalUsd: 60_000,
        takerRatio24h: 0.95,
      }).passed,
      true,
    );
    assert.equal(
      evaluateL1Candidate({
        fillCount24h: 14,
        activeMinutes24h: 8,
        distinctCoins24h: 2,
        totalNotionalUsd24h: 350_000,
        maxSingleNotionalUsd: 45_000,
        takerRatio24h: 0,
      }).passed,
      true,
    );
    assert.equal(
      evaluateL1Candidate({
        fillCount24h: 120,
        activeMinutes24h: 25,
        distinctCoins24h: 10,
        totalNotionalUsd24h: 400_000,
        maxSingleNotionalUsd: 12_000,
        takerRatio24h: 0.1,
      }).excludeReason,
      'l1_multi_coin_maker_matrix',
    );
  });

  it('L1-V3 消除满百塌缩、盘口执行深度优先、activeMins14d 防碎单误杀与 371 币原生山寨无歧视', () => {
    const sweetSpotSwing = evaluateL1Candidate({
      fillCount24h: 120,
      activeMinutes24h: 4,
      activeHours24h: 2,
      distinctCoins24h: 2,
      totalNotionalUsd24h: 480_000,
      maxSingleNotionalUsd: 80_000,
      takerRatio24h: 0.7,
      dirImbalance24h: 0.9,
      hip3Share24h: 0,
      candleCoveredShare24h: 1,
      seenSpanDays: 14,
      activeDays14d: 5,
      activeMins14d: 24,
    });
    const overheatedWhale = evaluateL1Candidate({
      fillCount24h: 220,
      activeMinutes24h: 22,
      activeHours24h: 12,
      distinctCoins24h: 9,
      totalNotionalUsd24h: 25_000_000,
      maxSingleNotionalUsd: 2_000_000,
      takerRatio24h: 0.9,
      dirImbalance24h: 0.1,
      hip3Share24h: 0,
      candleCoveredShare24h: 1,
      seenSpanDays: 2,
      activeDays14d: 1,
      activeMins14d: 120,
    });
    assert.equal(sweetSpotSwing.passed, true);
    assert.equal(overheatedWhale.passed, true);
    assert.ok(sweetSpotSwing.priorityScore < 100, 'L1-V3 必须消除满百塌缩');
    assert.ok(
      sweetSpotSwing.priorityScore > overheatedWhale.priorityScore,
      `甜点中大额波段应显著高于过热刷量巨鲸: ${sweetSpotSwing.priorityScore} vs ${overheatedWhale.priorityScore}`,
    );

    // 371 币原生山寨与主流币同等待遇，仅温和降权高摩擦 HIP-3，低流动未覆盖尾巴才被拦截
    const nativeAlt = evaluateL1Candidate({
      fillCount24h: 36,
      activeMinutes24h: 3,
      distinctCoins24h: 3,
      totalNotionalUsd24h: 300_000,
      maxSingleNotionalUsd: 60_000,
      takerRatio24h: 0.6,
      hip3Share24h: 0,
      candleCoveredShare24h: 1,
    });
    const hip3Heavy = evaluateL1Candidate({
      fillCount24h: 36,
      activeMinutes24h: 3,
      distinctCoins24h: 3,
      totalNotionalUsd24h: 300_000,
      maxSingleNotionalUsd: 60_000,
      takerRatio24h: 0.6,
      hip3Share24h: 1,
      candleCoveredShare24h: 1,
    });
    assert.equal(nativeAlt.passed, true);
    assert.ok(nativeAlt.priorityScore > hip3Heavy.priorityScore);

    const uncoveredTail = evaluateL1Candidate({
      fillCount24h: 6,
      activeMinutes24h: 2,
      distinctCoins24h: 1,
      totalNotionalUsd24h: 18_000,
      maxSingleNotionalUsd: 8_000,
      takerRatio24h: 0.8,
      candleCoveredShare24h: 0.2,
    });
    assert.equal(uncoveredTail.passed, false);
    assert.equal(uncoveredTail.excludeReason, 'l1_uncovered_illiquid_tail');
  });

  it('L2-V3 零额外 REST 五重止血剪枝精准拦截高磨损/短跨度/自强平/薄毛利/重马丁，不误杀 10d 空仓低频波段', () => {
    const nowMs = 1_750_000_000_000;
    const DAY = 86_400_000;
    const trader = '0x5555555555555555555555555555555555555555';
    const healthySnap = computePositionSnapshot({
      network: 'mainnet',
      traderAddress: trader,
      accountAbstraction: 'unifiedAccount',
      clearinghouseState: {
        time: nowMs,
        marginSummary: { accountValue: '50000', totalNtlPos: '0', totalRawUsd: '50000', totalMarginUsed: '0' },
        assetPositions: [],
      },
      spotClearinghouseState: { balances: [{ coin: 'USDC', total: '50000', hold: '0' }] },
    });

    // 构造跨度 24d、6 轮完整波段、最后一次成交在 10d 前（验证 12d 低频空仓容忍）、单轮毛利 +100bps、接了他人爆仓单（非自强平）
    const cleanFills: RawHlUserFill[] = [];
    for (let i = 0; i < 6; i += 1) {
      const openT = nowMs - (26 - i * 3) * DAY;
      const closeT = openT + 12 * 3_600_000;
      cleanFills.push(
        {
          coin: 'BTC',
          px: '100000',
          sz: '0.5',
          side: 'B',
          time: openT,
          tid: 100 + i * 2,
          startPosition: '0',
          closedPnl: '0',
          fee: '22.5',
          crossed: true,
          liquidation: i === 0 ? { liquidatedUser: '0xdeadbeef00000000000000000000000000000000' } : undefined,
        },
        {
          coin: 'BTC',
          px: '101000',
          sz: '0.5',
          side: 'A',
          time: closeT,
          tid: 101 + i * 2,
          startPosition: '0.5',
          closedPnl: '500',
          fee: '22.5',
          crossed: true,
        },
      );
    }
    const cleanScreen = evaluateL2Screen({
      rawFillsPage: cleanFills,
      snapshot: healthySnap,
      nowMs,
      traderAddress: trader,
    });
    assert.equal(cleanScreen.passed, true, `健康 10d 空仓波段不应被误剪: ${cleanScreen.pruneReasons.join(',')}`);
    assert.equal(cleanScreen.metrics.selfLiquidationCount, 0);
    assert.equal(cleanScreen.metrics.hasRecent12dPerpFill, true);
    assert.ok(cleanScreen.metrics.coarseGrossEqBps >= 95);

    // 负样本 1：自身强平 + 薄毛利 (<15bps)
    const badFills: RawHlUserFill[] = cleanFills.map((f, idx) => ({
      ...f,
      closedPnl: f.side === 'A' ? '20' : '0', // 仅 +4 bps 毛利
      liquidation: idx === 1 ? { liquidatedUser: trader } : undefined,
    }));
    const badScreen = evaluateL2Screen({
      rawFillsPage: badFills,
      snapshot: healthySnap,
      nowMs,
      traderAddress: trader,
    });
    assert.equal(badScreen.passed, false);
    assert.ok(badScreen.pruneReasons.includes('l2_self_liquidation'));
    assert.ok(badScreen.pruneReasons.includes('l2_coarse_gross_lt_15bps'));

    // 负样本 2：跨度不足 14d
    const shortSpanFills: RawHlUserFill[] = cleanFills.map((f, idx) => ({
      ...f,
      time: nowMs - (6 - Math.floor(idx / 2)) * DAY + (idx % 2) * 3_600_000,
    }));
    const shortScreen = evaluateL2Screen({
      rawFillsPage: shortSpanFills,
      snapshot: healthySnap,
      nowMs,
      traderAddress: trader,
    });
    assert.equal(shortScreen.passed, false);
    assert.ok(shortScreen.pruneReasons.includes('l2_span_lt_14d'));

    // 负样本 3：纯成交重度马丁（6 次深浮亏 -3% 逆势加仓）
    const martFills: RawHlUserFill[] = [...cleanFills];
    const martOpenT = nowMs - 20 * DAY;
    martFills.push({
      coin: 'ETH',
      px: '3000',
      sz: '10',
      side: 'B',
      time: martOpenT,
      tid: 900,
      startPosition: '0',
      closedPnl: '0',
      fee: '10',
      crossed: true,
    });
    let pos = 10;
    for (let k = 1; k <= 6; k += 1) {
      martFills.push({
        coin: 'ETH',
        px: String(3000 * (1 - 0.03 * k)),
        sz: '5',
        side: 'B',
        time: martOpenT + k * 3_600_000,
        tid: 900 + k,
        startPosition: String(pos),
        closedPnl: '0',
        fee: '5',
        crossed: true,
      });
      pos += 5;
    }
    const martScreen = evaluateL2Screen({
      rawFillsPage: martFills,
      snapshot: healthySnap,
      nowMs,
      traderAddress: trader,
    });
    assert.equal(martScreen.passed, false);
    assert.ok(martScreen.pruneReasons.includes('l2_heavy_martingale'));
  });

  it('Unified Account 扣除 spotUSDC.hold 零双算；普通账户不混入 Spot USDC 洗白浮亏', () => {
    const addr = '0xcf90cfec00000000000000000000000000000001';
    const unified = computePositionSnapshot({
      network: 'mainnet',
      traderAddress: addr,
      accountAbstraction: 'unifiedAccount',
      clearinghouseState: {
        time: 1_700_000_000_000,
        marginSummary: {
          accountValue: '6198916.31',
          totalNtlPos: '20000000',
          totalRawUsd: '8000000',
          totalMarginUsed: '4000000',
        },
        assetPositions: [
          {
            position: {
              coin: 'ETH',
              szi: '3000',
              entryPx: '3500',
              positionValue: '10000000',
              unrealizedPnl: '-1880000',
              leverage: { type: 'cross', value: 10 },
            },
          },
        ],
      },
      spotClearinghouseState: {
        balances: [{ coin: 'USDC', total: '11599306.67', hold: '6198916.31' }],
      },
    });
    assert.ok(Math.abs(unified.effectiveAccountValueNum - 11_599_306.67) < 0.01);
    assert.ok(unified.row.perp_unrealized_pnl_ratio < -0.3);

    const normal = computePositionSnapshot({
      network: 'mainnet',
      traderAddress: addr,
      accountAbstraction: 'disabled',
      clearinghouseState: {
        time: 1_700_000_000_000,
        marginSummary: {
          accountValue: '100000',
          totalNtlPos: '500000',
          totalRawUsd: '100000',
          totalMarginUsed: '80000',
        },
        assetPositions: [
          {
            position: {
              coin: 'BTC',
              szi: '-5',
              entryPx: '95000',
              positionValue: '500000',
              unrealizedPnl: '-40000',
              leverage: { type: 'cross', value: 5 },
            },
          },
        ],
      },
      spotClearinghouseState: {
        balances: [
          { coin: 'USDC', total: '5000000', hold: '0' },
          { coin: 'UBTC', total: '4.5', hold: '0' },
        ],
      },
      markPricesByCoin: new Map([['BTC', 100_000]]),
    });
    assert.equal(normal.effectiveAccountValueNum, 100_000);
    assert.equal(normal.row.spot_perp_hedge_ratio, 0.9);
    assert.equal(
      shouldFetchSpotState({
        accountAbstraction: 'disabled',
        accountValue: 100_000,
        hasPerpShort: true,
      }),
      true,
    );

    const screen = evaluateL2Screen({
      rawFillsPage: [],
      snapshot: normal,
      nowMs: 1_700_000_000_000,
    });
    assert.equal(screen.passed, false);
    assert.ok(screen.pruneReasons.includes('l2_spot_perp_hedge'));
    assert.ok(screen.pruneReasons.includes('l2_floating_loss_account'));
  });

  it('is_self_liquidation 不误判接爆仓对手方、保留负 fee、精确拆 market_type/dex 与截断未收盘 K 线', () => {
    const trader = '0x0fd468a700000000000000000000000000000001';
    const victim = '0xdeadbeef00000000000000000000000000000002';

    const counterparty = normalizeHlTraderFill({
      network: 'mainnet',
      traderAddress: trader,
      ingestedAtMs: 1_700_000_000_000,
      raw: {
        coin: 'ETH',
        px: '3000',
        sz: '10',
        side: 'B',
        time: 1_700_000_000_000,
        fee: '-0.75',
        crossed: false,
        tid: 1,
        liquidation: { liquidatedUser: victim },
      },
    });
    assert.equal(counterparty?.is_self_liquidation, 0);
    assert.equal(counterparty?.fee, '-0.75000000');

    const selfLiq = normalizeHlTraderFill({
      network: 'mainnet',
      traderAddress: trader,
      ingestedAtMs: 1_700_000_000_000,
      raw: {
        coin: 'xyz:AMD',
        px: '150',
        sz: '5',
        side: 'A',
        time: 1_700_000_000_000,
        fee: '0.5',
        crossed: true,
        tid: 2,
        liquidation: { liquidatedUser: trader.toUpperCase() },
      },
    });
    assert.equal(selfLiq?.is_self_liquidation, 1);
    assert.equal(selfLiq?.market_type, 'hip3_perp');
    assert.equal(selfLiq?.dex, 'xyz');

    const intervalMs = 900_000;
    const baseOpen = 1_700_000_100_000;
    const { rows, droppedUnclosedCount } = normalizeClosedCandles({
      network: 'mainnet',
      coin: 'BTC',
      interval: '15m',
      nowMs: baseOpen + intervalMs * 2 + 500,
      safetyBufferMs: 2_000,
      rawCandles: [
        {
          t: baseOpen,
          T: baseOpen + intervalMs - 1,
          s: 'BTC',
          i: '15m',
          o: '90000',
          h: '90500',
          l: '89800',
          c: '90200',
          v: '10',
          n: 100,
        },
        {
          t: baseOpen + intervalMs,
          T: baseOpen + intervalMs * 2 - 1,
          s: 'BTC',
          i: '15m',
          o: '90200',
          h: '90400',
          l: '90100',
          c: '90300',
          v: '5',
          n: 50,
        },
      ],
    });
    assert.equal(rows.length, 1);
    assert.equal(droppedUnclosedCount, 1);
    assert.equal(rows[0]?.close_time_ms, baseOpen + intervalMs);
    assert.equal(rows[0]?.is_closed, 1);
  });
});

describe('4. 逆向分段防 10k 丢近端 & 单地址内多子请求并发回溯', () => {
  it('触达上限立即停止更远分段，完整保留近 30d 成交', async () => {
    const nowMs = 1_700_000_000_000;
    const DAY = 86_400_000;
    const segs = buildReverseBackfillSegments(nowMs, 90, 30);
    assert.equal(segs.length, 3);

    const called: number[] = [];
    const res = await fetchTraderFillsReverse90d({
      network: 'mainnet',
      traderAddress: '0x3333333333333333333333333333333333333333',
      nowMs,
      maxTotalFills: 5,
      fetchSegmentPage: async ({ startTime }) => {
        called.push(startTime);
        const baseTid = called.length * 100;
        return [0, 1, 2].map((i) => ({
          coin: 'BTC',
          px: '95000',
          sz: '0.1',
          side: 'B' as const,
          time: startTime + (i + 1) * 60_000,
          tid: baseTid + i,
          crossed: true,
        }));
      },
    });
    assert.equal(called.length, 2);
    assert.equal(res.truncated, true);
    assert.equal(res.rows.filter((r) => r.fill_time_ms >= nowMs - 30 * DAY).length, 3);
  });

  it('backfillSingleTrader90d 并发执行 fills / ledger / userFunding 子请求', async () => {
    let activeRequests = 0;
    let peakRequests = 0;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      activeRequests += 1;
      if (activeRequests > peakRequests) peakRequests = activeRequests;
      await new Promise((r) => setTimeout(r, 15));
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      activeRequests -= 1;

      if (body.type === 'userFillsByTime') {
        const fills: RawHlUserFill[] = [
          {
            coin: 'BTC',
            px: '90000',
            sz: '0.1',
            side: 'B',
            time: 1_700_000_000_000,
            tid: 5001,
            fee: '-0.12',
            crossed: false,
          },
        ];
        return new Response(JSON.stringify(fills), { status: 200 });
      }
      if (body.type === 'userNonFundingLedgerUpdates') {
        return new Response(
          JSON.stringify([
            { time: 1_700_000_000_000, hash: '0xabc', delta: { type: 'deposit', usdc: '10000' } },
          ]),
          { status: 200 },
        );
      }
      if (body.type === 'userFunding') {
        return new Response(
          JSON.stringify([
            {
              time: 1_700_000_000_000,
              delta: { coin: 'BTC', usdc: '12.5', szi: '0.1', fundingRate: '0.0001' },
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const limiter = new HlTokenBucketRateLimiter({
      requestsPerMinute: 600,
      burstCapacity: 10,
      maxConcurrency: 6,
      onLog: () => undefined,
    });
    const hlClient = new HlRestClient({
      network: 'mainnet',
      rateLimiter: limiter,
      fetchFn: mockFetch,
    });

    const insertedTables: string[] = [];
    const mockCh: ClickHouseLike = {
      insert: async ({ table }) => {
        insertedTables.push(table);
      },
      query: async () => ({ json: async () => [] }),
    };
    const mockPg: PgPoolLike = {
      query: async () => ({ rows: [], rowCount: 1 }),
    };

    const res = await backfillSingleTrader90d({
      hlClient,
      ch: mockCh,
      pg: mockPg,
      network: 'mainnet',
      traderAddress: '0x4444444444444444444444444444444444444444',
      nowMs: 1_700_000_010_000,
      onLog: () => undefined,
    });

    assert.ok(peakRequests >= 2, `单地址子请求应并发执行，实际并发峰值: ${peakRequests}`);
    assert.equal(res.fillsWritten, 1);
    assert.equal(res.ledgerWritten, 1);
    assert.equal(res.fundingWritten, 1);
    assert.ok(insertedTables.includes('echelonfi.hl_trader_fills'));
    assert.ok(insertedTables.includes('echelonfi.hl_trader_ledger_updates'));
    assert.ok(insertedTables.includes('echelonfi.hl_trader_funding_payments'));
  });
});

describe('5. 独立服务调度器防重入、每日快照与 4108 HTTP 观测控制接口', () => {
  it('DataCenterScheduler 防重入互斥锁阻止同一任务并发执行，且正确处理每日 UTC 00:05 快照与优雅退出', async () => {
    const config = {
      ...loadDataCenterConfig(),
      enableWsDaemon: false,
      enableScheduler: false,
      candles15mIntervalMs: 60_000,
      l1IntervalMs: 60_000,
      hourlyMarketIntervalMs: 60_000,
      p1BackfillIntervalMs: 60_000,
      traderRollingIntervalMs: 60_000,
      intelIntervalMs: 60_000,
      universeRefreshIntervalMs: 60_000,
      dailySnapshotCheckIntervalMs: 60_000,
    };

    let fakeNow = Date.parse('2026-12-20T00:04:00Z');
    const mockPg: PgPoolLike = { query: async () => ({ rows: [], rowCount: 0 }) };
    const mockCh: ClickHouseLike = {
      insert: async () => undefined,
      query: async () => ({ json: async () => [] }),
    };
    const rateLimiter = new HlTokenBucketRateLimiter({ onLog: () => undefined });
    const hlClient = new HlRestClient({ network: 'mainnet', rateLimiter });

    let releaseSlowJob!: () => void;
    let slowJobExecutions = 0;
    let dailySnapshotExecutions = 0;

    const scheduler = new DataCenterScheduler({
      config,
      pg: mockPg,
      ch: mockCh,
      hlClient,
      nowFn: () => fakeNow,
      onLog: () => undefined,
      jobOverrides: {
        l1_funnel: async () => {
          slowJobExecutions += 1;
          await new Promise<void>((resolve) => {
            releaseSlowJob = resolve;
          });
          return { scanned: 100 };
        },
        daily_snapshot: async () => {
          dailySnapshotExecutions += 1;
          return { snapshotDate: '2026-12-20', insertedRows: 10 };
        },
      },
    });

    scheduler.start();
    assert.equal(scheduler.isRunning(), true);

    // 连续触发 2 次同一任务：第 2 次必须被互斥锁拦截
    const firstPromise = scheduler.triggerJob('l1_funnel');
    const secondRes = await scheduler.triggerJob('l1_funnel');
    assert.equal(secondRes.triggered, false);
    assert.equal(secondRes.reason, 'already_running');
    assert.equal(scheduler.getStatus().jobs.l1_funnel.skipCount, 1);

    releaseSlowJob();
    const firstRes = await firstPromise;
    assert.equal(firstRes.triggered, true);
    assert.equal(slowJobExecutions, 1);

    // UTC 00:04 不触发；UTC 00:06 触发且同日幂等不重复触发
    assert.equal(isPastUtcDailySnapshotCutoff(fakeNow).shouldTrigger, false);
    assert.equal(await scheduler.checkAndTriggerDailySnapshot(), null);

    fakeNow = Date.parse('2026-12-20T00:06:00Z');
    assert.equal(isPastUtcDailySnapshotCutoff(fakeNow).shouldTrigger, true);
    const snap1 = await scheduler.checkAndTriggerDailySnapshot();
    assert.equal(snap1?.triggered, true);
    const snap2 = await scheduler.checkAndTriggerDailySnapshot();
    assert.equal(snap2, null);
    assert.equal(dailySnapshotExecutions, 1);

    // 优雅停止后不再接受新任务
    await scheduler.stop();
    assert.equal(scheduler.isRunning(), false);
    const afterStop = await scheduler.triggerJob('l1_funnel');
    assert.equal(afterStop.triggered, false);
    assert.equal(afterStop.reason, 'stopping');
  });

  it('HTTP 接口 /health、/version、/v1/sync/status 与 /v1/sync/trigger 全链路通过', async () => {
    const config = {
      ...loadDataCenterConfig(),
      enableWsDaemon: false,
      enableScheduler: false,
    };
    const mockPg: PgPoolLike = { query: async () => ({ rows: [], rowCount: 0 }) };
    const mockCh: ClickHouseLike = {
      insert: async () => undefined,
      query: async () => ({ json: async () => [] }),
    };
    const rateLimiter = new HlTokenBucketRateLimiter({
      requestsPerMinute: 50,
      maxConcurrency: 6,
      onLog: () => undefined,
    });
    const hlClient = new HlRestClient({ network: 'mainnet', rateLimiter });
    const scheduler = new DataCenterScheduler({
      config,
      pg: mockPg,
      ch: mockCh,
      hlClient,
      onLog: () => undefined,
      jobOverrides: {
        universe_refresh: async () => ({ totalActiveCoins: 375, nativeActiveCount: 180, hip3ActiveCount: 195 }),
      },
    });

    const app = await createServiceApp({
      serviceName: 'data-center-service',
      version: '0.0.1',
      network: 'mainnet',
      logger: false,
    });
    registerDataCenterRoutes(app, {
      config,
      pg: mockPg,
      ch: mockCh,
      rateLimiter,
      scheduler,
    });

    const healthRes = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.json().service, 'data-center-service');

    const versionRes = await app.inject({ method: 'GET', url: '/version' });
    assert.equal(versionRes.statusCode, 200);
    assert.equal(versionRes.json().service, 'data-center-service');

    const statusRes = await app.inject({ method: 'GET', url: '/v1/sync/status' });
    assert.equal(statusRes.statusCode, 200);
    const statusJson = statusRes.json();
    assert.equal(statusJson.service, 'data-center-service');
    assert.equal(statusJson.config.enableEmbeddedIntel, false);
    assert.equal(statusJson.rateLimiter.maxRequestsPerMinute, 50);
    assert.equal(statusJson.rateLimiter.maxConcurrency, 6);
    assert.ok(statusJson.backfillProgress);

    const triggerRes = await app.inject({
      method: 'POST',
      url: '/v1/sync/trigger',
      payload: { job: 'universe_refresh', async: false },
    });
    assert.equal(triggerRes.statusCode, 200);
    const triggerJson = triggerRes.json();
    assert.equal(triggerJson.accepted, true);
    assert.equal(triggerJson.summary.totalActiveCoins, 375);

    await app.close();
  });
});
