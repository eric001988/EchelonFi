import { NetworkModeSchema, SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import { getOptionalEnv, getServiceInfraConfig } from '@echelonfi/service-kit';

export interface WhaleRadarConfig {
  port: number;
  host: string;
  network: NetworkMode;
  leaderboardNetwork: NetworkMode;
  ingestServiceUrl: string;
  ingestSyncTimeoutMs: number;
  adminToken: string | null;
}

/** 加载鲸鱼雷达服务配置 */
export function loadWhaleRadarConfig(): WhaleRadarConfig {
  const infra = getServiceInfraConfig();
  const lbNetParsed = NetworkModeSchema.safeParse(
    getOptionalEnv('LEADERBOARD_NETWORK', 'mainnet'),
  );

  return {
    port: Number(getOptionalEnv('WHALE_RADAR_PORT', String(SERVICE_PORTS.whaleRadar))),
    host: getOptionalEnv('WHALE_RADAR_HOST', '127.0.0.1')!,
    network: infra.network,
    leaderboardNetwork: lbNetParsed.success ? lbNetParsed.data : 'mainnet',
    ingestServiceUrl: getOptionalEnv(
      'INGEST_SERVICE_URL',
      `http://127.0.0.1:${SERVICE_PORTS.ingest}`,
    )!,
    ingestSyncTimeoutMs: Number(getOptionalEnv('INGEST_SYNC_TIMEOUT_MS', '3000')),
    adminToken: getOptionalEnv('RADAR_ADMIN_TOKEN') ?? null,
  };
}
