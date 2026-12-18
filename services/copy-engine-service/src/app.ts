import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateSubscriptionRequestSchema,
  EvmAddressSchema,
  NetworkModeSchema,
  PaginationQuerySchema,
  ReplaySignalsRequestSchema,
  SignalQuerySchema,
  UpdateSubscriptionRequestSchema,
  WhaleFillEventSchema,
  type DependencyHealth,
} from '@echelonfi/contracts';
import { createServiceApp, parseWithSchema } from '@echelonfi/service-kit';
import type { CopyEngineConfig } from './config.js';
import type { ExecutionAdapter } from './clients/execution-adapter.js';
import type { CopyEngine } from './engine/copy-engine.js';
import { runHistoricalReplay } from './engine/replay-runner.js';

const SubscriptionQuerySchema = PaginationQuerySchema.extend({
  userId: z.string().optional(),
  whaleAddress: EvmAddressSchema.optional(),
  status: z.enum(['active', 'paused', 'stopped', 'circuit_broken']).optional(),
  network: NetworkModeSchema.optional(),
});

const OrderQuerySchema = PaginationQuerySchema.extend({
  subscriptionId: z.string().optional(),
  signalId: z.string().optional(),
  coin: z.string().optional(),
  status: z
    .enum(['pending', 'submitted', 'resting', 'filled', 'partial', 'canceled', 'rejected'])
    .optional(),
});

const ExecutionQuerySchema = PaginationQuerySchema.extend({
  subscriptionId: z.string().optional(),
  orderId: z.string().optional(),
  coin: z.string().optional(),
});

const ExtendedReplayRequestSchema = ReplaySignalsRequestSchema.extend({
  fills: z.array(WhaleFillEventSchema).optional(),
  fixedMarginUsdc: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  maxLeverage: z.number().int().min(1).max(50).optional(),
  stopLossPct: z.number().positive().max(0.9).optional(),
  initialWhalePositions: z.record(z.string(), z.number()).optional(),
  decisionEnabled: z.boolean().optional(),
});

export interface CreateCopyEngineAppOptions {
  config: CopyEngineConfig;
  engine: CopyEngine;
  realReplayAdapter?: ExecutionAdapter;
  healthCheck?: () => Promise<Record<string, DependencyHealth>>;
  logger?: boolean;
}

/**
 * 构建 copy-engine-service Fastify 应用实例与所有 REST 路由
 */
export async function createCopyEngineApp(
  options: CreateCopyEngineAppOptions,
): Promise<FastifyInstance> {
  const { config, engine } = options;

  const app = await createServiceApp({
    serviceName: 'copy-engine-service',
    version: '1.0.0',
    network: config.network,
    logger: options.logger ?? true,
    healthCheck: options.healthCheck,
  });

  // 1. 创建跟单订阅
  app.post('/v1/subscriptions', async (request, reply) => {
    const body = parseWithSchema(CreateSubscriptionRequestSchema, request.body);
    const created = await engine.createSubscription(body);
    return reply.status(201).send(created);
  });

  // 2. 查询跟单订阅列表
  app.get('/v1/subscriptions', async (request) => {
    const query = parseWithSchema(SubscriptionQuerySchema, request.query);
    return engine.repo.listSubscriptions(query);
  });

  // 3. 更新跟单订阅参数/状态
  app.patch('/v1/subscriptions/:id', async (request) => {
    const { id } = parseWithSchema(z.object({ id: z.string().min(1) }), request.params);
    const body = parseWithSchema(UpdateSubscriptionRequestSchema, request.body);
    return engine.updateSubscription(id, body);
  });

  // 4. 一键停止跟单并平仓撤止损
  app.post('/v1/subscriptions/:id/stop', async (request) => {
    const { id } = parseWithSchema(z.object({ id: z.string().min(1) }), request.params);
    return engine.stopSubscription(id);
  });

  // 5. 查询已归类鲸鱼信号
  app.get('/v1/signals', async (request) => {
    const query = parseWithSchema(SignalQuerySchema, request.query);
    return engine.repo.listSignals(query);
  });

  // 6. 查询跟单订单
  app.get('/v1/orders', async (request) => {
    const query = parseWithSchema(OrderQuerySchema, request.query);
    return engine.repo.listOrders(query);
  });

  // 7. 查询跟单成交回报
  app.get('/v1/executions', async (request) => {
    const query = parseWithSchema(ExecutionQuerySchema, request.query);
    return engine.repo.listExecutions(query);
  });

  // 8. 测试网历史信号回放入口
  app.post('/v1/replay/run', async (request) => {
    const body = parseWithSchema(ExtendedReplayRequestSchema, request.body);
    return runHistoricalReplay({
      config,
      input: {
        ...body,
        whaleAddress: body.whaleAddress as `0x${string}`,
      },
      decisionEvaluator: engine.decisionEvaluator,
      realAdapter: options.realReplayAdapter,
    });
  });

  return app;
}
