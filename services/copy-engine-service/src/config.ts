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
  decisionTimeoutMs: number;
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
  hlApiUrl?: string;
  enableStreamConsumer: boolean;
  enableReconciler: boolean;
}

const DEFAULT_DRY_RUN_BUILDER = '0x000000000000000000000000000000000000b1d0' as const;

/**
 * 加载跟单执行引擎运行配置（严禁输出或记录任何密钥/Token 明文）
 */
export function loadCopyEngineConfig(): CopyEngineConfig {
  loadEnvFile();
  const infra = getServiceInfraConfig();

  const rawMode = getOptionalEnv('COPY_ENGINE_EXECUTION_MODE', 'dry_run');
  const executionMode: ExecutionMode = rawMode === 'real_hl' ? 'real_hl' : 'dry_run';

  const rawBuilder = getOptionalEnv('BUILDER_ADDRESS', DEFAULT_DRY_RUN_BUILDER)!;
  const builderAddress = rawBuilder as `0x${string}`;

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
    decisionTimeoutMs: Number(getOptionalEnv('DECISION_TIMEOUT_MS', '400')),
    accountServiceUrl: getOptionalEnv(
      'ACCOUNT_SERVICE_URL',
      `http://127.0.0.1:${SERVICE_PORTS.account}`,
    )!,
    internalServiceToken: getOptionalEnv(
      'INTERNAL_SERVICE_TOKEN',
      'echelon-internal-dev-token',
    )!,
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
    hlApiUrl: getOptionalEnv('HL_API_URL'),
    enableStreamConsumer: getOptionalEnv('COPY_ENGINE_ENABLE_STREAM', 'true') !== 'false',
    enableReconciler: getOptionalEnv('COPY_ENGINE_ENABLE_RECONCILER', 'true') !== 'false',
  };
}
