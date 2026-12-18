import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema } from './common.js';

/** Redis Stream 通道名称常量 */
export const REDIS_STREAMS = {
  WHALE_FILLS: 'echelon:stream:whale-fills',
  EXECUTION_REPORTS: 'echelon:stream:execution-reports',
  WHALE_MODEL_UPDATES: 'echelon:stream:whale-model-updates',
} as const;

export type RedisStreamName = (typeof REDIS_STREAMS)[keyof typeof REDIS_STREAMS];

/** 鲸鱼实时成交事件（由 ingest 推入，copy-engine 消费） */
export const WhaleFillEventSchema = z.object({
  eventId: z.string().min(1),
  source: z.enum(['hl_official_ws', 'quicknode_grpc', 'hydromancer', 'rest_reconcile']),
  network: NetworkModeSchema,
  whaleAddress: EvmAddressSchema,
  coin: z.string().min(1),
  side: z.enum(['B', 'A']),
  dir: z.string().optional(),
  px: z.string().min(1),
  sz: z.string().min(1),
  tid: z.number().int().nonnegative(),
  oid: z.number().int().nonnegative().optional(),
  hash: z.string().optional(),
  closedPnl: z.string().optional(),
  fee: z.string().optional(),
  crossed: z.boolean().optional(),
  fillTimeMs: z.number().int().nonnegative(),
  ingestedAtMs: z.number().int().nonnegative(),
});
export type WhaleFillEvent = z.infer<typeof WhaleFillEventSchema>;

/** 跟单执行回报事件（由 copy-engine 推入，供统计、风控与面板消费） */
export const ExecutionReportEventSchema = z.object({
  eventId: z.string().min(1),
  network: NetworkModeSchema,
  subscriptionId: z.string().min(1),
  userId: z.string().min(1),
  copyAccountAddress: EvmAddressSchema,
  whaleAddress: EvmAddressSchema,
  signalId: z.string().min(1),
  orderId: z.string().min(1),
  cloid: z.string().optional(),
  hlOid: z.number().int().nonnegative().optional(),
  coin: z.string().min(1),
  action: z.enum(['open', 'add', 'reduce', 'close', 'stop_loss']),
  side: z.enum(['buy', 'sell']),
  status: z.enum(['submitted', 'filled', 'partial', 'canceled', 'rejected', 'error']),
  requestedSz: z.string(),
  filledSz: z.string(),
  avgPx: z.string().optional(),
  feeUsdc: z.string().optional(),
  builderFeeUsdc: z.string().optional(),
  errorMessage: z.string().optional(),
  reportedAtMs: z.number().int().nonnegative(),
});
export type ExecutionReportEvent = z.infer<typeof ExecutionReportEventSchema>;

/** 鲸鱼模型更新 / 实时降级广播事件（由 whale-radar 或 ai-research 推入） */
export const WhaleModelUpdateEventSchema = z.object({
  eventId: z.string().min(1),
  updateType: z.enum(['model_activated', 'model_rolled_back', 'whitelist_changed', 'whale_demoted']),
  modelVersion: z.string().optional(),
  whaleAddress: EvmAddressSchema.optional(),
  tier: z.enum(['S', 'A', 'B', 'eliminated']).optional(),
  reason: z.string().optional(),
  triggeredBy: z.string().min(1),
  occurredAtMs: z.number().int().nonnegative(),
});
export type WhaleModelUpdateEvent = z.infer<typeof WhaleModelUpdateEventSchema>;
