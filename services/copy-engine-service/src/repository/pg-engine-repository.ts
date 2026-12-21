import type { Pool } from 'pg';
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

interface SubscriptionRow {
  id: string;
  user_id: string;
  copy_account_id: string;
  copy_account_address: string;
  whale_address: string;
  network: NetworkMode;
  status: SubscriptionDto['status'];
  copy_mode: SubscriptionDto['copyMode'];
  fixed_margin_usdc: string;
  proportional_ratio: number;
  max_leverage: number;
  max_single_margin_ratio: number;
  stop_loss_pct: number;
  take_profit_pct: number | null;
  daily_max_loss_pct: number;
  risk_preference: SubscriptionDto['riskPreference'];
  decision_enabled: boolean;
  allow_early_reduce: boolean;
  decoupled_coins: string[];
  coin_account_routes?: NonNullable<SubscriptionDto['coinAccountRoutes']> | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SignalRow {
  id: string;
  network: NetworkMode;
  whale_address: string;
  coin: string;
  signal_type: SignalDto['signalType'];
  side: SignalDto['side'];
  whale_px: string;
  whale_sz: string;
  source_tid: string | number;
  signal_time_ms: string | number;
  created_at: Date | string;
}

interface OrderRow {
  id: string;
  subscription_id: string;
  signal_id: string;
  copy_account_address: string;
  cloid: string;
  hl_oid: string | number | null;
  coin: string;
  side: OrderDto['side'];
  order_type: OrderDto['orderType'];
  reduce_only: boolean;
  limit_px: string;
  sz: string;
  status: OrderDto['status'];
  error_message: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ExecutionRow {
  id: string;
  order_id: string;
  subscription_id: string;
  copy_account_address: string;
  coin: string;
  side: ExecutionDto['side'];
  px: string;
  sz: string;
  fee_usdc: string;
  builder_fee_usdc: string;
  hl_tid: string | number | null;
  executed_at: Date | string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapSubscription(row: SubscriptionRow): SubscriptionDto {
  return {
    id: row.id,
    userId: row.user_id,
    copyAccountId: row.copy_account_id,
    copyAccountAddress: row.copy_account_address.toLowerCase() as `0x${string}`,
    whaleAddress: row.whale_address.toLowerCase() as `0x${string}`,
    network: row.network,
    status: row.status,
    copyMode: row.copy_mode,
    fixedMarginUsdc: String(row.fixed_margin_usdc),
    proportionalRatio: Number(row.proportional_ratio),
    maxLeverage: Number(row.max_leverage),
    maxSingleMarginRatio: Number(row.max_single_margin_ratio),
    stopLossPct: Number(row.stop_loss_pct),
    takeProfitPct: row.take_profit_pct !== null ? Number(row.take_profit_pct) : null,
    dailyMaxLossPct: Number(row.daily_max_loss_pct),
    riskPreference: row.risk_preference,
    decisionEnabled: Boolean(row.decision_enabled),
    allowEarlyReduce: Boolean(row.allow_early_reduce),
    decoupledCoins: Array.isArray(row.decoupled_coins) ? row.decoupled_coins : [],
    coinAccountRoutes:
      row.coin_account_routes && typeof row.coin_account_routes === 'object'
        ? row.coin_account_routes
        : {},
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapSignal(row: SignalRow): SignalDto {
  return {
    id: row.id,
    network: row.network,
    whaleAddress: row.whale_address.toLowerCase() as `0x${string}`,
    coin: row.coin,
    signalType: row.signal_type,
    side: row.side,
    whalePx: String(row.whale_px),
    whaleSz: String(row.whale_sz),
    sourceTid: Number(row.source_tid),
    signalTimeMs: Number(row.signal_time_ms),
    createdAt: toIso(row.created_at),
  };
}

function mapOrder(row: OrderRow): OrderDto {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    signalId: row.signal_id,
    copyAccountAddress: row.copy_account_address.toLowerCase() as `0x${string}`,
    cloid: row.cloid,
    hlOid: row.hl_oid !== null ? Number(row.hl_oid) : null,
    coin: row.coin,
    side: row.side,
    orderType: row.order_type,
    reduceOnly: Boolean(row.reduce_only),
    limitPx: String(row.limit_px),
    sz: String(row.sz),
    status: row.status,
    errorMessage: row.error_message,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapExecution(row: ExecutionRow): ExecutionDto {
  return {
    id: row.id,
    orderId: row.order_id,
    subscriptionId: row.subscription_id,
    copyAccountAddress: row.copy_account_address.toLowerCase() as `0x${string}`,
    coin: row.coin,
    side: row.side,
    px: String(row.px),
    sz: String(row.sz),
    feeUsdc: String(row.fee_usdc),
    builderFeeUsdc: String(row.builder_fee_usdc),
    hlTid: row.hl_tid !== null ? Number(row.hl_tid) : null,
    executedAt: toIso(row.executed_at),
  };
}

/**
 * PostgreSQL 仓储实现：严格隔离在 engine schema 下，不访问其他服务表
 */
export class PgEngineRepository implements EngineRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async createSubscription(input: CreateSubscriptionRequest): Promise<SubscriptionDto> {
    try {
      const res = await this.pool.query<SubscriptionRow>(
        `INSERT INTO engine.subscriptions (
          user_id, copy_account_id, copy_account_address, whale_address, network,
          status, copy_mode, fixed_margin_usdc, proportional_ratio, max_leverage,
          max_single_margin_ratio, stop_loss_pct, take_profit_pct, daily_max_loss_pct,
          risk_preference, decision_enabled, allow_early_reduce
        ) VALUES (
          $1, $2, $3, $4, $5,
          'active', $6, $7, $8, $9,
          $10, $11, $12, $13,
          $14, $15, $16
        )
        RETURNING *`,
        [
          input.userId,
          input.copyAccountId,
          input.copyAccountAddress.toLowerCase(),
          input.whaleAddress.toLowerCase(),
          input.network,
          input.copyMode,
          input.fixedMarginUsdc,
          input.proportionalRatio,
          input.maxLeverage,
          input.maxSingleMarginRatio,
          input.stopLossPct,
          input.takeProfitPct ?? null,
          input.dailyMaxLossPct,
          input.riskPreference,
          input.decisionEnabled,
          input.allowEarlyReduce,
        ],
      );
      return mapSubscription(res.rows[0]!);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === '23505') {
        throw new AppError('CONFLICT', '该跟单账户已存在对同一鲸鱼的订阅记录', 409);
      }
      throw err;
    }
  }

  async getSubscriptionById(id: string): Promise<SubscriptionDto | null> {
    const res = await this.pool.query<SubscriptionRow>(
      `SELECT * FROM engine.subscriptions WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapSubscription(res.rows[0]) : null;
  }

  async listSubscriptions(
    filter: SubscriptionFilter,
  ): Promise<{ items: SubscriptionDto[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.userId) {
      params.push(filter.userId);
      conditions.push(`user_id = $${params.length}`);
    }
    if (filter.whaleAddress) {
      params.push(filter.whaleAddress.toLowerCase());
      conditions.push(`whale_address = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter.network) {
      params.push(filter.network);
      conditions.push(`network = $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM engine.subscriptions ${where}`,
      params,
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const listParams = [...params, filter.limit, filter.offset];
    const rowsRes = await this.pool.query<SubscriptionRow>(
      `SELECT * FROM engine.subscriptions ${where}
       ORDER BY created_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );
    return { items: rowsRes.rows.map(mapSubscription), total };
  }

  async listActiveSubscriptionsByWhale(
    network: NetworkMode,
    whaleAddress: string,
  ): Promise<SubscriptionDto[]> {
    const res = await this.pool.query<SubscriptionRow>(
      `SELECT * FROM engine.subscriptions
       WHERE network = $1 AND whale_address = $2 AND status = 'active'
       ORDER BY created_at ASC`,
      [network, whaleAddress.toLowerCase()],
    );
    return res.rows.map(mapSubscription);
  }

  async listAllActiveSubscriptions(): Promise<SubscriptionDto[]> {
    const res = await this.pool.query<SubscriptionRow>(
      `SELECT * FROM engine.subscriptions WHERE status = 'active' ORDER BY created_at ASC`,
    );
    return res.rows.map(mapSubscription);
  }

  async countNonStoppedSubscriptionsByUser(
    userId: string,
    network: NetworkMode,
  ): Promise<number> {
    const res = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM engine.subscriptions
       WHERE user_id = $1 AND network = $2 AND status <> 'stopped'`,
      [userId, network],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async updateSubscription(
    id: string,
    patch: UpdateSubscriptionRequest,
  ): Promise<SubscriptionDto | null> {
    const sets: string[] = [];
    const params: unknown[] = [];

    const addField = (col: string, val: unknown) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };

    if (patch.status !== undefined) addField('status', patch.status);
    if (patch.copyMode !== undefined) addField('copy_mode', patch.copyMode);
    if (patch.fixedMarginUsdc !== undefined) addField('fixed_margin_usdc', patch.fixedMarginUsdc);
    if (patch.maxLeverage !== undefined) addField('max_leverage', patch.maxLeverage);
    if (patch.stopLossPct !== undefined) addField('stop_loss_pct', patch.stopLossPct);
    if (patch.takeProfitPct !== undefined) addField('take_profit_pct', patch.takeProfitPct);
    if (patch.riskPreference !== undefined) addField('risk_preference', patch.riskPreference);
    if (patch.decisionEnabled !== undefined) addField('decision_enabled', patch.decisionEnabled);
    if (patch.allowEarlyReduce !== undefined) addField('allow_early_reduce', patch.allowEarlyReduce);

    if (sets.length === 0) {
      return this.getSubscriptionById(id);
    }

    sets.push('updated_at = NOW()');
    params.push(id);

    const res = await this.pool.query<SubscriptionRow>(
      `UPDATE engine.subscriptions SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapSubscription(res.rows[0]) : null;
  }

  async addDecoupledCoin(id: string, coin: string): Promise<SubscriptionDto | null> {
    const upper = coin.toUpperCase();
    const current = await this.getSubscriptionById(id);
    if (!current) return null;
    if (current.decoupledCoins.includes(upper)) return current;

    const updated = [...current.decoupledCoins, upper];
    const res = await this.pool.query<SubscriptionRow>(
      `UPDATE engine.subscriptions
       SET decoupled_coins = $1::jsonb, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [JSON.stringify(updated), id],
    );
    return res.rows[0] ? mapSubscription(res.rows[0]) : null;
  }

  async updateSubscriptionCoinRoutes(
    id: string,
    coinAccountRoutes: NonNullable<SubscriptionDto['coinAccountRoutes']>,
  ): Promise<SubscriptionDto | null> {
    const res = await this.pool.query<SubscriptionRow>(
      `UPDATE engine.subscriptions
       SET coin_account_routes = $1::jsonb, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [JSON.stringify(coinAccountRoutes), id],
    );
    return res.rows[0] ? mapSubscription(res.rows[0]) : null;
  }

  async insertSignalIdempotent(input: InsertSignalInput): Promise<InsertSignalResult> {
    const lowerWhale = input.whaleAddress.toLowerCase();
    const insertRes = await this.pool.query<SignalRow>(
      `INSERT INTO engine.signals (
        network, whale_address, coin, signal_type, side,
        whale_px, whale_sz, source_tid, signal_time_ms, raw_payload
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
      ON CONFLICT (network, whale_address, coin, source_tid) DO NOTHING
      RETURNING *`,
      [
        input.network,
        lowerWhale,
        input.coin,
        input.signalType,
        input.side,
        input.whalePx,
        input.whaleSz,
        input.sourceTid,
        input.signalTimeMs,
        JSON.stringify(input.rawPayload),
      ],
    );

    if (insertRes.rows[0]) {
      return { signal: mapSignal(insertRes.rows[0]), inserted: true };
    }

    const existingRes = await this.pool.query<SignalRow>(
      `SELECT * FROM engine.signals
       WHERE network = $1 AND whale_address = $2 AND coin = $3 AND source_tid = $4`,
      [input.network, lowerWhale, input.coin, input.sourceTid],
    );
    return { signal: mapSignal(existingRes.rows[0]!), inserted: false };
  }

  async listSignals(filter: SignalFilter): Promise<{ items: SignalDto[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.whaleAddress) {
      params.push(filter.whaleAddress.toLowerCase());
      conditions.push(`whale_address = $${params.length}`);
    }
    if (filter.coin) {
      params.push(filter.coin.toUpperCase());
      conditions.push(`UPPER(coin) = $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM engine.signals ${where}`,
      params,
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const listParams = [...params, filter.limit, filter.offset];
    const rowsRes = await this.pool.query<SignalRow>(
      `SELECT * FROM engine.signals ${where}
       ORDER BY signal_time_ms DESC, created_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );
    return { items: rowsRes.rows.map(mapSignal), total };
  }

  async createOrder(input: CreateOrderInput): Promise<OrderDto> {
    const res = await this.pool.query<OrderRow>(
      `INSERT INTO engine.orders (
        subscription_id, signal_id, copy_account_address, cloid, hl_oid,
        coin, side, order_type, reduce_only, limit_px, sz, status, error_message
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *`,
      [
        input.subscriptionId,
        input.signalId,
        input.copyAccountAddress.toLowerCase(),
        input.cloid,
        input.hlOid,
        input.coin,
        input.side,
        input.orderType,
        input.reduceOnly,
        input.limitPx,
        input.sz,
        input.status,
        input.errorMessage,
      ],
    );
    return mapOrder(res.rows[0]!);
  }

  async updateOrderStatus(
    id: string,
    patch: { status: OrderStatus; hlOid?: number | null; errorMessage?: string | null },
  ): Promise<OrderDto | null> {
    const res = await this.pool.query<OrderRow>(
      `UPDATE engine.orders
       SET status = $1,
           hl_oid = COALESCE($2, hl_oid),
           error_message = $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [patch.status, patch.hlOid ?? null, patch.errorMessage ?? null, id],
    );
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async listOrders(filter: OrderFilter): Promise<{ items: OrderDto[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.subscriptionId) {
      params.push(filter.subscriptionId);
      conditions.push(`subscription_id = $${params.length}`);
    }
    if (filter.signalId) {
      params.push(filter.signalId);
      conditions.push(`signal_id = $${params.length}`);
    }
    if (filter.coin) {
      params.push(filter.coin.toUpperCase());
      conditions.push(`UPPER(coin) = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM engine.orders ${where}`,
      params,
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const listParams = [...params, filter.limit, filter.offset];
    const rowsRes = await this.pool.query<OrderRow>(
      `SELECT * FROM engine.orders ${where}
       ORDER BY created_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );
    return { items: rowsRes.rows.map(mapOrder), total };
  }

  async createExecution(input: CreateExecutionInput): Promise<ExecutionDto> {
    const res = await this.pool.query<ExecutionRow>(
      `INSERT INTO engine.executions (
        order_id, subscription_id, copy_account_address, coin, side,
        px, sz, fee_usdc, builder_fee_usdc, hl_tid, executed_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, NOW()))
      RETURNING *`,
      [
        input.orderId,
        input.subscriptionId,
        input.copyAccountAddress.toLowerCase(),
        input.coin,
        input.side,
        input.px,
        input.sz,
        input.feeUsdc,
        input.builderFeeUsdc,
        input.hlTid,
        input.executedAt ?? null,
      ],
    );
    return mapExecution(res.rows[0]!);
  }

  async listExecutions(
    filter: ExecutionFilter,
  ): Promise<{ items: ExecutionDto[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.subscriptionId) {
      params.push(filter.subscriptionId);
      conditions.push(`subscription_id = $${params.length}`);
    }
    if (filter.orderId) {
      params.push(filter.orderId);
      conditions.push(`order_id = $${params.length}`);
    }
    if (filter.coin) {
      params.push(filter.coin.toUpperCase());
      conditions.push(`UPPER(coin) = $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM engine.executions ${where}`,
      params,
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const listParams = [...params, filter.limit, filter.offset];
    const rowsRes = await this.pool.query<ExecutionRow>(
      `SELECT * FROM engine.executions ${where}
       ORDER BY executed_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );
    return { items: rowsRes.rows.map(mapExecution), total };
  }
}
