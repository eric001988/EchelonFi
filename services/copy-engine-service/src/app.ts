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
import { AppError, createServiceApp, parseWithSchema } from '@echelonfi/service-kit';
import type { JwtAuthVerifier } from './clients/auth-verifier.js';
import type { ExecutionAdapter } from './clients/execution-adapter.js';
import type { CopyEngineConfig } from './config.js';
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
  jwtVerifier?: JwtAuthVerifier;
  /** @deprecated 历史回放强制 dryRun，禁止真实下单，此项被忽略（保留仅为兼容调用签名） */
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
  const { config, engine, jwtVerifier } = options;

  async function resolveAuthUserId(authHeader: string | undefined): Promise<string | null> {
    const trimmed = authHeader?.trim();
    if (!trimmed) {
      if (config.requireAuth) {
        throw new AppError('UNAUTHORIZED', '缺少 Authorization Bearer Token', 401);
      }
      return null;
    }
    if (!trimmed.toLowerCase().startsWith('bearer ')) {
      throw new AppError('UNAUTHORIZED', 'Authorization 头必须为 Bearer Token', 401);
    }
    if (!jwtVerifier) {
      if (config.requireAuth) {
        throw new AppError('INTERNAL_ERROR', 'JWT 验签器未配置', 500);
      }
      return null;
    }
    const token = trimmed.slice(7).trim();
    const claims = await jwtVerifier.verifyBearerToken(token);
    return claims.userId;
  }

  const app = await createServiceApp({
    serviceName: 'copy-engine-service',
    version: '1.0.0',
    network: config.network,
    logger: options.logger ?? true,
    healthCheck: options.healthCheck,
  });

  // 1. 创建跟单订阅（防 IDOR：若携带 JWT 或启用鉴权则强校验 userId === claims.userId）
  app.post('/v1/subscriptions', async (request, reply) => {
    const authUserId = await resolveAuthUserId(request.headers.authorization);
    const body = parseWithSchema(CreateSubscriptionRequestSchema, request.body);
    if (authUserId && body.userId !== authUserId) {
      throw new AppError('FORBIDDEN', '禁止越权为其他用户创建跟单订阅', 403);
    }
    const created = await engine.createSubscription(body);
    return reply.status(201).send(created);
  });

  // 2. 查询跟单订阅列表
  app.get('/v1/subscriptions', async (request) => {
    const authUserId = await resolveAuthUserId(request.headers.authorization);
    const query = parseWithSchema(SubscriptionQuerySchema, request.query);
    if (authUserId) {
      if (query.userId && query.userId !== authUserId) {
        throw new AppError('FORBIDDEN', '禁止越权查询其他用户的订阅列表', 403);
      }
      return engine.repo.listSubscriptions({ ...query, userId: authUserId });
    }
    return engine.repo.listSubscriptions(query);
  });

  // 3. 更新跟单订阅参数/状态（防 IDOR 归属校验）
  app.patch('/v1/subscriptions/:id', async (request) => {
    const authUserId = await resolveAuthUserId(request.headers.authorization);
    const { id } = parseWithSchema(z.object({ id: z.string().min(1) }), request.params);
    if (authUserId) {
      const existing = await engine.repo.getSubscriptionById(id);
      if (!existing) {
        throw new AppError('NOT_FOUND', `未找到订阅 ${id}`, 404);
      }
      if (existing.userId !== authUserId) {
        throw new AppError('FORBIDDEN', '禁止越权修改其他用户的跟单订阅', 403);
      }
    }
    const body = parseWithSchema(UpdateSubscriptionRequestSchema, request.body);
    return engine.updateSubscription(id, body);
  });

  // 4. 一键停止跟单并平仓撤止损（防 IDOR 归属校验）
  app.post('/v1/subscriptions/:id/stop', async (request) => {
    const authUserId = await resolveAuthUserId(request.headers.authorization);
    const { id } = parseWithSchema(z.object({ id: z.string().min(1) }), request.params);
    if (authUserId) {
      const existing = await engine.repo.getSubscriptionById(id);
      if (!existing) {
        throw new AppError('NOT_FOUND', `未找到订阅 ${id}`, 404);
      }
      if (existing.userId !== authUserId) {
        throw new AppError('FORBIDDEN', '禁止越权平仓/停止其他用户的跟单订阅', 403);
      }
    }
    return engine.stopSubscription(id);
  });

  // 5. 查询已归类鲸鱼信号
  app.get('/v1/signals', async (request) => {
    const query = parseWithSchema(SignalQuerySchema, request.query);
    return engine.repo.listSignals(query);
  });

  // 6. 查询跟单订单
  app.get('/v1/orders', async (request) => {
    const authUserId = await resolveAuthUserId(request.headers.authorization);
    const query = parseWithSchema(OrderQuerySchema, request.query);
    if (authUserId && query.subscriptionId) {
      const sub = await engine.repo.getSubscriptionById(query.subscriptionId);
      if (sub && sub.userId !== authUserId) {
        throw new AppError('FORBIDDEN', '禁止越权查询其他用户的订单记录', 403);
      }
    }
    return engine.repo.listOrders(query);
  });

  // 7. 查询跟单成交回报
  app.get('/v1/executions', async (request) => {
    const authUserId = await resolveAuthUserId(request.headers.authorization);
    const query = parseWithSchema(ExecutionQuerySchema, request.query);
    if (authUserId && query.subscriptionId) {
      const sub = await engine.repo.getSubscriptionById(query.subscriptionId);
      if (sub && sub.userId !== authUserId) {
        throw new AppError('FORBIDDEN', '禁止越权查询其他用户的成交记录', 403);
      }
    }
    return engine.repo.listExecutions(query);
  });

  // 8. 历史信号回放入口（强制 dryRun，禁止真实下单；按历史 asOfMs 决策、按历史成交价定价）
  app.post('/v1/replay/run', async (request) => {
    const body = parseWithSchema(ExtendedReplayRequestSchema, request.body);
    return runHistoricalReplay({
      config,
      input: {
        ...body,
        dryRun: true,
        whaleAddress: body.whaleAddress as `0x${string}`,
      },
      decisionEvaluator: engine.decisionEvaluator,
    });
  });

  return app;
}
