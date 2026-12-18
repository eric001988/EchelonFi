import { SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import { getOptionalEnv, getServiceInfraConfig } from '@echelonfi/service-kit';

const DEFAULT_ALLOWED_COINS = [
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
];

export interface DecisionConfig {
  port: number;
  host: string;
  network: NetworkMode;
  intelServiceUrl: string;
  intelFetchTimeoutMs: number;
  geminiApiKey: string | null;
  geminiTimeoutMs: number;
  modelVersion: string;
  allowedCoins: Set<string>;
}

/** 加载决策机器人服务配置 */
export function loadDecisionConfig(): DecisionConfig {
  const infra = getServiceInfraConfig();
  const rawCoins = getOptionalEnv('DECISION_ALLOWED_COINS');
  const coinsList = rawCoins
    ? rawCoins
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean)
    : DEFAULT_ALLOWED_COINS;

  const geminiKey =
    getOptionalEnv('GEMINI_API_KEY') ?? getOptionalEnv('gemini_api_key') ?? null;

  return {
    port: Number(getOptionalEnv('DECISION_PORT', String(SERVICE_PORTS.decision))),
    host: getOptionalEnv('DECISION_HOST', '127.0.0.1')!,
    network: infra.network,
    intelServiceUrl: getOptionalEnv(
      'INTEL_SERVICE_URL',
      `http://127.0.0.1:${SERVICE_PORTS.intel}`,
    )!,
    intelFetchTimeoutMs: Number(getOptionalEnv('INTEL_FETCH_TIMEOUT_MS', '1500')),
    geminiApiKey: geminiKey,
    geminiTimeoutMs: Number(getOptionalEnv('DECISION_TIMEOUT_MS', '300')),
    modelVersion: getOptionalEnv('DECISION_MODEL_VERSION', 'rule-v0.0.1+gemini-decision-2-shadow')!,
    allowedCoins: new Set(coinsList),
  };
}
