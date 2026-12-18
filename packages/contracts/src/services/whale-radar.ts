import { z } from 'zod';
import { EvmAddressSchema, PaginationQuerySchema } from '../common.js';

/** 鲸鱼分级 */
export const WhaleTierSchema = z.enum(['S', 'A', 'B', 'eliminated']);
export type WhaleTier = z.infer<typeof WhaleTierSchema>;

/** 鲸鱼状态 */
export const WhaleStatusSchema = z.enum(['candidate', 'whitelisted', 'demoted', 'eliminated']);
export type WhaleStatus = z.infer<typeof WhaleStatusSchema>;

/** 鲸鱼基础信息 DTO */
export const WhaleDtoSchema = z.object({
  address: EvmAddressSchema,
  source: z.enum(['leaderboard', 'realtime_stream', 'manual']),
  status: WhaleStatusSchema,
  tier: WhaleTierSchema,
  styleTag: z.string().nullable(),
  score: z.number().nullable(),
  pnl90dUsdc: z.string().nullable(),
  winRate: z.number().nullable(),
  retentionRate60s: z.number().nullable(),
  maxDrawdown: z.number().nullable(),
  avgLeverage: z.number().nullable(),
  modelVersion: z.string().nullable(),
  demotionReason: z.string().nullable(),
  updatedAt: z.string(),
});
export type WhaleDto = z.infer<typeof WhaleDtoSchema>;

/** 鲸鱼查询参数 */
export const WhaleListQuerySchema = PaginationQuerySchema.extend({
  status: WhaleStatusSchema.optional(),
  tier: WhaleTierSchema.optional(),
});
export type WhaleListQuery = z.infer<typeof WhaleListQuerySchema>;

/** 鲸鱼列表响应 */
export const WhaleListResponseSchema = z.object({
  items: z.array(WhaleDtoSchema),
  total: z.number().int().nonnegative(),
});
export type WhaleListResponse = z.infer<typeof WhaleListResponseSchema>;

/** 更新鲸鱼白名单状态请求 */
export const UpdateWhaleWhitelistRequestSchema = z.object({
  address: EvmAddressSchema,
  whitelisted: z.boolean(),
  tier: WhaleTierSchema.optional(),
  reason: z.string().optional(),
});
export type UpdateWhaleWhitelistRequest = z.infer<typeof UpdateWhaleWhitelistRequestSchema>;

/** 实时降级鲸鱼请求 */
export const DemoteWhaleRequestSchema = z.object({
  address: EvmAddressSchema,
  reason: z.string().min(1),
  triggeredBy: z.string().min(1).default('whale-radar'),
});
export type DemoteWhaleRequest = z.infer<typeof DemoteWhaleRequestSchema>;

/** 鲸鱼评分模型版本 DTO */
export const WhaleModelVersionDtoSchema = z.object({
  version: z.string().min(1),
  description: z.string(),
  rulesConfig: z.record(z.string(), z.unknown()),
  weightsConfig: z.record(z.string(), z.unknown()),
  status: z.enum(['draft', 'shadow', 'active', 'rolled_back', 'archived']),
  approvedBy: z.string().nullable(),
  activatedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type WhaleModelVersionDto = z.infer<typeof WhaleModelVersionDtoSchema>;

/** 激活或回滚模型版本请求 */
export const SwitchWhaleModelVersionRequestSchema = z.object({
  version: z.string().min(1),
  operator: z.string().min(1),
  reason: z.string().optional(),
});
export type SwitchWhaleModelVersionRequest = z.infer<typeof SwitchWhaleModelVersionRequestSchema>;
