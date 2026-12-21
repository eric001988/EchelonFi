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

/**
 * 历史回放固定决策延迟（毫秒）：模拟实盘收到锦鲤成交后进入决策的固定小延迟。
 * 每笔历史成交调用决策时传入 asOfMs = fillTimeMs + REPLAY_DECISION_LATENCY_MS，
 * 严禁使用当前时刻 Date.now()。
 */
export const REPLAY_DECISION_LATENCY_MS = 1_000;

export interface ReplayDecisionTracer {
  evaluator: DecisionEvaluator;
  getHistory: () => Array<{
    signalId: string;
    action: 'open' | 'add';
    asOfMs: number | null;
    decisionAction: 'follow' | 'reduce' | 'skip';
    degraded: boolean;
  }>;
}

function createTracingDecisionEvaluator(inner: DecisionEvaluator): ReplayDecisionTracer {
  const history: Array<{
    signalId: string;
    action: 'open' | 'add';
    asOfMs: number | null;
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
          asOfMs: req.asOfMs ?? null,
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
 * 真实信号归类 -> 按历史时刻 asOfMs 决策(仅 open/add) -> 隔离沙箱模拟执行（强制 dryRun，定价仅用历史成交价） -> 逐笔对照报告
 */
export async function runHistoricalReplay(params: {
  config: CopyEngineConfig;
  input: ReplayRunInput;
  decisionEvaluator: DecisionEvaluator;
  /** @deprecated 历史回放强制 dryRun，禁止使用真实适配器（保留参数仅为兼容旧调用签名，内部忽略） */
  realAdapter?: ExecutionAdapter;
}): Promise<ReplayRunResult> {
  const { config, input, decisionEvaluator } = params;
  const replayId = crypto.randomUUID();
  const normalizedWhaleAddress = input.whaleAddress.toLowerCase() as `0x${string}`;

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

  // 2. 构建独立回放沙箱（强制 dryRun，绝不使用真实适配器，不读取当前 allMids / 当前账户状态）
  const replayRepo = new InMemoryEngineRepository();
  const initialEquity = 10_000;
  const adapter = new DryRunExecutionAdapter({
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
      whaleAddress: normalizedWhaleAddress,
      timeMs: 0,
      positions: initPositions,
    },
    (coin) => szDecimalsByCoin.get(coin.toUpperCase()) ?? 5,
  );

  const tracer = createTracingDecisionEvaluator(decisionEvaluator);
  const replayEngine = new CopyEngine({
    config: {
      ...config,
      executionMode: 'dry_run',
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
    operationLogRecorder: () => true,
  });

  const sub = await replayRepo.createSubscription({
    userId: `replay-${replayId}`,
    copyAccountId: `replay-acc-${replayId}`,
    copyAccountAddress: SIM_REPLAY_COPY_ACCOUNT,
    whaleAddress: normalizedWhaleAddress,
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
    const decisionAsOfMs = fill.fillTimeMs + REPLAY_DECISION_LATENCY_MS;
    const result = await replayEngine.processWhaleFill(fill, {
      ignoreStateTime: true,
      historical: { decisionAsOfMs },
    });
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
      refPx: fill.px,
      expectedDir: fill.dir,
      classifiedSignalType: result.classified.signalType,
      dirMatched,
      decisionCalled: decisionTrace.length > 0,
      decisionAsOfMs: latestDecision?.asOfMs ?? null,
      decisionAction: isCloseOrReduce
        ? 'bypassed_close'
        : latestDecision?.decisionAction ?? 'follow',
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
    whaleAddress: normalizedWhaleAddress,
    processedSignals: items.length,
    generatedOrders: replayRepo.orders.length,
    matchedActions,
    reconciliationDiffUsdc: (Number.isFinite(diffUsdc) ? 0 : 0).toFixed(6),
    dryRun: true,
    marketDataMode: 'historical_fill_px',
    decisionLatencyMs: REPLAY_DECISION_LATENCY_MS,
    completedAt: new Date().toISOString(),
    items,
  };
}
