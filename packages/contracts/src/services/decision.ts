import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema, PaginationQuerySchema } from '../common.js';
import { MarketSnapshotDtoSchema } from './intel.js';

/** 用户风险偏好档位 */
export const RiskPreferenceSchema = z.enum(['conservative', 'balanced', 'aggressive']);
export type RiskPreference = z.infer<typeof RiskPreferenceSchema>;

/** 决策评估请求（仅开仓/加仓调用；减仓/平仓禁止调用） */
export const EvaluateRequestSchema = z.object({
  signalId: z.string().min(1),
  network: NetworkModeSchema,
  whaleAddress: EvmAddressSchema,
  whaleTier: z.enum(['S', 'A', 'B', 'eliminated']).default('A'),
  whaleStatus: z.enum(['candidate', 'whitelisted', 'demoted', 'eliminated']).default('whitelisted'),
  coin: z.string().min(1),
  action: z.enum(['open', 'add']),
  side: z.enum(['buy', 'sell']),
  whalePx: z.string().min(1),
  whaleSz: z.string().min(1),
  whaleLeverage: z.number().positive().optional(),
  riskPreference: RiskPreferenceSchema.default('balanced'),
  snapshot: MarketSnapshotDtoSchema.optional(),
});
export type EvaluateRequest = z.infer<typeof EvaluateRequestSchema>;

/** 规则量化层输出 */
export const RuleLayerResultSchema = z.object({
  passed: z.boolean(),
  hardVeto: z.boolean(),
  vetoReason: z.string().nullable(),
  baseScore: z.number().min(0).max(100),
  baseSizeMultiplier: z.number().min(0).max(1),
});
export type RuleLayerResult = z.infer<typeof RuleLayerResultSchema>;

/** Gemini 决策模型影子输出 */
export const ShadowModelResultSchema = z.object({
  executed: z.boolean(),
  timedOut: z.boolean(),
  latencyMs: z.number().nonnegative(),
  model: z.string(),
  followProbability: z.number().min(0).max(1).nullable(),
  riskScore1To5: z.number().min(1).max(5).nullable(),
  suggestedSizeMultiplier: z.number().min(0).max(1).nullable(),
  marketRegime: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type ShadowModelResult = z.infer<typeof ShadowModelResultSchema>;

/** 决策评估响应（只降风险，绝不主动开仓或放大仓位） */
export const EvaluateResponseSchema = z.object({
  decisionId: z.string().min(1),
  signalId: z.string().min(1),
  action: z.enum(['follow', 'reduce', 'skip']),
  sizeMultiplier: z.number().min(0).max(1),
  riskLevel: z.number().int().min(1).max(5),
  shadowMode: z.boolean(),
  degradedToRuleLayer: z.boolean(),
  reason: z.string(),
  modelVersion: z.string(),
  latencyMs: z.number().nonnegative(),
  ruleLayer: RuleLayerResultSchema,
  shadowModel: ShadowModelResultSchema.nullable(),
  evaluatedAt: z.string(),
});
export type EvaluateResponse = z.infer<typeof EvaluateResponseSchema>;

/** 决策日志 DTO */
export const DecisionLogDtoSchema = z.object({
  id: z.string().min(1),
  signalId: z.string().min(1),
  whaleAddress: EvmAddressSchema,
  coin: z.string(),
  action: z.enum(['follow', 'reduce', 'skip']),
  sizeMultiplier: z.number(),
  riskLevel: z.number().int(),
  shadowMode: z.boolean(),
  degradedToRuleLayer: z.boolean(),
  reason: z.string(),
  modelVersion: z.string(),
  latencyMs: z.number(),
  ruleLayer: RuleLayerResultSchema,
  shadowModel: ShadowModelResultSchema.nullable(),
  createdAt: z.string(),
});
export type DecisionLogDto = z.infer<typeof DecisionLogDtoSchema>;

/** 决策日志查询参数 */
export const DecisionLogQuerySchema = PaginationQuerySchema.extend({
  signalId: z.string().optional(),
  coin: z.string().optional(),
  whaleAddress: EvmAddressSchema.optional(),
});
export type DecisionLogQuery = z.infer<typeof DecisionLogQuerySchema>;
