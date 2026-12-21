import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import type { EvaluateRequest, ExecutionReportEvent, WhaleFillEvent } from '@echelonfi/contracts';
import {
  buildUserOperationLogRow,
  recordUserOperationLog,
  type RecordUserOperationLogOptions,
  type UserOperationLogInput,
} from '@echelonfi/service-kit';
import type { JwtAuthVerifier } from '../clients/auth-verifier.js';
import { HttpAccountClient } from '../clients/account-client.js';
import { createCopyEngineApp } from '../app.js';
import {
  HttpDecisionClient,
  type DecisionEvaluator,
  type DecisionOutcome,
} from '../clients/decision-client.js';
import {
  assertValidBuilderFee,
  DryRunExecutionAdapter,
  type ExecuteIocOrderParams,
  type ExecutionAdapter,
} from '../clients/execution-adapter.js';
import type { CopyEngineConfig } from '../config.js';
import { WhaleSignalClassifier } from '../domain/signal-classifier.js';
import {
  MAX_DECISION_SIZE_MULTIPLIER,
  calculateOpenSizing,
  calculateProtectedLimitPrice,
  calculateStopLossPrices,
  floorToDecimals,
} from '../domain/sizing.js';
import {
  buildLivePortfolioContext,
  CopyEngine,
  DEFAULT_ANTI_KNIFE_REVERSAL_BPS,
  evaluateOpenSlippageGuard,
  resolveEffectiveOpenSlippageBps,
  type StreamPublisher,
} from '../engine/copy-engine.js';
import { PositionReconciler } from '../engine/reconciler.js';
import { REPLAY_DECISION_LATENCY_MS, runHistoricalReplay } from '../engine/replay-runner.js';
import { InMemoryEngineRepository } from '../repository/in-memory-repository.js';

const WHALE_ADDR = '0x1111111111111111111111111111111111111111' as const;
const COPY_ADDR = '0x2222222222222222222222222222222222222222' as const;
const BUILDER_ADDR = '0x3333333333333333333333333333333333333333' as const;

function makeTestConfig(overrides: Partial<CopyEngineConfig> = {}): CopyEngineConfig {
  return {
    port: 4106,
    host: '127.0.0.1',
    network: 'testnet',
    executionMode: 'dry_run',
    builderAddress: BUILDER_ADDR,
    builderFeeTenthsBps: 50,
    decisionServiceUrl: 'http://127.0.0.1:4105',
    accountServiceUrl: 'http://127.0.0.1:4102',
    internalServiceToken: 'test-token',
    streamGroup: 'copy-engine-group',
    consumerName: 'test-consumer',
    reconcileIntervalMs: 60_000,
    openSlippageBps: 50,
    closeSlippageBps: 300,
    stopLossLimitSlippageBps: 300,
    minOrderNotionalUsdc: 10,
    maxSubscriptionsPerUser: 5,
    maxSignalAgeMs: 30_000,
    maxDecisionMultiplier: 1.0,
    enableStreamConsumer: false,
    enableReconciler: false,
    requireAuth: false,
    ...overrides,
  };
}

function makeFill(overrides: Partial<WhaleFillEvent> & { tid: number; side: 'B' | 'A'; sz: string; px: string }): WhaleFillEvent {
  return {
    eventId: `evt-${overrides.tid}`,
    source: 'hl_official_ws',
    network: overrides.network ?? 'testnet',
    whaleAddress: WHALE_ADDR,
    coin: overrides.coin ?? 'ETH',
    side: overrides.side,
    dir: overrides.dir,
    px: overrides.px,
    sz: overrides.sz,
    tid: overrides.tid,
    ...(overrides.oid !== undefined ? { oid: overrides.oid } : {}),
    fillTimeMs: overrides.fillTimeMs ?? Date.now() + overrides.tid * 1000,
    ingestedAtMs: Date.now(),
  };
}

function createSpyDecision(fixedOutcome?: Partial<DecisionOutcome>) {
  const calls: Array<{ signalId: string; action: 'open' | 'add'; coin: string; side: string }> = [];
  const requests: Array<Omit<EvaluateRequest, 'action'> & { action: 'open' | 'add' }> = [];
  const evaluator: DecisionEvaluator = {
    async evaluateOpenOrAdd(req) {
      calls.push({
        signalId: req.signalId,
        action: req.action,
        coin: req.coin,
        side: req.side,
      });
      requests.push(req);
      return {
        called: true,
        degraded: false,
        action: fixedOutcome?.action ?? 'follow',
        sizeMultiplier: fixedOutcome?.sizeMultiplier ?? 1,
        riskLevel: fixedOutcome?.riskLevel ?? 2,
        reason: fixedOutcome?.reason ?? 'ok',
        latencyMs: 5,
        maxOpenSlippageBps: fixedOutcome?.maxOpenSlippageBps,
      };
    },
  };
  return { evaluator, calls, requests };
}

describe('copy-engine-service 核心领域与执行引擎单元测试', () => {
  it('1. 基于初始 clearinghouseState 精准递推 open/add/reduce/close/flip 且过滤陈旧/重复 tid', () => {
    const classifier = new WhaleSignalClassifier();
    const stateTime = 1_700_000_000_000;

    // 初始已有 1.0 BTC 多仓，无 ETH 仓位
    classifier.initWhaleState(
      {
        network: 'testnet',
        whaleAddress: WHALE_ADDR,
        timeMs: stateTime,
        positions: [{ coin: 'BTC', szi: 1.0 }],
      },
      (c) => (c === 'BTC' ? 5 : 4),
    );

    // 早于或等于快照时间的陈旧成交必须忽略
    const stale = classifier.classifyFill(
      makeFill({ coin: 'BTC', side: 'B', sz: '0.5', px: '90000', tid: 1, fillTimeMs: stateTime }),
      () => 5,
    );
    assert.equal(stale, null);

    // ETH 空仓 -> 开多 (open)
    const s1 = classifier.classifyFill(
      makeFill({ coin: 'ETH', side: 'B', sz: '2.0', px: '2000', tid: 2, fillTimeMs: stateTime + 100 }),
      () => 4,
    );
    assert.equal(s1?.signalType, 'open');
    assert.equal(s1?.nextPos, 2.0);

    // 重复 tid 幂等过滤
    const dup = classifier.classifyFill(
      makeFill({ coin: 'ETH', side: 'B', sz: '2.0', px: '2000', tid: 2, fillTimeMs: stateTime + 100 }),
      () => 4,
    );
    assert.equal(dup, null);

    // ETH 同向加多 (add)
    const s2 = classifier.classifyFill(
      makeFill({ coin: 'ETH', side: 'B', sz: '1.0', px: '2010', tid: 3, fillTimeMs: stateTime + 200 }),
      () => 4,
    );
    assert.equal(s2?.signalType, 'add');
    assert.equal(s2?.nextPos, 3.0);

    // ETH 部分减仓 (reduce)
    const s3 = classifier.classifyFill(
      makeFill({ coin: 'ETH', side: 'A', sz: '1.2', px: '2050', tid: 4, fillTimeMs: stateTime + 300 }),
      () => 4,
    );
    assert.equal(s3?.signalType, 'reduce');
    assert.equal(s3?.nextPos, 1.8);

    // ETH 反手 (flip: +1.8 卖出 3.0 -> -1.2)
    const s4 = classifier.classifyFill(
      makeFill({ coin: 'ETH', side: 'A', sz: '3.0', px: '2040', tid: 5, fillTimeMs: stateTime + 400 }),
      () => 4,
    );
    assert.equal(s4?.signalType, 'flip');
    assert.equal(s4?.prevPos, 1.8);
    assert.equal(s4?.nextPos, -1.2);

    // ETH 全部平空 (close: -1.2 买入 1.2 -> 0)
    const s5 = classifier.classifyFill(
      makeFill({ coin: 'ETH', side: 'B', sz: '1.2', px: '1980', tid: 6, fillTimeMs: stateTime + 500 }),
      () => 4,
    );
    assert.equal(s5?.signalType, 'close');
    assert.equal(s5?.nextPos, 0);

    // BTC 延续快照 1.0 -> 卖出 1.0 为 close
    const s6 = classifier.classifyFill(
      makeFill({ coin: 'BTC', side: 'A', sz: '1.0', px: '91000', tid: 7, fillTimeMs: stateTime + 600 }),
      () => 5,
    );
    assert.equal(s6?.signalType, 'close');
    assert.equal(s6?.nextPos, 0);
  });

  it('2. 仓位精度向下截断、最大杠杆截断、保护限价、止损价格与 Builder Fee 校验', () => {
    const sizing = calculateOpenSizing({
      subscription: {
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '100',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.25,
      },
      asset: { coin: 'ETH', assetIndex: 1, szDecimals: 4, maxLeverage: 25 },
      refPx: 2000,
      whaleSz: 10,
      whaleLeverage: 20, // 超过 maxLeverage=5，必须截断为 5x
      followerAccountEquityUsdc: 300, // maxSingleMarginRatio=0.25 -> 单笔保证金最多 75 USDC
      followerWithdrawableUsdc: 300,
      decisionSizeMultiplier: 1.0,
      minOrderNotionalUsdc: 10,
    });

    assert.equal(sizing.executable, true);
    assert.equal(sizing.effectiveLeverage, 5);
    // 75 * 5 = 375 USDC 名义价值 -> 375 / 2000 = 0.1875 ETH
    assert.equal(sizing.sz, 0.1875);
    assert.equal(sizing.szStr, '0.1875');

    // 验证向下取整不进位（防止四舍五入超杠杆）
    assert.equal(floorToDecimals(0.18759, 4), 0.1875);

    // 验证价格保护上限
    const buyLimit = calculateProtectedLimitPrice({
      refPx: 2000,
      isBuy: true,
      slippageBps: 50,
      szDecimals: 4,
    });
    assert.equal(buyLimit.px, 2010);

    // 验证止损价计算（多单 8% 止损）
    const sl = calculateStopLossPrices({
      entryPx: 2000,
      isLongPosition: true,
      stopLossPct: 0.08,
      limitSlippageBps: 300,
      szDecimals: 4,
    });
    assert.equal(sl.isBuyStop, false);
    assert.equal(sl.triggerPx, 1840);
    assert.ok(sl.limitPx < sl.triggerPx);

    // 验证 Builder Fee 硬性校验
    assert.doesNotThrow(() => assertValidBuilderFee({ b: BUILDER_ADDR, f: 50 }));
    assert.throws(() => assertValidBuilderFee({ b: BUILDER_ADDR, f: 10 }), /Builder Fee 必须固定为 50/);
    assert.throws(() => assertValidBuilderFee({ b: 'bad-addr', f: 50 }), /非法的 builder 地址/);
  });

  it('3. 【硬性底线】reduce / close / flip平仓段 绝不调用 decision-service，open / add 正常调用，决策不可用时保守跳过', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });
    const publishedReports: ExecutionReportEvent[] = [];
    const publisher: StreamPublisher = {
      async publishExecutionReport(evt) {
        publishedReports.push(evt);
      },
    };

    const capturedBuilders: Array<{ b: string; f: number }> = [];
    const origPlaceIoc = adapter.placeIocOrder.bind(adapter);
    adapter.placeIocOrder = async (params: ExecuteIocOrderParams) => {
      capturedBuilders.push(params.builder);
      return origPlaceIoc(params);
    };

    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      streamPublisher: publisher,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const sub = await engine.createSubscription({
      userId: 'user-1',
      copyAccountId: 'acc-1',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 1) open -> 调用 decision 1 次，挂 IOC + 原生止损单
    await engine.processWhaleFill(makeFill({ tid: 101, side: 'B', sz: '2.0', px: '2000' }));
    assert.equal(spy.calls.length, 1);
    assert.equal(spy.calls[0]?.action, 'open');
    assert.ok(engine.getFollowerPosition(sub.id, 'ETH')!.activeStopLossOid !== null);

    // 2) add -> 调用 decision 第 2 次
    await engine.processWhaleFill(makeFill({ tid: 102, side: 'B', sz: '1.0', px: '2000' }));
    assert.equal(spy.calls.length, 2);
    assert.equal(spy.calls[1]?.action, 'add');

    // 3) reduce -> 绝不调用 decision（次数仍为 2！）
    await engine.processWhaleFill(makeFill({ tid: 103, side: 'A', sz: '1.5', px: '2100' }));
    assert.equal(spy.calls.length, 2, 'reduce 阶段绝不允许调用 decision-service');

    // 4) close -> 绝不调用 decision（次数仍为 2！）
    await engine.processWhaleFill(makeFill({ tid: 104, side: 'A', sz: '1.5', px: '2100' }));
    assert.equal(spy.calls.length, 2, 'close 阶段绝不允许调用 decision-service');
    assert.equal(engine.getFollowerPosition(sub.id, 'ETH'), undefined);

    // 验证所有 IOC 单均附带 builder f=50 且已发布到 Redis Stream 模拟队列
    assert.ok(capturedBuilders.length >= 4);
    for (const b of capturedBuilders) {
      assert.equal(b.b.toLowerCase(), BUILDER_ADDR.toLowerCase());
      assert.equal(b.f, 50);
    }
    assert.ok(publishedReports.some((r) => r.action === 'stop_loss'));
    assert.ok(repo.executions.some((e) => Number(e.builderFeeUsdc) > 0));

    // 验证 HttpDecisionClient：无延迟预算（慢响应照常采纳），不可用/非 2xx/非法响应/挂死一律保守 skip
    const evalReq = {
      signalId: 'sig-x',
      network: 'testnet' as const,
      whaleAddress: WHALE_ADDR,
      whaleTier: 'A' as const,
      whaleStatus: 'whitelisted' as const,
      coin: 'ETH',
      action: 'open' as const,
      side: 'buy' as const,
      whalePx: '2000',
      whaleSz: '1',
      riskPreference: 'balanced' as const,
    };
    const validResponse = {
      decisionId: 'd-1',
      signalId: 'sig-x',
      action: 'reduce',
      sizeMultiplier: 0.5,
      riskLevel: 2,
      shadowMode: false,
      degradedToRuleLayer: false,
      reason: 'Gemini裁决',
      modelVersion: 'test',
      latencyMs: 450,
      ruleLayer: { passed: true, hardVeto: false, vetoReason: null, baseScore: 80, baseSizeMultiplier: 1 },
      shadowModel: {
        executed: true,
        timedOut: false,
        latencyMs: 440,
        model: 'gemini-decision-2',
        followProbability: 0.7,
        riskScore1To5: 2,
        suggestedSizeMultiplier: 0.5,
        marketRegime: 'uptrend',
        errorMessage: null,
      },
      evaluatedAt: new Date(0).toISOString(),
    };
    const slowServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/hang')) return; // 永不响应
      if (req.url?.startsWith('/http500')) {
        res.statusCode = 500;
        res.end('err');
        return;
      }
      if (req.url?.startsWith('/bad')) {
        res.statusCode = 200;
        res.end('{}');
        return;
      }
      // 慢于旧 400ms 客户端预算的合法响应
      setTimeout(() => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(validResponse));
      }, 450);
    });
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const port = (slowServer.address() as { port: number }).port;

    try {
      const httpDecision = new HttpDecisionClient({
        baseUrl: `http://127.0.0.1:${port}`,
        logger: { warn: () => {} },
      });
      const slow = await httpDecision.evaluateOpenOrAdd(evalReq);
      assert.equal(slow.degraded, false);
      assert.equal(slow.action, 'reduce');
      assert.equal(slow.sizeMultiplier, 0.5);

      for (const path of ['/http500', '/bad']) {
        const out = await new HttpDecisionClient({
          baseUrl: `http://127.0.0.1:${port}${path}`,
          logger: { warn: () => {} },
        }).evaluateOpenOrAdd(evalReq);
        assert.equal(out.degraded, true, path);
        assert.equal(out.action, 'skip', path);
        assert.equal(out.sizeMultiplier, 0, path);
        assert.ok(out.reason.startsWith('模型不可用，按用户限制保守跳过'), path);
      }

      const hung = await new HttpDecisionClient({
        baseUrl: `http://127.0.0.1:${port}/hang`,
        hangGuardMs: 40,
        logger: { warn: () => {} },
      }).evaluateOpenOrAdd(evalReq);
      assert.equal(hung.action, 'skip');
      assert.equal(hung.sizeMultiplier, 0);

      // 运行时强守卫：强行传 close 必须抛异常
      await assert.rejects(
        () =>
          httpDecision.evaluateOpenOrAdd({
            signalId: 'sig-bad',
            network: 'testnet',
            whaleAddress: WHALE_ADDR,
            whaleTier: 'A',
            whaleStatus: 'whitelisted',
            coin: 'ETH',
            action: 'close' as unknown as 'open',
            side: 'sell',
            whalePx: '2000',
            whaleSz: '1',
            riskPreference: 'balanced',
          }),
        /硬性底线违规/,
      );
    } finally {
      slowServer.closeAllConnections();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it('3b. 决策服务不可达时开仓信号保守跳过，绝不绕过模型直接下单', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    let iocCalls = 0;
    const origPlaceIoc = adapter.placeIocOrder.bind(adapter);
    adapter.placeIocOrder = async (params: ExecuteIocOrderParams) => {
      iocCalls += 1;
      return origPlaceIoc(params);
    };
    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: new HttpDecisionClient({ baseUrl: 'http://127.0.0.1:1', logger: { warn: () => {} } }),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });
    const sub = await engine.createSubscription({
      userId: 'user-down',
      copyAccountId: 'acc-down',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });
    const result = await engine.processWhaleFill(makeFill({ tid: 901, side: 'B', sz: '2.0', px: '2000' }));
    assert.equal(result.generatedOrders.length, 0);
    assert.equal(iocCalls, 0);
    assert.equal(engine.getFollowerPosition(sub.id, 'ETH'), undefined);
  });

  it('4. 反手 (flip) 自动拆为先平后开：先不调决策平净旧仓与撤止损，再调决策开反向新仓并挂新止损', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });

    const engine = new CopyEngine({
      config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const sub = await engine.createSubscription({
      userId: 'user-flip',
      copyAccountId: 'acc-flip',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 先开多 1.0 ETH -> 粉丝持有 +0.05 ETH (100/2000)
    await engine.processWhaleFill(makeFill({ tid: 201, side: 'B', sz: '1.0', px: '2000' }));
    const posBeforeFlip = engine.getFollowerPosition(sub.id, 'ETH');
    assert.ok(posBeforeFlip && posBeforeFlip.szi > 0);
    const oldSlOid = posBeforeFlip.activeStopLossOid;
    assert.ok(oldSlOid !== null);

    // 即使决策后续返回 skip，反手也必须先平净多仓再停手！
    // 这里先测试正常 flip：鲸鱼卖出 2.5 ETH (+1.0 -> -1.5)
    const flipRes = await engine.processWhaleFill(
      makeFill({ tid: 202, side: 'A', sz: '2.5', px: '2000' }),
    );
    assert.equal(flipRes.classified?.signalType, 'flip');
    // 产生的订单应为：[平多IOC(reduceOnly=true), 开空IOC(reduceOnly=false), 空仓止损单(buy, reduceOnly=true)]
    assert.equal(flipRes.generatedOrders.length, 3);
    const [closeOrd, openOrd, slOrd] = flipRes.generatedOrders;
    assert.equal(closeOrd?.side, 'sell');
    assert.equal(closeOrd?.reduceOnly, true);
    assert.equal(openOrd?.side, 'sell');
    assert.equal(openOrd?.reduceOnly, false);
    assert.equal(slOrd?.orderType, 'stop_loss');
    assert.equal(slOrd?.side, 'buy'); // 空仓止损必须为买入平空

    // 验证决策只被调用了 2 次（第一次开多，第二次反手开空），平仓段没有调用决策
    assert.equal(spy.calls.length, 2);
    assert.equal(spy.calls[1]?.action, 'open');
    assert.equal(spy.calls[1]?.side, 'sell');

    const posAfterFlip = engine.getFollowerPosition(sub.id, 'ETH');
    assert.ok(posAfterFlip && posAfterFlip.szi < 0);
    assert.notEqual(posAfterFlip.activeStopLossOid, oldSlOid);

    // 挂单里只剩新止损单（旧止损单已被撤销）
    const openOrders = await adapter.getOpenOrders('testnet', COPY_ADDR);
    assert.equal(openOrders.length, 1);
    assert.equal(openOrders[0]?.oid, posAfterFlip.activeStopLossOid);
  });

  it('5. 重启恢复 (bootstrap) 与 60 秒对账偏差修正及脱钩识别', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision();

    const engine1 = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const sub = await engine1.createSubscription({
      userId: 'user-restart',
      copyAccountId: 'acc-restart',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 第一阶段进程开仓
    await engine1.processWhaleFill(makeFill({ tid: 301, side: 'B', sz: '1.0', px: '2000' }));
    const initialPos = engine1.getFollowerPosition(sub.id, 'ETH');
    assert.ok(initialPos && initialPos.szi > 0);

    // 模拟进程重启：构造全新 CopyEngine，内存持仓与分类器完全空白，共享同一 repo 与链上状态 adapter
    const restartSnapshotTime = Date.now() + 50_000;
    adapter.setSimWhaleSnapshot({
      address: WHALE_ADDR,
      accountValueUsdc: 50000,
      withdrawableUsdc: 50000,
      positions: [{ coin: 'ETH', szi: 1.0, entryPx: 2000, leverageValue: 5 }],
      timeMs: restartSnapshotTime,
    });

    const engine2 = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const boot = await engine2.bootstrap();
    assert.equal(boot.activeSubscriptions, 1);
    assert.equal(boot.syncedWhales, 1);

    // 验证重启后成功恢复持仓和止损 oid
    const recoveredPos = engine2.getFollowerPosition(sub.id, 'ETH');
    assert.ok(recoveredPos);
    assert.equal(recoveredPos.szi, initialPos.szi);
    assert.equal(recoveredPos.activeStopLossOid, initialPos.activeStopLossOid);

    // 鲸鱼平仓 -> 重启后的引擎精准识别为 close，直接平净并撤销旧止损
    const closeRes = await engine2.processWhaleFill(
      makeFill({
        tid: 302,
        side: 'A',
        sz: '1.0',
        px: '2050',
        fillTimeMs: restartSnapshotTime + 1000,
      }),
    );
    assert.equal(closeRes.classified?.signalType, 'close');
    assert.equal(engine2.getFollowerPosition(sub.id, 'ETH'), undefined);
    assert.equal((await adapter.getOpenOrders('testnet', COPY_ADDR)).length, 0);

    // 模拟用户在 HL 官网手动建仓导致内存与链上不一致 -> 60 秒对账自动修正并标记脱钩
    adapter.setSimAccountState(COPY_ADDR, 1000, [{ coin: 'BTC', szi: 0.02, entryPx: 90000 }]);
    const reconciler = new PositionReconciler({
      engine: engine2,
      intervalMs: 60_000,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const recReport = await reconciler.reconcileOnce();
    assert.equal(recReport.correctedPositions, 1);
    assert.equal(recReport.newlyDecoupledCoins[0]?.coin, 'BTC');

    const updatedSub = await repo.getSubscriptionById(sub.id);
    assert.ok(updatedSub?.decoupledCoins.includes('BTC'));
  });

  it('6. REST API（订阅 / 列表 / 一键停止平仓 / 信号订单成交查询 / 历史回放对照报告）', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision();

    const engine = new CopyEngine({
      config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const app = await createCopyEngineApp({
      config: makeTestConfig(),
      engine,
      logger: false,
    });

    try {
      // 1) POST /v1/subscriptions
      const createRes = await app.inject({
        method: 'POST',
        url: '/v1/subscriptions',
        payload: {
          userId: 'user-api',
          copyAccountId: 'acc-api',
          copyAccountAddress: COPY_ADDR,
          whaleAddress: WHALE_ADDR,
          network: 'testnet',
          fixedMarginUsdc: '30',
          maxLeverage: 5,
          stopLossPct: 0.08,
        },
      });
      assert.equal(createRes.statusCode, 201);
      const createdSub = createRes.json() as { id: string; status: string };
      assert.equal(createdSub.status, 'active');

      // 模拟一笔开仓成交
      await engine.processWhaleFill(makeFill({ tid: 401, side: 'B', sz: '1.0', px: '2000' }));

      // 2) GET /v1/subscriptions, /v1/signals, /v1/orders, /v1/executions
      const [subsRes, sigsRes, ordsRes, execsRes] = await Promise.all([
        app.inject({ method: 'GET', url: '/v1/subscriptions?userId=user-api' }),
        app.inject({ method: 'GET', url: '/v1/signals' }),
        app.inject({ method: 'GET', url: `/v1/orders?subscriptionId=${createdSub.id}` }),
        app.inject({ method: 'GET', url: `/v1/executions?subscriptionId=${createdSub.id}` }),
      ]);
      assert.equal(subsRes.statusCode, 200);
      assert.equal(subsRes.json().total, 1);
      assert.equal(sigsRes.json().total, 1);
      assert.equal(ordsRes.json().total, 2); // IOC + StopLoss
      assert.equal(execsRes.json().total, 1);

      // 3) POST /v1/subscriptions/:id/stop 一键平仓并撤止损
      const stopRes = await app.inject({
        method: 'POST',
        url: `/v1/subscriptions/${createdSub.id}/stop`,
      });
      assert.equal(stopRes.statusCode, 200);
      const stopBody = stopRes.json();
      assert.equal(stopBody.subscription.status, 'stopped');
      assert.equal(stopBody.canceledOrderCount, 1);
      assert.equal(stopBody.closedOrders.length, 1);
      assert.equal(engine.getFollowerPosition(createdSub.id, 'ETH'), undefined);

      // 4) POST /v1/replay/run 历史信号回放逐笔对照
      const replayRes = await app.inject({
        method: 'POST',
        url: '/v1/replay/run',
        payload: {
          network: 'testnet',
          whaleAddress: WHALE_ADDR,
          startTimeMs: 1_700_000_000_000,
          endTimeMs: 1_700_000_100_000,
          dryRun: true,
          fills: [
            makeFill({ tid: 501, side: 'B', sz: '1.0', px: '2000', dir: 'Open Long', fillTimeMs: 1_700_000_001_000 }),
            makeFill({ tid: 502, side: 'B', sz: '0.5', px: '2020', dir: 'Open Long', fillTimeMs: 1_700_000_002_000 }),
            makeFill({ tid: 503, side: 'A', sz: '0.5', px: '2050', dir: 'Close Long', fillTimeMs: 1_700_000_003_000 }),
            makeFill({ tid: 504, side: 'A', sz: '2.0', px: '2040', dir: 'Long > Short', fillTimeMs: 1_700_000_004_000 }),
            makeFill({ tid: 505, side: 'B', sz: '1.0', px: '1990', dir: 'Close Short', fillTimeMs: 1_700_000_005_000 }),
          ],
        },
      });
      assert.equal(replayRes.statusCode, 200);
      const replayBody = replayRes.json();
      assert.equal(replayBody.processedSignals, 5);
      assert.equal(replayBody.matchedActions, 5);
      assert.equal(replayBody.items[0].classifiedSignalType, 'open');
      assert.equal(replayBody.items[0].decisionCalled, true);
      assert.equal(replayBody.items[2].classifiedSignalType, 'reduce');
      assert.equal(replayBody.items[2].decisionCalled, false);
      assert.equal(replayBody.items[2].decisionAction, 'bypassed_close');
      assert.equal(replayBody.items[3].classifiedSignalType, 'flip');
      assert.equal(replayBody.items[3].orders.length, 3); // flip_close + flip_open + stop_loss
      assert.equal(replayBody.items[4].classifiedSignalType, 'close');
      assert.equal(replayBody.items[4].decisionCalled, false);
    } finally {
      await app.close();
    }
  });

  it('7. 反手平仓段失败时中止反向开仓，且决策返回 skip 阻止开仓但仍直接执行后续平仓', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    let decisionResult: 'follow' | 'skip' = 'follow';
    const spyDecision: DecisionEvaluator = {
      async evaluateOpenOrAdd() {
        return {
          called: true,
          degraded: false,
          action: decisionResult,
          sizeMultiplier: decisionResult === 'skip' ? 0 : 1,
          riskLevel: 3,
          reason: decisionResult,
          latencyMs: 3,
        };
      },
    };

    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spyDecision,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const sub = await engine.createSubscription({
      userId: 'user-guard',
      copyAccountId: 'acc-guard',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 1) 开仓成功
    await engine.processWhaleFill(makeFill({ tid: 601, side: 'B', sz: '1.0', px: '2000' }));
    assert.ok(engine.getFollowerPosition(sub.id, 'ETH')!.szi > 0);

    // 2) 注入平仓段拒单，模拟反手平仓失败 -> 必须中止开空段
    const origPlaceIoc = adapter.placeIocOrder.bind(adapter);
    let blockReduceOnly = true;
    adapter.placeIocOrder = async (params) => {
      if (blockReduceOnly && params.reduceOnly) {
        return {
          status: 'rejected',
          hlOid: null,
          hlTid: null,
          filledSz: '0',
          avgPx: '0',
          feeUsdc: '0',
          builderFeeUsdc: '0',
          errorMessage: 'simulated close failure',
        };
      }
      return origPlaceIoc(params);
    };

    const failedFlip = await engine.processWhaleFill(
      makeFill({ tid: 602, side: 'A', sz: '2.0', px: '2000' }),
    );
    // 只产生了平仓失败订单，绝对没有产生开空单
    assert.equal(failedFlip.generatedOrders.length, 1);
    assert.equal(failedFlip.generatedOrders[0]?.status, 'rejected');
    assert.ok(engine.getFollowerPosition(sub.id, 'ETH')!.szi > 0);

    // 3) 恢复平仓，并把决策置为 skip -> 鲸鱼加仓被 skip，但后续鲸鱼全平仍顺利平净
    blockReduceOnly = false;
    decisionResult = 'skip';
    // 此时鲸鱼为 -1.0 空仓，先平到 0，再开多测试 skip
    await engine.processWhaleFill(makeFill({ tid: 603, side: 'B', sz: '1.0', px: '2000' }));
    assert.equal(engine.getFollowerPosition(sub.id, 'ETH'), undefined);

    const skippedOpen = await engine.processWhaleFill(
      makeFill({ tid: 604, side: 'B', sz: '1.0', px: '2000' }),
    );
    assert.equal(skippedOpen.generatedOrders.length, 0);
  });

  it('8. 单用户最多 5 个订阅上限与重复订阅冲突校验', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision();
    const engine = new CopyEngine({
      config: makeTestConfig({ maxSubscriptionsPerUser: 5 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    for (let i = 1; i <= 5; i += 1) {
      await engine.createSubscription({
        userId: 'user-cap',
        copyAccountId: `acc-${i}`,
        copyAccountAddress: `0x000000000000000000000000000000000000000${i}`,
        whaleAddress: WHALE_ADDR,
        network: 'testnet',
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '20',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.2,
        stopLossPct: 0.08,
        dailyMaxLossPct: 0.1,
        riskPreference: 'balanced',
        decisionEnabled: true,
        allowEarlyReduce: false,
      });
    }

    await assert.rejects(
      () =>
        engine.createSubscription({
          userId: 'user-cap',
          copyAccountId: 'acc-6',
          copyAccountAddress: '0x0000000000000000000000000000000000000006',
          whaleAddress: WHALE_ADDR,
          network: 'testnet',
          copyMode: 'fixed_amount',
          fixedMarginUsdc: '20',
          proportionalRatio: 1,
          maxLeverage: 5,
          maxSingleMarginRatio: 0.2,
          stopLossPct: 0.08,
          dailyMaxLossPct: 0.1,
          riskPreference: 'balanced',
          decisionEnabled: true,
          allowEarlyReduce: false,
        }),
      /最多同时开启 5 个跟单订阅/,
    );
  });

  it('9. IOC 平仓部分成交 (partial) 按实际成交量更新残余持仓，flip 严格中止反向开仓段', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision();
    const engine = new CopyEngine({
      config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const sub = await engine.createSubscription({
      userId: 'user-partial',
      copyAccountId: 'acc-partial',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 开多 +0.05 ETH
    await engine.processWhaleFill(makeFill({ tid: 701, side: 'B', sz: '1.0', px: '2000' }));
    const openPos = engine.getFollowerPosition(sub.id, 'ETH');
    assert.equal(openPos?.szi, 0.05);

    // 注入部分成交（只成交一半 0.025 ETH）
    const origPlaceIoc = adapter.placeIocOrder.bind(adapter);
    adapter.placeIocOrder = async (params) => {
      if (params.reduceOnly) {
        const partialRes = await origPlaceIoc({ ...params, sz: '0.025' });
        return { ...partialRes, status: 'partial' };
      }
      return origPlaceIoc(params);
    };

    // 鲸鱼反手卖出 2.0 ETH -> 平仓段部分成交留下 +0.025，必须中止反向开空段并重挂 0.025 止损
    const flipRes = await engine.processWhaleFill(
      makeFill({ tid: 702, side: 'A', sz: '2.0', px: '2000' }),
    );
    assert.equal(flipRes.classified?.signalType, 'flip');
    assert.equal(flipRes.generatedOrders.length, 1); // 只有 partial 平仓单，绝无反向开空单
    assert.equal(flipRes.generatedOrders[0]?.status, 'partial');
    assert.equal(spy.calls.length, 1); // 仅开仓调过 1 次决策

    const remPos = engine.getFollowerPosition(sub.id, 'ETH');
    assert.ok(remPos);
    assert.equal(remPos.szi, 0.025);
    assert.ok(remPos.activeStopLossOid !== null);
  });

  it('10. 实时 midPx 优先定价（测试网价差下单成功 + 主网超滑点拦截防追高）', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    // 测试网实时盘口 ETH = $1400，与主网信号 whalePx=$2000 大幅偏离
    adapter.setSimMid('ETH', '1400');
    const spy = createSpyDecision();

    const engine = new CopyEngine({
      config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const sub = await engine.createSubscription({
      userId: 'user-mid',
      copyAccountId: 'acc-mid',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '28',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 测试网以实时 mid=$1400 算规模 (28*5/1400 = 0.1 ETH) 与止损 ($1400*0.92 = $1288)
    const openRes = await engine.processWhaleFill(
      makeFill({ tid: 801, side: 'B', sz: '1.0', px: '2000' }),
    );
    assert.equal(openRes.generatedOrders.length, 2);
    assert.equal(engine.getFollowerPosition(sub.id, 'ETH')?.szi, 0.1);
    assert.equal(engine.getFollowerPosition(sub.id, 'ETH')?.entryPx, 1400);

    // 主网模式下若 liveMid ($2200) 偏离 whalePx ($2000) 超 50bps，应拦截防追高
    adapter.setSimMid('BTC', '95000');
    const mainnetSub = await engine.createSubscription({
      userId: 'user-mid-main',
      copyAccountId: 'acc-mid-main',
      copyAccountAddress: '0x0000000000000000000000000000000000000099',
      whaleAddress: WHALE_ADDR,
      network: 'mainnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '50',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });
    const skippedMain = await engine.processWhaleFill({
      ...makeFill({ coin: 'BTC', tid: 802, side: 'B', sz: '0.1', px: '90000' }),
      network: 'mainnet',
    });
    assert.equal(skippedMain.generatedOrders.length, 0);
    assert.equal(engine.getFollowerPosition(mainnetSub.id, 'BTC'), undefined);
  });

  it('11. IDOR 越权拦截（JWT 归属校验 + 401/403）与 account-client 双格式兼容解析', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision();
    const engine = new CopyEngine({
      config: makeTestConfig({ requireAuth: true }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const jwtVerifier: JwtAuthVerifier = {
      async verifyBearerToken(token) {
        if (token === 'token-alice') return { userId: 'alice' };
        if (token === 'token-bob') return { userId: 'bob' };
        throw new Error('invalid token');
      },
    };

    const app = await createCopyEngineApp({
      config: makeTestConfig({ requireAuth: true }),
      engine,
      jwtVerifier,
      logger: false,
    });

    try {
      // 无 token -> 401
      const noAuth = await app.inject({ method: 'GET', url: '/v1/subscriptions' });
      assert.equal(noAuth.statusCode, 401);

      // Alice 企图帮 Bob 创建订阅 -> 403
      const forgeCreate = await app.inject({
        method: 'POST',
        url: '/v1/subscriptions',
        headers: { authorization: 'Bearer token-alice' },
        payload: {
          userId: 'bob',
          copyAccountId: 'acc-bob',
          copyAccountAddress: COPY_ADDR,
          whaleAddress: WHALE_ADDR,
          network: 'testnet',
          fixedMarginUsdc: '20',
        },
      });
      assert.equal(forgeCreate.statusCode, 403);

      // Alice 正常创建自己订阅 -> 201
      const okCreate = await app.inject({
        method: 'POST',
        url: '/v1/subscriptions',
        headers: { authorization: 'Bearer token-alice' },
        payload: {
          userId: 'alice',
          copyAccountId: 'acc-alice',
          copyAccountAddress: COPY_ADDR,
          whaleAddress: WHALE_ADDR,
          network: 'testnet',
          fixedMarginUsdc: '20',
        },
      });
      assert.equal(okCreate.statusCode, 201);
      const aliceSubId = (okCreate.json() as { id: string }).id;

      // Bob 企图一键强平 Alice 订阅 -> 403
      const bobStop = await app.inject({
        method: 'POST',
        url: `/v1/subscriptions/${aliceSubId}/stop`,
        headers: { authorization: 'Bearer token-bob' },
      });
      assert.equal(bobStop.statusCode, 403);

      // Alice 正常停止自己订阅 -> 200
      const aliceStop = await app.inject({
        method: 'POST',
        url: `/v1/subscriptions/${aliceSubId}/stop`,
        headers: { authorization: 'Bearer token-alice' },
      });
      assert.equal(aliceStop.statusCode, 200);
    } finally {
      await app.close();
    }

    // 验证 account-client 兼容 accountAddress/privateKey 与 copyAccountAddress/agentPrivateKey
    const fakeKey = '0x' + 'ab'.repeat(32);
    const mockAccountServer = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          accountId: 'acc-1',
          userId: 'alice',
          accountAddress: COPY_ADDR,
          agentAddress: WHALE_ADDR,
          privateKey: fakeKey,
        }),
      );
    });
    await new Promise<void>((resolve) => mockAccountServer.listen(0, '127.0.0.1', resolve));
    const port = (mockAccountServer.address() as { port: number }).port;
    try {
      const client = new HttpAccountClient({
        baseUrl: `http://127.0.0.1:${port}`,
        internalToken: 'echelonfi-internal-dev-token',
      });
      const signer = await client.getCopyAccountSigner('acc-1');
      assert.equal(signer.copyAccountAddress, COPY_ADDR.toLowerCase());
      assert.equal(signer.agentPrivateKey, fakeKey);
      assert.equal(signer.userId, 'alice');
    } finally {
      await new Promise<void>((resolve) => mockAccountServer.close(() => resolve()));
    }
  });

  it('12. 陈旧信号保护（P1-6）：超 maxSignalAgeMs 跳过开/加仓并记录原因，减仓/平仓与反手平仓段照常执行', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });
    const warnLogs: Array<{ obj: Record<string, unknown>; msg: string }> = [];

    const engine = new CopyEngine({
      config: makeTestConfig({ maxSignalAgeMs: 30_000 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: {
        info: () => {},
        warn: (obj, msg) => warnLogs.push({ obj, msg }),
        error: () => {},
      },
      operationLogRecorder: () => true,
    });

    // 手动初始化鲸鱼为空仓且快照时间较早，避免 classifier 按 stateTime 过滤历史时间
    engine.classifier.initWhaleState(
      {
        network: 'testnet',
        whaleAddress: WHALE_ADDR,
        timeMs: Date.now() - 300_000,
        positions: [],
      },
      () => 4,
    );

    const sub = await engine.createSubscription({
      userId: 'user-stale',
      copyAccountId: 'acc-stale',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    const now = Date.now();

    // 1) 陈旧开仓信号（60s 前）-> 跳过开仓、不调决策、记录 stale_signal 警告日志
    const staleOpen = await engine.processWhaleFill(
      makeFill({ coin: 'BTC', tid: 1201, side: 'B', sz: '0.1', px: '90000', fillTimeMs: now - 60_000 }),
    );
    assert.equal(staleOpen.classified?.signalType, 'open');
    assert.equal(staleOpen.generatedOrders.length, 0);
    assert.equal(spy.calls.length, 0);
    assert.equal(engine.getFollowerPosition(sub.id, 'BTC'), undefined);
    assert.equal(warnLogs.length, 1);
    assert.equal(warnLogs[0]?.obj.reason, 'stale_signal');
    assert.equal(warnLogs[0]?.obj.action, 'open');
    assert.ok(Number(warnLogs[0]?.obj.signalAgeMs) > 30_000);

    // 2) 新鲜开仓信号（1s 前）-> 正常开多 ETH
    const freshOpen = await engine.processWhaleFill(
      makeFill({ coin: 'ETH', tid: 1202, side: 'B', sz: '2.0', px: '2000', fillTimeMs: now - 1_000 }),
    );
    assert.equal(freshOpen.generatedOrders.length, 2); // IOC + SL
    assert.equal(spy.calls.length, 1);
    assert.ok((engine.getFollowerPosition(sub.id, 'ETH')?.szi ?? 0) > 0);

    // 3) 陈旧加仓信号（45s 前）-> 跳过加仓、不调决策、记录原因
    const posBeforeAdd = engine.getFollowerPosition(sub.id, 'ETH')!.szi;
    const staleAdd = await engine.processWhaleFill(
      makeFill({ coin: 'ETH', tid: 1203, side: 'B', sz: '1.0', px: '2010', fillTimeMs: now - 45_000 }),
    );
    assert.equal(staleAdd.classified?.signalType, 'add');
    assert.equal(staleAdd.generatedOrders.length, 0);
    assert.equal(spy.calls.length, 1);
    assert.equal(engine.getFollowerPosition(sub.id, 'ETH')?.szi, posBeforeAdd);
    assert.equal(warnLogs.at(-1)?.obj.reason, 'stale_signal');
    assert.equal(warnLogs.at(-1)?.obj.action, 'add');

    // 4) 陈旧减仓信号（40s 前）-> 照常执行减仓，绝不跳过
    const staleReduce = await engine.processWhaleFill(
      makeFill({ coin: 'ETH', tid: 1204, side: 'A', sz: '1.5', px: '2050', fillTimeMs: now - 40_000 }),
    );
    assert.equal(staleReduce.classified?.signalType, 'reduce');
    assert.equal(staleReduce.generatedOrders.length, 1);
    assert.equal(staleReduce.generatedOrders[0]?.status, 'filled');
    assert.ok(engine.getFollowerPosition(sub.id, 'ETH')!.szi < posBeforeAdd);
    assert.equal(spy.calls.length, 1);

    // 5) 陈旧平仓信号（35s 前）-> 照常全平，持仓清零
    const staleClose = await engine.processWhaleFill(
      makeFill({ coin: 'ETH', tid: 1205, side: 'A', sz: '1.5', px: '2060', fillTimeMs: now - 35_000 }),
    );
    assert.equal(staleClose.classified?.signalType, 'close');
    assert.equal(staleClose.generatedOrders.length, 1);
    assert.equal(staleClose.generatedOrders[0]?.status, 'filled');
    assert.equal(engine.getFollowerPosition(sub.id, 'ETH'), undefined);
    assert.equal(spy.calls.length, 1);

    // 6) 陈旧反手信号（flip）：先正常开多 SOL，再收到 50s 前的反手 -> 平仓段照常执行，反向开仓段因陈旧跳过
    await engine.processWhaleFill(
      makeFill({ coin: 'SOL', tid: 1206, side: 'B', sz: '10', px: '150', fillTimeMs: now - 500 }),
    );
    assert.equal(spy.calls.length, 2);
    assert.ok((engine.getFollowerPosition(sub.id, 'SOL')?.szi ?? 0) > 0);

    const staleFlip = await engine.processWhaleFill(
      makeFill({ coin: 'SOL', tid: 1207, side: 'A', sz: '20', px: '148', fillTimeMs: now - 50_000 }),
    );
    assert.equal(staleFlip.classified?.signalType, 'flip');
    assert.equal(staleFlip.generatedOrders.length, 1); // 仅平仓单，无反向开空单
    assert.equal(staleFlip.generatedOrders[0]?.reduceOnly, true);
    assert.equal(engine.getFollowerPosition(sub.id, 'SOL'), undefined);
    assert.equal(spy.calls.length, 2); // 反向开仓段被拦截，未调用决策
  });

  it('13. 决策请求携带 asOfMs / signalTimeMs，不含伪造 tier / status，whaleLeverage 仅按真实快照透传', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });

    const engine = new CopyEngine({
      config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    // 模拟订阅在 10 秒前已建立，之后发生锦鲤成交
    engine.classifier.initWhaleState(
      {
        network: 'testnet',
        whaleAddress: WHALE_ADDR,
        timeMs: Date.now() - 10_000,
        positions: [],
      },
      () => 4,
    );

    await engine.createSubscription({
      userId: 'user-pit',
      copyAccountId: 'acc-pit',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.2,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 1) 无锦鲤持仓快照时：携带 asOfMs / signalTimeMs，绝不含 whaleTier / whaleStatus / whaleLeverage
    const openFillTime = Date.now() - 2_000;
    const beforeOpen = Date.now();
    await engine.processWhaleFill(
      makeFill({ coin: 'ETH', tid: 1301, side: 'B', sz: '1.0', px: '2000', fillTimeMs: openFillTime }),
    );
    const afterOpen = Date.now();

    assert.equal(spy.requests.length, 1);
    const req1 = spy.requests[0]!;
    assert.equal(req1.signalTimeMs, openFillTime);
    assert.ok(typeof req1.asOfMs === 'number');
    assert.ok(req1.asOfMs >= beforeOpen && req1.asOfMs <= afterOpen);
    assert.equal(req1.whaleTier, undefined);
    assert.equal(req1.whaleStatus, undefined);
    assert.equal(req1.whaleLeverage, undefined);
    assert.equal('whaleTier' in req1, false);
    assert.equal('whaleStatus' in req1, false);
    assert.equal('whaleLeverage' in req1, false);

    // 2) 注入锦鲤真实持仓快照（ETH 多仓 12x、BTC 空仓 25x）
    adapter.setSimWhaleSnapshot({
      address: WHALE_ADDR,
      accountValueUsdc: 50_000,
      withdrawableUsdc: 30_000,
      positions: [
        { coin: 'ETH', szi: 1.5, entryPx: 2000, leverageValue: 12 },
        { coin: 'BTC', szi: -0.2, entryPx: 90_000, leverageValue: 25 },
      ],
      timeMs: Date.now(),
    });

    // 同向加多 ETH -> 透传真实杠杆 12，仍不含伪造 tier / status
    const addFillTime = Date.now() - 1_000;
    await engine.processWhaleFill(
      makeFill({ coin: 'ETH', tid: 1302, side: 'B', sz: '0.5', px: '2010', fillTimeMs: addFillTime }),
    );
    assert.equal(spy.requests.length, 2);
    const req2 = spy.requests[1]!;
    assert.equal(req2.signalTimeMs, addFillTime);
    assert.equal(req2.whaleLeverage, 12);
    assert.equal('whaleTier' in req2, false);
    assert.equal('whaleStatus' in req2, false);

    // 方向不匹配（快照里 BTC 是空仓，本次为买入开多）-> 不猜杠杆，不传 whaleLeverage
    await engine.processWhaleFill(
      makeFill({ coin: 'BTC', tid: 1303, side: 'B', sz: '0.1', px: '90000', fillTimeMs: Date.now() - 500 }),
    );
    assert.equal(spy.requests.length, 3);
    assert.equal(spy.requests[2]!.whaleLeverage, undefined);
    assert.equal('whaleLeverage' in spy.requests[2]!, false);
  });

  it('14. 历史回放（P0-5）：传历史 asOfMs、不调用 getAllMids、按历史成交价定价且强制 dryRun', async () => {
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });

    // 监控 DryRunExecutionAdapter.prototype.getAllMids 与 getWhaleSnapshot，确保回放绝不调用当前行情/快照
    let protoGetAllMidsCalls = 0;
    let protoGetWhaleSnapCalls = 0;
    const origGetAllMids = DryRunExecutionAdapter.prototype.getAllMids;
    const origGetWhaleSnap = DryRunExecutionAdapter.prototype.getWhaleSnapshot;

    DryRunExecutionAdapter.prototype.getAllMids = async function (...args) {
      protoGetAllMidsCalls += 1;
      return origGetAllMids.apply(this, args);
    };
    DryRunExecutionAdapter.prototype.getWhaleSnapshot = async function (...args) {
      protoGetWhaleSnapCalls += 1;
      return origGetWhaleSnap.apply(this, args);
    };

    // 构造一个带防线的假 realAdapter：一旦被回放触碰任何方法即立即报错
    let realAdapterTouched = 0;
    const forbiddenRealAdapter = {
      mode: 'real_hl',
      resolveAsset: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止调用 realAdapter.resolveAsset');
      },
      getAllMids: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止调用 realAdapter.getAllMids');
      },
      getWhaleSnapshot: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止调用 realAdapter.getWhaleSnapshot');
      },
      getAccountSnapshot: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止调用 realAdapter.getAccountSnapshot');
      },
      getOpenOrders: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止调用 realAdapter.getOpenOrders');
      },
      placeIocOrder: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止真实下单');
      },
      placeStopLossOrder: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止真实挂止损');
      },
      cancelOrders: async () => {
        realAdapterTouched += 1;
        throw new Error('回放禁止真实撤单');
      },
    } as unknown as ExecutionAdapter;

    // 历史时间（数年前，远超 maxSignalAgeMs = 30s，同时证明回放不受实盘信号年龄限制）
    const t1 = 1_700_000_001_000;
    const t2 = 1_700_000_060_000;
    const t3 = 1_700_000_120_000;
    const histFills: WhaleFillEvent[] = [
      makeFill({ network: 'mainnet', tid: 1401, side: 'B', sz: '1.0', px: '1800', dir: 'Open Long', fillTimeMs: t1 }),
      makeFill({ network: 'mainnet', tid: 1402, side: 'B', sz: '0.5', px: '1850', dir: 'Open Long', fillTimeMs: t2 }),
      makeFill({ network: 'mainnet', tid: 1403, side: 'A', sz: '1.5', px: '1900', dir: 'Close Long', fillTimeMs: t3 }),
    ];

    try {
      // 1) 直接调用 runHistoricalReplay，故意传 dryRun: false 且注入 realAdapter
      const replayRes = await runHistoricalReplay({
        config: makeTestConfig({ maxSignalAgeMs: 30_000 }),
        input: {
          network: 'mainnet',
          whaleAddress: WHALE_ADDR,
          startTimeMs: t1 - 1000,
          endTimeMs: t3 + 1000,
          dryRun: false,
          fills: histFills,
        },
        decisionEvaluator: spy.evaluator,
        realAdapter: forbiddenRealAdapter,
      });

      assert.equal(replayRes.dryRun, true);
      assert.equal(replayRes.marketDataMode, 'historical_fill_px');
      assert.equal(replayRes.decisionLatencyMs, REPLAY_DECISION_LATENCY_MS);
      assert.equal(replayRes.processedSignals, 3);
      assert.equal(realAdapterTouched, 0);
      assert.equal(protoGetAllMidsCalls, 0);
      assert.equal(protoGetWhaleSnapCalls, 0);

      // 校验决策请求严格携带历史 asOfMs 与 signalTimeMs，不含伪造字段
      assert.equal(spy.requests.length, 2); // open + add（close 不调决策）
      assert.equal(spy.requests[0]!.asOfMs, t1 + REPLAY_DECISION_LATENCY_MS);
      assert.equal(spy.requests[0]!.signalTimeMs, t1);
      assert.equal('whaleTier' in spy.requests[0]!, false);
      assert.equal('whaleStatus' in spy.requests[0]!, false);
      assert.equal('whaleLeverage' in spy.requests[0]!, false);

      assert.equal(spy.requests[1]!.asOfMs, t2 + REPLAY_DECISION_LATENCY_MS);
      assert.equal(spy.requests[1]!.signalTimeMs, t2);

      // 校验逐笔标注与历史成交价定价
      assert.equal(replayRes.items[0]!.decisionAsOfMs, t1 + REPLAY_DECISION_LATENCY_MS);
      assert.equal(replayRes.items[0]!.refPx, '1800');
      assert.equal(replayRes.items[0]!.orders[0]!.avgPx, '1800');

      assert.equal(replayRes.items[1]!.decisionAsOfMs, t2 + REPLAY_DECISION_LATENCY_MS);
      assert.equal(replayRes.items[1]!.refPx, '1850');
      assert.equal(replayRes.items[1]!.orders[0]!.avgPx, '1850');

      assert.equal(replayRes.items[2]!.decisionCalled, false);
      assert.equal(replayRes.items[2]!.decisionAsOfMs, null);
      assert.equal(replayRes.items[2]!.refPx, '1900');
      assert.equal(replayRes.items[2]!.orders[0]!.avgPx, '1900');

      // 2) 通过 HTTP POST /v1/replay/run 再次验证（同样故意传 dryRun: false）
      const repo = new InMemoryEngineRepository();
      const engine = new CopyEngine({
        config: makeTestConfig(),
        repo,
        adapter: new DryRunExecutionAdapter({ initialEquityUsdc: 1000 }),
        decisionEvaluator: spy.evaluator,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        operationLogRecorder: () => true,
      });
      const app = await createCopyEngineApp({
        config: makeTestConfig(),
        engine,
        realReplayAdapter: forbiddenRealAdapter,
        logger: false,
      });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/replay/run',
          payload: {
            network: 'mainnet',
            whaleAddress: WHALE_ADDR,
            startTimeMs: t1 - 1000,
            endTimeMs: t3 + 1000,
            dryRun: false,
            fills: histFills,
          },
        });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.equal(body.dryRun, true);
        assert.equal(body.marketDataMode, 'historical_fill_px');
        assert.equal(body.decisionLatencyMs, REPLAY_DECISION_LATENCY_MS);
        assert.equal(body.items[0].decisionAsOfMs, t1 + REPLAY_DECISION_LATENCY_MS);
        assert.equal(body.items[2].decisionAsOfMs, null);
        assert.equal(realAdapterTouched, 0);
        assert.equal(protoGetAllMidsCalls, 0);
        assert.equal(protoGetWhaleSnapCalls, 0);
      } finally {
        await app.close();
      }
    } finally {
      DryRunExecutionAdapter.prototype.getAllMids = origGetAllMids;
      DryRunExecutionAdapter.prototype.getWhaleSnapshot = origGetWhaleSnap;
    }
  });

  it('15. 高确信 sizeMultiplier=1.25 按倍数缩放保证金，但严格受用户 maxSingleMarginRatio / 可用余额 / maxLeverage 硬上限截断', async () => {
    assert.equal(MAX_DECISION_SIZE_MULTIPLIER, 1.25);

    const ethAsset = { coin: 'ETH', assetIndex: 1, szDecimals: 4, maxLeverage: 25 };

    // 1) 资金宽裕时：1.25x 准确缩放保证金 40 -> 50 USDC，名义 200 -> 250 USDC；杠杆仍受 maxLeverage=5 限制
    const baseSizing = calculateOpenSizing({
      subscription: {
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '40',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.25,
      },
      asset: ethAsset,
      refPx: 2000,
      whaleSz: 5,
      whaleLeverage: 20,
      followerAccountEquityUsdc: 1000,
      followerWithdrawableUsdc: 1000,
      decisionSizeMultiplier: 1.0,
      minOrderNotionalUsdc: 10,
    });
    const boostSizing = calculateOpenSizing({
      subscription: {
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '40',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.25,
      },
      asset: ethAsset,
      refPx: 2000,
      whaleSz: 5,
      whaleLeverage: 20,
      followerAccountEquityUsdc: 1000,
      followerWithdrawableUsdc: 1000,
      decisionSizeMultiplier: 1.25,
      minOrderNotionalUsdc: 10,
    });
    assert.equal(baseSizing.executable, true);
    assert.equal(baseSizing.usedMarginUsdc, 40);
    assert.equal(boostSizing.executable, true);
    assert.equal(boostSizing.effectiveLeverage, 5);
    assert.equal(boostSizing.usedMarginUsdc, 50);
    assert.equal(boostSizing.notionalUsdc, 250);
    assert.equal(boostSizing.sz, 0.125);

    // 超过 1.25x 的非法放大值强制封顶 1.25x
    const overBoostSizing = calculateOpenSizing({
      subscription: {
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '40',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.25,
      },
      asset: ethAsset,
      refPx: 2000,
      whaleSz: 5,
      whaleLeverage: 20,
      followerAccountEquityUsdc: 1000,
      followerWithdrawableUsdc: 1000,
      decisionSizeMultiplier: 2.5,
      minOrderNotionalUsdc: 10,
    });
    assert.equal(overBoostSizing.usedMarginUsdc, 50);
    assert.equal(overBoostSizing.sz, 0.125);

    // 2) maxSingleMarginRatio 硬上限拦截：固定保证金 80 × 1.25 = 100，但 equity=300 × 0.25 = 75 USDC 硬顶
    const cappedByRatio = calculateOpenSizing({
      subscription: {
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '80',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.25,
      },
      asset: ethAsset,
      refPx: 2000,
      whaleSz: 5,
      whaleLeverage: 15,
      followerAccountEquityUsdc: 300,
      followerWithdrawableUsdc: 300,
      decisionSizeMultiplier: 1.25,
      minOrderNotionalUsdc: 10,
    });
    assert.equal(cappedByRatio.executable, true);
    assert.equal(cappedByRatio.effectiveLeverage, 5);
    assert.ok(cappedByRatio.usedMarginUsdc <= 75);
    assert.equal(cappedByRatio.notionalUsdc, 375);

    // 3) 可用余额 followerWithdrawableUsdc 硬上限拦截（含 2% 滑点/手续费缓冲）
    const cappedByWithdrawable = calculateOpenSizing({
      subscription: {
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '100',
        proportionalRatio: 1,
        maxLeverage: 4,
        maxSingleMarginRatio: 0.5,
      },
      asset: ethAsset,
      refPx: 2000,
      whaleSz: 5,
      followerAccountEquityUsdc: 2000,
      followerWithdrawableUsdc: 80, // 硬上限 80 * 0.98 = 78.4 USDC
      decisionSizeMultiplier: 1.25,
      minOrderNotionalUsdc: 10,
    });
    assert.equal(cappedByWithdrawable.executable, true);
    assert.equal(cappedByWithdrawable.effectiveLeverage, 4);
    assert.ok(cappedByWithdrawable.usedMarginUsdc <= 80 * 0.98);

    // 4) HttpDecisionClient 与 CopyEngine 端到端联调：follow+1.25x 生效、reduce 封顶 1.0x
    const makeResp = (action: 'follow' | 'reduce', mult: number) => ({
      decisionId: `d-${action}-${mult}`,
      signalId: 'sig-boost',
      action,
      sizeMultiplier: mult,
      riskLevel: 1,
      shadowMode: false,
      degradedToRuleLayer: false,
      reason: 'model_conviction_boost',
      modelVersion: 'v2-test',
      latencyMs: 120,
      ruleLayer: { passed: true, hardVeto: false, vetoReason: null, baseScore: 92, baseSizeMultiplier: 1 },
      shadowModel: {
        executed: true,
        timedOut: false,
        latencyMs: 110,
        model: 'gemini-decision-2',
        followProbability: 0.91,
        riskScore1To5: 1,
        suggestedSizeMultiplier: mult,
        marketRegime: 'trend_up',
        errorMessage: null,
      },
      evaluatedAt: new Date(0).toISOString(),
    });

    const mockServer = http.createServer((req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/reduce-boost')) {
        res.end(JSON.stringify(makeResp('reduce', 1.25)));
        return;
      }
      res.end(JSON.stringify(makeResp('follow', 1.25)));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as { port: number }).port;

    try {
      const followClient = new HttpDecisionClient({
        baseUrl: `http://127.0.0.1:${port}`,
        logger: { warn: () => {} },
      });
      const reduceClient = new HttpDecisionClient({
        baseUrl: `http://127.0.0.1:${port}/reduce-boost`,
        logger: { warn: () => {} },
      });

      const reduceOutcome = await reduceClient.evaluateOpenOrAdd({
        signalId: 'sig-r',
        network: 'testnet',
        whaleAddress: WHALE_ADDR,
        coin: 'ETH',
        action: 'open',
        side: 'buy',
        whalePx: '2000',
        whaleSz: '1',
        riskPreference: 'balanced',
      });
      assert.equal(reduceOutcome.action, 'reduce');
      assert.equal(reduceOutcome.sizeMultiplier, 1.0, 'reduce 动作绝不允许 > 1.0x');

      // 端到端 CopyEngine：fixedMargin=80, equity=300, maxSingleMarginRatio=0.25 -> 即使 1.25x 仍被硬截断在 75 USDC (0.1875 ETH @ 2000, 5x)
      const repo = new InMemoryEngineRepository();
      const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 300 });
      const engine = new CopyEngine({
        config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
        repo,
        adapter,
        decisionEvaluator: followClient,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        operationLogRecorder: () => true,
      });

      await engine.createSubscription({
        userId: 'user-boost',
        copyAccountId: 'acc-boost',
        copyAccountAddress: COPY_ADDR,
        whaleAddress: WHALE_ADDR,
        network: 'testnet',
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '80',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.25,
        stopLossPct: 0.08,
        dailyMaxLossPct: 0.2,
        riskPreference: 'aggressive',
        decisionEnabled: true,
        allowEarlyReduce: false,
      });

      const res = await engine.processWhaleFill(
        makeFill({ tid: 2001, side: 'B', sz: '2.0', px: '2000' }),
      );
      const iocOrder = res.generatedOrders.find((o) => o.orderType === 'ioc_limit');
      assert.ok(iocOrder, '应生成开仓 IOC 单');
      assert.equal(Number(iocOrder!.sz), 0.1875, '1.25x 放大必须被用户 0.25 保证金比例硬上限截断在 75 USDC');
    } finally {
      mockServer.closeAllConnections();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('16. 订阅创建/改参/切策略/暂停恢复/停止平仓全面触发用户操作日志且写盘失败不阻断业务', async () => {
    const capturedLogs: UserOperationLogInput[] = [];
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });

    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: (input) => {
        capturedLogs.push(input);
        return true;
      },
    });

    // 1) 创建订阅 -> subscribe_koi
    const sub = await engine.createSubscription({
      userId: 'user-ops-1',
      copyAccountId: 'acc-ops-1',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '50',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.25,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.15,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 2) 修改风控参数与风险偏好 -> update_risk_params
    await engine.updateSubscription(sub.id, { maxLeverage: 3, riskPreference: 'conservative' });

    // 3) 切换决策模型开关 -> toggle_strategy
    await engine.updateSubscription(sub.id, { decisionEnabled: false });

    // 4) 暂停订阅 -> pause_sub
    await engine.updateSubscription(sub.id, { status: 'paused' });

    // 5) 恢复订阅 -> resume_sub
    await engine.updateSubscription(sub.id, { status: 'active' });

    // 开一笔仓位再一键停止平仓 -> manual_close + unsubscribe_koi
    await engine.processWhaleFill(makeFill({ tid: 3001, side: 'B', sz: '1.0', px: '2000' }));
    const stopRes = await engine.stopSubscription(sub.id);
    assert.equal(stopRes.closedOrders.length, 1);

    const opTypes = capturedLogs.map((l) => l.operationType);
    assert.deepEqual(opTypes, [
      'subscribe_koi',
      'update_risk_params',
      'toggle_strategy',
      'pause_sub',
      'resume_sub',
      'manual_close',
      'unsubscribe_koi',
    ]);

    // 校验每条记录都符合 CH 落盘行结构，且前后状态清晰脱敏
    for (const item of capturedLogs) {
      assert.equal(item.userId, 'user-ops-1');
      assert.equal(item.subscriptionId, sub.id);
      const row = buildUserOperationLogRow(item);
      assert.equal(row.copy_account_address, COPY_ADDR.toLowerCase());
      assert.equal(row.network, 'testnet');
    }
    const riskLog = capturedLogs.find((l) => l.operationType === 'update_risk_params')!;
    assert.deepEqual(riskLog.beforeState, { maxLeverage: 5, riskPreference: 'balanced' });
    assert.deepEqual(riskLog.afterState, { maxLeverage: 3, riskPreference: 'conservative' });

    // 6) 故障容错验证：真实 recordUserOperationLog 下层 ClickHouse 抛错时，只告警不阻断任何业务操作
    const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const failingCh = {
      insert: async () => {
        throw new Error('CH_COPY_ENGINE_DOWN');
      },
    } as unknown as NonNullable<RecordUserOperationLogOptions['clickhouse']>;

    const faultEngine = new CopyEngine({
      config: makeTestConfig(),
      repo: new InMemoryEngineRepository(),
      adapter: new DryRunExecutionAdapter({ initialEquityUsdc: 1000 }),
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      onOperationLogWarn: (message, meta) => warns.push({ message, meta }),
      operationLogRecorder: (input) =>
        recordUserOperationLog(input, {
          clickhouse: failingCh,
          onWarn: (message, meta) => warns.push({ message, meta }),
        }),
    });

    const sub2 = await faultEngine.createSubscription({
      userId: 'user-fault',
      copyAccountId: 'acc-fault',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '20',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.25,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });
    const paused = await faultEngine.updateSubscription(sub2.id, { status: 'paused' });
    assert.equal(paused.status, 'paused');
    const stopped = await faultEngine.stopSubscription(sub2.id);
    assert.equal(stopped.subscription.status, 'stopped');

    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(warns.length >= 3, `期望至少捕获 3 次写盘失败告警，实际 ${warns.length}`);
    assert.ok(warns.every((w) => String(w.meta?.err ?? '').includes('CH_COPY_ENGINE_DOWN')));
  });

  it('提案 1 执行层改良：单边不利追高护栏 + 防接飞刀反向极端插针下限 + whalePx 锚定 IoC 限价 + 平仓永久豁免直通铁律', async () => {
    // 1. 纯函数单测：min(modelBand, userMaxOpenSlippage) 联动（含 riskLevel 自适应与显式 maxOpenSlippageBps）
    assert.equal(
      resolveEffectiveOpenSlippageBps(50, { called: false, degraded: false, riskLevel: 2 }),
      50,
    );
    assert.equal(
      resolveEffectiveOpenSlippageBps(50, {
        called: true,
        degraded: false,
        riskLevel: 2,
        maxOpenSlippageBps: 30,
      }),
      30,
    );
    assert.equal(
      resolveEffectiveOpenSlippageBps(50, {
        called: true,
        degraded: false,
        riskLevel: 2,
        maxOpenSlippageBps: 120,
      }),
      50,
    );
    assert.equal(
      resolveEffectiveOpenSlippageBps(50, { called: true, degraded: false, riskLevel: 4 }),
      30,
    );
    assert.equal(DEFAULT_ANTI_KNIFE_REVERSAL_BPS, 200);

    // 2. 纯函数单测：开多（有利回踩放行 / 不利追高拦截 / 暴跌穿 -2% 拒接飞刀）
    const longFavorableDip = evaluateOpenSlippageGuard({
      isBuy: true,
      whalePx: 2000,
      liveMid: 1986, // 回踩 -0.7%（有利且未破 -2% 飞刀下限）
      effectiveMaxOpenSlippageBps: 50,
    });
    assert.equal(longFavorableDip.allowed, true);
    assert.equal(longFavorableDip.reason, 'ok');
    assert.ok(longFavorableDip.adverseDriftRatio < 0);

    const longAdverseChase = evaluateOpenSlippageGuard({
      isBuy: true,
      whalePx: 2000,
      liveMid: 2014, // 不利追高 +0.7% > +0.5%
      effectiveMaxOpenSlippageBps: 50,
    });
    assert.equal(longAdverseChase.allowed, false);
    assert.equal(longAdverseChase.reason, 'adverse_open_slippage_exceeded');

    const longFallingKnife = evaluateOpenSlippageGuard({
      isBuy: true,
      whalePx: 2000,
      liveMid: 1950, // 暴跌 -2.5% < -2.0% 极端插针飞刀
      effectiveMaxOpenSlippageBps: 50,
    });
    assert.equal(longFallingKnife.allowed, false);
    assert.equal(longFallingKnife.reason, 'anti_knife_extreme_reversal');

    // 3. 纯函数单测：开空（多空 100% 对称）
    const shortFavorableBounce = evaluateOpenSlippageGuard({
      isBuy: false,
      whalePx: 2000,
      liveMid: 2016, // 反弹 +0.8%（做空成本更优，且未穿 +2% 反向插针）
      effectiveMaxOpenSlippageBps: 50,
    });
    assert.equal(shortFavorableBounce.allowed, true);
    assert.ok(shortFavorableBounce.adverseDriftRatio < 0);

    const shortAdverseChase = evaluateOpenSlippageGuard({
      isBuy: false,
      whalePx: 2000,
      liveMid: 1986, // 已经跌去 -0.7%（追空不利滑点 +70bps > 50bps）
      effectiveMaxOpenSlippageBps: 50,
    });
    assert.equal(shortAdverseChase.allowed, false);
    assert.equal(shortAdverseChase.reason, 'adverse_open_slippage_exceeded');

    const shortReversalSpike = evaluateOpenSlippageGuard({
      isBuy: false,
      whalePx: 2000,
      liveMid: 2050, // 反向暴涨 +2.5% 拒接反向空单飞刀
      effectiveMaxOpenSlippageBps: 50,
    });
    assert.equal(shortReversalSpike.allowed, false);
    assert.equal(shortReversalSpike.reason, 'anti_knife_extreme_reversal');

    // 4. 引擎端到端主网集成测试：锚定 whalePx 下单 + 拦截追高/飞刀 + 平仓/反手平旧仓永久豁免直通
    const submittedOrders: ExecuteIocOrderParams[] = [];
    let currentMid = 1986; // 相对 whalePx=2000 有利回踩 -0.7%
    const innerAdapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const recordingAdapter: ExecutionAdapter = {
      mode: 'dry_run',
      resolveAsset: (network, coin) => innerAdapter.resolveAsset(network, coin),
      getAllMids: async () => ({ ETH: String(currentMid) }),
      getWhaleSnapshot: (network, whaleAddress) => innerAdapter.getWhaleSnapshot(network, whaleAddress),
      getAccountSnapshot: (network, copyAccountAddress) =>
        innerAdapter.getAccountSnapshot(network, copyAccountAddress),
      getOpenOrders: (network, copyAccountAddress) =>
        innerAdapter.getOpenOrders(network, copyAccountAddress),
      placeIocOrder: async (params) => {
        submittedOrders.push(params);
        return innerAdapter.placeIocOrder(params);
      },
      placeStopLossOrder: (params) => innerAdapter.placeStopLossOrder(params),
      cancelOrders: (params) => innerAdapter.cancelOrders(params),
    };

    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1, maxOpenSlippageBps: 40 });
    const repo = new InMemoryEngineRepository();
    const infoLogs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const engine = new CopyEngine({
      config: makeTestConfig({ network: 'mainnet', openSlippageBps: 50 }),
      repo,
      adapter: recordingAdapter,
      decisionEvaluator: spy.evaluator,
      logger: {
        info: (obj, msg) => infoLogs.push({ obj, msg }),
        warn: () => {},
        error: () => {},
      },
      operationLogRecorder: () => true,
    });

    await engine.createSubscription({
      userId: 'u-prop1',
      copyAccountId: 'acc-prop1',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'mainnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '50',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.25,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.15,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    const ethSpec = await innerAdapter.resolveAsset('mainnet', 'ETH');

    // 4a. 有利回踩 -0.7% 放行开多，且 IoC 限价严格锚定 whalePx=2000 * (1 + 40/10000) = 2008（受模型 40bps 收紧），绝非 liveMid 锚定
    currentMid = 1986;
    const dipRes = await engine.processWhaleFill(
      makeFill({ network: 'mainnet', tid: 5001, side: 'B', sz: '1.0', px: '2000', dir: 'Open Long' }),
    );
    assert.equal(dipRes.executedSubscriptionIds.length, 1);
    assert.equal(submittedOrders.length, 1);
    const expectedAnchorLimit = calculateProtectedLimitPrice({
      refPx: 2000,
      isBuy: true,
      slippageBps: 40,
      szDecimals: ethSpec.szDecimals,
    });
    assert.equal(submittedOrders[0]?.limitPx, expectedAnchorLimit.pxStr);

    // 4b. 模型收紧至 40bps，市场不利追高 +45bps (liveMid=2009 > 2000*1.004) -> 精准拒绝加仓
    currentMid = 2009;
    const chaseRes = await engine.processWhaleFill(
      makeFill({ network: 'mainnet', tid: 5002, side: 'B', sz: '0.5', px: '2000', dir: 'Open Long' }),
    );
    assert.equal(chaseRes.executedSubscriptionIds.length, 0);
    assert.equal(submittedOrders.length, 1);
    assert.ok(
      infoLogs.some((w) => w.obj.reason === 'adverse_open_slippage_exceeded' || w.msg.includes('单边不利追高')),
      '不利追高拦截必须记录 adverse_open_slippage_exceeded 审计日志',
    );

    // 4c. 暴跌 -2.5% 极端插针（liveMid=1950）-> 防接飞刀精准拒绝加仓
    currentMid = 1950;
    const knifeRes = await engine.processWhaleFill(
      makeFill({ network: 'mainnet', tid: 5003, side: 'B', sz: '0.5', px: '2000', dir: 'Open Long' }),
    );
    assert.equal(knifeRes.executedSubscriptionIds.length, 0);
    assert.equal(submittedOrders.length, 1);
    assert.ok(
      infoLogs.some((w) => w.obj.reason === 'anti_knife_extreme_reversal' || w.msg.includes('防接飞刀')),
      '极端插针拒接飞刀必须记录 anti_knife_extreme_reversal 审计日志',
    );

    // 4d. 极端插针 -10% (liveMid=1800) 下鲸鱼平仓：平仓腿必须永久豁免直通且绝不调用决策助手！
    const callsBeforeClose = spy.calls.length;
    currentMid = 1800;
    const closeRes = await engine.processWhaleFill(
      makeFill({ network: 'mainnet', tid: 5004, side: 'A', sz: '2.0', px: '2000', dir: 'Close Long' }),
    );
    assert.equal(closeRes.executedSubscriptionIds.length, 1);
    assert.equal(spy.calls.length, callsBeforeClose, '平仓腿绝不允许调用决策助手');
    assert.equal(submittedOrders.length, 2);
    assert.equal(submittedOrders[1]?.reduceOnly, true);
  });

  it('评审 P1-1 热修：实盘完整透传 portfolioContext 与血缘字段（userId/subscriptionId/startPosition/dir/tid/oid/whaleLeverage）', async () => {
    // 1. 纯函数验证：空仓零重叠默认锁死 1.0x；显式开启 maxDecisionMultiplier=1.25 后 non-conservative 为 1.25x、conservative 恒锁 1.0x
    const emptyDefaultBalanced = buildLivePortfolioContext({
      accountSnap: {
        address: COPY_ADDR,
        accountValueUsdc: 1000,
        withdrawableUsdc: 1000,
        totalMarginUsedUsdc: 0,
        positions: [],
        timeMs: Date.now(),
      },
      sub: { riskPreference: 'balanced', dailyMaxLossPct: 0.1 },
      coin: 'ETH',
      isBuy: true,
      dayStartEquityUsdc: 1000,
    });
    assert.equal(emptyDefaultBalanced.userMaxAllowedMultiplier, 1.0);

    const emptyBalanced = buildLivePortfolioContext({
      accountSnap: {
        address: COPY_ADDR,
        accountValueUsdc: 1000,
        withdrawableUsdc: 1000,
        totalMarginUsedUsdc: 0,
        positions: [],
        timeMs: Date.now(),
      },
      sub: { riskPreference: 'balanced', dailyMaxLossPct: 0.1 },
      coin: 'ETH',
      isBuy: true,
      dayStartEquityUsdc: 1000,
      maxDecisionMultiplier: 1.25,
    });
    assert.equal(emptyBalanced.sameAssetExistingExposurePct, 0);
    assert.equal(emptyBalanced.sameDirectionExposurePct, 0);
    assert.equal(emptyBalanced.totalMarginUtilizationPct, 0);
    assert.equal(emptyBalanced.dailyPnlPct, 0);
    assert.equal(emptyBalanced.dailyMaxLossPct, 0.1);
    assert.equal(emptyBalanced.distanceToDailyCircuitBreakerPct, 1);
    assert.equal(emptyBalanced.userMaxAllowedMultiplier, 1.25);

    const emptyConservative = buildLivePortfolioContext({
      accountSnap: {
        address: COPY_ADDR,
        accountValueUsdc: 1000,
        withdrawableUsdc: 1000,
        totalMarginUsedUsdc: 0,
        positions: [],
        timeMs: Date.now(),
      },
      sub: { riskPreference: 'conservative', dailyMaxLossPct: 0.1 },
      coin: 'ETH',
      isBuy: true,
      dayStartEquityUsdc: 1000,
    });
    assert.equal(emptyConservative.userMaxAllowedMultiplier, 1.0);

    // 2. 端到端 CopyEngine：真实敞口 + 当日回撤 + 熔断归零 + 血缘透传（open / add / flip）
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });
    const engine = new CopyEngine({
      config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const sub = await engine.createSubscription({
      userId: 'user-p1-ctx',
      copyAccountId: 'acc-p1-ctx',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 日初基准已由 createSubscription 记录为 1000；现模拟当日回撤至 920（-8%，距 10% 熔断仅剩 20%），
    // 且账户已持有多仓 ETH(margin 200)、多仓 BTC(margin 300)、空仓 SOL(margin 100)
    adapter.setSimAccountState(COPY_ADDR, 920, [
      { coin: 'ETH', szi: 0.5, entryPx: 2000, leverageValue: 5, marginUsedUsdc: 200 },
      { coin: 'BTC', szi: 0.01, entryPx: 90000, leverageValue: 3, marginUsedUsdc: 300 },
      { coin: 'SOL', szi: -5, entryPx: 100, leverageValue: 5, marginUsedUsdc: 100 },
    ]);
    adapter.setSimWhaleSnapshot({
      address: WHALE_ADDR,
      accountValueUsdc: 50_000,
      withdrawableUsdc: 40_000,
      positions: [{ coin: 'ETH', szi: 2.0, entryPx: 2000, leverageValue: 7 }],
      timeMs: Date.now(),
    });

    await engine.processWhaleFill(
      makeFill({
        tid: 6001,
        oid: 778899,
        side: 'B',
        sz: '2.0',
        px: '2000',
        dir: 'Open Long',
      }),
    );

    assert.equal(spy.requests.length, 1);
    const req1 = spy.requests[0]!;
    assert.equal(req1.userId, sub.userId);
    assert.equal(req1.subscriptionId, sub.id);
    assert.equal(req1.tid, 6001);
    assert.equal(req1.oid, 778899);
    assert.equal(req1.startPosition, 0);
    assert.equal(req1.dir, 'Open Long');
    assert.equal(req1.whaleLeverage, 7);
    assert.ok(req1.portfolioContext, '必须透传 portfolioContext');
    assert.equal(req1.portfolioContext!.openPositionsCount, 3);
    assert.ok(
      Math.abs(req1.portfolioContext!.totalMarginUtilizationPct - 600 / 920) < 1e-5,
      `总保证金占比应为 600/920，实际 ${req1.portfolioContext!.totalMarginUtilizationPct}`,
    );
    assert.ok(
      Math.abs(req1.portfolioContext!.sameDirectionExposurePct - 500 / 920) < 1e-5,
      `同向多仓占比应为 500/920，实际 ${req1.portfolioContext!.sameDirectionExposurePct}`,
    );
    assert.ok(
      Math.abs(req1.portfolioContext!.sameAssetExistingExposurePct - 200 / 920) < 1e-5,
      `同标的 ETH 占比应为 200/920，实际 ${req1.portfolioContext!.sameAssetExistingExposurePct}`,
    );
    assert.equal(req1.portfolioContext!.dailyPnlPct, -0.08);
    assert.equal(req1.portfolioContext!.dailyMaxLossPct, 0.1);
    assert.equal(req1.portfolioContext!.distanceToDailyCircuitBreakerPct, 0.2);
    assert.equal(req1.portfolioContext!.userMaxAllowedMultiplier, 1.25);

    // 模拟跌破单日熔断线（权益 880 -> -12% <= -10%）+ add 透传非零 startPosition
    adapter.setSimAccountState(COPY_ADDR, 880, [
      { coin: 'ETH', szi: 0.6, entryPx: 2000, leverageValue: 5, marginUsedUsdc: 240 },
    ]);
    await engine.processWhaleFill(
      makeFill({
        tid: 6002,
        side: 'B',
        sz: '1.0',
        px: '2000',
        dir: 'Open Long',
      }),
    );
    assert.equal(spy.requests.length, 2);
    const req2 = spy.requests[1]!;
    assert.equal(req2.action, 'add');
    assert.equal(req2.startPosition, 2);
    assert.equal(req2.tid, 6002);
    assert.equal(req2.portfolioContext!.dailyPnlPct, -0.12);
    assert.equal(req2.portfolioContext!.distanceToDailyCircuitBreakerPct, 0);

    // 模拟 flip 反手：先平多（不调决策）再开空（调决策，透传 startPosition=3 与 dir='Long > Short'）
    await engine.processWhaleFill(
      makeFill({
        tid: 6003,
        side: 'A',
        sz: '5.0',
        px: '2000',
        dir: 'Long > Short',
      }),
    );
    assert.equal(spy.requests.length, 3);
    const req3 = spy.requests[2]!;
    assert.equal(req3.action, 'open');
    assert.equal(req3.side, 'sell');
    assert.equal(req3.startPosition, 3);
    assert.equal(req3.dir, 'Long > Short');
    assert.equal(req3.tid, 6003);

    // 3. 契约校验：经由真实 HttpDecisionClient（含 EvaluateRequestSchema.parse）发出的请求必须完整携带上述字段且 0 报错
    let receivedBody: Record<string, unknown> | null = null;
    const mockDecisionServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            decisionId: 'd-ctx-check',
            signalId: String(receivedBody.signalId ?? 'sig'),
            action: 'follow',
            sizeMultiplier: 1.0,
            riskLevel: 2,
            shadowMode: false,
            degradedToRuleLayer: false,
            reason: 'ok',
            modelVersion: 'v3-test',
            latencyMs: 12,
            ruleLayer: { passed: true, hardVeto: false, vetoReason: null, baseScore: 90, baseSizeMultiplier: 1 },
            shadowModel: {
              executed: true,
              timedOut: false,
              latencyMs: 10,
              model: 'gemini-decision-2',
              followProbability: 0.85,
              riskScore1To5: 2,
              suggestedSizeMultiplier: 1.0,
              marketRegime: 'trend_up',
              errorMessage: null,
            },
            evaluatedAt: new Date(0).toISOString(),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => mockDecisionServer.listen(0, '127.0.0.1', resolve));
    const serverPort = (mockDecisionServer.address() as { port: number }).port;

    try {
      const httpClient = new HttpDecisionClient({
        baseUrl: `http://127.0.0.1:${serverPort}`,
        logger: { warn: () => {} },
      });
      const httpAdapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
      const httpEngine = new CopyEngine({
        config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
        repo: new InMemoryEngineRepository(),
        adapter: httpAdapter,
        decisionEvaluator: httpClient,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        operationLogRecorder: () => true,
      });
      const httpSub = await httpEngine.createSubscription({
        userId: 'user-http-ctx',
        copyAccountId: 'acc-http-ctx',
        copyAccountAddress: COPY_ADDR,
        whaleAddress: WHALE_ADDR,
        network: 'testnet',
        copyMode: 'fixed_amount',
        fixedMarginUsdc: '40',
        proportionalRatio: 1,
        maxLeverage: 5,
        maxSingleMarginRatio: 0.5,
        stopLossPct: 0.08,
        dailyMaxLossPct: 0.1,
        riskPreference: 'balanced',
        decisionEnabled: true,
        allowEarlyReduce: false,
      });
      httpAdapter.setSimAccountState(COPY_ADDR, 950, [
        { coin: 'ETH', szi: 0.25, entryPx: 2000, leverageValue: 5, marginUsedUsdc: 100 },
      ]);
      const res = await httpEngine.processWhaleFill(
        makeFill({ tid: 6100, oid: 889900, side: 'B', sz: '1.0', px: '2000', dir: 'Open Long' }),
      );
      assert.equal(res.executedSubscriptionIds.length, 1);
      assert.ok(receivedBody !== null);
      assert.equal(receivedBody!['userId'], httpSub.userId);
      assert.equal(receivedBody!['subscriptionId'], httpSub.id);
      assert.equal(receivedBody!['tid'], 6100);
      assert.equal(receivedBody!['oid'], 889900);
      assert.equal(receivedBody!['startPosition'], 0);
      assert.equal(receivedBody!['dir'], 'Open Long');
      const sentCtx = receivedBody!['portfolioContext'] as Record<string, unknown>;
      assert.equal(sentCtx['dailyMaxLossPct'], 0.1);
      assert.equal(sentCtx['dailyPnlPct'], -0.05);
      assert.equal(sentCtx['distanceToDailyCircuitBreakerPct'], 0.5);
      assert.equal(sentCtx['userMaxAllowedMultiplier'], 1.25);
    } finally {
      mockDecisionServer.closeAllConnections();
      await new Promise<void>((resolve) => mockDecisionServer.close(() => resolve()));
    }
  });

  it('评审 P1-2 热修：实盘执行层对 conservative 订阅强制二次硬封顶 <= 1.0x（纵深防御）', async () => {
    // 上游故意异常返回 follow + 1.25x，检验执行层对 conservative 强制截断至 1.0x，而 balanced 仍允许 1.25x
    const boostSpy = createSpyDecision({ action: 'follow', sizeMultiplier: 1.25 });

    // 1) conservative 订阅：fixedMargin=40, 5x, ETH=2000 -> 1.0x 应为 0.1 ETH（绝不可被放大到 0.125 ETH）
    const consAdapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const consEngine = new CopyEngine({
      config: makeTestConfig(),
      repo: new InMemoryEngineRepository(),
      adapter: consAdapter,
      decisionEvaluator: boostSpy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });
    await consEngine.createSubscription({
      userId: 'user-cons-cap',
      copyAccountId: 'acc-cons-cap',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'conservative',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    const consRes = await consEngine.processWhaleFill(
      makeFill({ tid: 7001, side: 'B', sz: '2.0', px: '2000', dir: 'Open Long' }),
    );
    assert.equal(boostSpy.requests[0]?.portfolioContext?.userMaxAllowedMultiplier, 1.0);
    const consIoc = consRes.generatedOrders.find((o) => o.orderType === 'ioc_limit');
    assert.ok(consIoc, '应生成开仓 IOC 单');
    assert.equal(
      Number(consIoc!.sz),
      0.1,
      'conservative 档执行层必须二次硬封顶 1.0x (0.1 ETH)，绝不能放大到 1.25x (0.125 ETH)',
    );

    // 2) 对照：显式开启 maxDecisionMultiplier=1.25 时 balanced 档允许合法 1.25x 放大 (0.125 ETH)
    const balAdapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const balEngine = new CopyEngine({
      config: makeTestConfig({ maxDecisionMultiplier: 1.25 }),
      repo: new InMemoryEngineRepository(),
      adapter: balAdapter,
      decisionEvaluator: boostSpy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });
    await balEngine.createSubscription({
      userId: 'user-bal-boost',
      copyAccountId: 'acc-bal-boost',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    const balRes = await balEngine.processWhaleFill(
      makeFill({ tid: 7002, side: 'B', sz: '2.0', px: '2000', dir: 'Open Long' }),
    );
    const balIoc = balRes.generatedOrders.find((o) => o.orderType === 'ioc_limit');
    assert.ok(balIoc, '应生成开仓 IOC 单');
    assert.equal(Number(balIoc!.sz), 0.125, 'balanced 档允许合法 1.25x 放大 (0.125 ETH)');

    // 3) 验证 conservative 在上游返回 reduce 0.5x 时保持 0.5x (0.05 ETH)，不会被拉升
    const reduceSpy = createSpyDecision({ action: 'reduce', sizeMultiplier: 0.5 });
    const consReduceAdapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const consReduceEngine = new CopyEngine({
      config: makeTestConfig(),
      repo: new InMemoryEngineRepository(),
      adapter: consReduceAdapter,
      decisionEvaluator: reduceSpy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });
    await consReduceEngine.createSubscription({
      userId: 'user-cons-reduce',
      copyAccountId: 'acc-cons-reduce',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'conservative',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });
    const consReduceRes = await consReduceEngine.processWhaleFill(
      makeFill({ tid: 7003, side: 'B', sz: '2.0', px: '2000', dir: 'Open Long' }),
    );
    const consReduceIoc = consReduceRes.generatedOrders.find((o) => o.orderType === 'ioc_limit');
    assert.equal(Number(consReduceIoc!.sz), 0.05, 'conservative 档减仓 0.5x 应保持 0.05 ETH');
  });

  it('v3.1 实盘默认锁死 1.0x：balanced / aggressive 在默认配置下即使上游返回 1.25x 也强制封顶 <= 1.0x', async () => {
    const boostSpy = createSpyDecision({ action: 'follow', sizeMultiplier: 1.25 });
    const defaultAdapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const defaultEngine = new CopyEngine({
      config: makeTestConfig(),
      repo: new InMemoryEngineRepository(),
      adapter: defaultAdapter,
      decisionEvaluator: boostSpy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    await defaultEngine.createSubscription({
      userId: 'user-default-cap',
      copyAccountId: 'acc-default-cap',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'aggressive',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    const res = await defaultEngine.processWhaleFill(
      makeFill({ tid: 7101, side: 'B', sz: '2.0', px: '2000', dir: 'Open Long' }),
    );
    assert.equal(boostSpy.requests[0]?.portfolioContext?.userMaxAllowedMultiplier, 1.0);
    const ioc = res.generatedOrders.find((o) => o.orderType === 'ioc_limit');
    assert.ok(ioc);
    assert.equal(Number(ioc!.sz), 0.1, '默认配置下 aggressive 也必须被锁死在 1.0x (0.1 ETH)');
  });

  it('按需冲突隔离 1：不同币种共享主资金账户零子账户创建、零隔离划转', async () => {
    const WHALE_B = '0x4444444444444444444444444444444444444444' as const;
    let isolateCalls = 0;
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });
    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      accountSignerProvider: {
        async getCopyAccountSigner() {
          throw new Error('not used');
        },
        async isolateConflictAccount() {
          isolateCalls += 1;
          throw new Error('不同币种绝不应触发冲突隔离');
        },
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    await engine.createSubscription({
      userId: 'user-shared',
      copyAccountId: 'funding-main',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });
    await engine.createSubscription({
      userId: 'user-shared',
      copyAccountId: 'funding-main',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_B,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    const r1 = await engine.processWhaleFill(
      makeFill({ tid: 8001, coin: 'ETH', side: 'B', sz: '1.0', px: '2000', dir: 'Open Long' }),
    );
    const r2 = await engine.processWhaleFill({
      ...makeFill({ tid: 8002, coin: 'BTC', side: 'A', sz: '0.1', px: '60000', dir: 'Open Short' }),
      whaleAddress: WHALE_B,
    });
    assert.equal(r1.executedSubscriptionIds.length, 1);
    assert.equal(r2.executedSubscriptionIds.length, 1);
    assert.equal(isolateCalls, 0, 'ETH 与 BTC 不同币种共享主资金账户不得触发隔离');
    assert.equal(r1.generatedOrders[0]?.copyAccountAddress, COPY_ADDR);
    assert.equal(r2.generatedOrders[0]?.copyAccountAddress, COPY_ADDR);
  });

  it('按需冲突隔离 2：同币种冲突自动溢出至隔离子账户，平仓后自动清空路由并回收资金', async () => {
    const WHALE_B = '0x4444444444444444444444444444444444444444' as const;
    const ISO_ADDR = '0x5555555555555555555555555555555555555555' as const;
    const isolateCalls: Array<{ coin: string; excludeAccountIds?: string[] }> = [];
    const reclaimCalls: Array<{ accountId: string; userId: string }> = [];
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    adapter.setSimAccountState(ISO_ADDR, 200, []);
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });
    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      accountSignerProvider: {
        async getCopyAccountSigner() {
          throw new Error('not used');
        },
        async isolateConflictAccount(p) {
          isolateCalls.push({ coin: p.coin, excludeAccountIds: p.excludeAccountIds });
          return {
            copyAccount: { id: 'iso-acc-1', address: ISO_ADDR },
            reused: false,
            transferredUsdc: '55.00',
            builderFeeApproved: true,
          };
        },
        async reclaimIsolatedAccount(p) {
          reclaimCalls.push(p);
          return { copyAccountId: p.accountId, reclaimedAmountUsdc: '200.00' };
        },
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const subA = await engine.createSubscription({
      userId: 'user-iso',
      copyAccountId: 'funding-main',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });
    const subB = await engine.createSubscription({
      userId: 'user-iso',
      copyAccountId: 'funding-main',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_B,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    // 1) subA 先在主资金账户开多 ETH（0 隔离）
    const openA = await engine.processWhaleFill(
      makeFill({ tid: 8101, coin: 'ETH', side: 'B', sz: '1.0', px: '2000', dir: 'Open Long' }),
    );
    assert.equal(openA.generatedOrders[0]?.copyAccountAddress, COPY_ADDR);
    assert.equal(isolateCalls.length, 0);

    // 2) subB 也开空 ETH -> 触发冲突隔离，自动溢出至 ISO_ADDR（绝不抵消 subA）
    const openB = await engine.processWhaleFill({
      ...makeFill({ tid: 8102, coin: 'ETH', side: 'A', sz: '1.0', px: '2000', dir: 'Open Short' }),
      whaleAddress: WHALE_B,
    });
    assert.equal(isolateCalls.length, 1);
    assert.equal(isolateCalls[0]?.coin, 'ETH');
    assert.ok(isolateCalls[0]?.excludeAccountIds?.includes('funding-main'));
    assert.equal(openB.generatedOrders[0]?.copyAccountAddress, ISO_ADDR);

    // 确认 DB 持久化了 coinAccountRoutes
    const reloadedB = await repo.getSubscriptionById(subB.id);
    assert.equal(reloadedB?.coinAccountRoutes?.ETH?.accountAddress, ISO_ADDR);

    // 3) subB 平空 ETH -> 精准路由至 ISO_ADDR、清空路由并触发资金回收
    const closeB = await engine.processWhaleFill({
      ...makeFill({ tid: 8103, coin: 'ETH', side: 'B', sz: '1.0', px: '1980', dir: 'Close Short' }),
      whaleAddress: WHALE_B,
    });
    assert.equal(closeB.generatedOrders[0]?.copyAccountAddress, ISO_ADDR);
    await new Promise((resolve) => setImmediate(resolve));
    const afterCloseB = await repo.getSubscriptionById(subB.id);
    assert.deepEqual(afterCloseB?.coinAccountRoutes, {});
    assert.equal(reclaimCalls.length, 1);
    assert.equal(reclaimCalls[0]?.accountId, 'iso-acc-1');
    // subA 仍在主资金账户正常持仓不受任何影响
    assert.ok(engine.getFollowerPosition(subA.id, 'ETH'));
  });

  it('按需冲突隔离 3：共享主资金账户停止其中一个订阅时，绝不误平另一订阅的持仓', async () => {
    const WHALE_B = '0x4444444444444444444444444444444444444444' as const;
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });
    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      operationLogRecorder: () => true,
    });

    const subA = await engine.createSubscription({
      userId: 'user-stop-shared',
      copyAccountId: 'funding-main',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_ADDR,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });
    const subB = await engine.createSubscription({
      userId: 'user-stop-shared',
      copyAccountId: 'funding-main',
      copyAccountAddress: COPY_ADDR,
      whaleAddress: WHALE_B,
      network: 'testnet',
      copyMode: 'fixed_amount',
      fixedMarginUsdc: '40',
      proportionalRatio: 1,
      maxLeverage: 5,
      maxSingleMarginRatio: 0.5,
      stopLossPct: 0.08,
      dailyMaxLossPct: 0.1,
      riskPreference: 'balanced',
      decisionEnabled: true,
      allowEarlyReduce: false,
    });

    await engine.processWhaleFill(
      makeFill({ tid: 8201, coin: 'ETH', side: 'B', sz: '1.0', px: '2000', dir: 'Open Long' }),
    );
    await engine.processWhaleFill({
      ...makeFill({ tid: 8202, coin: 'BTC', side: 'B', sz: '0.05', px: '60000', dir: 'Open Long' }),
      whaleAddress: WHALE_B,
    });

    const stopA = await engine.stopSubscription(subA.id);
    assert.deepEqual(
      stopA.closedOrders.map((o) => o.coin),
      ['ETH'],
      '停止订阅 A 时只允许平掉 A 认领的 ETH，绝不能误平 B 的 BTC',
    );
    assert.equal(engine.getFollowerPosition(subA.id, 'ETH'), undefined);
    assert.ok(engine.getFollowerPosition(subB.id, 'BTC'), '订阅 B 的 BTC 必须完好保留');
  });
});
