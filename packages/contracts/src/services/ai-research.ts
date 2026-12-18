import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema, PaginationQuerySchema } from '../common.js';

/** 数据分区（物理隔离：ai-research 无权修改评估指标，不可直接读写封存测试集） */
export const DatasetSplitSchema = z.enum(['train', 'validation', 'sealed_test']);
export type DatasetSplit = z.infer<typeof DatasetSplitSchema>;

/** 创建历史回测任务请求 */
export const CreateBacktestRunRequestSchema = z.object({
  name: z.string().min(1).max(128),
  split: DatasetSplitSchema.default('train'),
  startTimeMs: z.number().int().nonnegative(),
  endTimeMs: z.number().int().nonnegative(),
  delaysSec: z.array(z.number().int().positive()).min(1).default([30, 60, 180]),
  takerFeeBps: z.number().nonnegative().default(4.5),
  builderFeeBps: z.number().nonnegative().default(5),
  slippageBps: z.number().nonnegative().default(5),
  whaleAddresses: z.array(EvmAddressSchema).optional(),
  modelVersion: z.string().optional(),
});
export type CreateBacktestRunRequest = z.infer<typeof CreateBacktestRunRequestSchema>;

/** 历史回测任务 DTO */
export const BacktestRunDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  split: DatasetSplitSchema,
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  startTimeMs: z.number().int(),
  endTimeMs: z.number().int(),
  delaysSec: z.array(z.number().int()),
  totalWhalesEvaluated: z.number().int().nonnegative(),
  qualifiedCount: z.number().int().nonnegative(),
  summaryMetrics: z.record(z.string(), z.unknown()).nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
});
export type BacktestRunDto = z.infer<typeof BacktestRunDtoSchema>;

/** 单鲸鱼回测指标 DTO */
export const WhaleBacktestMetricDtoSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  whaleAddress: EvmAddressSchema,
  delaySec: z.number().int().positive(),
  rawPnlUsdc: z.string(),
  followerNetPnlUsdc: z.string(),
  retentionRate: z.number(),
  maxDrawdown: z.number(),
  sharpeRatio: z.number().nullable(),
  tradeCount: z.number().int().nonnegative(),
  recommendedTier: z.enum(['S', 'A', 'B', 'eliminated']),
});
export type WhaleBacktestMetricDto = z.infer<typeof WhaleBacktestMetricDtoSchema>;

/** 研究提案类型 */
export const ProposalTypeSchema = z.enum([
  'whale_scoring_model',
  'decision_threshold_calibration',
  'anomaly_postmortem',
]);
export type ProposalType = z.infer<typeof ProposalTypeSchema>;

/** 创建研究提案请求 */
export const CreateResearchProposalRequestSchema = z.object({
  title: z.string().min(1).max(200),
  proposalType: ProposalTypeSchema,
  targetModelVersion: z.string().min(1),
  baselineModelVersion: z.string().nullable().optional(),
  backtestRunId: z.string().optional(),
  reportMarkdown: z.string().min(1),
  proposedConfig: z.record(z.string(), z.unknown()),
  metricsComparison: z.record(z.string(), z.unknown()),
  reviewerNotes: z.string().optional(),
});
export type CreateResearchProposalRequest = z.infer<typeof CreateResearchProposalRequestSchema>;

/** 研究提案 DTO */
export const ResearchProposalDtoSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  proposalType: ProposalTypeSchema,
  status: z.enum(['pending_review', 'approved', 'rejected', 'superseded']),
  targetModelVersion: z.string(),
  baselineModelVersion: z.string().nullable(),
  backtestRunId: z.string().nullable(),
  reportMarkdown: z.string(),
  proposedConfig: z.record(z.string(), z.unknown()),
  metricsComparison: z.record(z.string(), z.unknown()),
  reviewerNotes: z.string().nullable(),
  reviewedBy: z.string().nullable(),
  reviewComment: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type ResearchProposalDto = z.infer<typeof ResearchProposalDtoSchema>;

/** 人工审批提案请求（批准 / 驳回） */
export const ReviewProposalRequestSchema = z.object({
  operator: z.string().min(1),
  comment: z.string().optional(),
});
export type ReviewProposalRequest = z.infer<typeof ReviewProposalRequestSchema>;

/** AI 研究实验记录 DTO */
export const ResearchExperimentDtoSchema = z.object({
  id: z.string().min(1),
  hypothesis: z.string(),
  experimentIndex: z.number().int().positive(),
  parameters: z.record(z.string(), z.unknown()),
  validationMetrics: z.record(z.string(), z.unknown()),
  overfitCheckPassed: z.boolean(),
  leakageCheckPassed: z.boolean(),
  createdAt: z.string(),
});
export type ResearchExperimentDto = z.infer<typeof ResearchExperimentDtoSchema>;

/** 创建测试网回放验证任务请求 */
export const CreateTestnetReplayRunRequestSchema = z.object({
  name: z.string().min(1).max(128),
  network: NetworkModeSchema.default('testnet'),
  whaleAddress: EvmAddressSchema,
  startTimeMs: z.number().int().nonnegative(),
  endTimeMs: z.number().int().nonnegative(),
  modelVersion: z.string().optional(),
});
export type CreateTestnetReplayRunRequest = z.infer<typeof CreateTestnetReplayRunRequestSchema>;

/** 测试网回放运行记录 DTO */
export const TestnetReplayRunDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  network: NetworkModeSchema,
  whaleAddress: EvmAddressSchema,
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  totalSignals: z.number().int().nonnegative(),
  matchedActions: z.number().int().nonnegative(),
  reconciliationDiffUsdc: z.string().nullable(),
  reportSummary: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
});
export type TestnetReplayRunDto = z.infer<typeof TestnetReplayRunDtoSchema>;

/** 分页列表查询（通用） */
export const ResearchListQuerySchema = PaginationQuerySchema.extend({
  status: z.string().optional(),
});
export type ResearchListQuery = z.infer<typeof ResearchListQuerySchema>;
