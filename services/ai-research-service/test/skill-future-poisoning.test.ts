import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  REFINED_MAX_MATCHED_SKILLS,
  REFINED_BASE_SKILLS,
  REFINED_BASE_SKILL_VERSION,
  scanAnonymizationLeaks,
  type RichPitCandle,
  type RichPitFill,
  type RichPitFunding,
  type PitMacroIndex,
  type PitPositionSnapshot,
} from '@echelonfi/decision-core';
import {
  ChDatasetLoader,
  createRichInMemoryPitSource,
  type LocalClickHouseDataset,
  type LocalIntelEventRow,
  type LocalRawSimFill,
} from '../src/ch-dataset-loader.js';
import type { CopyBacktestCandle } from '../src/copy-preview-simulator.js';
import { computeV2DecisionInputsForPoisoning } from '../src/experiment-runner.js';

const W1 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
const W2 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 9, 15, 0, 0, 0);

const UNIVERSE_TICKERS = [
  'BTC',
  'ETH',
  'SOL',
  'HYPE',
  'kPEPE',
  'ARB',
  'DOGE',
  'xyz:NVDA',
  'xyz:TSLA',
  'xyz:GOLD',
];

interface FixtureBundle {
  fills: LocalRawSimFill[];
  pitFillsByWhale: Record<string, RichPitFill[]>;
  candles15m: Record<string, RichPitCandle[]>;
  candles1h: Record<string, RichPitCandle[]>;
  candles4h: Record<string, RichPitCandle[]>;
  funding: Record<string, RichPitFunding[]>;
  snapshots: Record<string, PitPositionSnapshot[]>;
  intelEvents: LocalIntelEventRow[];
  macroIndices: Record<string, PitMacroIndex[]>;
}

function buildCleanFixture(): FixtureBundle {
  const coins = ['BTC', 'ETH', 'kPEPE', 'xyz:NVDA'];
  const basePx: Record<string, number> = {
    BTC: 64_000,
    ETH: 2_800,
    kPEPE: 0.014,
    'xyz:NVDA': 138.5,
  };

  const candles1h: Record<string, RichPitCandle[]> = {};
  const candles4h: Record<string, RichPitCandle[]> = {};
  const candles15m: Record<string, RichPitCandle[]> = {};
  const funding: Record<string, RichPitFunding[]> = {};

  const start1h = T0 - 200 * HOUR_MS;
  for (const coin of coins) {
    const p0 = basePx[coin]!;
    candles1h[coin] = Array.from({ length: 340 }, (_, i) => {
      const openMs = start1h + i * HOUR_MS;
      const px = p0 * (1 + 0.0008 * i + 0.006 * Math.sin(i / 5));
      return {
        interval: '1h',
        openMs,
        closeMs: openMs + HOUR_MS,
        open: px * 0.998,
        high: px * 1.006,
        low: px * 0.994,
        close: px,
        volume: 1000,
        quoteVolume: px * 1000,
        tradeCount: 120,
        isClosed: true,
      };
    });

    candles4h[coin] = Array.from({ length: 110 }, (_, i) => {
      const openMs = T0 - 240 * HOUR_MS + i * 4 * HOUR_MS;
      const px = p0 * (1 + 0.0025 * i + 0.01 * Math.cos(i / 4));
      return {
        interval: '4h',
        openMs,
        closeMs: openMs + 4 * HOUR_MS,
        open: px * 0.996,
        high: px * 1.012,
        low: px * 0.99,
        close: px,
        volume: 4000,
        quoteVolume: px * 4000,
        tradeCount: 480,
        isClosed: true,
      };
    });

    candles15m[coin] = Array.from({ length: 480 }, (_, i) => {
      const openMs = T0 - 24 * HOUR_MS + i * 900_000;
      const px = p0 * (1.15 + 0.0002 * i + 0.003 * Math.sin(i / 3));
      return {
        interval: '15m',
        openMs,
        closeMs: openMs + 900_000,
        open: px * 0.999,
        high: px * 1.003,
        low: px * 0.997,
        close: px,
        volume: 250,
        quoteVolume: px * 250,
        tradeCount: 30,
        isClosed: true,
      };
    });

    funding[coin] = Array.from({ length: 340 }, (_, i) => ({
      timeMs: start1h + i * HOUR_MS,
      rate: coin === 'kPEPE' ? 0.00012 : 0.00005,
      premium: 0.00002,
    }));
  }

  const fills: LocalRawSimFill[] = [];
  const pitFillsByWhale: Record<string, RichPitFill[]> = { [W1]: [], [W2]: [] };
  let tid = 1;
  const addFill = (p: {
    whale: `0x${string}`;
    coin: string;
    side: 'B' | 'A';
    px: number;
    sz: number;
    timeMs: number;
    startPosition: number;
    closedPnl: number;
    dir: string;
  }) => {
    const id = tid++;
    const mt = p.coin.includes(':') ? 'hip3_perp' : 'perp';
    const raw: LocalRawSimFill = {
      whaleAddress: p.whale,
      coin: p.coin,
      side: p.side,
      px: p.px,
      sz: p.sz,
      timeMs: p.timeMs,
      tid: id,
      tidStr: String(id),
      oid: String(50_000 + id),
      twapId: null,
      marketType: mt,
      dex: mt === 'hip3_perp' ? p.coin.split(':')[0]! : '',
      dir: p.dir,
      notionalUsd: p.px * p.sz,
      feeUsdc: p.px * p.sz * 0.00045,
      closedPnl: p.closedPnl,
      startPosition: p.startPosition,
      crossed: true,
      isSelfLiquidation: false,
      hash: `0x${id.toString(16).padStart(8, '0')}`,
    };
    fills.push(raw);
    pitFillsByWhale[p.whale]!.push({
      timeMs: raw.timeMs,
      tid: raw.tidStr,
      oid: raw.oid,
      twapId: null,
      coin: raw.coin,
      marketType: mt,
      dex: raw.dex,
      side: raw.side,
      dir: raw.dir,
      px: raw.px,
      sz: raw.sz,
      notionalUsd: raw.notionalUsd,
      startPosition: raw.startPosition,
      closedPnl: raw.closedPnl,
      fee: raw.feeUsdc,
      feeToken: 'USDC',
      crossed: true,
      isSelfLiquidation: false,
      hash: raw.hash,
    });
  };

  // 热身期 30d 完整轮次（W1 做 ETH/kPEPE，W2 做 xyz:NVDA/BTC）
  for (let i = 0; i < 8; i += 1) {
    const tOpen = T0 - (24 - i * 2) * DAY_MS;
    addFill({
      whale: W1,
      coin: i % 2 === 0 ? 'ETH' : 'kPEPE',
      side: 'B',
      px: i % 2 === 0 ? 2700 : 0.013,
      sz: i % 2 === 0 ? 2 : 100_000,
      timeMs: tOpen,
      startPosition: 0,
      closedPnl: 0,
      dir: 'Open Long',
    });
    addFill({
      whale: W1,
      coin: i % 2 === 0 ? 'ETH' : 'kPEPE',
      side: 'A',
      px: i % 2 === 0 ? 2790 : 0.0138,
      sz: i % 2 === 0 ? 2 : 100_000,
      timeMs: tOpen + 5 * HOUR_MS,
      startPosition: i % 2 === 0 ? 2 : 100_000,
      closedPnl: i % 2 === 0 ? 180 : 80,
      dir: 'Close Long',
    });

    addFill({
      whale: W2,
      coin: i % 2 === 0 ? 'xyz:NVDA' : 'BTC',
      side: 'A',
      px: i % 2 === 0 ? 140 : 63_000,
      sz: i % 2 === 0 ? 20 : 0.1,
      timeMs: tOpen + HOUR_MS,
      startPosition: 0,
      closedPnl: 0,
      dir: 'Open Short',
    });
    addFill({
      whale: W2,
      coin: i % 2 === 0 ? 'xyz:NVDA' : 'BTC',
      side: 'B',
      px: i % 2 === 0 ? 136 : 62_100,
      sz: i % 2 === 0 ? 20 : 0.1,
      timeMs: tOpen + 6 * HOUR_MS,
      startPosition: i % 2 === 0 ? -20 : -0.1,
      closedPnl: i % 2 === 0 ? 80 : 90,
      dir: 'Close Short',
    });
  }

  // 回测窗内 6 个分布于非整点分钟的开/加/平仓信号（覆盖 major/altcoin/HIP-3 及马丁/顺势加仓）
  addFill({
    whale: W1,
    coin: 'ETH',
    side: 'B',
    px: 3250,
    sz: 2,
    timeMs: T0 + 8 * HOUR_MS + 19 * 60_000,
    startPosition: 0,
    closedPnl: 0,
    dir: 'Open Long',
  });
  addFill({
    whale: W1,
    coin: 'ETH',
    side: 'B',
    px: 3150, // 浮亏加仓 -> 触发 martingale-knife-guard
    sz: 3,
    timeMs: T0 + 18 * HOUR_MS + 37 * 60_000,
    startPosition: 2,
    closedPnl: 0,
    dir: 'Open Long',
  });
  addFill({
    whale: W1,
    coin: 'kPEPE',
    side: 'B',
    px: 0.0165,
    sz: 200_000,
    timeMs: T0 + 30 * HOUR_MS + 44 * 60_000,
    startPosition: 0,
    closedPnl: 0,
    dir: 'Open Long',
  });
  addFill({
    whale: W2,
    coin: 'xyz:NVDA',
    side: 'B',
    px: 162.4,
    sz: 30,
    timeMs: T0 + 44 * HOUR_MS + 7 * 60_000,
    startPosition: 0,
    closedPnl: 0,
    dir: 'Open Long',
  });
  addFill({
    whale: W2,
    coin: 'BTC',
    side: 'A',
    px: 74_800,
    sz: 0.2,
    timeMs: T0 + 62 * HOUR_MS + 51 * 60_000,
    startPosition: 0,
    closedPnl: 0,
    dir: 'Open Short',
  });

  const snapshots: Record<string, PitPositionSnapshot[]> = {
    [W1]: [
      {
        snapshotTimeMs: T0 + 8 * HOUR_MS + 15 * 60_000,
        accountAbstraction: 'unifiedAccount',
        accountValue: 50_000,
        spotUsdcUsd: 120_000,
        spotUsdcHoldUsd: 50_000,
        spotUsdcAvailableUsd: 70_000,
        effectiveAccountValue: 120_000,
        totalNtlPos: 20_000,
        totalMarginUsed: 4_000,
        totalUnrealizedPnl: 1_200,
        unrealizedPnlRatio: 0.01,
        perpUnrealizedPnlRatio: 0.024,
        perpNetDeltaRatio: 1,
        spotNonUsdcNtlUsd: 0,
        spotPerpHedgeRatio: 0,
        openPositionsCount: 1,
        maxPositionLeverage: 5,
        positionsJson: '[]',
      },
    ],
    [W2]: [],
  };

  const intelEvents: LocalIntelEventRow[] = [
    {
      itemId: 'intel-stable-1',
      source: 'coindesk_rss',
      assetSymbol: 'MARKET',
      eventCategory: 'etf_or_institutional_flow',
      sourceCategory: 'global_media',
      assetClass: 'market_wide',
      impactScope: 'market_wide',
      severityLevel: 1,
      sentimentScore: 0.25,
      eventDedupBucket: 'etf:market:100',
      publishedAtMs: T0 + 6 * HOUR_MS,
      ingestedAtMs: T0 + 6 * HOUR_MS + 10_000,
      effectiveAvailableAtMs: T0 + 6 * HOUR_MS + 10_000,
      isBackfilled: false,
    },
    {
      itemId: 'intel-nvda-1',
      source: 'panews_rss',
      assetSymbol: 'xyz:NVDA',
      eventCategory: 'market_structure_other',
      sourceCategory: 'zh_flash',
      assetClass: 'HIP-3',
      impactScope: 'single_asset_isolated',
      severityLevel: 1,
      sentimentScore: 0.3,
      eventDedupBucket: 'mkt:nvda:200',
      publishedAtMs: T0 + 42 * HOUR_MS,
      ingestedAtMs: T0 + 42 * HOUR_MS + 5_000,
      effectiveAvailableAtMs: T0 + 42 * HOUR_MS + 5_000,
      isBackfilled: false,
    },
  ];

  const macroIndices: Record<string, PitMacroIndex[]> = {
    fear_greed_index: [
      {
        indexName: 'fear_greed_index',
        valueNum: 54,
        classification: 'neutral',
        publishedAtMs: T0 - DAY_MS,
        effectiveAvailableAtMs: T0 - DAY_MS + HOUR_MS,
        isBackfilled: true,
        source: 'alternative_fng',
      },
      {
        indexName: 'fear_greed_index',
        valueNum: 58,
        classification: 'neutral',
        publishedAtMs: T0,
        effectiveAvailableAtMs: T0 + HOUR_MS,
        isBackfilled: true,
        source: 'alternative_fng',
      },
    ],
  };

  return {
    fills,
    pitFillsByWhale,
    candles15m,
    candles1h,
    candles4h,
    funding,
    snapshots,
    intelEvents,
    macroIndices,
  };
}

function toLocalDataset(bundle: FixtureBundle): LocalClickHouseDataset {
  const endMs = T0 + 80 * HOUR_MS;
  const candles1hForSim = new Map<string, CopyBacktestCandle[]>();
  for (const [coin, bars] of Object.entries(bundle.candles1h)) {
    candles1hForSim.set(
      coin,
      bars
        .filter((b) => b.openMs <= endMs)
        .map((b) => ({
          time: Math.floor(b.openMs / 1000),
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
        })),
    );
  }

  const pitSource = createRichInMemoryPitSource({
    fillsByWhale: bundle.pitFillsByWhale,
    candles15m: bundle.candles15m,
    candles1h: bundle.candles1h,
    candles4h: bundle.candles4h,
    fundingByCoin: bundle.funding,
    snapshotsByWhale: bundle.snapshots,
    intelEvents: bundle.intelEvents,
    macroIndicesByName: bundle.macroIndices,
    whaleDataStartMs: {
      [W1]: T0 - 30 * DAY_MS,
      [W2]: T0 - 30 * DAY_MS,
    },
  });

  const loader = new ChDatasetLoader({
    fetchImpl: (async () => new Response('', { status: 200 })) as typeof fetch,
  });

  return {
    network: 'mainnet',
    whaleAddresses: [W1, W2],
    requestedStartMs: T0,
    requestedEndMs: endMs,
    simStartMs: T0,
    simEndMs: endMs,
    rawFills: bundle.fills,
    fillsByWhale: new Map(Object.entries(bundle.pitFillsByWhale)),
    candlesByInterval: {
      '15m': new Map(Object.entries(bundle.candles15m)),
      '1h': new Map(Object.entries(bundle.candles1h)),
      '4h': new Map(Object.entries(bundle.candles4h)),
    },
    candles1hForSim,
    fundingByCoin: new Map(Object.entries(bundle.funding)),
    snapshotsByWhale: new Map(Object.entries(bundle.snapshots)),
    intelEvents: bundle.intelEvents,
    macroIndicesByName: new Map(Object.entries(bundle.macroIndices)),
    assetMaxLeverageByCoin: new Map([
      ['BTC', 40],
      ['ETH', 25],
      ['kPEPE', 10],
      ['xyz:NVDA', 10],
    ]),
    assetClassByCoin: new Map([
      ['BTC', 'major'],
      ['ETH', 'major'],
      ['kPEPE', 'altcoin'],
      ['xyz:NVDA', 'HIP-3'],
    ]),
    universeTickers: UNIVERSE_TICKERS,
    whaleDataStartMs: new Map([
      [W1, T0 - 30 * DAY_MS],
      [W2, T0 - 30 * DAY_MS],
    ]),
    whaleHitLimit: new Map([
      [W1, false],
      [W2, false],
    ]),
    hasLocalData: true,
    pitSource,
    liveChPitSource: loader.liveChPitSource,
    loadStats: {
      elapsedMs: 1,
      fillsCount: bundle.fills.length,
      candles15mCount: 1920,
      candles1hCount: 1360,
      candles4hCount: 440,
      fundingCount: 1360,
      snapshotsCount: 1,
      intelEventsCount: bundle.intelEvents.length,
      macroIndicesCount: 2,
      universeCoinsCount: UNIVERSE_TICKERS.length,
      coinsCovered: ['BTC', 'ETH', 'kPEPE', 'xyz:NVDA'],
      missingCandleCoins: [],
    },
  };
}

describe('V2 全特征 + 媒体情报 + Skill 路由 + Prompt Assembler Bit-for-Bit 未来投毒测试', () => {
  it('篡改每个决策点 t 之后的 15m/1h/4h/未收盘 K 线、成交、资金费、持仓快照、媒体新闻（含改稿）与宏观指数，全输出必须 100% Bit-for-Bit 不变且 0 泄密', async () => {
    const cleanBundle = buildCleanFixture();
    const cleanDs = toLocalDataset(cleanBundle);
    const cleanSnapshots = await computeV2DecisionInputsForPoisoning({
      dataset: cleanDs,
      startTimeMs: T0,
      endTimeMs: T0 + 80 * HOUR_MS,
    });

    assert.equal(cleanSnapshots.length, 5, `预期 5 个 V2 决策点，实际 ${cleanSnapshots.length}`);

    // 验证所有 V2 Prompt 通过动态全量 Ticker 匿名化安检门（0 泄露）
    for (const snap of cleanSnapshots) {
      const leaks = scanAnonymizationLeaks(snap.promptInput, {
        universeTickers: UNIVERSE_TICKERS,
        signalCoin: snap.richFeatures.signal.coin,
        signalWhalePx: snap.richFeatures.signal.whalePxRaw,
      });
      assert.deepEqual(
        leaks,
        [],
        `决策点 ${snap.signalKey} 匿名化扫描发现泄露: ${JSON.stringify(leaks)}`,
      );
    }

    // 逐决策点 t 注入 7 大类极端未来毒药
    for (const target of cleanSnapshots) {
      const t = target.decisionTimeMs;
      const poisonBars = (record: Record<string, RichPitCandle[]>, intervalMs: number) => {
        const next: Record<string, RichPitCandle[]> = {};
        for (const [coin, bars] of Object.entries(record)) {
          next[coin] = [
            ...bars.map((b) =>
              b.closeMs > t || b.openMs + intervalMs > t
                ? {
                    ...b,
                    open: b.open * 19,
                    high: b.high * 99,
                    low: b.low * 0.01,
                    close: b.close * 77,
                  }
                : b,
            ),
            // 额外注入一根显式未收盘 (isClosed: false) 的当根 K 线
            {
              interval: bars[0]!.interval,
              openMs: t - Math.floor(intervalMs / 2),
              closeMs: t,
              open: 999_999,
              high: 999_999,
              low: 0.0001,
              close: 888_888,
              volume: 999_999,
              quoteVolume: 999_999,
              tradeCount: 999,
              isClosed: false as unknown as true,
            },
          ];
        }
        return next;
      };

      const poisonedFills: LocalRawSimFill[] = [
        ...cleanBundle.fills.map((f) =>
          f.timeMs > t ? { ...f, px: 999_999, sz: 999_999, closedPnl: -9_999_999 } : f,
        ),
        ...Array.from({ length: 120 }, (_, k) => ({
          whaleAddress: k % 2 === 0 ? W1 : W2,
          coin: k % 2 === 0 ? 'ETH' : 'xyz:NVDA',
          side: (k % 2 === 0 ? 'A' : 'B') as 'B' | 'A',
          px: 999_999,
          sz: 500,
          timeMs: t + 1 + k * 1_500,
          tid: 900_000 + k,
          tidStr: String(900_000 + k),
          oid: String(900_000 + k),
          twapId: null,
          marketType: (k % 2 === 0 ? 'perp' : 'hip3_perp') as 'perp' | 'hip3_perp',
          dex: k % 2 === 0 ? '' : 'xyz',
          dir: 'Close Long',
          notionalUsd: 500_000_000,
          feeUsdc: 1000,
          closedPnl: -500_000,
          startPosition: 500,
          crossed: true,
          isSelfLiquidation: true,
          hash: `0xpoison${k}`,
        })),
      ];

      const poisonedPitFills: Record<string, RichPitFill[]> = { [W1]: [], [W2]: [] };
      for (const f of poisonedFills) {
        poisonedPitFills[f.whaleAddress]!.push({
          timeMs: f.timeMs,
          tid: f.tidStr,
          oid: f.oid,
          twapId: null,
          coin: f.coin,
          marketType: f.marketType,
          dex: f.dex,
          side: f.side,
          dir: f.dir,
          px: f.px,
          sz: f.sz,
          notionalUsd: f.notionalUsd,
          startPosition: f.startPosition,
          closedPnl: f.closedPnl,
          fee: f.feeUsdc,
          feeToken: 'USDC',
          crossed: f.crossed,
          isSelfLiquidation: f.isSelfLiquidation,
          hash: f.hash,
        });
      }

      const poisonedFunding: Record<string, RichPitFunding[]> = {};
      for (const [coin, rows] of Object.entries(cleanBundle.funding)) {
        poisonedFunding[coin] = rows.map((r) =>
          r.timeMs > t ? { ...r, rate: 0.88, premium: 0.5 } : r,
        );
      }

      const poisonedSnapshots: Record<string, PitPositionSnapshot[]> = {
        [W1]: [
          ...cleanBundle.snapshots[W1]!,
          {
            snapshotTimeMs: t + 1,
            accountAbstraction: 'unifiedAccount',
            accountValue: 100,
            spotUsdcUsd: 100,
            spotUsdcHoldUsd: 100,
            spotUsdcAvailableUsd: 0,
            effectiveAccountValue: 100,
            totalNtlPos: 1_000_000,
            totalMarginUsed: 100,
            totalUnrealizedPnl: -999_999,
            unrealizedPnlRatio: -0.99,
            perpUnrealizedPnlRatio: -0.99,
            perpNetDeltaRatio: 0,
            spotNonUsdcNtlUsd: 0,
            spotPerpHedgeRatio: 1,
            openPositionsCount: 50,
            maxPositionLeverage: 50,
            positionsJson: '[]',
          },
        ],
        [W2]: [
          {
            snapshotTimeMs: t + 1,
            accountAbstraction: 'disabled',
            accountValue: 100,
            spotUsdcUsd: 0,
            spotUsdcHoldUsd: 0,
            spotUsdcAvailableUsd: 0,
            effectiveAccountValue: 100,
            totalNtlPos: 500_000,
            totalMarginUsed: 100,
            totalUnrealizedPnl: -99_000,
            unrealizedPnlRatio: -0.99,
            perpUnrealizedPnlRatio: -0.99,
            perpNetDeltaRatio: 0,
            spotNonUsdcNtlUsd: 0,
            spotPerpHedgeRatio: null,
            openPositionsCount: 20,
            maxPositionLeverage: 50,
            positionsJson: '[]',
          },
        ],
      };

      const poisonedIntel: LocalIntelEventRow[] = [
        ...cleanBundle.intelEvents,
        // 1) t+1ms 未来黑天鹅黑客事件
        {
          itemId: `future-hack-${t}`,
          source: 'coindesk_rss',
          assetSymbol: 'MARKET',
          eventCategory: 'exchange_or_protocol_hack',
          sourceCategory: 'global_media',
          assetClass: 'market_wide',
          impactScope: 'market_wide',
          severityLevel: 4,
          sentimentScore: -1.0,
          eventDedupBucket: `hack:future:${t}`,
          publishedAtMs: t + 1,
          ingestedAtMs: t + 1,
          effectiveAvailableAtMs: t + 1,
          isBackfilled: false,
        },
        // 2) 对历史已存在 item_id 的未来事后改稿（Immutable First-Seen 必须彻底忽略！）
        {
          itemId: 'intel-stable-1',
          source: 'coindesk_rss',
          assetSymbol: 'MARKET',
          eventCategory: 'stablecoin_depeg',
          sourceCategory: 'global_media',
          assetClass: 'market_wide',
          impactScope: 'market_wide',
          severityLevel: 4,
          sentimentScore: -1.0,
          eventDedupBucket: 'depeg:rewrite:999',
          publishedAtMs: T0 + 6 * HOUR_MS,
          ingestedAtMs: t + 60_000,
          effectiveAvailableAtMs: t + 60_000,
          isBackfilled: false,
        },
        // 3) published <= t 但传播滞后 effective_available_at_ms > t 的历史公告（必须不可见！）
        {
          itemId: `lag-ann-${t}`,
          source: 'binance_cms',
          assetSymbol: 'MARKET',
          eventCategory: 'regulatory_enforcement',
          sourceCategory: 'exchange_announcement',
          assetClass: 'market_wide',
          impactScope: 'market_wide',
          severityLevel: 4,
          sentimentScore: -0.95,
          eventDedupBucket: `reg:lag:${t}`,
          publishedAtMs: t - 60_000,
          ingestedAtMs: t + 240_000,
          effectiveAvailableAtMs: t + 240_000,
          isBackfilled: true,
        },
      ];

      const poisonedMacro: Record<string, PitMacroIndex[]> = {
        fear_greed_index: [
          ...cleanBundle.macroIndices.fear_greed_index!,
          // published <= t 但 +1h 滞后尚未到达 (effective > t)，必须不可见！
          {
            indexName: 'fear_greed_index',
            valueNum: 2,
            classification: 'extreme_fear',
            publishedAtMs: t - 10 * 60_000,
            effectiveAvailableAtMs: t + 50 * 60_000,
            isBackfilled: true,
            source: 'alternative_fng',
          },
        ],
      };

      const poisonedDs = toLocalDataset({
        fills: poisonedFills,
        pitFillsByWhale: poisonedPitFills,
        candles15m: poisonBars(cleanBundle.candles15m, 900_000),
        candles1h: poisonBars(cleanBundle.candles1h, HOUR_MS),
        candles4h: poisonBars(cleanBundle.candles4h, 4 * HOUR_MS),
        funding: poisonedFunding,
        snapshots: poisonedSnapshots,
        intelEvents: poisonedIntel,
        macroIndices: poisonedMacro,
      });

      const poisonedSnapshotsOut = await computeV2DecisionInputsForPoisoning({
        dataset: poisonedDs,
        startTimeMs: T0,
        endTimeMs: T0 + 80 * HOUR_MS,
        onlySignalKey: target.signalKey,
      });

      const matched = poisonedSnapshotsOut.find((s) => s.signalKey === target.signalKey);
      assert.ok(matched, `投毒后应仍存在决策点 ${target.signalKey}`);
      assert.deepStrictEqual(
        matched.richFeatures,
        target.richFeatures,
        `决策点 ${target.signalKey} richFeatures 受未来投毒影响！`,
      );
      assert.deepStrictEqual(
        matched.matchedSkillIds,
        target.matchedSkillIds,
        `决策点 ${target.signalKey} matchedSkillIds 受未来投毒影响！`,
      );
      assert.deepStrictEqual(
        matched.skillVersions,
        target.skillVersions,
        `决策点 ${target.signalKey} skillVersions 受未来投毒影响！`,
      );
      assert.strictEqual(
        matched.promptInput,
        target.promptInput,
        `决策点 ${target.signalKey} promptInput 受未来投毒影响！`,
      );
      assert.strictEqual(
        matched.promptHash,
        target.promptHash,
        `决策点 ${target.signalKey} promptHash 受未来投毒影响！`,
      );
      assert.strictEqual(matched.finalAction, target.finalAction);
      assert.strictEqual(matched.finalSizeMultiplier, target.finalSizeMultiplier);
    }
  });

  it('反证测试：在 t 之前注入合法生效的黑天鹅媒体冲击（effectiveAvailableAtMs <= t）必须触发 news-macro-shock 并改变 promptHash', async () => {
    const cleanBundle = buildCleanFixture();
    const cleanSnap = (
      await computeV2DecisionInputsForPoisoning({
        dataset: toLocalDataset(cleanBundle),
        startTimeMs: T0,
        endTimeMs: T0 + 12 * HOUR_MS,
      })
    )[0]!;

    const shockBundle = buildCleanFixture();
    shockBundle.intelEvents.push({
      itemId: 'past-black-swan-valid',
      source: 'coindesk_rss',
      assetSymbol: 'MARKET',
      eventCategory: 'exchange_or_protocol_hack',
      sourceCategory: 'global_media',
      assetClass: 'market_wide',
      impactScope: 'market_wide',
      severityLevel: 4,
      sentimentScore: -0.98,
      eventDedupBucket: 'hack:past:valid',
      publishedAtMs: cleanSnap.decisionTimeMs - 30 * 60_000,
      ingestedAtMs: cleanSnap.decisionTimeMs - 29 * 60_000,
      effectiveAvailableAtMs: cleanSnap.decisionTimeMs - 29 * 60_000,
      isBackfilled: false,
    });

    const shockSnap = (
      await computeV2DecisionInputsForPoisoning({
        dataset: toLocalDataset(shockBundle),
        startTimeMs: T0,
        endTimeMs: T0 + 12 * HOUR_MS,
      })
    )[0]!;

    assert.notStrictEqual(shockSnap.promptHash, cleanSnap.promptHash);
    assert.ok(
      shockSnap.matchedSkillIds.includes('news-macro-shock'),
      `历史已生效严重黑客事件必须触发 news-macro-shock，实际命中: ${shockSnap.matchedSkillIds.join(',')}`,
    );
    assert.equal(shockSnap.richFeatures.intelV2.macroRiskLevel6h, 4);
    assert.equal(shockSnap.richFeatures.intelV2.eventDirectionalBias, 'headwind');
  });

  it('0.0.2-portfolio 全流水线未来投毒测试：特征、Skill(<=2)、promptHash 逐比特 100% 一致且零匿名化泄露', async () => {
    const cleanBundle = buildCleanFixture();
    const cleanDs = toLocalDataset(cleanBundle);

    const cleanV3 = await computeV2DecisionInputsForPoisoning({
      dataset: cleanDs,
      startTimeMs: T0,
      endTimeMs: T0 + 80 * HOUR_MS,
      skills: REFINED_BASE_SKILLS,
      maxMatchedSkills: REFINED_MAX_MATCHED_SKILLS,
      assemblerVersion: REFINED_BASE_SKILL_VERSION,
    });
    assert.ok(cleanV3.length >= 3, 'v3 至少应评估 3 个决策点');

    for (const target of cleanV3) {
      assert.ok(target.matchedSkillIds.length <= 2, 'v3 命中 Skill 必须严格 <= 2');
      assert.equal(
        scanAnonymizationLeaks(target.promptInput, {
          dynamicTickers: UNIVERSE_TICKERS,
          signalCoin: target.richFeatures.signal.coin,
        }).length,
        0,
        `v3 决策点 ${target.signalKey} 不得出现任何匿名化泄露`,
      );

      const t = target.decisionTimeMs;
      const poisonedBundle = buildCleanFixture();
      for (const coin of Object.keys(poisonedBundle.candles1h)) {
        poisonedBundle.candles1h[coin] = poisonedBundle.candles1h[coin]!.map((b) =>
          b.closeMs > t ? { ...b, open: b.open * 4, high: b.high * 5, low: b.low * 0.2, close: b.close * 3.8 } : b,
        );
      }
      for (const coin of Object.keys(poisonedBundle.candles4h)) {
        poisonedBundle.candles4h[coin] = poisonedBundle.candles4h[coin]!.map((b) =>
          b.closeMs > t ? { ...b, open: b.open * 4, high: b.high * 5, low: b.low * 0.2, close: b.close * 3.8 } : b,
        );
      }
      poisonedBundle.intelEvents.push({
        itemId: `future-shock-v3-${target.signalKey}`,
        source: 'coindesk_rss',
        assetSymbol: 'MARKET',
        eventCategory: 'exchange_or_protocol_hack',
        sourceCategory: 'global_media',
        assetClass: 'market_wide',
        impactScope: 'market_wide',
        severityLevel: 4,
        sentimentScore: -1,
        eventDedupBucket: 'hack:future:v3',
        publishedAtMs: t - 60_000,
        ingestedAtMs: t + 1000,
        effectiveAvailableAtMs: t + 1000,
        isBackfilled: false,
      });

      const poisonedV3 = await computeV2DecisionInputsForPoisoning({
        dataset: toLocalDataset(poisonedBundle),
        startTimeMs: T0,
        endTimeMs: T0 + 80 * HOUR_MS,
        skills: REFINED_BASE_SKILLS,
        maxMatchedSkills: REFINED_MAX_MATCHED_SKILLS,
        assemblerVersion: REFINED_BASE_SKILL_VERSION,
        onlySignalKey: target.signalKey,
      });

      const matched = poisonedV3.find((s) => s.signalKey === target.signalKey);
      assert.ok(matched, `v3 投毒后应保留信号 ${target.signalKey}`);
      assert.deepStrictEqual(matched.richFeatures, target.richFeatures);
      assert.deepStrictEqual(matched.matchedSkillIds, target.matchedSkillIds);
      assert.deepStrictEqual(matched.skillVersions, target.skillVersions);
      assert.strictEqual(matched.promptInput, target.promptInput);
      assert.strictEqual(matched.promptHash, target.promptHash);
    }
  });
});
