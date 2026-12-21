import type { NetworkMode, OpenSlippageBand } from "./index.js";

/**
 * app 命名空间全部请求严禁携带调用方主体标识，统一由网关 JWT 注入。
 */
export interface CreateSubscriptionRequest {
  readonly targetTraderAddress?: string;
  readonly signalNetwork: NetworkMode;
  readonly executionNetwork: NetworkMode;
  readonly slippageBand?: Exclude<OpenSlippageBand, "reject">;
  readonly maxOpenSlippageBps: number;
  readonly allocationUsd?: string;
  readonly maxSingleMarginRatio?: string;
  readonly idempotencyKey?: string;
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
