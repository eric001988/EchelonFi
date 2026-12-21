import { NetworkModeSchema, SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import { getOptionalEnv, getServiceInfraConfig } from '@echelonfi/service-kit';
import { DEFAULT_ACTIVITY_RULES, type WhaleActivityRules } from './profile-analyzer.js';

export interface WhaleRadarConfig {
  port: number;
  host: string;
  network: NetworkMode;
  /** 本地数据中心研究评估网络（默认 mainnet，与 ClickHouse 切片网络一致） */
  dataCenterNetwork: NetworkMode;
  leaderboardNetwork: NetworkMode;
  ingestServiceUrl: string;
  ingestSyncTimeoutMs: number;
  adminToken: string | null;
  activityRules: WhaleActivityRules;
  autoRescore: {
    enabled: boolean;
    pollIntervalMs: number;
    drainDelayMs: number;
    batchSize: number;
    staleAfterHours: number;
    concurrency: number;
  };
  clickhouse: {
    url: string;
    database: string;
    roUser: string;
    roPassword: string;
  };
}

function readNonNegative(name: string, fallback: number): number {
  const val = Number(getOptionalEnv(name, String(fallback)));
  return Number.isFinite(val) && val >= 0 ? val : fallback;
}

/** 活跃锦鲤判定阈值（环境变量覆盖默认值） */
export function loadWhaleActivityRules(): WhaleActivityRules {
  return {
    maxIdleDays: readNonNegative('WHALE_ACTIVE_MAX_IDLE_DAYS', DEFAULT_ACTIVITY_RULES.maxIdleDays),
    minClosedTrades: readNonNegative(
      'WHALE_ACTIVE_MIN_CLOSED_TRADES',
      DEFAULT_ACTIVITY_RULES.minClosedTrades,
    ),
    minTradesPerDay: readNonNegative(
      'WHALE_ACTIVE_MIN_TRADES_PER_DAY',
      DEFAULT_ACTIVITY_RULES.minTradesPerDay,
    ),
    minRecentTrades7d: readNonNegative(
      'WHALE_ACTIVE_MIN_RECENT_TRADES_7D',
      DEFAULT_ACTIVITY_RULES.minRecentTrades7d,
    ),
  };
}

/** 加载鲸鱼雷达服务配置 */
export function loadWhaleRadarConfig(): WhaleRadarConfig {
  const infra = getServiceInfraConfig();
  const lbNetParsed = NetworkModeSchema.safeParse(
    getOptionalEnv('LEADERBOARD_NETWORK', 'mainnet'),
  );
  const dcNetParsed = NetworkModeSchema.safeParse(
    getOptionalEnv('DATA_CENTER_NETWORK', 'mainnet'),
  );

  return {
    port: Number(getOptionalEnv('WHALE_RADAR_PORT', String(SERVICE_PORTS.whaleRadar))),
    host: getOptionalEnv('WHALE_RADAR_HOST', '127.0.0.1')!,
    network: infra.network,
    dataCenterNetwork: dcNetParsed.success ? dcNetParsed.data : 'mainnet',
    leaderboardNetwork: lbNetParsed.success ? lbNetParsed.data : 'mainnet',
    ingestServiceUrl: getOptionalEnv(
      'INGEST_SERVICE_URL',
      `http://127.0.0.1:${SERVICE_PORTS.ingest}`,
    )!,
    ingestSyncTimeoutMs: Number(getOptionalEnv('INGEST_SYNC_TIMEOUT_MS', '3000')),
    adminToken: getOptionalEnv('RADAR_ADMIN_TOKEN') ?? null,
    activityRules: loadWhaleActivityRules(),
    autoRescore: {
      enabled: getOptionalEnv('WHALE_RADAR_AUTO_RESCORE_ENABLED', 'true') !== 'false',
      pollIntervalMs: Math.max(
        5_000,
        readNonNegative('WHALE_RADAR_AUTO_RESCORE_INTERVAL_MS', 60_000),
      ),
      drainDelayMs: Math.max(
        500,
        readNonNegative('WHALE_RADAR_AUTO_RESCORE_DRAIN_DELAY_MS', 3_000),
      ),
      batchSize: Math.max(10, Math.min(300, Math.floor(readNonNegative('WHALE_RADAR_AUTO_RESCORE_BATCH_SIZE', 80)))),
      staleAfterHours: Math.max(0.5, readNonNegative('WHALE_RADAR_STALE_REFRESH_HOURS', 6)),
      concurrency: Math.max(1, Math.min(8, Math.floor(readNonNegative('WHALE_RADAR_AUTO_RESCORE_CONCURRENCY', 4)))),
    },
    clickhouse: {
      url: infra.clickhouse.url,
      database: infra.clickhouse.database,
      roUser: infra.clickhouse.roUser,
      roPassword: infra.clickhouse.roPassword,
    },
  };
}
