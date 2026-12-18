import { NetworkModeSchema, SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import { getOptionalEnv, getServiceInfraConfig } from '@echelonfi/service-kit';

export const DEFAULT_CORE_COINS = [
  'BTC',
  'ETH',
  'SOL',
  'ARB',
  'SUI',
  'HYPE',
  'DOGE',
  'AVAX',
  'LINK',
  'OP',
  'WIF',
  'XRP',
  'BNB',
  'LTC',
  'ADA',
  'NEAR',
  'APT',
  'AAVE',
  'TIA',
  'PEPE',
] as const;

export interface IntelConfig {
  port: number;
  host: string;
  network: NetworkMode;
  pollNetwork: NetworkMode;
  pollIntervalMs: number;
  redisTtlSec: number;
  topVolumeCoinsLimit: number;
  whitelistCoins: string[];
}

/** 加载情报采集服务配置 */
export function loadIntelConfig(): IntelConfig {
  const infra = getServiceInfraConfig();
  const pollNetParsed = NetworkModeSchema.safeParse(getOptionalEnv('INTEL_NETWORK', 'mainnet'));
  const rawCoins = getOptionalEnv('INTEL_COINS');
  const customCoins = rawCoins
    ? rawCoins
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean)
    : [];

  const whitelistCoins = [...new Set([...DEFAULT_CORE_COINS, ...customCoins])];

  return {
    port: Number(getOptionalEnv('INTEL_PORT', String(SERVICE_PORTS.intel))),
    host: getOptionalEnv('INTEL_HOST', '127.0.0.1')!,
    network: infra.network,
    pollNetwork: pollNetParsed.success ? pollNetParsed.data : 'mainnet',
    pollIntervalMs: Number(getOptionalEnv('INTEL_POLL_INTERVAL_MS', '60000')),
    redisTtlSec: Number(getOptionalEnv('INTEL_REDIS_TTL_SEC', '300')),
    topVolumeCoinsLimit: Number(getOptionalEnv('INTEL_TOP_VOLUME_LIMIT', '30')),
    whitelistCoins,
  };
}
