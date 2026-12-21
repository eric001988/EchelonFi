import type {
  CreateSubscriptionRequest,
  NetworkMode,
  UpdateSubscriptionRequest,
} from '@echelonfi/contracts';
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

export interface SubscriptionFilter {
  userId?: string;
  whaleAddress?: string;
  status?: SubscriptionDto['status'];
  network?: NetworkMode;
  limit: number;
  offset: number;
}

export interface SignalFilter {
  whaleAddress?: string;
  coin?: string;
  limit: number;
  offset: number;
}

export interface OrderFilter {
  subscriptionId?: string;
  signalId?: string;
  coin?: string;
  status?: OrderStatus;
  limit: number;
  offset: number;
}

export interface ExecutionFilter {
  subscriptionId?: string;
  orderId?: string;
  coin?: string;
  limit: number;
  offset: number;
}

export interface InsertSignalResult {
  signal: SignalDto;
  inserted: boolean;
}

/**
 * engine schema 仓储接口（严格限定在 engine.subscriptions / signals / orders / executions）
 */
export interface EngineRepository {
  createSubscription(input: CreateSubscriptionRequest): Promise<SubscriptionDto>;
  getSubscriptionById(id: string): Promise<SubscriptionDto | null>;
  listSubscriptions(filter: SubscriptionFilter): Promise<{ items: SubscriptionDto[]; total: number }>;
  listActiveSubscriptionsByWhale(
    network: NetworkMode,
    whaleAddress: string,
  ): Promise<SubscriptionDto[]>;
  listAllActiveSubscriptions(): Promise<SubscriptionDto[]>;
  countNonStoppedSubscriptionsByUser(userId: string, network: NetworkMode): Promise<number>;
  updateSubscription(id: string, patch: UpdateSubscriptionRequest): Promise<SubscriptionDto | null>;
  addDecoupledCoin(id: string, coin: string): Promise<SubscriptionDto | null>;
  updateSubscriptionCoinRoutes(
    id: string,
    coinAccountRoutes: NonNullable<SubscriptionDto['coinAccountRoutes']>,
  ): Promise<SubscriptionDto | null>;

  insertSignalIdempotent(input: InsertSignalInput): Promise<InsertSignalResult>;
  listSignals(filter: SignalFilter): Promise<{ items: SignalDto[]; total: number }>;

  createOrder(input: CreateOrderInput): Promise<OrderDto>;
  updateOrderStatus(
    id: string,
    patch: { status: OrderStatus; hlOid?: number | null; errorMessage?: string | null },
  ): Promise<OrderDto | null>;
  listOrders(filter: OrderFilter): Promise<{ items: OrderDto[]; total: number }>;

  createExecution(input: CreateExecutionInput): Promise<ExecutionDto>;
  listExecutions(filter: ExecutionFilter): Promise<{ items: ExecutionDto[]; total: number }>;
}
