import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema, PaginationQuerySchema } from '../common.js';

/** 鲸鱼分级 */
export const WhaleTierSchema = z.enum(['S', 'A', 'B', 'eliminated']);
export type WhaleTier = z.infer<typeof WhaleTierSchema>;

/** 鲸鱼状态 */
export const WhaleStatusSchema = z.enum(['candidate', 'whitelisted', 'demoted', 'eliminated']);
export type WhaleStatus = z.infer<typeof WhaleStatusSchema>;

/** 锦鲤风险风格标签（保守 / 均衡 / 激进） */
export const KoiRiskProfileSchema = z.enum(['conservative', 'balanced', 'aggressive']);
export type KoiRiskProfile = z.infer<typeof KoiRiskProfileSchema>;

/** 锦鲤雷达 V2 确定性 6 枚举风格标签（与决策 V2 100% 对齐） */
export const KoiStyleTagSchema = z.enum([
  'trend_swing',
  'breakout_momentum',
  'mean_reversion_swing',
  'multi_asset_rotator',
  'single_asset_specialist',
  'unknown',
]);
export type KoiStyleTag = z.infer<typeof KoiStyleTagSchema>;

/** 锦鲤雷达 V2 反作弊状态枚举（与 PG radar.trader_candidates CHECK 约束一致） */
export const AntiCheatStatusSchema = z.enum([
  'pending',
  'passed',
  'rejected_mm',
  'rejected_arb_hedge',
  'rejected_floating_loss',
  'rejected_lucky_sparse',
  'rejected_inactive',
  'rejected_price_coverage',
]);
export type AntiCheatStatus = z.infer<typeof AntiCheatStatusSchema>;

/** 候选回溯状态枚举（与 PG radar.trader_candidates CHECK 约束一致） */
export const CandidateBackfillStatusSchema = z.enum([
  'discovered',
  'queued',
  'l2_checking',
  'l2_pruned',
  'l2_passed',
  'backfilling',
  'backfilled',
  'excluded_pre_filter',
  'failed',
]);
export type CandidateBackfillStatus = z.infer<typeof CandidateBackfillStatusSchema>;

/** 规则集持久化状态枚举（与 PG radar.filter_rulesets CHECK 约束一致） */
export const KoiRulesetStatusSchema = z.enum([
  'draft',
  'validation',
  'active',
  'archived',
  'rolled_back',
]);
export type KoiRulesetStatus = z.infer<typeof KoiRulesetStatusSchema>;

/** 规则集 Promotion Gate 晋级裁决枚举 */
export const RulesetPromotionDecisionSchema = z.enum(['pending_approval', 'rejected']);
export type RulesetPromotionDecision = z.infer<typeof RulesetPromotionDecisionSchema>;

/** 鲸鱼基础信息 DTO（向后兼容扩展 V2 反作弊、双口径可跟单期望与完整轮次元数据） */
export const WhaleDtoSchema = z.object({
  address: EvmAddressSchema,
  source: z.enum(['leaderboard', 'realtime_stream', 'trades_slice_funnel', 'manual']),
  status: WhaleStatusSchema,
  tier: WhaleTierSchema,
  styleTag: z.string().nullable(),
  score: z.number().nullable(),
  pnl90dUsdc: z.string().nullable(),
  winRate: z.number().nullable(),
  retentionRate60s: z.number().nullable(),
  maxDrawdown: z.number().nullable(),
  avgLeverage: z.number().nullable(),
  /** 日均操作频率（次/天，按 5s 聚合同单后统计） */
  tradesPerDay: z.number().nullable().optional(),
  /** 综合盈亏比（Profit Factor = 总已实现盈利 / 总已实现亏损） */
  profitFactor: z.number().nullable().optional(),
  /** 单笔平均盈亏比（平均盈利 / 平均亏损） */
  payoffRatio: z.number().nullable().optional(),
  /** 近 30 天平仓样本数 */
  closedTradeCount: z.number().int().nonnegative().nullable().optional(),
  /** 频率画像标签（超低频波段 / 低频波段 / 中频日内 / 高频交易） */
  freqLabel: z.string().nullable().optional(),
  /** 是否活跃锦鲤（最近成交时间与近 30 天样本均达标；false 为休眠账号） */
  isActive: z.boolean().nullable().optional(),
  /** 最近一笔成交时间（毫秒时间戳，近 30 天无成交为 null） */
  lastTradeTimeMs: z.number().nullable().optional(),
  /** 近 7 天成交笔数（按 5s 聚合同单后统计） */
  recentTrades7d: z.number().int().nonnegative().nullable().optional(),
  /** 休眠原因（如「已 12 天未交易」「30 天仅 2 笔」），活跃时为 null */
  inactiveReason: z.string().nullable().optional(),
  /** V2 筛选规则集版本 */
  rulesetVersion: z.string().nullable().optional(),
  /** V2 可跟单性综合得分（0-100） */
  copyabilityScore: z.number().nullable().optional(),
  /** V2 反作弊裁决状态（旧记录默认为 legacy_unchecked） */
  antiCheatStatus: z.string().nullable().optional(),
  /** V2 反作弊硬淘汰原因代码列表 */
  rejectReasons: z.array(z.string()).optional(),
  /** V2 软告警与风险降权标签 */
  softWarnings: z.array(z.string()).optional(),
  /** V2 窗口内完整闭环持仓轮次数（排除窗口前存量仓位） */
  completeRoundTrips: z.number().int().nonnegative().nullable().optional(),
  /** V2 15s 延迟不含 Builder Fee 净可跟单期望（bps） */
  netCopyExpectancy15sRawBps: z.number().nullable().optional(),
  /** V2 15s 延迟含 Builder Fee 全摩擦净可跟单期望（bps） */
  netCopyExpectancy15sAllInBps: z.number().nullable().optional(),
  /** V2 30s 延迟不含 Builder Fee 净可跟单期望（bps） */
  netCopyExpectancy30sRawBps: z.number().nullable().optional(),
  /** V2 30s 延迟含 Builder Fee 全摩擦净可跟单期望（bps） */
  netCopyExpectancy30sAllInBps: z.number().nullable().optional(),
  /** V2 含浮亏真实最大回撤（MtM MDD，0..1） */
  mtmMaxDrawdown: z.number().nullable().optional(),
  /** V2 本地 K 线定价覆盖率（0..1） */
  candleCoverageRatio: z.number().nullable().optional(),
  /** 风险风格标签（保守 / 均衡 / 激进） */
  riskProfile: KoiRiskProfileSchema.nullable().optional(),
  /** 风险风格判定依据说明 */
  riskProfileReason: z.string().nullable().optional(),
  /** 窗口内是否无亏损平仓样本（true 时盈亏比不可算，避免展示假 ∞） */
  noLossSample: z.boolean().optional(),
  modelVersion: z.string().nullable(),
  demotionReason: z.string().nullable(),
  updatedAt: z.string(),
});
export type WhaleDto = z.infer<typeof WhaleDtoSchema>;

/** 鲸鱼查询参数 */
export const WhaleListQuerySchema = PaginationQuerySchema.extend({
  status: WhaleStatusSchema.optional(),
  tier: WhaleTierSchema.optional(),
  /** 按风险风格筛选（保守 / 均衡 / 激进） */
  riskProfile: KoiRiskProfileSchema.optional(),
  /** 是否同时返回休眠账号（默认 false，只返回活跃锦鲤） */
  includeInactive: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((v) => v === true || v === 'true' || v === '1')
    .optional(),
  /** 是否同时返回已淘汰/异常账号（默认 false，排除异常与淘汰账号） */
  includeEliminated: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((v) => v === true || v === 'true' || v === '1')
    .optional(),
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

/** V2 候选池单条记录 DTO */
export const KoiCandidateDtoSchema = z.object({
  network: NetworkModeSchema,
  address: EvmAddressSchema,
  discoverySource: z.enum(['trades_slice_funnel', 'manual', 'legacy_migration']),
  firstSeenMs: z.number(),
  lastSeenMs: z.number(),
  priorityScore: z.number(),
  backfillStatus: CandidateBackfillStatusSchema,
  fillsCount90d: z.number().int().nonnegative(),
  fillsTruncated: z.boolean(),
  antiCheatStatus: AntiCheatStatusSchema,
  rejectReasons: z.array(z.string()),
  softWarnings: z.array(z.string()),
  tier: WhaleTierSchema.nullable(),
  copyabilityScore: z.number().nullable(),
  netCopyExpectancy15sRawBps: z.number().nullable(),
  netCopyExpectancy15sAllInBps: z.number().nullable(),
  netCopyExpectancy30sRawBps: z.number().nullable(),
  netCopyExpectancy30sAllInBps: z.number().nullable(),
  completeRoundTrips: z.number().int().nonnegative().nullable(),
  mtmMaxDrawdown: z.number().nullable(),
  candleCoverageRatio: z.number().nullable(),
  styleTag: KoiStyleTagSchema.nullable(),
  /** 风险风格标签（保守 / 均衡 / 激进） */
  riskProfile: KoiRiskProfileSchema.nullable().optional(),
  /** 风险风格判定依据说明 */
  riskProfileReason: z.string().nullable().optional(),
  rulesetVersion: z.string().nullable(),
  metricsSnapshot: z.record(z.string(), z.unknown()),
  lastEvaluatedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type KoiCandidateDto = z.infer<typeof KoiCandidateDtoSchema>;

/** V2 候选池分页查询参数 */
export const KoiCandidateListQuerySchema = PaginationQuerySchema.extend({
  network: NetworkModeSchema.optional(),
  backfillStatus: CandidateBackfillStatusSchema.optional(),
  antiCheatStatus: AntiCheatStatusSchema.optional(),
  styleTag: KoiStyleTagSchema.optional(),
  tier: WhaleTierSchema.optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  onlyPassed: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((v) => v === true || v === 'true' || v === '1')
    .optional(),
});
export type KoiCandidateListQuery = z.infer<typeof KoiCandidateListQuerySchema>;

/** V2 候选池分页查询响应 */
export const KoiCandidateListResponseSchema = z.object({
  items: z.array(KoiCandidateDtoSchema),
  total: z.number().int().nonnegative(),
  statusBreakdown: z.record(z.string(), z.number().int().nonnegative()),
});
export type KoiCandidateListResponse = z.infer<typeof KoiCandidateListResponseSchema>;

/** V2 版本化筛选规则集 DTO */
export const KoiFilterRulesetDtoSchema = z.object({
  rulesetVersion: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  status: KoiRulesetStatusSchema,
  preFilterConfig: z.record(z.string(), z.unknown()),
  antiCheatThresholds: z.record(z.string(), z.unknown()),
  copyabilityWeights: z.record(z.string(), z.unknown()),
  styleClassifierConfig: z.record(z.string(), z.unknown()),
  oosValidationSummary: z.record(z.string(), z.unknown()).nullable(),
  parentVersion: z.string().nullable(),
  createdByRoundId: z.string().nullable(),
  activatedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type KoiFilterRulesetDto = z.infer<typeof KoiFilterRulesetDtoSchema>;

/** V2 规则集 Promotion Gate 单项检查明细 */
export const PromotionGateCheckSchema = z.object({
  id: z.string(),
  passed: z.boolean(),
  actual: z.union([z.number(), z.boolean(), z.string(), z.null()]),
  threshold: z.union([z.number(), z.boolean(), z.string()]),
  detail: z.string(),
});
export type PromotionGateCheck = z.infer<typeof PromotionGateCheckSchema>;

/** V2 规则集 Promotion Gate 评估输出 */
export const RulesetPromotionGateResultSchema = z.object({
  rulesetVersion: z.string(),
  decision: RulesetPromotionDecisionSchema,
  approvedForSubmission: z.boolean(),
  targetDbStatus: KoiRulesetStatusSchema,
  checks: z.array(PromotionGateCheckSchema),
  reasons: z.array(z.string()),
  summary: z.string(),
  evaluatedAt: z.string(),
});
export type RulesetPromotionGateResult = z.infer<typeof RulesetPromotionGateResultSchema>;

/** V2 触发全量/定向重算请求 */
export const RescoreRadarV2RequestSchema = z
  .object({
    network: NetworkModeSchema.optional(),
    rulesetVersion: z.string().min(1).optional(),
    addresses: z.array(EvmAddressSchema).max(500).optional(),
    asOfMs: z.coerce.number().int().positive().optional(),
    windowDays: z.coerce.number().int().min(7).max(180).default(90),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    projectToWhales: z.boolean().default(true),
  })
  .default({ windowDays: 90, limit: 200, projectToWhales: true });
export type RescoreRadarV2Request = z.infer<typeof RescoreRadarV2RequestSchema>;

/** V2 重算解剖响应 */
export const RescoreRadarV2ResponseSchema = z.object({
  network: NetworkModeSchema,
  rulesetVersion: z.string(),
  asOfMs: z.number(),
  windowDays: z.number(),
  evaluatedCount: z.number().int().nonnegative(),
  passedAntiCheatCount: z.number().int().nonnegative(),
  qualifiedTierCounts: z.object({
    S: z.number().int().nonnegative(),
    A: z.number().int().nonnegative(),
    B: z.number().int().nonnegative(),
    eliminated: z.number().int().nonnegative(),
  }),
  antiCheatStatusCounts: z.record(z.string(), z.number().int().nonnegative()),
  rejectReasonCounts: z.record(z.string(), z.number().int().nonnegative()),
  projectedWhalesCount: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  qualifiedKois: z.array(
    z.object({
      address: EvmAddressSchema,
      tier: WhaleTierSchema,
      styleTag: KoiStyleTagSchema,
      copyabilityScore: z.number(),
      completeRoundTrips: z.number().int().nonnegative(),
      netCopyExpectancy15sRawBps: z.number(),
      netCopyExpectancy15sAllInBps: z.number(),
      netCopyExpectancy30sAllInBps: z.number(),
      mtmMaxDrawdown: z.number(),
      candleCoverageRatio: z.number(),
    }),
  ),
});
export type RescoreRadarV2Response = z.infer<typeof RescoreRadarV2ResponseSchema>;
