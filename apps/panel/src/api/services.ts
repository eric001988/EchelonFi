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
  type MarketSnapshotDto,
  type MarketSnapshotListResponse,
  type NetworkMode,
  type OrderDto,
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

/** 7 个微服务的 Vite 代理前缀与端口元数据 */
export const MICROSERVICES = [
  { key: 'ingest', label: '数据接入 (Ingest)', prefix: '/api/ingest', port: SERVICE_PORTS.ingest },
  { key: 'account', label: '账户资金 (Account)', prefix: '/api/account', port: SERVICE_PORTS.account },
  { key: 'radar', label: '鲸鱼雷达 (Whale Radar)', prefix: '/api/radar', port: SERVICE_PORTS.whaleRadar },
  { key: 'intel', label: '市场情报 (Intel)', prefix: '/api/intel', port: SERVICE_PORTS.intel },
  { key: 'decision', label: '双层决策 (Decision)', prefix: '/api/decision', port: SERVICE_PORTS.decision },
  { key: 'engine', label: '跟单引擎 (Copy Engine)', prefix: '/api/engine', port: SERVICE_PORTS.copyEngine },
  { key: 'research', label: 'AI 量化研究 (AI Research)', prefix: '/api/research', port: SERVICE_PORTS.aiResearch },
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
    apiRequest<{ synced?: number; updated?: number; total?: number }>(
      '/api/radar',
      '/v1/whales/sync-leaderboard',
      { method: 'POST', body: {} },
    ),

  listWhales: async (query: Partial<WhaleListQuery> = {}): Promise<WhaleListResponse> => {
    const raw = await apiRequest<unknown>('/api/radar', '/v1/whales', {
      query: {
        limit: query.limit ?? 100,
        offset: query.offset ?? 0,
        status: query.status,
        tier: query.tier,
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
};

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

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Hyperliquid Info 请求失败 (${res.status})`);
  }
  return (await res.json()) as T;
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
