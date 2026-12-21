import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Pool } from 'pg';
import { WhaleDtoSchema, WhaleListQuerySchema } from '@echelonfi/contracts';
import { loadWhaleActivityRules } from '../src/config.js';
import {
  capTierByActivity,
  classifyKoiRiskProfile,
  DAY_MS,
  DEFAULT_ACTIVITY_RULES,
  evaluateWhaleActivity,
} from '../src/profile-analyzer.js';
import { toWhaleDto, WhaleRadarRepository } from '../src/repository.js';
import { scoreLeaderboardRow } from '../src/routes.js';

const NOW_MS = Date.UTC(2026, 11, 19, 12, 0, 0);

describe('锦鲤活跃度判定与休眠分级压制', () => {
  it('默认规则：近 7 天内有成交、近 7 天 ≥ 20 笔且平仓 ≥ 5 笔判定为活跃', () => {
    const res = evaluateWhaleActivity(
      {
        profiled: true,
        lastTradeTimeMs: NOW_MS - 3 * DAY_MS,
        closedTradeCount: 5,
        tradesPerDay: 0.1,
        recentTrades7d: 25,
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.deepEqual(res, { isActive: true, inactiveReason: null });
  });

  it('默认规则：近 7 天交易不足 20 笔判定为不活跃，满 20 笔放行', () => {
    const low7d = evaluateWhaleActivity(
      {
        profiled: true,
        lastTradeTimeMs: NOW_MS - 1 * DAY_MS,
        closedTradeCount: 18,
        tradesPerDay: 3.0,
        recentTrades7d: 19,
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.equal(low7d.isActive, false);
    assert.equal(low7d.inactiveReason, '近 7 天仅 19 笔（需 ≥ 20 笔）');

    const ok7d = evaluateWhaleActivity(
      {
        profiled: true,
        lastTradeTimeMs: NOW_MS - 7 * DAY_MS, // 恰好 7 天边界
        closedTradeCount: 2,
        tradesPerDay: 0.2,
        recentTrades7d: 20,
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.deepEqual(ok7d, { isActive: true, inactiveReason: null });
  });

  it('超过 7 天未交易判定为休眠并给出明确天数原因', () => {
    const res12d = evaluateWhaleActivity(
      {
        profiled: true,
        lastTradeTimeMs: NOW_MS - 12 * DAY_MS - 3600_000,
        closedTradeCount: 20,
        tradesPerDay: 2.5,
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.equal(res12d.isActive, false);
    assert.equal(res12d.inactiveReason, '已 12 天未交易');

    const res7d2h = evaluateWhaleActivity(
      {
        profiled: true,
        lastTradeTimeMs: NOW_MS - 7 * DAY_MS - 2 * 3600_000,
        closedTradeCount: 20,
        tradesPerDay: 2.5,
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.equal(res7d2h.isActive, false);
    assert.equal(res7d2h.inactiveReason, '已超 7 天未交易');
  });

  it('近 30 天无成交或样本过低均判定为休眠', () => {
    const noTrade = evaluateWhaleActivity(
      {
        profiled: true,
        lastTradeTimeMs: null,
        closedTradeCount: 0,
        tradesPerDay: 0,
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.equal(noTrade.isActive, false);
    assert.equal(noTrade.inactiveReason, '近 30 天无成交');

    const lowSample = evaluateWhaleActivity(
      {
        profiled: true,
        lastTradeTimeMs: NOW_MS - 2 * DAY_MS,
        closedTradeCount: 2,
        tradesPerDay: 0.1,
        recentTrades7d: 20,
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.equal(lowSample.isActive, false);
    assert.equal(lowSample.inactiveReason, '30 天仅 2 笔平仓');
  });

  it('环境变量可覆盖活跃度阈值配置', () => {
    const backup = {
      days: process.env.WHALE_ACTIVE_MAX_IDLE_DAYS,
      closed: process.env.WHALE_ACTIVE_MIN_CLOSED_TRADES,
      tpd: process.env.WHALE_ACTIVE_MIN_TRADES_PER_DAY,
      r7d: process.env.WHALE_ACTIVE_MIN_RECENT_TRADES_7D,
    };
    try {
      process.env.WHALE_ACTIVE_MAX_IDLE_DAYS = '3';
      process.env.WHALE_ACTIVE_MIN_CLOSED_TRADES = '10';
      process.env.WHALE_ACTIVE_MIN_TRADES_PER_DAY = '0.5';
      process.env.WHALE_ACTIVE_MIN_RECENT_TRADES_7D = '30';
      const rules = loadWhaleActivityRules();
      assert.deepEqual(rules, {
        maxIdleDays: 3,
        minClosedTrades: 10,
        minTradesPerDay: 0.5,
        minRecentTrades7d: 30,
      });
    } finally {
      if (backup.days === undefined) delete process.env.WHALE_ACTIVE_MAX_IDLE_DAYS;
      else process.env.WHALE_ACTIVE_MAX_IDLE_DAYS = backup.days;
      if (backup.closed === undefined) delete process.env.WHALE_ACTIVE_MIN_CLOSED_TRADES;
      else process.env.WHALE_ACTIVE_MIN_CLOSED_TRADES = backup.closed;
      if (backup.tpd === undefined) delete process.env.WHALE_ACTIVE_MIN_TRADES_PER_DAY;
      else process.env.WHALE_ACTIVE_MIN_TRADES_PER_DAY = backup.tpd;
      if (backup.r7d === undefined) delete process.env.WHALE_ACTIVE_MIN_RECENT_TRADES_7D;
      else process.env.WHALE_ACTIVE_MIN_RECENT_TRADES_7D = backup.r7d;
    }
  });

  it('休眠账号 tier 不得为 S/A，且淘汰级不被误升', () => {
    assert.equal(capTierByActivity('S', false), 'B');
    assert.equal(capTierByActivity('A', false), 'B');
    assert.equal(capTierByActivity('B', false), 'B');
    assert.equal(capTierByActivity('eliminated', false), 'eliminated');
    assert.equal(capTierByActivity('S', true), 'S');

    const lbRow = {
      ethAddress: '0x1111111111111111111111111111111111111111' as `0x${string}`,
      displayName: 'top',
      accountValue: 5_000_000,
      windowPerformances: { month: { pnl: 2_000_000, roi: 1.2, vlm: 100_000_000 } },
    };
    assert.equal(scoreLeaderboardRow(lbRow, true).tier, 'S');
    assert.equal(scoreLeaderboardRow(lbRow, false).tier, 'B');
  });

  it('toWhaleDto 对自然过期的 S 级锦鲤实时压制为休眠 B 级并符合契约 Schema', () => {
    const dto = toWhaleDto(
      {
        address: '0x1111111111111111111111111111111111111111',
        source: 'leaderboard',
        status: 'candidate',
        tier: 'S',
        style_tag: 'high_roi_alpha',
        score: 92,
        pnl_90d_usdc: '500000.000000',
        win_rate: 0.72,
        retention_rate_60s: null,
        max_drawdown: 0.08,
        avg_leverage: 4.5,
        model_version: 'v0.0.1-baseline',
        demotion_reason: null,
        metrics_snapshot: {
          tradesPerDay: 1.5,
          closedTradeCount: 18,
          profitFactor: 2.6,
          payoffRatio: 1.8,
          freqLabel: '低频波段',
          lastTradeTimeMs: NOW_MS - 10 * DAY_MS,
          recentTrades7d: 0,
        },
        updated_at: new Date(NOW_MS).toISOString(),
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );

    assert.equal(dto.isActive, false);
    assert.equal(dto.tier, 'B');
    assert.equal(dto.inactiveReason, '已 10 天未交易');
    assert.equal(dto.recentTrades7d, 0);
    assert.equal(dto.lastTradeTimeMs, NOW_MS - 10 * DAY_MS);
    assert.doesNotThrow(() => WhaleDtoSchema.parse(dto));
  });

  it('WhaleListQuerySchema 正确解析 includeInactive 参数', () => {
    assert.equal(WhaleListQuerySchema.parse({}).includeInactive, undefined);
    assert.equal(WhaleListQuerySchema.parse({ includeInactive: 'true' }).includeInactive, true);
    assert.equal(WhaleListQuerySchema.parse({ includeInactive: 'false' }).includeInactive, false);
    assert.equal(WhaleListQuerySchema.parse({ includeInactive: '1' }).includeInactive, true);
    assert.equal(WhaleListQuerySchema.parse({ includeInactive: true }).includeInactive, true);
  });

  it('toWhaleDto 自动清洗存量 99.9 假 ∞ 并计算风险风格标签', () => {
    const baseRow = {
      address: '0x2222222222222222222222222222222222222222',
      source: 'leaderboard' as const,
      status: 'candidate' as const,
      tier: 'S' as const,
      style_tag: 'high_roi_alpha',
      score: 90,
      pnl_90d_usdc: '100000.000000',
      win_rate: 1.0,
      retention_rate_60s: null,
      max_drawdown: 0.0,
      avg_leverage: 1.0,
      model_version: 'v0.0.1-baseline',
      demotion_reason: null,
      updated_at: new Date(NOW_MS).toISOString(),
    };

    const washed = toWhaleDto(
      {
        ...baseRow,
        metrics_snapshot: {
          tradesPerDay: 6.6,
          closedTradeCount: 86,
          profitFactor: 99.9,
          payoffRatio: 99.9,
          lastTradeTimeMs: NOW_MS - 1 * DAY_MS,
          recentTrades7d: 25,
        },
      },
      DEFAULT_ACTIVITY_RULES,
      NOW_MS,
    );
    assert.equal(washed.profitFactor, null);
    assert.equal(washed.payoffRatio, null);
    assert.equal(washed.noLossSample, true);
    assert.equal(washed.riskProfile, 'balanced');
    assert.doesNotThrow(() => WhaleDtoSchema.parse(washed));

    const aggressive = classifyKoiRiskProfile({
      avgLeverage: 15,
      mtmMaxDrawdown: 0.16,
      tradesPerDay: 12,
    });
    assert.equal(aggressive.riskProfile, 'aggressive');

    const conservative = classifyKoiRiskProfile({
      avgLeverage: 2.0,
      mtmMaxDrawdown: 0.06,
      tradesPerDay: 2.0,
      styleTag: 'trend_swing',
    });
    assert.equal(conservative.riskProfile, 'conservative');
  });

  it('listWhales 默认排除异常淘汰账号，includeEliminated=true 时放行，且 SQL 占位符严格匹配', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('COUNT(*)')) return { rows: [{ total: '0' }] };
        return { rows: [] };
      },
    } as unknown as Pool;

    const repo = new WhaleRadarRepository(mockPool, DEFAULT_ACTIVITY_RULES);
    const cases = [
      { limit: 50, offset: 0 },
      { limit: 50, offset: 0, tier: 'S' as const },
      { limit: 50, offset: 0, includeInactive: true },
      { limit: 50, offset: 0, includeInactive: true, includeEliminated: true, tier: 'B' as const, status: 'candidate' as const },
    ];

    for (const c of cases) {
      queries.length = 0;
      await repo.listWhales(c);
      assert.equal(queries.length, 2);
      for (const q of queries) {
        const placeholders = Array.from(q.sql.matchAll(/\$(\d+)/g)).map((m) => Number(m[1]));
        const maxIdx = placeholders.length > 0 ? Math.max(...placeholders) : 0;
        assert.equal(
          maxIdx,
          q.params.length,
          `SQL 占位符最大编号 ($${maxIdx}) 必须等于绑定参数个数 (${q.params.length})\nSQL: ${q.sql}`,
        );
        if (!c.includeEliminated) {
          assert.match(q.sql, /demotion_reason IS NULL/);
          assert.match(q.sql, /rejected_%/);
        } else {
          assert.doesNotMatch(q.sql, /demotion_reason IS NULL/);
        }
      }
    }
  });
});
