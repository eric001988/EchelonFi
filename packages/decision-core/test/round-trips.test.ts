import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyBehaviorIntent,
  computeRoundTripMtM,
  HOUR_MS,
  reconstructRoundTrips,
  type PitCandle,
  type RoundTripFillInput,
} from '../src/index.js';

const BASE_MS = Date.UTC(2026, 2, 15, 10, 0, 0);
const MIN_MS = 60_000;

describe('round-trips 统一完整持仓轮次重构纯函数', () => {
  it('严格过滤 spot 现货与 @ 开头标的，保留 perp 与 hip3_perp', () => {
    const fills: RoundTripFillInput[] = [
      {
        timeMs: BASE_MS,
        tid: 1,
        coin: '@272',
        marketType: 'spot',
        side: 'B',
        dir: 'Buy',
        px: 1.2,
        sz: 1000,
        startPosition: 0,
        closedPnl: 0,
      },
      {
        timeMs: BASE_MS + 1000,
        tid: 2,
        coin: 'HYPE',
        marketType: 'spot',
        side: 'A',
        dir: 'Sell',
        px: 20,
        sz: 50,
        startPosition: 50,
        closedPnl: 100,
      },
      {
        timeMs: BASE_MS + 2000,
        tid: 3,
        coin: 'PURR',
        side: 'B',
        dir: 'Buy', // 缺 marketType 但为现货 dir
        px: 0.3,
        sz: 100,
        startPosition: 0,
        closedPnl: 0,
      },
      {
        timeMs: BASE_MS + 3000,
        tid: 4,
        coin: 'xyz:AMD',
        marketType: 'hip3_perp',
        side: 'B',
        dir: 'Open Long',
        px: 150,
        sz: 10,
        startPosition: 0,
        closedPnl: 0,
        fee: -0.25, // 保留负返佣
        crossed: false,
      },
      {
        timeMs: BASE_MS + HOUR_MS,
        tid: 5,
        coin: 'xyz:AMD',
        marketType: 'hip3_perp',
        side: 'A',
        dir: 'Close Long',
        px: 165,
        sz: 10,
        startPosition: 10,
        closedPnl: 150,
        fee: 0.74,
        crossed: true,
      },
    ];

    const rts = reconstructRoundTrips(fills);
    assert.equal(rts.length, 1);
    const rt = rts[0]!;
    assert.equal(rt.coin, 'xyz:AMD');
    assert.equal(rt.marketType, 'hip3_perp');
    assert.equal(rt.closed, true);
    assert.equal(rt.isPreExistingPosition, false);
    assert.equal(rt.realizedPnlUsdc, 150);
    assert.ok(Math.abs(rt.totalFeeUsdc - 0.49) < 1e-9, '负手续费返佣应精确保留并参与加总');
  });

  it('精准隔离窗口前存量仓位：存量平仓绝不误判为反向开仓，存量反手原子拆分为存量平仓+全新反向开仓', () => {
    const fills: RoundTripFillInput[] = [
      // 币种 A：存量多仓直接平仓（绝不误判为新开空仓！）
      {
        timeMs: BASE_MS,
        tid: 10,
        coin: 'BTC',
        marketType: 'perp',
        side: 'A',
        dir: 'Close Long',
        px: 90_000,
        sz: 2,
        startPosition: 2,
        closedPnl: 4_000,
        fee: 81,
      },
      // 币种 B：存量多仓先同向加仓，再直接反手做空
      {
        timeMs: BASE_MS + MIN_MS,
        tid: 11,
        coin: 'ETH',
        marketType: 'perp',
        side: 'B',
        dir: 'Open Long',
        px: 3_000,
        sz: 5,
        startPosition: 10, // 窗口前已有 +10 ETH
        closedPnl: 0,
        fee: 6.75,
      },
      {
        timeMs: BASE_MS + 10 * MIN_MS,
        tid: 12,
        coin: 'ETH',
        marketType: 'perp',
        side: 'A',
        dir: 'Long > Short',
        px: 2_900,
        sz: 20, // 平掉 15 多仓 + 反向开 5 空仓
        startPosition: 15,
        closedPnl: -1_500,
        fee: 26,
      },
      {
        timeMs: BASE_MS + 70 * MIN_MS,
        tid: 13,
        coin: 'ETH',
        marketType: 'perp',
        side: 'B',
        dir: 'Close Short',
        px: 2_800,
        sz: 5,
        startPosition: -5,
        closedPnl: 500,
        fee: 6.3,
      },
    ];

    const rts = reconstructRoundTrips(fills);
    assert.equal(rts.length, 3);

    // 1. BTC 存量多仓平仓
    const btcPre = rts.find((r) => r.coin === 'BTC')!;
    assert.equal(btcPre.direction, 'long', '存量多仓平仓不得误判为空头');
    assert.equal(btcPre.isPreExistingPosition, true);
    assert.equal(btcPre.openedBeforeWindow, true);
    assert.equal(btcPre.closed, true);
    assert.equal(btcPre.avgEntryPx, null, '存量仓位不得虚构均价');
    assert.equal(btcPre.realizedPnlUsdc, 4_000);

    // 2. ETH 存量多仓（含同向加仓标记 unknown_preexisting，不计入马丁）
    const ethPre = rts.find((r) => r.coin === 'ETH' && r.isPreExistingPosition)!;
    assert.equal(ethPre.direction, 'long');
    assert.equal(ethPre.closed, true);
    assert.equal(ethPre.avgEntryPx, null);
    assert.equal(ethPre.addCount, 0);
    assert.equal(ethPre.martingaleAddCount, 0);
    assert.equal(ethPre.logicalEvents[0]?.intentType, 'unknown_preexisting');
    assert.equal(ethPre.realizedPnlUsdc, -1_500);

    // 3. ETH 反手后的全新非存量空仓
    const ethFlip = rts.find((r) => r.coin === 'ETH' && !r.isPreExistingPosition)!;
    assert.equal(ethFlip.direction, 'short');
    assert.equal(ethFlip.entryIntent, 'flip_entry');
    assert.equal(ethFlip.closed, true);
    assert.equal(ethFlip.avgEntryPx, 2_900);
    assert.equal(ethFlip.peakAbsSz, 5);
    assert.equal(ethFlip.realizedPnlUsdc, 500);
    // 反手平仓比例 alpha = 15/20 = 0.75，新开空腿分摊 0.25 * 26 = 6.5，加上平仓费 6.3 = 12.8
    assert.ok(Math.abs(ethFlip.totalFeeUsdc - 12.8) < 1e-9);
  });

  it('逻辑加仓/减仓去碎单合并：同 oid、同非空 twapId、固定 5s 非链式窗口（绝不链式滚动吞并）', () => {
    const fills: RoundTripFillInput[] = [
      // 首开 t=0, oid=100
      {
        timeMs: BASE_MS,
        tid: 1,
        oid: 100,
        coin: 'SOL',
        side: 'B',
        px: 100,
        sz: 10,
        startPosition: 0,
        closedPnl: 0,
      },
      // t=+2s 不同 oid 但在首开固定 5s 窗口内 -> 合并入首开，不计为独立加仓
      {
        timeMs: BASE_MS + 2_000,
        tid: 2,
        oid: 101,
        coin: 'SOL',
        side: 'B',
        px: 100,
        sz: 5,
        startPosition: 10,
        closedPnl: 0,
      },
      // t=+4s 不同 oid 仍在首开 [0, 5s] 内 -> 合并入首开
      {
        timeMs: BASE_MS + 4_000,
        tid: 3,
        oid: 102,
        coin: 'SOL',
        side: 'B',
        px: 100,
        sz: 5,
        startPosition: 15,
        closedPnl: 0,
      },
      // t=+6s 距上笔仅 2s，但距逻辑首笔 0 已 > 5s（固定非链式窗口！）且 oid=103 不同 -> 必须计为第 1 次独立加仓！
      {
        timeMs: BASE_MS + 6_000,
        tid: 4,
        oid: 103,
        coin: 'SOL',
        side: 'B',
        px: 102,
        sz: 10,
        startPosition: 20,
        closedPnl: 0,
      },
      // t=+20s 同 oid=103 续成交 -> 合并入第 1 次加仓，不递增 addCount
      {
        timeMs: BASE_MS + 20_000,
        tid: 5,
        oid: 103,
        coin: 'SOL',
        side: 'B',
        px: 102,
        sz: 10,
        startPosition: 30,
        closedPnl: 0,
      },
      // t=+60s 新 TWAP 加仓 (twapId=888) -> 第 2 次独立加仓
      {
        timeMs: BASE_MS + 60_000,
        tid: 6,
        oid: 201,
        twapId: 888,
        coin: 'SOL',
        side: 'B',
        px: 104,
        sz: 5,
        startPosition: 40,
        closedPnl: 0,
      },
      // t=+180s 同 twapId=888 跨 2 分钟分片 -> 合并入第 2 次加仓，不递增 addCount
      {
        timeMs: BASE_MS + 180_000,
        tid: 7,
        oid: 202,
        twapId: 888,
        coin: 'SOL',
        side: 'B',
        px: 104,
        sz: 5,
        startPosition: 45,
        closedPnl: 0,
      },
      // t=+300s 分 2 笔 3s 内碎单减仓 -> 合并为 1 次逻辑减仓，保持 avgEntryPx 不变且不切分轮次
      {
        timeMs: BASE_MS + 300_000,
        tid: 8,
        oid: 0,
        coin: 'SOL',
        side: 'A',
        px: 110,
        sz: 10,
        startPosition: 50,
        closedPnl: 80,
      },
      {
        timeMs: BASE_MS + 303_000,
        tid: 9,
        oid: 0,
        coin: 'SOL',
        side: 'A',
        px: 110,
        sz: 10,
        startPosition: 40,
        closedPnl: 80,
      },
      // t=+320s 再次独立减仓（oid=0 不会误合并且超过 5s）-> 第 2 次逻辑减仓
      {
        timeMs: BASE_MS + 320_000,
        tid: 10,
        oid: 0,
        coin: 'SOL',
        side: 'A',
        px: 112,
        sz: 10,
        startPosition: 30,
        closedPnl: 100,
      },
      // t=+400s 全部平仓
      {
        timeMs: BASE_MS + 400_000,
        tid: 11,
        oid: 305,
        coin: 'SOL',
        side: 'A',
        px: 115,
        sz: 20,
        startPosition: 20,
        closedPnl: 260,
      },
    ];

    const rts = reconstructRoundTrips(fills);
    assert.equal(rts.length, 1, '多次部分减仓不得拆分为多个 Round-Trip');
    const rt = rts[0]!;
    assert.equal(rt.addCount, 2);
    assert.equal(rt.reduceCount, 2);
    assert.equal(rt.closed, true);
    assert.equal(rt.realizedPnlUsdc, 520);
    // 加权平均入场价 = (20*100 + 20*102 + 10*104) / 50 = 5080 / 50 = 101.6
    assert.ok(Math.abs((rt.avgEntryPx ?? 0) - 101.6) < 1e-9);
    // 验证减仓阶段子区间 avgEntryPx 保持 101.6 不变
    const reduceSeg = rt.segments.find((s) => s.startMs === BASE_MS + 320_000);
    assert.equal(reduceSeg?.qty, 20);
    assert.ok(Math.abs((reduceSeg?.avgEntryPx ?? 0) - 101.6) < 1e-9);
  });

  it('7 枚举 intentType 完备互斥分区 + 马丁加仓（浮亏/ATR双路径）与深跌倍投检测', () => {
    // 直接校验 7 枚举独立纯函数覆盖
    assert.equal(classifyBehaviorIntent({ action: 'open' }), 'initial_open');
    assert.equal(classifyBehaviorIntent({ action: 'flip' }), 'flip_entry');
    assert.equal(
      classifyBehaviorIntent({ action: 'add', isPreExistingPosition: true, avgEntryPx: null }),
      'unknown_preexisting',
    );
    assert.equal(
      classifyBehaviorIntent({ action: 'add', avgEntryPx: 100, unrealizedPnlPct: 0.006, msSinceOpen: MIN_MS }),
      'winning_pyramid_add',
    );
    assert.equal(
      classifyBehaviorIntent({ action: 'add', avgEntryPx: 100, unrealizedPnlPct: -0.005, msSinceOpen: HOUR_MS }),
      'breakeven_scale_add',
    );
    assert.equal(
      classifyBehaviorIntent({ action: 'add', avgEntryPx: 100, unrealizedPnlPct: -0.005, msSinceOpen: 3 * HOUR_MS }),
      'flat_reentry_add',
    );
    assert.equal(
      classifyBehaviorIntent({ action: 'add', avgEntryPx: 100, unrealizedPnlPct: -0.015, msSinceOpen: MIN_MS }),
      'losing_martingale_add',
    );
    assert.equal(
      classifyBehaviorIntent({
        action: 'add',
        avgEntryPx: 100,
        unrealizedPnlPct: -0.009,
        adverseMoveAtr1h: 0.9,
        msSinceOpen: MIN_MS,
      }),
      'losing_martingale_add',
    );

    // 端到端轮次中依次触发全部非存量加仓意图 + 深跌倍投（含拆单累加触发）
    const fills: RoundTripFillInput[] = [
      // 首开 $1000 (10 @ 100)
      { timeMs: BASE_MS, tid: 1, oid: 1, coin: 'ARB', side: 'B', px: 100, sz: 10, startPosition: 0, closedPnl: 0 },
      // +10m: 浮盈 +1.0% -> winning_pyramid_add (avg 变 ~100.333)
      { timeMs: BASE_MS + 10 * MIN_MS, tid: 2, oid: 2, coin: 'ARB', side: 'B', px: 101, sz: 5, startPosition: 10, closedPnl: 0 },
      // +30m (<=2h): 价格 100 (相对 100.333 为 -0.33%，ATR 偏离 0.33 < 0.8) -> breakeven_scale_add
      { timeMs: BASE_MS + 30 * MIN_MS, tid: 3, oid: 3, coin: 'ARB', side: 'B', px: 100, sz: 5, startPosition: 15, closedPnl: 0 },
      // +3h (>2h): 价格 100 (相对 ~100.25 为 -0.25%) -> flat_reentry_add
      { timeMs: BASE_MS + 3 * HOUR_MS, tid: 4, oid: 4, coin: 'ARB', side: 'B', px: 100, sz: 5, startPosition: 20, closedPnl: 0 },
      // +4h: 价格 99.2 (相对 100.2 仅 -1.0%，但 atr1hPct=0.01 -> adverseMoveAtr1h=1.0 >= 0.8) -> losing_martingale_add (ATR 触发)
      { timeMs: BASE_MS + 4 * HOUR_MS, tid: 5, oid: 5, coin: 'ARB', side: 'B', px: 99.2, sz: 5, startPosition: 25, closedPnl: 0 },
      // +5h: 深跌至 95.0 (相对 ~100.03 浮亏 -5.0% <= -3%)，同 oid=6 拆 2 笔合计名义 $760 >= 前次 $496 * 1.2 -> 深跌倍投马丁！
      { timeMs: BASE_MS + 5 * HOUR_MS, tid: 6, oid: 6, coin: 'ARB', side: 'B', px: 95, sz: 4, startPosition: 30, closedPnl: 0 },
      { timeMs: BASE_MS + 5 * HOUR_MS + 8_000, tid: 7, oid: 6, coin: 'ARB', side: 'B', px: 95, sz: 4, startPosition: 34, closedPnl: 0 },
    ];

    const rts = reconstructRoundTrips(fills, {
      atr1hPctAt: () => 0.01,
    });
    assert.equal(rts.length, 1);
    const rt = rts[0]!;
    assert.equal(rt.closed, false);
    assert.equal(rt.addCount, 5);
    assert.equal(rt.martingaleAddCount, 2);
    assert.equal(rt.deepEscalationMartingale, true);
    assert.deepEqual(
      rt.logicalEvents.map((e) => e.intentType),
      [
        'initial_open',
        'winning_pyramid_add',
        'breakeven_scale_add',
        'flat_reentry_add',
        'losing_martingale_add',
        'losing_martingale_add',
      ],
    );
    assert.equal(rt.logicalEvents[5]?.isDeepEscalationMartingale, true);
  });

  it('零前视分段 Fill-Implied MtM MAE/MFE：绝不用终态均价倒算前半段，绝不扫入场 K 线与未来 K 线', () => {
    // 场景 A：分段均价验证（$100 开多 1 -> 第一段低点 $95 -> $120 加仓 1 使均价变 $110 -> 第二段低点 $115 -> $125 平仓）
    const fillsA: RoundTripFillInput[] = [
      { timeMs: BASE_MS, tid: 1, oid: 1, coin: 'BTC', side: 'B', px: 100, sz: 1, startPosition: 0, closedPnl: 0 },
      { timeMs: BASE_MS + HOUR_MS, tid: 2, oid: 2, coin: 'BTC', side: 'B', px: 120, sz: 1, startPosition: 1, closedPnl: 0 },
      { timeMs: BASE_MS + 2 * HOUR_MS, tid: 3, oid: 3, coin: 'BTC', side: 'A', px: 125, sz: 2, startPosition: 2, closedPnl: 30 },
    ];
    const candlesA: PitCandle[] = [
      // 第一段 [10:00, 11:00) K 线：low=95 -> 相对当时均价 100 的真实 MAE 严格为 5%（绝非相对终态均价 110 的 13.64%！）
      { openMs: BASE_MS, closeMs: BASE_MS + HOUR_MS, open: 100, high: 105, low: 95, close: 104 },
      // 第二段 [11:00, 12:00) K 线：low=115 > 110 -> MAE=0%，high=126.5 -> MFE=(126.5-110)/110 = 15%
      { openMs: BASE_MS + HOUR_MS, closeMs: BASE_MS + 2 * HOUR_MS, open: 120, high: 126.5, low: 115, close: 125 },
    ];

    const [rtA] = reconstructRoundTrips(fillsA, { candlesByCoin: { BTC: candlesA } });
    assert.ok(rtA?.mtm);
    assert.equal(rtA.segments.length, 2);
    assert.equal(rtA.segments[0]?.avgEntryPx, 100);
    assert.equal(rtA.segments[1]?.avgEntryPx, 110);
    assert.ok(Math.abs((rtA.mtm.segments[0]?.maePct ?? 0) - 0.05) < 1e-9);
    assert.ok(Math.abs((rtA.mtm.segments[1]?.maePct ?? 0) - 0) < 1e-9);
    assert.ok(Math.abs((rtA.mtm.maePct ?? 0) - 0.05) < 1e-9, '总 MAE 必须为 5%，绝不能用终态均价倒算为 13.64%');
    assert.ok(Math.abs((rtA.mtm.mfePct ?? 0) - 0.15) < 1e-9);

    // 场景 B：绝不扫入场所在 K 线、绝不扫超过 asOfMs 的未收盘/未来 K 线（投毒不变性）
    const entryAt = BASE_MS + 30 * MIN_MS; // 10:30 入场做空 1 @ 100
    const asOfMs = BASE_MS + 2 * HOUR_MS + 30 * MIN_MS; // 12:30 评估时刻
    const fillsB: RoundTripFillInput[] = [
      { timeMs: entryAt, tid: 10, oid: 10, coin: 'ETH', side: 'A', px: 100, sz: 1, startPosition: 0, closedPnl: 0 },
      // 未来平仓（>= asOfMs），在 asOfMs 评估时必须被过滤
      { timeMs: asOfMs + MIN_MS, tid: 11, oid: 11, coin: 'ETH', side: 'B', px: 50, sz: 1, startPosition: -1, closedPnl: 50 },
    ];
    const cleanCandlesB: PitCandle[] = [
      // 入场所在 1h K 线 [10:00, 11:00)：故意塞入极端高点 999（发生在入场前），必须被严格排除！
      { openMs: BASE_MS, closeMs: BASE_MS + HOUR_MS, open: 100, high: 999, low: 98, close: 100 },
      // 唯一合法已收盘完整 1h K 线 [11:00, 12:00)：空头 high=104 (MAE 4%), low=90 (MFE 10%)
      { openMs: BASE_MS + HOUR_MS, closeMs: BASE_MS + 2 * HOUR_MS, open: 100, high: 104, low: 90, close: 92 },
    ];
    const poisonedCandlesB: PitCandle[] = [
      ...cleanCandlesB,
      // 跨越 asOfMs (12:30) 的进行中 K 线 [12:00, 13:00)：塞极端高点 9999，必须被严格排除！
      { openMs: BASE_MS + 2 * HOUR_MS, closeMs: BASE_MS + 3 * HOUR_MS, open: 92, high: 9999, low: 1, close: 5000 },
    ];

    const cleanRts = reconstructRoundTrips(fillsB, { asOfMs, candlesByCoin: { ETH: cleanCandlesB } });
    const poisonedRts = reconstructRoundTrips(fillsB, { asOfMs, candlesByCoin: { ETH: poisonedCandlesB } });
    assert.deepEqual(poisonedRts, cleanRts, '未来未收盘 K 线与未来成交被极端篡改时结果必须逐字节一致');

    const rtB = cleanRts[0]!;
    assert.equal(rtB.closed, false);
    assert.equal(rtB.mtm?.scannedCandleCount, 1, '只允许扫描 [11:00, 12:00) 这一根合法已收盘 K 线');
    assert.ok(Math.abs((rtB.mtm?.maePct ?? 0) - 0.04) < 1e-9);
    assert.ok(Math.abs((rtB.mtm?.mfePct ?? 0) - 0.1) < 1e-9);

    // 独立调用 computeRoundTripMtM 应与内嵌结果一致
    const directMtm = computeRoundTripMtM(rtB, poisonedCandlesB, { asOfMs });
    assert.deepEqual(directMtm, rtB.mtm);
  });

  it('保留 Hyperliquid 原生混合大小写币名（kPEPE / xyz:SoftBank）并精准匹配 candlesByCoin 计算 MtM', () => {
    const fills: RoundTripFillInput[] = [
      {
        timeMs: BASE_MS,
        tid: 1,
        oid: 1,
        coin: 'kPEPE',
        marketType: 'perp',
        side: 'B',
        px: 0.01,
        sz: 100_000,
        startPosition: 0,
        closedPnl: 0,
      },
      {
        timeMs: BASE_MS + 2 * HOUR_MS,
        tid: 2,
        oid: 2,
        coin: 'kPEPE',
        marketType: 'perp',
        side: 'A',
        px: 0.011,
        sz: 100_000,
        startPosition: 100_000,
        closedPnl: 100,
      },
      {
        timeMs: BASE_MS,
        tid: 3,
        oid: 3,
        coin: 'xyz:SoftBank',
        marketType: 'hip3_perp',
        side: 'B',
        px: 50,
        sz: 10,
        startPosition: 0,
        closedPnl: 0,
      },
      {
        timeMs: BASE_MS + 2 * HOUR_MS,
        tid: 4,
        oid: 4,
        coin: 'xyz:SoftBank',
        marketType: 'hip3_perp',
        side: 'A',
        px: 55,
        sz: 10,
        startPosition: 10,
        closedPnl: 50,
      },
    ];
    const kPepeCandles: PitCandle[] = [
      { openMs: BASE_MS, closeMs: BASE_MS + HOUR_MS, open: 0.01, high: 0.0115, low: 0.0095, close: 0.0105 },
    ];
    const sbCandles: PitCandle[] = [
      { openMs: BASE_MS, closeMs: BASE_MS + HOUR_MS, open: 50, high: 56, low: 48, close: 52 },
    ];

    const rts = reconstructRoundTrips(fills, {
      candlesByCoin: {
        kPEPE: kPepeCandles,
        'xyz:SoftBank': sbCandles,
      },
    });
    assert.equal(rts.length, 2);

    const kPepeRt = rts.find((r) => r.coin === 'kPEPE');
    assert.ok(kPepeRt, 'kPEPE 必须保留原生大小写，不得被改写为 KPEPE');
    assert.ok(kPepeRt.mtm !== null, 'candlesByCoin: { kPEPE } 必须精确命中并产出 MtM');
    assert.ok(Math.abs((kPepeRt.mtm.maePct ?? 0) - 0.05) < 1e-9);
    assert.ok(Math.abs((kPepeRt.mtm.mfePct ?? 0) - 0.15) < 1e-9);

    const sbRt = rts.find((r) => r.coin === 'xyz:SoftBank');
    assert.ok(sbRt, 'xyz:SoftBank 必须保留原生大小写');
    assert.ok(sbRt.mtm !== null);
    assert.ok(Math.abs((sbRt.mtm.maePct ?? 0) - 0.04) < 1e-9);

    // 大小写不敏感兜底：即使 candlesByCoin 传大写 KPEPE 也能命中
    const rtsFallback = reconstructRoundTrips(fills.slice(0, 2), {
      candlesByCoin: { KPEPE: kPepeCandles },
    });
    assert.equal(rtsFallback[0]?.coin, 'kPEPE');
    assert.ok(rtsFallback[0]?.mtm !== null);
  });
});
