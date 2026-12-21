import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  PitCandle,
  PitFillV2,
  PitFundingV2,
  PitPositionSnapshot,
} from '@echelonfi/decision-core';
import {
  evaluateKoiCandidateV2,
  parseExternalCashFlowUsd,
  selectDiversifiedKoiPortfolio,
  type CoinLiquidityInfo,
  type KoiV2EvaluationInput,
  type PitHourlyVolumePoint,
  type TraderLedgerUpdate,
} from '../src/v2-engine.js';
import {
  DEFAULT_KOI_RULESET_V2_BASELINE,
  KOI_RULESET_V3_0_0_ARENA_FUSION,
} from '../src/v2-ruleset.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const AS_OF_MS = Date.UTC(2026, 10, 29, 9, 0, 0);

const ADDR_V3_GOOD = '0x1111111111111111111111111111111111111111' as const;
const ADDR_V3_CLONE = '0x2222222222222222222222222222222222222222' as const;
const ADDR_V3_ORTHO = '0x3333333333333333333333333333333333333333' as const;

const LIQUIDITY_MAP: Record<string, CoinLiquidityInfo> = {
  BTC: { coin: 'BTC', assetClass: 'major', marketType: 'perp', dayNtlVlmUsd: 3_200_000_000 },
  ETH: { coin: 'ETH', assetClass: 'major', marketType: 'perp', dayNtlVlmUsd: 2_000_000_000 },
  SOL: { coin: 'SOL', assetClass: 'major', marketType: 'perp', dayNtlVlmUsd: 800_000_000 },
  HYPE: { coin: 'HYPE', assetClass: 'altcoin', marketType: 'perp', dayNtlVlmUsd: 160_000_000 },
  ILLIQ: { coin: 'ILLIQ', assetClass: 'altcoin', marketType: 'perp', dayNtlVlmUsd: 1_500_000 },
};

function makeCandles(
  startMs: number,
  count: number,
  stepMs: number,
  basePx: number,
  rangePct = 0.003,
  drift = 0.00001,
): PitCandle[] {
  const out: PitCandle[] = [];
  let px = basePx;
  for (let i = 0; i < count; i += 1) {
    const openMs = startMs + i * stepMs;
    const closeMs = openMs + stepMs;
    const open = px;
    const close = open * (1 + drift + Math.sin(i / 6) * rangePct * 0.25);
    const high = Math.max(open, close) * (1 + rangePct * 0.45);
    const low = Math.min(open, close) * (1 - rangePct * 0.45);
    out.push({ openMs, closeMs, open, high, low, close });
    px = close;
  }
  return out;
}

function makePitVol1h(
  startMs: number,
  hours: number,
  hourlyQuoteVolUsd: number,
): PitHourlyVolumePoint[] {
  const out: PitHourlyVolumePoint[] = [];
  for (let i = 0; i < hours; i += 1) {
    out.push({
      closeMs: startMs + (i + 1) * HOUR_MS,
      quoteVolumeUsd: hourlyQuoteVolUsd,
    });
  }
  return out;
}

function makeHealthyV3Fills(params?: {
  count?: number;
  coin?: string;
  basePx?: number;
  grossBpsList?: number[];
  holdHours?: number;
  daySpan?: number;
  dayShift?: number;
  side?: 'long' | 'short';
}): PitFillV2[] {
  const count = params?.count ?? 14;
  const coin = params?.coin ?? 'BTC';
  const basePx = params?.basePx ?? 90_000;
  const holdHours = params?.holdHours ?? 6;
  const daySpan = params?.daySpan ?? 34;
  const dayShift = params?.dayShift ?? 0;
  const direction = params?.side ?? 'long';
  const fills: PitFillV2[] = [];
  let tid = 5000;

  for (let i = 0; i < count; i += 1) {
    const progress = count > 1 ? i / (count - 1) : 1;
    const daysAgo = (1 - progress) * daySpan + 1.2 + dayShift;
    const openMs = Math.floor(AS_OF_MS - daysAgo * DAY_MS);
    const closeMs = openMs + Math.floor(holdHours * HOUR_MS);
    const notional = 60_000;
    const sz = notional / basePx;
    const grossBps = params?.grossBpsList?.[i] ?? (i % 4 === 2 ? -65 : 140);
    const closePx =
      direction === 'long'
        ? basePx * (1 + grossBps / 10_000)
        : basePx * (1 - grossBps / 10_000);
    const closedPnl =
      direction === 'long' ? (closePx - basePx) * sz : (basePx - closePx) * sz;
    const fee = (notional * 4.5) / 10_000;

    fills.push({
      timeMs: openMs,
      tid: String(tid++),
      oid: String(tid + 50_000),
      twapId: null,
      coin,
      marketType: 'perp',
      dex: '',
      side: direction === 'long' ? 'B' : 'A',
      dir: direction === 'long' ? 'Open Long' : 'Open Short',
      px: basePx,
      sz,
      notionalUsd: notional,
      startPosition: 0,
      closedPnl: 0,
      fee,
      feeToken: 'USDC',
      crossed: true,
      isSelfLiquidation: false,
      hash: `0xv3_open_${i}`,
    });

    fills.push({
      timeMs: closeMs,
      tid: String(tid++),
      oid: String(tid + 50_000),
      twapId: null,
      coin,
      marketType: 'perp',
      dex: '',
      side: direction === 'long' ? 'A' : 'B',
      dir: direction === 'long' ? 'Close Long' : 'Close Short',
      px: closePx,
      sz,
      notionalUsd: closePx * sz,
      startPosition: direction === 'long' ? sz : -sz,
      closedPnl,
      fee,
      feeToken: 'USDC',
      crossed: true,
      isSelfLiquidation: false,
      hash: `0xv3_close_${i}`,
    });
  }
  return fills;
}

function makeHealthySnapshot(overrides: Partial<PitPositionSnapshot> = {}): PitPositionSnapshot {
  return {
    snapshotTimeMs: AS_OF_MS - 120_000,
    accountAbstraction: 'unifiedAccount',
    accountValue: 0,
    spotUsdcUsd: 240_000,
    spotUsdcHoldUsd: 0,
    spotUsdcAvailableUsd: 240_000,
    effectiveAccountValue: 240_000,
    totalNtlPos: 0,
    totalMarginUsed: 0,
    totalUnrealizedPnl: 0,
    unrealizedPnlRatio: 0,
    perpUnrealizedPnlRatio: 0,
    perpNetDeltaRatio: null,
    spotNonUsdcNtlUsd: 0,
    spotPerpHedgeRatio: 0,
    openPositionsCount: 0,
    maxPositionLeverage: 3,
    positionsJson: '[]',
    ...overrides,
  };
}

function makeV3Input(overrides: Partial<KoiV2EvaluationInput> = {}): KoiV2EvaluationInput {
  const startMs = AS_OF_MS - 80 * DAY_MS;
  const btc1h = makeCandles(startMs, 80 * 24, HOUR_MS, 90_000, 0.0025);
  const eth1h = makeCandles(startMs, 80 * 24, HOUR_MS, 3_000, 0.003);
  const sol1h = makeCandles(startMs, 80 * 24, HOUR_MS, 180, 0.004);
  const illiq1h = makeCandles(startMs, 80 * 24, HOUR_MS, 5, 0.006);
  const btc15m = makeCandles(AS_OF_MS - 45 * DAY_MS, 45 * 96, 900_000, 90_000, 0.0015);
  const eth15m = makeCandles(AS_OF_MS - 45 * DAY_MS, 45 * 96, 900_000, 3_000, 0.002);
  const btcFunding: PitFundingV2[] = Array.from({ length: 80 * 24 }, (_, idx) => ({
    timeMs: startMs + idx * HOUR_MS,
    rate: 0.000004,
    premium: 0.00001,
  }));

  return {
    address: ADDR_V3_GOOD,
    asOfMs: AS_OF_MS,
    windowDays: 42,
    fills: makeHealthyV3Fills(),
    fundingPayments: [],
    ledgerUpdates: [],
    positionSnapshots: [makeHealthySnapshot()],
    candles1hByCoin: { BTC: btc1h, ETH: eth1h, SOL: sol1h, ILLIQ: illiq1h },
    candles15mByCoin: { BTC: btc15m, ETH: eth15m },
    fundingRatesByCoin: { BTC: btcFunding },
    coinLiquidityByCoin: LIQUIDITY_MAP,
    pitVol1hByCoin: {
      BTC: makePitVol1h(startMs, 80 * 24, 150_000_000), // 24h = $3.6B (Tier 1)
      ETH: makePitVol1h(startMs, 80 * 24, 90_000_000),  // 24h = $2.16B (Tier 1)
      SOL: makePitVol1h(startMs, 80 * 24, 35_000_000),  // 24h = $840M (Tier 1)
      ILLIQ: makePitVol1h(startMs, 80 * 24, 50_000),    // 24h = $1.2M (Tier 3/4)
    },
    ruleset: KOI_RULESET_V3_0_0_ARENA_FUSION,
    ...overrides,
  };
}

describe('锦鲤雷达 v3.0.0-arena-fusion：五大正交融合精华与组合去重', () => {
  it('健康主流波段锦鲤通过全部 v3 护栏并输出完整 v3Diagnostics', () => {
    const res = evaluateKoiCandidateV2(makeV3Input());
    assert.equal(res.antiCheatStatus, 'passed', `不应拒绝: ${res.rejectReasons.join(',')}`);
    assert.ok(res.tier === 'S' || res.tier === 'A', `预期 S/A 级，实际 ${res.tier} (${res.tierRejectReasons.join(',')})`);
    assert.ok(res.v3Diagnostics, '必须输出 v3Diagnostics');
    assert.equal(res.v3Diagnostics.reboundIllusionCount, 0);
    assert.ok(res.v3Diagnostics.trueSl8ConservativeBps > 5);
    assert.ok(res.v3Diagnostics.pitAllIn60sBps > 5);
    assert.ok(res.v3Diagnostics.effectiveRet60 >= 0.65);
    assert.equal(res.v3Diagnostics.pitHighLiqShare, 1);
    assert.equal(res.v3Diagnostics.allHistorySelfLiqCount, 0);
  });

  it('铁板反作弊 [koi-exp-3]：窗口外历史自身强平照样零容忍，且真实浮亏马丁修复 BTC 低 ATR 误杀', () => {
    // 1. 窗外（55 天前）曾发生 1 次自身强平：v2.0 30d 窗口会出窗洗白，v3 必须全历史零容忍封杀
    const oldSelfLiqFill: PitFillV2 = {
      timeMs: AS_OF_MS - 55 * DAY_MS,
      tid: '101',
      oid: '101',
      twapId: null,
      coin: 'BTC',
      marketType: 'perp',
      dex: '',
      side: 'A',
      dir: 'Close Long',
      px: 80_000,
      sz: 1,
      notionalUsd: 80_000,
      startPosition: 1,
      closedPnl: -12_000,
      fee: 36,
      feeToken: 'USDC',
      crossed: true,
      isSelfLiquidation: true,
      hash: '0xold_liq',
    };
    const resLiq = evaluateKoiCandidateV2(
      makeV3Input({
        windowDays: 42,
        fills: [oldSelfLiqFill, ...makeHealthyV3Fills()],
      }),
    );
    assert.equal(resLiq.antiCheatStatus, 'rejected_floating_loss');
    assert.ok(resLiq.rejectReasons.some((r) => r.startsWith('C4_all_history_self_liquidation')));

    // 2. 真实浮亏马丁：在 -0.4% 微幅回调分批加仓（虽可能触发低 ATR 判定）不误杀；而在 -2.5% 真实深浮亏频繁加仓必拦截
    const baseFills = makeHealthyV3Fills({ count: 12 });
    const makeWithAdds = (addDropPct: number): PitFillV2[] => {
      const extra: PitFillV2[] = [];
      let tid = 90_000;
      for (let i = 0; i < 4; i += 1) {
        const t0 = AS_OF_MS - (25 - i * 5) * DAY_MS;
        const entryPx = 90_000;
        const addPx = entryPx * (1 - addDropPct);
        const exitPx = entryPx * 1.015;
        extra.push(
          {
            timeMs: t0,
            tid: String(tid++),
            oid: String(tid + 100),
            twapId: null,
            coin: 'BTC',
            marketType: 'perp',
            dex: '',
            side: 'B',
            dir: 'Open Long',
            px: entryPx,
            sz: 0.4,
            notionalUsd: 36_000,
            startPosition: 0,
            closedPnl: 0,
            fee: 16,
            feeToken: 'USDC',
            crossed: true,
            isSelfLiquidation: false,
            hash: `0xadd_o_${i}`,
          },
          {
            timeMs: t0 + 2 * HOUR_MS,
            tid: String(tid++),
            oid: String(tid + 200),
            twapId: null,
            coin: 'BTC',
            marketType: 'perp',
            dex: '',
            side: 'B',
            dir: 'Open Long',
            px: addPx,
            sz: 0.4,
            notionalUsd: addPx * 0.4,
            startPosition: 0.4,
            closedPnl: 0,
            fee: 16,
            feeToken: 'USDC',
            crossed: true,
            isSelfLiquidation: false,
            hash: `0xadd_a_${i}`,
          },
          {
            timeMs: t0 + 6 * HOUR_MS,
            tid: String(tid++),
            oid: String(tid + 300),
            twapId: null,
            coin: 'BTC',
            marketType: 'perp',
            dex: '',
            side: 'A',
            dir: 'Close Long',
            px: exitPx,
            sz: 0.8,
            notionalUsd: exitPx * 0.8,
            startPosition: 0.8,
            closedPnl: (exitPx - (entryPx + addPx) / 2) * 0.8,
            fee: 32,
            feeToken: 'USDC',
            crossed: true,
            isSelfLiquidation: false,
            hash: `0xadd_c_${i}`,
          },
        );
      }
      return [...baseFills, ...extra];
    };

    const mildScaleIn = evaluateKoiCandidateV2(makeV3Input({ fills: makeWithAdds(0.004) }));
    assert.equal(mildScaleIn.v3Diagnostics!.realLossMartingaleAddRatio, 0);
    assert.ok(!mildScaleIn.rejectReasons.some((r) => r.startsWith('C3_real_loss_martingale')));

    const trueMartingale = evaluateKoiCandidateV2(makeV3Input({ fills: makeWithAdds(0.025) }));
    assert.equal(trueMartingale.antiCheatStatus, 'rejected_floating_loss');
    assert.ok(trueMartingale.rejectReasons.some((r) => r.startsWith('C3_real_loss_martingale_ratio')));
  });

  it('精确方向解析充提 TWR + 尾损断裂红线 [koi-exp-9]：封杀撤止损大尾损且绝不误杀快砍优等生', () => {
    // 1. 精确方向解析 send / spotTransfer（destination 匹配本人 = 流入，user 匹配本人 = 流出）
    const me = ADDR_V3_GOOD;
    const other = ADDR_V3_CLONE;
    const inflowEvent: TraderLedgerUpdate = {
      timeMs: AS_OF_MS - 10 * DAY_MS,
      deltaType: 'send',
      usdcValue: 50_000,
      amount: 50_000,
      token: 'USDC',
      rawDeltaJson: JSON.stringify({ type: 'send', user: other, destination: me, amount: '50000' }),
    };
    const outflowEvent: TraderLedgerUpdate = {
      timeMs: AS_OF_MS - 9 * DAY_MS,
      deltaType: 'send',
      usdcValue: 30_000,
      amount: 30_000,
      token: 'USDC',
      rawDeltaJson: JSON.stringify({ type: 'send', user: me, destination: other, amount: '30000' }),
    };
    assert.equal(
      parseExternalCashFlowUsd(inflowEvent, false, { traderAddress: me, usePreciseDirection: true }),
      50_000,
    );
    assert.equal(
      parseExternalCashFlowUsd(outflowEvent, false, { traderAddress: me, usePreciseDirection: true }),
      -30_000,
    );

    // 2. 尾损断裂：平时亏损 ~90 bps，但出现撤止损大尾损 -680/-760 bps（p90 > 700 bps >= 500 bps 且 > 4.5x）必拦截
    const brokenTailFills = makeHealthyV3Fills({
      count: 14,
      grossBpsList: [180, -80, 170, -90, 160, -85, 190, -100, 185, -680, 210, -760, 180, 175],
    });
    const resBroken = evaluateKoiCandidateV2(makeV3Input({ fills: brokenTailFills }));
    assert.equal(resBroken.antiCheatStatus, 'rejected_floating_loss');
    assert.ok(resBroken.rejectReasons.some((r) => r.startsWith('C5_tail_loss_breakdown')));

    // 3. 快砍自律优等生：平时亏损极小 ~45 bps，最差一笔仅 -360 bps（< 500 bps 绝对大损门槛），绝不误杀！
    const disciplinedFills = makeHealthyV3Fills({
      count: 14,
      grossBpsList: [180, -35, 170, -45, 160, -40, 190, -50, 185, -45, 210, -360, 180, 175],
    });
    const resDisciplined = evaluateKoiCandidateV2(makeV3Input({ fills: disciplinedFills }));
    assert.ok(
      !resDisciplined.rejectReasons.some((r) => r.startsWith('C5_tail_loss_breakdown')),
      `快砍自律交易者不应被 C5 误杀: ${resDisciplined.rejectReasons.join(',')}`,
    );
  });

  it('True SL-8% 截断跟单视角 [koi-exp-2]：彻底消除盘中 MAE>=8% 硬扛反弹幻觉', () => {
    const baseInput = makeV3Input();
    const fills = makeHealthyV3Fills({ count: 14 });
    // 在第 6 轮持仓期间制造 1h K 线深跌 11%（触发 8% 止损），但原交易者硬扛到收盘反弹大赚 +140 bps
    const targetOpenMs = fills[10]!.timeMs;
    const targetCloseMs = fills[11]!.timeMs;
    const spikedCandles = baseInput.candles1hByCoin.BTC!.map((c) => {
      if (c.openMs >= targetOpenMs && c.closeMs <= targetCloseMs) {
        return { ...c, low: 90_000 * 0.89 }; // 盘中深跌 11%
      }
      return c;
    });
    const res = evaluateKoiCandidateV2({
      ...baseInput,
      fills,
      candles1hByCoin: { ...baseInput.candles1hByCoin, BTC: spikedCandles },
    });
    assert.equal(res.antiCheatStatus, 'rejected_floating_loss');
    assert.ok(res.v3Diagnostics!.reboundIllusionCount >= 1, '必须捕获至少 1 次扛单反弹幻觉');
    assert.ok(res.rejectReasons.some((r) => r.startsWith('C6_true_sl8_rebound_illusion')));
    assert.ok(
      res.v3Diagnostics!.trueSl8ConservativeBps < res.netCopyExpectancy15sAllInBps - 50,
      'True SL-8% 期望必须按止损重算而远低于原交易者硬扛期望',
    );
  });

  it('微结构 60s 延迟抗性与低流动拦截 [koi-exp-4] + 快慢双半衰期热手衰退拦截 [koi-exp-8]', () => {
    // 1. 全程交易极低流动币种 ILLIQ（PIT 24h 成交额 $1.2M）必须被 PIT 高流动门槛拦截
    const illiqRes = evaluateKoiCandidateV2(
      makeV3Input({
        fills: makeHealthyV3Fills({ coin: 'ILLIQ', basePx: 5, grossBpsList: Array(14).fill(150) }),
      }),
    );
    assert.equal(illiqRes.tier, 'eliminated');
    assert.ok(
      illiqRes.tierRejectReasons.some((r) => r.startsWith('micro_pit_high_liq_below_floor')),
      `应拦截低流动: ${illiqRes.tierRejectReasons.join(',')}`,
    );

    // 2. 前期吃老本暴赚、近 14d 连续大亏（fastEw <= 0 且 fast < slow）：触发 SlumpGuard
    const slumpRes = evaluateKoiCandidateV2(
      makeV3Input({
        fills: makeHealthyV3Fills({
          count: 14,
          grossBpsList: [380, 320, 290, 310, 260, 240, 220, 180, -90, -110, -130, -120, -140, -115],
        }),
      }),
    );
    assert.equal(slumpRes.v3Diagnostics!.hotHandState, 'decaying_slump');
    assert.equal(slumpRes.tier, 'eliminated');
    assert.ok(
      slumpRes.tierRejectReasons.some((r) => r.startsWith('hot_hand_decay_slump')),
      `应触发 SlumpGuard: ${slumpRes.tierRejectReasons.join(',')}`,
    );
  });

  it('组合去重 selectDiversifiedKoiPortfolio [koi-exp-6+7]：精准识别同源克隆并允许低相关同风格动态扩容', () => {
    const base = makeV3Input();
    // 1. 两个高度同源克隆（同为 BTC 多头波段，时间重叠 > 95%）
    const e1 = evaluateKoiCandidateV2({ ...base, address: ADDR_V3_GOOD });
    const eClone = evaluateKoiCandidateV2({
      ...base,
      address: ADDR_V3_CLONE,
      fills: makeHealthyV3Fills({
        grossBpsList: [120, 115, -70, 110, 125, 118, -68, 122, 115, 112, -72, 125, 118, 110],
      }),
    });
    // 2. 第三人完全错峰且反向/跨币（ETH 空头错峰 0.5 天），相关性极低
    const eOrtho = evaluateKoiCandidateV2({
      ...base,
      address: ADDR_V3_ORTHO,
      fills: makeHealthyV3Fills({
        coin: 'ETH',
        basePx: 3_000,
        side: 'short',
        dayShift: 0.6,
        holdHours: 5,
      }),
    });

    assert.ok(e1.tier !== 'eliminated' && eClone.tier !== 'eliminated' && eOrtho.tier !== 'eliminated');

    const port = selectDiversifiedKoiPortfolio([e1, eClone, eOrtho], {
      asOfMs: AS_OF_MS,
      windowDays: 42,
      candles1hByCoin: base.candles1hByCoin,
      coinLiquidityByCoin: LIQUIDITY_MAP,
    });

    assert.ok(port.selectedAddresses.includes(ADDR_V3_GOOD), '高分主账号应入选');
    assert.ok(!port.selectedAddresses.includes(ADDR_V3_CLONE), '同源克隆必须被去重剔除');
    assert.ok(
      port.dedupRejected.some(
        (r) => r.address === ADDR_V3_CLONE && r.timeOverlapRatio >= 0.9,
      ),
      '剔除记录必须标注高持仓时间重叠',
    );
    assert.ok(port.selectedAddresses.includes(ADDR_V3_ORTHO), '低相关错峰优质同风格应允许软分桶扩容');
    assert.ok(port.diagnostics.effectiveBetsNeff > 1.4, `组合有效独立下注数应提升，实际 ${port.diagnostics.effectiveBetsNeff}`);
  });

  it('零前视严格隔离：单人 v3 评估与组合 selectDiversifiedKoiPortfolio 面对未来投毒 100% Bit-for-Bit 零差异', () => {
    const cleanInput = makeV3Input();
    const cleanE1 = evaluateKoiCandidateV2(cleanInput);
    const cleanE2 = evaluateKoiCandidateV2({
      ...cleanInput,
      address: ADDR_V3_ORTHO,
      fills: makeHealthyV3Fills({ coin: 'ETH', basePx: 3_000, side: 'short', dayShift: 0.6 }),
    });
    const cleanPort = selectDiversifiedKoiPortfolio([cleanE1, cleanE2], {
      asOfMs: AS_OF_MS,
      windowDays: 42,
      candles1hByCoin: cleanInput.candles1hByCoin,
      coinLiquidityByCoin: LIQUIDITY_MAP,
    });

    // 向 > AS_OF_MS 注入极端未来毒数据（爆仓、崩盘 K 线、暴跌成交额、爆仓快照）
    const poisonFills: PitFillV2[] = [
      ...cleanInput.fills,
      {
        timeMs: AS_OF_MS + 1_000,
        tid: '999999',
        oid: '999999',
        twapId: null,
        coin: 'BTC',
        marketType: 'perp',
        dex: '',
        side: 'A',
        dir: 'Close Long',
        px: 10_000,
        sz: 100,
        notionalUsd: 1_000_000,
        startPosition: 100,
        closedPnl: -999_999,
        fee: -500,
        feeToken: 'USDC',
        crossed: false,
        isSelfLiquidation: true,
        hash: '0xpoison',
      },
    ];
    const poisonCandles1h = {
      ...cleanInput.candles1hByCoin,
      BTC: [
        ...cleanInput.candles1hByCoin.BTC!,
        { openMs: AS_OF_MS + 1, closeMs: AS_OF_MS + HOUR_MS, open: 90_000, high: 500_000, low: 1_000, close: 2_000 },
      ],
    };
    const poisonPitVol = {
      ...cleanInput.pitVol1hByCoin!,
      BTC: [
        ...cleanInput.pitVol1hByCoin!.BTC!,
        { closeMs: AS_OF_MS + 1_000, quoteVolumeUsd: 1 },
      ],
    };
    const poisonSnaps: PitPositionSnapshot[] = [
      ...cleanInput.positionSnapshots,
      makeHealthySnapshot({
        snapshotTimeMs: AS_OF_MS + 500,
        accountValue: 10,
        spotUsdcUsd: 0,
        totalUnrealizedPnl: -900_000,
        spotPerpHedgeRatio: 0.99,
      }),
    ];

    const poisonedE1 = evaluateKoiCandidateV2({
      ...cleanInput,
      fills: poisonFills,
      candles1hByCoin: poisonCandles1h,
      pitVol1hByCoin: poisonPitVol,
      positionSnapshots: poisonSnaps,
    });
    const poisonedE2 = evaluateKoiCandidateV2({
      ...cleanInput,
      address: ADDR_V3_ORTHO,
      fills: makeHealthyV3Fills({ coin: 'ETH', basePx: 3_000, side: 'short', dayShift: 0.6 }),
      candles1hByCoin: poisonCandles1h,
      pitVol1hByCoin: poisonPitVol,
    });
    const poisonedPort = selectDiversifiedKoiPortfolio([poisonedE1, poisonedE2], {
      asOfMs: AS_OF_MS,
      windowDays: 42,
      candles1hByCoin: poisonCandles1h,
      coinLiquidityByCoin: LIQUIDITY_MAP,
    });

    assert.equal(JSON.stringify(poisonedE1), JSON.stringify(cleanE1), '单人评估未来投毒必须 Bit-for-Bit 零差异');
    assert.equal(JSON.stringify(poisonedPort), JSON.stringify(cleanPort), '组合去重未来投毒必须 Bit-for-Bit 零差异');
    // 向后兼容断言：v2.0 基线仍正常可用
    const baselineCheck = evaluateKoiCandidateV2({
      ...cleanInput,
      ruleset: DEFAULT_KOI_RULESET_V2_BASELINE,
    });
    assert.equal(baselineCheck.rulesetVersion, 'v2.0.0-baseline');
  });
});
