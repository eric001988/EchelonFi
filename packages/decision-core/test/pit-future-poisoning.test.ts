import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  REFINED_MAX_MATCHED_SKILLS,
  REFINED_BASE_SKILLS,
  REFINED_BASE_SKILL_VERSION,
  assembleDecisionPrompt,
  assembleRefinedDecisionPrompt,
  buildSkillDecisionFeatures,
  combineSkillDecision,
  createRichArrayPitSource,
  evaluateSkillHardVeto,
  HOUR_MS,
  matchDecisionSkills,
  type ArrayPitIntelItem,
  type SkillModelVerdict,
  type PitCandle,
  type RichPitFill,
  type RichPitFunding,
  type PitMacroIndex,
  type PitPositionSnapshot,
} from '../src/index.js';

const WHALE = '0x513b8629fe1234567890abcdef12345678904ff1' as const;
const T0 = Date.UTC(2026, 2, 20, 14, 30, 0);
const BASE_HOUR = Date.UTC(2026, 2, 20, 14, 0, 0);
const BASE_15M = Date.UTC(2026, 2, 20, 14, 15, 0);
const BASE_4H = Date.UTC(2026, 2, 20, 12, 0, 0);
const MIN15_MS = 900_000;
const HOUR4_MS = 4 * HOUR_MS;

function makeBars(count: number, endCloseMs: number, stepMs: number, startPx: number, stepRet: number): PitCandle[] {
  let px = startPx;
  return Array.from({ length: count }, (_, i) => {
    const openMs = endCloseMs - (count - i) * stepMs;
    const nextPx = px * (1 + stepRet);
    const bar: PitCandle = {
      openMs,
      closeMs: openMs + stepMs,
      open: px,
      high: Math.max(px, nextPx) * 1.003,
      low: Math.min(px, nextPx) * 0.997,
      close: nextPx,
    };
    px = nextPx;
    return bar;
  });
}

function makePastFills(): RichPitFill[] {
  const fills: RichPitFill[] = [];
  for (let i = 0; i < 6; i += 1) {
    const openMs = T0 - (14 - i * 2) * 12 * HOUR_MS;
    const closeMs = openMs + 4 * HOUR_MS;
    const openPx = 100 + i;
    const closePx = openPx * 1.05;
    fills.push(
      {
        timeMs: openMs,
        tid: `clean-open-${i}`,
        oid: `clean-oid-o-${i}`,
        twapId: null,
        coin: 'ETH',
        marketType: 'perp',
        dex: '',
        side: 'B',
        dir: 'Open Long',
        px: openPx,
        sz: 10,
        notionalUsd: openPx * 10,
        startPosition: 0,
        closedPnl: 0,
        fee: openPx * 10 * 0.00045,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xco${i}`,
      },
      {
        timeMs: closeMs,
        tid: `clean-close-${i}`,
        oid: `clean-oid-c-${i}`,
        twapId: null,
        coin: 'ETH',
        marketType: 'perp',
        dex: '',
        side: 'A',
        dir: 'Close Long',
        px: closePx,
        sz: 10,
        notionalUsd: closePx * 10,
        startPosition: 10,
        closedPnl: (closePx - openPx) * 10,
        fee: closePx * 10 * 0.00045,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xcc${i}`,
      },
    );
  }
  // 一笔仍持有中的多仓（供加仓场景测试）
  fills.push({
    timeMs: T0 - 45 * 60_000,
    tid: 'clean-active-open',
    oid: 'clean-oid-active',
    twapId: null,
    coin: 'ETH',
    marketType: 'perp',
    dex: '',
    side: 'B',
    dir: 'Open Long',
    px: 200,
    sz: 5,
    notionalUsd: 1000,
    startPosition: 0,
    closedPnl: 0,
    fee: 0.45,
    feeToken: 'USDC',
    crossed: true,
    isSelfLiquidation: false,
    hash: '0xact',
  });
  return fills;
}

describe('V2 决策内核 Bit-for-Bit 未来投毒不变量测试', () => {
  it('篡改 asOfMs 之后的 15m/1h/4h（含未收盘与 isClosed=false）、成交、资金费、快照与媒体改稿后，特征/Skill/Prompt/Hash 逐字节一致', async () => {
    const clean15m = makeBars(32, BASE_15M, MIN15_MS, 200, 0.001);
    const clean1h = makeBars(168, BASE_HOUR, HOUR_MS, 150, 0.002);
    const clean4h = makeBars(48, BASE_4H, HOUR4_MS, 130, 0.008);
    const cleanBtc1h = makeBars(25, BASE_HOUR, HOUR_MS, 80_000, 0.0004);
    const cleanFunding: RichPitFunding[] = Array.from({ length: 168 }, (_, i) => ({
      timeMs: BASE_HOUR - (167 - i) * HOUR_MS,
      rate: 0.00008,
      premium: 0.0001,
    }));
    const cleanSnapshots: PitPositionSnapshot[] = [
      {
        snapshotTimeMs: T0 - 3 * 60_000,
        accountAbstraction: 'unifiedAccount',
        accountValue: 50_000,
        spotUsdcUsd: 20_000,
        spotUsdcHoldUsd: 10_000,
        spotUsdcAvailableUsd: 10_000,
        effectiveAccountValue: 60_000,
        totalNtlPos: 10_000,
        totalMarginUsed: 2_000,
        totalUnrealizedPnl: 600,
        unrealizedPnlRatio: 0.01,
        perpUnrealizedPnlRatio: 0.012,
        perpNetDeltaRatio: 1,
        spotNonUsdcNtlUsd: 0,
        spotPerpHedgeRatio: 0,
        openPositionsCount: 1,
        maxPositionLeverage: 5,
        positionsJson: '[]',
      },
    ];
    const cleanIntel: ArrayPitIntelItem[] = [
      {
        itemId: 'news-first-seen-1',
        publishedAtMs: T0 - 2 * HOUR_MS,
        ingestedAtMs: T0 - 2 * HOUR_MS + 10_000,
        effectiveAvailableAtMs: T0 - 2 * HOUR_MS + 10_000,
        eventCategory: 'etf_or_institutional_flow',
        impactScope: 'major_only',
        severityLevel: 1,
        sentimentScore: 0.35,
        eventDedupBucket: 'etf:major:ETH:b1',
        assetTags: ['ETH'],
      },
    ];
    const cleanMacro: PitMacroIndex[] = [
      {
        indexName: 'fear_greed_index',
        valueNum: 58,
        classification: 'greed',
        publishedAtMs: T0 - 12 * HOUR_MS,
        effectiveAvailableAtMs: T0 - 11 * HOUR_MS,
        isBackfilled: true,
        source: 'alternative_me',
      },
    ];

    const cleanSrc = createRichArrayPitSource({
      fills: { [WHALE]: makePastFills() },
      candles15m: { ETH: clean15m },
      candles1h: { ETH: clean1h, BTC: cleanBtc1h },
      candles4h: { ETH: clean4h },
      funding: { ETH: cleanFunding },
      positionSnapshots: { [WHALE]: cleanSnapshots },
      intelItems: cleanIntel,
      macroIndices: { fear_greed_index: cleanMacro },
      mediaCoverageMode: 'full_rss_and_macro',
    });

    // 注入全维度极端未来投毒数据
    const poisonedSrc = createRichArrayPitSource({
      fills: {
        [WHALE]: [
          ...makePastFills(),
          // 等于 asOfMs 的当前/未来成交（必须严格 < asOfMs 被剔除）
          {
            timeMs: T0,
            tid: 'poison-at-t0',
            oid: 'p-oid-0',
            twapId: null,
            coin: 'ETH',
            marketType: 'perp',
            dex: '',
            side: 'A',
            dir: 'Close Long',
            px: 1,
            sz: 5,
            notionalUsd: 5,
            startPosition: 5,
            closedPnl: -999_999,
            fee: 100,
            feeToken: 'USDC',
            crossed: true,
            isSelfLiquidation: true,
            hash: '0xp0',
          },
          // 未来巨亏连败
          {
            timeMs: T0 + 10_000,
            tid: 'poison-future-1',
            oid: 'p-oid-1',
            twapId: null,
            coin: 'ETH',
            marketType: 'perp',
            dex: '',
            side: 'B',
            dir: 'Open Long',
            px: 9999,
            sz: 1000,
            notionalUsd: 9_999_000,
            startPosition: 0,
            closedPnl: 0,
            fee: 0,
            feeToken: 'USDC',
            crossed: true,
            isSelfLiquidation: false,
            hash: '0xp1',
          },
          // 现货污染成交
          {
            timeMs: T0 - 10_000,
            tid: 'poison-spot',
            oid: 'p-spot',
            twapId: null,
            coin: '@272',
            marketType: 'spot' as never,
            dex: '',
            side: 'A',
            dir: 'Sell',
            px: 10,
            sz: 500,
            notionalUsd: 5000,
            startPosition: 0,
            closedPnl: -50_000,
            fee: 0,
            feeToken: 'USDC',
            crossed: true,
            isSelfLiquidation: false,
            hash: '0xspot',
          },
        ],
      },
      candles15m: {
        ETH: [
          ...clean15m,
          // 进行中未收盘当根 15m K 线（14:15..14:30 已收，14:30..14:45 未收）
          { openMs: T0, closeMs: T0 + MIN15_MS, open: 200, high: 9999, low: 1, close: 1 },
          // 显式标注 isClosed=false 的异常未收盘 K 线
          {
            openMs: BASE_15M - MIN15_MS,
            closeMs: BASE_15M,
            open: 200,
            high: 9999,
            low: 1,
            close: 1,
            isClosed: false,
          },
        ],
      },
      candles1h: {
        ETH: [
          ...clean1h,
          // 进行中未收盘当根 1h K 线 (14:00..15:00 > 14:30)
          { openMs: BASE_HOUR, closeMs: BASE_HOUR + HOUR_MS, open: 205, high: 9999, low: 1, close: 1 },
          // 未来 1h K 线
          { openMs: BASE_HOUR + HOUR_MS, closeMs: BASE_HOUR + 2 * HOUR_MS, open: 1, high: 2, low: 0.1, close: 0.1 },
        ],
        BTC: [
          ...cleanBtc1h,
          { openMs: BASE_HOUR, closeMs: BASE_HOUR + HOUR_MS, open: 80_000, high: 200_000, low: 1000, close: 1000 },
        ],
      },
      candles4h: {
        ETH: [
          ...clean4h,
          // 进行中未收盘 4h K 线 (12:00..16:00 > 14:30)
          { openMs: BASE_4H, closeMs: BASE_4H + HOUR4_MS, open: 200, high: 9999, low: 1, close: 1 },
        ],
      },
      funding: {
        ETH: [
          ...cleanFunding,
          // 未来极端拥挤资金费（timeMs > asOfMs）
          { timeMs: T0 + 1, rate: 0.05, premium: 0.05 },
        ],
      },
      positionSnapshots: {
        [WHALE]: [
          ...cleanSnapshots,
          // 未来巨额爆仓浮亏快照
          {
            ...cleanSnapshots[0]!,
            snapshotTimeMs: T0 + 1,
            totalUnrealizedPnl: -55_000,
            unrealizedPnlRatio: -0.92,
            perpUnrealizedPnlRatio: -1.1,
          },
        ],
      },
      intelItems: [
        ...cleanIntel,
        // 事后改稿投毒：同一 itemId 在更晚 ingestedAtMs 被改为黑天鹅严重度 4 与 -0.99 情绪！
        {
          itemId: 'news-first-seen-1',
          publishedAtMs: T0 - 2 * HOUR_MS,
          ingestedAtMs: T0 + 5 * 60_000,
          effectiveAvailableAtMs: T0 - 2 * HOUR_MS + 10_000,
          eventCategory: 'exchange_or_protocol_hack',
          impactScope: 'market_wide',
          severityLevel: 4,
          sentimentScore: -0.99,
          eventDedupBucket: 'hack:market_wide:ALL:b1',
          assetTags: ['ETH'],
        },
        // 已发布但尚在 +5min 传播滞后期（effectiveAvailableAtMs > asOfMs）的突发黑天鹅
        {
          itemId: 'news-not-yet-available',
          publishedAtMs: T0 - 60_000,
          ingestedAtMs: T0 + 240_000,
          effectiveAvailableAtMs: T0 + 240_000,
          eventCategory: 'stablecoin_depeg',
          impactScope: 'market_wide',
          severityLevel: 4,
          sentimentScore: -0.95,
          eventDedupBucket: 'depeg:market_wide:ALL:b2',
        },
        // 纯未来新闻
        {
          itemId: 'news-future',
          publishedAtMs: T0 + 60_000,
          ingestedAtMs: T0 + 60_000,
          effectiveAvailableAtMs: T0 + 60_000,
          eventCategory: 'liquidation_cascade',
          impactScope: 'market_wide',
          severityLevel: 4,
          sentimentScore: -1.0,
          eventDedupBucket: 'liq:market_wide:ALL:b3',
        },
      ],
      macroIndices: {
        fear_greed_index: [
          ...cleanMacro,
          // F&G 发布于 asOfMs 前 30min，但按 +1h 规则 effectiveAvailableAtMs > asOfMs，绝不可见！
          {
            indexName: 'fear_greed_index',
            valueNum: 5,
            classification: 'extreme_fear',
            publishedAtMs: T0 - 30 * 60_000,
            effectiveAvailableAtMs: T0 + 30 * 60_000,
            isBackfilled: true,
            source: 'alternative_me',
          },
        ],
      },
      mediaCoverageMode: 'full_rss_and_macro',
    });

    const signal = {
      whale: WHALE,
      coin: 'ETH',
      side: 'buy' as const,
      action: 'add' as const,
      whalePx: 206.5,
      whaleSz: 3,
      whaleLeverage: 5,
      oid: 'sig-oid-add',
      startPosition: 5,
      asOfMs: T0,
    };
    const portfolioCtx = {
      riskPreference: 'balanced' as const,
      totalMarginUtilizationPct: 0.2,
      sameDirectionExposurePct: 0.1,
      sameAssetExistingExposurePct: 0.05,
      openPositionsCount: 2,
      dailyPnlPct: 0.01,
      dailyMaxLossPct: 0.1,
    };
    const dynamicTickers = ['BTC', 'ETH', 'SOL', 'ARB', 'xyz:NVDA', 'STABLE', 'kPEPE'];

    const fClean = await buildSkillDecisionFeatures(cleanSrc, signal, portfolioCtx);
    const fPoisoned = await buildSkillDecisionFeatures(poisonedSrc, signal, portfolioCtx);

    // 1. SkillDecisionFeatures 逐字节一致
    assert.deepEqual(fPoisoned, fClean);
    assert.equal(JSON.stringify(fPoisoned), JSON.stringify(fClean));

    // 2. Skill 路由结果逐字节一致
    const mClean = matchDecisionSkills(fClean);
    const mPoisoned = matchDecisionSkills(fPoisoned);
    assert.deepEqual(mPoisoned, mClean);

    // 3. Prompt Assembler 产出（input / promptInput / promptHash / matchedSkillIds / skillVersions）逐字节一致
    const pClean = assembleDecisionPrompt(fClean, mClean, { dynamicTickers });
    const pPoisoned = assembleDecisionPrompt(fPoisoned, mPoisoned, { dynamicTickers });
    assert.equal(pPoisoned.input, pClean.input);
    assert.equal(pPoisoned.promptInput, pClean.promptInput);
    assert.equal(pPoisoned.promptHash, pClean.promptHash);
    assert.deepEqual(pPoisoned.matchedSkillIds, pClean.matchedSkillIds);
    assert.deepEqual(pPoisoned.skillVersions, pClean.skillVersions);

    // 4. 硬风控与合成裁决逐字节一致
    const limits = { riskPreference: 'balanced' as const, allowedCoins: new Set(['ETH', 'BTC']) };
    const rClean = evaluateSkillHardVeto(fClean, limits);
    const rPoisoned = evaluateSkillHardVeto(fPoisoned, limits);
    assert.deepEqual(rPoisoned, rClean);

    const mockVerdict: SkillModelVerdict = {
      status: 'ok',
      model: 'gemini-decision-2',
      questionsSchemaVersion: '0.0.2-baseline',
      followEdgeProb: 0.84,
      trapRiskProb: 0.12,
      expectedRrScore: 3.4,
      positionTierChoice: '125%',
      positionTierProbabilities: { '0%': 0, '25%': 0, '50%': 0.05, '75%': 0.1, '100%': 0.25, '125%': 0.6 },
      positionExpectedMultiplier: 1.1,
      riskSeverityContinuous: 2.0,
      riskScore1To5: 2,
      errorMessage: null,
      latencyMs: 120,
      rawAnswers: {},
      rawResponse: {},
      rawAnswersJson: '{}',
      rawResponseJson: '{}',
    };
    const cClean = combineSkillDecision(rClean, mockVerdict, fClean, limits, {
      matchedSkillIds: pClean.matchedSkillIds,
    });
    const cPoisoned = combineSkillDecision(rPoisoned, mockVerdict, fPoisoned, limits, {
      matchedSkillIds: pPoisoned.matchedSkillIds,
    });
    assert.deepEqual(cPoisoned, cClean);

    // 5. 0.0.2-portfolio 融合路径同样满足 Bit-for-Bit 未来投毒不变量
    const mV3Clean = matchDecisionSkills(fClean, REFINED_BASE_SKILLS, REFINED_MAX_MATCHED_SKILLS);
    const mV3Poisoned = matchDecisionSkills(fPoisoned, REFINED_BASE_SKILLS, REFINED_MAX_MATCHED_SKILLS);
    assert.deepEqual(mV3Poisoned, mV3Clean);
    const pV3Clean = assembleRefinedDecisionPrompt(fClean, mV3Clean, { dynamicTickers });
    const pV3Poisoned = assembleRefinedDecisionPrompt(fPoisoned, mV3Poisoned, { dynamicTickers });
    assert.equal(pV3Poisoned.assemblerVersion, REFINED_BASE_SKILL_VERSION);
    assert.equal(pV3Poisoned.input, pV3Clean.input);
    assert.equal(pV3Poisoned.promptInput, pV3Clean.promptInput);
    assert.equal(pV3Poisoned.promptHash, pV3Clean.promptHash);
    assert.deepEqual(pV3Poisoned.matchedSkillIds, pV3Clean.matchedSkillIds);
    assert.deepEqual(pV3Poisoned.skillVersions, pV3Clean.skillVersions);
  });
});
