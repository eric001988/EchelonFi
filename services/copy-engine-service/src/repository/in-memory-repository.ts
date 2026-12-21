import crypto from 'node:crypto';
import type {
  CreateSubscriptionRequest,
  NetworkMode,
  UpdateSubscriptionRequest,
} from '@echelonfi/contracts';
import { AppError } from '@echelonfi/service-kit';
import type {
  CreateExecutionInput,
  CreateOrderInput,
  ExecutionDto,
  InsertSignalInput,
  OrderDto,
  OrderStatus,
  SignalDto,
  SubscriptionDto,
} from '../types.js';
import type {
  EngineRepository,
  ExecutionFilter,
  InsertSignalResult,
  OrderFilter,
  SignalFilter,
  SubscriptionFilter,
} from './engine-repository.js';

/**
 * 内存仓储实现（供纯 TS 单元测试与独立内存沙箱回放使用）
 */
export class InMemoryEngineRepository implements EngineRepository {
  public readonly subscriptions = new Map<string, SubscriptionDto>();
  public readonly signals: SignalDto[] = [];
  public readonly orders: OrderDto[] = [];
  public readonly executions: ExecutionDto[] = [];
  private readonly signalDedup = new Map<string, SignalDto>();

  async createSubscription(input: CreateSubscriptionRequest): Promise<SubscriptionDto> {
    const copyAddr = input.copyAccountAddress.toLowerCase();
    const whaleAddr = input.whaleAddress.toLowerCase();

    for (const sub of this.subscriptions.values()) {
      if (
        sub.copyAccountAddress === copyAddr &&
        sub.whaleAddress === whaleAddr &&
        sub.network === input.network
      ) {
        throw new AppError('CONFLICT', '该跟单账户已存在对同一鲸鱼的订阅记录', 409);
      }
    }

    const now = new Date().toISOString();
    const dto: SubscriptionDto = {
      id: crypto.randomUUID(),
      userId: input.userId,
      copyAccountId: input.copyAccountId,
      copyAccountAddress: copyAddr as `0x${string}`,
      whaleAddress: whaleAddr as `0x${string}`,
      network: input.network,
      status: 'active',
      copyMode: input.copyMode,
      fixedMarginUsdc: input.fixedMarginUsdc,
      proportionalRatio: input.proportionalRatio,
      maxLeverage: input.maxLeverage,
      maxSingleMarginRatio: input.maxSingleMarginRatio,
      stopLossPct: input.stopLossPct,
      takeProfitPct: input.takeProfitPct ?? null,
      dailyMaxLossPct: input.dailyMaxLossPct,
      riskPreference: input.riskPreference,
      decisionEnabled: input.decisionEnabled,
      allowEarlyReduce: input.allowEarlyReduce,
      decoupledCoins: [],
      coinAccountRoutes: {},
      createdAt: now,
      updatedAt: now,
    };
    this.subscriptions.set(dto.id, dto);
    return dto;
  }

  async getSubscriptionById(id: string): Promise<SubscriptionDto | null> {
    return this.subscriptions.get(id) ?? null;
  }

  async listSubscriptions(
    filter: SubscriptionFilter,
  ): Promise<{ items: SubscriptionDto[]; total: number }> {
    const filtered = [...this.subscriptions.values()].filter((sub) => {
      if (filter.userId && sub.userId !== filter.userId) return false;
      if (filter.whaleAddress && sub.whaleAddress !== filter.whaleAddress.toLowerCase()) {
        return false;
      }
      if (filter.status && sub.status !== filter.status) return false;
      if (filter.network && sub.network !== filter.network) return false;
      return true;
    });
    return {
      items: filtered.slice(filter.offset, filter.offset + filter.limit),
      total: filtered.length,
    };
  }

  async listActiveSubscriptionsByWhale(
    network: NetworkMode,
    whaleAddress: string,
  ): Promise<SubscriptionDto[]> {
    const lower = whaleAddress.toLowerCase();
    return [...this.subscriptions.values()].filter(
      (s) => s.network === network && s.whaleAddress === lower && s.status === 'active',
    );
  }

  async listAllActiveSubscriptions(): Promise<SubscriptionDto[]> {
    return [...this.subscriptions.values()].filter((s) => s.status === 'active');
  }

  async countNonStoppedSubscriptionsByUser(
    userId: string,
    network: NetworkMode,
  ): Promise<number> {
    return [...this.subscriptions.values()].filter(
      (s) => s.userId === userId && s.network === network && s.status !== 'stopped',
    ).length;
  }

  async updateSubscription(
    id: string,
    patch: UpdateSubscriptionRequest,
  ): Promise<SubscriptionDto | null> {
    const existing = this.subscriptions.get(id);
    if (!existing) return null;

    const updated: SubscriptionDto = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.copyMode !== undefined ? { copyMode: patch.copyMode } : {}),
      ...(patch.fixedMarginUsdc !== undefined ? { fixedMarginUsdc: patch.fixedMarginUsdc } : {}),
      ...(patch.maxLeverage !== undefined ? { maxLeverage: patch.maxLeverage } : {}),
      ...(patch.stopLossPct !== undefined ? { stopLossPct: patch.stopLossPct } : {}),
      ...(patch.takeProfitPct !== undefined ? { takeProfitPct: patch.takeProfitPct } : {}),
      ...(patch.riskPreference !== undefined ? { riskPreference: patch.riskPreference } : {}),
      ...(patch.decisionEnabled !== undefined ? { decisionEnabled: patch.decisionEnabled } : {}),
      ...(patch.allowEarlyReduce !== undefined ? { allowEarlyReduce: patch.allowEarlyReduce } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.subscriptions.set(id, updated);
    return updated;
  }

  async addDecoupledCoin(id: string, coin: string): Promise<SubscriptionDto | null> {
    const existing = this.subscriptions.get(id);
    if (!existing) return null;
    const upper = coin.toUpperCase();
    if (existing.decoupledCoins.includes(upper)) return existing;
    const updated: SubscriptionDto = {
      ...existing,
      decoupledCoins: [...existing.decoupledCoins, upper],
      updatedAt: new Date().toISOString(),
    };
    this.subscriptions.set(id, updated);
    return updated;
  }

  async updateSubscriptionCoinRoutes(
    id: string,
    coinAccountRoutes: NonNullable<SubscriptionDto['coinAccountRoutes']>,
  ): Promise<SubscriptionDto | null> {
    const existing = this.subscriptions.get(id);
    if (!existing) return null;
    const updated: SubscriptionDto = {
      ...existing,
      coinAccountRoutes: { ...coinAccountRoutes },
      updatedAt: new Date().toISOString(),
    };
    this.subscriptions.set(id, updated);
    return updated;
  }

  async insertSignalIdempotent(input: InsertSignalInput): Promise<InsertSignalResult> {
    const key = `${input.network}:${input.whaleAddress.toLowerCase()}:${input.coin}:${input.sourceTid}`;
    const existing = this.signalDedup.get(key);
    if (existing) {
      return { signal: existing, inserted: false };
    }

    const dto: SignalDto = {
      id: crypto.randomUUID(),
      network: input.network,
      whaleAddress: input.whaleAddress.toLowerCase() as `0x${string}`,
      coin: input.coin,
      signalType: input.signalType,
      side: input.side,
      whalePx: input.whalePx,
      whaleSz: input.whaleSz,
      sourceTid: input.sourceTid,
      signalTimeMs: input.signalTimeMs,
      createdAt: new Date().toISOString(),
    };
    this.signalDedup.set(key, dto);
    this.signals.push(dto);
    return { signal: dto, inserted: true };
  }

  async listSignals(filter: SignalFilter): Promise<{ items: SignalDto[]; total: number }> {
    const filtered = this.signals
      .filter((s) => {
        if (filter.whaleAddress && s.whaleAddress !== filter.whaleAddress.toLowerCase()) {
          return false;
        }
        if (filter.coin && s.coin.toUpperCase() !== filter.coin.toUpperCase()) return false;
        return true;
      })
      .sort((a, b) => b.signalTimeMs - a.signalTimeMs);
    return {
      items: filtered.slice(filter.offset, filter.offset + filter.limit),
      total: filtered.length,
    };
  }

  async createOrder(input: CreateOrderInput): Promise<OrderDto> {
    const now = new Date().toISOString();
    const dto: OrderDto = {
      id: crypto.randomUUID(),
      subscriptionId: input.subscriptionId,
      signalId: input.signalId,
      copyAccountAddress: input.copyAccountAddress.toLowerCase() as `0x${string}`,
      cloid: input.cloid,
      hlOid: input.hlOid,
      coin: input.coin,
      side: input.side,
      orderType: input.orderType,
      reduceOnly: input.reduceOnly,
      limitPx: input.limitPx,
      sz: input.sz,
      status: input.status,
      errorMessage: input.errorMessage,
      createdAt: now,
      updatedAt: now,
    };
    this.orders.push(dto);
    return dto;
  }

  async updateOrderStatus(
    id: string,
    patch: { status: OrderStatus; hlOid?: number | null; errorMessage?: string | null },
  ): Promise<OrderDto | null> {
    const target = this.orders.find((o) => o.id === id);
    if (!target) return null;
    target.status = patch.status;
    if (patch.hlOid !== undefined) target.hlOid = patch.hlOid;
    target.errorMessage = patch.errorMessage ?? null;
    target.updatedAt = new Date().toISOString();
    return target;
  }

  async listOrders(filter: OrderFilter): Promise<{ items: OrderDto[]; total: number }> {
    const filtered = this.orders
      .filter((o) => {
        if (filter.subscriptionId && o.subscriptionId !== filter.subscriptionId) return false;
        if (filter.signalId && o.signalId !== filter.signalId) return false;
        if (filter.coin && o.coin.toUpperCase() !== filter.coin.toUpperCase()) return false;
        if (filter.status && o.status !== filter.status) return false;
        return true;
      })
      .reverse();
    return {
      items: filtered.slice(filter.offset, filter.offset + filter.limit),
      total: filtered.length,
    };
  }

  async createExecution(input: CreateExecutionInput): Promise<ExecutionDto> {
    const dto: ExecutionDto = {
      id: crypto.randomUUID(),
      orderId: input.orderId,
      subscriptionId: input.subscriptionId,
      copyAccountAddress: input.copyAccountAddress.toLowerCase() as `0x${string}`,
      coin: input.coin,
      side: input.side,
      px: input.px,
      sz: input.sz,
      feeUsdc: input.feeUsdc,
      builderFeeUsdc: input.builderFeeUsdc,
      hlTid: input.hlTid,
      executedAt: input.executedAt ?? new Date().toISOString(),
    };
    this.executions.push(dto);
    return dto;
  }

  async listExecutions(
    filter: ExecutionFilter,
  ): Promise<{ items: ExecutionDto[]; total: number }> {
    const filtered = this.executions
      .filter((e) => {
        if (filter.subscriptionId && e.subscriptionId !== filter.subscriptionId) return false;
        if (filter.orderId && e.orderId !== filter.orderId) return false;
        if (filter.coin && e.coin.toUpperCase() !== filter.coin.toUpperCase()) return false;
        return true;
      })
      .reverse();
    return {
      items: filtered.slice(filter.offset, filter.offset + filter.limit),
      total: filtered.length,
    };
  }
}
