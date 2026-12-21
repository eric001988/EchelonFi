import os from 'node:os';
import { SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import { BUILDER_FEE_TENTHS_BPS } from '@echelonfi/hl-sdk';
import { getOptionalEnv, getServiceInfraConfig, loadEnvFile } from '@echelonfi/service-kit';

export type ExecutionMode = 'dry_run' | 'real_hl';

export interface CopyEngineConfig {
  port: number;
  host: string;
  network: NetworkMode;
  executionMode: ExecutionMode;
  builderAddress: `0x${string}`;
  builderFeeTenthsBps: typeof BUILDER_FEE_TENTHS_BPS;
  decisionServiceUrl: string;
  accountServiceUrl: string;
  internalServiceToken: string;
  streamGroup: string;
  consumerName: string;
  reconcileIntervalMs: number;
  openSlippageBps: number;
  closeSlippageBps: number;
  stopLossLimitSlippageBps: number;
  minOrderNotionalUsdc: number;
  maxSubscriptionsPerUser: number;
  /** 实盘开/加仓信号最大年龄（毫秒）：now − 锦鲤成交时间超过此值则跳过开/加仓，减/平仓照常 */
  maxSignalAgeMs: number;
  /** 实盘决策放大上限（默认 1.0，未通过前向大样本验证前锁死禁止 1.25x 放大） */
  maxDecisionMultiplier: number;
  hlApiUrl?: string;
  enableStreamConsumer: boolean;
  enableReconciler: boolean;
  requireAuth: boolean;
}

const DEFAULT_DRY_RUN_BUILDER = '0x000000000000000000000000000000000000b1d0' as const;
const DEFAULT_INTERNAL_DEV_TOKEN = 'echelonfi-internal-dev-token' as const;

/**
 * 加载跟单执行引擎运行配置（严禁输出或记录任何密钥/Token 明文）
 */
export function loadCopyEngineConfig(): CopyEngineConfig {
  loadEnvFile();
  const infra = getServiceInfraConfig();

  const nodeEnv = getOptionalEnv('NODE_ENV', 'development')!;
  const rawMode = getOptionalEnv('COPY_ENGINE_EXECUTION_MODE', 'dry_run');
  const executionMode: ExecutionMode = rawMode === 'real_hl' ? 'real_hl' : 'dry_run';

  const rawBuilder = getOptionalEnv('BUILDER_ADDRESS', DEFAULT_DRY_RUN_BUILDER)!;
  const builderAddress = rawBuilder as `0x${string}`;

  if (
    executionMode === 'real_hl' &&
    builderAddress.toLowerCase() === DEFAULT_DRY_RUN_BUILDER.toLowerCase()
  ) {
    throw new Error('real_hl 模式下严禁使用默认占位 BUILDER_ADDRESS，必须显式配置真实 Builder 地址');
  }

  const internalServiceToken = getOptionalEnv(
    'INTERNAL_SERVICE_TOKEN',
    DEFAULT_INTERNAL_DEV_TOKEN,
  )!;
  if (
    nodeEnv === 'production' &&
    executionMode === 'real_hl' &&
    internalServiceToken === DEFAULT_INTERNAL_DEV_TOKEN
  ) {
    throw new Error('production + real_hl 模式下禁止使用默认静态 INTERNAL_SERVICE_TOKEN');
  }

  const rawRequireAuth = getOptionalEnv('COPY_ENGINE_REQUIRE_AUTH');
  const requireAuth =
    rawRequireAuth !== undefined ? rawRequireAuth === 'true' : nodeEnv === 'production';

  const maxSignalAgeMs = Number(getOptionalEnv('COPY_ENGINE_MAX_SIGNAL_AGE_MS', '30000'));
  if (!Number.isFinite(maxSignalAgeMs) || maxSignalAgeMs <= 0) {
    throw new Error('COPY_ENGINE_MAX_SIGNAL_AGE_MS 必须为正数毫秒值');
  }

  const rawMaxDecisionMultiplier = Number(
    getOptionalEnv('COPY_ENGINE_MAX_DECISION_MULTIPLIER', '1.0'),
  );
  const maxDecisionMultiplier = Number.isFinite(rawMaxDecisionMultiplier)
    ? Math.min(1.25, Math.max(0.25, rawMaxDecisionMultiplier))
    : 1.0;

  return {
    port: Number(getOptionalEnv('COPY_ENGINE_PORT', getOptionalEnv('PORT', String(SERVICE_PORTS.copyEngine)))),
    host: getOptionalEnv('COPY_ENGINE_HOST', '127.0.0.1')!,
    network: infra.network,
    executionMode,
    builderAddress,
    builderFeeTenthsBps: BUILDER_FEE_TENTHS_BPS,
    decisionServiceUrl: getOptionalEnv(
      'DECISION_SERVICE_URL',
      `http://127.0.0.1:${SERVICE_PORTS.decision}`,
    )!,
    accountServiceUrl: getOptionalEnv(
      'ACCOUNT_SERVICE_URL',
      `http://127.0.0.1:${SERVICE_PORTS.account}`,
    )!,
    internalServiceToken,
    streamGroup: getOptionalEnv('COPY_ENGINE_STREAM_GROUP', 'copy-engine-group')!,
    consumerName: getOptionalEnv(
      'COPY_ENGINE_CONSUMER_NAME',
      `copy-engine-${os.hostname()}-${process.pid}`,
    )!,
    reconcileIntervalMs: Number(getOptionalEnv('COPY_ENGINE_RECONCILE_INTERVAL_MS', '60000')),
    openSlippageBps: Number(getOptionalEnv('COPY_ENGINE_OPEN_SLIPPAGE_BPS', '50')),
    closeSlippageBps: Number(getOptionalEnv('COPY_ENGINE_CLOSE_SLIPPAGE_BPS', '300')),
    stopLossLimitSlippageBps: Number(getOptionalEnv('COPY_ENGINE_SL_SLIPPAGE_BPS', '300')),
    minOrderNotionalUsdc: Number(getOptionalEnv('COPY_ENGINE_MIN_NOTIONAL_USDC', '10')),
    maxSubscriptionsPerUser: Number(getOptionalEnv('COPY_ENGINE_MAX_SUBS_PER_USER', '5')),
    maxSignalAgeMs,
    maxDecisionMultiplier,
    hlApiUrl: getOptionalEnv('HL_API_URL'),
    enableStreamConsumer: getOptionalEnv('COPY_ENGINE_ENABLE_STREAM', 'true') !== 'false',
    enableReconciler: getOptionalEnv('COPY_ENGINE_ENABLE_RECONCILER', 'true') !== 'false',
    requireAuth,
  };
}
