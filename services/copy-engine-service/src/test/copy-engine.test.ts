import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import type { ExecutionReportEvent, WhaleFillEvent } from '@echelonfi/contracts';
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
} from '../clients/execution-adapter.js';
import type { CopyEngineConfig } from '../config.js';
import { WhaleSignalClassifier } from '../domain/signal-classifier.js';
import {
  calculateOpenSizing,
  calculateProtectedLimitPrice,
  calculateStopLossPrices,
  floorToDecimals,
} from '../domain/sizing.js';
import { CopyEngine, type StreamPublisher } from '../engine/copy-engine.js';
import { PositionReconciler } from '../engine/reconciler.js';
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
    decisionTimeoutMs: 250,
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
    network: 'testnet',
    whaleAddress: WHALE_ADDR,
    coin: overrides.coin ?? 'ETH',
    side: overrides.side,
    dir: overrides.dir,
    px: overrides.px,
    sz: overrides.sz,
    tid: overrides.tid,
    fillTimeMs: overrides.fillTimeMs ?? Date.now() + overrides.tid * 1000,
    ingestedAtMs: Date.now(),
  };
}

function createSpyDecision(fixedOutcome?: Partial<DecisionOutcome>) {
  const calls: Array<{ signalId: string; action: 'open' | 'add'; coin: string; side: string }> = [];
  const evaluator: DecisionEvaluator = {
    async evaluateOpenOrAdd(req) {
      calls.push({
        signalId: req.signalId,
        action: req.action,
        coin: req.coin,
        side: req.side,
      });
      return {
        called: true,
        degraded: false,
        action: fixedOutcome?.action ?? 'follow',
        sizeMultiplier: fixedOutcome?.sizeMultiplier ?? 1,
        riskLevel: fixedOutcome?.riskLevel ?? 2,
        reason: fixedOutcome?.reason ?? 'ok',
        latencyMs: 5,
      };
    },
  };
  return { evaluator, calls };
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

  it('3. 【硬性底线】reduce / close / flip平仓段 绝不调用 decision-service，open / add 正常调用且超时降级放行', async () => {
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

    // 验证 HttpDecisionClient 运行时强守卫与超时降级放行
    const slowServer = http.createServer((_req, res) => {
      setTimeout(() => {
        res.statusCode = 200;
        res.end('{}');
      }, 300);
    });
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const port = (slowServer.address() as { port: number }).port;

    try {
      const httpDecision = new HttpDecisionClient({
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 40,
        logger: { warn: () => {} },
      });

      const degraded = await httpDecision.evaluateOpenOrAdd({
        signalId: 'sig-timeout',
        network: 'testnet',
        whaleAddress: WHALE_ADDR,
        whaleTier: 'A',
        whaleStatus: 'whitelisted',
        coin: 'ETH',
        action: 'open',
        side: 'buy',
        whalePx: '2000',
        whaleSz: '1',
        riskPreference: 'balanced',
      });
      assert.equal(degraded.degraded, true);
      assert.equal(degraded.action, 'follow');
      assert.equal(degraded.sizeMultiplier, 1);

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
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it('4. 反手 (flip) 自动拆为先平后开：先不调决策平净旧仓与撤止损，再调决策开反向新仓并挂新止损', async () => {
    const repo = new InMemoryEngineRepository();
    const adapter = new DryRunExecutionAdapter({ initialEquityUsdc: 1000 });
    const spy = createSpyDecision({ action: 'follow', sizeMultiplier: 1 });

    const engine = new CopyEngine({
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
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
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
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
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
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
      config: makeTestConfig(),
      repo,
      adapter,
      decisionEvaluator: spy.evaluator,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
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
});
