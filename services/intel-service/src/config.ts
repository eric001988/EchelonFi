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
  enableSnapshotPolling: boolean;
  enableMediaPolling: boolean;
  workerThreads: number;
  useWorkerThreads: boolean;
  syncConcurrency: number;
  /** 中文快讯（Odaily / PANews / WuBlockchain）轮询间隔，默认 3m */
  zhFlashPollIntervalMs: number;
  /** 全球英文 RSS（6 源）轮询间隔，默认 5m */
  globalRssPollIntervalMs: number;
  /** Binance CMS 公告轮询间隔，默认 5m */
  binancePollIntervalMs: number;
  /** F&G 宏观指数轮询间隔，默认 15m */
  macroPollIntervalMs: number;
  /** 371+ 宇宙资产别名热同步间隔，默认 30m */
  aliasRefreshIntervalMs: number;
}

/** 加载情报采集服务配置（支持多线程 worker_threads 与 4 路常驻循环独立配置） */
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
    enableSnapshotPolling: getOptionalEnv('INTEL_ENABLE_SNAPSHOT_POLLING', 'true') !== 'false',
    enableMediaPolling: getOptionalEnv('INTEL_ENABLE_MEDIA_POLLING', 'true') !== 'false',
    workerThreads: Math.max(
      1,
      Math.min(16, Number(getOptionalEnv('INTEL_WORKER_THREADS', '4')) || 4),
    ),
    useWorkerThreads: getOptionalEnv('INTEL_USE_WORKER_THREADS', 'true') !== 'false',
    syncConcurrency: Math.max(1, Number(getOptionalEnv('INTEL_SYNC_CONCURRENCY', '6'))),
    zhFlashPollIntervalMs: Number(
      getOptionalEnv('INTEL_ZH_FLASH_POLL_MS', getOptionalEnv('INTEL_FAST_MEDIA_POLL_MS', '180000')),
    ),
    globalRssPollIntervalMs: Number(
      getOptionalEnv(
        'INTEL_GLOBAL_RSS_POLL_MS',
        getOptionalEnv('INTEL_STANDARD_MEDIA_POLL_MS', '300000'),
      ),
    ),
    binancePollIntervalMs: Number(getOptionalEnv('INTEL_BINANCE_POLL_MS', '300000')),
    macroPollIntervalMs: Number(getOptionalEnv('INTEL_MACRO_POLL_MS', '900000')),
    aliasRefreshIntervalMs: Number(getOptionalEnv('INTEL_ALIAS_REFRESH_MS', '1800000')),
  };
}
