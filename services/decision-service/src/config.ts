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
  /** 情报快照 HTTP 拉取的防挂死兜底（非决策延迟预算） */
  intelFetchTimeoutMs: number;
  /** 情报快照最大允许滞后时长（毫秒），超龄快照将被拒绝 */
  maxSnapshotAgeMs: number;
  geminiApiKey: string | null;
  shadowMode: boolean;
  modelVersion: string;
  allowedCoins: Set<string>;
  /** V2 可选：是否启用实盘近端热窗 HL 成交补齐（默认 true） */
  chHotWindowEnabled?: boolean;
  /** V2 可选：是否在 /v1/evaluate 旧入口也启用 V2 内核（生产默认 true，单测默认兼容 V1） */
  enableSkillEngineOnDefaultEvaluate?: boolean;
  /** 可选：实盘 live 决策时异步并行跑 Shadow 观察的候选 Skill 版本（例如 0.0.2-refined） */
  shadowCandidateVersion?: string | null;
}

/** 加载决策机器人服务配置（已彻底剔除决策模型毫秒级延迟预算） */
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
    // 情报快照拉取的防挂死兜底（非决策延迟预算）
    intelFetchTimeoutMs: Number(getOptionalEnv('INTEL_FETCH_TIMEOUT_MS', '10000')),
    // 默认 120s（intel 默认 60s 轮询 × 2）
    maxSnapshotAgeMs: Number(getOptionalEnv('DECISION_MAX_SNAPSHOT_AGE_MS', '120000')),
    geminiApiKey: geminiKey,
    shadowMode: getOptionalEnv('DECISION_SHADOW_MODE', 'false') === 'true',
    modelVersion: getOptionalEnv('DECISION_MODEL_VERSION', 'decision-core-v2+gemini-decision-2')!,
    allowedCoins: new Set(coinsList),
    chHotWindowEnabled: getOptionalEnv('DECISION_CH_HOT_WINDOW_ENABLED', 'true') !== 'false',
    enableSkillEngineOnDefaultEvaluate: getOptionalEnv('DECISION_LEGACY_EVALUATE_V2', 'true') !== 'false',
    shadowCandidateVersion: getOptionalEnv('DECISION_SHADOW_CANDIDATE_VERSION')?.trim() || null,
  };
}
