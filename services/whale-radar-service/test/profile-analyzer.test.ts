import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UserFillsResponse } from '@nktkas/hyperliquid/api/info';
import { analyzeWhaleTradingProfile, classifyKoiRiskProfile } from '../src/profile-analyzer.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const END_MS = Date.UTC(2026, 11, 19, 0, 0, 0);
const START_MS = END_MS - 30 * DAY_MS;

function makeFill(overrides: Partial<UserFillsResponse[number]> & { time: number; tid: number }): UserFillsResponse[number] {
  return {
    coin: 'BTC',
    px: '100000',
    sz: '0.1',
    side: 'B',
    startPosition: '0',
    dir: 'Open Long',
    closedPnl: '0',
    hash: '0x0',
    oid: overrides.tid,
    crossed: true,
    fee: '0',
    feeToken: 'USDC',
    ...overrides,
  };
}

describe('whale-radar profile-analyzer 交易画像计算', () => {
  it('正确聚合 5s 碎单并计算胜率、综合盈亏比、单笔平均盈亏比', () => {
    const fills: UserFillsResponse = [
      // 跳过 @ 现货
      makeFill({ coin: '@1', time: START_MS + 1000, tid: 1, closedPnl: '999' }),
      // 2 笔碎单聚合成 1 次平仓盈利：+100 + 200 = +300
      makeFill({ coin: 'ETH', side: 'A', time: START_MS + 10 * DAY_MS, tid: 2, closedPnl: '100' }),
      makeFill({ coin: 'ETH', side: 'A', time: START_MS + 10 * DAY_MS + 2000, tid: 3, closedPnl: '200' }),
      // 1 次平仓盈利：+100
      makeFill({ coin: 'BTC', side: 'A', time: START_MS + 12 * DAY_MS, tid: 4, closedPnl: '100' }),
      // 1 次平仓亏损：-200
      makeFill({ coin: 'BTC', side: 'B', time: START_MS + 15 * DAY_MS, tid: 5, closedPnl: '-200' }),
      // 1 次开仓（closedPnl = 0）
      makeFill({ coin: 'SOL', side: 'B', time: START_MS + 16 * DAY_MS, tid: 6, closedPnl: '0' }),
    ];

    const p = analyzeWhaleTradingProfile(fills, {
      windowStartMs: START_MS,
      windowEndMs: END_MS,
    });

    assert.equal(p.closedTradeCount, 3);
    assert.equal(p.sampleFillCount, 5);
    assert.equal(p.winRate, 0.6667);
    assert.equal(p.profitFactor, 2); // (300 + 100) / 200
    assert.equal(p.payoffRatio, 1); // avgWin(200) / avgLoss(200)
    assert.equal(p.freqLabel, '超低频波段');
    assert.ok(p.tradesPerDay > 0 && p.tradesPerDay < 1);
    assert.equal(p.lastTradeTimeMs, START_MS + 16 * DAY_MS);
    assert.equal(p.recentTrades7d, 0);
  });

  it('全胜无亏样本不输出假 ∞，标记 noLossSample=true 并返回 null 盈亏比', () => {
    const fills: UserFillsResponse = [
      makeFill({ coin: 'BTC', side: 'A', time: END_MS - 2 * DAY_MS, tid: 1, closedPnl: '50' }),
      makeFill({ coin: 'BTC', side: 'A', time: END_MS - 1 * DAY_MS, tid: 2, closedPnl: '80' }),
    ];
    const p = analyzeWhaleTradingProfile(fills, {
      windowStartMs: START_MS,
      windowEndMs: END_MS,
    });
    assert.equal(p.winRate, 1);
    assert.equal(p.noLossSample, true);
    assert.equal(p.profitFactor, null);
    assert.equal(p.payoffRatio, null);
    assert.equal(p.freqLabel, '低频波段');
    assert.equal(p.lastTradeTimeMs, END_MS - 1 * DAY_MS);
    assert.equal(p.recentTrades7d, 2);
  });

  it('1 小时内同币同方向分批止盈归并为 1 笔有效平仓样本，避免拆单虚增胜率样本', () => {
    const base = END_MS - 2 * DAY_MS;
    const fills: UserFillsResponse = [
      makeFill({ coin: 'SOL', side: 'B', time: base - 3600_000, tid: 1, closedPnl: '0' }),
      // 同一波空单分 3 次慢速止盈（每次间隔 15 分钟）
      makeFill({ coin: 'SOL', side: 'A', time: base, tid: 2, closedPnl: '100' }),
      makeFill({ coin: 'SOL', side: 'A', time: base + 15 * 60_000, tid: 3, closedPnl: '150' }),
      makeFill({ coin: 'SOL', side: 'A', time: base + 30 * 60_000, tid: 4, closedPnl: '200' }),
    ];
    const p = analyzeWhaleTradingProfile(fills, {
      windowStartMs: START_MS,
      windowEndMs: END_MS,
    });
    assert.equal(p.closedTradeCount, 1);
    assert.equal(p.noLossSample, true);
    assert.equal(p.profitFactor, null);
    assert.equal(classifyKoiRiskProfile({ avgLeverage: 2, maxDrawdown: 0.05, tradesPerDay: 2 }).riskProfile, 'conservative');
    assert.equal(classifyKoiRiskProfile({ avgLeverage: 4, maxDrawdown: 0.08, tradesPerDay: 6 }).riskProfile, 'balanced');
    assert.equal(classifyKoiRiskProfile({ avgLeverage: 12, maxDrawdown: 0.25, tradesPerDay: 25 }).riskProfile, 'aggressive');
  });

  it('无永续成交时 lastTradeTimeMs 为 null 且 recentTrades7d 为 0', () => {
    const fills: UserFillsResponse = [
      makeFill({ coin: '@10', time: END_MS - 1000, tid: 1, closedPnl: '10' }),
    ];
    const p = analyzeWhaleTradingProfile(fills, {
      windowStartMs: START_MS,
      windowEndMs: END_MS,
    });
    assert.equal(p.lastTradeTimeMs, null);
    assert.equal(p.recentTrades7d, 0);
    assert.equal(p.tradesPerDay, 0);
  });

  it('满 2000 笔样本按首尾跨度计算高频频率，并合并 recentFills 修正最近成交与近 7 天笔数', () => {
    // 模拟 20 天前 2 小时内成交 2000 笔（触发单页 2000 上限）
    const oldBase = START_MS + 5 * DAY_MS;
    const fills: UserFillsResponse = Array.from({ length: 2000 }, (_, i) =>
      makeFill({
        coin: i % 2 === 0 ? 'BTC' : 'ETH',
        time: oldBase + i * 3600,
        tid: i + 1,
        closedPnl: i % 3 === 0 ? '10' : '-5',
      }),
    );
    // 补充最新成交（含 1 笔与 fills 重复 tid + 2 笔近 7 天内新操作）
    const recentFills: UserFillsResponse = [
      fills[1999]!,
      makeFill({ coin: 'SOL', side: 'B', time: END_MS - 3 * 3600_000, tid: 9001, closedPnl: '0' }),
      makeFill({ coin: 'SOL', side: 'B', time: END_MS - 3 * 3600_000 + 2000, tid: 9002, closedPnl: '0' }),
      makeFill({ coin: 'SOL', side: 'A', time: END_MS - 1 * 3600_000, tid: 9003, closedPnl: '120' }),
    ];
    const p = analyzeWhaleTradingProfile(fills, {
      windowStartMs: START_MS,
      windowEndMs: END_MS,
      recentFills,
    });
    assert.equal(p.hit2kCap, true);
    assert.equal(p.freqLabel, '高频交易');
    assert.ok(p.tradesPerDay > 1000, `预期高频次/天 > 1000，实际 ${p.tradesPerDay}`);
    assert.equal(p.lastTradeTimeMs, END_MS - 1 * 3600_000);
    // tid 9001/9002 间隔 2s 同币同向聚为 1 次操作，加上 tid 9003 共 2 笔
    assert.equal(p.recentTrades7d, 2);
  });
});
