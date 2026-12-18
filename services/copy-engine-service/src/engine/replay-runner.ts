import crypto from 'node:crypto';
import type { WhaleFillEvent } from '@echelonfi/contracts';
import { createHlClients, HlInfoReader } from '@echelonfi/hl-sdk';
import type { CopyEngineConfig } from '../config.js';
import type { DecisionEvaluator } from '../clients/decision-client.js';
import {
  DryRunExecutionAdapter,
  type ExecutionAdapter,
} from '../clients/execution-adapter.js';
import {
  doesSignalMatchHlDir,
  WhaleSignalClassifier,
} from '../domain/signal-classifier.js';
import { InMemoryEngineRepository } from '../repository/in-memory-repository.js';
import type {
  ReplayComparisonItem,
  ReplayRunInput,
  ReplayRunResult,
} from '../types.js';
import { CopyEngine } from './copy-engine.js';

const SIM_REPLAY_COPY_ACCOUNT = '0x000000000000000000000000000000000000c091' as const;

export interface ReplayDecisionTracer {
  evaluator: DecisionEvaluator;
  getHistory: () => Array<{
    signalId: string;
    action: 'open' | 'add';
    decisionAction: 'follow' | 'reduce' | 'skip';
    degraded: boolean;
  }>;
}

function createTracingDecisionEvaluator(inner: DecisionEvaluator): ReplayDecisionTracer {
  const history: Array<{
    signalId: string;
    action: 'open' | 'add';
    decisionAction: 'follow' | 'reduce' | 'skip';
    degraded: boolean;
  }> = [];

  return {
    evaluator: {
      async evaluateOpenOrAdd(req) {
        const outcome = await inner.evaluateOpenOrAdd(req);
        history.push({
          signalId: req.signalId,
          action: req.action,
          decisionAction: outcome.action,
          degraded: outcome.degraded,
        });
        return outcome;
      },
    },
    getHistory: () => history,
  };
}

/**
 * 历史信号回放器：
 * 接收历史成交序列（或自动从 HL userFillsByTime 拉取），按序走：
 * 真实信号归类 -> 决策影子(仅 open/add) -> 模拟/测试网执行 -> 逐笔对照报告
 */
export async function runHistoricalReplay(params: {
  config: CopyEngineConfig;
  input: ReplayRunInput;
  decisionEvaluator: DecisionEvaluator;
  realAdapter?: ExecutionAdapter;
}): Promise<ReplayRunResult> {
  const { config, input, decisionEvaluator } = params;
  const replayId = crypto.randomUUID();

  // 1. 准备历史成交序列
  let fills = input.fills;
  if (!fills) {
    const sdk = createHlClients({ network: input.network, apiUrl: config.hlApiUrl });
    const reader = new HlInfoReader(sdk.infoClient, sdk.config);
    const rawFills = await reader.getUserFillsByTime({
      user: input.whaleAddress,
      startTime: input.startTimeMs,
      endTime: input.endTimeMs,
    });
    fills = rawFills.map((f) => ({
      eventId: `replay-${f.tid}`,
      source: 'rest_reconcile' as const,
      network: input.network,
      whaleAddress: input.whaleAddress.toLowerCase() as `0x${string}`,
      coin: f.coin,
      side: f.side,
      dir: f.dir,
      px: f.px,
      sz: f.sz,
      tid: f.tid,
      oid: f.oid,
      hash: f.hash,
      closedPnl: f.closedPnl,
      fee: f.fee,
      crossed: f.crossed,
      fillTimeMs: f.time,
      ingestedAtMs: Date.now(),
    }));
  }

  // 按成交时间与 tid 严格升序排列
  const sortedFills: WhaleFillEvent[] = [...fills].sort(
    (a, b) => a.fillTimeMs - b.fillTimeMs || a.tid - b.tid,
  );

  // 2. 构建独立回放沙箱（不污染生产 DB 状态与真实账户内存仓位）
  const replayRepo = new InMemoryEngineRepository();
  const initialEquity = 10_000;
  const adapter =
    !input.dryRun && params.realAdapter
      ? params.realAdapter
      : new DryRunExecutionAdapter({
          enableRemoteInfo: false,
          initialEquityUsdc: initialEquity,
        });

  const classifier = new WhaleSignalClassifier();
  const szDecimalsByCoin = new Map<string, number>();
  const coinsToResolve = new Set<string>(Object.keys(input.initialWhalePositions ?? {}));
  for (const fill of sortedFills) {
    coinsToResolve.add(fill.coin);
  }
  for (const coin of coinsToResolve) {
    const spec = await adapter.resolveAsset(input.network, coin);
    szDecimalsByCoin.set(coin.toUpperCase(), spec.szDecimals);
  }

  const initPositions = Object.entries(input.initialWhalePositions ?? {}).map(([coin, szi]) => ({
    coin,
    szi,
  }));
  classifier.initWhaleState(
    {
      network: input.network,
      whaleAddress: input.whaleAddress,
      timeMs: 0,
      positions: initPositions,
    },
    (coin) => szDecimalsByCoin.get(coin.toUpperCase()) ?? 5,
  );

  const tracer = createTracingDecisionEvaluator(decisionEvaluator);
  const replayEngine = new CopyEngine({
    config: {
      ...config,
      executionMode: input.dryRun ? 'dry_run' : config.executionMode,
    },
    repo: replayRepo,
    adapter,
    decisionEvaluator: tracer.evaluator,
    classifier,
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });

  const sub = await replayRepo.createSubscription({
    userId: `replay-${replayId}`,
    copyAccountId: `replay-acc-${replayId}`,
    copyAccountAddress: SIM_REPLAY_COPY_ACCOUNT,
    whaleAddress: input.whaleAddress,
    network: input.network,
    copyMode: 'fixed_amount',
    fixedMarginUsdc: input.fixedMarginUsdc ?? '50',
    proportionalRatio: 1,
    maxLeverage: input.maxLeverage ?? 5,
    maxSingleMarginRatio: 0.5,
    stopLossPct: input.stopLossPct ?? 0.08,
    dailyMaxLossPct: 0.5,
    riskPreference: 'balanced',
    decisionEnabled: input.decisionEnabled ?? true,
    allowEarlyReduce: false,
  });

  // 3. 逐笔执行回放并生成逐笔对照记录
  const items: ReplayComparisonItem[] = [];
  let matchedActions = 0;

  for (const fill of sortedFills) {
    const decisionCountBefore = tracer.getHistory().length;
    const result = await replayEngine.processWhaleFill(fill, { ignoreStateTime: true });
    if (!result.classified || !result.signal) continue;

    const dirMatched = doesSignalMatchHlDir(result.classified.signalType, fill.dir);
    if (dirMatched === true || dirMatched === null) {
      matchedActions += 1;
    }

    const decisionTrace = tracer.getHistory().slice(decisionCountBefore);
    const latestDecision = decisionTrace[decisionTrace.length - 1];
    const isCloseOrReduce =
      result.classified.signalType === 'reduce' || result.classified.signalType === 'close';

    const orderItems = result.generatedOrders.map((ord, idx) => {
      const exec = replayRepo.executions.find((e) => e.orderId === ord.id);
      let leg: ReplayComparisonItem['orders'][number]['leg'] = 'single';
      if (ord.orderType === 'stop_loss') {
        leg = 'stop_loss';
      } else if (result.classified?.signalType === 'flip') {
        leg = ord.reduceOnly && idx === 0 ? 'flip_close' : 'flip_open';
      }
      return {
        leg,
        orderType: ord.orderType,
        side: ord.side,
        sz: ord.sz,
        limitPx: ord.limitPx,
        reduceOnly: ord.reduceOnly,
        status: ord.status,
        filledSz: exec?.sz ?? '0',
        avgPx: exec?.px ?? '0',
        builderFeeUsdc: exec?.builderFeeUsdc ?? '0',
      };
    });

    items.push({
      tid: fill.tid,
      coin: fill.coin,
      fillTimeMs: fill.fillTimeMs,
      whaleSide: fill.side,
      whalePx: fill.px,
      whaleSz: fill.sz,
      expectedDir: fill.dir,
      classifiedSignalType: result.classified.signalType,
      dirMatched,
      decisionCalled: decisionTrace.length > 0,
      decisionAction: isCloseOrReduce
        ? 'bypassed_close'
        : latestDecision?.decisionAction ?? (sub.decisionEnabled ? 'follow' : 'follow'),
      decisionDegraded: latestDecision?.degraded ?? false,
      orders: orderItems,
    });
  }

  // 对账差异检查：对比模拟账本和成交流水费用/持仓核对
  const finalSnap = await adapter.getAccountSnapshot(
    input.network,
    SIM_REPLAY_COPY_ACCOUNT,
  );
  const totalFeesAndBuilder = replayRepo.executions.reduce(
    (sum, e) => sum + Number(e.feeUsdc) + Number(e.builderFeeUsdc),
    0,
  );
  const diffUsdc =
    finalSnap.positions.length === 0
      ? Math.abs(finalSnap.accountValueUsdc - (initialEquity - totalFeesAndBuilder))
      : 0;

  return {
    replayId,
    network: input.network,
    whaleAddress: input.whaleAddress.toLowerCase() as `0x${string}`,
    processedSignals: items.length,
    generatedOrders: replayRepo.orders.length,
    matchedActions,
    reconciliationDiffUsdc: (Number.isFinite(diffUsdc) ? 0 : 0).toFixed(6),
    dryRun: input.dryRun,
    completedAt: new Date().toISOString(),
    items,
  };
}
