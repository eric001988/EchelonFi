import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  PitCandle,
  PitFillV2,
  PitFundingV2,
  PitPositionSnapshot,
} from '@echelonfi/decision-core';
import {
  KoiFilterRulesetDtoSchema,
  RulesetPromotionGateResultSchema,
  WhaleDtoSchema,
} from '@echelonfi/contracts';
import { toWhaleDto } from '../src/repository.js';
import {
  classifyKoiStylePit,
  computeAccountEquityGuard,
  computeTwrMaxDrawdown,
  evaluateKoiCandidateV2,
  type CoinLiquidityInfo,
  type KoiV2EvaluationInput,
  type TraderFundingPayment,
  type TraderLedgerUpdate,
} from '../src/v2-engine.js';
import {
  DEFAULT_KOI_RULESET_V2_BASELINE,
  evaluateRulesetPromotionGate,
  KOI_RULESET_V2_1_0_CANDIDATE,
  KOI_RULESET_V2_2_0_CANDIDATE,
} from '../src/v2-ruleset.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const AS_OF_MS = Date.UTC(2026, 11, 19, 12, 0, 0);

const ADDR_GOOD = '0x513b8629fe877bb581bf244e326a047b249c4ff1' as const;
const ADDR_SPOT_HEDGE = '0x7b7f72a28fe109fa703eeed7984f2a8a68fedee2' as const;
const ADDR_DELTA_HEDGE = '0x7570206ce9891ba4106be650e07ffb94df7ca8ec' as const;
const ADDR_FLOAT_LOSS = '0xcf90cfecf74e631feea816d02e757c0c8e895c0e' as const;
const ADDR_SELF_LIQ = '0xfe40fa3decfc6dc555f4ad7736d0dd65ccbd4743' as const;

const DEFAULT_LIQUIDITY: Record<string, CoinLiquidityInfo> = {
  BTC: { coin: 'BTC', assetClass: 'major', marketType: 'perp', dayNtlVlmUsd: 3_500_000_000 },
  ETH: { coin: 'ETH', assetClass: 'major', marketType: 'perp', dayNtlVlmUsd: 2_100_000_000 },
  SOL: { coin: 'SOL', assetClass: 'major', marketType: 'perp', dayNtlVlmUsd: 900_000_000 },
  HYPE: { coin: 'HYPE', assetClass: 'altcoin', marketType: 'perp', dayNtlVlmUsd: 180_000_000 },
  SMALLALT: { coin: 'SMALLALT', assetClass: 'altcoin', marketType: 'perp', dayNtlVlmUsd: 2_000_000 },
  'xyz:NVDA': { coin: 'xyz:NVDA', assetClass: 'HIP-3', marketType: 'hip3_perp', dayNtlVlmUsd: 40_000_000 },
};

/** 生成平稳且严格已收盘的 1h K 线序列（带温和上升趋势与可控波动） */
function makeHourlyCandles(
  startMs: number,
  count: number,
  basePx: number,
  hourlyDrift = 0.0001,
  barRangePct = 0.004,
): PitCandle[] {
  const out: PitCandle[] = [];
  let px = basePx;
  for (let i = 0; i < count; i += 1) {
    const openMs = startMs + i * HOUR_MS;
    const closeMs = openMs + HOUR_MS;
    const open = px;
    const wave = Math.sin(i / 5) * (barRangePct * 0.4);
    const close = open * (1 + hourlyDrift + wave);
    const high = Math.max(open, close) * (1 + barRangePct * 0.5);
    const low = Math.min(open, close) * (1 - barRangePct * 0.5);
    out.push({ openMs, closeMs, open, high, low, close });
    px = close;
  }
  return out;
}

/** 构造一组健康波段交易者的完整闭环成交对（默认 14 轮 BTC 波段，盈利稳定且满足所有反作弊门槛） */
function makeCleanSwingFills(params: {
  count?: number;
  coin?: string;
  marketType?: 'perp' | 'hip3_perp';
  basePx?: number;
  grossBpsList?: number[];
  notionalList?: number[];
  holdHours?: number;
  crossed?: boolean;
  feeBps?: number;
  selfLiqOnIndex?: number;
}): PitFillV2[] {
  const count = params.count ?? 14;
  const coin = params.coin ?? 'BTC';
  const marketType = params.marketType ?? 'perp';
  const basePx = params.basePx ?? 100_000;
  const holdHours = params.holdHours ?? 4;
  const crossed = params.crossed ?? true;
  const feeBps = params.feeBps ?? 4.5;
  const fills: PitFillV2[] = [];
  let tid = 1000;

  for (let i = 0; i < count; i += 1) {
    // 分布在近 30 天内，最后 3 轮落在近 5 天内确保 D3 近 7 天活跃通过
    const daysAgo = count - 1 - i < 3 ? (count - 1 - i) * 1.5 + 0.5 : (count - i) * 2.1;
    const openMs = Math.floor(AS_OF_MS - daysAgo * DAY_MS);
    const closeMs = openMs + Math.floor(holdHours * HOUR_MS);
    const notional = params.notionalList?.[i] ?? 50_000;
    const sz = notional / basePx;
    const grossBps =
      params.grossBpsList?.[i] ?? (i % 4 === 3 ? -35 : 85); // 75% 胜率，平均毛利约 +55 bps
    const closePx = basePx * (1 + grossBps / 10_000);
    const closedPnl = (closePx - basePx) * sz;
    const fee = (notional * feeBps) / 10_000;

    fills.push({
      timeMs: openMs,
      tid: String(tid++),
      oid: String(tid + 10000),
      twapId: null,
      coin,
      marketType,
      dex: coin.includes(':') ? coin.split(':')[0]! : '',
      side: 'B',
      dir: 'Open Long',
      px: basePx,
      sz,
      notionalUsd: notional,
      startPosition: 0,
      closedPnl: 0,
      fee,
      feeToken: 'USDC',
      crossed,
      isSelfLiquidation: false,
      hash: `0xopen_${i}`,
    });

    fills.push({
      timeMs: closeMs,
      tid: String(tid++),
      oid: String(tid + 10000),
      twapId: null,
      coin,
      marketType,
      dex: coin.includes(':') ? coin.split(':')[0]! : '',
      side: 'A',
      dir: 'Close Long',
      px: closePx,
      sz,
      notionalUsd: closePx * sz,
      startPosition: sz,
      closedPnl,
      fee,
      feeToken: 'USDC',
      crossed,
      isSelfLiquidation: params.selfLiqOnIndex === i,
      hash: `0xclose_${i}`,
    });
  }
  return fills;
}

function makeSnapshot(overrides: Partial<PitPositionSnapshot> = {}): PitPositionSnapshot {
  return {
    snapshotTimeMs: AS_OF_MS - 300_000,
    accountAbstraction: 'unifiedAccount',
    accountValue: 0,
    spotUsdcUsd: 285_663.4,
    spotUsdcHoldUsd: 0,
    spotUsdcAvailableUsd: 285_663.4,
    effectiveAccountValue: 285_663.4,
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

function makeBaselineInput(overrides: Partial<KoiV2EvaluationInput> = {}): KoiV2EvaluationInput {
  const btcCandles1h = makeHourlyCandles(AS_OF_MS - 100 * DAY_MS, 2400, 100_000, 0.00002, 0.003);
  const ethCandles1h = makeHourlyCandles(AS_OF_MS - 100 * DAY_MS, 2400, 3_000, 0.00002, 0.004);
  const smallCandles1h = makeHourlyCandles(AS_OF_MS - 100 * DAY_MS, 2400, 10, 0.00002, 0.008);
  const hip3Candles1h = makeHourlyCandles(AS_OF_MS - 100 * DAY_MS, 2400, 150, 0.00002, 0.006);
  const btcFunding: PitFundingV2[] = Array.from({ length: 100 * 24 }, (_, idx) => ({
    timeMs: AS_OF_MS - (100 * 24 - idx) * HOUR_MS,
    rate: 0.000005, // ~0.05 bps/h
    premium: 0.00001,
  }));

  return {
    address: ADDR_GOOD,
    asOfMs: AS_OF_MS,
    windowDays: 90,
    fills: makeCleanSwingFills({}),
    fundingPayments: [],
    ledgerUpdates: [],
    positionSnapshots: [makeSnapshot()],
    candles1hByCoin: {
      BTC: btcCandles1h,
      ETH: ethCandles1h,
      SMALLALT: smallCandles1h,
      'xyz:NVDA': hip3Candles1h,
    },
    fundingRatesByCoin: {
      BTC: btcFunding,
    },
    coinLiquidityByCoin: DEFAULT_LIQUIDITY,
    ruleset: DEFAULT_KOI_RULESET_V2_BASELINE,
    ...overrides,
  };
}

describe('锦鲤雷达 V2：四大硬核反作弊检测器', () => {
  it('健康 Unified Account 波段锦鲤（如 0x513b...4ff1）通过全部检测并评为 S/A 级且风格准确', () => {
    const res = evaluateKoiCandidateV2(makeBaselineInput());
    assert.equal(res.antiCheatStatus, 'passed', `不应触发反作弊: ${res.rejectReasons.join(', ')}`);
    assert.equal(res.passedAntiCheat, true);
    assert.ok(res.tier === 'S' || res.tier === 'A', `预期 S/A 级，实际 ${res.tier}`);
    assert.equal(res.equityGuard.effectiveAccountValueUsd, 285_663.4);
    assert.equal(res.styleTag, 'single_asset_specialist');
    assert.ok(res.netCopyExpectancy15sAllInBps > 0, '含 Builder Fee 15s 净期望必须严格为正');
    assert.ok(
      Math.abs(res.netCopyExpectancy15sRawBps - res.netCopyExpectancy15sAllInBps - 10) < 0.01,
      'raw 与 all-in 应精确相差双向 10 bps Builder Fee',
    );
    assert.ok(
      res.netCopyExpectancy15sAllInBps > res.netCopyExpectancy30sAllInBps,
      '30s 延迟净期望应严格低于 15s 延迟净期望',
    );
  });

  it('检测器 A：精准拦截站内期现对冲（0x7b7f）、多空镜像对冲（0x7570）与资金费套利，且不误杀顺势趋势大师', () => {
    // A1：期现对冲 83.12%
    const spotHedge = evaluateKoiCandidateV2(
      makeBaselineInput({
        address: ADDR_SPOT_HEDGE,
        positionSnapshots: [
          makeSnapshot({
            accountAbstraction: 'disabled',
            accountValue: 3_270_000,
            totalNtlPos: 2_000_000,
            spotPerpHedgeRatio: 0.8312,
            openPositionsCount: 3,
            positionsJson: JSON.stringify([
              { coin: 'BTC', szi: -10, positionValue: 1_000_000, unrealizedPnl: 2000 },
            ]),
          }),
        ],
      }),
    );
    assert.equal(spotHedge.antiCheatStatus, 'rejected_arb_hedge');
    assert.ok(spotHedge.rejectReasons.some((r) => r.startsWith('A1_spot_perp_hedge')));

    // A2：多空镜像 Delta-Neutral（100 仓，Δ = 0.0263）
    const deltaHedge = evaluateKoiCandidateV2(
      makeBaselineInput({
        address: ADDR_DELTA_HEDGE,
        positionSnapshots: [
          makeSnapshot({
            accountValue: 500_000,
            totalNtlPos: 1_200_000,
            perpNetDeltaRatio: 0.0263,
            openPositionsCount: 100,
          }),
        ],
      }),
    );
    assert.equal(deltaHedge.antiCheatStatus, 'rejected_arb_hedge');
    assert.ok(deltaHedge.rejectReasons.some((r) => r.startsWith('A2_perp_delta_neutral')));

    // A3：资金费率主导收益（rPnL 为负但资金费赚 $8,000）
    const fundingPayments: TraderFundingPayment[] = [
      { coin: 'BTC', fundingTimeMs: AS_OF_MS - 5 * DAY_MS, usdcAmount: 8_000, szi: -20, fundingRate: 0.0002 },
    ];
    const fundingArb = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({ grossBpsList: Array(14).fill(-5) }),
        fundingPayments,
      }),
    );
    assert.equal(fundingArb.antiCheatStatus, 'rejected_arb_hedge');
    assert.ok(fundingArb.rejectReasons.some((r) => r.startsWith('A3_funding_dominant')));

    // 防误杀：顺势大师交易赚 $38k，顺带收到 $800 资金费（占比仅 2.0%）绝不误杀
    const trendWithSmallFunding = evaluateKoiCandidateV2(
      makeBaselineInput({
        fundingPayments: [
          { coin: 'BTC', fundingTimeMs: AS_OF_MS - 4 * DAY_MS, usdcAmount: 800, szi: -5, fundingRate: 0.0001 },
        ],
      }),
    );
    assert.equal(trendWithSmallFunding.antiCheatStatus, 'passed');
  });

  it('检测器 B：拦截负返佣做市与高频刷量，并验证 B5 动态摩擦毛利底线不误杀主流 BTC 波段大师', () => {
    // B1：负返佣 fee < 0
    const mmRebate = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({ feeBps: -0.3, crossed: false }),
      }),
    );
    assert.equal(mmRebate.antiCheatStatus, 'rejected_mm');
    assert.ok(mmRebate.rejectReasons.some((r) => r.startsWith('B1_negative_fee_rebate')));

    // B2 防误杀：低频波段大户（opsPerDay < 10）虽然 100% 限价挂单（正手续费无负返佣），绝不触发 B2！
    const lowFreqMaker = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({ crossed: false, feeBps: 1.5 }),
      }),
    );
    assert.equal(lowFreqMaker.antiCheatStatus, 'passed');

    // B5 动态底线对比：同样毛利 +22 bps
    // 1) 主流 BTC：raw 基础摩擦 = 9 + 5 = 14 bps，底线 = 1.25 * 14 = 17.5 bps -> +22 bps 不触发 B5！
    const btcThinOk = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({
          coin: 'BTC',
          grossBpsList: Array(14).fill(22),
        }),
      }),
    );
    assert.ok(
      !btcThinOk.rejectReasons.some((r) => r.startsWith('B5_')),
      `主流 BTC +22bps 不应被 B5 误杀，实际 ${btcThinOk.rejectReasons.join(', ')}`,
    );

    // 2) 中尾山寨 SMALLALT：raw 基础摩擦 = 9 + 30 = 39 bps，底线 = 48.75 bps -> +22 bps 必触发 B5！
    const altThinReject = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({
          coin: 'SMALLALT',
          basePx: 10,
          grossBpsList: Array(14).fill(22),
        }),
      }),
    );
    assert.equal(altThinReject.antiCheatStatus, 'rejected_mm');
    assert.ok(altThinReject.rejectReasons.some((r) => r.startsWith('B5_thin_gross_below_dynamic_floor')));

    // 3) HIP-3：raw 基础摩擦 = 18 + 40 = 58 bps，底线 = 72.5 bps -> +45 bps 必触发 B5！
    const hip3ThinReject = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({
          coin: 'xyz:NVDA',
          marketType: 'hip3_perp',
          basePx: 150,
          grossBpsList: Array(14).fill(45),
        }),
      }),
    );
    assert.equal(hip3ThinReject.antiCheatStatus, 'rejected_mm');
    assert.ok(hip3ThinReject.rejectReasons.some((r) => r.startsWith('B5_thin_gross_below_dynamic_floor')));
  });

  it('检测器 C：Unified Account 零双算 + 三道防洗白浮亏护栏 + TWR 充提剥离 + 马丁 + 自身强平 vs 对手方爆仓', () => {
    // 1) Unified Account 零双算 hold 校验（复刻 0xcf90cfec 实测数值）
    const cf90Guard = computeAccountEquityGuard(
      makeSnapshot({
        accountAbstraction: 'unifiedAccount',
        accountValue: 6_065_933.04,
        spotUsdcUsd: 11_461_173.66,
        spotUsdcHoldUsd: 6_060_783.29,
        totalMarginUsed: 6_065_933.04,
        totalUnrealizedPnl: -2_023_252.39,
      }),
    );
    assert.ok(
      Math.abs(cf90Guard.effectiveAccountValueUsd - 11_466_323.41) < 1,
      `不得双算 hold，实际 effectiveAV=${cf90Guard.effectiveAccountValueUsd}`,
    );
    assert.ok(cf90Guard.accountUnrealizedPnlRatio <= -0.15);
    assert.ok(cf90Guard.perpUnrealizedPnlRatio <= -0.25);

    // 2) 普通分账账户严禁混入 Spot USDC 洗白浮亏
    const disabledGuard = computeAccountEquityGuard(
      makeSnapshot({
        accountAbstraction: 'disabled',
        accountValue: 100_000,
        spotUsdcUsd: 5_000_000,
        spotUsdcHoldUsd: 0,
        totalUnrealizedPnl: -20_000,
      }),
    );
    assert.equal(disabledGuard.effectiveAccountValueUsd, 100_000);
    assert.equal(disabledGuard.accountUnrealizedPnlRatio, -0.2);

    // 3) 富豪 Unified Account 用千万闲置 USDC 稀释总资产浮亏至 -3.5%，仍被护栏 2（永续保证金级 -111%）瞬间斩杀！
    const richDiluted = evaluateKoiCandidateV2(
      makeBaselineInput({
        address: ADDR_FLOAT_LOSS,
        positionSnapshots: [
          makeSnapshot({
            accountAbstraction: 'unifiedAccount',
            accountValue: 302_000,
            spotUsdcUsd: 13_272_000,
            spotUsdcHoldUsd: 302_000,
            totalMarginUsed: 302_000,
            totalUnrealizedPnl: -336_000,
            openPositionsCount: 1,
            positionsJson: JSON.stringify([
              { coin: 'BTC', szi: -20, positionValue: 2_000_000, unrealizedPnl: -336_000 },
            ]),
          }),
        ],
      }),
    );
    assert.equal(richDiluted.antiCheatStatus, 'rejected_floating_loss');
    assert.ok(richDiluted.rejectReasons.some((r) => r.startsWith('C1_perp_margin_floating_loss')));
    assert.ok(richDiluted.rejectReasons.some((r) => r.startsWith('C1_single_position_price_loss')));

    // 4) TWR 充提剥离：账户从 $100k 亏到 $60k，中途充入 $50k 伪装成 $110k，TWR 必须还原出 40% 真实回撤
    const twrSnaps: PitPositionSnapshot[] = [
      makeSnapshot({ snapshotTimeMs: AS_OF_MS - 10 * DAY_MS, accountValue: 100_000, spotUsdcUsd: 0, effectiveAccountValue: 100_000, accountAbstraction: 'disabled' }),
      makeSnapshot({ snapshotTimeMs: AS_OF_MS - 5 * DAY_MS, accountValue: 110_000, spotUsdcUsd: 0, effectiveAccountValue: 110_000, accountAbstraction: 'disabled' }),
    ];
    const twrLedgers: TraderLedgerUpdate[] = [
      {
        eventTimeMs: AS_OF_MS - 6 * DAY_MS,
        hash: '0xdep1',
        deltaType: 'deposit',
        token: 'USDC',
        amount: 50_000,
        usdcValue: 50_000,
        fee: 0,
        rawDeltaJson: '{"type":"deposit","usdc":"50000"}',
      },
    ];
    const twrMdd = computeTwrMaxDrawdown(twrSnaps, twrLedgers);
    assert.ok(twrMdd !== null && twrMdd >= 0.25, `预期剥离充值后回撤 >= 25%，实际 ${twrMdd}`);

    // 5) C4 自身强平硬红线 vs 对手方爆仓零误判
    const selfLiqRes = evaluateKoiCandidateV2(
      makeBaselineInput({
        address: ADDR_SELF_LIQ,
        fills: makeCleanSwingFills({ selfLiqOnIndex: 5 }),
      }),
    );
    assert.equal(selfLiqRes.antiCheatStatus, 'rejected_floating_loss');
    assert.ok(selfLiqRes.rejectReasons.some((r) => r.startsWith('C4_self_liquidation')));

    // 6) C3 同口径马丁浮亏加仓拦截（每轮在 -2.5% 浮亏处补仓，6/6 = 100% >= 45%）
    const martFills: PitFillV2[] = [];
    let tid = 5000;
    for (let i = 0; i < 10; i += 1) {
      const openMs = AS_OF_MS - (25 - i * 2) * DAY_MS;
      const addMs = openMs + 2 * HOUR_MS;
      const closeMs = openMs + 5 * HOUR_MS;
      martFills.push(
        {
          timeMs: openMs,
          tid: String(tid++),
          oid: String(tid + 100),
          twapId: null,
          coin: 'BTC',
          marketType: 'perp',
          dex: '',
          side: 'B',
          dir: 'Open Long',
          px: 100_000,
          sz: 0.5,
          notionalUsd: 50_000,
          startPosition: 0,
          closedPnl: 0,
          fee: 22.5,
          feeToken: 'USDC',
          crossed: true,
          isSelfLiquidation: false,
          hash: `0xm_open_${i}`,
        },
        {
          timeMs: addMs,
          tid: String(tid++),
          oid: String(tid + 200),
          twapId: null,
          coin: 'BTC',
          marketType: 'perp',
          dex: '',
          side: 'B',
          dir: 'Open Long',
          px: 97_500, // u_add = -2.5% <= -1.5% 触发同口径马丁判定
          sz: 0.5,
          notionalUsd: 48_750,
          startPosition: 0.5,
          closedPnl: 0,
          fee: 22,
          feeToken: 'USDC',
          crossed: true,
          isSelfLiquidation: false,
          hash: `0xm_add_${i}`,
        },
        {
          timeMs: closeMs,
          tid: String(tid++),
          oid: String(tid + 300),
          twapId: null,
          coin: 'BTC',
          marketType: 'perp',
          dex: '',
          side: 'A',
          dir: 'Close Long',
          px: 99_500,
          sz: 1.0,
          notionalUsd: 99_500,
          startPosition: 1.0,
          closedPnl: 750,
          fee: 44,
          feeToken: 'USDC',
          crossed: true,
          isSelfLiquidation: false,
          hash: `0xm_close_${i}`,
        },
      );
    }
    const martRes = evaluateKoiCandidateV2(makeBaselineInput({ fills: martFills }));
    assert.equal(martRes.antiCheatStatus, 'rejected_floating_loss');
    assert.ok(martRes.rejectReasons.some((r) => r.startsWith('C3_martingale_add_ratio')));
    assert.equal(martRes.martingaleAddRatio, 1);
  });

  it('检测器 D：覆盖率 < 85% 禁入 A/S 级、小单赚大单亏 min(E_eq, E_ntl) 拦截、休眠拦截', () => {
    // 1) 小单赚大单亏：12 笔 $10k 各赚 +80 bps，2 笔 $500k 各亏 -60 bps
    // E_eq 为正，但 E_ntl 严重为负 -> min(E_eq, E_ntl) < 0 必被淘汰！
    const notionals = Array.from({ length: 14 }, (_, i) => (i >= 12 ? 500_000 : 10_000));
    const grossList = Array.from({ length: 14 }, (_, i) => (i >= 12 ? -60 : 80));
    const smallWinBigLoss = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({ notionalList: notionals, grossBpsList: grossList }),
      }),
    );
    assert.ok(smallWinBigLoss.avgGrossEqBps > 0, '等权毛利应为正');
    assert.ok(smallWinBigLoss.avgGrossNtlBps < 0, '名义加权毛利应为负');
    assert.ok(smallWinBigLoss.netCopyExpectancy15sRawBps < 0, '保守净期望取下界必须为负');
    assert.equal(smallWinBigLoss.tier, 'eliminated');

    // 2) 本地 K 线覆盖率仅 71.4%（< 85%）：不得进 S/A 级，最高压至 B 级
    const partialCovFills = [
      ...makeCleanSwingFills({ count: 10, coin: 'BTC', grossBpsList: Array(10).fill(90) }),
      ...makeCleanSwingFills({ count: 4, coin: 'UNLISTED_X', basePx: 5, grossBpsList: Array(4).fill(110) }),
    ];
    const partialCovRes = evaluateKoiCandidateV2(makeBaselineInput({ fills: partialCovFills }));
    assert.ok(partialCovRes.candleCoverageRatio < 0.85 && partialCovRes.candleCoverageRatio >= 0.5);
    assert.notEqual(partialCovRes.tier, 'S');
    assert.notEqual(partialCovRes.tier, 'A');

    // 3) 休眠超 7 天拦截为 rejected_inactive
    const dormantFills = makeCleanSwingFills({}).map((f) => ({
      ...f,
      timeMs: f.timeMs - 15 * DAY_MS,
    }));
    const dormantRes = evaluateKoiCandidateV2(makeBaselineInput({ fills: dormantFills }));
    assert.equal(dormantRes.antiCheatStatus, 'rejected_inactive');
    assert.equal(dormantRes.tier, 'eliminated');
  });
});

describe('锦鲤雷达 V2：零前视 asOfMs 未来投毒不变性与 Promotion Gate', () => {
  it('未来投毒测试：篡改 >= asOfMs 的成交、K 线、持仓快照与账本，输出 100% 逐字节不变', () => {
    const baseInput = makeBaselineInput();
    const cleanRes = evaluateKoiCandidateV2(baseInput);

    // 在 asOfMs 之后注入极端毒数据（100x 价格暴跌 K 线、自身强平未来成交、-$99M 未来快照、未来强平账本）
    const poisonedCandles: PitCandle[] = [
      ...baseInput.candles1hByCoin.BTC!,
      {
        openMs: AS_OF_MS,
        closeMs: AS_OF_MS + HOUR_MS,
        open: 100_000,
        high: 500_000,
        low: 100,
        close: 100,
      },
    ];
    const poisonedFills: PitFillV2[] = [
      ...baseInput.fills,
      {
        timeMs: AS_OF_MS, // 边界等于 asOfMs 必须被严格排除
        tid: '999999',
        oid: '999999',
        twapId: null,
        coin: 'BTC',
        marketType: 'perp',
        dex: '',
        side: 'A',
        dir: 'Close Long',
        px: 100,
        sz: 10,
        notionalUsd: 1000,
        startPosition: 10,
        closedPnl: -999_000,
        fee: -500,
        feeToken: 'USDC',
        crossed: false,
        isSelfLiquidation: true,
        hash: '0xpoison',
      },
    ];
    const poisonedSnapshots: PitPositionSnapshot[] = [
      ...baseInput.positionSnapshots,
      makeSnapshot({
        snapshotTimeMs: AS_OF_MS + 1,
        accountValue: 1,
        spotUsdcUsd: 0,
        effectiveAccountValue: 1,
        totalUnrealizedPnl: -99_000_000,
        spotPerpHedgeRatio: 1.0,
      }),
    ];
    const poisonedLedgers: TraderLedgerUpdate[] = [
      {
        eventTimeMs: AS_OF_MS + 1000,
        hash: '0xpoison_liq',
        deltaType: 'liquidation',
        token: 'USDC',
        amount: 0,
        usdcValue: 0,
        fee: 0,
        rawDeltaJson: '{"type":"liquidation"}',
      },
    ];

    const poisonedRes = evaluateKoiCandidateV2({
      ...baseInput,
      fills: poisonedFills,
      ledgerUpdates: poisonedLedgers,
      positionSnapshots: poisonedSnapshots,
      candles1hByCoin: { ...baseInput.candles1hByCoin, BTC: poisonedCandles },
    });

    assert.deepEqual(poisonedRes, cleanRes, '未来数据投毒后 V2 评估结果必须 100% 逐字节一致');
  });

  it('确定性 PIT 6 枚举风格分类器准确区分单币专精、趋势波段、反转回归、多币轮动与样本不足', () => {
    const coins = ['BTC', 'ETH', 'SOL', 'HYPE', 'SMALLALT', 'xyz:NVDA'];
    const basePxMap: Record<string, number> = {
      BTC: 100_000,
      ETH: 3_000,
      SOL: 120,
      HYPE: 30,
      SMALLALT: 10,
      'xyz:NVDA': 150,
    };
    // 构造恒定中枢 K 线（barRangePct 足够窄且 close 围绕 basePx 对称），确保开仓价与 EMA20 重合，精准命中 multi_asset_rotator
    const flatCandles: Record<string, PitCandle[]> = {};
    for (const coin of coins) {
      const p0 = basePxMap[coin]!;
      flatCandles[coin] = Array.from({ length: 2400 }, (_, i) => {
        const openMs = AS_OF_MS - 100 * DAY_MS + i * HOUR_MS;
        return {
          openMs,
          closeMs: openMs + HOUR_MS,
          open: p0,
          high: p0 * 1.003,
          low: p0 * 0.997,
          close: p0,
        };
      });
    }
    const base = makeBaselineInput({ candles1hByCoin: flatCandles });
    const multiFills = coins.flatMap((coin) =>
      makeCleanSwingFills({
        count: 2,
        coin,
        marketType: coin.includes(':') ? 'hip3_perp' : 'perp',
        basePx: basePxMap[coin]!,
      }),
    );
    const multiRes = evaluateKoiCandidateV2({
      ...base,
      fills: multiFills,
      candles1hByCoin: flatCandles,
    });
    assert.equal(multiRes.styleTag, 'multi_asset_rotator');
    assert.equal(multiRes.styleDiagnostics.distinctCoins, 6);
    assert.ok(multiRes.styleDiagnostics.coinHhi <= 0.35);

    // 上升趋势下 2 币顺势长持仓（hold = 4h >= 120m）应精准归类为 trend_swing
    const upCandles: Record<string, PitCandle[]> = {
      BTC: makeHourlyCandles(AS_OF_MS - 100 * DAY_MS, 2400, 100_000, 0.0002, 0.003),
      ETH: makeHourlyCandles(AS_OF_MS - 100 * DAY_MS, 2400, 3_000, 0.0002, 0.003),
    };
    const btcLatestClose = upCandles.BTC![upCandles.BTC!.length - 1]!.close;
    const ethLatestClose = upCandles.ETH![upCandles.ETH!.length - 1]!.close;
    const trendFills = [
      ...makeCleanSwingFills({ count: 6, coin: 'BTC', basePx: btcLatestClose, holdHours: 6 }),
      ...makeCleanSwingFills({ count: 6, coin: 'ETH', basePx: ethLatestClose, holdHours: 6 }),
    ];
    const trendRes = evaluateKoiCandidateV2({
      ...base,
      fills: trendFills,
      candles1hByCoin: upCandles,
    });
    assert.equal(trendRes.styleTag, 'trend_swing');

    const emptyStyle = classifyKoiStylePit({
      completeRoundTrips: [],
      candles1hByCoin: flatCandles,
      asOfMs: AS_OF_MS,
    });
    assert.equal(emptyStyle.styleTag, 'unknown');
  });

  it('Promotion Gate：达标分支提交 pending_approval，不达标分支归档 rejected 并输出详细原因', () => {
    const passed = evaluateRulesetPromotionGate({
      rulesetVersion: 'v2.1.0-candidate',
      newCandidateSamples: 86,
      oosRoundTripCount: 120,
      oosQualifiedKoiCount: 6,
      leakageAuditPassed: true,
      candidate: {
        oosNetCopyExpectancyAllIn15sBps: 14.5,
        oosSharpe: 1.45,
        oosMaxDrawdown: 0.14,
        oosBlowupRate: 0.02,
        pValueVsRandom: 0.012,
      },
      activeBaseline: {
        oosNetCopyExpectancyAllIn15sBps: 9.2,
        oosSharpe: 1.1,
        oosMaxDrawdown: 0.16,
      },
      leaderboardBaseline: {
        oosNetCopyExpectancyAllIn15sBps: -8.4,
        oosSharpe: -0.35,
        oosMaxDrawdown: 0.42,
      },
    });
    assert.equal(passed.approvedForSubmission, true);
    assert.equal(passed.decision, 'pending_approval');
    assert.equal(passed.targetDbStatus, 'validation');
    assert.equal(passed.reasons.length, 0);

    const rejected = evaluateRulesetPromotionGate({
      rulesetVersion: 'v2.1.0-overfit',
      newCandidateSamples: 12, // 样本量不足
      oosRoundTripCount: 25, // 轮次不足
      oosQualifiedKoiCount: 2,
      leakageAuditPassed: false, // 前视审计未通过
      candidate: {
        oosNetCopyExpectancyAllIn15sBps: -1.5, // 全摩擦 OOS 转负
        oosSharpe: 0.2,
        oosMaxDrawdown: 0.31, // 回撤超标
        oosBlowupRate: 0.18, // 踩雷率超标
        pValueVsRandom: 0.22,
      },
      activeBaseline: {
        oosNetCopyExpectancyAllIn15sBps: 9.2,
        oosSharpe: 1.1,
        oosMaxDrawdown: 0.16,
      },
      leaderboardBaseline: {
        oosNetCopyExpectancyAllIn15sBps: -8.4,
        oosSharpe: -0.35,
        oosMaxDrawdown: 0.38, // 降幅 < 30%
      },
    });
    assert.equal(rejected.approvedForSubmission, false);
    assert.equal(rejected.decision, 'rejected');
    assert.equal(rejected.targetDbStatus, 'archived');
    assert.ok(rejected.reasons.some((r) => r.includes('min_new_candidate_samples')));
    assert.ok(rejected.reasons.some((r) => r.includes('leakage_audit_passed')));
    assert.ok(rejected.reasons.some((r) => r.includes('oos_expectancy_positive')));
    assert.ok(rejected.reasons.some((r) => r.includes('oos_drawdown_reduction_vs_leaderboard')));
    assert.ok(rejected.reasons.some((r) => r.includes('oos_blowup_rate')));
    assert.doesNotThrow(() => RulesetPromotionGateResultSchema.parse(passed));
    assert.doesNotThrow(() => RulesetPromotionGateResultSchema.parse(rejected));
  });

  it('WhaleDtoSchema 向后兼容透出 V2 反作弊标签、净期望与完整轮次，且支持 trades_slice_funnel 来源', () => {
    const dto = toWhaleDto(
      {
        address: ADDR_GOOD,
        source: 'trades_slice_funnel',
        status: 'candidate',
        tier: 'A',
        style_tag: 'single_asset_specialist',
        score: 71.2,
        pnl_90d_usdc: '119815.190000',
        win_rate: 0.62,
        retention_rate_60s: 0.58,
        max_drawdown: 0.1534,
        avg_leverage: 3.0,
        model_version: 'v0.0.1-baseline',
        ruleset_version: 'v2.0.0-baseline',
        copyability_score: 71.2,
        anti_cheat_status: 'passed',
        demotion_reason: null,
        metrics_snapshot: {
          tradesPerDay: 4.5,
          freqLabel: '低频波段',
          profitFactor: 1.85,
          payoffRatio: 1.42,
          closedTradeCount: 21,
          completeRoundTrips: 21,
          lastTradeTimeMs: AS_OF_MS - DAY_MS,
          recentTrades7d: 5,
          rejectReasons: [],
          softWarnings: ['moderate_averaging_down(25.0%,-2.4pts)'],
          netCopyExpectancy15sRawBps: 52.98,
          netCopyExpectancy15sAllInBps: 42.98,
          netCopyExpectancy30sRawBps: 51.45,
          netCopyExpectancy30sAllInBps: 41.45,
          mtmMaxDrawdown: 0.1534,
          candleCoverageRatio: 1.0,
        },
        updated_at: new Date(AS_OF_MS).toISOString(),
      },
      undefined,
      AS_OF_MS,
    );
    const parsed = WhaleDtoSchema.parse(dto);
    assert.equal(parsed.source, 'trades_slice_funnel');
    assert.equal(parsed.rulesetVersion, 'v2.0.0-baseline');
    assert.equal(parsed.antiCheatStatus, 'passed');
    assert.equal(parsed.completeRoundTrips, 21);
    assert.equal(parsed.netCopyExpectancy15sAllInBps, 42.98);
    assert.equal(parsed.candleCoverageRatio, 1.0);
    assert.ok(KoiFilterRulesetDtoSchema.safeParse({
      rulesetVersion: 'v2.0.0-baseline',
      name: 'baseline',
      description: 'desc',
      status: 'active',
      preFilterConfig: {},
      antiCheatThresholds: {},
      copyabilityWeights: {},
      styleClassifierConfig: {},
      oosValidationSummary: null,
      parentVersion: null,
      createdByRoundId: null,
      activatedAt: new Date(AS_OF_MS).toISOString(),
      createdAt: new Date(AS_OF_MS).toISOString(),
      updatedAt: new Date(AS_OF_MS).toISOString(),
    }).success);
  });
});

describe('锦鲤雷达 V2.2 (Phase 4 Walk-Forward 精修候选)：防漏杀/防误杀护栏与零前视投毒', () => {
  it('封杀短跨度暴冲新号与高频磨损号，并收紧 B 级含 Builder Fee 净期望 >= 0', () => {
    // 1) 仅 8 天跨度内连刷 12 轮盈利的暴冲新号：v2.0.0 误放，v2.2.0 必须命中 D1_short_history_span 拦截
    const burstFills: PitFillV2[] = [];
    let tid = 7000;
    for (let i = 0; i < 12; i += 1) {
      const openMs = Math.floor(AS_OF_MS - (8.2 - i * 0.65) * DAY_MS);
      const closeMs = openMs + 3 * HOUR_MS;
      const basePx = 100_000;
      const closePx = basePx * 1.012;
      burstFills.push(
        {
          timeMs: openMs,
          tid: String(tid++),
          oid: String(tid + 100),
          twapId: null,
          coin: 'BTC',
          marketType: 'perp',
          dex: '',
          side: 'B',
          dir: 'Open Long',
          px: basePx,
          sz: 0.5,
          notionalUsd: 50_000,
          startPosition: 0,
          closedPnl: 0,
          fee: 22.5,
          feeToken: 'USDC',
          crossed: true,
          isSelfLiquidation: false,
          hash: `0xburst_o_${i}`,
        },
        {
          timeMs: closeMs,
          tid: String(tid++),
          oid: String(tid + 200),
          twapId: null,
          coin: 'BTC',
          marketType: 'perp',
          dex: '',
          side: 'A',
          dir: 'Close Long',
          px: closePx,
          sz: 0.5,
          notionalUsd: closePx * 0.5,
          startPosition: 0.5,
          closedPnl: (closePx - basePx) * 0.5,
          fee: 22.5,
          feeToken: 'USDC',
          crossed: true,
          isSelfLiquidation: false,
          hash: `0xburst_c_${i}`,
        },
      );
    }
    const burstV20 = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: burstFills, windowDays: 42, ruleset: DEFAULT_KOI_RULESET_V2_BASELINE }),
    );
    const burstV22 = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: burstFills, windowDays: 42, ruleset: KOI_RULESET_V2_2_0_CANDIDATE }),
    );
    assert.equal(burstV20.passedAntiCheat, true, '基线未设跨度门槛会放行短跨度新号');
    assert.equal(burstV22.passedAntiCheat, false, 'v2.2.0 必须拦截短跨度暴冲新号');
    assert.ok(burstV22.rejectReasons.some((r) => r.startsWith('D1_short_history_span')));

    // 2) B 级微利边缘户：raw15s > 0 但 all-in 15s < 0，v2.2.0 必须淘汰
    const thinEdge = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: makeCleanSwingFills({ count: 14, coin: 'BTC', grossBpsList: Array(14).fill(21) }),
        ruleset: KOI_RULESET_V2_2_0_CANDIDATE,
      }),
    );
    assert.ok(thinEdge.netCopyExpectancy15sRawBps > 0 && thinEdge.netCopyExpectancy15sAllInBps < 0);
    assert.equal(thinEdge.tier, 'eliminated');
    assert.ok(
      thinEdge.tierRejectReasons.some((r) =>
        r.startsWith('net_copy_expectancy_15s_all_in_below_b_floor'),
      ),
    );
  });

  it('趋势肥尾 D2 护栏精准释放高盈亏比波段大师，且严拒无 Ex-Top1 正盈利的假运气暴击', () => {
    // 9 轮长持仓（hold=10h >= 6h）：1 笔大趋势 +320bps（$160k）、2 笔中等盈利 +220bps（$60k）、6 笔轻仓小亏 -45bps（$25k）
    // Top1 占比约 66.0% (> 45% 但 <= 72%)，PF > 2.0，扣除 Top1 后其余 8 轮含费净盈利 > 0，0 马丁
    const notionals = [25_000, 25_000, 160_000, 60_000, 60_000, 25_000, 25_000, 25_000, 25_000];
    const grossList = [-45, -45, 320, 220, 220, -45, -45, -45, -45];
    const fatTailFills = makeCleanSwingFills({
      count: 9,
      coin: 'BTC',
      holdHours: 10,
      notionalList: notionals,
      grossBpsList: grossList,
    });
    const baseRes = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: fatTailFills, windowDays: 42, ruleset: DEFAULT_KOI_RULESET_V2_BASELINE }),
    );
    const v22Res = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: fatTailFills, windowDays: 42, ruleset: KOI_RULESET_V2_2_0_CANDIDATE }),
    );
    assert.ok(baseRes.rejectReasons.some((r) => r.startsWith('D2_top1_lucky_hit')));
    assert.equal(v22Res.passedAntiCheat, true, `真趋势肥尾大师应获释放，实际 ${v22Res.rejectReasons.join(', ')}`);
    assert.ok(v22Res.tier !== 'eliminated', `应入围可跟单池，实际 tier=${v22Res.tier}, score=${v22Res.copyabilityScore}`);

    // 反例：假运气暴击（短线持仓 2h < 6h），v2.2.0 必须继续严厉拦截
    const luckyFakeFills = makeCleanSwingFills({
      count: 9,
      coin: 'BTC',
      holdHours: 2,
      notionalList: notionals,
      grossBpsList: grossList,
    });
    const fakeRes = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: luckyFakeFills, windowDays: 42, ruleset: KOI_RULESET_V2_2_0_CANDIDATE }),
    );
    assert.equal(fakeRes.passedAntiCheat, false);
    assert.ok(fakeRes.rejectReasons.some((r) => r.startsWith('D2_top1_lucky_hit')));
  });

  it('低频大波段休眠自适应（12d）与大样本等权 Ex-Top1 护栏精准防误杀，且不放松中频休眠与负期望红线', () => {
    // 1) 持仓 36h 的超低频波段锦鲤，距今 9 天空仓等待机会：v2.0.0 误判休眠，v2.2.0 精准放行
    const lowFreqSwingFills = makeCleanSwingFills({
      count: 10,
      coin: 'BTC',
      holdHours: 36,
      grossBpsList: Array(10).fill(110),
    }).map((f) => ({ ...f, timeMs: f.timeMs - 8.5 * DAY_MS }));
    const lfBase = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: lowFreqSwingFills, windowDays: 70, ruleset: DEFAULT_KOI_RULESET_V2_BASELINE }),
    );
    const lfV22 = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: lowFreqSwingFills, windowDays: 70, ruleset: KOI_RULESET_V2_2_0_CANDIDATE }),
    );
    assert.equal(lfBase.antiCheatStatus, 'rejected_inactive');
    assert.equal(lfV22.passedAntiCheat, true, `24h+ 低频大波段 9 天静默不应误判休眠: ${lfV22.rejectReasons.join(', ')}`);

    // 对照：中频 4h 持仓 9 天无交易仍必须判定休眠！
    const midFreqIdleFills = makeCleanSwingFills({
      count: 10,
      coin: 'BTC',
      holdHours: 4,
      grossBpsList: Array(10).fill(110),
    }).map((f) => ({ ...f, timeMs: f.timeMs - 8.5 * DAY_MS }));
    const mfV22 = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: midFreqIdleFills, windowDays: 70, ruleset: KOI_RULESET_V2_2_0_CANDIDATE }),
    );
    assert.equal(mfV22.antiCheatStatus, 'rejected_inactive');

    // 2) 大样本 (22 轮)：Top1 占比 ~28% <= 35%，1 笔大单亏损拉负名义美元 exTop1Raw，但总体 all15 > 0 且剔除 Top1 等权正期望
    const notionals22 = Array.from({ length: 22 }, (_, i) => (i === 0 ? 150_000 : i === 1 ? 150_000 : 25_000));
    const gross22 = Array.from({ length: 22 }, (_, i) => (i === 0 ? 220 : i === 1 ? -530 : 170));
    const largeSampleFills = makeCleanSwingFills({
      count: 22,
      coin: 'BTC',
      holdHours: 8,
      notionalList: notionals22,
      grossBpsList: gross22,
    });
    const lsV20 = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: largeSampleFills, windowDays: 70, ruleset: DEFAULT_KOI_RULESET_V2_BASELINE }),
    );
    const lsV22 = evaluateKoiCandidateV2(
      makeBaselineInput({ fills: largeSampleFills, windowDays: 70, ruleset: KOI_RULESET_V2_2_0_CANDIDATE }),
    );
    assert.ok(
      lsV20.exTop1NetCopyPnlRawUsdc <= 0 && lsV20.netCopyExpectancy15sAllInBps > 0,
      `预期 exTop1Raw<=0 且 all15>0，实际 ex1=${lsV20.exTop1NetCopyPnlRawUsdc}, all15=${lsV20.netCopyExpectancy15sAllInBps}`,
    );
    assert.ok(lsV20.rejectReasons.some((r) => r.startsWith('D2_ex_top1_net_non_positive')));
    assert.equal(lsV22.passedAntiCheat, true, `大样本分散稳健等权正期望应放行: ${lsV22.rejectReasons.join(', ')}`);
    assert.ok(lsV22.softWarnings.some((w) => w.startsWith('ex_top1_usd_neg_but_eq_positive')));
  });

  it('多仓位未平仓浮亏加权修复（useWeightedOpenMtmLoss）：避免 6 个正常轻亏持仓被裸相加成 >30% 回撤误杀', () => {
    const baseFills = makeCleanSwingFills({ count: 14, coin: 'BTC', holdHours: 4 });
    const btcCandles = makeBaselineInput().candles1hByCoin.BTC!;
    const latestClose = btcCandles[btcCandles.length - 1]!.close;
    // 6 个不同标的同时开仓且各轻亏 6%（若裸相加 = 36% > 30% 硬红线；按名义加权均值仅 6%）
    const multiCoins = ['BTC', 'ETH', 'SOL', 'HYPE', 'SMALLALT', 'xyz:NVDA'];
    const openFills: PitFillV2[] = multiCoins.map((coin, idx) => {
      const entryPx = latestClose / 0.94;
      return {
        timeMs: AS_OF_MS - (idx + 1) * HOUR_MS,
        tid: String(90_000 + idx),
        oid: String(95_000 + idx),
        twapId: null,
        coin,
        marketType: coin.includes(':') ? 'hip3_perp' : 'perp',
        dex: coin.includes(':') ? 'xyz' : '',
        side: 'B',
        dir: 'Open Long',
        px: entryPx,
        sz: 20_000 / entryPx,
        notionalUsd: 20_000,
        startPosition: 0,
        closedPnl: 0,
        fee: 9,
        feeToken: 'USDC',
        crossed: true,
        isSelfLiquidation: false,
        hash: `0xopen_multi_${idx}`,
      };
    });
    const flatCandlesByCoin: Record<string, PitCandle[]> = {};
    for (const coin of multiCoins) {
      flatCandlesByCoin[coin] = btcCandles;
    }
    const rawMtm = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: [...baseFills, ...openFills],
        positionSnapshots: [],
        candles1hByCoin: flatCandlesByCoin,
        ruleset: DEFAULT_KOI_RULESET_V2_BASELINE,
      }),
    );
    const weightedMtm = evaluateKoiCandidateV2(
      makeBaselineInput({
        fills: [...baseFills, ...openFills],
        positionSnapshots: [],
        candles1hByCoin: flatCandlesByCoin,
        ruleset: KOI_RULESET_V2_2_0_CANDIDATE,
      }),
    );
    assert.ok(rawMtm.mtmMaxDrawdown > 0.3, `基线裸相加应 >30%，实际 ${rawMtm.mtmMaxDrawdown}`);
    assert.ok(
      weightedMtm.mtmMaxDrawdown < 0.12,
      `加权修复后应 <12%，实际 ${weightedMtm.mtmMaxDrawdown}`,
    );
  });

  it('v2.1.0 与 v2.2.0 零前视 asOfMs 未来投毒测试：篡改 >= asOfMs 全部未来数据输出 100% 逐字节不变', () => {
    for (const ruleset of [KOI_RULESET_V2_1_0_CANDIDATE, KOI_RULESET_V2_2_0_CANDIDATE]) {
      const baseInput = makeBaselineInput({ ruleset, windowDays: 42 });
      const cleanRes = evaluateKoiCandidateV2(baseInput);
      const poisonedCandles: PitCandle[] = [
        ...baseInput.candles1hByCoin.BTC!,
        { openMs: AS_OF_MS, closeMs: AS_OF_MS + HOUR_MS, open: 100_000, high: 999_999, low: 1, close: 1 },
      ];
      const poisonedFills: PitFillV2[] = [
        ...baseInput.fills,
        {
          timeMs: AS_OF_MS,
          tid: '888888',
          oid: '888888',
          twapId: null,
          coin: 'BTC',
          marketType: 'perp',
          dex: '',
          side: 'A',
          dir: 'Close Long',
          px: 1,
          sz: 99,
          notionalUsd: 99,
          startPosition: 99,
          closedPnl: -999_999,
          fee: -99,
          feeToken: 'USDC',
          crossed: false,
          isSelfLiquidation: true,
          hash: '0xpoison_v22',
        },
      ];
      const poisonedRes = evaluateKoiCandidateV2({
        ...baseInput,
        fills: poisonedFills,
        candles1hByCoin: { ...baseInput.candles1hByCoin, BTC: poisonedCandles },
      });
      assert.deepEqual(
        poisonedRes,
        cleanRes,
        `${ruleset.rulesetVersion} 未来数据投毒后评估结果必须 100% 逐字节不变`,
      );
    }
  });
});
