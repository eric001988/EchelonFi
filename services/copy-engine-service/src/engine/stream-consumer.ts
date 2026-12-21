import type { Redis } from 'ioredis';
import {
  REDIS_STREAMS,
  WhaleFillEventSchema,
  type ExecutionReportEvent,
  type WhaleFillEvent,
} from '@echelonfi/contracts';
import { RedisStreamClient } from '@echelonfi/service-kit';
import type { CopyEngine, EngineLogger, StreamPublisher } from './copy-engine.js';

export class RedisExecutionReportPublisher implements StreamPublisher {
  private readonly streamClient: RedisStreamClient;

  constructor(redis: Redis) {
    this.streamClient = new RedisStreamClient(redis);
  }

  async publishExecutionReport(event: ExecutionReportEvent): Promise<void> {
    await this.streamClient.publish(REDIS_STREAMS.EXECUTION_REPORTS, event);
  }
}

/**
 * Redis Stream 消费组（XREADGROUP + ACK + 启动/离线 Pending 补消费）
 */
export class WhaleFillStreamConsumer {
  private readonly redis: Redis;
  private readonly streamClient: RedisStreamClient;
  private readonly engine: CopyEngine;
  private readonly groupName: string;
  private readonly consumerName: string;
  private readonly logger: EngineLogger;

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private lastPendingPollAt = 0;

  constructor(options: {
    redis: Redis;
    engine: CopyEngine;
    groupName: string;
    consumerName: string;
    logger?: EngineLogger;
  }) {
    this.redis = options.redis;
    this.streamClient = new RedisStreamClient(options.redis);
    this.engine = options.engine;
    this.groupName = options.groupName;
    this.consumerName = options.consumerName;
    this.logger = options.logger ?? {
      info: (obj, msg) => console.log(msg, JSON.stringify(obj)),
      warn: (obj, msg) => console.warn(msg, JSON.stringify(obj)),
      error: (obj, msg) => console.error(msg, JSON.stringify(obj)),
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    // 使用 '0' 创建消费组并补消费 PEL，确保重启/故障期间不漏减仓/平仓信号；
    // 积压中的陈旧开/加仓信号由 CopyEngine 按 maxSignalAgeMs 统一跳过，不会配当前行情追单
    await this.streamClient.ensureConsumerGroup(
      REDIS_STREAMS.WHALE_FILLS,
      this.groupName,
      '0',
    );
    this.running = true;
    this.loopPromise = this.consumeLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }

  /**
   * 单轮拉取并处理（可用于显式触发一次消费或单元测试验证）
   */
  async pollOnce(options?: { includePending?: boolean; blockMs?: number }): Promise<number> {
    let processedCount = 0;

    if (options?.includePending ?? true) {
      processedCount += await this.drainPendingMessages();
    }

    const raw = (await this.redis.xreadgroup(
      'GROUP',
      this.groupName,
      this.consumerName,
      'COUNT',
      50,
      'BLOCK',
      options?.blockMs ?? 1500,
      'STREAMS',
      REDIS_STREAMS.WHALE_FILLS,
      '>',
    )) as Array<[string, Array<[string, string[]]>]> | null;

    if (raw && raw.length > 0) {
      for (const [, entries] of raw) {
        processedCount += await this.processEntries(entries);
      }
    }

    return processedCount;
  }

  private async drainPendingMessages(): Promise<number> {
    let drained = 0;

    // 1. 读取本消费者尚未 ACK 的 PEL 消息
    const ownPending = (await this.redis.xreadgroup(
      'GROUP',
      this.groupName,
      this.consumerName,
      'COUNT',
      50,
      'STREAMS',
      REDIS_STREAMS.WHALE_FILLS,
      '0',
    )) as Array<[string, Array<[string, string[]]>]> | null;

    if (ownPending && ownPending.length > 0) {
      for (const [, entries] of ownPending) {
        if (entries.length > 0) {
          drained += await this.processEntries(entries);
        }
      }
    }

    // 2. 认领同组其它已宕机/离线消费者超过 30 秒未 ACK 的消息
    try {
      const claimed = (await this.redis.xautoclaim(
        REDIS_STREAMS.WHALE_FILLS,
        this.groupName,
        this.consumerName,
        30_000,
        '0-0',
        'COUNT',
        50,
      )) as [string, Array<[string, string[]]>, string[]?] | null;
      const claimedEntries = claimed?.[1] ?? [];
      if (claimedEntries.length > 0) {
        drained += await this.processEntries(claimedEntries);
      }
    } catch {
      // 某些精简 Redis 兼容实现若不支持 XAUTOCLAIM，静默忽略
    }

    return drained;
  }

  private async processEntries(entries: Array<[string, string[]]>): Promise<number> {
    let handled = 0;
    const ackIds: string[] = [];

    for (const [id, fields] of entries) {
      const payloadIdx = fields.indexOf('payload');
      const payloadStr = payloadIdx >= 0 ? fields[payloadIdx + 1] : undefined;
      if (!payloadStr) {
        ackIds.push(id);
        continue;
      }

      let event: WhaleFillEvent;
      try {
        const parsedJson: unknown = JSON.parse(payloadStr);
        event = WhaleFillEventSchema.parse(parsedJson);
      } catch (err) {
        this.logger.error(
          { streamId: id, error: err instanceof Error ? err.message : String(err) },
          'Redis Stream 鲸鱼成交消息格式无效，直接 ACK 跳过毒丸消息',
        );
        ackIds.push(id);
        continue;
      }

      try {
        await this.engine.processWhaleFill(event);
        ackIds.push(id);
        handled += 1;
      } catch (err) {
        this.logger.error(
          { streamId: id, tid: event.tid, error: err instanceof Error ? err.message : String(err) },
          '处理鲸鱼成交信号失败，保留于 PEL 待下次重试',
        );
      }
    }

    if (ackIds.length > 0) {
      await this.streamClient.ack(REDIS_STREAMS.WHALE_FILLS, this.groupName, ackIds);
    }
    return handled;
  }

  private async consumeLoop(): Promise<void> {
    // 刚启动时立即做一次全量 pending 补消费
    let firstRound = true;
    while (this.running) {
      try {
        const now = Date.now();
        const shouldDrainPending = firstRound || now - this.lastPendingPollAt >= 15_000;
        if (shouldDrainPending) {
          this.lastPendingPollAt = now;
        }
        await this.pollOnce({ includePending: shouldDrainPending, blockMs: 1500 });
        firstRound = false;
      } catch (err) {
        if (!this.running) break;
        this.logger.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'Redis Stream 消费循环异常，1 秒后重试',
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
}
