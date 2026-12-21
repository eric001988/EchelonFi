import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ensureTradersCoverage,
  planTraderCoverage,
  type ClickHouseLike,
  type HlRestClient,
  type PgPoolLike,
  type SyncWatermarkRow,
} from '../src/exports.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 21, 3, 0, 0);

function wm(partial: Partial<SyncWatermarkRow>): SyncWatermarkRow {
  return {
    task_type: 'hl_trader_fills',
    network: 'mainnet',
    scope_key: '0x1111111111111111111111111111111111111111',
    last_synced_time_ms: NOW - DAY,
    earliest_covered_time_ms: NOW - 60 * DAY,
    last_cursor: null,
    status: 'ok',
    consecutive_failures: 0,
    records_synced_total: 100,
    last_error: null,
    meta_json: {},
    created_at_ms: NOW - 5 * DAY,
    last_run_finished_at_ms: NOW - 2 * 60 * 1000,
    ...partial,
  };
}

describe('按需补齐本地数据：覆盖判定与入库', () => {
  it('无水位线 → 完整回溯，回溯天数覆盖到 fromMs', () => {
    const p = planTraderCoverage({ watermark: null, fromMs: NOW - 120 * DAY, toMs: NOW, nowMs: NOW });
    assert.equal(p.action, 'full_backfill');
    assert.equal(p.totalDays, 121);
  });

  it('覆盖起点晚于 fromMs → 完整回溯，且最多 365 天', () => {
    const p = planTraderCoverage({
      watermark: wm({ meta_json: { coverageStartMs: NOW - 90 * DAY } }),
      fromMs: NOW - 500 * DAY,
      toMs: NOW,
      nowMs: NOW,
    });
    assert.equal(p.action, 'full_backfill');
    assert.equal(p.totalDays, 365);
  });

  it('覆盖足够且刚同步过 → 命中本地；无 coverageStartMs 时按创建时间回推 90 天', () => {
    const p = planTraderCoverage({ watermark: wm({}), fromMs: NOW - 80 * DAY, toMs: NOW, nowMs: NOW });
    assert.equal(p.action, 'local_hit');
    assert.equal(p.coverageStartMs, NOW - 95 * DAY);
  });

  it('覆盖足够但窗口贴近当前且同步已陈旧 → 增量追平；历史窗口不追平', () => {
    const stale = wm({ meta_json: { coverageStartMs: NOW - 120 * DAY }, last_run_finished_at_ms: NOW - 2 * 60 * 60 * 1000 });
    assert.equal(planTraderCoverage({ watermark: stale, fromMs: NOW - 100 * DAY, toMs: NOW, nowMs: NOW }).action, 'incremental');
    assert.equal(
      planTraderCoverage({ watermark: stale, fromMs: NOW - 100 * DAY, toMs: NOW - 30 * DAY, nowMs: NOW }).action,
      'local_hit',
    );
  });

  it('ensureTradersCoverage：本地命中不请求 HL；单地址失败不影响其他地址', async () => {
    const hitAddr = '0x1111111111111111111111111111111111111111';
    const badAddr = '0x2222222222222222222222222222222222222222';
    const pg: PgPoolLike = {
      query: async (sql: string, values?: unknown[]) => {
        if (sql.includes('FROM data_center.sync_watermarks')) {
          if (values?.[2] === hitAddr) {
            return {
              rows: [
                {
                  ...wm({ meta_json: { coverageStartMs: NOW - 200 * DAY } }),
                  created_at: new Date(NOW - 5 * DAY),
                  last_run_finished_at: new Date(NOW - 60 * 1000),
                },
              ],
            } as never;
          }
          return { rows: [] } as never;
        }
        return { rows: [] } as never;
      },
    } as PgPoolLike;
    let hlCalls = 0;
    const hlClient = {
      getUserFillsByTime: async () => {
        hlCalls += 1;
        throw new Error('HL 429');
      },
      getUserNonFundingLedgerUpdates: async () => [],
      getUserFunding: async () => [],
    } as unknown as HlRestClient;
    const ch: ClickHouseLike = { insert: async () => undefined } as unknown as ClickHouseLike;

    const res = await ensureTradersCoverage({
      hlClient,
      ch,
      pg,
      network: 'mainnet',
      addresses: [hitAddr, badAddr],
      fromMs: NOW - 120 * DAY,
      toMs: NOW,
      nowMs: NOW,
      onLog: () => undefined,
    });
    const hit = res.find((r) => r.address === hitAddr)!;
    const bad = res.find((r) => r.address === badAddr)!;
    assert.equal(hit.status, 'local_hit');
    assert.equal(bad.status, 'failed');
    assert.ok(hlCalls >= 1);
  });
});
