import { z } from 'zod';

/** 共享契约版本号 */
export const CONTRACT_VERSION = '1.0.0' as const;

/** 微服务与前端面板默认端口分配（避开本机保留端口） */
export const SERVICE_PORTS = {
  ingest: 4101,
  account: 4102,
  whaleRadar: 4103,
  intel: 4104,
  decision: 4105,
  copyEngine: 4106,
  aiResearch: 4107,
  dataCenter: 4108,
  panel: 5180,
} as const;

export type ServiceName = keyof typeof SERVICE_PORTS;

/** 网络运行环境 */
export const NetworkModeSchema = z.enum(['mainnet', 'testnet']);
export type NetworkMode = z.infer<typeof NetworkModeSchema>;

/** 通用 EVM 地址校验（40 位十六进制，解析后统一转小写模板字面量） */
export const EvmAddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, '无效的 EVM 地址格式')
  .transform((v) => v.toLowerCase() as `0x${string}`);
export type EvmAddress = z.infer<typeof EvmAddressSchema>;

/** ISO8601 时间字符串 */
export const IsoDateTimeSchema = z.string().datetime({ offset: true }).or(z.string().min(1));

/** 依赖健康明细 */
export const DependencyHealthSchema = z.object({
  status: z.enum(['up', 'down', 'degraded']),
  latencyMs: z.number().nonnegative().optional(),
  detail: z.string().optional(),
});
export type DependencyHealth = z.infer<typeof DependencyHealthSchema>;

/** 标准服务健康检查响应 */
export const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded', 'error']),
  service: z.string(),
  version: z.string(),
  contractVersion: z.string(),
  uptimeSec: z.number().nonnegative(),
  timestamp: z.string(),
  dependencies: z.record(z.string(), DependencyHealthSchema).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** 标准版本信息响应 */
export const VersionResponseSchema = z.object({
  service: z.string(),
  version: z.string(),
  contractVersion: z.string(),
  nodeVersion: z.string(),
  network: NetworkModeSchema.optional(),
});
export type VersionResponse = z.infer<typeof VersionResponseSchema>;

/** 统一错误码枚举 */
export const ApiErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'POLICY_VIOLATION',
  'INSUFFICIENT_FUNDS',
  'INTERNAL_ERROR',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

/** 统一 API 错误响应 */
export const ApiErrorResponseSchema = z.object({
  error: z.object({
    code: ApiErrorCodeSchema,
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string().optional(),
    timestamp: z.string(),
  }),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

/** 分页查询公共参数 */
export const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;
