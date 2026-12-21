import { NetworkModeSchema, SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import { getOptionalEnv } from '@echelonfi/service-kit';

export const DATA_CENTER_DEFAULT_PORT = 4108;

export type IntelSyncMode = 'inprocess' | 'http';

export interface DataCenterServiceConfig {
  port: number;
  host: string;
  network: NetworkMode;
  concurrency: number;
  rpm: number;
  minRpm: number;
  burstCapacity: number;
  topCoinsLimit: number;
  stage4cLimit: number;
  wsMaxCoinsPerShard: number;
  intelSyncMode: IntelSyncMode;
  intelServiceUrl: string;
  enableEmbeddedIntel: boolean;
  enableWsDaemon: boolean;
  enableScheduler: boolean;
  runInitialTickOnStart: boolean;
  universeRefreshIntervalMs: number;
  candles15mIntervalMs: number;
  l1IntervalMs: number;
  hourlyMarketIntervalMs: number;
  p1BackfillIntervalMs: number;
  p1BackfillBatchSize: number;
  traderRollingIntervalMs: number;
  intelIntervalMs: number;
  dailySnapshotCheckIntervalMs: number;
  l2BatchLimit: number;
  l3BatchLimit: number;
  snapshotBatchLimit: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) return fallback;
  return parsed;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return fallback;
}

/**
 * 加载 data-center-service (4108) 运行配置
 */
export function loadDataCenterConfig(): DataCenterServiceConfig {
  const networkRaw = getOptionalEnv('DC_NETWORK') ?? getOptionalEnv('INGEST_NETWORK', 'mainnet');
  const network = NetworkModeSchema.parse(networkRaw);

  const concurrency = parsePositiveInt(getOptionalEnv('DC_SYNC_CONCURRENCY'), 6, 1);
  const rpm = parsePositiveInt(getOptionalEnv('DC_SYNC_RPM'), 50, 1);
  const minRpm = Math.min(rpm, parsePositiveInt(getOptionalEnv('DC_SYNC_MIN_RPM'), 16, 1));
  const burstCapacity = parsePositiveInt(
    getOptionalEnv('DC_SYNC_BURST_CAPACITY'),
    Math.max(4, Math.min(12, concurrency + 2)),
    1,
  );

  const intelModeRaw = (getOptionalEnv('DC_INTEL_SYNC_MODE', 'inprocess') ?? 'inprocess')
    .trim()
    .toLowerCase();
  const intelSyncMode: IntelSyncMode = intelModeRaw === 'http' ? 'http' : 'inprocess';

  return {
    port: parsePositiveInt(getOptionalEnv('DATA_CENTER_PORT'), DATA_CENTER_DEFAULT_PORT, 1),
    host: getOptionalEnv('DATA_CENTER_HOST', '127.0.0.1')!,
    network,
    concurrency,
    rpm,
    minRpm,
    burstCapacity,
    topCoinsLimit: parsePositiveInt(getOptionalEnv('DC_TOP_COINS_LIMIT'), 30, 3),
    stage4cLimit: parsePositiveInt(getOptionalEnv('DC_STAGE4C_LIMIT'), 30, 1),
    wsMaxCoinsPerShard: parsePositiveInt(getOptionalEnv('DC_WS_MAX_COINS_PER_SHARD'), 100, 10),
    intelSyncMode,
    intelServiceUrl:
      getOptionalEnv('INTEL_SERVICE_URL') ?? `http://127.0.0.1:${SERVICE_PORTS.intel}`,
    enableEmbeddedIntel: parseBool(getOptionalEnv('DC_ENABLE_EMBEDDED_INTEL'), false),
    enableWsDaemon: parseBool(getOptionalEnv('DC_ENABLE_WS_DAEMON'), true),
    enableScheduler: parseBool(getOptionalEnv('DC_ENABLE_SCHEDULER'), true),
    runInitialTickOnStart: parseBool(getOptionalEnv('DC_RUN_INITIAL_TICK'), false),
    universeRefreshIntervalMs: parsePositiveInt(
      getOptionalEnv('DC_UNIVERSE_REFRESH_INTERVAL_MS'),
      30 * 60_000,
      30_000,
    ),
    candles15mIntervalMs: parsePositiveInt(
      getOptionalEnv('DC_CANDLES_15M_INTERVAL_MS'),
      15 * 60_000,
      10_000,
    ),
    l1IntervalMs: parsePositiveInt(getOptionalEnv('DC_L1_INTERVAL_MS'), 15 * 60_000, 10_000),
    hourlyMarketIntervalMs: parsePositiveInt(
      getOptionalEnv('DC_HOURLY_MARKET_INTERVAL_MS'),
      60 * 60_000,
      30_000,
    ),
    p1BackfillIntervalMs: parsePositiveInt(
      getOptionalEnv('DC_P1_BACKFILL_INTERVAL_MS'),
      5 * 60_000,
      15_000,
    ),
    p1BackfillBatchSize: parsePositiveInt(getOptionalEnv('DC_P1_BACKFILL_BATCH_SIZE'), 18, 1),
    traderRollingIntervalMs: parsePositiveInt(
      getOptionalEnv('DC_TRADER_ROLLING_INTERVAL_MS'),
      15 * 60_000,
      30_000,
    ),
    intelIntervalMs: parsePositiveInt(getOptionalEnv('DC_INTEL_INTERVAL_MS'), 10 * 60_000, 10_000),
    dailySnapshotCheckIntervalMs: parsePositiveInt(
      getOptionalEnv('DC_DAILY_SNAPSHOT_CHECK_MS'),
      60_000,
      5_000,
    ),
    l2BatchLimit: parsePositiveInt(getOptionalEnv('DC_L2_BATCH_LIMIT'), 20, 1),
    l3BatchLimit: parsePositiveInt(getOptionalEnv('DC_L3_BATCH_LIMIT'), 10, 1),
    snapshotBatchLimit: parsePositiveInt(getOptionalEnv('DC_SNAPSHOT_BATCH_LIMIT'), 60, 1),
  };
}
