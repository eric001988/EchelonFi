import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AnonymizationLeakError,
  assembleDecisionPrompt,
  BASE_NEUTRAL_RUBRIC_EN,
  buildSkillDecisionFeatures,
  classifyRegimeBucket1h,
  combineSkillDecision,
  createRichArrayPitSource,
  SKILL_DECISION_QUESTIONS,
  DEFAULT_DECISION_SKILLS,
  DEFENSIVE_RED_CARD_SKILL_IDS,
  evaluateSkillHardVeto,
  evaluateWithSkillModel,
  HOUR_MS,
  matchDecisionSkills,
  MODEL_UNAVAILABLE_PREFIX,
  parseSkillModelAnswers,
  PROMPT_ASSEMBLER_VERSION,
  SKILL_QUESTIONS_SCHEMA_VERSION,
  scanAnonymizationLeaks,
  validateTriggerDsl,
  type ArrayPitIntelItem,
  type DecisionsApi,
  type SkillDecisionFeatures,
  type PitCandle,
  type RichPitFill,
  type RichPitFunding,
  type PitPositionSnapshot,
} from '../src/index.js';

const WHALE = '0x513b8629fe1234567890abcdef12345678904ff1' as const;
const T0 = Date.UTC(2026, 2, 20, 14, 30, 0);
const BASE_HOUR = Date.UTC(2026, 2, 20, 14, 0, 0);
const BASE_15M = Date.UTC(2026, 2, 20, 14, 15, 0);
const BASE_4H = Date.UTC(2026, 2, 20, 12, 0, 0);
const MIN15_MS = 900_000;
const HOUR4_MS = 4 * HOUR_MS;

function makeTrendBars(
  count: number,
  endCloseMs: number,
  stepMs: number,
  startPx: number,
  stepRet: number,
): PitCandle[] {
  const out: PitCandle[] = [];
  let px = startPx;
  for (let i = 0; i < count; i += 1) {
    const openMs = endCloseMs - (count - i) * stepMs;
    const nextPx = px * (1 + stepRet);
    const high = Math.max(px, nextPx) * 1.003;
    const low = Math.min(px, nextPx) * 0.997;
    out.push({
      openMs,
      closeMs: openMs + stepMs,
      open: px,
      high,
      low,
      close: nextPx,
    });
    px = nextPx;
  }
  return out;
}

function makeChopBars(count: number, endCloseMs: number, stepMs: number, midPx: number): PitCandle[] {
  const out: PitCandle[] = [];
  for (let i = 0; i < count; i += 1) {
    const openMs = endCloseMs - (count - i) * stepMs;
    const wave = i % 2 === 0 ? 1.0012 : 0.9988;
    const open = midPx * (i % 2 === 0 ? 0.9995 : 1.0005);
    const close = midPx * wave;
    out.push({
      openMs,
      closeMs: openMs + stepMs,
      open,
      high: midPx * 1.0025,
      low: midPx * 0.9975,
      close,
    });
  }
  return out;
}

function makeWinningHistoryFills(baseMs: number, coin = 'SOL'): RichPitFill[] {
  const fills: RichPitFill[] = [];
  for (let i = 0; i < 8; i += 1) {
    const openMs = baseMs - (16 - i * 2) * 12 * HOUR_MS;
    const closeMs = openMs + 5 * HOUR_MS;
    const isWin = i !== 2; // 7 胜 1 负
    const openPx = 100 + i * 2;
    const closePx = isWin ? openPx * 1.06 : openPx * 0.97;
    const sz = 20;
    const pnl = (closePx - openPx) * sz;
    fills.push(
      {
        timeMs: openMs,
        tid: `hist-open-${i}`,
        oid: `oid-open-${i}`,
        twapId: null,
        coin,
        marketType: 'perp',
        dex: '',
        side: 'B',
        dir: 'Open Long',
        px: openPx,
        sz,
        notionalUsd: openPx * sz,
        startPosition: 0,
        closedPnl: 0,
        fee: openPx * sz * 0.00045,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xopen${i}`,
      },
      {
        timeMs: closeMs,
        tid: `hist-close-${i}`,
        oid: `oid-close-${i}`,
        twapId: null,
        coin,
        marketType: 'perp',
        dex: '',
        side: 'A',
        dir: 'Close Long',
        px: closePx,
        sz,
        notionalUsd: closePx * sz,
        startPosition: sz,
        closedPnl: pnl,
        fee: closePx * sz * 0.00045,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xclose${i}`,
      },
    );
  }
  return fills;
}

function makeFundingSeries(endMs: number, count: number, baseRate: number, lastRate = baseRate): RichPitFunding[] {
  return Array.from({ length: count }, (_, i) => ({
    timeMs: endMs - (count - 1 - i) * HOUR_MS,
    rate: i === count - 1 ? lastRate : baseRate + ((i % 5) - 2) * 0.00001,
    premium: 0.0001,
  }));
}

function makeV2Answers(overrides: {
  edge?: number;
  trap?: number;
  rr?: number;
  tierChoice?: string;
  tierProbs?: Record<string, number>;
  riskScore0To4?: number;
  omit?: string[];
} = {}) {
  const all: Record<string, unknown> = {
    follow_edge: { type: 'noul', noul: overrides.edge ?? 0.85, confidence: 0.85 },
    trap_risk: { type: 'noul', noul: overrides.trap ?? 0.1, confidence: 0.9 },
    expected_rr_bucket: {
      type: 'score',
      score: overrides.rr ?? 3.3,
      probabilities: { '0': 0.02, '1': 0.03, '2': 0.1, '3': 0.35, '4': 0.5 },
      confidence: 0.8,
    },
    position_tier: {
      type: 'choice',
      choice: overrides.tierChoice ?? '125%',
      probabilities: overrides.tierProbs ?? {
        '0%': 0.01,
        '25%': 0.02,
        '50%': 0.05,
        '75%': 0.1,
        '100%': 0.22,
        '125%': 0.6,
      },
      confidence: 0.6,
    },
    risk_severity: {
      type: 'score',
      score: overrides.riskScore0To4 ?? 1.1,
      probabilities: { '0': 0.2, '1': 0.5, '2': 0.25, '3': 0.05, '4': 0 },
      confidence: 0.7,
    },
  };
  for (const k of overrides.omit ?? []) delete all[k];
  return all;
}

describe('SkillDecisionFeatures 5 大零前视特征块构造', () => {
  it('完整构造 koiV2 / behavior / marketV2 / intelV2 / portfolio，含 Unified Account 零双算与 15m 缺失优雅降级', async () => {
    const bars1h = makeTrendBars(168, BASE_HOUR, HOUR_MS, 100, 0.004);
    const bars4h = makeTrendBars(48, BASE_4H, HOUR4_MS, 80, 0.014);
    const bars15mPullback = makeTrendBars(32, BASE_15M, MIN15_MS, bars1h[bars1h.length - 1]!.close * 1.02, -0.0015);
    const btcBars1h = makeTrendBars(25, BASE_HOUR, HOUR_MS, 80_000, 0.0005);
    const lastClose1h = bars1h[bars1h.length - 1]!.close;

    const unifiedSnap: PitPositionSnapshot = {
      snapshotTimeMs: T0 - 5 * 60_000,
      accountAbstraction: 'unifiedAccount',
      accountValue: 100_000,
      spotUsdcUsd: 60_000,
      spotUsdcHoldUsd: 40_000, // 已抵押在永续中的 40k 绝不能双算，仅可用 20k 计入 -> effective = 120k
      spotUsdcAvailableUsd: 20_000,
      effectiveAccountValue: 120_000,
      totalNtlPos: 50_000,
      totalMarginUsed: 10_000,
      totalUnrealizedPnl: -12_000, // -12k / 120k = -0.10
      unrealizedPnlRatio: -0.1,
      perpUnrealizedPnlRatio: -0.12,
      perpNetDeltaRatio: 1,
      spotNonUsdcNtlUsd: 0,
      spotPerpHedgeRatio: 0,
      openPositionsCount: 1,
      maxPositionLeverage: 5,
      positionsJson: '[]',
    };

    const src = createRichArrayPitSource({
      fills: { [WHALE]: makeWinningHistoryFills(T0, 'SOL') },
      candles15m: { SOL: bars15mPullback },
      candles1h: { SOL: bars1h, BTC: btcBars1h },
      candles4h: { SOL: bars4h },
      funding: { SOL: makeFundingSeries(BASE_HOUR, 168, 0.00005, 0.00008) },
      positionSnapshots: { [WHALE]: [unifiedSnap] },
      mediaCoverageMode: 'macro_and_exchange_only',
      intelItems: [
        {
          itemId: 'evt-1',
          publishedAtMs: T0 - 2 * HOUR_MS,
          ingestedAtMs: T0 - 2 * HOUR_MS + 1000,
          effectiveAvailableAtMs: T0 - 2 * HOUR_MS + 300_000,
          eventCategory: 'etf_or_institutional_flow',
          impactScope: 'major_only',
          severityLevel: 1,
          sentimentScore: 0.4,
          eventDedupBucket: 'b1',
          assetTags: ['SOL'],
        },
      ],
      macroIndices: {
        fear_greed_index: [
          {
            indexName: 'fear_greed_index',
            valueNum: 62,
            classification: 'greed',
            publishedAtMs: T0 - 30 * HOUR_MS,
            effectiveAvailableAtMs: T0 - 29 * HOUR_MS,
            isBackfilled: true,
            source: 'alternative_me',
          },
          {
            indexName: 'fear_greed_index',
            valueNum: 73,
            classification: 'greed',
            publishedAtMs: T0 - 5 * HOUR_MS,
            effectiveAvailableAtMs: T0 - 4 * HOUR_MS,
            isBackfilled: true,
            source: 'alternative_me',
          },
        ],
      },
    });

    const f = await buildSkillDecisionFeatures(
      src,
      {
        whale: WHALE,
        coin: 'SOL',
        side: 'buy',
        action: 'open',
        whalePx: lastClose1h * 1.005,
        whaleSz: 15,
        whaleLeverage: 5,
        asOfMs: T0,
      },
      {
        riskPreference: 'balanced',
        totalMarginUtilizationPct: 0.2,
        sameDirectionExposurePct: 0.1,
        sameAssetExistingExposurePct: 0,
        openPositionsCount: 2,
        dailyPnlPct: -0.02,
        dailyMaxLossPct: 0.1,
      },
    );

    assert.equal(f.signal.assetClass, 'major');
    assert.equal(f.koiV2.overall.rtCount, 8);
    assert.equal(f.koiV2.byAssetClass.rtCount, 8);
    assert.equal(f.koiV2.byDirection.rtCount, 8);
    assert.equal(f.koiV2.recentForm.streak, 5); // idx 3,4,5,6,7 连胜 5 轮
    assert.equal(f.koiV2.styleTagPit, 'single_asset_specialist');
    assert.equal(f.koiV2.accountUnrealizedPnlRatio, -0.1); // Unified Account 零双算 -12k / 120k

    assert.equal(f.behavior.intentType, 'initial_open');
    assert.equal(f.behavior.pyramidAddCount, 0);
    assert.ok(f.behavior.chaseExtensionAtr1h !== null);
    assert.ok(f.behavior.relSizeToMedian !== null && f.behavior.relSizePctRank30d !== null);

    assert.equal(f.marketV2.mtfAlignment, 'pullback_in_htf_trend');
    assert.ok(f.marketV2.relativeStrengthVsBtc && !f.marketV2.relativeStrengthVsBtc.isBenchmark);
    assert.ok((f.marketV2.relativeStrengthVsBtc!.rs24hPct ?? 0) > 0);
    assert.equal(f.marketV2.funding?.crowdingSide, 'neutral'); // |rate|=0.00008 < 0.0002

    assert.equal(f.intelV2.mediaCoverageMode, 'macro_and_exchange_only');
    assert.equal(f.intelV2.newsVolumeZScore6h, null, '稀疏公告模式必须强制 newsVolumeZScore6h = null');
    assert.equal(f.intelV2.eventDirectionalBias, 'tailwind');
    assert.equal(f.intelV2.fearGreedBucket?.rangeLabel, '70-75');
    assert.equal(f.intelV2.fearGreedBucket?.change24hDirection, 'rising_fast');

    assert.equal(f.portfolio.distanceToDailyCircuitBreakerPct, 0.8);

    // 缺失 15m K 线时优雅降级为 1h + 4h 双周期判定（输出 strong_aligned，不触发 pullback_in_htf_trend）
    const srcNo15m = createRichArrayPitSource({
      fills: { [WHALE]: makeWinningHistoryFills(T0, 'SOL') },
      candles1h: { SOL: bars1h, BTC: btcBars1h },
      candles4h: { SOL: bars4h },
    });
    const fNo15m = await buildSkillDecisionFeatures(srcNo15m, {
      whale: WHALE,
      coin: 'SOL',
      side: 'buy',
      action: 'open',
      whalePx: lastClose1h,
      whaleSz: 10,
      asOfMs: T0,
    });
    assert.equal(fNo15m.marketV2.tf15m, null);
    assert.equal(fNo15m.marketV2.mtfAlignment, 'strong_aligned');

    // 普通独立账户绝不用闲置 Spot USDC 稀释永续浮亏
    const normalSnap: PitPositionSnapshot = {
      ...unifiedSnap,
      accountAbstraction: 'disabled',
    };
    const srcNormal = createRichArrayPitSource({
      positionSnapshots: { [WHALE]: [normalSnap] },
    });
    const fNormal = await buildSkillDecisionFeatures(srcNormal, {
      whale: WHALE,
      coin: 'BTC',
      side: 'buy',
      action: 'open',
      whalePx: 85_000,
      whaleSz: 0.1,
      asOfMs: T0,
    });
    assert.equal(fNormal.koiV2.accountUnrealizedPnlRatio, -0.12); // -12k / 100k，不含 spot 20k
    assert.equal(fNormal.marketV2.relativeStrengthVsBtc?.isBenchmark, true);
  });

  it('behavior 7 枚举 intentType 完备互斥 + 同 oid/twapId/5s 去碎单不误递增 pyramidAddCount', async () => {
    const bars1h = makeTrendBars(40, BASE_HOUR, HOUR_MS, 100, 0.002);
    const makeActiveFill = (timeMs: number, px: number, sz: number, startPosition: number, oid: string, twapId: string | null = null): RichPitFill => ({
      timeMs,
      tid: `tid-${timeMs}`,
      oid,
      twapId,
      coin: 'ARB',
      marketType: 'perp',
      dex: '',
      side: 'B',
      dir: 'Open Long',
      px,
      sz,
      notionalUsd: px * sz,
      startPosition,
      closedPnl: 0,
      fee: 0,
      feeToken: 'USDC',
      crossed: true,
      isSelfLiquidation: false,
      hash: '0x1',
    });

    // 1. 同 oid 续成交首开：不递增 pyramidAddCount（保持 0）
    const srcSameOid = createRichArrayPitSource({
      fills: { [WHALE]: [makeActiveFill(T0 - 10_000, 100, 10, 0, 'oid-1')] },
      candles1h: { ARB: bars1h },
    });
    const fSameOid = await buildSkillDecisionFeatures(srcSameOid, {
      whale: WHALE,
      coin: 'ARB',
      side: 'buy',
      action: 'add',
      whalePx: 102,
      whaleSz: 10,
      oid: 'oid-1',
      startPosition: 10,
      asOfMs: T0,
    });
    assert.equal(fSameOid.behavior.pyramidAddCount, 0);
    assert.equal(fSameOid.behavior.intentType, 'winning_pyramid_add');

    // 2. 浮亏 <= -1.5% 独立加仓 -> losing_martingale_add & pyramidAddCount = 1
    const fMartingale = await buildSkillDecisionFeatures(srcSameOid, {
      whale: WHALE,
      coin: 'ARB',
      side: 'buy',
      action: 'add',
      whalePx: 97.5, // -2.5%
      whaleSz: 15,
      oid: 'oid-2',
      startPosition: 10,
      asOfMs: T0,
    });
    assert.equal(fMartingale.behavior.intentType, 'losing_martingale_add');
    assert.equal(fMartingale.behavior.pyramidAddCount, 1);
    assert.equal(fMartingale.behavior.positionScaleRatio, 2.5);

    // 3. 建仓期 <= 2h 平价分批补齐 -> breakeven_scale_add
    const fBreakeven = await buildSkillDecisionFeatures(srcSameOid, {
      whale: WHALE,
      coin: 'ARB',
      side: 'buy',
      action: 'add',
      whalePx: 100.1,
      whaleSz: 5,
      oid: 'oid-3',
      startPosition: 10,
      asOfMs: T0,
    });
    assert.equal(fBreakeven.behavior.intentType, 'breakeven_scale_add');

    // 4. 长期横盘 > 2h 平价加仓 -> flat_reentry_add
    const srcOldOpen = createRichArrayPitSource({
      fills: { [WHALE]: [makeActiveFill(T0 - 3 * HOUR_MS, 100, 10, 0, 'oid-old')] },
      candles1h: { ARB: bars1h },
    });
    const fFlat = await buildSkillDecisionFeatures(srcOldOpen, {
      whale: WHALE,
      coin: 'ARB',
      side: 'buy',
      action: 'add',
      whalePx: 100.1,
      whaleSz: 5,
      oid: 'oid-new',
      startPosition: 10,
      asOfMs: T0,
    });
    assert.equal(fFlat.behavior.intentType, 'flat_reentry_add');

    // 5. 未知存量仓位加仓 -> add_unknown_basis
    const srcEmpty = createRichArrayPitSource({ candles1h: { ARB: bars1h } });
    const fUnknown = await buildSkillDecisionFeatures(srcEmpty, {
      whale: WHALE,
      coin: 'ARB',
      side: 'buy',
      action: 'add',
      whalePx: 100,
      whaleSz: 5,
      startPosition: 20,
      asOfMs: T0,
    });
    assert.equal(fUnknown.behavior.intentType, 'add_unknown_basis');
    assert.equal(fUnknown.behavior.avgEntrySource, 'unknown_preexisting');
    assert.equal(fUnknown.behavior.unrealizedPnlAtSignalPct, null);

    // 6. 反手 -> flip_entry
    const fFlip = await buildSkillDecisionFeatures(srcSameOid, {
      whale: WHALE,
      coin: 'ARB',
      side: 'sell',
      action: 'open',
      whalePx: 99,
      whaleSz: 25,
      startPosition: 10,
      dir: 'Long > Short',
      asOfMs: T0,
    });
    assert.equal(fFlip.behavior.intentType, 'flip_entry');
  });

  it('classifyRegimeBucket1h 与资金费拥挤度 |rate| >= 0.0002 底线校验', async () => {
    const trendBars = makeTrendBars(40, BASE_HOUR, HOUR_MS, 100, 0.004);
    assert.equal(classifyRegimeBucket1h(trendBars, T0), 'trend');

    const chopBars = makeChopBars(40, BASE_HOUR, HOUR_MS, 100);
    assert.equal(classifyRegimeBucket1h(chopBars, T0), 'chop');

    const shockBars = makeTrendBars(40, BASE_HOUR, HOUR_MS, 100, 0.045);
    assert.equal(classifyRegimeBucket1h(shockBars, T0), 'high_vol');

    // 低费率极高分位（|rate|=0.00009 < 0.0002）绝不误报 crowded_with_signal
    const srcLowRate = createRichArrayPitSource({
      funding: { SOL: makeFundingSeries(BASE_HOUR, 168, 0.00001, 0.00009) },
    });
    const fLow = await buildSkillDecisionFeatures(srcLowRate, {
      whale: WHALE,
      coin: 'SOL',
      side: 'buy',
      action: 'open',
      whalePx: 150,
      whaleSz: 10,
      asOfMs: T0,
    });
    assert.equal(fLow.marketV2.funding?.crowdingSide, 'neutral');

    // 高费率同向极值（rate=0.00035 >= 0.0002 且 P>=90）-> crowded_with_signal；反方向空单 -> crowded_against_signal
    const srcHighRate = createRichArrayPitSource({
      funding: { SOL: makeFundingSeries(BASE_HOUR, 168, 0.00005, 0.00035) },
    });
    const fHighBuy = await buildSkillDecisionFeatures(srcHighRate, {
      whale: WHALE,
      coin: 'SOL',
      side: 'buy',
      action: 'open',
      whalePx: 150,
      whaleSz: 10,
      asOfMs: T0,
    });
    assert.equal(fHighBuy.marketV2.funding?.crowdingSide, 'crowded_with_signal');

    const fHighSell = await buildSkillDecisionFeatures(srcHighRate, {
      whale: WHALE,
      coin: 'SOL',
      side: 'sell',
      action: 'open',
      whalePx: 150,
      whaleSz: 10,
      asOfMs: T0,
    });
    assert.equal(fHighSell.marketV2.funding?.crowdingSide, 'crowded_against_signal');
  });
});

describe('8 套正交 Skill 模板库、互斥消解与 Prompt Assembler 371-Ticker 静态安检门', () => {
  function makeCleanFeaturesBase(): SkillDecisionFeatures {
    return {
      asOfMs: T0,
      signal: {
        coin: 'SOL',
        assetClass: 'major',
        side: 'buy',
        action: 'open',
        whaleLeverage: 5,
        whalePxRaw: 173.45,
      },
      koiV2: {
        lookbackDays: 30,
        fillsTruncated: false,
        tierPit: 'A',
        styleTagPit: 'trend_swing',
        overall: {
          rtCount: 15,
          sampleSufficient: true,
          tradesPerDay: 0.8,
          medianHoldMin: 360,
          winRate: 0.6,
          netProfitFactor: 2.1,
          payoffRatio: 1.5,
        },
        byAssetClass: {
          rtCount: 8,
          sampleSufficient: true,
          tradesPerDay: 0.4,
          medianHoldMin: 320,
          winRate: 0.625,
          netProfitFactor: 2.2,
          payoffRatio: 1.6,
        },
        byDirection: {
          rtCount: 10,
          sampleSufficient: true,
          tradesPerDay: 0.5,
          medianHoldMin: 340,
          winRate: 0.6,
          netProfitFactor: 2.0,
          payoffRatio: 1.4,
        },
        byRegime: {
          rtCount: 9,
          sampleSufficient: true,
          tradesPerDay: 0.5,
          medianHoldMin: 380,
          winRate: 0.667,
          netProfitFactor: 2.4,
          payoffRatio: 1.7,
        },
        currentRegimeBucket1h: 'trend',
        recentForm: {
          last5Outcomes: ['W', 'L', 'W', 'W', 'W'],
          streak: 3,
          drawdownFromPeak30dPct: -0.02,
        },
        accountUnrealizedPnlRatio: 0.04,
        lastFillTimeMs: T0 - 42 * 60_000,
      },
      behavior: {
        intentType: 'initial_open',
        avgEntrySource: 'none',
        unrealizedPnlAtSignalPct: null,
        adverseMoveAtr1h: null,
        pyramidAddCount: 0,
        positionScaleRatio: null,
        chaseExtensionAtr1h: 0.6,
        relSizeToMedian: 1.1,
        relSizePctRank30d: 64,
      },
      marketV2: {
        tf15m: {
          interval: '15m',
          closedBarCount: 32,
          lastCloseMs: BASE_15M,
          lagMinutes: 15,
          retShort: -0.005,
          emaSlopeBps: -12,
          adx14: 19,
          atrPct: 0.0045,
          direction: 'down',
        },
        tf1h: {
          interval: '1h',
          closedBarCount: 168,
          lastCloseMs: BASE_HOUR,
          lagMinutes: 30,
          retShort: 0.024,
          emaSlopeBps: 45,
          adx14: 29,
          atrPct: 0.011,
          direction: 'up',
        },
        tf4h: {
          interval: '4h',
          closedBarCount: 48,
          lastCloseMs: BASE_4H,
          lagMinutes: 150,
          retShort: 0.058,
          emaSlopeBps: 110,
          adx14: 34,
          atrPct: 0.022,
          direction: 'up',
        },
        mtfAlignment: 'pullback_in_htf_trend',
        relativeStrengthVsBtc: {
          rs4hPct: 0.018,
          rs24hPct: 0.049,
          isBenchmark: false,
        },
        volatility: {
          vol1hPctRank7d: 60,
          bbWidthPctRank7d: 58,
          volRegime: 'normal',
        },
        funding: {
          hourlyRate: 0.00009,
          absHourlyRate: 0.00009,
          annualizedPct: 78.84,
          pctRank7d: 54,
          delta8h: 0.00001,
          crowdingSide: 'neutral',
          fundingTimeMs: BASE_HOUR,
        },
        structure: {
          posInRange24h: 0.72,
          posInRange7d: 0.81,
          breakoutState: 'near_favorable_sr',
        },
      },
      intelV2: {
        mediaCoverageMode: 'full_rss_and_macro',
        macroRiskLevel6h: 0,
        assetOrSectorShock6h: 0,
        dominantEventCategory6h: 'none',
        sentiment6h: 0.22,
        sentiment24h: 0.18,
        sentimentShift: 0.04,
        newsVolumeZScore6h: 0.3,
        eventDirectionalBias: 'neutral',
        fearGreedBucket: {
          rangeLabel: '55-60',
          bucketLow: 55,
          bucketHigh: 60,
          classification: 'neutral',
          change24hDirection: 'flat',
        },
      },
      portfolio: {
        riskPreference: 'balanced',
        totalMarginUtilizationPct: 0.24,
        sameDirectionExposurePct: 0.16,
        sameAssetExistingExposurePct: 0,
        openPositionsCount: 2,
        dailyPnlPct: 0.014,
        distanceToDailyCircuitBreakerPct: 1,
        userMaxAllowedMultiplier: 1.25,
      },
      dataErrors: [],
    };
  }

  it('8 套种子 Skill DSL 全部合法、互斥矩阵精确生效、上限封顶 3 个且无命中时挂基准准则', () => {
    assert.equal(DEFAULT_DECISION_SKILLS.length, 8);
    for (const s of DEFAULT_DECISION_SKILLS) {
      assert.deepEqual(validateTriggerDsl(s.triggerDsl), [], `${s.skillId} DSL 必须 0 错误`);
    }

    // 1. 高确信顺势回踩 -> trend-resonance + high-conviction-sizing
    const clean = makeCleanFeaturesBase();
    const res1 = matchDecisionSkills(clean);
    assert.deepEqual(res1.matchedSkillIds, ['trend-resonance', 'high-conviction-sizing']);
    assert.deepEqual(res1.skillVersions, ['0.0.2-baseline', '0.0.2-baseline']);

    // 2. 反向逼空燃料允许与 trend-resonance + high-conviction-sizing 合法共存（3 槽满配）
    const squeezeFuel = makeCleanFeaturesBase();
    squeezeFuel.marketV2.funding = {
      hourlyRate: -0.00035,
      absHourlyRate: 0.00035,
      annualizedPct: -306.6,
      pctRank7d: 5,
      delta8h: -0.0001,
      crowdingSide: 'crowded_against_signal',
      fundingTimeMs: BASE_HOUR,
    };
    const res2 = matchDecisionSkills(squeezeFuel);
    assert.deepEqual(res2.matchedSkillIds, [
      'funding-crowded-squeeze',
      'trend-resonance',
      'high-conviction-sizing',
    ]);

    // 3. 马丁加仓 + 突发黑天鹅 + 组合拥挤 + 连亏 -> 按 priority ASC 截取前 3 个，同时互斥屏蔽 trend-resonance 与 high-conviction-sizing
    const multiHazard = makeCleanFeaturesBase();
    multiHazard.behavior.intentType = 'losing_martingale_add';
    multiHazard.intelV2.macroRiskLevel6h = 4;
    multiHazard.portfolio.sameDirectionExposurePct = 0.55;
    multiHazard.koiV2.recentForm.streak = -4;
    const res3 = matchDecisionSkills(multiHazard);
    assert.deepEqual(res3.matchedSkillIds, [
      'martingale-knife-guard',
      'news-macro-shock',
      'portfolio-concentration-guard',
    ]);
    assert.ok(
      res3.suppressedSkills.some(
        (s) => s.skillId === 'koi-cold-streak-brake' && s.reason === 'cap_exceeded',
      ),
    );
    assert.ok(
      res3.suppressedSkills.every(
        (s) => s.skillId !== 'high-conviction-sizing' || s.reason === 'incompatible',
      ),
    );

    // 4. 震荡市触发 chop-whipsaw-filter
    const chop = makeCleanFeaturesBase();
    chop.marketV2.mtfAlignment = 'chop_divergent';
    const res4 = matchDecisionSkills(chop);
    assert.deepEqual(res4.matchedSkillIds, ['chop-whipsaw-filter']);

    // 5. 中性平淡无 Skill 命中 -> 挂载精简 BASE_NEUTRAL_RUBRIC_EN
    const neutral = makeCleanFeaturesBase();
    neutral.marketV2.mtfAlignment = 'counter_htf_trend';
    neutral.behavior.chaseExtensionAtr1h = -0.5;
    const res5 = matchDecisionSkills(neutral);
    assert.deepEqual(res5.matchedSkillIds, []);
    const assembledNeutral = assembleDecisionPrompt(neutral, res5);
    assert.ok(assembledNeutral.input.includes(BASE_NEUTRAL_RUBRIC_EN));
  });

  it('Prompt Assembler 三档共享同一 promptHash（不含 RiskPreference）且通过全量动态 Ticker 匿名化安检门', async () => {
    const src = createRichArrayPitSource({
      fills: { [WHALE]: makeWinningHistoryFills(T0, 'SOL') },
      candles15m: { SOL: makeTrendBars(32, BASE_15M, MIN15_MS, 180, -0.001) },
      candles1h: {
        SOL: makeTrendBars(168, BASE_HOUR, HOUR_MS, 100, 0.004),
        BTC: makeTrendBars(25, BASE_HOUR, HOUR_MS, 80_000, 0.0005),
      },
      candles4h: { SOL: makeTrendBars(48, BASE_4H, HOUR4_MS, 80, 0.014) },
      funding: { SOL: makeFundingSeries(BASE_HOUR, 168, 0.00008) },
    });

    const signal = {
      whale: WHALE,
      coin: 'SOL',
      side: 'buy' as const,
      action: 'open' as const,
      whalePx: 195.42,
      whaleSz: 15,
      whaleLeverage: 5,
      asOfMs: T0,
    };

    const fCons = await buildSkillDecisionFeatures(src, signal, { riskPreference: 'conservative' });
    const fBal = await buildSkillDecisionFeatures(src, signal, { riskPreference: 'balanced' });
    const fAgg = await buildSkillDecisionFeatures(src, signal, { riskPreference: 'aggressive' });

    const dynamicTickers = [
      'BTC', 'ETH', 'SOL', 'HYPE', 'ARB', 'kPEPE', 'xyz:NVDA', 'xyz:COST', 'xyz:NOW',
      'xyz:GOLD', 'para:OTHERS', 'STABLE', 'PROVE', 'USUAL', 'ZEREBRO', 'FARTCOIN',
    ];

    const pCons = assembleDecisionPrompt(fCons, matchDecisionSkills(fCons), { dynamicTickers });
    const pBal = assembleDecisionPrompt(fBal, matchDecisionSkills(fBal), { dynamicTickers });
    const pAgg = assembleDecisionPrompt(fAgg, matchDecisionSkills(fAgg), { dynamicTickers });

    assert.equal(pCons.assemblerVersion, PROMPT_ASSEMBLER_VERSION);
    assert.equal(pCons.questionsSchemaVersion, SKILL_QUESTIONS_SCHEMA_VERSION);
    assert.equal(pCons.input, pBal.input, 'conservative 与 balanced 必须共享完全相同的匿名化 input');
    assert.equal(pBal.input, pAgg.input, 'balanced 与 aggressive 必须共享完全相同的匿名化 input');
    assert.equal(pCons.promptHash, pBal.promptHash);
    assert.equal(pBal.promptHash, pAgg.promptHash);
    assert.ok(!pBal.input.toLowerCase().includes('conservative'));
    assert.ok(!pBal.input.toLowerCase().includes('aggressive'));
    assert.deepEqual(
      scanAnonymizationLeaks(pBal.promptInput, {
        dynamicTickers,
        signalCoin: 'SOL',
        signalWhalePx: 195.42,
      }),
      [],
    );

    // 注入泄露词的恶意自定义 Skill 必须被内置 assertPromptAnonymized 阻断
    const leakySkill = {
      ...DEFAULT_DECISION_SKILLS[0]!,
      skillId: 'leaky-test',
      promptBlockEn: '[SKILL: leaky] Buy SOL around $195.42 on 2026-03-20 reported by CoinDesk.',
    };
    assert.throws(
      () => assembleDecisionPrompt(fBal, [leakySkill], { dynamicTickers }),
      AnonymizationLeakError,
    );
  });
});

describe('SKILL_DECISION_QUESTIONS 5 题评估、概率期望融合与 1.25x 四重安全护栏', () => {
  const baseFeatures = (): SkillDecisionFeatures => ({
    asOfMs: T0,
    signal: {
      coin: 'SOL',
      assetClass: 'major',
      side: 'buy',
      action: 'open',
      whaleLeverage: 5,
      whalePxRaw: 173.45,
    },
    koiV2: {
      lookbackDays: 30,
      fillsTruncated: false,
      tierPit: 'S',
      styleTagPit: 'trend_swing',
      overall: {
        rtCount: 18,
        sampleSufficient: true,
        tradesPerDay: 0.9,
        medianHoldMin: 400,
        winRate: 0.65,
        netProfitFactor: 2.4,
        payoffRatio: 1.6,
      },
      byAssetClass: {
        rtCount: 10,
        sampleSufficient: true,
        tradesPerDay: 0.5,
        medianHoldMin: 400,
        winRate: 0.7,
        netProfitFactor: 2.5,
        payoffRatio: 1.7,
      },
      byDirection: {
        rtCount: 12,
        sampleSufficient: true,
        tradesPerDay: 0.6,
        medianHoldMin: 400,
        winRate: 0.66,
        netProfitFactor: 2.3,
        payoffRatio: 1.5,
      },
      byRegime: {
        rtCount: 11,
        sampleSufficient: true,
        tradesPerDay: 0.5,
        medianHoldMin: 420,
        winRate: 0.72,
        netProfitFactor: 2.6,
        payoffRatio: 1.8,
      },
      currentRegimeBucket1h: 'trend',
      recentForm: { last5Outcomes: ['W', 'W', 'W', 'L', 'W'], streak: 1, drawdownFromPeak30dPct: -0.01 },
      accountUnrealizedPnlRatio: 0.05,
      lastFillTimeMs: T0 - 30 * 60_000,
    },
    behavior: {
      intentType: 'initial_open',
      avgEntrySource: 'none',
      unrealizedPnlAtSignalPct: null,
      adverseMoveAtr1h: null,
      pyramidAddCount: 0,
      positionScaleRatio: null,
      chaseExtensionAtr1h: 0.5,
      relSizeToMedian: 1.2,
      relSizePctRank30d: 70,
    },
    marketV2: {
      tf15m: {
        interval: '15m',
        closedBarCount: 32,
        lastCloseMs: BASE_15M,
        lagMinutes: 15,
        retShort: 0.008,
        emaSlopeBps: 18,
        adx14: 26,
        atrPct: 0.005,
        direction: 'up',
      },
      tf1h: {
        interval: '1h',
        closedBarCount: 168,
        lastCloseMs: BASE_HOUR,
        lagMinutes: 30,
        retShort: 0.028,
        emaSlopeBps: 50,
        adx14: 30,
        atrPct: 0.012,
        direction: 'up',
      },
      tf4h: {
        interval: '4h',
        closedBarCount: 48,
        lastCloseMs: BASE_4H,
        lagMinutes: 150,
        retShort: 0.06,
        emaSlopeBps: 120,
        adx14: 35,
        atrPct: 0.025,
        direction: 'up',
      },
      mtfAlignment: 'strong_aligned',
      relativeStrengthVsBtc: { rs4hPct: 0.02, rs24hPct: 0.05, isBenchmark: false },
      volatility: { vol1hPctRank7d: 65, bbWidthPctRank7d: 60, volRegime: 'normal' },
      funding: {
        hourlyRate: 0.00008,
        absHourlyRate: 0.00008,
        annualizedPct: 70.08,
        pctRank7d: 52,
        delta8h: 0,
        crowdingSide: 'neutral',
        fundingTimeMs: BASE_HOUR,
      },
      structure: {
        posInRange24h: 0.94,
        posInRange7d: 0.96,
        breakoutState: 'fresh_breakout_with_signal',
      },
    },
    intelV2: {
      mediaCoverageMode: 'full_rss_and_macro',
      macroRiskLevel6h: 0,
      assetOrSectorShock6h: 0,
      dominantEventCategory6h: 'none',
      sentiment6h: 0.3,
      sentiment24h: 0.2,
      sentimentShift: 0.1,
      newsVolumeZScore6h: 0.2,
      eventDirectionalBias: 'tailwind',
      fearGreedBucket: {
        rangeLabel: '55-60',
        bucketLow: 55,
        bucketHigh: 60,
        classification: 'neutral',
        change24hDirection: 'flat',
      },
    },
    portfolio: {
      riskPreference: 'balanced',
      totalMarginUtilizationPct: 0.2,
      sameDirectionExposurePct: 0.15,
      sameAssetExistingExposurePct: 0,
      openPositionsCount: 2,
      dailyPnlPct: 0.02,
      distanceToDailyCircuitBreakerPct: 1,
      userMaxAllowedMultiplier: 1.25,
    },
    dataErrors: [],
  });

  it('SKILL_DECISION_QUESTIONS 含 5 道正交题，evaluateWithSkillModel 完整保存概率分布与 rawResponse，不可用一律 skip', async () => {
    assert.deepEqual(Object.keys(SKILL_DECISION_QUESTIONS), [
      'follow_edge',
      'trap_risk',
      'expected_rr_bucket',
      'position_tier',
      'risk_severity',
    ]);

    const f = baseFeatures();
    const assembled = assembleDecisionPrompt(f, matchDecisionSkills(f));

    const okApi: DecisionsApi = {
      create: async () =>
        ({
          id: 'resp-123',
          answers: makeV2Answers(),
        }) as never,
    };
    const v = await evaluateWithSkillModel(okApi, assembled);
    assert.equal(v.status, 'ok');
    assert.equal(v.followEdgeProb, 0.85);
    assert.equal(v.trapRiskProb, 0.1);
    assert.equal(v.expectedRrScore, 3.3);
    assert.ok(v.positionTierProbabilities && v.positionTierProbabilities['125%'] === 0.6);
    assert.ok(v.positionExpectedMultiplier! > 1.0 && v.positionExpectedMultiplier! < 1.25);
    assert.equal(v.riskSeverityContinuous, 2.1);
    assert.equal(v.riskScore1To5, 2);
    assert.ok(v.rawResponseJson.includes('"resp-123"'));
    assert.ok(v.rawAnswersJson.includes('"follow_edge"'));

    // 无 API key / SDK 报错脱敏 / 缺失问题 parse_error / hang_guard 全部保守 skip (0x)
    const noKey = await evaluateWithSkillModel(null, assembled);
    assert.equal(noKey.status, 'no_api_key');
    assert.equal(
      combineSkillDecision({ hardVeto: false, vetoReasons: [] }, noKey, f, { riskPreference: 'aggressive' }).action,
      'skip',
    );

    const errApi: DecisionsApi = {
      create: async () => {
        throw new Error('503 key=AIzaSyTOPSECRETSECRETSECRETSECRET');
      },
    };
    const errV = await evaluateWithSkillModel(errApi, assembled);
    assert.equal(errV.status, 'error');
    assert.ok(errV.errorMessage?.startsWith(MODEL_UNAVAILABLE_PREFIX));
    assert.ok(!errV.errorMessage?.includes('AIzaSyTOPSECRET'));

    const missingApi: DecisionsApi = {
      create: async () => ({ answers: makeV2Answers({ omit: ['trap_risk'] }) }) as never,
    };
    const parseErr = await evaluateWithSkillModel(missingApi, assembled);
    assert.equal(parseErr.status, 'parse_error');

    const hangApi: DecisionsApi = { create: () => new Promise(() => {}) };
    const hangV = await evaluateWithSkillModel(hangApi, assembled, { hangGuardMs: 30 });
    assert.equal(hangV.status, 'hang_guard');
  });

  it('combineSkillDecision 1.25x 四重安全护栏 + 组合硬封顶 + 绝不引入 boost action 枚举', async () => {
    const f = baseFeatures();
    const assembled = assembleDecisionPrompt(f, matchDecisionSkills(f));
    const strongApi: DecisionsApi = {
      create: async () =>
        ({
          answers: makeV2Answers({
            edge: 0.88,
            trap: 0.08,
            rr: 3.6,
            tierChoice: '125%',
            tierProbs: { '0%': 0, '25%': 0, '50%': 0.02, '75%': 0.05, '100%': 0.23, '125%': 0.7 },
            riskScore0To4: 1.0,
          }),
        }) as never,
    };
    const strongVerdict = await evaluateWithSkillModel(strongApi, assembled);
    const passRule = evaluateSkillHardVeto(f, { riskPreference: 'balanced' });
    assert.equal(passRule.hardVeto, false);

    // 1. 全通过 -> action='follow', sizeMultiplier=1.25, isBoosted=true, basis='model_conviction_boost'
    const boosted = combineSkillDecision(passRule, strongVerdict, f, { riskPreference: 'balanced' });
    assert.equal(boosted.action, 'follow');
    assert.equal(boosted.sizeMultiplier, 1.25);
    assert.equal(boosted.isBoosted, true);
    assert.equal(boosted.basis, 'model_conviction_boost');

    // 2. 护栏 1：conservative 恒封顶 1.0x
    const cons = combineSkillDecision(passRule, strongVerdict, f, { riskPreference: 'conservative' });
    assert.equal(cons.action, 'follow');
    assert.equal(cons.sizeMultiplier, 1.0);
    assert.equal(cons.isBoosted, false);
    assert.equal(cons.basis, 'model');

    // 3. 护栏 1b：用户上限为 1.0x -> 绝不突破用户上限
    const fCap1 = baseFeatures();
    fCap1.portfolio.userMaxAllowedMultiplier = 1.0;
    const cappedUser = combineSkillDecision(passRule, strongVerdict, fCap1, { riskPreference: 'aggressive' });
    assert.equal(cappedUser.sizeMultiplier, 1.0);
    assert.equal(cappedUser.isBoosted, false);

    // 4. 护栏 2：马丁加仓 / 高严重度事件 / 高敞口 / HIP-3 均禁 1.25x 放大
    const fMartingale = baseFeatures();
    fMartingale.behavior.intentType = 'losing_martingale_add';
    assert.equal(
      combineSkillDecision(passRule, strongVerdict, fMartingale, { riskPreference: 'balanced' }).sizeMultiplier,
      1.0,
    );

    const fShock = baseFeatures();
    fShock.intelV2.macroRiskLevel6h = 3;
    assert.equal(
      combineSkillDecision(passRule, strongVerdict, fShock, { riskPreference: 'balanced' }).sizeMultiplier,
      1.0,
    );

    const fHip3 = baseFeatures();
    fHip3.signal.assetClass = 'HIP-3';
    assert.equal(
      combineSkillDecision(passRule, strongVerdict, fHip3, { riskPreference: 'balanced' }).sizeMultiplier,
      1.0,
    );

    // 5. 护栏 3：三维度高阈值未达标（如 trap = 0.22 > 0.18）降回 1.0x
    const borderlineVerdict = await evaluateWithSkillModel(
      {
        create: async () =>
          ({
            answers: makeV2Answers({
              edge: 0.85,
              trap: 0.22,
              rr: 3.5,
              tierProbs: { '0%': 0, '25%': 0, '50%': 0, '75%': 0, '100%': 0.1, '125%': 0.9 },
              riskScore0To4: 1.0,
            }),
          }) as never,
      },
      assembled,
    );
    const noBoost = combineSkillDecision(passRule, borderlineVerdict, f, { riskPreference: 'balanced' });
    assert.equal(noBoost.sizeMultiplier, 1.0);
    assert.equal(noBoost.isBoosted, false);

    // 6. Step 4 组合级硬封顶：同方向敞口 >= 50% -> 封顶 0.5x；同标的 >= 25% -> 封顶 0.25x；熔断归零 -> 0x skip
    const fSameDir50 = baseFeatures();
    fSameDir50.portfolio.sameDirectionExposurePct = 0.52;
    const cap50 = combineSkillDecision(passRule, strongVerdict, fSameDir50, { riskPreference: 'balanced' });
    assert.equal(cap50.action, 'reduce');
    assert.equal(cap50.sizeMultiplier, 0.5);

    const fSameAsset25 = baseFeatures();
    fSameAsset25.portfolio.sameAssetExistingExposurePct = 0.26;
    const cap25 = combineSkillDecision(passRule, strongVerdict, fSameAsset25, { riskPreference: 'balanced' });
    assert.equal(cap25.action, 'reduce');
    assert.equal(cap25.sizeMultiplier, 0.25);

    const fBreaker0 = baseFeatures();
    fBreaker0.portfolio.distanceToDailyCircuitBreakerPct = 0;
    const cap0 = combineSkillDecision(passRule, strongVerdict, fBreaker0, { riskPreference: 'balanced' });
    assert.equal(cap0.action, 'skip');
    assert.equal(cap0.sizeMultiplier, 0);

    // 7. 护栏 2 红牌同步：funding-crowded-squeeze 已纳入 DEFENSIVE_RED_CARD_SKILL_IDS，
    //    即使 crowdingSide === 'neutral'（如 V3 逆宏观付费拥挤/高位追拉子句），命中该红牌也强制拦截 1.25x 降回 1.0x
    assert.equal(DEFENSIVE_RED_CARD_SKILL_IDS.has('funding-crowded-squeeze'), true);
    const fCrowdedSkill = baseFeatures();
    assert.equal(fCrowdedSkill.marketV2.funding?.crowdingSide, 'neutral');
    const blockedByCrowdingRedCard = combineSkillDecision(
      passRule,
      strongVerdict,
      fCrowdedSkill,
      { riskPreference: 'balanced' },
      { matchedSkillIds: ['funding-crowded-squeeze'] },
    );
    assert.equal(blockedByCrowdingRedCard.action, 'follow');
    assert.equal(blockedByCrowdingRedCard.sizeMultiplier, 1.0);
    assert.equal(blockedByCrowdingRedCard.isBoosted, false);
    assert.ok(
      blockedByCrowdingRedCard.boostBlockedReasons.some((r) =>
        r.includes('funding-crowded-squeeze'),
      ),
      '命中 funding-crowded-squeeze 防守红牌必须明确记录拦截原因',
    );
  });

  it('parseSkillModelAnswers 严格拒绝 null / 空串 / boolean 隐式转 0，全部转为 parse_error 并保守 skip', async () => {
    const f = baseFeatures();
    const assembled = assembleDecisionPrompt(f, matchDecisionSkills(f));
    const passRule = { hardVeto: false, vetoReasons: [] };

    // trap_risk.noul = null / "" / false 绝不能被 Number() 隐式转成 0（零陷阱）
    for (const badVal of [null, '', '   ', false, true, Number.NaN]) {
      const badTrapAnswers = {
        ...makeV2Answers(),
        trap_risk: { type: 'noul', noul: badVal },
      };
      assert.throws(() => parseSkillModelAnswers(badTrapAnswers), /trap_risk/);

      const v = await evaluateWithSkillModel(
        { create: async () => ({ answers: badTrapAnswers }) as never },
        assembled,
      );
      assert.equal(v.status, 'parse_error');
      assert.equal(combineSkillDecision(passRule, v, f, { riskPreference: 'aggressive' }).action, 'skip');
    }

    // risk_severity.score = null / "" / false 绝不能被 Number() 隐式转成 0+1=1（L1 最低风险）
    for (const badVal of [null, '', '  ', false, true]) {
      const badRiskAnswers = {
        ...makeV2Answers(),
        risk_severity: { type: 'score', score: badVal },
      };
      assert.throws(() => parseSkillModelAnswers(badRiskAnswers), /risk_severity/);
    }

    // follow_edge.noul 与 expected_rr_bucket.score 同样拒绝隐式转 0
    assert.throws(
      () =>
        parseSkillModelAnswers({
          ...makeV2Answers(),
          follow_edge: { type: 'noul', noul: null },
        }),
      /follow_edge/,
    );
    assert.throws(
      () =>
        parseSkillModelAnswers({
          ...makeV2Answers(),
          expected_rr_bucket: { type: 'score', score: '' },
        }),
      /expected_rr_bucket/,
    );

    // position_tier.probabilities 中含 null / "" / true 必须被忽略而非隐式转数值污染加权期望
    const dirtyProbAnswers = {
      ...makeV2Answers({
        tierChoice: '50%',
        tierProbs: undefined,
      }),
      position_tier: {
        type: 'choice',
        choice: 'invalid',
        probabilities: {
          '0%': null,
          '25%': '',
          '50%': false,
          '75%': true,
          '100%': '   ',
          '125%': undefined,
        },
      },
    };
    assert.throws(() => parseSkillModelAnswers(dirtyProbAnswers), /position_tier/);

    // 合法的数值 0 与非空数值串照常精确解析
    const validZeroAndStrings = parseSkillModelAnswers({
      follow_edge: { type: 'noul', noul: '0.85' },
      trap_risk: { type: 'noul', noul: 0 },
      expected_rr_bucket: { type: 'score', score: '0' },
      position_tier: {
        type: 'choice',
        choice: '100%',
        probabilities: { '0%': '0', '100%': '1', '125%': null },
      },
      risk_severity: { type: 'score', score: '0' },
    });
    assert.equal(validZeroAndStrings.followEdgeProb, 0.85);
    assert.equal(validZeroAndStrings.trapRiskProb, 0);
    assert.equal(validZeroAndStrings.expectedRrScore, 0);
    assert.equal(validZeroAndStrings.positionExpectedMultiplier, 1);
    assert.equal(validZeroAndStrings.riskSeverityContinuous, 1);
    assert.equal(validZeroAndStrings.riskScore1To5, 1);
  });
});
