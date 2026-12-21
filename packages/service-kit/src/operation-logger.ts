import { randomUUID } from 'node:crypto';
import type { ClickHouseClient } from '@clickhouse/client';
import { NetworkModeSchema, type NetworkMode } from '@echelonfi/contracts';
import { z } from 'zod';
import { createClickHouseClient } from './clickhouse.js';

/** 统一用户操作类型枚举（覆盖账号、资金、订阅、风控、策略与手动干预全链路） */
export const USER_OPERATION_TYPES = [
  'user_login',
  'create_account',
  'deposit',
  'withdraw',
  'select_koi',
  'subscribe_koi',
  'unsubscribe_koi',
  'pause_sub',
  'resume_sub',
  'update_risk_params',
  'toggle_strategy',
  'manual_close',
  'manual_reduce',
  'decouple_coin',
  'approve_proposal',
  'reject_proposal',
  'switch_skill_version',
] as const;

export const UserOperationTypeSchema = z.enum(USER_OPERATION_TYPES);
export type UserOperationType = z.infer<typeof UserOperationTypeSchema>;

/** 操作目标实体类型枚举 */
export const OPERATION_TARGET_ENTITY_TYPES = [
  'user',
  'account',
  'transfer',
  'koi',
  'subscription',
  'position',
  'strategy',
  'skill',
  'ruleset',
  'proposal',
] as const;

export const OperationTargetEntityTypeSchema = z.enum(OPERATION_TARGET_ENTITY_TYPES);
export type OperationTargetEntityType = z.infer<typeof OperationTargetEntityTypeSchema>;

/** 操作触发来源枚举 */
export const OPERATION_ACTOR_SOURCES = [
  'web_panel',
  'api',
  'system_circuit_breaker',
] as const;

export const OperationActorSourceSchema = z.enum(OPERATION_ACTOR_SOURCES);
export type OperationActorSource = z.infer<typeof OperationActorSourceSchema>;

/** 记录用户操作日志入参 Schema（入口单次校验） */
export const UserOperationLogInputSchema = z.object({
  eventId: z.string().uuid().optional(),
  userId: z.string().min(1),
  copyAccountAddress: z.string().optional().default(''),
  subscriptionId: z.string().optional().default(''),
  network: NetworkModeSchema.optional().default('mainnet'),
  operationType: UserOperationTypeSchema,
  targetEntityType: OperationTargetEntityTypeSchema,
  targetEntityId: z.string().min(1),
  beforeState: z.unknown().optional(),
  afterState: z.unknown().optional(),
  context: z.unknown().optional(),
  actorSource: OperationActorSourceSchema.optional().default('web_panel'),
  eventTimeMs: z.number().int().positive().optional(),
});

export type UserOperationLogInput = z.input<typeof UserOperationLogInputSchema>;

/** ClickHouse echelonfi.user_operation_logs 行结构 */
export interface UserOperationLogRow {
  event_id: string;
  user_id: string;
  copy_account_address: string;
  subscription_id: string;
  network: NetworkMode;
  operation_type: UserOperationType;
  target_entity_type: OperationTargetEntityType;
  target_entity_id: string;
  before_state_json: string;
  after_state_json: string;
  context_json: string;
  actor_source: OperationActorSource;
  event_time_ms: number;
  ingested_at_ms: number;
}

export type OperationLogWarnFn = (message: string, meta?: Record<string, unknown>) => void;

const SENSITIVE_KEY_RE = /(private[-_]?key|secret|password|mnemonic|seed|api[-_]?key|signature)/i;

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function safeJsonObjectString(value: unknown): string {
  if (value === undefined || value === null) return '{}';
  try {
    return JSON.stringify(sanitizeValue(value));
  } catch {
    return '{}';
  }
}

/** 将强类型入参转换为 ClickHouse user_operation_logs 落库行 */
export function buildUserOperationLogRow(
  input: UserOperationLogInput,
  nowMs: number = Date.now(),
): UserOperationLogRow {
  const parsed = UserOperationLogInputSchema.parse(input);
  return {
    event_id: parsed.eventId ?? randomUUID(),
    user_id: parsed.userId,
    copy_account_address: parsed.copyAccountAddress.toLowerCase(),
    subscription_id: parsed.subscriptionId,
    network: parsed.network,
    operation_type: parsed.operationType,
    target_entity_type: parsed.targetEntityType,
    target_entity_id: parsed.targetEntityId,
    before_state_json: safeJsonObjectString(parsed.beforeState),
    after_state_json: safeJsonObjectString(parsed.afterState),
    context_json: safeJsonObjectString(parsed.context),
    actor_source: parsed.actorSource,
    event_time_ms: parsed.eventTimeMs ?? nowMs,
    ingested_at_ms: nowMs,
  };
}

export interface UserOperationLoggerOptions {
  clickhouse?: ClickHouseClient;
  /** 写入目标表（默认 echelonfi.user_operation_logs） */
  table?: string;
  /** 是否开启异步批刷模式（默认 false 直写；高频服务可开启批刷） */
  batch?: boolean;
  /** 批刷触发条数阈值（默认 50） */
  maxBatchSize?: number;
  /** 批刷最大滞留时间（默认 2000ms） */
  flushIntervalMs?: number;
  /** 队列最大缓存条数，防下游长期故障导致内存膨胀（默认 2000） */
  maxQueueSize?: number;
  /** 失败告警回调（默认 console.warn），绝不向外抛错阻断业务 */
  onWarn?: OperationLogWarnFn;
}

const DEFAULT_TABLE = 'echelonfi.user_operation_logs';

function defaultWarn(message: string, meta?: Record<string, unknown>): void {
  console.warn(`[operation-logger] ${message}`, meta ?? {});
}

/**
 * 统一用户操作审计日志写入器（支持直写与轻量异步批刷，失败只告警不阻断主链路）
 */
export class UserOperationLogger {
  private readonly clickhouse: ClickHouseClient;
  private readonly ownsClient: boolean;
  private readonly table: string;
  private readonly batchEnabled: boolean;
  private readonly maxBatchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly onWarn: OperationLogWarnFn;
  private readonly queue: UserOperationLogRow[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<boolean> | null = null;

  constructor(options: UserOperationLoggerOptions = {}) {
    this.ownsClient = !options.clickhouse;
    this.clickhouse = options.clickhouse ?? createClickHouseClient({ mode: 'rw' });
    this.table = options.table ?? DEFAULT_TABLE;
    this.batchEnabled = options.batch ?? false;
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? 50);
    this.flushIntervalMs = Math.max(100, options.flushIntervalMs ?? 2_000);
    this.maxQueueSize = Math.max(this.maxBatchSize, options.maxQueueSize ?? 2_000);
    this.onWarn = options.onWarn ?? defaultWarn;
  }

  /** 记录单条用户操作日志；批刷模式下入队，直写模式下立刻异步写入（不抛异常） */
  async record(input: UserOperationLogInput): Promise<boolean> {
    let row: UserOperationLogRow;
    try {
      row = buildUserOperationLogRow(input);
    } catch (err) {
      this.onWarn('用户操作日志入参校验失败，已跳过写入', {
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }

    if (!this.batchEnabled) {
      return this.insertRows([row]);
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
      this.onWarn('用户操作日志队列已达上限，丢弃最旧一条记录', {
        maxQueueSize: this.maxQueueSize,
      });
    }
    this.queue.push(row);

    if (this.queue.length >= this.maxBatchSize) {
      return this.flush();
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, this.flushIntervalMs);
      this.flushTimer.unref();
    }
    return true;
  }

  /** 刷空队列中的全部待写操作日志 */
  async flush(): Promise<boolean> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushing) {
      return this.flushing;
    }
    if (this.queue.length === 0) {
      return true;
    }

    const batch = this.queue.splice(0, this.queue.length);
    const task = this.insertRows(batch).finally(() => {
      this.flushing = null;
    });
    this.flushing = task;
    return task;
  }

  /** 刷盘并释放内部创建的客户端连接（外部传入的连接由调用方管理） */
  async close(): Promise<void> {
    await this.flush();
    if (this.ownsClient) {
      try {
        await this.clickhouse.close();
      } catch (err) {
        this.onWarn('关闭操作日志 ClickHouse 客户端失败', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async insertRows(rows: UserOperationLogRow[]): Promise<boolean> {
    if (rows.length === 0) return true;
    try {
      await this.clickhouse.insert({
        table: this.table,
        values: rows,
        format: 'JSONEachRow',
      });
      return true;
    } catch (err) {
      this.onWarn('写入 user_operation_logs 失败（不阻断业务主链路）', {
        table: this.table,
        count: rows.length,
        operationTypes: [...new Set(rows.map((r) => r.operation_type))],
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
}

let sharedDefaultClient: ClickHouseClient | null = null;

function getSharedDefaultClient(): ClickHouseClient {
  if (!sharedDefaultClient) {
    sharedDefaultClient = createClickHouseClient({ mode: 'rw' });
  }
  return sharedDefaultClient;
}

export interface RecordUserOperationLogOptions {
  clickhouse?: ClickHouseClient;
  table?: string;
  onWarn?: OperationLogWarnFn;
}

/**
 * 轻量一站式用户操作日志记录函数（直写 CH echelonfi.user_operation_logs，失败仅告警绝不阻断业务）
 */
export async function recordUserOperationLog(
  input: UserOperationLogInput,
  options: RecordUserOperationLogOptions = {},
): Promise<boolean> {
  const onWarn = options.onWarn ?? defaultWarn;
  let row: UserOperationLogRow;
  try {
    row = buildUserOperationLogRow(input);
  } catch (err) {
    onWarn('用户操作日志入参校验失败，已跳过写入', {
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  try {
    const client = options.clickhouse ?? getSharedDefaultClient();
    await client.insert({
      table: options.table ?? DEFAULT_TABLE,
      values: [row],
      format: 'JSONEachRow',
    });
    return true;
  } catch (err) {
    onWarn('写入 user_operation_logs 失败（不阻断业务主链路）', {
      table: options.table ?? DEFAULT_TABLE,
      operationType: row.operation_type,
      userId: row.user_id,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
