import path from 'node:path';
import { SERVICE_PORTS, type NetworkMode } from '@echelonfi/contracts';
import {
  getOptionalEnv,
  getServiceInfraConfig,
  loadEnvFile,
  maskSecret,
  type ServiceInfraConfig,
} from '@echelonfi/service-kit';

export interface AiResearchConfig {
  serviceName: string;
  version: string;
  port: number;
  host: string;
  network: NetworkMode;
  historyNetwork: NetworkMode;
  infra: ServiceInfraConfig;
  geminiApiKey: string | undefined;
  geminiApiKeyMasked: string;
  geminiResearchModel: string;
  geminiDecisionModel: string;
  whaleRadarUrl: string;
  radarAdminToken: string | undefined;
  copyEngineUrl: string;
  defaultLookbackDays: number;
  defaultCandidateLimit: number;
  wikiDir: string;
  dataCenterUrl: string;
}

/**
 * 加载 AI 研究中心服务配置（敏感密钥仅脱敏保存展示用摘要，禁止明文日志输出）
 */
export function loadAiResearchConfig(): AiResearchConfig {
  loadEnvFile();
  const infra = getServiceInfraConfig();
  const geminiApiKey = getOptionalEnv('GEMINI_API_KEY') ?? getOptionalEnv('gemini_api_key');

  return {
    serviceName: 'ai-research-service',
    version: '0.0.1',
    port: Number(getOptionalEnv('AI_RESEARCH_PORT', String(SERVICE_PORTS.aiResearch))),
    host: getOptionalEnv('AI_RESEARCH_HOST', '127.0.0.1')!,
    network: infra.network,
    // 历史回测始终拉取 HL 主网真实活跃鲸鱼成交与 K 线；测试网仅用于 replay-testnet
    historyNetwork: (getOptionalEnv('AI_RESEARCH_HISTORY_NETWORK', 'mainnet') as NetworkMode) || 'mainnet',
    infra,
    geminiApiKey,
    geminiApiKeyMasked: maskSecret(geminiApiKey),
    geminiResearchModel: getOptionalEnv('GEMINI_RESEARCH_MODEL', 'gemini-3.5-flash-lite')!,
    geminiDecisionModel: getOptionalEnv('GEMINI_DECISION_MODEL', 'gemini-decision-2')!,
    whaleRadarUrl: getOptionalEnv('WHALE_RADAR_URL', `http://127.0.0.1:${SERVICE_PORTS.whaleRadar}`)!,
    radarAdminToken: getOptionalEnv('RADAR_ADMIN_TOKEN'),
    copyEngineUrl: getOptionalEnv('COPY_ENGINE_URL', `http://127.0.0.1:${SERVICE_PORTS.copyEngine}`)!,
    defaultLookbackDays: Math.min(
      30,
      Math.max(7, Number(getOptionalEnv('AI_RESEARCH_LOOKBACK_DAYS', '14'))),
    ),
    defaultCandidateLimit: Math.min(
      30,
      Math.max(20, Number(getOptionalEnv('AI_RESEARCH_CANDIDATE_LIMIT', '25'))),
    ),
    wikiDir: getOptionalEnv(
      'ECHELONFI_WIKI_DIR',
      path.resolve('/Users/qwusr/Documents/EchelonFi', 'docs/llm-wiki'),
    )!,
    dataCenterUrl: getOptionalEnv(
      'DATA_CENTER_URL',
      `http://127.0.0.1:${SERVICE_PORTS.dataCenter}`,
    )!,
  };
}
