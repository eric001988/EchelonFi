import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CopyBacktestJobManager,
} from '../src/copy-backtest-jobs.js';
import {
  CopyBacktestCancelledError,
  simulateCopyPreviewAsync,
  type AsyncDecisionResolver,
  type CopyBacktestCandle,
  type CopyBacktestDecisionTrace,
  type CopyBacktestLiveSummary,
  type CopyBacktestOperation,
  type CopyBacktestResponse,
  type RawSimFill,
  type SimulateCopyPreviewAsyncInput,
} from '../src/copy-preview-simulator.js';

const W1 = '0x1111111111111111111111111111111111111111' as const;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 1, 0, 0, 0);

function candles(n: number, startMs: number): CopyBacktestCandle[] {
  return Array.from({ length: n }, (_, i) => {
    const px = 100 * (1 + 0.003 * Math.sin(i / 5));
    return { time: Math.floor((startMs + i * H) / 1000), open: px, high: px * 1.004, low: px * 0.996, close: px, volume: 100 };
  });
}

function fill(timeMs: number, side: 'B' | 'A', tid: number, extra: Partial<RawSimFill> = {}): RawSimFill {
  return { whaleAddress: W1, coin: 'BTC', px: 100, sz: 1, tid, feeUsdc: 0, closedPnl: 0, timeMs, side, ...extra };
}

function makeInput(extra: Partial<SimulateCopyPreviewAsyncInput>): SimulateCopyPreviewAsyncInput {
  const fills: RawSimFill[] = [];
  let tid = 1;
  for (let k = 0; k < 6; k += 1) {
    const open = T0 + (10 + k * 20) * H + 7 * 60_000;
    fills.push(fill(open, 'B', tid++, { startPosition: 0 }));
    fills.push(fill(open + 6 * H, 'A', tid++, { startPosition: 1, closedPnl: 2 }));
  }
  return {
    whaleAddress: W1,
    whaleAddresses: [W1],
    rangePreset: 'custom',
    riskPreference: 'balanced',
    useDecisionModel: true,
    decisionEngine: 'gemini-decision-2',
    requestedStartMs: T0,
    requestedEndMs: T0 + 150 * H,
    rawFills: fills,
    hitHl10kLimit: false,
    candlesByCoin: new Map([['BTC', candles(220, T0 - 40 * H)]]),
    candleInterval: '1h',
    params: {
      initialCapitalUsdc: 1000,
      copyMode: 'fixed_amount',
      fixedMarginUsdc: 20,
      proportionalRatio: 1,
      maxLeverage: 5,
      stopLossPct: 0.08,
      takeProfitPct: null,
      dailyMaxLossPct: 0.5,
      delaySec: 15,
    },
    ...extra,
  };
}

function followResolver(counter: { n: number }, onCall?: () => void): AsyncDecisionResolver {
  return async ({ signal, decisionTimeMs }) => {
    counter.n += 1;
    onCall?.();
    return {
      signalKey: signal.signalKey,
      modelSource: 'gemini-decision-2',
      decisionTimeMs,
      latencyMs: 1,
      decisionAction: 'follow',
      allocatedRatio: 1,
      followProbability: 0.8,
      riskLevel: 2,
      marketRegime: 'trend',
      promptInput: `REAL_PROMPT_${signal.signalKey}`,
      modelFeedback: { followEdgeProb: 0.8, cacheHit: false },
      rawResponseJson: '{"ok":true}',
      matchedSkillIds: ['trend-follow-core'],
      summaryText: 'stub follow',
    } as unknown as CopyBacktestDecisionTrace;
  };
}

describe('回测任务：逐笔进度推送与取消', () => {
  it('带模型路径逐事件推送新增交易记录，推送顺序与最终结果一致', async () => {
    const counter = { n: 0 };
    const streamed: CopyBacktestOperation[] = [];
    let lastProcessed = 0;
    let total = 0;
    const res = await simulateCopyPreviewAsync(
      makeInput({
        decisionResolver: followResolver(counter),
        onProgress: (p) => {
          streamed.push(...p.newOperations);
          lastProcessed = p.processedEvents;
          total = p.totalEvents;
        },
      }),
    );
    assert.ok(counter.n > 0, '应调用决策回调');
    assert.equal(lastProcessed, total);
    assert.deepEqual(
      streamed.map((o) => o.id),
      res.response.operations.map((o) => o.id),
    );
  });

  it('取消信号触发后立即停止，不再继续调用模型', async () => {
    const counter = { n: 0 };
    const controller = new AbortController();
    await assert.rejects(
      simulateCopyPreviewAsync(
        makeInput({
          decisionResolver: followResolver(counter, () => controller.abort()),
          signal: controller.signal,
        }),
      ),
      (err: unknown) => err instanceof CopyBacktestCancelledError,
    );
    assert.equal(counter.n, 1);
  });

  it('任务管理器：增量拉取交易记录、完成后返回结果、取消后状态为 cancelled', async () => {
    const mgr = new CopyBacktestJobManager();
    const fakeOp = (id: number) =>
      ({ id, timeMs: T0 + id, whaleAddress: W1, coin: 'BTC', action: 'open_long', side: 'long', execPx: 100, notionalUsdc: 100, marginUsdc: 20, allocatedRatio: 1, realizedPnlUsdc: null, equityAfterUsdc: 1000, reason: 'x', decisionTrace: null }) as unknown as CopyBacktestOperation;

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const id = mgr.create(async (h) => {
      h.setStage('decision', '逐笔真实模型决策中');
      h.pushOperations([fakeOp(1), fakeOp(2)]);
      h.updateProgress({ processedEvents: 2, totalEvents: 4, modelCalls: 2 });
      await gate;
      h.pushOperations([fakeOp(3)]);
      return { operations: [] } as unknown as CopyBacktestResponse;
    });
    await new Promise((r) => setImmediate(r));
    const mid = mgr.get(id, 0)!;
    assert.equal(mid.status, 'running');
    assert.equal(mid.operations.length, 2);
    assert.equal(mid.progress.modelCalls, 2);
    release();
    await new Promise((r) => setTimeout(r, 5));
    const done = mgr.get(id, 2)!;
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.operations.map((o) => o.id), [3]);
    assert.ok(done.result);

    const id2 = mgr.create(async (h) => {
      await new Promise<void>((_, reject) => h.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      return {} as CopyBacktestResponse;
    });
    assert.equal(mgr.cancel(id2), true);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(mgr.get(id2)!.status, 'cancelled');
  });

  it('双引擎进度回调实时返回 blind/model/alpha 汇总对比（含仅盲跟模式）', async () => {
    const summaries: CopyBacktestLiveSummary[] = [];
    const counter = { n: 0 };
    const res = await simulateCopyPreviewAsync(
      makeInput({
        decisionResolver: followResolver(counter),
        onProgress: (p) => {
          summaries.push(p.liveSummary);
        },
      }),
    );
    assert.ok(summaries.length >= 2, '应推送多次实时汇总');
    assert.ok(summaries.every((s) => s.useDecisionModel && s.model !== null && s.returnDiffPct !== null));
    assert.equal(summaries[summaries.length - 1]!.model!.closedTrades, res.response.summary.closedTrades);
    assert.equal(summaries[summaries.length - 1]!.blind.closedTrades, res.response.decisionEffect.blindClosedTrades);

    const blindSummaries: CopyBacktestLiveSummary[] = [];
    const blindRes = await simulateCopyPreviewAsync(
      makeInput({
        useDecisionModel: false,
        onProgress: (p) => blindSummaries.push(p.liveSummary),
      }),
    );
    assert.ok(blindSummaries.length >= 2);
    assert.ok(blindSummaries.every((s) => !s.useDecisionModel && s.model === null && s.returnDiffPct === null));
    assert.equal(blindSummaries[blindSummaries.length - 1]!.blind.closedTrades, blindRes.response.summary.closedTrades);
  });

  it('任务管理器支持中途暂停、冻结耗时、按需查决策详情与恢复继续完成', async () => {
    const mgr = new CopyBacktestJobManager();
    const counter = { n: 0 };
    let jobId = '';
    jobId = mgr.create(async (h) => {
      h.setStage('decision', '逐笔真实模型决策中');
      const sim = await simulateCopyPreviewAsync(
        makeInput({
          decisionResolver: followResolver(counter, () => {
            if (counter.n === 2) mgr.pause(jobId);
          }),
          signal: h.signal,
          waitIfPaused: h.waitIfPaused,
          onProgress: (p) => {
            h.updateProgress({
              processedEvents: p.processedEvents,
              totalEvents: p.totalEvents,
              modelCalls: counter.n,
            });
            h.updateLiveSummary(p.liveSummary);
            if (p.newOperations.length > 0) h.pushOperations(p.newOperations);
          },
        }),
      );
      return sim.response;
    });

    // 等待第 2 次模型调用后进入 paused
    for (let i = 0; i < 40 && mgr.getStatus(jobId) !== 'paused'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(mgr.getStatus(jobId), 'paused');
    const pausedSnap1 = mgr.get(jobId, 0)!;
    assert.equal(counter.n, 2, '暂停后不应继续调用模型');
    assert.ok(pausedSnap1.liveSummary?.model, '暂停时应仍可查看实时汇总对比');

    const opWithDecision = pausedSnap1.operations.find((o) => o.decision?.hasDetail);
    assert.ok(opWithDecision, '暂停时应有带决策详情的交易记录');
    const trace = mgr.getOperationTrace(jobId, opWithDecision!.id);
    assert.ok(trace, '应能按 opId 查询真实决策详情');
    assert.ok(trace!.promptInput.startsWith('REAL_PROMPT_'));
    assert.deepEqual(trace!.modelFeedback, { followEdgeProb: 0.8, cacheHit: false });
    assert.equal('features' in trace!, false, '详情接口不应返回冗余 features');

    await new Promise((r) => setTimeout(r, 35));
    const pausedSnap2 = mgr.get(jobId, 0)!;
    assert.equal(pausedSnap2.progress.elapsedMs, pausedSnap1.progress.elapsedMs, '暂停期间已用耗时应冻结');
    assert.equal(counter.n, 2, '暂停期间模型调用数应保持不变');

    assert.equal(mgr.resume(jobId), true);
    for (let i = 0; i < 40 && mgr.getStatus(jobId) !== 'completed'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const done = mgr.get(jobId, 0)!;
    assert.equal(done.status, 'completed');
    assert.equal(counter.n, 6, '恢复后应精确跑完剩余全部 6 个开仓信号，无重跑无漏跑');
    assert.ok(done.result);
  });

  it('暂停状态下允许直接取消并立即唤醒退出', async () => {
    const mgr = new CopyBacktestJobManager();
    const counter = { n: 0 };
    let jobId = '';
    jobId = mgr.create(async (h) => {
      const sim = await simulateCopyPreviewAsync(
        makeInput({
          decisionResolver: followResolver(counter, () => {
            if (counter.n === 1) mgr.pause(jobId);
          }),
          signal: h.signal,
          waitIfPaused: h.waitIfPaused,
        }),
      );
      return sim.response;
    });
    for (let i = 0; i < 40 && mgr.getStatus(jobId) !== 'paused'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(mgr.getStatus(jobId), 'paused');
    assert.equal(mgr.cancel(jobId), true);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(mgr.getStatus(jobId), 'cancelled');
    assert.equal(counter.n, 1);
  });
});
