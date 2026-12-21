import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema, PaginationQuerySchema } from '../common.js';
import { RiskPreferenceSchema } from './decision.js';

/** 跟单模式 */
export const CopyModeSchema = z.enum(['fixed_amount', 'proportional']);
export type CopyMode = z.infer<typeof CopyModeSchema>;

/** 创建跟单订阅请求 */
export const CreateSubscriptionRequestSchema = z.object({
  userId: z.string().min(1),
  copyAccountId: z.string().min(1),
  copyAccountAddress: EvmAddressSchema,
  whaleAddress: EvmAddressSchema,
  network: NetworkModeSchema.default('testnet'),
  copyMode: CopyModeSchema.default('fixed_amount'),
  fixedMarginUsdc: z.string().regex(/^\d+(\.\d+)?$/).default('20'),
  proportionalRatio: z.number().positive().max(10).default(1),
  maxLeverage: z.number().int().min(1).max(50).default(5),
  maxSingleMarginRatio: z.number().positive().max(1).default(0.2),
  stopLossPct: z.number().positive().max(0.9).default(0.08),
  takeProfitPct: z.number().positive().max(5).nullable().optional(),
  dailyMaxLossPct: z.number().positive().max(1).default(0.1),
  riskPreference: RiskPreferenceSchema.default('balanced'),
  decisionEnabled: z.boolean().default(true),
  allowEarlyReduce: z.boolean().default(false),
});
export type CreateSubscriptionRequest = z.infer<typeof CreateSubscriptionRequestSchema>;

/** 更新跟单订阅请求 */
export const UpdateSubscriptionRequestSchema = z.object({
  status: z.enum(['active', 'paused', 'stopped']).optional(),
  copyMode: CopyModeSchema.optional(),
  fixedMarginUsdc: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  maxLeverage: z.number().int().min(1).max(50).optional(),
  stopLossPct: z.number().positive().max(0.9).optional(),
  takeProfitPct: z.number().positive().max(5).nullable().optional(),
  riskPreference: RiskPreferenceSchema.optional(),
  decisionEnabled: z.boolean().optional(),
  allowEarlyReduce: z.boolean().optional(),
});
export type UpdateSubscriptionRequest = z.infer<typeof UpdateSubscriptionRequestSchema>;

/** 单币冲突隔离路由记录（按需在同币种冲突时派生隔离子账户） */
export const CoinAccountRouteSchema = z.object({
  accountId: z.string().min(1),
  accountAddress: EvmAddressSchema,
  isolatedAt: z.string(),
  reason: z.string(),
});
export type CoinAccountRouteDto = z.infer<typeof CoinAccountRouteSchema>;

/** 跟单订阅 DTO */
export const SubscriptionDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  copyAccountId: z.string().min(1),
  copyAccountAddress: EvmAddressSchema,
  whaleAddress: EvmAddressSchema,
  network: NetworkModeSchema,
  status: z.enum(['active', 'paused', 'stopped', 'circuit_broken']),
  copyMode: CopyModeSchema,
  fixedMarginUsdc: z.string(),
  proportionalRatio: z.number(),
  maxLeverage: z.number().int(),
  maxSingleMarginRatio: z.number(),
  stopLossPct: z.number(),
  takeProfitPct: z.number().nullable(),
  dailyMaxLossPct: z.number(),
  riskPreference: RiskPreferenceSchema,
  decisionEnabled: z.boolean(),
  allowEarlyReduce: z.boolean(),
  decoupledCoins: z.array(z.string()),
  coinAccountRoutes: z.record(z.string(), CoinAccountRouteSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SubscriptionDto = z.infer<typeof SubscriptionDtoSchema>;

/** 归类后的跟单信号 DTO */
export const SignalDtoSchema = z.object({
  id: z.string().min(1),
  network: NetworkModeSchema,
  whaleAddress: EvmAddressSchema,
  coin: z.string(),
  signalType: z.enum(['open', 'add', 'reduce', 'close', 'flip']),
  side: z.enum(['buy', 'sell']),
  whalePx: z.string(),
  whaleSz: z.string(),
  sourceTid: z.number().int(),
  signalTimeMs: z.number().int(),
  createdAt: z.string(),
});
export type SignalDto = z.infer<typeof SignalDtoSchema>;

/** 信号列表查询 */
export const SignalQuerySchema = PaginationQuerySchema.extend({
  whaleAddress: EvmAddressSchema.optional(),
  coin: z.string().optional(),
});
export type SignalQuery = z.infer<typeof SignalQuerySchema>;

/** 跟单订单 DTO */
export const OrderDtoSchema = z.object({
  id: z.string().min(1),
  subscriptionId: z.string().min(1),
  signalId: z.string().min(1),
  copyAccountAddress: EvmAddressSchema,
  cloid: z.string(),
  hlOid: z.number().int().nullable(),
  coin: z.string(),
  side: z.enum(['buy', 'sell']),
  orderType: z.enum(['ioc_limit', 'stop_loss']),
  reduceOnly: z.boolean(),
  limitPx: z.string(),
  sz: z.string(),
  status: z.enum(['pending', 'submitted', 'resting', 'filled', 'partial', 'canceled', 'rejected']),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OrderDto = z.infer<typeof OrderDtoSchema>;

/** 成交回报 DTO */
export const ExecutionDtoSchema = z.object({
  id: z.string().min(1),
  orderId: z.string().min(1),
  subscriptionId: z.string().min(1),
  copyAccountAddress: EvmAddressSchema,
  coin: z.string(),
  side: z.enum(['buy', 'sell']),
  px: z.string(),
  sz: z.string(),
  feeUsdc: z.string(),
  builderFeeUsdc: z.string(),
  hlTid: z.number().int().nullable(),
  executedAt: z.string(),
});
export type ExecutionDto = z.infer<typeof ExecutionDtoSchema>;

/** 测试网/历史信号回放请求 */
export const ReplaySignalsRequestSchema = z.object({
  network: NetworkModeSchema.default('testnet'),
  whaleAddress: EvmAddressSchema,
  startTimeMs: z.number().int().nonnegative(),
  endTimeMs: z.number().int().nonnegative(),
  dryRun: z.boolean().default(true),
});
export type ReplaySignalsRequest = z.infer<typeof ReplaySignalsRequestSchema>;

/** 回放结果摘要 DTO */
export const ReplayResultDtoSchema = z.object({
  replayId: z.string().min(1),
  processedSignals: z.number().int().nonnegative(),
  generatedOrders: z.number().int().nonnegative(),
  dryRun: z.boolean(),
  completedAt: z.string(),
});
export type ReplayResultDto = z.infer<typeof ReplayResultDtoSchema>;
