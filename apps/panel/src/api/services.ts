import {
  SERVICE_PORTS,
  type AccountDto,
  type AccountSummaryResponse,
  type ApiAgentDto,
  type BacktestRunDto,
  type CreateBacktestRunRequest,
  type CreateCopyAccountRequest,
  type CreateSubscriptionRequest,
  type CreateTestnetReplayRunRequest,
  type DecisionLogDto,
  type DecisionLogQuery,
  type ExecutionDto,
  type GlobalRiskStateDto,
  type HealthResponse,
  type IngestStatusResponse,
  type KoiCandidateListQuery,
  type KoiCandidateListResponse,
  type KoiFilterRulesetDto,
  type MarketSnapshotDto,
  type MarketSnapshotListResponse,
  type ModelConversationDto,
  type ModelConversationQuery,
  type NetworkMode,
  type OrderDto,
  type PromptSkillDto,
  type PromptSkillQuery,
  type ProvisionFundingAccountRequest,
  type ProvisionFundingAccountResponse,
  type ReplayResultDto,
  type ReplaySignalsRequest,
  type ResearchExperimentDto,
  type ResearchProposalDto,
  type ReviewProposalRequest,
  type RotateApiAgentRequest,
  type SignalDto,
  type SignalQuery,
  type SiweChallengeRequest,
  type SiweChallengeResponse,
  type SiweVerifyRequest,
  type SiweVerifyResponse,
  type SubscriptionDto,
  type SwitchWhaleModelVersionRequest,
  type SyncWhitelistSubscriptionRequest,
  type SyncWhitelistSubscriptionResponse,
  type TestnetReplayRunDto,
  type TransferDto,
  type TransferFundsRequest,
  type UpdateSubscriptionRequest,
  type UpdateWhaleWhitelistRequest,
  type VersionResponse,
  type WhaleBacktestMetricDto,
  type WhaleDto,
  type WhaleListQuery,
  type WhaleListResponse,
  type WhaleModelVersionDto,
  type WithdrawRequest,
} from '@echelonfi/contracts';
import { apiRequest, normalizeList, ServiceApiError } from './client';

/** 8 个微服务的 Vite 代理前缀与端口元数据 */
export const MICROSERVICES = [
  { key: 'ingest', label: '数据接入 (Ingest)', prefix: '/api/ingest', port: SERVICE_PORTS.ingest },
  { key: 'account', label: '账户资金 (Account)', prefix: '/api/account', port: SERVICE_PORTS.account },
  { key: 'radar', label: '锦鲤雷达 (Koi Radar)', prefix: '/api/radar', port: SERVICE_PORTS.whaleRadar },
  { key: 'intel', label: '市场情报 (Intel)', prefix: '/api/intel', port: SERVICE_PORTS.intel },
  { key: 'decision', label: '双层决策 (Decision)', prefix: '/api/decision', port: SERVICE_PORTS.decision },
  { key: 'engine', label: '跟单引擎 (Copy Engine)', prefix: '/api/engine', port: SERVICE_PORTS.copyEngine },
  { key: 'research', label: 'AI 量化研究 (AI Research)', prefix: '/api/research', port: SERVICE_PORTS.aiResearch },
  { key: 'dataCenter', label: '交易数据中心 (Data Center)', prefix: '/api/datacenter', port: SERVICE_PORTS.dataCenter },
] as const;

export type MicroserviceKey = (typeof MICROSERVICES)[number]['key'];

export interface ServiceHealthItem {
  key: MicroserviceKey;
  label: string;
  port: number;
  online: boolean;
  latencyMs: number;
  health: HealthResponse | null;
  versionInfo: VersionResponse | null;
  error: string | null;
}

/** 并发探活全部 7 个微服务的 /health 与 /version */
export async function fetchAllServicesHealth(): Promise<ServiceHealthItem[]> {
  return Promise.all(
    MICROSERVICES.map(async (svc) => {
      const started = performance.now();
      try {
        const [health, versionInfo] = await Promise.all([
          apiRequest<HealthResponse>(svc.prefix, '/health', { timeoutMs: 4000 }),
          apiRequest<VersionResponse>(svc.prefix, '/version', { timeoutMs: 4000 }).catch(() => null),
        ]);
        return {
          key: svc.key,
          label: svc.label,
          port: svc.port,
          online: true,
          latencyMs: Math.round(performance.now() - started),
          health,
          versionInfo,
          error: null,
        };
      } catch (err) {
        return {
          key: svc.key,
          label: svc.label,
          port: svc.port,
          online: false,
          latencyMs: Math.round(performance.now() - started),
          health: null,
          versionInfo: null,
          error: err instanceof Error ? err.message : '服务不可达',
        };
      }
    }),
  );
}

/* ============================================================================
 * 1. ingest-service (4101)
 * ============================================================================ */
export const ingestApi = {
  getMetrics: () => apiRequest<IngestStatusResponse>('/api/ingest', '/v1/metrics'),
  getSubscriptions: () =>
    apiRequest<{ whales?: string[]; coins?: string[] }>('/api/ingest', '/v1/subscriptions'),
  syncSubscriptions: (payload: SyncWhitelistSubscriptionRequest) =>
    apiRequest<SyncWhitelistSubscriptionResponse>('/api/ingest', '/v1/subscriptions', {
      method: 'PUT',
      body: payload,
    }),
};

/* ============================================================================
 * 2. account-service (4102)
 * ============================================================================ */
export const accountApi = {
  requestSiweNonce: (payload: SiweChallengeRequest) =>
    apiRequest<SiweChallengeResponse>('/api/account', '/v1/auth/siwe/nonce', {
      method: 'POST',
      body: payload,
    }),

  verifySiwe: (payload: SiweVerifyRequest) =>
    apiRequest<SiweVerifyResponse>('/api/account', '/v1/auth/siwe/verify', {
      method: 'POST',
      body: payload,
    }),

  getSummary: (token: string, network?: NetworkMode) =>
    apiRequest<AccountSummaryResponse>('/api/account', '/v1/accounts', {
      token,
      query: network ? { network } : undefined,
    }),

  provisionFundingAccount: (token: string, payload: ProvisionFundingAccountRequest) =>
    apiRequest<ProvisionFundingAccountResponse>('/api/account', '/v1/accounts/funding', {
      method: 'POST',
      token,
      body: payload,
    }),

  createCopyAccount: async (token: string, payload: CreateCopyAccountRequest): Promise<AccountDto> => {
    const res = await apiRequest<AccountDto | { account?: AccountDto; copyAccount?: AccountDto }>(
      '/api/account',
      '/v1/accounts/copy',
      { method: 'POST', token, body: payload },
    );
    if ('address' in res) return res;
    if (res.copyAccount) return res.copyAccount;
    if (res.account) return res.account;
    throw new Error('创建跟单账户响应格式异常');
  },

  prepareFundingTrading: (
    token: string,
    payload: { network: NetworkMode; minBalanceUsdc?: string },
  ) =>
    apiRequest<{
      fundingAccount: AccountDto;
      agent: ApiAgentDto | null;
      builderFeeApproved: boolean;
      transferableUsdc: string;
      createdFunding: boolean;
    }>('/api/account', '/v1/accounts/funding/prepare-trading', {
      method: 'POST',
      token,
      body: payload,
    }),

  prepareCopyAccount: (
    token: string,
    payload: { network: NetworkMode; allocateUsdc: string; excludeAccountIds?: string[] },
  ) =>
    apiRequest<{
      copyAccount: AccountDto;
      agent: ApiAgentDto | null;
      transfer: TransferDto | null;
      reused: boolean;
      transferredUsdc: string;
      builderFeeApproved: boolean;
    }>('/api/account', '/v1/accounts/copy/prepare', {
      method: 'POST',
      token,
      body: payload,
    }),

  reclaimCopyAccount: (token: string, accountId: string) =>
    apiRequest<{
      copyAccountId: string;
      reclaimedAmountUsdc: string;
      transfer: TransferDto | null;
    }>('/api/account', `/v1/accounts/copy/${encodeURIComponent(accountId)}/reclaim`, {
      method: 'POST',
      token,
    }),

  initializeCopyAccount: (
    token: string,
    accountId: string,
    payload: { initialFundUsdc?: string; authorizeAgent?: boolean; approveBuilderFee?: boolean },
  ) =>
    apiRequest<{ account?: AccountDto; agent?: ApiAgentDto; ok?: boolean }>(
      '/api/account',
      `/v1/accounts/copy/${encodeURIComponent(accountId)}/initialize`,
      { method: 'POST', token, body: payload },
    ),

  rotateApiAgent: async (token: string, payload: RotateApiAgentRequest): Promise<ApiAgentDto> => {
    try {
      return await apiRequest<ApiAgentDto>('/api/account', '/v1/accounts/agents/rotate', {
        method: 'POST',
        token,
        body: payload,
      });
    } catch (err) {
      if (err instanceof ServiceApiError && err.status === 404) {
        return apiRequest<ApiAgentDto>(
          '/api/account',
          `/v1/accounts/${encodeURIComponent(payload.accountId)}/agents/rotate`,
          { method: 'POST', token, body: payload },
        );
      }
      throw err;
    }
  },

  transferFunds: async (token: string, payload: TransferFundsRequest): Promise<TransferDto> => {
    try {
      return await apiRequest<TransferDto>('/api/account', '/v1/transfers/internal', {
        method: 'POST',
        token,
        body: payload,
      });
    } catch (err) {
      if (err instanceof ServiceApiError && err.status === 404) {
        return apiRequest<TransferDto>('/api/account', '/v1/transfers', {
          method: 'POST',
          token,
          body: payload,
        });
      }
      throw err;
    }
  },

  withdraw: (token: string, payload: WithdrawRequest) =>
    apiRequest<TransferDto>('/api/account', '/v1/transfers/withdraw', {
      method: 'POST',
      token,
      body: payload,
    }),

  listTransfers: async (token: string, network?: NetworkMode): Promise<TransferDto[]> => {
    const raw = await apiRequest<unknown>('/api/account', '/v1/transfers', {
      token,
      query: network ? { network } : undefined,
    });
    return normalizeList<TransferDto>(raw, ['transfers']).items;
  },
};

/* ============================================================================
 * 3. whale-radar-service (4103)
 * ============================================================================ */
export const radarApi = {
  syncLeaderboard: () =>
    apiRequest<{ synced?: number; updated?: number; total?: number; profiledCount?: number }>(
      '/api/radar',
      '/v1/whales/sync-leaderboard',
      { method: 'POST', body: {}, timeoutMs: 120_000 },
    ),

  refreshMetrics: (limit = 80) =>
    apiRequest<{ totalChecked: number; updatedCount: number; refreshedAt: string }>(
      '/api/radar',
      '/v1/whales/refresh-metrics',
      { method: 'POST', body: { limit }, timeoutMs: 120_000 },
    ),

  listWhales: async (query: Partial<WhaleListQuery> = {}): Promise<WhaleListResponse> => {
    const raw = await apiRequest<unknown>('/api/radar', '/v1/whales', {
      query: {
        limit: query.limit ?? 100,
        offset: query.offset ?? 0,
        status: query.status,
        tier: query.tier,
        riskProfile: query.riskProfile,
        includeInactive: query.includeInactive ? 'true' : undefined,
        includeEliminated: query.includeEliminated ? 'true' : undefined,
      },
    });
    return normalizeList<WhaleDto>(raw, ['whales']);
  },

  listWhitelist: async (): Promise<WhaleDto[]> => {
    const raw = await apiRequest<unknown>('/api/radar', '/v1/whales/whitelist');
    return normalizeList<WhaleDto>(raw, ['whales']).items;
  },

  updateWhitelist: (payload: UpdateWhaleWhitelistRequest) =>
    apiRequest<WhaleDto>(
      '/api/radar',
      `/v1/whales/${encodeURIComponent(payload.address)}/whitelist`,
      {
        method: 'PATCH',
        body: {
          whitelisted: payload.whitelisted,
          tier: payload.tier,
          reason: payload.reason,
        },
      },
    ),

  listModels: async (): Promise<WhaleModelVersionDto[]> => {
    const raw = await apiRequest<unknown>('/api/radar', '/v1/models');
    return normalizeList<WhaleModelVersionDto>(raw, ['models', 'versions']).items;
  },

  rollbackModel: (payload: SwitchWhaleModelVersionRequest) =>
    apiRequest<WhaleModelVersionDto>(
      '/api/radar',
      `/v1/models/${encodeURIComponent(payload.version)}/rollback`,
      {
        method: 'POST',
        body: {
          operator: payload.operator,
          reason: payload.reason,
        },
      },
    ),

  listCandidatesV2: (query: Partial<KoiCandidateListQuery> = {}) =>
    apiRequest<KoiCandidateListResponse>('/api/radar', '/v1/radar/v2/candidates', {
      query: {
        limit: query.limit ?? 100,
        offset: query.offset ?? 0,
        network: query.network,
        backfillStatus: query.backfillStatus,
        antiCheatStatus: query.antiCheatStatus,
        styleTag: query.styleTag,
        tier: query.tier,
        minScore: query.minScore,
        onlyPassed: query.onlyPassed ? 'true' : undefined,
      },
    }),

  listRulesetsV2: async (): Promise<KoiFilterRulesetDto[]> => {
    const raw = await apiRequest<unknown>('/api/radar', '/v1/radar/v2/rulesets');
    return normalizeList<KoiFilterRulesetDto>(raw, ['rulesets', 'items']).items;
  },

  triggerRescoreV2: (payload: {
    rulesetVersion?: string;
    windowDays?: number;
    limit?: number;
    projectToWhales?: boolean;
  } = {}) =>
    apiRequest<Record<string, unknown>>('/api/radar', '/v1/radar/v2/rescore', {
      method: 'POST',
      body: payload,
      timeoutMs: 120_000,
    }),
};

/* ============================================================================
 * 4. intel-service (4104)
 * ============================================================================ */
export const intelApi = {
  getSnapshots: (network: NetworkMode, coins?: string[]) =>
    apiRequest<MarketSnapshotListResponse>('/api/intel', '/v1/snapshots', {
      query: {
        network,
        coins: coins && coins.length > 0 ? coins.join(',') : undefined,
      },
    }),

  getSnapshotByCoin: (coin: string, network: NetworkMode) =>
    apiRequest<MarketSnapshotDto>('/api/intel', `/v1/snapshots/${encodeURIComponent(coin)}`, {
      query: { network },
    }),

  refreshSnapshots: (network: NetworkMode) =>
    apiRequest<MarketSnapshotListResponse>('/api/intel', '/v1/snapshots/refresh', {
      method: 'POST',
      body: { network },
    }),

  getGlobalRisk: () =>
    apiRequest<GlobalRiskStateDto>('/api/intel', '/v1/risk').catch(() => null),

  getCollectorStatus: () =>
    apiRequest<Record<string, unknown>>('/api/intel', '/v1/intel/status').catch(() => null),

  triggerMediaSync: (payload: { target?: string; mode?: 'realtime' | 'backfill' } = {}) =>
    apiRequest<Record<string, unknown>>('/api/intel', '/v1/intel/sync', {
      method: 'POST',
      body: payload,
      timeoutMs: 120_000,
    }),
};

/* ============================================================================
 * 4b. data-center-service (4108)
 * ============================================================================ */
export const dataCenterApi = {
  getSyncStatus: () =>
    apiRequest<Record<string, unknown>>('/api/datacenter', '/v1/sync/status', {
      timeoutMs: 10_000,
    }).catch(() => null),

  triggerSync: (job: string, asyncMode = true) =>
    apiRequest<Record<string, unknown>>('/api/datacenter', '/v1/sync/trigger', {
      method: 'POST',
      body: { job, async: asyncMode },
    }),
};

/* ============================================================================
 * 5. decision-service (4105)
 * ============================================================================ */
export const decisionApi = {
  listDecisions: async (query: Partial<DecisionLogQuery> = {}) => {
    const raw = await apiRequest<unknown>('/api/decision', '/v1/decisions', {
      query: {
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
        signalId: query.signalId,
        coin: query.coin,
        whaleAddress: query.whaleAddress,
      },
    });
    return normalizeList<DecisionLogDto>(raw, ['decisions']);
  },

  listConversations: async (query: Partial<ModelConversationQuery> = {}) => {
    const raw = await apiRequest<{ items?: ModelConversationDto[]; total?: number }>(
      '/api/decision',
      '/v1/decisions/conversations',
      {
        query: {
          limit: query.limit ?? 50,
          offset: query.offset ?? 0,
          mode: query.mode,
          coin: query.coin,
          traderAddress: query.traderAddress,
          finalAction: query.finalAction,
          assemblerVersion: query.assemblerVersion,
          matchedSkillId: query.matchedSkillId,
        },
      },
    );
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      total: Number(raw.total ?? 0),
    };
  },

  listSkills: async (query: Partial<PromptSkillQuery> = {}) => {
    const raw = await apiRequest<{ items?: PromptSkillDto[]; total?: number }>(
      '/api/decision',
      '/v1/skills',
      {
        query: {
          status: query.status,
          category: query.category,
          skillId: query.skillId,
        },
      },
    );
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      total: Number(raw.total ?? 0),
    };
  },
};

/* ============================================================================
 * 6. copy-engine-service (4106)
 * ============================================================================ */
export const engineApi = {
  listSubscriptions: async (userId?: string, network?: NetworkMode): Promise<SubscriptionDto[]> => {
    const raw = await apiRequest<unknown>('/api/engine', '/v1/subscriptions', {
      query: { userId, network },
    });
    return normalizeList<SubscriptionDto>(raw, ['subscriptions']).items;
  },

  createSubscription: (payload: CreateSubscriptionRequest) =>
    apiRequest<SubscriptionDto>('/api/engine', '/v1/subscriptions', {
      method: 'POST',
      body: payload,
    }),

  updateSubscription: (id: string, payload: UpdateSubscriptionRequest) =>
    apiRequest<SubscriptionDto>('/api/engine', `/v1/subscriptions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: payload,
    }),

  stopSubscription: (id: string) =>
    apiRequest<{ subscription?: SubscriptionDto; closedOrders?: number; canceledOrders?: number }>(
      '/api/engine',
      `/v1/subscriptions/${encodeURIComponent(id)}/stop`,
      { method: 'POST', body: {} },
    ),

  listSignals: async (query: Partial<SignalQuery> = {}) => {
    const raw = await apiRequest<unknown>('/api/engine', '/v1/signals', {
      query: {
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
        whaleAddress: query.whaleAddress,
        coin: query.coin,
      },
    });
    return normalizeList<SignalDto>(raw, ['signals']);
  },

  listOrders: async (limit = 50, offset = 0, subscriptionId?: string) => {
    const raw = await apiRequest<unknown>('/api/engine', '/v1/orders', {
      query: { limit, offset, subscriptionId },
    });
    return normalizeList<OrderDto>(raw, ['orders']);
  },

  listExecutions: async (limit = 50, offset = 0, subscriptionId?: string) => {
    const raw = await apiRequest<unknown>('/api/engine', '/v1/executions', {
      query: { limit, offset, subscriptionId },
    });
    return normalizeList<ExecutionDto>(raw, ['executions']);
  },

  runReplay: (payload: ReplaySignalsRequest) =>
    apiRequest<ReplayResultDto>('/api/engine', '/v1/replay/run', {
      method: 'POST',
      body: payload,
      timeoutMs: 60000,
    }),
};

/* ============================================================================
 * 7. ai-research-service (4107)
 * ============================================================================ */
export interface BacktestRunDetailResponse {
  run: BacktestRunDto;
  metrics: WhaleBacktestMetricDto[];
  experiments: ResearchExperimentDto[];
}

export const researchApi = {
  triggerRun: (payload: CreateBacktestRunRequest) =>
    apiRequest<BacktestRunDto | { run: BacktestRunDto }>('/api/research', '/v1/research/runs', {
      method: 'POST',
      body: payload,
      timeoutMs: 120000,
    }).then((res) => ('run' in res ? res.run : res)),

  listRuns: async (): Promise<BacktestRunDto[]> => {
    const raw = await apiRequest<unknown>('/api/research', '/v1/research/runs');
    return normalizeList<BacktestRunDto>(raw, ['runs']).items;
  },

  getRunDetail: async (id: string): Promise<BacktestRunDetailResponse> => {
    const raw = await apiRequest<Record<string, unknown>>(
      '/api/research',
      `/v1/research/runs/${encodeURIComponent(id)}`,
    );
    const run = (raw.run as BacktestRunDto | undefined) ?? (raw as unknown as BacktestRunDto);
    const metrics = Array.isArray(raw.metrics)
      ? (raw.metrics as WhaleBacktestMetricDto[])
      : Array.isArray(raw.whaleMetrics)
        ? (raw.whaleMetrics as WhaleBacktestMetricDto[])
        : [];
    const experiments = Array.isArray(raw.experiments)
      ? (raw.experiments as ResearchExperimentDto[])
      : [];
    return { run, metrics, experiments };
  },

  listProposals: async (): Promise<ResearchProposalDto[]> => {
    const raw = await apiRequest<unknown>('/api/research', '/v1/proposals');
    return normalizeList<ResearchProposalDto>(raw, ['proposals']).items;
  },

  approveProposal: (id: string, payload: ReviewProposalRequest) =>
    apiRequest<ResearchProposalDto>(
      '/api/research',
      `/v1/proposals/${encodeURIComponent(id)}/approve`,
      { method: 'POST', body: payload },
    ),

  rejectProposal: (id: string, payload: ReviewProposalRequest) =>
    apiRequest<ResearchProposalDto>(
      '/api/research',
      `/v1/proposals/${encodeURIComponent(id)}/reject`,
      { method: 'POST', body: payload },
    ),

  triggerTestnetReplay: (payload: CreateTestnetReplayRunRequest) =>
    apiRequest<TestnetReplayRunDto | { replayRun: TestnetReplayRunDto }>(
      '/api/research',
      '/v1/research/replay-testnet',
      { method: 'POST', body: payload, timeoutMs: 90000 },
    ).then((res) => ('replayRun' in res ? res.replayRun : res)),

  listTestnetReplays: async (): Promise<TestnetReplayRunDto[]> => {
    try {
      const raw = await apiRequest<unknown>('/api/research', '/v1/research/replay-testnet');
      return normalizeList<TestnetReplayRunDto>(raw, ['replays', 'runs', 'replayRuns']).items;
    } catch (err) {
      if (err instanceof ServiceApiError && err.status === 404) {
        return [];
      }
      throw err;
    }
  },

  runCopyBacktest: (payload: CopyBacktestRequest) =>
    apiRequest<CopyBacktestResponse>('/api/research', '/v1/research/copy-backtest', {
      method: 'POST',
      body: payload,
      // 启用真实模型时每个开仓/加仓信号都由模型裁决，耗时随信号数增长，仅保留防挂死兑底
      timeoutMs: 600_000,
    }),

  /** 启动异步回测任务（进度 + 逐笔交易记录通过轮询获取） */
  startCopyBacktestJob: (payload: CopyBacktestRequest) =>
    apiRequest<{ jobId: string }>('/api/research', '/v1/research/copy-backtest/jobs', {
      method: 'POST',
      body: payload,
    }),

  getCopyBacktestJob: (jobId: string, sinceOp: number) =>
    apiRequest<CopyBacktestJobState>(
      '/api/research',
      `/v1/research/copy-backtest/jobs/${encodeURIComponent(jobId)}`,
      { query: { sinceOp }, timeoutMs: 20_000 },
    ),

  cancelCopyBacktestJob: (jobId: string) =>
    apiRequest<{ cancelled: boolean }>(
      '/api/research',
      `/v1/research/copy-backtest/jobs/${encodeURIComponent(jobId)}`,
      { method: 'DELETE' },
    ),

  pauseCopyBacktestJob: (jobId: string) =>
    apiRequest<{ paused: boolean; status: CopyBacktestJobState['status'] }>(
      '/api/research',
      `/v1/research/copy-backtest/jobs/${encodeURIComponent(jobId)}/pause`,
      { method: 'POST' },
    ),

  resumeCopyBacktestJob: (jobId: string) =>
    apiRequest<{ resumed: boolean; status: CopyBacktestJobState['status'] }>(
      '/api/research',
      `/v1/research/copy-backtest/jobs/${encodeURIComponent(jobId)}/resume`,
      { method: 'POST' },
    ),

  getCopyBacktestJobOpTrace: (jobId: string, opId: number) =>
    apiRequest<{ opId: number; trace: CopyBacktestDecisionTrace }>(
      '/api/research',
      `/v1/research/copy-backtest/jobs/${encodeURIComponent(jobId)}/operations/${opId}/trace`,
      { timeoutMs: 20_000 },
    ),

  listExperimentRounds: async (params: { limit?: number; datasetSplit?: string } = {}) => {
    const raw = await apiRequest<unknown>('/api/research', '/v1/research/experiments', {
      query: {
        limit: params.limit ?? 50,
        offset: 0,
        datasetSplit: params.datasetSplit,
      },
    });
    return normalizeList<ExperimentRoundSummary>(raw, ['rounds', 'items']);
  },

  getExperimentRoundDetail: (id: string) =>
    apiRequest<{
      round: ExperimentRoundSummary;
      decisionSamples: Array<Record<string, unknown>>;
    }>('/api/research', `/v1/research/experiments/${encodeURIComponent(id)}`),

  getShadowSummary: (params: { sinceMs?: number; assemblerVersion?: string } = {}) =>
    apiRequest<ShadowSummaryResponse>('/api/research', '/v1/research/shadow/summary', {
      query: {
        sinceMs: params.sinceMs,
        assemblerVersion: params.assemblerVersion,
      },
    }),

  getWikiTree: () => apiRequest<WikiTreeResponse>('/api/research', '/v1/wiki/tree'),

  getWikiDoc: (docPath: string) =>
    apiRequest<WikiDocResponse>('/api/research', '/v1/wiki/doc', {
      query: { path: docPath },
    }),
};

export interface ExperimentRoundSummary {
  id: string;
  roundCode: string;
  experimentType: string;
  datasetSplit: string;
  holdoutConsumed: boolean;
  koiRulesetVersion: string | null;
  assemblerVersion: string | null;
  status: string;
  hypothesis: string;
  leakageAuditPassed: boolean;
  blindBaselineMetrics: Record<string, unknown> | null;
  candidateMetrics: Record<string, unknown> | null;
  deltaVsBlind: Record<string, unknown> | null;
  errorAttributionSummary: Record<string, unknown> | null;
  conclusion: string | null;
  createdAt: string;
}

export interface ShadowSummaryResponse {
  sinceMs: number;
  assemblerVersion: string | null;
  versions: Array<{
    assemblerVersion: string;
    totalSignals: number | string;
    modelOkCount: number | string;
    followCount: number | string;
    reduceCount: number | string;
    skipCount: number | string;
    boostedCount: number | string;
    avgLatencyMs: number | string;
    firstAsOfMs: number | string;
    lastAsOfMs: number | string;
    outcomeCount: number | string;
    totalAlphaUsdc: number | string;
    positiveAlphaCount: number | string;
    negativeAlphaCount: number | string;
  }>;
  skillHits: Array<{
    skillId: string;
    hitCount: number | string;
    skipCount: number | string;
    reduceCount: number | string;
    followCount: number | string;
  }>;
  recentDecisions: Array<{
    decisionId: string;
    signalId: string;
    asOfMs: number | string;
    assemblerVersion: string;
    assetClass: string;
    side: string;
    signalAction: string;
    matchedSkillIds: string[];
    finalAction: string;
    finalSizeMultiplier: number | string;
    followProbability: number | string | null;
    riskScore1To5: number | string | null;
    modelStatus: string;
    latencyMs: number | string;
    decisionBasis: string;
    fwdRet1h: number | string | null;
    fwdRet4h: number | string | null;
    alphaPnlUsdc: number | string | null;
    attributionLabel: string | null;
  }>;
}

export interface WikiTreeItem {
  path: string;
  group: string;
  title: string;
  docId: string | null;
  docType: string | null;
  version: string | null;
  status: string | null;
  updatedAt: string | null;
  anonymizedVerified: boolean;
  tags: string[];
}

export interface WikiTreeResponse {
  totalDocs: number;
  groups: Array<{ group: string; count: number; docs: WikiTreeItem[] }>;
  items: WikiTreeItem[];
}

export interface WikiDocResponse {
  path: string;
  frontmatter: Record<string, unknown>;
  content: string;
  raw: string;
}

export type CopyBacktestRangePreset = '7d' | '30d' | '90d' | '180d' | 'custom';
export type CopyBacktestCandleInterval = '15m' | '1h' | '4h' | '1d';
export type CopyBacktestRiskPreference = 'conservative' | 'balanced' | 'aggressive';
export type CopyBacktestAction =
  | 'open_long'
  | 'open_short'
  | 'add_long'
  | 'add_short'
  | 'reduce_long'
  | 'reduce_short'
  | 'close_long'
  | 'close_short'
  | 'stop_loss'
  | 'take_profit'
  | 'liquidation'
  | 'skipped';

export interface CopyBacktestRequest {
  whaleAddress?: string;
  whaleAddresses?: string[];
  rangePreset: CopyBacktestRangePreset;
  startTimeMs?: number;
  endTimeMs?: number;
  initialCapitalUsdc?: number;
  copyMode?: 'fixed_amount' | 'proportional';
  fixedMarginUsdc?: number;
  proportionalRatio?: number;
  maxLeverage?: number;
  stopLossPct?: number;
  takeProfitPct?: number | null;
  dailyMaxLossPct?: number;
  delaySec?: number;
  riskPreference?: CopyBacktestRiskPreference;
  useDecisionModel?: boolean;
  useRealGemini?: boolean;
  maxGeminiCalls?: number;
  coin?: string;
  candleInterval?: CopyBacktestCandleInterval;
  /** 优先读本地数据库（缺失部分由数据中心补齐入库） */
  useLocalClickHouse?: boolean;
  /** 决策引擎版本：v2 = 与实盘同一套 Skill，组合状态逐笔传递 */
  decisionVersion?: 'v1' | 'v2';
}

/** 回测数据来源报告 */
export interface CopyBacktestDataSource {
  mode: 'local' | 'online_fallback';
  traders: Array<{
    address: string;
    status: 'local_hit' | 'backfilled' | 'incremental' | 'failed';
    fillsWritten: number;
    error?: string;
  }>;
  coinsBackfilled: number;
  candleRowsWritten: number;
  notes: string[];
}

/** 回测进行中单侧（盲跟或模型）实时汇总 */
export interface CopyBacktestLiveSideSummary {
  equityUsdc: number;
  netPnlUsdc: number;
  returnPct: number;
  maxDrawdownPct: number;
  closedTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number | null;
  totalFeesUsdc: number;
  followedSignals: number;
  reducedSignals: number;
  skippedByModelSignals: number;
  modelEvaluatedSignals: number;
  modelErrorSkippedSignals: number;
  notModelEvaluatedSignals: number;
}

/** 回测进行中盲跟 vs 决策模型实时对比汇总 */
export interface CopyBacktestLiveSummary {
  initialCapitalUsdc: number;
  requestedStartMs: number;
  requestedEndMs: number;
  currentTimeMs: number | null;
  inSampleOverlap: boolean;
  useDecisionModel: boolean;
  blind: CopyBacktestLiveSideSummary;
  model: CopyBacktestLiveSideSummary | null;
  returnDiffPct: number | null;
  alphaPnlUsdc: number | null;
  drawdownReductionPct: number | null;
}

/** 回测进行中推送的轻量交易记录 */
export interface CopyBacktestLiveOperation {
  id: number;
  timeMs: number;
  whaleAddress: string;
  coin: string;
  action: CopyBacktestAction;
  side: 'long' | 'short';
  execPx: number;
  notionalUsdc: number;
  marginUsdc: number;
  allocatedRatio: number;
  realizedPnlUsdc: number | null;
  equityAfterUsdc: number;
  reason: string;
  decision: {
    modelSource: string;
    decisionAction: string;
    allocatedRatio: number;
    followProbability: number | null;
    summaryText: string;
    latencyMs: number;
    hasDetail?: boolean;
  } | null;
}

export interface CopyBacktestJobState {
  jobId: string;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  progress: {
    stage: 'queued' | 'ensure_data' | 'load_local' | 'decision' | 'finalize' | 'done';
    stageLabel: string;
    processedEvents: number;
    totalEvents: number;
    modelCalls: number;
    cacheHits: number;
    startedAtMs: number;
    updatedAtMs: number;
    elapsedMs: number;
  };
  liveSummary: CopyBacktestLiveSummary | null;
  operations: CopyBacktestLiveOperation[];
  operationsTotal: number;
  result: CopyBacktestResponse | null;
  error: string | null;
}

export interface CopyBacktestCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CopyBacktestEquityPoint {
  time: number;
  equityUsdc: number;
  cumPnlUsdc: number;
  drawdownPct: number;
}

export interface CopyBacktestDecisionTrace {
  modelSource: 'gemini-decision-2' | 'rule_engine' | 'model_error' | 'not_evaluated' | 'exempt_close';
  latencyMs: number;
  decisionAction: 'follow' | 'reduce' | 'skip';
  allocatedRatio: number;
  followProbability: number | null;
  riskLevel: number;
  marketRegime: string | null;
  promptInput: string;
  modelFeedback: Record<string, unknown>;
  summaryText: string;
  decisionVersion?: 'v1' | 'v2';
  assemblerVersion?: string;
  matchedSkillIds?: string[];
  questionsJson?: string;
  rawResponseJson?: string;
  errorMessage?: string;
  hardVetoReasons?: string[];
}

export interface CopyBacktestOperation {
  id: number;
  timeMs: number;
  candleTimeSec: number;
  whaleAddress: string;
  coin: string;
  action: CopyBacktestAction;
  side: 'long' | 'short';
  whalePx: number;
  execPx: number;
  sz: number;
  notionalUsdc: number;
  marginUsdc: number;
  allocatedRatio: number;
  feeUsdc: number;
  realizedPnlUsdc: number | null;
  equityAfterUsdc: number;
  reason: string;
  decisionTrace: CopyBacktestDecisionTrace | null;
}

export interface CopyBacktestCoinStat {
  coin: string;
  operationCount: number;
  closedTrades: number;
  netPnlUsdc: number;
  winRatePct: number;
  hasCandles: boolean;
}

export interface CopyBacktestKoiContribution {
  whaleAddress: string;
  freqLabel: string;
  tradesPerDay: number;
  winRate: number | null;
  profitFactor: number | null;
  totalSignals: number;
  followedCount: number;
  reducedCount: number;
  skippedByModelCount: number;
  avgAllocatedRatio: number;
  closedTrades: number;
  simWinRatePct: number;
  netPnlUsdc: number;
}

export interface CopyBacktestDecisionEffect {
  useDecisionModel: boolean;
  baselineFinalEquityUsdc: number;
  baselineNetPnlUsdc: number;
  baselineReturnPct: number;
  baselineMaxDrawdownPct: number;
  baselineWinRatePct: number;
  baselineProfitFactor: number | null;
  modelProfitFactor: number | null;
  alphaPnlUsdc: number;
  drawdownReductionPct: number;
  followedSignals: number;
  reducedSignals: number;
  skippedByModelSignals: number;
  geminiRealCallCount: number;
  /** @deprecated 等于 ruleEngineSignals，前端不再使用 */
  ruleFallbackCount: number;
  /** 裁决引擎：none = 未启用决策模型（盲跟） */
  decisionEngine?: 'gemini-decision-2' | 'rule_engine' | 'none';
  /** gemini-decision-2 成功裁决数 */
  modelEvaluatedSignals?: number;
  /** 模型报错 → 按用户限制保守跳过 */
  modelErrorSkippedSignals?: number;
  /** 超出 maxGeminiCalls 上限、未经模型评估（按盲跟 100% 执行） */
  notModelEvaluatedSignals?: number;
  /** 规则引擎（非模型）裁决数 */
  ruleEngineSignals?: number;
  /** 盲跟（总是返回）；收益率为百分比数值，口径 (期末权益−初始资金)/初始资金×100 */
  blindFinalEquityUsdc?: number;
  blindReturnPct?: number;
  blindMaxDrawdownPct?: number;
  blindClosedTrades?: number;
  /** 带决策模型；useDecisionModel=false 时为 null */
  modelFinalEquityUsdc?: number | null;
  modelReturnPct?: number | null;
  modelMaxDrawdownPct?: number | null;
  modelClosedTrades?: number | null;
  /** modelReturnPct − blindReturnPct（百分点）；关闭模型时 null */
  returnDiffPct?: number | null;
}

export interface CopyBacktestResponse {
  whaleAddress: string;
  whaleAddresses: string[];
  rangePreset: CopyBacktestRangePreset;
  riskPreference: CopyBacktestRiskPreference;
  dataSource?: CopyBacktestDataSource;
  requestedStartMs: number;
  requestedEndMs: number;
  dataCoverage: {
    actualStartMs: number | null;
    actualEndMs: number | null;
    rawFillCount: number;
    aggregatedSignalCount: number;
    hitHl10kLimit: boolean;
    note: string;
    /** 回测真实性说明（后端按实际口径生成，前端逐行渲染） */
    realismNotes?: string[];
    /** 回测区间与雷达近 30 天打分窗口重叠时为 true（样本内选择偏差标记） */
    inSampleOverlap?: boolean;
    /** HL 10k 截断后有效覆盖天数 */
    effectiveDays?: number;
    /** HL 10k 截断导致的头部丢失天数 */
    truncatedHeadDays?: number;
    /** HL 10k 截断导致的尾部丢失天数 */
    truncatedTailDays?: number;
    /** 因无 K 线数据而被跳过的信号笔数 */
    skippedNoCandleSignals?: number;
    /** 是否使用真实历史资金费率 */
    usedRealFundingHistory?: boolean;
  };
  params: {
    initialCapitalUsdc: number;
    copyMode: 'fixed_amount' | 'proportional';
    fixedMarginUsdc: number;
    proportionalRatio: number;
    maxLeverage: number;
    stopLossPct: number;
    takeProfitPct: number | null;
    dailyMaxLossPct: number;
    delaySec: number;
    takerFeeBps: number;
    builderFeeBps: number;
    slippageBps: number;
    fundingRatePer8hBps: number;
  };
  summary: {
    initialCapitalUsdc: number;
    finalEquityUsdc: number;
    netPnlUsdc: number;
    returnPct: number;
    realizedPnlUsdc: number;
    unrealizedPnlUsdc: number;
    totalFeesUsdc: number;
    maxDrawdownPct: number;
    winRatePct: number;
    totalOperations: number;
    closedTrades: number;
    winningTrades: number;
    losingTrades: number;
    stopLossCount: number;
    takeProfitCount: number;
    liquidationCount: number;
    skippedCount: number;
  };
  decisionEffect: CopyBacktestDecisionEffect;
  whaleContributions: CopyBacktestKoiContribution[];
  coins: CopyBacktestCoinStat[];
  selectedCoin: string;
  candleInterval: CopyBacktestCandleInterval;
  candles: CopyBacktestCandle[];
  equityCurve: CopyBacktestEquityPoint[];
  baselineEquityCurve: CopyBacktestEquityPoint[];
  operations: CopyBacktestOperation[];
}

/* ============================================================================
 * Hyperliquid 公开只读 Info API（实时账户余额与永续持仓）
 * ============================================================================ */
export interface HlPositionView {
  coin: string;
  szi: string;
  entryPx: string | null;
  positionValue: string;
  unrealizedPnl: string;
  leverageValue: number | null;
  leverageType: string | null;
  liquidationPx: string | null;
}

export interface HlAccountStateView {
  address: string;
  perpAccountValue: string;
  withdrawable: string;
  totalMarginUsed: string;
  spotUsdc: string;
  positions: HlPositionView[];
  fetchedAt: string;
}

interface RawClearinghouseState {
  marginSummary?: {
    accountValue?: string;
    totalMarginUsed?: string;
  };
  withdrawable?: string;
  assetPositions?: Array<{
    position?: {
      coin?: string;
      szi?: string;
      entryPx?: string | null;
      positionValue?: string;
      unrealizedPnl?: string;
      liquidationPx?: string | null;
      leverage?: {
        type?: string;
        value?: number;
      };
    };
  }>;
}

interface RawSpotClearinghouseState {
  balances?: Array<{
    coin?: string;
    total?: string;
  }>;
}

async function postHlInfo<T>(network: NetworkMode, body: Record<string, unknown>): Promise<T> {
  const endpoint =
    network === 'mainnet'
      ? 'https://api.hyperliquid.xyz/info'
      : 'https://api.hyperliquid-testnet.xyz/info';

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        if ((res.status >= 500 || res.status === 429) && attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          continue;
        }
        throw new Error(`Hyperliquid Info 请求失败 (${res.status})`);
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Hyperliquid Info 请求失败');
}

/** 计算单个地址在 Hyperliquid 的 USDC 总余额（现货 + 永续权益） */
export function getHlTotalUsdc(state?: HlAccountStateView | null): number {
  if (!state) return 0;
  const spot = Number(state.spotUsdc);
  const perp = Number(state.perpAccountValue);
  return (Number.isFinite(spot) ? spot : 0) + (Number.isFinite(perp) ? perp : 0);
}

/** 批量查询地址在 HL 测试网/主网的实时永续余额、现货 USDC 与持仓 */
export async function fetchHlAccountStates(
  network: NetworkMode,
  addresses: string[],
): Promise<Record<string, HlAccountStateView>> {
  const unique = Array.from(new Set(addresses.map((a) => a.toLowerCase())));
  const entries = await Promise.all(
    unique.map(async (addr) => {
      try {
        const [perp, spot] = await Promise.all([
          postHlInfo<RawClearinghouseState>(network, { type: 'clearinghouseState', user: addr }),
          postHlInfo<RawSpotClearinghouseState>(network, { type: 'spotClearinghouseState', user: addr }),
        ]);

        const usdcBal = spot.balances?.find((b) => b.coin === 'USDC')?.total ?? '0';
        const positions: HlPositionView[] = (perp.assetPositions ?? [])
          .map((item) => item.position)
          .filter((p): p is NonNullable<typeof p> => Boolean(p && p.coin && Number(p.szi ?? 0) !== 0))
          .map((p) => ({
            coin: p.coin ?? '-',
            szi: p.szi ?? '0',
            entryPx: p.entryPx ?? null,
            positionValue: p.positionValue ?? '0',
            unrealizedPnl: p.unrealizedPnl ?? '0',
            leverageValue: p.leverage?.value ?? null,
            leverageType: p.leverage?.type ?? null,
            liquidationPx: p.liquidationPx ?? null,
          }));

        return [
          addr,
          {
            address: addr,
            perpAccountValue: perp.marginSummary?.accountValue ?? '0',
            withdrawable: perp.withdrawable ?? '0',
            totalMarginUsed: perp.marginSummary?.totalMarginUsed ?? '0',
            spotUsdc: usdcBal,
            positions,
            fetchedAt: new Date().toISOString(),
          } satisfies HlAccountStateView,
        ] as const;
      } catch {
        return [
          addr,
          {
            address: addr,
            perpAccountValue: '0',
            withdrawable: '0',
            totalMarginUsed: '0',
            spotUsdc: '0',
            positions: [],
            fetchedAt: new Date().toISOString(),
          } satisfies HlAccountStateView,
        ] as const;
      }
    }),
  );

  return Object.fromEntries(entries);
}
