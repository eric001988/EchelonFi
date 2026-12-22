import type {
  NetworkMode,
  OpenSlippageBand,
  ProtoNetworkMode,
  ProtoOpenSlippageBand,
} from "./index.js";

/**
 * app 命名空间全部请求严禁携带调用方主体标识，统一由网关 JWT 注入。
 */
export type ProtoCopyMode =
  "COPY_MODE_UNSPECIFIED" | "COPY_MODE_FIXED_AMOUNT" | "COPY_MODE_PROPORTIONAL";

export interface CreateSubscriptionRequest {
  readonly targetTraderAddress: string;
  readonly signalNetwork: NetworkMode | ProtoNetworkMode;
  readonly executionNetwork: NetworkMode | ProtoNetworkMode;
  readonly slippageBand:
    | Exclude<OpenSlippageBand, "reject">
    | Exclude<
        ProtoOpenSlippageBand,
        "OPEN_SLIPPAGE_BAND_REJECT" | "OPEN_SLIPPAGE_BAND_UNSPECIFIED"
      >;
  readonly maxOpenSlippageBps: number;
  readonly allocationUsd: string;
  readonly copyMode?: ProtoCopyMode;
  readonly fixedMarginUsdc?: string;
  readonly proportionalRatio?: string;
  readonly maxLeverage?: number;
  readonly maxSingleMarginRatio?: string;
  readonly antiKnifeFloorBps?: number;
  readonly stopLossPct?: string;
  readonly takeProfitPct?: string;
  readonly dailyMaxLossPct?: string;
  readonly decisionEnabled?: boolean;
  readonly idempotencyKey: string;
}

export interface SubscriptionSummary {
  readonly subscriptionId: string;
  readonly signalNetwork: NetworkMode;
  readonly executionNetwork: NetworkMode;
  readonly maxOpenSlippageBps: number;
  readonly active: boolean;
}

export interface IssueStreamTicketRequest {
  readonly topics: readonly string[];
}

export interface IssueStreamTicketResponse {
  readonly ticket: string;
  readonly expiresAtMs: number;
  readonly acceptedTopics: readonly string[];
}

export const APP_ACCOUNT_ROUTES = {
  getMyProfile: "/echelon.app.AccountService/GetMyProfile",
  ensureTradingAccounts: "/echelon.app.AccountService/EnsureTradingAccounts",
  listMyTransfers: "/echelon.app.AccountService/ListMyTransfers",
  requestInternalTransfer: "/echelon.app.AccountService/RequestInternalTransfer",
  submitWithdraw: "/echelon.app.AccountService/SubmitWithdraw",
  getAgentHealth: "/echelon.app.AccountService/GetAgentHealth",
  requestAgentRenewal: "/echelon.app.AccountService/RequestAgentRenewal",
} as const;

export const APP_COPY_ROUTES = {
  createSubscription: "/echelon.app.CopyService/CreateSubscription",
  listSubscriptions: "/echelon.app.CopyService/ListSubscriptions",
  updateSubscriptionRisk: "/echelon.app.CopyService/UpdateSubscriptionRisk",
  pauseSubscription: "/echelon.app.CopyService/PauseSubscription",
  stopSubscription: "/echelon.app.CopyService/StopSubscription",
  listSignals: "/echelon.app.CopyService/ListSignals",
  listOrders: "/echelon.app.CopyService/ListOrders",
  listExecutions: "/echelon.app.CopyService/ListExecutions",
  listPositionAllocations: "/echelon.app.CopyService/ListPositionAllocations",
} as const;

export const APP_BACKTEST_ROUTES = {
  createBacktestJob: "/echelon.app.BacktestService/CreateBacktestJob",
  getBacktestJob: "/echelon.app.BacktestService/GetBacktestJob",
  listBacktestJobs: "/echelon.app.BacktestService/ListBacktestJobs",
  pauseBacktestJob: "/echelon.app.BacktestService/PauseBacktestJob",
  resumeBacktestJob: "/echelon.app.BacktestService/ResumeBacktestJob",
  cancelBacktestJob: "/echelon.app.BacktestService/CancelBacktestJob",
  listBacktestOperations: "/echelon.app.BacktestService/ListBacktestOperations",
  watchBacktestJob: "/echelon.app.BacktestService/WatchBacktestJob",
} as const;

export const APP_RADAR_ROUTES = {
  listWatchedTraders: "/echelon.app.RadarAppService/ListWatchedTraders",
  getCandidateDetail: "/echelon.app.RadarAppService/GetCandidateDetail",
  toggleTraderWatchlist: "/echelon.app.RadarAppService/ToggleTraderWatchlist",
} as const;

export const APP_DECISION_ROUTES = {
  listMyDecisions: "/echelon.app.DecisionAppService/ListMyDecisions",
  getDecisionDetail: "/echelon.app.DecisionAppService/GetDecisionDetail",
  getMyDailyQuota: "/echelon.app.DecisionAppService/GetMyDailyQuota",
} as const;

export const APP_STREAM_TICKET_ROUTES = {
  issueStreamTicket: "/echelon.app.StreamTicketService/IssueStreamTicket",
  getMyTask: "/echelon.app.StreamTicketService/GetMyTask",
  watchMyEvents: "/echelon.app.StreamTicketService/WatchMyEvents",
} as const;

export const APP_ROUTES = {
  account: APP_ACCOUNT_ROUTES,
  copy: APP_COPY_ROUTES,
  backtest: APP_BACKTEST_ROUTES,
  radar: APP_RADAR_ROUTES,
  decision: APP_DECISION_ROUTES,
  streamTicket: APP_STREAM_TICKET_ROUTES,
} as const;

/**
 * 轻量 ConnectRPC 服务描述符元数据（与 echelon.app.* 契约保持一致，不含 admin/internal 符号）。
 */
export const APP_SERVICES = {
  account: {
    typeName: "echelon.app.AccountService",
    methods: {
      getMyProfile: { path: APP_ACCOUNT_ROUTES.getMyProfile, kind: "unary" },
      ensureTradingAccounts: { path: APP_ACCOUNT_ROUTES.ensureTradingAccounts, kind: "unary" },
      listMyTransfers: { path: APP_ACCOUNT_ROUTES.listMyTransfers, kind: "unary" },
      requestInternalTransfer: {
        path: APP_ACCOUNT_ROUTES.requestInternalTransfer,
        kind: "unary",
      },
      submitWithdraw: { path: APP_ACCOUNT_ROUTES.submitWithdraw, kind: "unary" },
      getAgentHealth: { path: APP_ACCOUNT_ROUTES.getAgentHealth, kind: "unary" },
      requestAgentRenewal: { path: APP_ACCOUNT_ROUTES.requestAgentRenewal, kind: "unary" },
    },
  },
  copy: {
    typeName: "echelon.app.CopyService",
    methods: {
      createSubscription: { path: APP_COPY_ROUTES.createSubscription, kind: "unary" },
      listSubscriptions: { path: APP_COPY_ROUTES.listSubscriptions, kind: "unary" },
      updateSubscriptionRisk: { path: APP_COPY_ROUTES.updateSubscriptionRisk, kind: "unary" },
      pauseSubscription: { path: APP_COPY_ROUTES.pauseSubscription, kind: "unary" },
      stopSubscription: { path: APP_COPY_ROUTES.stopSubscription, kind: "unary" },
      listSignals: { path: APP_COPY_ROUTES.listSignals, kind: "unary" },
      listOrders: { path: APP_COPY_ROUTES.listOrders, kind: "unary" },
      listExecutions: { path: APP_COPY_ROUTES.listExecutions, kind: "unary" },
      listPositionAllocations: { path: APP_COPY_ROUTES.listPositionAllocations, kind: "unary" },
    },
  },
  backtest: {
    typeName: "echelon.app.BacktestService",
    methods: {
      createBacktestJob: { path: APP_BACKTEST_ROUTES.createBacktestJob, kind: "unary" },
      getBacktestJob: { path: APP_BACKTEST_ROUTES.getBacktestJob, kind: "unary" },
      listBacktestJobs: { path: APP_BACKTEST_ROUTES.listBacktestJobs, kind: "unary" },
      pauseBacktestJob: { path: APP_BACKTEST_ROUTES.pauseBacktestJob, kind: "unary" },
      resumeBacktestJob: { path: APP_BACKTEST_ROUTES.resumeBacktestJob, kind: "unary" },
      cancelBacktestJob: { path: APP_BACKTEST_ROUTES.cancelBacktestJob, kind: "unary" },
      listBacktestOperations: {
        path: APP_BACKTEST_ROUTES.listBacktestOperations,
        kind: "unary",
      },
      watchBacktestJob: {
        path: APP_BACKTEST_ROUTES.watchBacktestJob,
        kind: "server_streaming",
      },
    },
  },
  radar: {
    typeName: "echelon.app.RadarAppService",
    methods: {
      listWatchedTraders: { path: APP_RADAR_ROUTES.listWatchedTraders, kind: "unary" },
      getCandidateDetail: { path: APP_RADAR_ROUTES.getCandidateDetail, kind: "unary" },
      toggleTraderWatchlist: { path: APP_RADAR_ROUTES.toggleTraderWatchlist, kind: "unary" },
    },
  },
  decision: {
    typeName: "echelon.app.DecisionAppService",
    methods: {
      listMyDecisions: { path: APP_DECISION_ROUTES.listMyDecisions, kind: "unary" },
      getDecisionDetail: { path: APP_DECISION_ROUTES.getDecisionDetail, kind: "unary" },
      getMyDailyQuota: { path: APP_DECISION_ROUTES.getMyDailyQuota, kind: "unary" },
    },
  },
  streamTicket: {
    typeName: "echelon.app.StreamTicketService",
    methods: {
      issueStreamTicket: { path: APP_STREAM_TICKET_ROUTES.issueStreamTicket, kind: "unary" },
      getMyTask: { path: APP_STREAM_TICKET_ROUTES.getMyTask, kind: "unary" },
      watchMyEvents: {
        path: APP_STREAM_TICKET_ROUTES.watchMyEvents,
        kind: "server_streaming",
      },
    },
  },
} as const;

export {
  type CreateEchelonTransportOptions,
  createEchelonAuthInterceptor,
  createEchelonTransport,
  describeConnectCode,
  EchelonApiError,
  toEchelonApiError,
} from "./transport.js";
