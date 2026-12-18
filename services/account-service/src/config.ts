import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAddress } from 'viem';
import { SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import { getOptionalEnv, getServiceInfraConfig, loadEnvFile } from '@echelonfi/service-kit';

const SPIKE1_JWT_PRIVATE_PEM =
  '/Users/qwusr/Documents/EchelonFi/spikes/v0.0.0/01-privy-siwe-multi-wallet/.tmp-jwt-private.pem';

const TMP_RUNTIME_DIR = path.join(os.tmpdir(), 'echelonfi-account-service');

export interface AccountServiceConfig {
  host: string;
  port: number;
  defaultNetwork: NetworkMode;
  siweDomain: string;
  siweUri: string;
  siweNonceTtlSec: number;
  jwtIssuer: string;
  jwtAudience: string;
  jwtKid: string;
  jwtExpiresInSec: number;
  jwtPrivateKeyPemPath: string;
  jwtPrivateKeyPemInline?: string;
  apiAgentEncryptionKey: string;
  privyAppId?: string;
  privyAppSecret?: string;
  privyAuthKeyPrivate?: string;
  privyAuthKeyPublic?: string;
  privyKeyQuorumId?: string;
  privyCopyPolicyId?: string;
  privyAuthKeyPath: string;
  internalServiceToken: string;
  hlBuilderAddress?: `0x${string}`;
  maxCopyAccountsPerUser: number;
}

/**
 * 加载 account-service 运行配置（自动安全读取 /Users/qwusr/Documents/EchelonFi/env）
 */
export function loadAccountServiceConfig(): AccountServiceConfig {
  loadEnvFile();
  const infra = getServiceInfraConfig();
  const nodeEnv = getOptionalEnv('NODE_ENV', 'development')!;
  const isProd = nodeEnv === 'production';

  const envJwtPath = getOptionalEnv('JWT_PRIVATE_KEY_PATH');
  const envJwtInline = getOptionalEnv('JWT_PRIVATE_KEY_PEM');
  if (isProd && !envJwtPath && !envJwtInline) {
    throw new Error('生产环境必须显式配置 JWT_PRIVATE_KEY_PATH 或 JWT_PRIVATE_KEY_PEM');
  }

  const jwtPrivateKeyPemPath = envJwtPath
    ? path.resolve(envJwtPath)
    : !isProd && fs.existsSync(SPIKE1_JWT_PRIVATE_PEM)
      ? SPIKE1_JWT_PRIVATE_PEM
      : path.join(TMP_RUNTIME_DIR, '.tmp-jwt-private.pem');

  const apiAgentEncryptionKey = getOptionalEnv('API_AGENT_ENCRYPTION_KEY');
  if (!apiAgentEncryptionKey && isProd) {
    throw new Error('生产环境必须显式配置 API_AGENT_ENCRYPTION_KEY');
  }

  const internalServiceToken = getOptionalEnv('INTERNAL_SERVICE_TOKEN');
  if (!internalServiceToken && isProd) {
    throw new Error('生产环境必须显式配置 INTERNAL_SERVICE_TOKEN');
  }

  const rawBuilderAddress = getOptionalEnv('HL_BUILDER_ADDRESS');
  const hlBuilderAddress = rawBuilderAddress ? getAddress(rawBuilderAddress) : undefined;

  return {
    host: getOptionalEnv('ACCOUNT_SERVICE_HOST', '127.0.0.1')!,
    port: Number(getOptionalEnv('ACCOUNT_SERVICE_PORT', String(SERVICE_PORTS.account))),
    defaultNetwork: infra.network,
    siweDomain: getOptionalEnv('SIWE_DOMAIN', 'app.echelonfi.local')!,
    siweUri: getOptionalEnv('SIWE_URI', 'https://app.echelonfi.local')!,
    siweNonceTtlSec: Number(getOptionalEnv('SIWE_NONCE_TTL_SEC', '300')),
    jwtIssuer: getOptionalEnv('JWT_ISSUER', 'https://auth.echelonfi.local')!,
    jwtAudience: getOptionalEnv('JWT_AUDIENCE', 'echelonfi-app')!,
    jwtKid: getOptionalEnv('JWT_KID', 'echelon-account-rs256-1')!,
    jwtExpiresInSec: Number(getOptionalEnv('JWT_EXPIRES_IN_SEC', '86400')),
    jwtPrivateKeyPemPath,
    jwtPrivateKeyPemInline: envJwtInline,
    apiAgentEncryptionKey:
      apiAgentEncryptionKey ?? 'echelonfi-dev-only-api-agent-master-key-change-in-prod',
    privyAppId: getOptionalEnv('PRIVY_APP_ID') ?? getOptionalEnv('privy_app_id'),
    privyAppSecret: getOptionalEnv('PRIVY_APP_SECRET') ?? getOptionalEnv('privy_app_secret'),
    privyAuthKeyPrivate: getOptionalEnv('PRIVY_AUTH_KEY_PRIVATE'),
    privyAuthKeyPublic: getOptionalEnv('PRIVY_AUTH_KEY_PUBLIC'),
    privyKeyQuorumId: getOptionalEnv('PRIVY_KEY_QUORUM_ID'),
    privyCopyPolicyId: getOptionalEnv('PRIVY_COPY_POLICY_ID'),
    privyAuthKeyPath:
      getOptionalEnv('PRIVY_AUTH_KEY_PATH') ?? path.join(TMP_RUNTIME_DIR, 'privy-auth-key.json'),
    internalServiceToken: internalServiceToken ?? 'echelonfi-internal-dev-token',
    hlBuilderAddress,
    maxCopyAccountsPerUser: 5,
  };
}
