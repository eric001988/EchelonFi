import {
  IngestProviderTypeSchema,
  NetworkModeSchema,
  SERVICE_PORTS,
  type IngestProviderType,
  type NetworkMode,
} from '@echelonfi/contracts';
import { getOptionalEnv, getServiceInfraConfig } from '@echelonfi/service-kit';

export interface IngestServiceConfig {
  port: number;
  host: string;
  network: NetworkMode;
  providerType: IngestProviderType;
  topCoinsLimit: number;
  maxUserFillsWhales: number;
  chFlushIntervalMs: number;
  chFlushBatchSize: number;
  chMaxBufferSize: number;
  initialWhales: string[];
  allowTestInject: boolean;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

/**
 * 加载 ingest-service 运行配置（默认监听 4101 端口，默认接入 HL 主网公开 WS）
 */
export function loadIngestConfig(): IngestServiceConfig {
  const infra = getServiceInfraConfig();

  const networkRaw = getOptionalEnv('INGEST_NETWORK', 'mainnet');
  const network = NetworkModeSchema.parse(networkRaw);

  const providerRaw = getOptionalEnv('INGEST_PROVIDER', 'hl_official_ws');
  const providerType = IngestProviderTypeSchema.parse(providerRaw);

  const whalesRaw = getOptionalEnv('INGEST_WHITELIST_WHALES', '');
  const initialWhales = whalesRaw
    ? whalesRaw
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^0x[a-f0-9]{40}$/.test(s))
    : [];

  const nodeEnv = getOptionalEnv('NODE_ENV', 'development');
  const explicitTestInject = getOptionalEnv('INGEST_ENABLE_TEST_INJECT');
  const allowTestInject =
    explicitTestInject !== undefined
      ? explicitTestInject === 'true'
      : nodeEnv !== 'production' || infra.network === 'testnet';

  return {
    port: parsePositiveInt(getOptionalEnv('INGEST_PORT'), SERVICE_PORTS.ingest),
    host: getOptionalEnv('INGEST_HOST', '0.0.0.0')!,
    network,
    providerType,
    topCoinsLimit: parsePositiveInt(getOptionalEnv('INGEST_TOP_COINS_LIMIT'), 50),
    maxUserFillsWhales: 10,
    chFlushIntervalMs: parsePositiveInt(getOptionalEnv('INGEST_CH_FLUSH_INTERVAL_MS'), 1000),
    chFlushBatchSize: parsePositiveInt(getOptionalEnv('INGEST_CH_FLUSH_BATCH_SIZE'), 200),
    chMaxBufferSize: parsePositiveInt(getOptionalEnv('INGEST_CH_MAX_BUFFER_SIZE'), 20_000),
    initialWhales,
    allowTestInject,
  };
}
