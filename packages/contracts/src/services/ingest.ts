import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema } from '../common.js';

/** 数据源类型 */
export const IngestProviderTypeSchema = z.enum([
  'hl_official_ws',
  'quicknode_grpc',
  'hydromancer',
]);
export type IngestProviderType = z.infer<typeof IngestProviderTypeSchema>;

/** 同步鲸鱼白名单订阅请求 */
export const SyncWhitelistSubscriptionRequestSchema = z.object({
  whales: z.array(EvmAddressSchema),
  coins: z.array(z.string().min(1)).optional(),
});
export type SyncWhitelistSubscriptionRequest = z.infer<
  typeof SyncWhitelistSubscriptionRequestSchema
>;

/** 同步鲸鱼白名单订阅响应 */
export const SyncWhitelistSubscriptionResponseSchema = z.object({
  subscribedWhales: z.number().int().nonnegative(),
  subscribedCoins: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type SyncWhitelistSubscriptionResponse = z.infer<
  typeof SyncWhitelistSubscriptionResponseSchema
>;

/** 数据接入运行状态 */
export const IngestStatusResponseSchema = z.object({
  provider: IngestProviderTypeSchema,
  network: NetworkModeSchema,
  wsConnected: z.boolean(),
  subscribedWhaleCount: z.number().int().nonnegative(),
  subscribedCoinCount: z.number().int().nonnegative(),
  totalMarketFillsPersisted: z.number().int().nonnegative(),
  totalWhaleFillsPublished: z.number().int().nonnegative(),
  lastFillAt: z.string().nullable(),
  reconnectCount: z.number().int().nonnegative(),
});
export type IngestStatusResponse = z.infer<typeof IngestStatusResponseSchema>;
