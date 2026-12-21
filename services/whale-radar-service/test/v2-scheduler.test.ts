import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WhaleRadarRepository } from '../src/repository.js';
import type { RadarClickHouseDataSource } from '../src/v2-data-source.js';
import type {
  CandidateSelectionMode,
  KoiRadarV2Repository,
  RescoreQueueStats,
} from '../src/v2-repository.js';
import { RadarV2RescoreScheduler } from '../src/v2-scheduler.js';
import { DEFAULT_KOI_RULESET_V2_BASELINE } from '../src/v2-ruleset.js';

function createMockEnv(initialStats: RescoreQueueStats[]) {
  let statsIdx = 0;
  const modesCalled: Array<CandidateSelectionMode | undefined> = [];
  let legacySyncedCalls = 0;
  let onProjectedCalls = 0;
  let shouldThrowOnce = false;

  const v2Repo = {
    getRescoreQueueStats: async () => {
      const s = initialStats[Math.min(statsIdx, initialStats.length - 1)]!;
      return s;
    },
    getRulesetConfig: async () => DEFAULT_KOI_RULESET_V2_BASELINE,
    loadCoinLiquidityMap: async () => ({}),
    listBackfilledCandidates: async (
      _network: string,
      opts?: { selectionMode?: CandidateSelectionMode },
    ) => {
      modesCalled.push(opts?.selectionMode);
      if (shouldThrowOnce) {
        shouldThrowOnce = false;
        throw new Error('simulated clickhouse timeout');
      }
      if (opts?.selectionMode === 'pending_first') {
        statsIdx += 1;
      }
      return [];
    },
    syncPreFilteredLegacyWhales: async () => {
      legacySyncedCalls += 1;
      return 0;
    },
  } as unknown as KoiRadarV2Repository;

  const legacyRepo = {
    ensureBaselineModel: async () => 'v0.0.1-baseline',
  } as unknown as WhaleRadarRepository;

  const chSource = {
    createMarketDataCache: () => ({ ensureCoinsLoaded: async () => {} }),
  } as unknown as RadarClickHouseDataSource;

  return {
    v2Repo,
    legacyRepo,
    chSource,
    modesCalled,
    getLegacySyncedCalls: () => legacySyncedCalls,
    getOnProjectedCalls: () => onProjectedCalls,
    onProjected: () => {
      onProjectedCalls += 1;
    },
    failNextRescore: () => {
      shouldThrowOnce = true;
    },
  };
}

describe('RadarV2RescoreScheduler 常驻增量结算调度器', () => {
  it('优先消费完两批 pending，清零后自动切入 stale_refresh', async () => {
    const env = createMockEnv([
      { totalBackfilled: 100, pendingCount: 100, evaluatedCount: 0, passedCount: 0, staleCount: 100 },
      { totalBackfilled: 100, pendingCount: 40, evaluatedCount: 60, passedCount: 2, staleCount: 40 },
      { totalBackfilled: 100, pendingCount: 0, evaluatedCount: 100, passedCount: 4, staleCount: 10 },
    ]);

    const scheduler = new RadarV2RescoreScheduler({
      network: 'mainnet',
      batchSize: 60,
      pollIntervalMs: 60_000,
      drainDelayMs: 3_000,
      staleAfterHours: 6,
      concurrency: 2,
      enabled: true,
      chSource: env.chSource,
      v2Repo: env.v2Repo,
      legacyRepo: env.legacyRepo,
      onProjected: env.onProjected,
    });

    try {
      const r1 = await scheduler.runTick();
      assert.equal(r1.mode, 'pending_first');
      assert.equal(r1.nextDelayMs, 3_000);

      const r2 = await scheduler.runTick();
      assert.equal(r2.mode, 'pending_first');
      assert.equal(r2.nextDelayMs, 60_000);

      const r3 = await scheduler.runTick();
      assert.equal(r3.mode, 'stale_refresh');
      assert.equal(r3.nextDelayMs, 60_000);

      assert.deepEqual(env.modesCalled, ['pending_first', 'pending_first', 'stale_refresh']);
      assert.equal(env.getLegacySyncedCalls(), 3);
      assert.equal(scheduler.getStatus().totalRuns, 3);
      assert.equal(scheduler.getStatus().failureCount, 0);
    } finally {
      await scheduler.stop();
    }
  });

  it('防重入锁阻止并发重叠执行', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const env = createMockEnv([
      { totalBackfilled: 10, pendingCount: 10, evaluatedCount: 0, passedCount: 0, staleCount: 10 },
    ]);
    const slowV2Repo = {
      ...env.v2Repo,
      getRescoreQueueStats: async () => {
        await gate;
        return { totalBackfilled: 10, pendingCount: 0, evaluatedCount: 10, passedCount: 0, staleCount: 0 };
      },
    } as unknown as KoiRadarV2Repository;

    const scheduler = new RadarV2RescoreScheduler({
      network: 'mainnet',
      batchSize: 10,
      pollIntervalMs: 60_000,
      drainDelayMs: 3_000,
      staleAfterHours: 6,
      concurrency: 1,
      enabled: true,
      chSource: env.chSource,
      v2Repo: slowV2Repo,
      legacyRepo: env.legacyRepo,
    });

    const first = scheduler.runTick();
    const second = await scheduler.runTick();
    assert.equal(second.skipped, true);
    release();
    await first;
    await scheduler.stop();
  });

  it('单轮异常仅记录错误与失败次数，不崩溃并可在下轮恢复', async () => {
    const env = createMockEnv([
      { totalBackfilled: 5, pendingCount: 5, evaluatedCount: 0, passedCount: 0, staleCount: 5 },
      { totalBackfilled: 5, pendingCount: 0, evaluatedCount: 5, passedCount: 1, staleCount: 0 },
    ]);
    env.failNextRescore();

    const scheduler = new RadarV2RescoreScheduler({
      network: 'mainnet',
      batchSize: 5,
      pollIntervalMs: 60_000,
      drainDelayMs: 3_000,
      staleAfterHours: 6,
      concurrency: 1,
      enabled: true,
      chSource: env.chSource,
      v2Repo: env.v2Repo,
      legacyRepo: env.legacyRepo,
    });

    try {
      await scheduler.runTick();
      const s1 = scheduler.getStatus();
      assert.equal(s1.failureCount, 1);
      assert.match(s1.lastError ?? '', /simulated clickhouse timeout/);

      // 下轮恢复正常
      await scheduler.runTick();
      const s2 = scheduler.getStatus();
      assert.equal(s2.failureCount, 1);
      assert.equal(s2.lastError, null);
    } finally {
      await scheduler.stop();
    }
  });
});
