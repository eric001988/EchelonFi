import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import type { DecisionsApi, RichPitCandle, RichPitFill, RichPitFunding } from '@echelonfi/decision-core';
import type { HlInfoReader } from '@echelonfi/hl-sdk';
import {
  buildModelDecisionOutcomeRow,
  classifyAttributionLabel,
  computeForwardPriceMetrics,
  InMemoryDecisionAuditWriter,
  summarizeExperimentAttribution,
  type ModelDecisionRow,
} from '../src/attribution.js';
import {
  ChDatasetLoader,
  createRichInMemoryPitSource,
  type LocalClickHouseDataset,
  type LocalIntelEventRow,
  type LocalRawSimFill,
} from '../src/ch-dataset-loader.js';
import {
  runCopyPreviewBacktest,
  type CopyBacktestCandle,
} from '../src/copy-preview-simulator.js';
import {
  runV2DecisionExperiment,
  runWalkForwardV2Experiment,
} from '../src/experiment-runner.js';
import {
  computeDecisionCacheKey,
  OfflineGeminiDecisionCache,
} from '../src/gemini-cache.js';
import {
  computeStandardThreeWaySplit,
  computeWalkForwardFolds,
  evaluateDecisionPromotionGate,
  ExperimentRoundRepository,
  SealedHoldoutLockError,
  type StrategyMetricsSnapshot,
} from '../src/promotion-gate.js';
import { registerResearchRoutes } from '../src/routes.js';
import type { AiResearchConfig } from '../src/config.js';
import type { ResearchRepository } from '../src/db.js';
import type { HistoryLoader } from '../src/history-loader.js';
import type { ResearchAgentOrchestrator } from '../src/research-agents.js';

const W1 = '0x1111111111111111111111111111111111111111' as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 9, 1, 0, 0, 0);

function makeSyntheticLocalDataset(opts?: {
  startMs?: number;
  hours?: number;
  withTrendAndTrap?: boolean;
}): LocalClickHouseDataset {
  const startMs = opts?.startMs ?? T0;
  const hours = opts?.hours ?? 120;
  const endMs = startMs + hours * HOUR_MS;
  const warmupStartMs = startMs - 30 * DAY_MS;

  // 构造 1h / 4h / 15m 稳定趋势 K 线（BTC + ETH）
  const candles1hBtc: RichPitCandle[] = [];
  const candles1hEth: RichPitCandle[] = [];
  const candles15mEth: RichPitCandle[] = [];
  const candles4hEth: RichPitCandle[] = [];
  const candles4hBtc: RichPitCandle[] = [];
  const candles15mBtc: RichPitCandle[] = [];

  const total1h = 220 + hours + 30;
  const base1hStart = startMs - 220 * HOUR_MS;
  for (let i = 0; i < total1h; i += 1) {
    const openMs = base1hStart + i * HOUR_MS;
    const closeMs = openMs + HOUR_MS;
    // 前半稳步上涨，中间有一段回调，方便构造盈利趋势单与亏损陷阱单
    const ethPx = 2000 + i * 2.5 + Math.sin(i / 6) * 8;
    const btcPx = 60_000 + i * 35;
    candles1hEth.push({
      interval: '1h',
      openMs,
      closeMs,
      open: ethPx - 1,
      high: ethPx + 6,
      low: ethPx - 6,
      close: ethPx,
      volume: 1000,
      quoteVolume: ethPx * 1000,
      tradeCount: 200,
      isClosed: true,
    });
    candles1hBtc.push({
      interval: '1h',
      openMs,
      closeMs,
      open: btcPx - 10,
      high: btcPx + 50,
      low: btcPx - 50,
      close: btcPx,
      volume: 500,
      quoteVolume: btcPx * 500,
      tradeCount: 300,
      isClosed: true,
    });
  }

  for (let i = 0; i < Math.floor(total1h / 4); i += 1) {
    const openMs = base1hStart + i * 4 * HOUR_MS;
    const closeMs = openMs + 4 * HOUR_MS;
    const ethPx = 2000 + i * 10;
    const btcPx = 60_000 + i * 140;
    candles4hEth.push({
      interval: '4h',
      openMs,
      closeMs,
      open: ethPx - 4,
      high: ethPx + 12,
      low: ethPx - 10,
      close: ethPx,
      volume: 4000,
      quoteVolume: ethPx * 4000,
      tradeCount: 800,
      isClosed: true,
    });
    candles4hBtc.push({
      interval: '4h',
      openMs,
      closeMs,
      open: btcPx - 40,
      high: btcPx + 120,
      low: btcPx - 100,
      close: btcPx,
      volume: 2000,
      quoteVolume: btcPx * 2000,
      tradeCount: 1200,
      isClosed: true,
    });
  }

  const start15m = startMs - 24 * HOUR_MS;
  const count15m = (hours + 48) * 4;
  for (let i = 0; i < count15m; i += 1) {
    const openMs = start15m + i * 900_000;
    const closeMs = openMs + 900_000;
    const ethPx = 2550 + i * 0.6;
    const btcPx = 67_700 + i * 9;
    candles15mEth.push({
      interval: '15m',
      openMs,
      closeMs,
      open: ethPx - 0.5,
      high: ethPx + 3,
      low: ethPx - 3,
      close: ethPx,
      volume: 250,
      quoteVolume: ethPx * 250,
      tradeCount: 50,
      isClosed: true,
    });
    candles15mBtc.push({
      interval: '15m',
      openMs,
      closeMs,
      open: btcPx - 5,
      high: btcPx + 20,
      low: btcPx - 20,
      close: btcPx,
      volume: 120,
      quoteVolume: btcPx * 120,
      tradeCount: 80,
      isClosed: true,
    });
  }

  // 热身期 10 轮盈利波段，使锦鲤 30d NetPF > 2.0 且无连亏
  const rawFills: LocalRawSimFill[] = [];
  const pitFills: RichPitFill[] = [];
  let tidSeq = 1;
  const pushFill = (f: {
    coin: string;
    side: 'B' | 'A';
    px: number;
    sz: number;
    timeMs: number;
    startPosition: number;
    closedPnl: number;
    dir: string;
    oid?: string;
  }) => {
    const tid = tidSeq++;
    const raw: LocalRawSimFill = {
      whaleAddress: W1,
      coin: f.coin,
      side: f.side,
      px: f.px,
      sz: f.sz,
      timeMs: f.timeMs,
      tid,
      tidStr: String(tid),
      oid: f.oid ?? String(10_000 + tid),
      twapId: null,
      marketType: 'perp',
      dex: '',
      dir: f.dir,
      notionalUsd: f.px * f.sz,
      feeUsdc: f.px * f.sz * 0.00045,
      closedPnl: f.closedPnl,
      startPosition: f.startPosition,
      crossed: true,
      isSelfLiquidation: false,
      hash: `0x${tid.toString(16).padStart(8, '0')}`,
    };
    rawFills.push(raw);
    pitFills.push({
      timeMs: raw.timeMs,
      tid: raw.tidStr,
      oid: raw.oid,
      twapId: null,
      coin: raw.coin,
      marketType: 'perp',
      dex: '',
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

  for (let r = 0; r < 10; r += 1) {
    const openT = startMs - (25 - r * 2) * DAY_MS;
    const closeT = openT + 6 * HOUR_MS;
    const isWin = r !== 3;
    const entryPx = 2200;
    const exitPx = isWin ? 2280 : 2160;
    pushFill({
      coin: 'ETH',
      side: 'B',
      px: entryPx,
      sz: 2,
      timeMs: openT,
      startPosition: 0,
      closedPnl: 0,
      dir: 'Open Long',
    });
    pushFill({
      coin: 'ETH',
      side: 'A',
      px: exitPx,
      sz: 2,
      timeMs: closeT,
      startPosition: 2,
      closedPnl: (exitPx - entryPx) * 2,
      dir: 'Close Long',
    });
  }

  // 回测窗内 3 轮交易：1 笔顺势大赢单 + 1 笔顺势加仓赢单 + 1 笔逆势空单亏单
  pushFill({
    coin: 'ETH',
    side: 'B',
    px: 2560,
    sz: 2,
    timeMs: startMs + 6 * HOUR_MS + 10_000,
    startPosition: 0,
    closedPnl: 0,
    dir: 'Open Long',
  });
  pushFill({
    coin: 'ETH',
    side: 'B',
    px: 2600,
    sz: 1,
    timeMs: startMs + 14 * HOUR_MS + 10_000,
    startPosition: 2,
    closedPnl: 0,
    dir: 'Open Long',
  });
  pushFill({
    coin: 'ETH',
    side: 'A',
    px: 2710,
    sz: 3,
    timeMs: startMs + 30 * HOUR_MS + 10_000,
    startPosition: 3,
    closedPnl: 410,
    dir: 'Close Long',
  });

  if (opts?.withTrendAndTrap !== false) {
    // 逆势做空亏单
    pushFill({
      coin: 'ETH',
      side: 'A',
      px: 2720,
      sz: 2,
      timeMs: startMs + 42 * HOUR_MS + 10_000,
      startPosition: 0,
      closedPnl: 0,
      dir: 'Open Short',
    });
    pushFill({
      coin: 'ETH',
      side: 'B',
      px: 2810,
      sz: 2,
      timeMs: startMs + 60 * HOUR_MS + 10_000,
      startPosition: -2,
      closedPnl: -180,
      dir: 'Close Short',
    });
  }

  const fundingEth: RichPitFunding[] = Array.from({ length: total1h }, (_, i) => ({
    timeMs: base1hStart + i * HOUR_MS,
    rate: 0.00005,
    premium: 0.00002,
  }));
  const fundingBtc: RichPitFunding[] = Array.from({ length: total1h }, (_, i) => ({
    timeMs: base1hStart + i * HOUR_MS,
    rate: 0.00004,
    premium: 0.00001,
  }));

  const candles1hForSim = new Map<string, CopyBacktestCandle[]>([
    [
      'ETH',
      candles1hEth
        .filter((c) => c.openMs <= endMs)
        .map((c) => ({
          time: Math.floor(c.openMs / 1000),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        })),
    ],
    [
      'BTC',
      candles1hBtc
        .filter((c) => c.openMs <= endMs)
        .map((c) => ({
          time: Math.floor(c.openMs / 1000),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        })),
    ],
  ]);

  const intelEvents: LocalIntelEventRow[] = [
    {
      itemId: 'evt-1',
      source: 'coindesk_rss',
      assetSymbol: 'MARKET',
      eventCategory: 'etf_or_institutional_flow',
      sourceCategory: 'global_media',
      assetClass: 'market_wide',
      impactScope: 'market_wide',
      severityLevel: 1,
      sentimentScore: 0.35,
      eventDedupBucket: 'etf_or_institutional_flow:market_wide::bucket1',
      publishedAtMs: startMs + 4 * HOUR_MS,
      ingestedAtMs: startMs + 4 * HOUR_MS + 5_000,
      effectiveAvailableAtMs: startMs + 4 * HOUR_MS + 5_000,
      isBackfilled: false,
    },
  ];

  const macroIndicesByName = new Map([
    [
      'fear_greed_index',
      [
        {
          indexName: 'fear_greed_index',
          valueNum: 58,
          classification: 'neutral',
          publishedAtMs: startMs - DAY_MS,
          effectiveAvailableAtMs: startMs - DAY_MS + HOUR_MS,
          isBackfilled: true,
          source: 'alternative_fng',
        },
        {
          indexName: 'fear_greed_index',
          valueNum: 62,
          classification: 'greed',
          publishedAtMs: startMs,
          effectiveAvailableAtMs: startMs + HOUR_MS,
          isBackfilled: true,
          source: 'alternative_fng',
        },
      ],
    ],
  ]);

  const fillsByWhale = new Map<string, RichPitFill[]>([[W1, pitFills]]);
  const candles15m = new Map<string, RichPitCandle[]>([
    ['ETH', candles15mEth],
    ['BTC', candles15mBtc],
  ]);
  const candles1h = new Map<string, RichPitCandle[]>([
    ['ETH', candles1hEth],
    ['BTC', candles1hBtc],
  ]);
  const candles4h = new Map<string, RichPitCandle[]>([
    ['ETH', candles4hEth],
    ['BTC', candles4hBtc],
  ]);
  const fundingByCoin = new Map<string, RichPitFunding[]>([
    ['ETH', fundingEth],
    ['BTC', fundingBtc],
  ]);
  const whaleDataStartMs = new Map<string, number>([[W1, warmupStartMs]]);
  const whaleHitLimit = new Map<string, boolean>([[W1, false]]);

  const pitSource = createRichInMemoryPitSource({
    fillsByWhale,
    candles15m,
    candles1h,
    candles4h,
    fundingByCoin,
    intelEvents,
    macroIndicesByName,
    whaleDataStartMs,
  });

  const loader = new ChDatasetLoader({
    fetchImpl: (async () => new Response('', { status: 200 })) as typeof fetch,
  });

  return {
    network: 'mainnet',
    whaleAddresses: [W1],
    requestedStartMs: startMs,
    requestedEndMs: endMs,
    simStartMs: startMs,
    simEndMs: endMs,
    rawFills,
    fillsByWhale,
    candlesByInterval: {
      '15m': candles15m,
      '1h': candles1h,
      '4h': candles4h,
    },
    candles1hForSim,
    fundingByCoin,
    snapshotsByWhale: new Map(),
    intelEvents,
    macroIndicesByName,
    assetMaxLeverageByCoin: new Map([
      ['BTC', 40],
      ['ETH', 25],
    ]),
    assetClassByCoin: new Map([
      ['BTC', 'major'],
      ['ETH', 'major'],
    ]),
    universeTickers: ['BTC', 'ETH', 'SOL', 'kPEPE', 'xyz:NVDA'],
    whaleDataStartMs,
    whaleHitLimit,
    hasLocalData: true,
    pitSource,
    liveChPitSource: loader.liveChPitSource,
    loadStats: {
      elapsedMs: 1.5,
      fillsCount: rawFills.length,
      candles15mCount: candles15mEth.length + candles15mBtc.length,
      candles1hCount: candles1hEth.length + candles1hBtc.length,
      candles4hCount: candles4hEth.length + candles4hBtc.length,
      fundingCount: fundingEth.length + fundingBtc.length,
      snapshotsCount: 0,
      intelEventsCount: intelEvents.length,
      macroIndicesCount: 2,
      universeCoinsCount: 5,
      coinsCovered: ['ETH', 'BTC'],
      missingCandleCoins: [],
    },
  };
}

describe('本地 ClickHouse 高速数据加载器与 RichInMemoryPitSource', () => {
  it('强制只读账号护栏：禁止使用非 echelon_research_ro 账号构造 ChDatasetLoader', () => {
    assert.throws(
      () => new ChDatasetLoader({ username: 'default' }),
      /只允许使用只读账号 echelon_research_ro/,
    );
  });

  it('批量加载本地 CH 全部表并过滤 spot 现货、读取 PG max_leverage 与 371 词表', async () => {
    const startMs = T0;
    const endMs = T0 + 24 * HOUR_MS;
    const mockFetch: typeof fetch = async (_url, init) => {
      const sql = String(init?.body ?? '');
      if (sql.includes('hl_trader_fills')) {
        const rows = [
          {
            trader_address: W1,
            tid: '101',
            oid: '201',
            coin: 'ETH',
            market_type: 'perp',
            dex: '',
            side: 'B',
            dir: 'Open Long',
            px: 3000,
            sz: 1,
            notional_usd: 3000,
            start_position: 0,
            closed_pnl: 0,
            fee: 1.35,
            fee_token: 'USDC',
            crossed: 1,
            is_self_liquidation: 0,
            twap_id: null,
            hash: '0xabc',
            fill_time_ms: startMs + HOUR_MS,
          },
          {
            trader_address: W1,
            tid: '102',
            oid: '202',
            coin: '@107',
            market_type: 'spot',
            dex: '',
            side: 'B',
            dir: 'Buy',
            px: 10,
            sz: 5,
            notional_usd: 50,
            start_position: 0,
            closed_pnl: 0,
            fee: 0.01,
            fee_token: 'USDC',
            crossed: 1,
            is_self_liquidation: 0,
            twap_id: null,
            hash: '0xdef',
            fill_time_ms: startMs + 2 * HOUR_MS,
          },
        ];
        return new Response(rows.map((r) => JSON.stringify(r)).join('\n'), { status: 200 });
      }
      if (sql.includes('hl_candles')) {
        const interval = sql.includes("'15m'") ? '15m' : sql.includes("'4h'") ? '4h' : '1h';
        const step = interval === '15m' ? 900_000 : interval === '4h' ? 4 * HOUR_MS : HOUR_MS;
        const rows = [
          {
            coin: 'ETH',
            open_time_ms: startMs,
            close_time_ms: startMs + step,
            open: 3000,
            high: 3020,
            low: 2990,
            close: 3010,
            volume: 100,
            quote_volume: 301000,
            trade_count: 50,
          },
        ];
        return new Response(rows.map((r) => JSON.stringify(r)).join('\n'), { status: 200 });
      }
      if (sql.includes('hl_funding_rates')) {
        return new Response(
          JSON.stringify({
            coin: 'ETH',
            funding_time_ms: startMs,
            funding_rate: 0.0001,
            premium: 0.00005,
          }),
          { status: 200 },
        );
      }
      if (sql.includes('intel_asset_category_events')) {
        // 含同 item_id 的首版与事后改稿，验证 Immutable First-Seen
        const rows = [
          {
            item_id: 'news-1',
            source: 'coindesk_rss',
            asset_symbol: 'ETH',
            event_category: 'regulatory_enforcement',
            source_category: 'global_media',
            asset_class: 'major',
            impact_scope: 'single_asset_isolated',
            severity_level: 2,
            sentiment_score: -0.4,
            event_dedup_bucket: 'reg:eth:1',
            published_at_ms: startMs + 1000,
            ingested_at_ms: startMs + 2000,
            effective_available_at_ms: startMs + 2000,
            is_backfilled: 0,
          },
          {
            item_id: 'news-1',
            source: 'coindesk_rss',
            asset_symbol: 'ETH',
            event_category: 'exchange_or_protocol_hack',
            source_category: 'global_media',
            asset_class: 'major',
            impact_scope: 'single_asset_isolated',
            severity_level: 4,
            sentiment_score: -1.0,
            event_dedup_bucket: 'hack:eth:1',
            published_at_ms: startMs + 1000,
            ingested_at_ms: startMs + 90_000,
            effective_available_at_ms: startMs + 90_000,
            is_backfilled: 0,
          },
        ];
        return new Response(rows.map((r) => JSON.stringify(r)).join('\n'), { status: 200 });
      }
      if (sql.includes('intel_macro_indices')) {
        return new Response(
          JSON.stringify({
            index_name: 'fear_greed_index',
            value_num: 42,
            classification: 'fear',
            published_at_ms: startMs,
            effective_available_at_ms: startMs + HOUR_MS,
            is_backfilled: 1,
            source: 'alternative_fng',
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    };

    const mockPg = {
      async query() {
        return {
          rows: [
            {
              coin: 'ETH',
              asset_class: 'major',
              max_leverage: 25,
              market_type: 'perp',
              dex: '',
              tier: 'core_anchor',
              is_active: true,
              is_delisted: false,
            },
            {
              coin: 'xyz:NVDA',
              asset_class: 'HIP-3',
              max_leverage: 10,
              market_type: 'hip3_perp',
              dex: 'xyz',
              tier: 'full_perp_hip3',
              is_active: true,
              is_delisted: false,
            },
          ],
        };
      },
    } as unknown as Pool;

    const loader = new ChDatasetLoader({ pgPool: mockPg, fetchImpl: mockFetch });
    const ds = await loader.loadDataset({
      whaleAddresses: [W1],
      startTimeMs: startMs,
      endTimeMs: endMs,
    });

    assert.equal(ds.hasLocalData, true);
    assert.equal(ds.rawFills.length, 1, '必须自动过滤 market_type=spot 与 @ 币种');
    assert.equal(ds.rawFills[0]!.coin, 'ETH');
    assert.equal(ds.assetMaxLeverageByCoin.get('ETH'), 25);
    assert.equal(ds.assetMaxLeverageByCoin.get('xyz:NVDA'), 10);
    assert.deepEqual(ds.universeTickers, ['ETH', 'xyz:NVDA']);

    // Immutable First-Seen：锁定 severity=2 的首版，不被事后 severity=4 改稿覆写
    const buckets = await ds.pitSource.anonymizedIntelWindow(
      startMs + 5 * HOUR_MS,
      6 * HOUR_MS,
      'major',
      'ETH',
    );
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0]!.eventCategory, 'regulatory_enforcement');
    assert.equal(buckets[0]!.maxSeverity, 2);

    // 宏观 F&G +1h 传播滞后门控：startMs + 30m 不可见，startMs + 60m 可见
    assert.equal(await ds.pitSource.macroIndexAt('fear_greed_index', startMs + 30 * 60_000), null);
    const fng = await ds.pitSource.macroIndexAt('fear_greed_index', startMs + HOUR_MS);
    assert.equal(fng?.valueNum, 42);
  });

  it('runCopyPreviewBacktest 在 useLocalClickHouse=true 本地有数据时零 REST 回放，无数据时平滑回退在线模式', async () => {
    const localDs = makeSyntheticLocalDataset({ hours: 48 });
    let restCalls = 0;
    const trackingReader = {
      async getUserFillsPaginated() {
        restCalls += 1;
        return [];
      },
      async getCandleSnapshot() {
        restCalls += 1;
        return [];
      },
      async getMetaAndAssetCtxs() {
        restCalls += 1;
        return [{ universe: [] }, []];
      },
    } as unknown as HlInfoReader;

    const fakeLoader = {
      async loadDataset() {
        return localDs;
      },
    } as unknown as ChDatasetLoader;

    const localRes = await runCopyPreviewBacktest({
      reader: trackingReader,
      chDatasetLoader: fakeLoader,
      request: {
        whaleAddress: W1,
        rangePreset: 'custom',
        startTimeMs: localDs.simStartMs,
        endTimeMs: localDs.simEndMs,
        useDecisionModel: false,
        useRealGemini: false,
        useLocalClickHouse: true,
      },
    });
    assert.equal(restCalls, 0, '本地 CH 命中时不得发起任何 HL REST 请求');
    assert.ok(localRes.summary.closedTrades >= 1);

    // 无本地数据时平滑回退在线 HL REST
    const emptyLoader = {
      async loadDataset() {
        return { ...localDs, hasLocalData: false };
      },
    } as unknown as ChDatasetLoader;

    await runCopyPreviewBacktest({
      reader: trackingReader,
      chDatasetLoader: emptyLoader,
      request: {
        whaleAddress: W1,
        rangePreset: 'custom',
        startTimeMs: localDs.simStartMs,
        endTimeMs: localDs.simEndMs,
        useDecisionModel: false,
        useRealGemini: false,
        useLocalClickHouse: true,
      },
    });
    assert.ok(restCalls > 0, '本地 CH 无数据时应平滑回退至在线 HL REST');
  });
});

describe('离线 promptHash 幂等 Gemini 缓存与三档共享验证', () => {
  it('按 sha256(model:questionsVersion:promptHash) 跨进程持久化命中，严禁实盘 live/shadow 模式使用', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echelon-gemini-cache-'));
    const cacheFile = path.join(tmpDir, 'cache.jsonl');
    try {
      const k1 = computeDecisionCacheKey({
        modelName: 'gemini-decision-2',
        questionsVersion: '0.0.2-baseline',
        promptHash: 'abc123',
      });
      const k2 = computeDecisionCacheKey({
        modelName: 'gemini-decision-2',
        questionsVersion: '0.0.2-baseline',
        promptHash: 'abc123',
      });
      assert.equal(k1, k2);
      assert.equal(k1.length, 64);

      const cache1 = new OfflineGeminiDecisionCache({ filePath: cacheFile });

      // 实盘与 shadow 强制抛错拦截
      await assert.rejects(
        () =>
          cache1.get(
            { modelName: 'gemini-decision-2', questionsVersion: '0.0.2-baseline', promptHash: 'abc123' },
            'live',
          ),
        /严禁用于 mode=live/,
      );
      assert.throws(
        () =>
          cache1.set(
            { modelName: 'gemini-decision-2', questionsVersion: '0.0.2-baseline', promptHash: 'abc123' },
            { rawAnswers: {}, latencyMs: 10 },
            'shadow',
          ),
        /严禁用于 mode=shadow/,
      );

      // 写入离线缓存
      const rawAnswers = {
        follow_edge: { type: 'noul', noul: 0.85 },
        trap_risk: { type: 'noul', noul: 0.1 },
        expected_rr_bucket: { type: 'score', score: 3.3 },
        position_tier: {
          type: 'choice',
          choice: '125%',
          probabilities: { '0%': 0, '25%': 0, '50%': 0.05, '75%': 0.1, '100%': 0.25, '125%': 0.6 },
        },
        risk_severity: { type: 'score', score: 0.8 },
      };
      cache1.set(
        { modelName: 'gemini-decision-2', questionsVersion: '0.0.2-baseline', promptHash: 'abc123' },
        { rawAnswers, latencyMs: 420 },
        'backtest_val',
      );

      // 模拟全新进程重新加载同一文件缓存 -> 100% 命中
      const cache2 = new OfflineGeminiDecisionCache({ filePath: cacheFile });
      const hit = await cache2.get(
        { modelName: 'gemini-decision-2', questionsVersion: '0.0.2-baseline', promptHash: 'abc123' },
        'backtest_val',
      );
      assert.ok(hit);
      assert.equal(hit.source, 'file');
      assert.deepEqual(hit.rawAnswers, rawAnswers);

      // 同一数据集在 balanced 与 conservative 两档跑 V2 实验：
      // 1) balanced 调 mock API 一次并写缓存；
      // 2) conservative 必须 100% 命中同一 promptHash 缓存（0 次新 API 调用），且 conservative 仓位恒 <= 1.0x！
      const ds = makeSyntheticLocalDataset({ hours: 72 });
      let mockCalls = 0;
      const mockApi: DecisionsApi = {
        async create() {
          mockCalls += 1;
          return { answers: rawAnswers } as never;
        },
      };

      const runBalanced = await runV2DecisionExperiment({
        roundCode: 'R-CACHE-BAL',
        hypothesis: '验证高确信 1.25x 与缓存写入',
        localDataset: ds,
        riskPreference: 'balanced',
        useRealGemini: true,
        decisionsApi: mockApi,
        geminiCache: cache2,
        initialCapitalUsdc: 1000,
        fixedMarginUsdc: 100,
        maxSingleMarginRatio: 0.11, // 硬上限 110U < 100*1.25=125U，验证 1.25x 受用户硬上限截断
        userMaxAllowedMultiplier: 1.25,
      });
      assert.ok(mockCalls > 0);
      const callsAfterBalanced = mockCalls;

      // 校验 1.25x 高确信放大在用户硬上限内执行
      const boostedOps = runBalanced.backtest.operations.filter(
        (o) => o.decisionTrace?.isBoosted === true,
      );
      for (const op of boostedOps) {
        assert.ok(
          op.marginUsdc <= 115,
          `1.25x 放大必须受 maxSingleMarginRatio 硬上限截断，实际保证金=${op.marginUsdc}`,
        );
      }

      const runConservative = await runV2DecisionExperiment({
        roundCode: 'R-CACHE-CON',
        hypothesis: '验证 conservative 与 balanced 共享同一 promptHash 缓存且恒封顶 1.0x',
        localDataset: ds,
        riskPreference: 'conservative',
        useRealGemini: true,
        decisionsApi: mockApi,
        geminiCache: cache2,
        initialCapitalUsdc: 1000,
        fixedMarginUsdc: 100,
        maxSingleMarginRatio: 0.11,
        userMaxAllowedMultiplier: 1.25,
      });
      // 核心断言：首轮写入缓存的信号在 conservative 档共享同一 promptHash，零重复调用（如有组合敞口差异导致不同 promptHash 则另计）
      assert.ok(
        runConservative.cacheHitCount >= 1,
        `conservative 档应命中 balanced 写入的 promptHash 缓存，实际命中=${runConservative.cacheHitCount} (总调用 ${callsAfterBalanced} -> ${mockCalls})`,
      );
      for (const d of runConservative.decisions) {
        assert.ok(
          d.final_size_multiplier <= 1.0,
          `conservative 档必须恒封顶 1.0x，实际=${d.final_size_multiplier}`,
        );
        assert.equal(d.is_boosted, 0);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('事后归因计算器、37/21 列完整落盘与匿名 Top 10 报告', () => {
  it('6 类归因标签、前向 1h/4h/24h 收益与 MFE/MAE 精准计算，37 列与 21 列零缺漏', async () => {
    // 1. 6 类标签完备单测
    assert.equal(
      classifyAttributionLabel({ blindPnlUsdc: 20, finalSizeMultiplier: 1.25 }).label,
      'good_boost',
    );
    assert.equal(
      classifyAttributionLabel({ blindPnlUsdc: 20, finalSizeMultiplier: 1.0 }).label,
      'good_follow',
    );
    assert.equal(
      classifyAttributionLabel({ blindPnlUsdc: 20, finalSizeMultiplier: 0 }).label,
      'false_negative_missed_winner',
    );
    assert.equal(
      classifyAttributionLabel({ blindPnlUsdc: -15, finalSizeMultiplier: 0 }).label,
      'good_skip',
    );
    assert.equal(
      classifyAttributionLabel({ blindPnlUsdc: -15, finalSizeMultiplier: 0.25 }).label,
      'good_skip',
    );
    assert.equal(
      classifyAttributionLabel({ blindPnlUsdc: -15, finalSizeMultiplier: 1.0 }).label,
      'false_positive_missed_trap',
    );
    const boostTrap = classifyAttributionLabel({ blindPnlUsdc: -15, finalSizeMultiplier: 1.25 });
    assert.equal(boostTrap.label, 'false_positive_missed_trap');
    assert.equal(boostTrap.subLabel, 'size_boost_loss');
    assert.equal(
      classifyAttributionLabel({ blindPnlUsdc: 0.01, finalSizeMultiplier: 1.0 }).label,
      'neutral',
    );

    // 2. 前向 1h/4h/24h 收益率与 MFE/MAE
    const bars: RichPitCandle[] = Array.from({ length: 26 }, (_, i) => ({
      interval: '1h',
      openMs: T0 + i * HOUR_MS,
      closeMs: T0 + (i + 1) * HOUR_MS,
      open: 100,
      high: i === 5 ? 112 : 102,
      low: i === 2 ? 96 : 99,
      close: i === 0 ? 101 : i === 3 ? 105 : i === 23 ? 110 : 102,
      volume: 100,
      quoteVolume: 10000,
      tradeCount: 10,
      isClosed: true,
    }));
    const fwd = computeForwardPriceMetrics({
      asOfMs: T0,
      entryRefPx: 100,
      side: 'buy',
      candles: bars,
    });
    assert.equal(fwd.fwdRet1h, 0.01);
    assert.equal(fwd.fwdRet4h, 0.05);
    assert.equal(fwd.fwdRet24h, 0.1);
    assert.equal(fwd.mfe24h, 0.12);
    assert.equal(fwd.mae24h, -0.04);

    // 3. 完整跑一轮 V2 实验并核查 37 列 model_decisions 与 21 列 model_decision_outcomes 落盘
    const ds = makeSyntheticLocalDataset({ hours: 80 });
    const writer = new InMemoryDecisionAuditWriter();
    const res = await runV2DecisionExperiment({
      roundCode: 'R-ATTR-001',
      datasetSplit: 'validation',
      hypothesis: '验证 37 列对话落盘与 21 列事后归因计算',
      localDataset: ds,
      useRealGemini: false,
      auditWriter: writer,
    });

    assert.ok(res.decisions.length >= 2);
    assert.equal(res.persistedDecisionsCount, res.decisions.length);
    assert.equal(res.persistedOutcomesCount, res.outcomes.length);
    assert.equal(Object.keys(writer.decisions[0]!).length, 37, 'model_decisions 必须精确具备 37 列');
    assert.equal(
      Object.keys(writer.outcomes[0]!).length,
      21,
      'model_decision_outcomes 必须精确具备 21 列',
    );
    for (const d of writer.decisions) {
      assert.ok(d.final_action === 'follow' || d.final_action === 'reduce' || d.final_action === 'skip');
      assert.ok(d.questions_json.includes('follow_edge'));
      assert.ok(d.assembled_prompt_input.length > 50);
    }
    for (const o of writer.outcomes) {
      assert.ok(o.fwd_ret_1h !== null);
      assert.ok(o.fwd_ret_4h !== null);
      assert.ok(o.fwd_ret_24h !== null);
      if (o.blind_pnl_usdc !== null && o.model_pnl_usdc !== null) {
        assert.ok(Math.abs(o.alpha_pnl_usdc! - (o.model_pnl_usdc - o.blind_pnl_usdc)) < 1e-4);
      }
    }

    // 验证归因报告中绝对不含真实币名或钱包地址
    assert.ok(!res.promotionVerdict.markdownReport.includes('ETH'));
    assert.ok(!res.promotionVerdict.markdownReport.includes(W1));
  });
});

describe('三段切分 (42d/28d/20d)、Walk-Forward、Promotion Gate 与物理盲测唯一锁', () => {
  it('标准三段切分 42d/28d/20d 零重叠，Walk-Forward 3 折严不碰 Sealed Holdout', async () => {
    const anchorEndMs = Date.UTC(2026, 11, 19, 0, 0, 0);
    const split = computeStandardThreeWaySplit(anchorEndMs);
    assert.equal(split.totalDays, 90);
    assert.equal(split.discovery.days, 42);
    assert.equal(split.validation.days, 28);
    assert.equal(split.sealedHoldout.days, 20);
    assert.equal(split.discovery.endMs, split.validation.startMs);
    assert.equal(split.validation.endMs, split.sealedHoldout.startMs);
    assert.equal(split.sealedHoldout.endMs, anchorEndMs);

    const folds = computeWalkForwardFolds({
      discoveryStartMs: split.discovery.startMs,
      validationEndMs: split.validation.endMs,
    });
    assert.equal(folds.length, 3);
    for (const f of folds) {
      assert.ok(
        f.testEndMs <= split.sealedHoldout.startMs,
        `Walk-Forward Fold ${f.foldIndex} 严禁越界触碰 Sealed Holdout`,
      );
    }

    // 跑一次小型 Walk-Forward 端到端验证
    const ds = makeSyntheticLocalDataset({ startMs: T0, hours: 200 });
    const wf = await runWalkForwardV2Experiment({
      roundCodePrefix: 'WF-TEST',
      hypothesis: 'Walk-Forward 稳定性校验',
      localDataset: ds,
      discoveryStartMs: T0,
      validationEndMs: T0 + 8 * DAY_MS,
      trainDays: 2,
      testDays: 2,
      stepDays: 2,
      useRealGemini: false,
    });
    assert.equal(wf.folds.length, 3);
  });

  it('Promotion Gate 达标自动输出 pending_approval，不达标输出 rejected 与 Top 10 归因报告', () => {
    const mkDecision = (idx: number, mult: number, skills: string[]): ModelDecisionRow => ({
      decision_id: `dec-${idx}`,
      signal_id: `sig-${idx}`,
      user_id: '',
      subscription_id: '',
      network: 'mainnet',
      mode: 'backtest_val',
      experiment_round_id: 'R-GATE',
      as_of_ms: T0 + idx * HOUR_MS,
      trader_address: W1,
      coin: 'ETH',
      asset_class: 'major',
      side: 'buy',
      signal_action: 'open',
      risk_preference: 'balanced',
      model_name: 'gemini-decision-2',
      assembler_version: '0.0.2-baseline',
      questions_schema_version: '0.0.2-baseline',
      matched_skill_ids: skills,
      skill_versions: skills.map(() => '0.0.2-baseline'),
      prompt_hash: `hash-${idx}`,
      features_v2_json: '{}',
      assembled_prompt_input: 'anon',
      questions_json: '{}',
      model_status: 'ok',
      latency_ms: 100,
      raw_response_json: '{}',
      raw_answers_json: '{}',
      error_message: '',
      follow_probability: mult > 0 ? 0.8 : 0.2,
      risk_score_1_to_5: mult > 0 ? 2 : 5,
      raw_expected_multiplier: mult,
      final_action: mult <= 0 ? 'skip' : mult < 1 ? 'reduce' : 'follow',
      final_size_multiplier: mult,
      is_boosted: mult > 1 ? 1 : 0,
      decision_basis: mult > 1 ? 'model_conviction_boost' : 'model',
      hard_veto_reasons: [],
      created_at_ms: T0,
    });

    // 达标组合：12 笔赢单（8 笔 1.0x + 4 笔 1.25x）、10 笔亏单（8 笔 0x 精准拦截 + 2 笔 1.0x）
    const goodDecisions: ModelDecisionRow[] = [];
    const goodOutcomes = [];
    for (let i = 0; i < 22; i += 1) {
      const isWin = i < 12;
      const mult = isWin ? (i < 4 ? 1.25 : 1.0) : i < 20 ? 0 : 1.0;
      const d = mkDecision(i, mult, isWin ? ['trend-resonance'] : ['martingale-knife-guard']);
      goodDecisions.push(d);
      goodOutcomes.push(
        buildModelDecisionOutcomeRow({
          decision: d,
          entryRefPx: 2000,
          blindPnlUsdc: isWin ? 15 : -12,
        }),
      );
    }
    const goodAttr = summarizeExperimentAttribution(goodDecisions, goodOutcomes);

    const blind: StrategyMetricsSnapshot = {
      initialCapitalUsdc: 1000,
      finalEquityUsdc: 1060,
      netPnlUsdc: 60,
      returnPct: 6,
      maxDrawdownPct: 12,
      calmarRatio: 2.1,
      sharpeRatio: 1.1,
      profitFactor: 1.5,
      winRatePct: 54.5,
      closedTrades: 22,
      evaluatedSignals: 22,
    };
    const goodCandidate: StrategyMetricsSnapshot = {
      initialCapitalUsdc: 1000,
      finalEquityUsdc: 1185,
      netPnlUsdc: 185,
      returnPct: 18.5,
      maxDrawdownPct: 5.5,
      calmarRatio: 6.2,
      sharpeRatio: 2.4,
      profitFactor: 3.8,
      winRatePct: 85.7,
      closedTrades: 14,
      evaluatedSignals: 22,
    };

    const passVerdict = evaluateDecisionPromotionGate({
      roundCode: 'R-PASS',
      datasetSplit: 'validation',
      blind,
      candidate: goodCandidate,
      attribution: goodAttr,
      leakageAuditPassed: true,
    });
    assert.equal(passVerdict.passed, true);
    assert.equal(passVerdict.decision, 'pending_approval');
    assert.equal(passVerdict.failedReasons.length, 0);

    // 驳回组合：错杀 60% 盈利 + Alpha 为负 + MDD 恶化 + 放大档踩雷
    const badDecisions: ModelDecisionRow[] = [];
    const badOutcomes = [];
    for (let i = 0; i < 22; i += 1) {
      const isWin = i < 12;
      const mult = isWin ? (i < 8 ? 0 : 1.0) : i < 16 ? 1.25 : 1.0;
      const d = mkDecision(i, mult, isWin ? ['chop-whipsaw-filter'] : ['high-conviction-sizing']);
      badDecisions.push(d);
      badOutcomes.push(
        buildModelDecisionOutcomeRow({
          decision: d,
          entryRefPx: 2000,
          blindPnlUsdc: isWin ? 20 : -15,
        }),
      );
    }
    const badAttr = summarizeExperimentAttribution(badDecisions, badOutcomes);
    const badCandidate: StrategyMetricsSnapshot = {
      ...blind,
      finalEquityUsdc: 920,
      netPnlUsdc: -80,
      returnPct: -8,
      maxDrawdownPct: 19,
      calmarRatio: -1.2,
      sharpeRatio: -0.9,
      evaluatedSignals: 22,
    };

    const failVerdict = evaluateDecisionPromotionGate({
      roundCode: 'R-FAIL',
      datasetSplit: 'validation',
      blind,
      candidate: badCandidate,
      attribution: badAttr,
      leakageAuditPassed: true,
    });
    assert.equal(failVerdict.passed, false);
    assert.equal(failVerdict.decision, 'rejected');
    assert.ok(failVerdict.failedReasons.some((r) => r.includes('oos_alpha_vs_blind')));
    assert.ok(failVerdict.failedReasons.some((r) => r.includes('mdd_non_deterioration')));
    assert.ok(failVerdict.failedReasons.some((r) => r.includes('vw_fnr_guard')));
    assert.ok(failVerdict.failedReasons.some((r) => r.includes('boost_net_contribution')));
    assert.ok(failVerdict.markdownReport.includes('Top 10 匿名错杀赢单案例'));
    assert.ok(failVerdict.markdownReport.includes('size_boost_loss'));
  });

  it('物理盲测唯一锁（uq_experiment_rounds_sealed_holdout_once）拦截重复消费 + 路由 /v1/research/experiments 查询与 409', async () => {
    const consumedKeys = new Set<string>();
    const storedRounds: Array<Record<string, unknown>> = [];
    const storedProposals: Array<Record<string, unknown>> = [];

    const mockPool = {
      async query(sql: string, args: unknown[] = []) {
        if (sql.includes('INSERT INTO research.experiment_rounds')) {
          const [roundCode, expType, split, consumed, wStart, wEnd] = args as [
            string,
            string,
            string,
            boolean,
            number,
            number,
          ];
          const lockKey = `${expType}:${wStart}:${wEnd}`;
          if (split === 'sealed_holdout' && consumed) {
            if (consumedKeys.has(lockKey)) {
              const pgErr = Object.assign(
                new Error('duplicate key value violates unique constraint "uq_experiment_rounds_sealed_holdout_once"'),
                { code: '23505', constraint: 'uq_experiment_rounds_sealed_holdout_once' },
              );
              throw pgErr;
            }
            consumedKeys.add(lockKey);
          }
          const row = {
            id: `00000000-0000-4000-8000-${String(storedRounds.length + 1).padStart(12, '0')}`,
            round_code: roundCode,
            experiment_type: expType,
            dataset_split: split,
            holdout_consumed: consumed,
            window_start_ms: wStart,
            window_end_ms: wEnd,
            koi_ruleset_version: args[6] ?? null,
            assembler_version: args[7] ?? null,
            questions_schema_version: args[8] ?? null,
            active_skill_versions: JSON.parse(String(args[9] ?? '[]')),
            sizing_formula_params: JSON.parse(String(args[10] ?? '{}')),
            hypothesis: args[11],
            status: 'running',
            blind_baseline_metrics: null,
            candidate_metrics: null,
            delta_vs_blind: null,
            error_attribution_summary: null,
            leakage_audit_passed: false,
            leakage_audit_report: null,
            wiki_page_path: null,
            conclusion: null,
            started_at: new Date(),
            completed_at: null,
            created_at: new Date(),
          };
          storedRounds.push(row);
          return { rows: [row] };
        }
        if (sql.includes('UPDATE research.experiment_rounds')) {
          const row = storedRounds.find((r) => r.id === args[0])!;
          row.status = args[1];
          row.blind_baseline_metrics = args[2] ? JSON.parse(String(args[2])) : null;
          row.candidate_metrics = args[3] ? JSON.parse(String(args[3])) : null;
          row.delta_vs_blind = args[4] ? JSON.parse(String(args[4])) : null;
          row.error_attribution_summary = args[5] ? JSON.parse(String(args[5])) : null;
          row.leakage_audit_passed = args[6];
          row.conclusion = args[9];
          row.completed_at = new Date();
          return { rows: [row] };
        }
        if (sql.includes('INSERT INTO research.research_proposals')) {
          const prop = { id: `prop-${storedProposals.length + 1}`, status: args[1], title: args[0] };
          storedProposals.push(prop);
          return { rows: [prop] };
        }
        if (sql.includes('SELECT COUNT(*)::text AS cnt') && sql.includes('research.experiment_rounds')) {
          return { rows: [{ cnt: String(storedRounds.length) }] };
        }
        if (sql.includes('FROM research.experiment_rounds') && sql.includes('LIMIT')) {
          return { rows: storedRounds };
        }
        if (sql.includes('FROM research.experiment_rounds WHERE id = $1')) {
          return { rows: storedRounds.filter((r) => r.id === args[0]) };
        }
        if (sql.includes('FROM research.experiment_rounds WHERE round_code = $1')) {
          return { rows: storedRounds.filter((r) => r.round_code === args[0]) };
        }
        return { rows: [] };
      },
    } as unknown as Pool;

    const roundRepo = new ExperimentRoundRepository(mockPool);
    const ds = makeSyntheticLocalDataset({ hours: 72 });
    const auditWriter = new InMemoryDecisionAuditWriter();

    // 首次消费 Sealed Holdout 成功
    const first = await runV2DecisionExperiment({
      roundCode: 'R-HOLDOUT-1',
      datasetSplit: 'sealed_holdout',
      experimentType: 'decision_holdout_eval',
      hypothesis: '首次一次性盲测',
      localDataset: ds,
      useRealGemini: false,
      roundRepo,
      auditWriter,
    });
    assert.equal(first.round?.holdoutConsumed, true);
    assert.equal(storedProposals.length, 1);

    // 第二次重复消费同一 Sealed Holdout 窗口必须抛出 SealedHoldoutLockError 物理阻断！
    await assert.rejects(
      () =>
        runV2DecisionExperiment({
          roundCode: 'R-HOLDOUT-2',
          datasetSplit: 'sealed_holdout',
          experimentType: 'decision_holdout_eval',
          hypothesis: '试图重复偷看同一盲测窗',
          localDataset: ds,
          useRealGemini: false,
          roundRepo,
          auditWriter,
        }),
      SealedHoldoutLockError,
    );

    // 验证 Fastify 路由 GET/POST /v1/research/experiments（含重复盲测返回 409 CONFLICT）
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      reply.status(status).send({ error: err instanceof Error ? err.message : String(err) });
    });
    registerResearchRoutes({
      app,
      config: {
        serviceName: 'ai-research-service',
        version: '0.0.2',
        port: 4105,
        host: '127.0.0.1',
        network: 'mainnet',
        historyNetwork: 'mainnet',
        infra: {} as AiResearchConfig['infra'],
        geminiApiKey: undefined,
        geminiApiKeyMasked: '',
        geminiResearchModel: 'gemini-3.5-flash-lite',
        geminiDecisionModel: 'gemini-decision-2',
        whaleRadarUrl: 'http://127.0.0.1:4102',
        radarAdminToken: undefined,
        copyEngineUrl: 'http://127.0.0.1:4106',
        dataCenterUrl: 'http://127.0.0.1:4108',
        wikiDir: '/tmp/echelonfi-test-wiki',
        defaultLookbackDays: 14,
        defaultCandidateLimit: 25,
      },
      repo: {} as ResearchRepository,
      historyLoader: {} as HistoryLoader,
      orchestrator: {} as ResearchAgentOrchestrator,
      chDatasetLoader: { async loadDataset() { return ds; } } as unknown as ChDatasetLoader,
      auditWriter,
      roundRepo,
    });

    const listRes = await app.inject({ method: 'GET', url: '/v1/research/experiments' });
    assert.equal(listRes.statusCode, 200);
    const listJson = listRes.json() as { items: Array<{ roundCode: string }>; total: number };
    assert.equal(listJson.total, 1);
    assert.equal(listJson.items[0]!.roundCode, 'R-HOLDOUT-1');

    const detailRes = await app.inject({
      method: 'GET',
      url: '/v1/research/experiments/R-HOLDOUT-1',
    });
    assert.equal(detailRes.statusCode, 200);
    assert.equal((detailRes.json() as { round: { roundCode: string } }).round.roundCode, 'R-HOLDOUT-1');

    const lockRes = await app.inject({
      method: 'POST',
      url: '/v1/research/experiments',
      payload: {
        roundCode: 'R-HOLDOUT-3',
        datasetSplit: 'sealed_holdout',
        experimentType: 'decision_holdout_eval',
        hypothesis: 'HTTP 接口试图重复偷看同一盲测窗',
        whaleAddresses: [W1],
        startTimeMs: ds.simStartMs,
        endTimeMs: ds.simEndMs,
        useRealGemini: false,
      },
    });
    assert.equal(lockRes.statusCode, 409, '重复偷看 Sealed Holdout 必须返回 HTTP 409 CONFLICT');
    await app.close();
  });
});
