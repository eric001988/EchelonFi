import { Redis } from 'ioredis';
import type { z } from 'zod';
import type { DependencyHealth, RedisStreamName } from '@echelonfi/contracts';
import { getServiceInfraConfig } from './env.js';

export interface CreateRedisOptions {
  host?: string;
  port?: number;
  password?: string;
  keyPrefix?: string;
}

/**
 * 创建 Redis 客户端
 */
export function createRedisClient(options: CreateRedisOptions = {}): Redis {
  const infra = getServiceInfraConfig();
  return new Redis({
    host: options.host ?? infra.redis.host,
    port: options.port ?? infra.redis.port,
    password: options.password ?? infra.redis.password,
    keyPrefix: options.keyPrefix,
    maxRetriesPerRequest: 3,
    lazyConnect: false,
  });
}

/** 检测 Redis 连通性 */
export async function checkRedisHealth(redis: Redis): Promise<DependencyHealth> {
  const start = Date.now();
  try {
    const pong = await redis.ping();
    return {
      status: pong === 'PONG' ? 'up' : 'degraded',
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface StreamRecord<T> {
  id: string;
  data: T;
}

/**
 * Redis Stream 生产者与消费组封装
 */
export class RedisStreamClient {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  /** 向指定 Stream 追加 JSON 消息，支持近似 MAXLEN 修剪 */
  async publish<T>(
    stream: RedisStreamName | string,
    payload: T,
    maxLenApprox = 100_000,
  ): Promise<string> {
    const serialized = JSON.stringify(payload);
    const id = await this.redis.xadd(
      stream,
      'MAXLEN',
      '~',
      String(maxLenApprox),
      '*',
      'payload',
      serialized,
    );
    if (!id) {
      throw new Error(`Redis XADD 写入 ${stream} 失败`);
    }
    return id;
  }

  /** 确保消费组存在（若已存在则幂等忽略 BUSYGROUP 错误） */
  async ensureConsumerGroup(
    stream: RedisStreamName | string,
    groupName: string,
    startId: '$' | '0' = '$',
  ): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', stream, groupName, startId, 'MKSTREAM');
    } catch (err) {
      if (err instanceof Error && err.message.includes('BUSYGROUP')) {
        return;
      }
      throw err;
    }
  }

  /** 从消费组读取消息并做可选 Zod 入口校验 */
  async readGroup<T = unknown>(params: {
    stream: RedisStreamName | string;
    groupName: string;
    consumerName: string;
    count?: number;
    blockMs?: number;
    schema?: z.ZodType<T>;
  }): Promise<Array<StreamRecord<T>>> {
    const count = params.count ?? 20;
    const blockMs = params.blockMs ?? 2000;

    const raw = (await this.redis.xreadgroup(
      'GROUP',
      params.groupName,
      params.consumerName,
      'COUNT',
      count,
      'BLOCK',
      blockMs,
      'STREAMS',
      params.stream,
      '>',
    )) as Array<[string, Array<[string, string[]]>]> | null;

    if (!raw || raw.length === 0) {
      return [];
    }

    const records: Array<StreamRecord<T>> = [];
    for (const [, entries] of raw) {
      for (const [id, fields] of entries) {
        const payloadIdx = fields.indexOf('payload');
        const payloadStr = payloadIdx >= 0 ? fields[payloadIdx + 1] : undefined;
        if (!payloadStr) continue;
        try {
          const parsedJson: unknown = JSON.parse(payloadStr);
          const data = params.schema ? params.schema.parse(parsedJson) : (parsedJson as T);
          records.push({ id, data });
        } catch (err) {
          console.warn(
            `[RedisStreamClient] 跳过格式异常消息 stream=${params.stream} group=${params.groupName} id=${id}: ${err instanceof Error ? err.message : 'parse error'}`,
          );
        }
      }
    }
    return records;
  }

  /** 确认消息消费完成 */
  async ack(
    stream: RedisStreamName | string,
    groupName: string,
    messageIds: string | string[],
  ): Promise<number> {
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    if (ids.length === 0) return 0;
    return this.redis.xack(stream, groupName, ...ids);
  }
}
