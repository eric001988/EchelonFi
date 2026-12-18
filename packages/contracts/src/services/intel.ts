import { z } from 'zod';
import { NetworkModeSchema } from '../common.js';

/** 币种市场状态快照 DTO */
export const MarketSnapshotDtoSchema = z.object({
  coin: z.string().min(1),
  network: NetworkModeSchema,
  markPx: z.string(),
  midPx: z.string().nullable(),
  fundingRate: z.string(),
  openInterest: z.string(),
  dayNtlVlm: z.string(),
  volatility1h: z.number().nullable(),
  hlCexSpreadBps: z.number().nullable(),
  regime: z.enum(['uptrend', 'downtrend', 'chop', 'extreme', 'unknown']).default('unknown'),
  snapshotTime: z.string(),
});
export type MarketSnapshotDto = z.infer<typeof MarketSnapshotDtoSchema>;

/** 批量或单个行情快照查询请求 */
export const MarketSnapshotQuerySchema = z.object({
  coins: z
    .string()
    .transform((v) =>
      v
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean),
    )
    .optional(),
  network: NetworkModeSchema.default('mainnet'),
});
export type MarketSnapshotQuery = z.infer<typeof MarketSnapshotQuerySchema>;

/** 行情快照列表响应 */
export const MarketSnapshotListResponseSchema = z.object({
  snapshots: z.array(MarketSnapshotDtoSchema),
  fetchedAt: z.string(),
});
export type MarketSnapshotListResponse = z.infer<typeof MarketSnapshotListResponseSchema>;

/** 全局风险状态 DTO */
export const GlobalRiskStateDtoSchema = z.object({
  riskLevel: z.enum(['normal', 'elevated', 'extreme']),
  inMacroEventWindow: z.boolean(),
  activeEventSummary: z.string().nullable(),
  updatedAt: z.string(),
});
export type GlobalRiskStateDto = z.infer<typeof GlobalRiskStateDtoSchema>;
