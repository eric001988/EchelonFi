import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  REFINED_MAX_MATCHED_SKILLS,
  REFINED_BASE_SKILLS,
  REFINED_DECISION_SKILLS,
  REFINED_SKILL_VERSION,
  REFINED_BASE_SKILL_VERSION,
  assembleDecisionPrompt,
  assembleRefinedDecisionPrompt,
  buildSkillDecisionFeatures,
  createRichArrayPitSource,
  REFINED_DECISION_QUESTIONS,
  REFINED_BASE_DECISION_QUESTIONS,
  HOUR_MS,
  isRefinedSkillSet,
  isRefinedSkillVersion,
  matchDecisionSkills,
  scanAnonymizationLeaks,
  SKILL_SIZING_FORMULA_PARAMS,
  validateTriggerDsl,
  type SkillDecisionFeatures,
  type PitCandle,
  type RichPitFill,
} from '../src/index.js';

const WHALE = '0x513b8629fe1234567890abcdef12345678904ff1' as const;
const T0 = Date.UTC(2026, 2, 20, 14, 30, 0);
const BASE_HOUR = Date.UTC(2026, 2, 20, 14, 0, 0);
const BASE_15M = Date.UTC(2026, 2, 20, 14, 15, 0);
const BASE_4H = Date.UTC(2026, 2, 20, 12, 0, 0);

const STRESS_TICKERS = [
  'BTC',
  'ETH',
  'SOL',
  'HYPE',
  'kPEPE',
  'xyz:NVDA',
  'xyz:GOLD',
  'BB',
  'MU',
  'SUPER',
  'MET',
  'RED',
  'FLOW',
  'NEAR',
  'MOVE',
  'BAND',
  'COST',
  'STABLE',
  'OPEN',
  'LOW',
  'HIGH',
];

function makeBars(count: number, endCloseMs: number, stepMs: number, startPx: number, stepRet: number): PitCandle[] {
  let px = startPx;
  return Array.from({ length: count }, (_, i) => {
    const openMs = endCloseMs - (count - i) * stepMs;
    const nextPx = px * (1 + stepRet);
    const bar: PitCandle = {
      openMs,
      closeMs: openMs + stepMs,
      open: px,
      high: Math.max(px, nextPx) * 1.008,
      low: Math.min(px, nextPx) * 0.992,
      close: nextPx,
    };
    px = nextPx;
    return bar;
  });
}

function makeWinningFills(): RichPitFill[] {
  const fills: RichPitFill[] = [];
  for (let i = 0; i < 6; i += 1) {
    const openMs = T0 - (14 - i * 2) * 12 * HOUR_MS;
    const closeMs = openMs + 4 * HOUR_MS;
    const openPx = 100 + i;
    const closePx = openPx * 1.06;
    fills.push(
      {
        timeMs: openMs,
        tid: `v3-o-${i}`,
        oid: `v3-oid-o-${i}`,
        twapId: null,
        coin: 'SOL',
        marketType: 'perp',
        dex: '',
        side: 'B',
        dir: 'Open Long',
        px: openPx,
        sz: 10,
        notionalUsd: openPx * 10,
        startPosition: 0,
        closedPnl: 0,
        fee: 0.45,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xv3o${i}`,
      },
      {
        timeMs: closeMs,
        tid: `v3-c-${i}`,
        oid: `v3-oid-c-${i}`,
        twapId: null,
        coin: 'SOL',
        marketType: 'perp',
        dex: '',
        side: 'A',
        dir: 'Close Long',
        px: closePx,
        sz: 10,
        notionalUsd: closePx * 10,
        startPosition: 10,
        closedPnl: (closePx - openPx) * 10,
        fee: 0.48,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xv3c${i}`,
      },
    );
  }
  return fills;
}

async function makeBaseFeatures(): Promise<SkillDecisionFeatures> {
  const bars1h = makeBars(80, BASE_HOUR, HOUR_MS, 100, 0.008);
  const bars4h = makeBars(50, BASE_4H, 4 * HOUR_MS, 80, 0.015);
  const bars15m = makeBars(40, BASE_15M, 900_000, bars1h[bars1h.length - 1]!.close * 0.99, 0.001);
  const lastPx = bars1h[bars1h.length - 1]!.close;
  const src = createRichArrayPitSource({
    candles15m: { SOL: bars15m, BTC: bars15m },
    candles1h: { SOL: bars1h, BTC: bars1h },
    candles4h: { SOL: bars4h, BTC: bars4h },
    fills: { [WHALE]: makeWinningFills() },
    funding: {
      SOL: [{ timeMs: BASE_HOUR, rate: -0.00005, premium: -0.0001 }],
    },
    macroIndices: {
      fear_greed_index: [
        {
          indexName: 'fear_greed_index',
          valueNum: 68,
          classification: 'greed',
          publishedAtMs: T0 - 2 * HOUR_MS,
          effectiveAvailableAtMs: T0 - HOUR_MS,
          isBackfilled: false,
          source: 'alternative_fng',
        },
      ],
    },
  });
  return buildSkillDecisionFeatures(
    src,
    {
      whale: WHALE,
      coin: 'SOL',
      side: 'buy',
      action: 'open',
      whalePx: lastPx,
      whaleSz: 10,
      whaleLeverage: 5,
      asOfMs: T0,
    },
    {
      riskPreference: 'balanced',
      totalMarginUtilizationPct: 0.05,
      sameDirectionExposurePct: 0.05,
      sameAssetExistingExposurePct: 0,
      openPositionsCount: 0,
      dailyPnlPct: 0.01,
      dailyMaxLossPct: 0.1,
      userMaxAllowedMultiplier: 1.25,
    },
  );
}

describe('0.0.2-portfolio 10 路赛马终版融合核心测试', () => {
  it('1. 冻结融合权重 100% 零篡改 & 8 套 Skill DSL 全合法且版本识别准确', () => {
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wEdge, 0.45);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wTrap, 0.35);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wRr, 0.2);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wProb, 0.6);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wConv, 0.4);
    assert.equal(REFINED_MAX_MATCHED_SKILLS, 2);
    assert.equal(REFINED_BASE_SKILLS.length, 8);
    assert.equal(isRefinedSkillSet(REFINED_BASE_SKILLS), true);

    for (const s of REFINED_BASE_SKILLS) {
      assert.equal(s.version, REFINED_BASE_SKILL_VERSION);
      assert.deepEqual(validateTriggerDsl(s.triggerDsl), [], `${s.skillId} DSL 必须合法`);
      const combined = `${s.promptBlockEn}\n${s.counterExamplesEn}`;
      assert.deepEqual(
        scanAnonymizationLeaks(combined, { dynamicTickers: STRESS_TICKERS }),
        [],
        `${s.skillId} 文案不得含任何匿名化泄露`,
      );
    }
  });

  it('2. 全新零重叠双强 ADX 甜点波触发 BOOST_ELIGIBLE_WAVE (<=2 Skill)，同标的叠仓严禁误放大 1.25x', async () => {
    const f = await makeBaseFeatures();
    const fresh: SkillDecisionFeatures = {
      ...f,
      signal: { ...f.signal, assetClass: 'major' },
      marketV2: {
        ...f.marketV2,
        mtfAlignment: 'strong_aligned',
        tf1h: { ...f.marketV2.tf1h!, adx14: 30 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 28 },
        structure: { ...f.marketV2.structure, breakoutState: 'fresh_breakout_with_signal' },
        volatility: { ...f.marketV2.volatility, volRegime: 'expansion' },
      },
      behavior: { ...f.behavior, intentType: 'initial_open', chaseExtensionAtr1h: 0.6 },
      portfolio: {
        ...f.portfolio,
        userMaxAllowedMultiplier: 1.25,
        sameAssetExistingExposurePct: 0,
        sameDirectionExposurePct: 0.1,
      },
    };

    const mFresh = matchDecisionSkills(fresh, REFINED_BASE_SKILLS, REFINED_MAX_MATCHED_SKILLS);
    assert.deepEqual(mFresh.matchedSkillIds, ['trend-resonance', 'high-conviction-sizing']);
    assert.ok(mFresh.matched.length <= 2);

    const pFresh = assembleRefinedDecisionPrompt(fresh, mFresh, { dynamicTickers: STRESS_TICKERS });
    assert.ok(pFresh.input.includes('BOOST_ELIGIBLE_WAVE'));
    assert.ok(pFresh.input.includes('EXPANSION_BREAKOUT_CONT'));
    assert.ok(
      pFresh.estimatedTokens >= 550 && pFresh.estimatedTokens <= 780,
      `BOOST Prompt token 应落在 550-780，实际=${pFresh.estimatedTokens}`,
    );
    assert.deepEqual(
      scanAnonymizationLeaks(pFresh.promptInput, { dynamicTickers: STRESS_TICKERS, signalCoin: 'SOL' }),
      [],
    );

    // 同标的已有 5% 持仓重叠 -> 绝不可再命中 high-conviction-sizing
    const overlap: SkillDecisionFeatures = {
      ...fresh,
      portfolio: { ...fresh.portfolio, sameAssetExistingExposurePct: 0.05 },
    };
    const mOverlap = matchDecisionSkills(overlap, REFINED_BASE_SKILLS, REFINED_MAX_MATCHED_SKILLS);
    assert.deepEqual(mOverlap.matchedSkillIds, ['trend-resonance']);
    const pOverlap = assembleRefinedDecisionPrompt(overlap, mOverlap, { dynamicTickers: STRESS_TICKERS });
    assert.ok(pOverlap.input.includes('GREEN_CLEAR_TRUST'));
    assert.ok(!pOverlap.input.includes('BOOST_ELIGIBLE_WAVE'));
  });

  it('3. 多重毒源同时触发时严格封顶 <= 2 个红牌 Skill，彻底互斥屏蔽顺势与增仓模板', async () => {
    const f = await makeBaseFeatures();
    const toxic: SkillDecisionFeatures = {
      ...f,
      behavior: {
        ...f.behavior,
        intentType: 'losing_martingale_add',
        unrealizedPnlAtSignalPct: -0.025,
        relSizeToMedian: 2.4,
      },
      marketV2: {
        ...f.marketV2,
        mtfAlignment: 'counter_htf_trend',
        tf1h: { ...f.marketV2.tf1h!, adx14: 12 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 14 },
        funding: { ...f.marketV2.funding, hourlyRate: 0.0005, crowdingSide: 'crowded_with_signal' },
      },
      koiV2: {
        ...f.koiV2,
        recentForm: { ...f.koiV2.recentForm, streak: -3 },
      },
      intelV2: {
        ...f.intelV2,
        mediaCoverageMode: 'live',
        macroRiskLevel6h: 4,
        eventDirectionalBias: 'headwind',
      },
    };

    const mToxic = matchDecisionSkills(toxic, REFINED_BASE_SKILLS, REFINED_MAX_MATCHED_SKILLS);
    assert.equal(mToxic.matchedSkillIds.length, 2, '多毒源同时命中时必须强制封顶 2 个');
    assert.deepEqual(mToxic.matchedSkillIds, ['martingale-knife-guard', 'news-macro-shock']);
    const pToxic = assembleRefinedDecisionPrompt(toxic, mToxic, { dynamicTickers: STRESS_TICKERS });
    assert.ok(pToxic.input.includes('RED_TRAP_VETO'));
    assert.ok(
      pToxic.estimatedTokens >= 550 && pToxic.estimatedTokens <= 780,
      `RED Prompt token 应落在 550-780，实际=${pToxic.estimatedTokens}`,
    );
  });

  it('4. 牛熊 100% 对称 PAYING_CARRY 逆宏观拥挤拦截 + 非盈利高位追拉叠仓 vs 盈利金字塔豁免', async () => {
    const f = await makeBaseFeatures();

    // 熊市恐慌逆势做多 + 付正费率 -> 命中 funding-crowded-squeeze
    const bearDeadCat: SkillDecisionFeatures = {
      ...f,
      signal: { ...f.signal, side: 'buy' },
      marketV2: {
        ...f.marketV2,
        mtfAlignment: 'counter_htf_trend',
        tf1h: { ...f.marketV2.tf1h!, adx14: 24 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 24 },
        funding: { ...f.marketV2.funding, hourlyRate: 0.00003, crowdingSide: 'neutral' },
      },
      intelV2: {
        ...f.intelV2,
        fearGreedBucket: { value: 20, classification: 'extreme_fear', stalenessHours: 1 },
      },
    };
    assert.ok(
      matchDecisionSkills(bearDeadCat, REFINED_BASE_SKILLS, 2).matchedSkillIds.includes(
        'funding-crowded-squeeze',
      ),
    );

    // 牛市贪婪逆势做空 + 付负费率 -> 100% 对称命中 funding-crowded-squeeze
    const bullShortSqueeze: SkillDecisionFeatures = {
      ...bearDeadCat,
      signal: { ...f.signal, side: 'sell' },
      marketV2: {
        ...bearDeadCat.marketV2,
        funding: { ...bearDeadCat.marketV2.funding, hourlyRate: -0.00003, crowdingSide: 'neutral' },
      },
      intelV2: {
        ...f.intelV2,
        fearGreedBucket: { value: 82, classification: 'extreme_greed', stalenessHours: 1 },
      },
    };
    assert.ok(
      matchDecisionSkills(bullShortSqueeze, REFINED_BASE_SKILLS, 2).matchedSkillIds.includes(
        'funding-crowded-squeeze',
      ),
    );

    // 非盈利高位 +2.3 ATR 追拉叠仓 -> 拦截；但盈利金字塔 winning_pyramid_add -> 放行进 trend-resonance
    const lateStack: SkillDecisionFeatures = {
      ...f,
      marketV2: {
        ...f.marketV2,
        mtfAlignment: 'strong_aligned',
        tf1h: { ...f.marketV2.tf1h!, adx14: 25 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 25 },
        funding: { ...f.marketV2.funding, hourlyRate: 0, crowdingSide: 'neutral' },
      },
      behavior: { ...f.behavior, intentType: 'breakeven_scale_add', chaseExtensionAtr1h: 2.3 },
    };
    assert.ok(
      matchDecisionSkills(lateStack, REFINED_BASE_SKILLS, 2).matchedSkillIds.includes(
        'funding-crowded-squeeze',
      ),
    );

    const winningPyramid: SkillDecisionFeatures = {
      ...lateStack,
      behavior: { ...lateStack.behavior, intentType: 'winning_pyramid_add', chaseExtensionAtr1h: 2.3 },
    };
    assert.deepEqual(
      matchDecisionSkills(winningPyramid, REFINED_BASE_SKILLS, 2).matchedSkillIds,
      ['trend-resonance'],
    );
  });

  it('5. 主动梯度降配 AMBER_STEPDOWN 与三档共享同一 promptHash 且通过统一入口自动分派', async () => {
    const f = await makeBaseFeatures();
    const amber: SkillDecisionFeatures = {
      ...f,
      marketV2: {
        ...f.marketV2,
        mtfAlignment: 'strong_aligned',
        tf1h: { ...f.marketV2.tf1h!, adx14: 26 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 26 },
      },
      behavior: { ...f.behavior, intentType: 'breakeven_scale_add', chaseExtensionAtr1h: 0.4 },
      portfolio: { ...f.portfolio, sameAssetExistingExposurePct: 0.2 },
    };

    const mAmber = matchDecisionSkills(amber, REFINED_BASE_SKILLS, 2);
    assert.deepEqual(mAmber.matchedSkillIds, ['portfolio-concentration-guard']);

    const pBalanced = assembleDecisionPrompt(amber, mAmber, {
      assemblerVersion: REFINED_BASE_SKILL_VERSION,
      questions: REFINED_BASE_DECISION_QUESTIONS,
      questionsSchemaVersion: REFINED_BASE_SKILL_VERSION,
      dynamicTickers: STRESS_TICKERS,
    });
    const pConservative = assembleDecisionPrompt(
      { ...amber, portfolio: { ...amber.portfolio, riskPreference: 'conservative' } },
      mAmber,
      {
        assemblerVersion: REFINED_BASE_SKILL_VERSION,
        questions: REFINED_BASE_DECISION_QUESTIONS,
        questionsSchemaVersion: REFINED_BASE_SKILL_VERSION,
        dynamicTickers: STRESS_TICKERS,
      },
    );
    const pAggressive = assembleDecisionPrompt(
      { ...amber, portfolio: { ...amber.portfolio, riskPreference: 'aggressive' } },
      mAmber,
      {
        assemblerVersion: REFINED_BASE_SKILL_VERSION,
        questions: REFINED_BASE_DECISION_QUESTIONS,
        questionsSchemaVersion: REFINED_BASE_SKILL_VERSION,
        dynamicTickers: STRESS_TICKERS,
      },
    );

    assert.ok(pBalanced.input.includes('AMBER_STEPDOWN'));
    assert.equal(pBalanced.assemblerVersion, REFINED_BASE_SKILL_VERSION);
    assert.equal(pBalanced.promptHash, pConservative.promptHash);
    assert.equal(pBalanced.promptHash, pAggressive.promptHash);
    assert.ok(
      pBalanced.estimatedTokens >= 550 && pBalanced.estimatedTokens <= 780,
      `AMBER Prompt token 应落在 550-780，实际=${pBalanced.estimatedTokens}`,
    );
  });
});

describe('0.0.2-refined 精修 chop-whipsaw-filter 回归与根治测试', () => {
  it('1. 全部 8 套精修 Skill DSL 合法、371-Ticker 0 泄露、冻结权重零篡改且版本号识别正确', () => {
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wEdge, 0.45);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wTrap, 0.35);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wRr, 0.2);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wProb, 0.6);
    assert.equal(SKILL_SIZING_FORMULA_PARAMS.wConv, 0.4);
    assert.equal(REFINED_DECISION_SKILLS.length, 8);
    assert.equal(isRefinedSkillSet(REFINED_DECISION_SKILLS), true);
    assert.equal(isRefinedSkillVersion(REFINED_SKILL_VERSION), true);
    assert.equal(isRefinedSkillVersion(REFINED_BASE_SKILL_VERSION), true);
    assert.equal(isRefinedSkillVersion('0.0.2-baseline'), false);

    for (const s of REFINED_DECISION_SKILLS) {
      assert.equal(s.version, REFINED_SKILL_VERSION);
      assert.deepEqual(validateTriggerDsl(s.triggerDsl), [], `${s.skillId} 精修版 DSL 必须合法`);
      const combined = `${s.promptBlockEn}\n${s.counterExamplesEn}`;
      assert.deepEqual(
        scanAnonymizationLeaks(combined, { dynamicTickers: STRESS_TICKERS }),
        [],
        `${s.skillId} 精修版文案不得含任何匿名化泄露`,
      );
    }
  });

  it('2. 深 V 启动浪 (adx4h=14, adx1h=24, strong_aligned) 在精修版不再误杀而是命中 trend-resonance 走 GREEN_CLEAR_TRUST', async () => {
    const f = await makeBaseFeatures();
    const earlyVTurn: SkillDecisionFeatures = {
      ...f,
      marketV2: {
        ...f.marketV2,
        mtfAlignment: 'strong_aligned',
        tf1h: { ...f.marketV2.tf1h!, adx14: 24 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 14 },
        volatility: { ...f.marketV2.volatility, volRegime: 'normal' },
        structure: { ...f.marketV2.structure, breakoutState: 'neutral' },
      },
      behavior: { ...f.behavior, intentType: 'initial_open', chaseExtensionAtr1h: 0.4 },
      portfolio: { ...f.portfolio, userMaxAllowedMultiplier: 1.0 },
    };

    // 对照：基础版仍会误杀
    const mV30 = matchDecisionSkills(earlyVTurn, REFINED_BASE_SKILLS, 2);
    assert.ok(mV30.matchedSkillIds.includes('chop-whipsaw-filter'), '基础版复现误杀');

    // 新版精修策略精准放行进 trend-resonance
    const mV31 = matchDecisionSkills(earlyVTurn, REFINED_DECISION_SKILLS, 2);
    assert.ok(!mV31.matchedSkillIds.includes('chop-whipsaw-filter'), '精修版严禁误杀早期 strong_aligned 启动浪');
    assert.deepEqual(mV31.matchedSkillIds, ['trend-resonance']);

    const pV31 = assembleDecisionPrompt(earlyVTurn, mV31, {
      assemblerVersion: REFINED_SKILL_VERSION,
      questions: REFINED_DECISION_QUESTIONS,
      questionsSchemaVersion: REFINED_SKILL_VERSION,
      dynamicTickers: STRESS_TICKERS,
    });
    assert.equal(pV31.assemblerVersion, REFINED_SKILL_VERSION);
    assert.ok(pV31.input.includes('GREEN_CLEAR_TRUST'));
    assert.ok(pV31.input.includes('EARLY_ALIGNED_LAUNCH'));
    assert.ok(!pV31.input.includes('WEAK_4H_FAKEOUT'));
    assert.ok(
      pV31.estimatedTokens >= 550 && pV31.estimatedTokens <= 780,
      `精修版 Prompt token 应落在 550-780，实际=${pV31.estimatedTokens}`,
    );
    assert.deepEqual(
      scanAnonymizationLeaks(pV31.promptInput, { dynamicTickers: STRESS_TICKERS, signalCoin: 'SOL' }),
      [],
    );
  });

  it('3. 双周期死鱼震荡 (adx4h=14, adx1h=15) 与弱 4h 逆势 (counter_htf_trend) 在精修版仍 100% 精准拦截', async () => {
    const f = await makeBaseFeatures();

    const dualDead: SkillDecisionFeatures = {
      ...f,
      marketV2: {
        ...f.marketV2,
        mtfAlignment: 'strong_aligned',
        tf1h: { ...f.marketV2.tf1h!, adx14: 15 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 14 },
        volatility: { ...f.marketV2.volatility, volRegime: 'normal' },
        structure: { ...f.marketV2.structure, breakoutState: 'neutral' },
      },
      behavior: { ...f.behavior, intentType: 'initial_open', chaseExtensionAtr1h: 0.2 },
    };
    const mDualDead = matchDecisionSkills(dualDead, REFINED_DECISION_SKILLS, 2);
    assert.ok(mDualDead.matchedSkillIds.includes('chop-whipsaw-filter'));

    const weakCounter: SkillDecisionFeatures = {
      ...dualDead,
      marketV2: {
        ...dualDead.marketV2,
        mtfAlignment: 'counter_htf_trend',
        tf1h: { ...f.marketV2.tf1h!, adx14: 20 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 14 },
      },
    };
    const mWeakCounter = matchDecisionSkills(weakCounter, REFINED_DECISION_SKILLS, 2);
    assert.ok(mWeakCounter.matchedSkillIds.includes('chop-whipsaw-filter'));

    const weakDivergent: SkillDecisionFeatures = {
      ...dualDead,
      marketV2: {
        ...dualDead.marketV2,
        mtfAlignment: 'chop_divergent',
        tf1h: { ...f.marketV2.tf1h!, adx14: 19 },
        tf4h: { ...f.marketV2.tf4h!, adx14: 14 },
      },
    };
    const mWeakDiv = matchDecisionSkills(weakDivergent, REFINED_DECISION_SKILLS, 2);
    assert.ok(mWeakDiv.matchedSkillIds.includes('chop-whipsaw-filter'));
  });
});
