import crypto from 'node:crypto';
import { formatSize } from '@nktkas/hyperliquid/utils';
import {
  REDIS_STREAMS,
  type CreateSubscriptionRequest,
  type ExecutionReportEvent,
  type NetworkMode,
  type UpdateSubscriptionRequest,
  type WhaleFillEvent,
} from '@echelonfi/contracts';
import { AppError } from '@echelonfi/service-kit';
import type { CopyEngineConfig } from '../config.js';
import type { AccountSignerProvider } from '../clients/account-client.js';
import type { DecisionEvaluator, DecisionOutcome } from '../clients/decision-client.js';
import type { ExecutionAdapter } from '../clients/execution-adapter.js';
import { generateCloid } from '../clients/execution-adapter.js';
import { WhaleSignalClassifier } from '../domain/signal-classifier.js';
import {
  calculateOpenSizing,
  calculateProtectedLimitPrice,
  calculateReduceOrCloseSize,
  calculateStopLossPrices,
  floorToDecimals,
} from '../domain/sizing.js';
import type { EngineRepository } from '../repository/engine-repository.js';
import type {
  ClassifiedSignal,
  FollowerPositionState,
  OrderDto,
  PerpAssetSpec,
  SignalDto,
  SubscriptionDto,
} from '../types.js';

export interface StreamPublisher {
  publishExecutionReport(event: ExecutionReportEvent): Promise<void>;
}

export interface EngineLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export interface ProcessFillResult {
  classified: ClassifiedSignal | null;
  signal: SignalDto | null;
  duplicateSignal: boolean;
  executedSubscriptionIds: string[];
  generatedOrders: OrderDto[];
}

export interface StopSubscriptionResult {
  subscription: SubscriptionDto;
  canceledOrderCount: number;
  closedOrders: OrderDto[];
}

/**
 * 随机洗牌（公平规则：多个跟单者之间随机排序执行，避免固定某人总是抢到最好/最差成交）
 */
function shuffleSubscriptions(items: SubscriptionDto[]): SubscriptionDto[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

/**
 * 跟单执行核心编排引擎
 */
export class CopyEngine {
  public readonly config: CopyEngineConfig;
  public readonly repo: EngineRepository;
  public readonly adapter: ExecutionAdapter;
  public readonly decisionEvaluator: DecisionEvaluator;
  public readonly classifier: WhaleSignalClassifier;
  private readonly streamPublisher?: StreamPublisher;
  private readonly accountSignerProvider?: AccountSignerProvider;
  private readonly logger: EngineLogger;

  private readonly followerPositions = new Map<string, FollowerPositionState>();
  private readonly assetCache = new Map<string, PerpAssetSpec>();
  private readonly lastTradeMutationAt = new Map<string, number>();

  constructor(options: {
    config: CopyEngineConfig;
    repo: EngineRepository;
    adapter: ExecutionAdapter;
    decisionEvaluator: DecisionEvaluator;
    classifier?: WhaleSignalClassifier;
    streamPublisher?: StreamPublisher;
    accountSignerProvider?: AccountSignerProvider;
    logger?: EngineLogger;
  }) {
    this.config = options.config;
    this.repo = options.repo;
    this.adapter = options.adapter;
    this.decisionEvaluator = options.decisionEvaluator;
    this.classifier = options.classifier ?? new WhaleSignalClassifier();
    this.streamPublisher = options.streamPublisher;
    this.accountSignerProvider = options.accountSignerProvider;
    this.logger = options.logger ?? {
      info: (obj, msg) => console.log(msg, JSON.stringify(obj)),
      warn: (obj, msg) => console.warn(msg, JSON.stringify(obj)),
      error: (obj, msg) => console.error(msg, JSON.stringify(obj)),
    };
  }

  private posKey(subscriptionId: string, coin: string): string {
    return `${subscriptionId}:${coin.toUpperCase()}`;
  }

  public getFollowerPosition(subscriptionId: string, coin: string): FollowerPositionState | undefined {
    return this.followerPositions.get(this.posKey(subscriptionId, coin));
  }

  public getAllFollowerPositions(): FollowerPositionState[] {
    return [...this.followerPositions.values()];
  }

  public setFollowerPositionForSync(state: FollowerPositionState): void {
    const key = this.posKey(state.subscriptionId, state.coin);
    if (Math.abs(state.szi) < 1e-12) {
      this.followerPositions.delete(key);
    } else {
      this.followerPositions.set(key, state);
    }
  }

  public getLastMutationTime(subscriptionId: string, coin: string): number {
    return this.lastTradeMutationAt.get(this.posKey(subscriptionId, coin)) ?? 0;
  }

  public async getAssetSpec(network: NetworkMode, coin: string): Promise<PerpAssetSpec> {
    const key = `${network}:${coin.toUpperCase()}`;
    const cached = this.assetCache.get(key);
    if (cached) return cached;
    const spec = await this.adapter.resolveAsset(network, coin);
    this.assetCache.set(key, spec);
    return spec;
  }

  private getCachedDecimals(network: NetworkMode, coin: string): number {
    const spec = this.assetCache.get(`${network}:${coin.toUpperCase()}`);
    return spec?.szDecimals ?? 5;
  }

  /**
   * 启动时同步所有活跃订阅的鲸鱼初始持仓、跟单账户持仓和挂单（重启恢复）
   */
  async bootstrap(): Promise<{ activeSubscriptions: number; syncedWhales: number }> {
    const activeSubs = await this.repo.listAllActiveSubscriptions();
    const uniqueWhales = new Map<string, { network: NetworkMode; whaleAddress: `0x${string}` }>();

    for (const sub of activeSubs) {
      const wKey = `${sub.network}:${sub.whaleAddress.toLowerCase()}`;
      if (!uniqueWhales.has(wKey)) {
        uniqueWhales.set(wKey, {
          network: sub.network,
          whaleAddress: sub.whaleAddress as `0x${string}`,
        });
      }
    }

    for (const whale of uniqueWhales.values()) {
      await this.syncWhaleSnapshot(whale.network, whale.whaleAddress);
    }

    for (const sub of activeSubs) {
      await this.syncSubscriptionAccountState(sub);
    }

    this.logger.info(
      { activeSubscriptions: activeSubs.length, syncedWhales: uniqueWhales.size },
      '跟单引擎启动持仓同步完成',
    );
    return { activeSubscriptions: activeSubs.length, syncedWhales: uniqueWhales.size };
  }

  async syncWhaleSnapshot(network: NetworkMode, whaleAddress: `0x${string}`): Promise<void> {
    const snap = await this.adapter.getWhaleSnapshot(network, whaleAddress);
    for (const pos of snap.positions) {
      await this.getAssetSpec(network, pos.coin);
    }
    this.classifier.initWhaleState(
      {
        network,
        whaleAddress,
        timeMs: snap.timeMs,
        positions: snap.positions.map((p) => ({ coin: p.coin, szi: p.szi })),
      },
      (coin) => this.getCachedDecimals(network, coin),
    );
  }

  async syncSubscriptionAccountState(sub: SubscriptionDto): Promise<void> {
    const addr = sub.copyAccountAddress as `0x${string}`;
    const [accountSnap, openOrders] = await Promise.all([
      this.adapter.getAccountSnapshot(sub.network, addr),
      this.adapter.getOpenOrders(sub.network, addr),
    ]);

    const slByCoin = new Map<string, number>();
    for (const ord of openOrders) {
      if (ord.isTrigger && ord.reduceOnly) {
        slByCoin.set(ord.coin.toUpperCase(), ord.oid);
      }
    }

    // 清除旧缓存再全量重放当前真实持仓
    const prefix = `${sub.id}:`;
    for (const key of this.followerPositions.keys()) {
      if (key.startsWith(prefix)) {
        this.followerPositions.delete(key);
      }
    }

    for (const pos of accountSnap.positions) {
      if (Math.abs(pos.szi) < 1e-12) continue;
      const upperCoin = pos.coin.toUpperCase();
      this.followerPositions.set(this.posKey(sub.id, upperCoin), {
        subscriptionId: sub.id,
        copyAccountAddress: addr,
        coin: pos.coin,
        szi: pos.szi,
        entryPx: pos.entryPx,
        activeStopLossOid: slByCoin.get(upperCoin) ?? null,
        updatedAtMs: accountSnap.timeMs,
      });
    }
  }

  /**
   * 创建跟单订阅（校验单用户最多 5 个跟单上限，并初始化鲸鱼/账户持仓基线）
   */
  async createSubscription(input: CreateSubscriptionRequest): Promise<SubscriptionDto> {
    if (this.accountSignerProvider && this.config.executionMode === 'real_hl') {
      const signer = await this.accountSignerProvider.getCopyAccountSigner(input.copyAccountId);
      if (signer.copyAccountAddress.toLowerCase() !== input.copyAccountAddress.toLowerCase()) {
        throw new AppError(
          'FORBIDDEN',
          'copyAccountAddress 与 copyAccountId 绑定地址不匹配，拒绝创建订阅',
          403,
        );
      }
      if (signer.userId && signer.userId !== input.userId) {
        throw new AppError(
          'FORBIDDEN',
          '该跟单账户不属于当前用户，拒绝越权创建订阅',
          403,
        );
      }
    }

    const activeCount = await this.repo.countNonStoppedSubscriptionsByUser(
      input.userId,
      input.network,
    );
    if (activeCount >= this.config.maxSubscriptionsPerUser) {
      throw new AppError(
        'POLICY_VIOLATION',
        `单用户最多同时开启 ${this.config.maxSubscriptionsPerUser} 个跟单订阅`,
        400,
      );
    }

    const sub = await this.repo.createSubscription(input);
    const whaleAddr = sub.whaleAddress as `0x${string}`;
    if (!this.classifier.hasInitialized(sub.network, whaleAddr)) {
      await this.syncWhaleSnapshot(sub.network, whaleAddr);
    }
    await this.syncSubscriptionAccountState(sub);
    return sub;
  }

  async updateSubscription(
    id: string,
    patch: UpdateSubscriptionRequest,
  ): Promise<SubscriptionDto> {
    const updated = await this.repo.updateSubscription(id, patch);
    if (!updated) {
      throw new AppError('NOT_FOUND', `未找到订阅 ${id}`, 404);
    }
    return updated;
  }

  /**
   * 一键停止跟单并平掉当前所有仓位、撤销全部止损挂单
   */
  async stopSubscription(id: string): Promise<StopSubscriptionResult> {
    const existing = await this.repo.getSubscriptionById(id);
    if (!existing) {
      throw new AppError('NOT_FOUND', `未找到订阅 ${id}`, 404);
    }

    const stoppedSub = (await this.repo.updateSubscription(id, { status: 'stopped' }))!;
    const addr = stoppedSub.copyAccountAddress as `0x${string}`;

    const [openOrders, accountSnap, mids] = await Promise.all([
      this.adapter.getOpenOrders(stoppedSub.network, addr),
      this.adapter.getAccountSnapshot(stoppedSub.network, addr),
      this.adapter.getAllMids(stoppedSub.network),
    ]);

    let canceledOrderCount = 0;
    if (openOrders.length > 0) {
      await this.adapter.cancelOrders({
        network: stoppedSub.network,
        copyAccountId: stoppedSub.copyAccountId,
        copyAccountAddress: addr,
        items: openOrders.map((o) => ({ coin: o.coin, oid: o.oid })),
      });
      canceledOrderCount = openOrders.length;
    }

    const closedOrders: OrderDto[] = [];
    for (const pos of accountSnap.positions) {
      if (Math.abs(pos.szi) < 1e-12) continue;

      const asset = await this.getAssetSpec(stoppedSub.network, pos.coin);
      const isBuyToClose = pos.szi < 0;
      const closeSide = isBuyToClose ? 'buy' : 'sell';
      const refPx = Number(mids[pos.coin] ?? mids[pos.coin.toUpperCase()] ?? pos.entryPx);
      const safeRefPx = Number.isFinite(refPx) && refPx > 0 ? refPx : pos.entryPx;
      const closeCalc = calculateReduceOrCloseSize({
        followerPosSzi: pos.szi,
        whalePrevPos: 1,
        whaleFillSz: 1,
        isFullClose: true,
        szDecimals: asset.szDecimals,
      });
      if (!closeCalc) continue;

      const { signal } = await this.repo.insertSignalIdempotent({
        network: stoppedSub.network,
        whaleAddress: stoppedSub.whaleAddress as `0x${string}`,
        coin: pos.coin,
        signalType: 'close',
        side: closeSide,
        whalePx: String(safeRefPx),
        whaleSz: closeCalc.szStr,
        sourceTid: Date.now() * 1000 + Math.floor(Math.random() * 1000),
        signalTimeMs: Date.now(),
        rawPayload: { reason: 'manual_stop_subscription', subscriptionId: stoppedSub.id },
      });

      const protectedPx = calculateProtectedLimitPrice({
        refPx: safeRefPx,
        isBuy: isBuyToClose,
        slippageBps: this.config.closeSlippageBps,
        szDecimals: asset.szDecimals,
      });

      const execOutcome = await this.executeIocOrderAndPersist({
        sub: stoppedSub,
        signal,
        action: 'close',
        coin: pos.coin,
        side: closeSide,
        limitPxStr: protectedPx.pxStr,
        szStr: closeCalc.szStr,
        reduceOnly: true,
        simFillPx: String(safeRefPx),
      });
      closedOrders.push(execOutcome.order);

      this.followerPositions.delete(this.posKey(stoppedSub.id, pos.coin));
    }

    return {
      subscription: stoppedSub,
      canceledOrderCount,
      closedOrders,
    };
  }

  /**
   * 核心入口：处理单笔鲸鱼成交事件
   */
  async processWhaleFill(
    fill: WhaleFillEvent,
    options?: { ignoreStateTime?: boolean; skipSubscribeCheck?: boolean },
  ): Promise<ProcessFillResult> {
    const subs = await this.repo.listActiveSubscriptionsByWhale(fill.network, fill.whaleAddress);
    if (subs.length === 0 && !options?.skipSubscribeCheck) {
      return {
        classified: null,
        signal: null,
        duplicateSignal: false,
        executedSubscriptionIds: [],
        generatedOrders: [],
      };
    }

    const whaleAddr = fill.whaleAddress.toLowerCase() as `0x${string}`;
    if (!this.classifier.hasInitialized(fill.network, whaleAddr)) {
      await this.syncWhaleSnapshot(fill.network, whaleAddr);
    }

    const asset = await this.getAssetSpec(fill.network, fill.coin);
    const classified = this.classifier.classifyFill(
      fill,
      (c) => (c.toUpperCase() === asset.coin.toUpperCase() ? asset.szDecimals : this.getCachedDecimals(fill.network, c)),
      { ignoreStateTime: options?.ignoreStateTime },
    );

    if (!classified) {
      return {
        classified: null,
        signal: null,
        duplicateSignal: false,
        executedSubscriptionIds: [],
        generatedOrders: [],
      };
    }

    const { signal, inserted } = await this.repo.insertSignalIdempotent({
      network: classified.network,
      whaleAddress: classified.whaleAddress,
      coin: classified.coin,
      signalType: classified.signalType,
      side: classified.side,
      whalePx: classified.whalePx,
      whaleSz: classified.whaleSz,
      sourceTid: classified.sourceTid,
      signalTimeMs: classified.signalTimeMs,
      rawPayload: classified.rawPayload,
    });

    if (!inserted) {
      return {
        classified,
        signal,
        duplicateSignal: true,
        executedSubscriptionIds: [],
        generatedOrders: [],
      };
    }

    const shuffledSubs = shuffleSubscriptions(subs);
    const executedSubscriptionIds: string[] = [];
    const generatedOrders: OrderDto[] = [];

    for (const sub of shuffledSubs) {
      const orders = await this.executeSignalForSubscription(sub, signal, classified, asset);
      if (orders.length > 0) {
        executedSubscriptionIds.push(sub.id);
        generatedOrders.push(...orders);
      }
    }

    return {
      classified,
      signal,
      duplicateSignal: false,
      executedSubscriptionIds,
      generatedOrders,
    };
  }

  private async executeSignalForSubscription(
    sub: SubscriptionDto,
    signal: SignalDto,
    classified: ClassifiedSignal,
    asset: PerpAssetSpec,
  ): Promise<OrderDto[]> {
    const isDecoupled = sub.decoupledCoins.includes(classified.coin.toUpperCase());
    const orders: OrderDto[] = [];

    // ------------------------------------------------------------------------
    // 分支 1：减仓 / 平仓 —— 【硬性底线】绝不调用 decision-service，直接执行
    // ------------------------------------------------------------------------
    if (classified.signalType === 'reduce' || classified.signalType === 'close') {
      const closeOrder = await this.executeCloseOrReduceLeg({
        sub,
        signal,
        asset,
        whalePrevPos: classified.prevPos,
        whaleFillSz: Number(classified.whaleSz),
        whalePx: Number(classified.whalePx),
        isFullClose: classified.signalType === 'close',
        reportAction: classified.signalType,
      });
      if (closeOrder) orders.push(closeOrder);
      return orders;
    }

    // ------------------------------------------------------------------------
    // 分支 2：反手（flip）—— 自动拆分为【先平仓（不调决策）】+【后开仓（调决策）】
    // ------------------------------------------------------------------------
    if (classified.signalType === 'flip') {
      const currentPos = await this.ensureFollowerPosition(sub, classified.coin);
      const newIsBuy = classified.side === 'buy';
      const hasOppositePos =
        currentPos &&
        Math.abs(currentPos.szi) > 1e-12 &&
        Math.sign(currentPos.szi) !== (newIsBuy ? 1 : -1);

      if (hasOppositePos) {
        const closeOrder = await this.executeCloseOrReduceLeg({
          sub,
          signal,
          asset,
          whalePrevPos: classified.prevPos,
          whaleFillSz: Math.abs(classified.prevPos),
          whalePx: Number(classified.whalePx),
          isFullClose: true,
          reportAction: 'close',
        });
        if (closeOrder) {
          orders.push(closeOrder);
          const remaining = this.getFollowerPosition(sub.id, classified.coin);
          if (remaining && Math.abs(remaining.szi) > 1e-9) {
            this.logger.warn(
              { subscriptionId: sub.id, coin: classified.coin, remainingSzi: remaining.szi },
              '反手平仓段未完全平净，中止反向开仓段以防冲突',
            );
            return orders;
          }
        }
      }

      if (isDecoupled) {
        this.logger.info(
          { subscriptionId: sub.id, coin: classified.coin },
          '该币种已脱钩，反手仅执行平仓，跳过反向开仓',
        );
        return orders;
      }

      // 反手第二段：开反向新仓（按 open 走决策门控）
      const openOrders = await this.executeOpenOrAddLeg({
        sub,
        signal,
        asset,
        action: 'open',
        isBuy: newIsBuy,
        whalePx: Number(classified.whalePx),
        whaleSz: Math.abs(classified.nextPos),
      });
      orders.push(...openOrders);
      return orders;
    }

    // ------------------------------------------------------------------------
    // 分支 3：开仓（open）/ 加仓（add）
    // ------------------------------------------------------------------------
    if (isDecoupled && classified.signalType === 'add') {
      this.logger.info(
        { subscriptionId: sub.id, coin: classified.coin },
        '该币种已脱钩，只跟平不跟加，跳过加仓',
      );
      return orders;
    }

    const openOrders = await this.executeOpenOrAddLeg({
      sub,
      signal,
      asset,
      action: classified.signalType,
      isBuy: classified.side === 'buy',
      whalePx: Number(classified.whalePx),
      whaleSz: Number(classified.whaleSz),
    });
    orders.push(...openOrders);
    return orders;
  }

  private async ensureFollowerPosition(
    sub: SubscriptionDto,
    coin: string,
  ): Promise<FollowerPositionState | undefined> {
    const cached = this.getFollowerPosition(sub.id, coin);
    if (cached) return cached;

    const snap = await this.adapter.getAccountSnapshot(
      sub.network,
      sub.copyAccountAddress as `0x${string}`,
    );
    const pos = snap.positions.find((p) => p.coin.toUpperCase() === coin.toUpperCase());
    if (!pos || Math.abs(pos.szi) < 1e-12) return undefined;

    const state: FollowerPositionState = {
      subscriptionId: sub.id,
      copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
      coin: pos.coin,
      szi: pos.szi,
      entryPx: pos.entryPx,
      activeStopLossOid: null,
      updatedAtMs: snap.timeMs,
    };
    this.setFollowerPositionForSync(state);
    return state;
  }

  /**
   * 执行减仓或平仓段（硬性隔离：此方法内部不存在任何 decisionEvaluator 引用）
   */
  private async executeCloseOrReduceLeg(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    asset: PerpAssetSpec;
    whalePrevPos: number;
    whaleFillSz: number;
    whalePx: number;
    isFullClose: boolean;
    reportAction: 'reduce' | 'close';
  }): Promise<OrderDto | null> {
    const { sub, signal, asset, whalePrevPos, whaleFillSz, whalePx, isFullClose, reportAction } =
      params;

    const currentPos = await this.ensureFollowerPosition(sub, signal.coin);
    if (!currentPos || Math.abs(currentPos.szi) < 1e-12) {
      return null;
    }

    const closeCalc = calculateReduceOrCloseSize({
      followerPosSzi: currentPos.szi,
      whalePrevPos,
      whaleFillSz,
      isFullClose,
      szDecimals: asset.szDecimals,
    });
    if (!closeCalc) return null;

    // 无论减仓或全平，先撤销旧止损单，避免平仓后孤儿止损单触发或数量不匹配
    if (currentPos.activeStopLossOid !== null) {
      try {
        await this.adapter.cancelOrders({
          network: sub.network,
          copyAccountId: sub.copyAccountId,
          copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
          items: [{ coin: signal.coin, oid: currentPos.activeStopLossOid }],
        });
        currentPos.activeStopLossOid = null;
      } catch (err) {
        this.logger.warn(
          { subscriptionId: sub.id, oid: currentPos.activeStopLossOid, error: String(err) },
          '撤销旧止损单失败，继续优先执行平仓',
        );
      }
    }

    const isBuy = closeCalc.side === 'buy';
    let liveMid = 0;
    try {
      const mids = await this.adapter.getAllMids(sub.network);
      liveMid = Number(mids[signal.coin] ?? mids[signal.coin.toUpperCase()] ?? 0);
    } catch {
      liveMid = 0;
    }
    const refPx = Number.isFinite(liveMid) && liveMid > 0 ? liveMid : whalePx;

    const protectedPx = calculateProtectedLimitPrice({
      refPx,
      isBuy,
      slippageBps: this.config.closeSlippageBps,
      szDecimals: asset.szDecimals,
    });

    const execOutcome = await this.executeIocOrderAndPersist({
      sub,
      signal,
      action: reportAction,
      coin: signal.coin,
      side: closeCalc.side,
      limitPxStr: protectedPx.pxStr,
      szStr: closeCalc.szStr,
      reduceOnly: true,
      simFillPx: String(refPx),
    });

    const order = execOutcome.order;
    const actualFilledSz = execOutcome.filledSz;

    if ((order.status === 'filled' || order.status === 'partial') && actualFilledSz > 0) {
      const signedDelta = isBuy ? actualFilledSz : -actualFilledSz;
      const nextSzi = Number((currentPos.szi + signedDelta).toFixed(asset.szDecimals));
      const cleanNext = Math.abs(nextSzi) < 10 ** -asset.szDecimals ? 0 : nextSzi;
      this.lastTradeMutationAt.set(this.posKey(sub.id, signal.coin), Date.now());

      if (cleanNext === 0) {
        this.followerPositions.delete(this.posKey(sub.id, signal.coin));
      } else {
        currentPos.szi = cleanNext;
        currentPos.updatedAtMs = Date.now();
        // 减仓或部分成交后仍有残余持仓，按真实剩余规模重挂原生止损单
        await this.attachStopLossOrder({
          sub,
          signal,
          asset,
          positionState: currentPos,
          entryPx: currentPos.entryPx > 0 ? currentPos.entryPx : refPx,
        });
      }
    }

    return order;
  }

  /**
   * 执行开仓或加仓段（允许且仅在此处调用 decisionEvaluator）
   */
  private async executeOpenOrAddLeg(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    asset: PerpAssetSpec;
    action: 'open' | 'add';
    isBuy: boolean;
    whalePx: number;
    whaleSz: number;
  }): Promise<OrderDto[]> {
    const { sub, signal, asset, action, isBuy, whalePx, whaleSz } = params;
    const generated: OrderDto[] = [];

    // 1. 决策门控（仅在开仓/加仓且订阅启用决策时调用，超时或异常由 client 自动降级放行）
    let decisionOutcome: DecisionOutcome = {
      called: false,
      degraded: false,
      action: 'follow',
      sizeMultiplier: 1.0,
      riskLevel: 2,
      reason: 'decision_disabled',
      latencyMs: 0,
    };

    if (sub.decisionEnabled) {
      decisionOutcome = await this.decisionEvaluator.evaluateOpenOrAdd({
        signalId: signal.id,
        network: sub.network,
        whaleAddress: sub.whaleAddress,
        whaleTier: 'A',
        whaleStatus: 'whitelisted',
        coin: signal.coin,
        action,
        side: isBuy ? 'buy' : 'sell',
        whalePx: String(whalePx),
        whaleSz: String(whaleSz),
        riskPreference: sub.riskPreference,
      });

      if (decisionOutcome.action === 'skip') {
        this.logger.info(
          { subscriptionId: sub.id, signalId: signal.id, coin: signal.coin, reason: decisionOutcome.reason },
          '决策服务判定跳过本次开/加仓',
        );
        return generated;
      }
    }

    // 2. 获取实时盘口中间价、跟单账户可用资金与鲸鱼账户估值
    const [mids, accountSnap, whaleSnap] = await Promise.all([
      this.adapter.getAllMids(sub.network).catch(() => ({} as Record<string, string>)),
      this.adapter.getAccountSnapshot(sub.network, sub.copyAccountAddress as `0x${string}`),
      sub.copyMode === 'proportional'
        ? this.adapter.getWhaleSnapshot(sub.network, sub.whaleAddress as `0x${string}`)
        : Promise.resolve(undefined),
    ]);

    const liveMid = Number(mids[signal.coin] ?? mids[signal.coin.toUpperCase()] ?? 0);
    const hasLiveMid = Number.isFinite(liveMid) && liveMid > 0;
    if (hasLiveMid && sub.network === 'mainnet' && whalePx > 0) {
      const driftRatio = Math.abs(liveMid - whalePx) / whalePx;
      if (driftRatio > this.config.openSlippageBps / 10_000) {
        this.logger.info(
          { subscriptionId: sub.id, coin: signal.coin, whalePx, liveMid, driftRatio },
          '当前盘口价偏离鲸鱼成交价超出开仓滑点保护上限，跳过追高开仓',
        );
        return generated;
      }
    }

    const refPx = hasLiveMid ? liveMid : whalePx;

    const sizing = calculateOpenSizing({
      subscription: sub,
      asset,
      refPx,
      whaleSz,
      whaleAccountValueUsdc: whaleSnap?.accountValueUsdc,
      followerAccountEquityUsdc: accountSnap.accountValueUsdc,
      followerWithdrawableUsdc: accountSnap.withdrawableUsdc,
      decisionSizeMultiplier: decisionOutcome.sizeMultiplier,
      minOrderNotionalUsdc: this.config.minOrderNotionalUsdc,
    });

    if (!sizing.executable) {
      this.logger.info(
        { subscriptionId: sub.id, coin: signal.coin, reason: sizing.skipReason },
        '仓位计算未达执行门槛，跳过下单',
      );
      return generated;
    }

    // 3. 计算带价格保护上限的 IOC 限价单价格并下单（强制附带 Builder Fee f=50）
    const protectedPx = calculateProtectedLimitPrice({
      refPx,
      isBuy,
      slippageBps: this.config.openSlippageBps,
      szDecimals: asset.szDecimals,
    });

    const execOutcome = await this.executeIocOrderAndPersist({
      sub,
      signal,
      action,
      coin: signal.coin,
      side: isBuy ? 'buy' : 'sell',
      limitPxStr: protectedPx.pxStr,
      szStr: sizing.szStr,
      reduceOnly: false,
      leverage: sizing.effectiveLeverage,
      simFillPx: String(refPx),
    });
    const iocOrder = execOutcome.order;
    generated.push(iocOrder);

    if ((iocOrder.status !== 'filled' && iocOrder.status !== 'partial') || execOutcome.filledSz <= 0) {
      return generated;
    }

    const fillPx = execOutcome.avgPx > 0 ? execOutcome.avgPx : refPx;

    // 4. 更新内存持仓（若已有旧止损单则先撤销再按最新仓位重挂原生止损单）
    const latestPos = await this.refreshPositionAfterFill(
      sub,
      signal.coin,
      isBuy,
      execOutcome.filledSz,
      fillPx,
    );
    if (latestPos.activeStopLossOid !== null) {
      try {
        await this.adapter.cancelOrders({
          network: sub.network,
          copyAccountId: sub.copyAccountId,
          copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
          items: [{ coin: signal.coin, oid: latestPos.activeStopLossOid }],
        });
        latestPos.activeStopLossOid = null;
      } catch (err) {
        this.logger.warn(
          { subscriptionId: sub.id, oid: latestPos.activeStopLossOid, error: String(err) },
          '加仓前撤旧止损单失败，将直接挂新止损单',
        );
      }
    }

    // 5. 开仓成交后立即挂 HL 原生触发止损单（Stop Market, reduceOnly: true）
    const slOrder = await this.attachStopLossOrder({
      sub,
      signal,
      asset,
      positionState: latestPos,
      entryPx: latestPos.entryPx > 0 ? latestPos.entryPx : fillPx,
    });
    if (slOrder) {
      generated.push(slOrder);
    }

    return generated;
  }

  private async refreshPositionAfterFill(
    sub: SubscriptionDto,
    coin: string,
    isBuy: boolean,
    fallbackFilledSz: number,
    fallbackPx: number,
  ): Promise<FollowerPositionState> {
    const key = this.posKey(sub.id, coin);
    const existing = this.followerPositions.get(key);
    const snap = await this.adapter.getAccountSnapshot(
      sub.network,
      sub.copyAccountAddress as `0x${string}`,
    );
    const chainPos = snap.positions.find((p) => p.coin.toUpperCase() === coin.toUpperCase());

    const szi = chainPos
      ? chainPos.szi
      : (existing?.szi ?? 0) + (isBuy ? fallbackFilledSz : -fallbackFilledSz);
    const entryPx = chainPos && chainPos.entryPx > 0 ? chainPos.entryPx : existing?.entryPx ?? fallbackPx;

    const updated: FollowerPositionState = {
      subscriptionId: sub.id,
      copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
      coin,
      szi,
      entryPx,
      activeStopLossOid: existing?.activeStopLossOid ?? null,
      updatedAtMs: Date.now(),
    };
    this.followerPositions.set(key, updated);
    this.lastTradeMutationAt.set(key, Date.now());
    return updated;
  }

  private async attachStopLossOrder(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    asset: PerpAssetSpec;
    positionState: FollowerPositionState;
    entryPx: number;
  }): Promise<OrderDto | null> {
    const { sub, signal, asset, positionState, entryPx } = params;
    const absSz = Math.abs(positionState.szi);
    if (absSz <= 0 || entryPx <= 0) return null;

    const slCalc = calculateStopLossPrices({
      entryPx,
      isLongPosition: positionState.szi > 0,
      stopLossPct: sub.stopLossPct,
      limitSlippageBps: this.config.stopLossLimitSlippageBps,
      szDecimals: asset.szDecimals,
    });

    const slSide = slCalc.isBuyStop ? 'buy' : 'sell';
    const cleanSlSz = floorToDecimals(absSz, asset.szDecimals);
    if (cleanSlSz <= 0) return null;
    const szStr = formatSize(cleanSlSz, asset.szDecimals);
    const cloid = generateCloid();

    const orderRecord = await this.repo.createOrder({
      subscriptionId: sub.id,
      signalId: signal.id,
      copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
      cloid,
      hlOid: null,
      coin: signal.coin,
      side: slSide,
      orderType: 'stop_loss',
      reduceOnly: true,
      limitPx: slCalc.limitPxStr,
      sz: szStr,
      status: 'pending',
      errorMessage: null,
    });

    try {
      const res = await this.adapter.placeStopLossOrder({
        network: sub.network,
        copyAccountId: sub.copyAccountId,
        copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
        coin: signal.coin,
        isBuy: slCalc.isBuyStop,
        triggerPx: slCalc.triggerPxStr,
        limitPx: slCalc.limitPxStr,
        sz: szStr,
        reduceOnly: true,
        cloid,
      });

      const updated = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: res.status,
        hlOid: res.hlOid,
        errorMessage: res.errorMessage,
      }))!;

      if (res.hlOid !== null) {
        positionState.activeStopLossOid = res.hlOid;
      }

      await this.publishReport({
        eventId: crypto.randomUUID(),
        network: sub.network,
        subscriptionId: sub.id,
        userId: sub.userId,
        copyAccountAddress: sub.copyAccountAddress,
        whaleAddress: sub.whaleAddress,
        signalId: signal.id,
        orderId: updated.id,
        cloid,
        ...(updated.hlOid !== null ? { hlOid: updated.hlOid } : {}),
        coin: signal.coin,
        action: 'stop_loss',
        side: slSide,
        status: updated.status === 'rejected' ? 'rejected' : 'submitted',
        requestedSz: szStr,
        filledSz: '0',
        ...(updated.errorMessage ? { errorMessage: updated.errorMessage } : {}),
        reportedAtMs: Date.now(),
      });

      return updated;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const updated = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: 'rejected',
        errorMessage: errMsg,
      }))!;
      this.logger.error(
        { subscriptionId: sub.id, coin: signal.coin, error: errMsg },
        '挂出原生触发止损单失败',
      );
      return updated;
    }
  }

  private async executeIocOrderAndPersist(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    action: 'open' | 'add' | 'reduce' | 'close';
    coin: string;
    side: 'buy' | 'sell';
    limitPxStr: string;
    szStr: string;
    reduceOnly: boolean;
    leverage?: number;
    simFillPx: string;
  }): Promise<{ order: OrderDto; filledSz: number; avgPx: number }> {
    const {
      sub,
      signal,
      action,
      coin,
      side,
      limitPxStr,
      szStr,
      reduceOnly,
      leverage,
      simFillPx,
    } = params;
    const cloid = generateCloid();

    const orderRecord = await this.repo.createOrder({
      subscriptionId: sub.id,
      signalId: signal.id,
      copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
      cloid,
      hlOid: null,
      coin,
      side,
      orderType: 'ioc_limit',
      reduceOnly,
      limitPx: limitPxStr,
      sz: szStr,
      status: 'pending',
      errorMessage: null,
    });

    try {
      const execResult = await this.adapter.placeIocOrder({
        network: sub.network,
        copyAccountId: sub.copyAccountId,
        copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
        coin,
        side,
        limitPx: limitPxStr,
        sz: szStr,
        reduceOnly,
        cloid,
        leverage,
        builder: {
          b: this.config.builderAddress,
          f: this.config.builderFeeTenthsBps,
        },
        simFillPx,
      });

      const updatedOrder = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: execResult.status,
        hlOid: execResult.hlOid,
        errorMessage: execResult.errorMessage,
      }))!;

      const filledNum = Number(execResult.filledSz);
      if (filledNum > 0) {
        await this.repo.createExecution({
          orderId: updatedOrder.id,
          subscriptionId: sub.id,
          copyAccountAddress: sub.copyAccountAddress as `0x${string}`,
          coin,
          side,
          px: execResult.avgPx,
          sz: execResult.filledSz,
          feeUsdc: execResult.feeUsdc,
          builderFeeUsdc: execResult.builderFeeUsdc,
          hlTid: execResult.hlTid,
        });
      }

      const reportStatus: ExecutionReportEvent['status'] =
        execResult.status === 'filled' ||
        execResult.status === 'partial' ||
        execResult.status === 'canceled' ||
        execResult.status === 'rejected'
          ? execResult.status
          : 'submitted';

      await this.publishReport({
        eventId: crypto.randomUUID(),
        network: sub.network,
        subscriptionId: sub.id,
        userId: sub.userId,
        copyAccountAddress: sub.copyAccountAddress,
        whaleAddress: sub.whaleAddress,
        signalId: signal.id,
        orderId: updatedOrder.id,
        cloid,
        ...(updatedOrder.hlOid !== null ? { hlOid: updatedOrder.hlOid } : {}),
        coin,
        action,
        side,
        status: reportStatus,
        requestedSz: szStr,
        filledSz: execResult.filledSz,
        ...(filledNum > 0 ? { avgPx: execResult.avgPx } : {}),
        feeUsdc: execResult.feeUsdc,
        builderFeeUsdc: execResult.builderFeeUsdc,
        ...(execResult.errorMessage ? { errorMessage: execResult.errorMessage } : {}),
        reportedAtMs: Date.now(),
      });

      return {
        order: updatedOrder,
        filledSz: Number.isFinite(filledNum) ? filledNum : 0,
        avgPx: Number.isFinite(Number(execResult.avgPx)) ? Number(execResult.avgPx) : 0,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const updatedOrder = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: 'rejected',
        errorMessage: errMsg,
      }))!;

      await this.publishReport({
        eventId: crypto.randomUUID(),
        network: sub.network,
        subscriptionId: sub.id,
        userId: sub.userId,
        copyAccountAddress: sub.copyAccountAddress,
        whaleAddress: sub.whaleAddress,
        signalId: signal.id,
        orderId: updatedOrder.id,
        cloid,
        coin,
        action,
        side,
        status: 'error',
        requestedSz: szStr,
        filledSz: '0',
        errorMessage: errMsg,
        reportedAtMs: Date.now(),
      });

      return { order: updatedOrder, filledSz: 0, avgPx: 0 };
    }
  }

  private async publishReport(event: ExecutionReportEvent): Promise<void> {
    if (!this.streamPublisher) return;
    try {
      await this.streamPublisher.publishExecutionReport(event);
    } catch (err) {
      this.logger.warn(
        { orderId: event.orderId, error: String(err) },
        '发布执行回报到 Redis Stream 失败',
      );
    }
  }
}
