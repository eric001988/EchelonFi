import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema, PaginationQuerySchema } from '../common.js';
import { MarketSnapshotDtoSchema } from './intel.js';

/** 用户风险偏好档位 */
export const RiskPreferenceSchema = z.enum(['conservative', 'balanced', 'aggressive']);
export type RiskPreference = z.infer<typeof RiskPreferenceSchema>;

/** V2 决策模式 */
export const DecisionModeSchema = z.enum([
  'live',
  'shadow',
  'backtest_train',
  'backtest_val',
  'backtest_holdout',
]);
export type DecisionMode = z.infer<typeof DecisionModeSchema>;

/** V2 决策依据 */
export const DecisionBasisSchema = z.enum([
  'hard_veto',
  'model_unavailable',
  'model_below_threshold',
  'model',
  'model_conviction_boost',
  'shadow_mode',
]);
export type DecisionBasisDto = z.infer<typeof DecisionBasisSchema>;

/** 用户组合上下文（实盘由 copy-engine-service 传入，回测由模拟器时点态传入） */
export const PortfolioContextSchema = z.object({
  totalMarginUtilizationPct: z.number().min(0).max(5).default(0),
  sameDirectionExposurePct: z.number().min(0).max(5).default(0),
  sameAssetExistingExposurePct: z.number().min(0).max(5).default(0),
  openPositionsCount: z.number().int().min(0).default(0),
  dailyPnlPct: z.number().default(0),
  dailyMaxLossPct: z.number().positive().optional(),
  distanceToDailyCircuitBreakerPct: z.number().optional(),
  userMaxAllowedMultiplier: z.number().min(0).max(1.25).optional(),
});
export type PortfolioContextDto = z.infer<typeof PortfolioContextSchema>;

/** 决策评估请求（仅开仓/加仓调用；减仓/平仓禁止调用） */
export const EvaluateRequestSchema = z.object({
  signalId: z.string().min(1),
  network: NetworkModeSchema,
  whaleAddress: EvmAddressSchema,
  /** 已弃用：决策不再采信调用方提供的 tier（改由 decision-core 按时点画像现算），保留仅为兼容 */
  whaleTier: z.enum(['S', 'A', 'B', 'eliminated']).optional(),
  /** 锦鲤池在决策时刻的真实状态（实盘可观测）；未知时不传，禁止伪造默认值 */
  whaleStatus: z.enum(['candidate', 'whitelisted', 'demoted', 'eliminated']).optional(),
  coin: z.string().min(1),
  action: z.enum(['open', 'add']),
  side: z.enum(['buy', 'sell']),
  whalePx: z.string().min(1),
  whaleSz: z.string().min(1),
  whaleLeverage: z.number().positive().optional(),
  riskPreference: RiskPreferenceSchema.default('balanced'),
  /** 已弃用：决策特征改由 decision-core 按 asOfMs 从时点数据源构造，此字段被忽略 */
  snapshot: MarketSnapshotDtoSchema.optional(),
  /** 锦鲤成交（信号）时间 */
  signalTimeMs: z.number().int().positive().optional(),
  /** 决策时刻 t：特征只使用 t 之前已可观测的数据；实盘缺省为服务端收到请求的时刻，历史回放传历史时刻 */
  asOfMs: z.number().int().positive().optional(),
  /** V2 可选：触发本次决策关联用户 ID */
  userId: z.string().min(1).optional(),
  /** V2 可选：触发本次决策关联跟单订阅 ID */
  subscriptionId: z.string().min(1).optional(),
  /** V2 可选：当前信号成交原生 tid（用于严格隔离出历史统计） */
  tid: z.union([z.string(), z.number()]).optional(),
  /** V2 可选：当前信号成交原生 oid（去碎单同单续成交判定） */
  oid: z.union([z.string(), z.number()]).optional(),
  /** V2 可选：当前信号成交原生 twapId */
  twapId: z.union([z.string(), z.number()]).optional(),
  /** V2 可选：HL 原生 startPosition（成交前净持仓量） */
  startPosition: z.number().optional(),
  /** V2 可选：HL 原生 dir（如 'Open Long' / 'Long > Short'） */
  dir: z.string().optional(),
  /** V2 可选：用户组合与风控状态 */
  portfolioContext: PortfolioContextSchema.optional(),
  /** V2 可选：执行模式（默认 live / shadow） */
  mode: DecisionModeSchema.optional(),
  /** V2 可选：关联实验轮次 ID（离线回测用） */
  experimentRoundId: z.string().optional(),
});
export type EvaluateRequest = z.infer<typeof EvaluateRequestSchema>;

/** 规则量化层输出 */
export const RuleLayerResultSchema = z.object({
  passed: z.boolean(),
  hardVeto: z.boolean(),
  vetoReason: z.string().nullable(),
  baseScore: z.number().min(0).max(100),
  baseSizeMultiplier: z.number().min(0).max(1.25),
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
  suggestedSizeMultiplier: z.number().min(0).max(1.25).nullable(),
  marketRegime: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** 发给决策模型的完整提示词输入与评估问题说明 */
  promptInput: z.string().nullable().optional(),
  /** 模型返回的原始反馈对象（含各维度概率与选项） */
  rawFeedback: z.record(z.string(), z.unknown()).nullable().optional(),
  /** V2 可选：反向陷阱概率 trap_risk */
  trapRiskProbability: z.number().min(0).max(1).nullable().optional(),
  /** V2 可选：预期盈亏比连续期望分 expected_rr_bucket (0..4) */
  expectedRrScore: z.number().min(0).max(4).nullable().optional(),
  /** V2 可选：发给模型的完整问题集 JSON */
  questionsJson: z.string().nullable().optional(),
  /** V2 可选：模型原始返回报文 JSON */
  rawResponseJson: z.string().nullable().optional(),
});
export type ShadowModelResult = z.infer<typeof ShadowModelResultSchema>;

/** 决策评估响应（全链路 action 严格维持 follow|reduce|skip，高确信 1.25x 放大以 follow + sizeMultiplier=1.25 + decisionBasis='model_conviction_boost' 表达） */
export const EvaluateResponseSchema = z.object({
  decisionId: z.string().min(1),
  signalId: z.string().min(1),
  action: z.enum(['follow', 'reduce', 'skip']),
  sizeMultiplier: z.number().min(0).max(1.25),
  riskLevel: z.number().int().min(1).max(5),
  shadowMode: z.boolean(),
  degradedToRuleLayer: z.boolean(),
  reason: z.string(),
  modelVersion: z.string(),
  latencyMs: z.number().nonnegative(),
  ruleLayer: RuleLayerResultSchema,
  shadowModel: ShadowModelResultSchema.nullable(),
  evaluatedAt: z.string(),
  /** 决策时刻 t（毫秒） */
  asOfMs: z.number().optional(),
  /** 锦鲤成交（信号）时间 */
  signalTimeMs: z.number().nullable().optional(),
  /** 校验通过的快照时间（ISO 字符串，不晚于 asOfMs；无合法快照时为 null） */
  snapshotTime: z.string().nullable().optional(),
  /** decision-core 构造的时点特征（含各数据源时间戳），用于逐笔复现与审计 */
  features: z.record(z.string(), z.unknown()).nullable().optional(),
  /** V2 可选血缘：命中的 Skill ID 列表 */
  matchedSkillIds: z.array(z.string()).optional(),
  /** V2 可选血缘：与 matchedSkillIds 一一对齐的版本号列表 */
  skillVersions: z.array(z.string()).optional(),
  /** V2 可选血缘：Prompt Assembler 版本号 */
  assemblerVersion: z.string().nullable().optional(),
  /** V2 可选血缘：问题集 Schema 版本号 */
  questionsSchemaVersion: z.string().nullable().optional(),
  /** V2 可选血缘：匿名化 Prompt 的 SHA-256 哈希 */
  promptHash: z.string().nullable().optional(),
  /** V2 可选血缘：决策依据 */
  decisionBasis: DecisionBasisSchema.optional(),
  /** V2 可选血缘：是否触发 1.25x 高确信放大 */
  isBoosted: z.boolean().optional(),
  /** V2 可选血缘：完整 SkillDecisionFeatures 匿名快照 */
  richFeatures: z.record(z.string(), z.unknown()).nullable().optional(),
  /** V2 可选血缘：发给决策模型的完整问题集 JSON */
  questionsJson: z.string().nullable().optional(),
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
  asOfMs: z.number().nullable().optional(),
  signalTimeMs: z.number().nullable().optional(),
  snapshotTime: z.string().nullable().optional(),
  features: z.record(z.string(), z.unknown()).nullable().optional(),
  datasetDecisionId: z.string().nullable().optional(),
  assemblerVersion: z.string().nullable().optional(),
  matchedSkillIds: z.array(z.string()).optional(),
  decisionBasis: z.string().nullable().optional(),
});
export type DecisionLogDto = z.infer<typeof DecisionLogDtoSchema>;

/** 决策日志查询参数 */
export const DecisionLogQuerySchema = PaginationQuerySchema.extend({
  signalId: z.string().optional(),
  coin: z.string().optional(),
  whaleAddress: EvmAddressSchema.optional(),
});
export type DecisionLogQuery = z.infer<typeof DecisionLogQuerySchema>;

/** Skill 分类（8 枚举，对齐 PG decision.prompt_skills.category） */
export const SkillCategorySchema = z.enum([
  'trend',
  'regime_filter',
  'anti_martingale',
  'crowding',
  'macro_news',
  'koi_state',
  'portfolio_risk',
  'sizing',
]);
export type SkillCategoryDto = z.infer<typeof SkillCategorySchema>;

/** Skill 生命周期状态 */
export const SkillStatusSchema = z.enum([
  'draft',
  'validation',
  'active',
  'archived',
  'deprecated',
]);
export type SkillStatusDto = z.infer<typeof SkillStatusSchema>;

/** PG decision.prompt_skills DTO */
export const PromptSkillDtoSchema = z.object({
  id: z.string().min(1),
  skillId: z.string().min(1),
  version: z.string().min(1),
  name: z.string().min(1),
  category: SkillCategorySchema,
  status: SkillStatusSchema,
  priority: z.number().int(),
  triggerDsl: z.record(z.string(), z.unknown()),
  promptBlockEn: z.string().min(1),
  counterExamplesEn: z.string(),
  incompatibleSkills: z.array(z.string()),
  maxTokens: z.number().int().min(20).max(500),
  parentVersion: z.string().nullable(),
  createdByRoundId: z.string().nullable(),
  changeNotes: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PromptSkillDto = z.infer<typeof PromptSkillDtoSchema>;

/** Skill 查询参数 */
export const PromptSkillQuerySchema = z.object({
  status: SkillStatusSchema.optional(),
  category: SkillCategorySchema.optional(),
  skillId: z.string().min(1).optional(),
});
export type PromptSkillQuery = z.infer<typeof PromptSkillQuerySchema>;

/** 新建 Skill 版本请求 */
export const CreatePromptSkillRequestSchema = z.object({
  skillId: z.string().min(1),
  version: z.string().min(1),
  name: z.string().min(1),
  category: SkillCategorySchema,
  status: SkillStatusSchema.default('draft'),
  priority: z.number().int().min(1).max(1000).default(100),
  triggerDsl: z.record(z.string(), z.unknown()),
  promptBlockEn: z.string().min(1),
  counterExamplesEn: z.string().default(''),
  incompatibleSkills: z.array(z.string()).default([]),
  maxTokens: z.number().int().min(20).max(500).default(180),
  parentVersion: z.string().nullable().optional(),
  createdByRoundId: z.string().uuid().nullable().optional(),
  changeNotes: z.string().nullable().optional(),
});
export type CreatePromptSkillRequest = z.infer<typeof CreatePromptSkillRequestSchema>;

/** 切换活跃 Skill 版本请求 */
export const ActivateSkillVersionRequestSchema = z.object({
  version: z.string().min(1),
});
export type ActivateSkillVersionRequest = z.infer<typeof ActivateSkillVersionRequestSchema>;

/** ClickHouse echelonfi.model_decisions 完整对话记录 DTO（对应 37 列） */
export const ModelConversationDtoSchema = z.object({
  decisionId: z.string().min(1),
  signalId: z.string(),
  userId: z.string(),
  subscriptionId: z.string(),
  network: z.string(),
  mode: z.string(),
  experimentRoundId: z.string(),
  asOfMs: z.number(),
  traderAddress: z.string(),
  coin: z.string(),
  assetClass: z.string(),
  side: z.string(),
  signalAction: z.string(),
  riskPreference: z.string(),
  modelName: z.string(),
  assemblerVersion: z.string(),
  questionsSchemaVersion: z.string(),
  matchedSkillIds: z.array(z.string()),
  skillVersions: z.array(z.string()),
  promptHash: z.string(),
  featuresJson: z.string(),
  assembledPromptInput: z.string(),
  questionsJson: z.string(),
  modelStatus: z.string(),
  latencyMs: z.number(),
  rawResponseJson: z.string(),
  rawAnswersJson: z.string(),
  errorMessage: z.string(),
  followProbability: z.number().nullable(),
  riskScore1To5: z.number().nullable(),
  rawExpectedMultiplier: z.number().nullable(),
  finalAction: z.enum(['follow', 'reduce', 'skip']),
  finalSizeMultiplier: z.number(),
  isBoosted: z.boolean(),
  decisionBasis: z.string(),
  hardVetoReasons: z.array(z.string()),
  createdAtMs: z.number(),
});
export type ModelConversationDto = z.infer<typeof ModelConversationDtoSchema>;

/** 完整模型对话记录查询参数 */
export const ModelConversationQuerySchema = PaginationQuerySchema.extend({
  decisionId: z.string().optional(),
  signalId: z.string().optional(),
  userId: z.string().optional(),
  subscriptionId: z.string().optional(),
  mode: DecisionModeSchema.optional(),
  coin: z.string().optional(),
  traderAddress: EvmAddressSchema.optional(),
  promptHash: z.string().optional(),
  finalAction: z.enum(['follow', 'reduce', 'skip']).optional(),
  assemblerVersion: z.string().min(1).optional(),
  matchedSkillId: z.string().min(1).optional(),
});
export type ModelConversationQuery = z.infer<typeof ModelConversationQuerySchema>;
