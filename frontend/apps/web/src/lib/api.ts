import {
  APP_ACCOUNT_ROUTES,
  APP_BACKTEST_ROUTES,
  APP_COPY_ROUTES,
  APP_DECISION_ROUTES,
  APP_RADAR_ROUTES,
  APP_STREAM_TICKET_ROUTES,
} from "@echelonfi/proto-client/app";
import {
  PUBLIC_AUTH_ROUTES,
  PUBLIC_INTEL_ROUTES,
  PUBLIC_RADAR_ROUTES,
} from "@echelonfi/proto-client/public";
import type {
  ActiveCopySubscription,
  BacktestJobView,
  BacktestRunStatus,
  BacktestStartParams,
  BacktestTradeRecord,
  CopyOperationRecord,
  CopySizingMode,
  DecisionDetailRecord,
  FundingAccountState,
  IntelEventRecord,
  MacroIndexItem,
  SystemBannerState,
  WalletSession,
  WhaleCandidate,
} from "../types/terminal.js";
import {
  createIdempotencyKey,
  isFullEthAddress,
  mapIntelCategory,
  mapIntelSeverity,
  mapIntelTitle,
  parseNullableNumber,
  parseTraderStyle,
  protoBandToLocal,
} from "./format.js";
import { networkToProtoEnum } from "./hlInfo.js";

const DEFAULT_TIMEOUT_MS = 6000;

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/+$/, "");

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export class GatewayError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
  }
}

export async function callRpc<TReq extends object, TRes>(
  route: string,
  body: TReq,
  accessToken?: string,
): Promise<TRes> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    const res = await fetch(`${API_BASE_URL}${route}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      if (res.status === 401 && accessToken && unauthorizedHandler) {
        unauthorizedHandler();
      }
      throw new GatewayError(errText || `RPC ${route} 失败 (${res.status})`, res.status);
    }

    return (await res.json()) as TRes;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function checkGatewayHealth(): Promise<boolean> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(`${API_BASE_URL}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function fetchSystemBanner(): Promise<SystemBannerState> {
  const resp = await callRpc<
    Record<string, never>,
    {
      statusLevel?: string;
      message?: string;
      defaultSignalNetwork?: string;
      defaultExecutionNetwork?: string;
      updatedAtMs?: string | number;
    }
  >(PUBLIC_RADAR_ROUTES.getSystemBanner, {});

  return {
    statusLevel: resp.statusLevel ?? "normal",
    message: resp.message ?? "",
    defaultSignalNetwork: resp.defaultSignalNetwork ?? "NETWORK_MODE_MAINNET",
    defaultExecutionNetwork: resp.defaultExecutionNetwork ?? "NETWORK_MODE_TESTNET",
    updatedAtMs: Number(resp.updatedAtMs ?? 0),
  };
}

export async function issueSiweNonce(
  walletAddress: string,
  chainId = 42161,
): Promise<{
  nonce: string;
  message: string;
  expiresAtMs: number;
}> {
  const domain = window.location.host;
  if (!domain) {
    throw new GatewayError("无法读取当前页面域名以发起 SIWE 登录");
  }
  const resp = await callRpc<
    { walletAddress: string; domain: string; chainId: number },
    { nonce?: string; message?: string; expiresAtMs?: string | number }
  >(PUBLIC_AUTH_ROUTES.issueSiweNonce, {
    walletAddress,
    domain,
    chainId,
  });

  if (!resp.nonce || !resp.message) {
    throw new GatewayError("网关未返回有效 SIWE 挑战消息");
  }
  return {
    nonce: resp.nonce,
    message: resp.message,
    expiresAtMs: Number(resp.expiresAtMs ?? Date.now() + 300_000),
  };
}

export async function verifySiweSignature(
  message: string,
  signature: string,
  chainId?: number,
): Promise<WalletSession> {
  const resp = await callRpc<
    { message: string; signature: string },
    {
      accessToken?: string;
      refreshToken?: string;
      walletAddress?: string;
      subjectId?: string;
      expiresAtMs?: string | number;
    }
  >(PUBLIC_AUTH_ROUTES.verifySiwe, { message, signature });

  if (!resp.accessToken || !resp.walletAddress) {
    throw new GatewayError("SIWE 验签未返回会话令牌");
  }
  return {
    accessToken: resp.accessToken,
    refreshToken: resp.refreshToken || undefined,
    walletAddress: resp.walletAddress,
    subjectId: resp.subjectId,
    chainId,
    expiresAtMs: Number(resp.expiresAtMs ?? Date.now() + 900_000),
    mode: "live",
  };
}

export async function refreshAuthSession(refreshToken?: string): Promise<{
  accessToken: string;
  expiresAtMs: number;
}> {
  const resp = await callRpc<
    { refreshToken?: string },
    { accessToken?: string; expiresAtMs?: string | number }
  >(PUBLIC_AUTH_ROUTES.refreshSession, refreshToken ? { refreshToken } : {});
  if (!resp.accessToken) {
    throw new GatewayError("会话续期未返回新令牌", 401);
  }
  return {
    accessToken: resp.accessToken,
    expiresAtMs: Number(resp.expiresAtMs ?? Date.now() + 900_000),
  };
}

export async function logoutSession(accessToken?: string): Promise<void> {
  await callRpc(PUBLIC_AUTH_ROUTES.logout, { revokeAll: false }, accessToken);
}

interface RawLeaderboardEntry {
  maskedAddress?: string;
  tier?: string;
  copyabilityScore?: string;
  returnRatio?: string;
  maxDrawdownRatio?: string;
  styleTags?: string[];
  rulesetHash?: string;
  sampleTrades?: string | number;
  trades7d?: string | number;
  winRate?: string | number;
  profitFactor?: string | number;
  activeCoins?: string[];
  status?: string;
  antiCheatPassed?: boolean;
}

export interface LeaderboardResult {
  readonly entries: readonly WhaleCandidate[];
  readonly observedAtMs: number;
  readonly activeRulesetHash: string;
}

export async function fetchPublicLeaderboard(
  signalNetwork = "NETWORK_MODE_MAINNET",
): Promise<LeaderboardResult> {
  const resp = await callRpc<
    { signalNetwork: string; pagination: { pageSize: number } },
    {
      entries?: RawLeaderboardEntry[];
      observedAtMs?: string | number;
      activeRulesetHash?: string;
    }
  >(PUBLIC_RADAR_ROUTES.listLeaderboard, {
    signalNetwork,
    pagination: { pageSize: 50 },
  });

  const entries = (resp.entries ?? []).map((entry, idx): WhaleCandidate => {
    const address = entry.maskedAddress ?? `masked-${idx}`;
    const sampleTrades = parseNullableNumber(entry.sampleTrades);
    const trades7d = parseNullableNumber(entry.trades7d);
    const tradesPerDay = trades7d !== null ? Number((trades7d / 7).toFixed(1)) : null;
    const tierRaw = (entry.tier ?? "B").toUpperCase();
    const tier: "S" | "A" | "B" = tierRaw === "S" ? "S" : tierRaw === "A" ? "A" : "B";
    const statusRaw = (entry.status ?? "active").toLowerCase();
    const status: "active" | "eliminated" | "paused" =
      statusRaw === "eliminated" ? "eliminated" : statusRaw === "paused" ? "paused" : "active";

    return {
      address,
      isMaskedAddress: !isFullEthAddress(address),
      tier,
      style: parseTraderStyle(entry.styleTags),
      trades7d,
      tradesPerDay,
      winRate: parseNullableNumber(entry.winRate),
      sampleTrades,
      profitFactor: entry.profitFactor ?? null,
      returnRatio: parseNullableNumber(entry.returnRatio),
      maxDrawdownRatio: parseNullableNumber(entry.maxDrawdownRatio),
      copyabilityScore: parseNullableNumber(entry.copyabilityScore),
      activeCoins: Array.isArray(entry.activeCoins) ? entry.activeCoins : [],
      status,
      antiCheatPassed: entry.antiCheatPassed !== false,
      rulesetHash: entry.rulesetHash ?? resp.activeRulesetHash ?? "",
    };
  });

  return {
    entries,
    observedAtMs: Number(resp.observedAtMs ?? 0),
    activeRulesetHash: resp.activeRulesetHash ?? "",
  };
}

export async function fetchWatchedTraders(
  accessToken: string,
  signalNetwork = "NETWORK_MODE_MAINNET",
): Promise<readonly WhaleCandidate[]> {
  const resp = await callRpc<
    { signalNetwork: string; watchedOnly: boolean; pagination: { pageSize: number } },
    {
      candidates?: Array<{
        traderAddress?: string;
        tier?: string;
        copyabilityScore?: string;
        returnRatio?: string;
        maxDrawdownRatio?: string;
        winRate?: string;
        profitFactor?: string;
        styleTags?: string[];
        antiCheatPassed?: boolean;
        rulesetHash?: string;
      }>;
    }
  >(
    APP_RADAR_ROUTES.listWatchedTraders,
    {
      signalNetwork,
      watchedOnly: false,
      pagination: { pageSize: 50 },
    },
    accessToken,
  );

  return (resp.candidates ?? []).map((item): WhaleCandidate => {
    const address = item.traderAddress ?? "";
    const tierRaw = (item.tier ?? "B").toUpperCase();
    const tier: "S" | "A" | "B" = tierRaw === "S" ? "S" : tierRaw === "A" ? "A" : "B";
    return {
      address,
      isMaskedAddress: !isFullEthAddress(address),
      tier,
      style: parseTraderStyle(item.styleTags),
      trades7d: null,
      tradesPerDay: null,
      winRate: parseNullableNumber(item.winRate),
      sampleTrades: null,
      profitFactor: item.profitFactor ?? null,
      returnRatio: parseNullableNumber(item.returnRatio),
      maxDrawdownRatio: parseNullableNumber(item.maxDrawdownRatio),
      copyabilityScore: parseNullableNumber(item.copyabilityScore),
      activeCoins: [],
      status: item.antiCheatPassed === false ? "eliminated" : "active",
      antiCheatPassed: item.antiCheatPassed !== false,
      rulesetHash: item.rulesetHash ?? "",
    };
  });
}

export async function fetchMyProfile(accessToken: string): Promise<{
  walletAddress: string;
  fundingAddress: string;
  accounts: readonly FundingAccountState[];
  fundingAccount: FundingAccountState;
  primaryCopyAccount: FundingAccountState | null;
  defaultMaxOpenSlippageBps?: number;
}> {
  const resp = await callRpc<
    Record<string, never>,
    {
      walletAddress?: string;
      fundingAddress?: string;
      defaultMaxOpenSlippageBps?: number;
      accounts?: Array<{
        accountId?: string;
        role?: string;
        address?: string;
        executionNetwork?: string;
        availableUsdc?: string;
        marginUsedUsdc?: string;
        status?: string;
      }>;
    }
  >(APP_ACCOUNT_ROUTES.getMyProfile, {}, accessToken);

  const accounts: FundingAccountState[] = (resp.accounts ?? []).map((acc) => {
    const role: FundingAccountState["role"] =
      acc.role === "primary_copy"
        ? "primary_copy"
        : acc.role === "copy_isolated"
          ? "copy_isolated"
          : "funding";
    return {
      accountId: acc.accountId ?? "",
      role,
      address: acc.address ?? "",
      executionNetwork: acc.executionNetwork || undefined,
      availableUsdc: Number(acc.availableUsdc ?? 0),
      marginUsedUsdc: Number(acc.marginUsedUsdc ?? 0),
      provisioned: Boolean(acc.accountId),
    };
  });

  const fundingRaw = accounts.find((acc) => acc.role === "funding") ?? accounts[0];
  const primaryCopyRaw = accounts.find((acc) => acc.role === "primary_copy") ?? null;

  return {
    walletAddress: resp.walletAddress ?? "",
    fundingAddress: resp.fundingAddress ?? "",
    accounts,
    fundingAccount: {
      accountId: fundingRaw?.accountId ?? "",
      role: "funding",
      address: fundingRaw?.address ?? resp.fundingAddress ?? "",
      executionNetwork: fundingRaw?.executionNetwork,
      availableUsdc: fundingRaw?.availableUsdc ?? 0,
      marginUsedUsdc: fundingRaw?.marginUsedUsdc ?? 0,
      provisioned: Boolean(fundingRaw?.accountId),
    },
    primaryCopyAccount: primaryCopyRaw,
    defaultMaxOpenSlippageBps: resp.defaultMaxOpenSlippageBps,
  };
}

export async function ensureTradingAccounts(
  accessToken: string,
  executionNetwork = "NETWORK_MODE_TESTNET",
): Promise<{
  fundingAccount: FundingAccountState;
  primaryCopyAccount: FundingAccountState | null;
}> {
  const resp = await callRpc<
    { executionNetwork: string; idempotencyKey: string },
    {
      fundingAccount?: {
        accountId?: string;
        address?: string;
        availableUsdc?: string;
        marginUsedUsdc?: string;
      };
      primaryCopyAccount?: {
        accountId?: string;
        address?: string;
        availableUsdc?: string;
        marginUsedUsdc?: string;
      };
      agentAddress?: string;
      agentValidUntilMs?: string | number;
    }
  >(
    APP_ACCOUNT_ROUTES.ensureTradingAccounts,
    {
      executionNetwork,
      idempotencyKey: createIdempotencyKey("ensure-acct"),
    },
    accessToken,
  );

  const agentValidUntilMs = Number(resp.agentValidUntilMs ?? 0) || undefined;

  return {
    fundingAccount: {
      accountId: resp.fundingAccount?.accountId ?? "",
      role: "funding",
      address: resp.fundingAccount?.address ?? "",
      availableUsdc: Number(resp.fundingAccount?.availableUsdc ?? 0),
      marginUsedUsdc: Number(resp.fundingAccount?.marginUsedUsdc ?? 0),
      agentAddress: resp.agentAddress || undefined,
      agentValidUntilMs,
      provisioned: Boolean(resp.fundingAccount?.accountId),
    },
    primaryCopyAccount: resp.primaryCopyAccount?.accountId
      ? {
          accountId: resp.primaryCopyAccount.accountId,
          role: "primary_copy",
          address: resp.primaryCopyAccount.address ?? "",
          availableUsdc: Number(resp.primaryCopyAccount.availableUsdc ?? 0),
          marginUsedUsdc: Number(resp.primaryCopyAccount.marginUsedUsdc ?? 0),
          agentAddress: resp.agentAddress || undefined,
          agentValidUntilMs,
          provisioned: true,
        }
      : null,
  };
}

export async function fetchAgentHealth(
  accessToken: string,
  accountId: string,
  executionNetwork = "NETWORK_MODE_TESTNET",
): Promise<{
  agentAddress: string;
  status: string;
  renewState: string;
  validUntilMs: number;
  remainingSeconds: number;
}> {
  const resp = await callRpc<
    { accountId: string; executionNetwork: string },
    {
      agentAddress?: string;
      status?: string;
      renewState?: string;
      validUntilMs?: string | number;
      remainingSeconds?: string | number;
    }
  >(APP_ACCOUNT_ROUTES.getAgentHealth, { accountId, executionNetwork }, accessToken);

  return {
    agentAddress: resp.agentAddress ?? "",
    status: resp.status ?? "unknown",
    renewState: resp.renewState ?? "idle",
    validUntilMs: Number(resp.validUntilMs ?? 0),
    remainingSeconds: Number(resp.remainingSeconds ?? 0),
  };
}

export async function requestAgentRenewal(
  accessToken: string,
  accountId: string,
  executionNetwork = "NETWORK_MODE_MAINNET",
): Promise<{ accountId: string; renewState: string }> {
  const resp = await callRpc<
    { accountId: string; executionNetwork: string; idempotencyKey: string },
    { accountId?: string; renewState?: string }
  >(
    APP_ACCOUNT_ROUTES.requestAgentRenewal,
    { accountId, executionNetwork, idempotencyKey: createIdempotencyKey("agt-rot") },
    accessToken,
  );
  return {
    accountId: resp.accountId ?? accountId,
    renewState: resp.renewState ?? "pending_user_signature",
  };
}

function slippageBpsToEnum(bps: 50 | 100 | 150): string {
  if (bps === 50) return "OPEN_SLIPPAGE_BAND_NORMAL";
  if (bps === 100) return "OPEN_SLIPPAGE_BAND_WIDE";
  return "OPEN_SLIPPAGE_BAND_EXTENDED";
}

function mapSubscriptionStatus(raw: string | undefined): "active" | "paused" | "stopped" {
  const up = (raw ?? "").toUpperCase();
  if (up === "SUBSCRIPTION_STATUS_ACTIVE") return "active";
  if (up === "SUBSCRIPTION_STATUS_PAUSED" || up === "SUBSCRIPTION_STATUS_PAUSING") return "paused";
  return "stopped";
}

export async function fetchMySubscriptions(
  accessToken: string,
): Promise<readonly ActiveCopySubscription[]> {
  const resp = await callRpc<
    { pagination: { pageSize: number } },
    {
      subscriptions?: Array<{
        subscriptionId?: string;
        targetTraderAddress?: string;
        signalNetwork?: string;
        executionNetwork?: string;
        copyMode?: string;
        allocationUsd?: string;
        fixedMarginUsdc?: string;
        proportionalRatio?: string;
        maxLeverage?: number;
        maxOpenSlippageBps?: number;
        stopLossPct?: string;
        decisionEnabled?: boolean;
        status?: string;
        createdAtMs?: string | number;
      }>;
    }
  >(APP_COPY_ROUTES.listSubscriptions, { pagination: { pageSize: 20 } }, accessToken);

  return (resp.subscriptions ?? []).map((sub) => {
    const bpsRaw = Number(sub.maxOpenSlippageBps ?? 50);
    const maxOpenSlippageBps: 50 | 100 | 150 = bpsRaw >= 150 ? 150 : bpsRaw >= 100 ? 100 : 50;
    const sizingMode: CopySizingMode =
      sub.copyMode === "COPY_MODE_FIXED_AMOUNT" ? "fixed_margin" : "proportional";

    return {
      subscriptionId: sub.subscriptionId ?? "",
      targetTraderAddress: sub.targetTraderAddress ?? "",
      signalNetwork: sub.signalNetwork,
      executionNetwork: sub.executionNetwork,
      allocationUsd: Number(sub.allocationUsd ?? 0) || undefined,
      sizingMode,
      fixedMarginUsdc: Number(sub.fixedMarginUsdc ?? 0) || undefined,
      proportionalRatio: Number(sub.proportionalRatio ?? 0) || undefined,
      decisionEnabled: Boolean(sub.decisionEnabled),
      riskPreference: "balanced",
      maxOpenSlippageBps,
      maxLeverage: Number(sub.maxLeverage ?? 5),
      stopLossPct: Number(sub.stopLossPct ?? 0) * 100,
      status: mapSubscriptionStatus(sub.status),
      createdAtMs: Number(sub.createdAtMs ?? 0),
    };
  });
}

export async function fetchMyOrders(accessToken: string): Promise<readonly CopyOperationRecord[]> {
  const resp = await callRpc<
    { pagination: { pageSize: number } },
    {
      orders?: Array<{
        orderId?: string;
        subscriptionId?: string;
        accountAddr?: string;
        coin?: string;
        leg?: string;
        side?: string;
        effectiveSlippageBps?: number;
        avgFillPx?: string;
        limitPx?: string;
        filledSz?: string;
        requestedSz?: string;
        status?: string;
        decisionId?: string;
        createdAtMs?: string | number;
      }>;
    }
  >(APP_COPY_ROUTES.listOrders, { pagination: { pageSize: 50 } }, accessToken);

  return (resp.orders ?? []).map((ord, idx): CopyOperationRecord => {
    const price = Number(ord.avgFillPx || ord.limitPx || 0);
    const size = Number(ord.filledSz || ord.requestedSz || 0);
    const statusUp = (ord.status ?? "").toUpperCase();
    const status: CopyOperationRecord["status"] =
      statusUp === "ORDER_STATUS_FILLED" || statusUp === "ORDER_STATUS_PARTIAL"
        ? "filled"
        : statusUp === "ORDER_STATUS_REJECTED" || statusUp === "ORDER_STATUS_CANCELED"
          ? "rejected"
          : statusUp === "ORDER_STATUS_EXPIRED_SAFE"
            ? "skipped"
            : "pending";
    const legRaw = (ord.leg ?? "OPEN").toUpperCase();
    const leg: CopyOperationRecord["leg"] =
      legRaw === "CLOSE" ? "CLOSE" : legRaw === "REDUCE" ? "REDUCE" : "OPEN";

    return {
      id: ord.orderId ?? `ord-${idx}`,
      subscriptionId: ord.subscriptionId ?? "",
      traderAddress: ord.accountAddr ?? "",
      coin: ord.coin ?? "--",
      side: (ord.side ?? "").toUpperCase().includes("SELL") ? "SELL" : "BUY",
      leg,
      price,
      size,
      notionalUsd: price * size,
      realizedPnlUsd: 0,
      slippageBps: Number(ord.effectiveSlippageBps ?? 0),
      status,
      executedAtMs: Number(ord.createdAtMs ?? 0),
      decisionId: ord.decisionId || undefined,
    };
  });
}

export async function createCopySubscription(
  accessToken: string,
  input: Omit<ActiveCopySubscription, "subscriptionId" | "status" | "createdAtMs">,
  defaults: {
    signalNetwork?: string;
    executionNetwork?: string;
  } = {},
): Promise<{ subscriptionId: string }> {
  if (!isFullEthAddress(input.targetTraderAddress)) {
    throw new GatewayError("目标地址为脱敏格式，请先登录获取完整 40 位钱包地址后再启动跟单");
  }
  const allocation = Number(input.allocationUsd ?? 0);
  if (!Number.isFinite(allocation) || allocation <= 0) {
    throw new GatewayError("请填写大于 0 的跟单分配额度 (USDC)");
  }

  const resp = await callRpc<
    Record<string, unknown>,
    { subscription?: { subscriptionId?: string } }
  >(
    APP_COPY_ROUTES.createSubscription,
    {
      targetTraderAddress: input.targetTraderAddress.trim(),
      signalNetwork: defaults.signalNetwork ?? input.signalNetwork ?? "NETWORK_MODE_MAINNET",
      executionNetwork:
        defaults.executionNetwork ?? input.executionNetwork ?? "NETWORK_MODE_TESTNET",
      slippageBand: slippageBpsToEnum(input.maxOpenSlippageBps),
      maxOpenSlippageBps: input.maxOpenSlippageBps,
      allocationUsd: String(allocation),
      copyMode:
        input.sizingMode === "proportional" ? "COPY_MODE_PROPORTIONAL" : "COPY_MODE_FIXED_AMOUNT",
      fixedMarginUsdc:
        input.sizingMode === "fixed_margin" ? String(input.fixedMarginUsdc ?? 100) : "",
      proportionalRatio:
        input.sizingMode === "proportional" ? String(input.proportionalRatio ?? 1) : "",
      maxLeverage: input.maxLeverage,
      stopLossPct: String(input.stopLossPct / 100),
      decisionEnabled: input.decisionEnabled,
      idempotencyKey: createIdempotencyKey("copy-sub"),
    },
    accessToken,
  );

  if (!resp.subscription?.subscriptionId) {
    throw new GatewayError("创建跟单订阅未返回 subscriptionId");
  }
  return { subscriptionId: resp.subscription.subscriptionId };
}

export async function pauseCopySubscription(
  accessToken: string,
  subscriptionId: string,
): Promise<void> {
  await callRpc(
    APP_COPY_ROUTES.pauseSubscription,
    {
      subscriptionId,
      idempotencyKey: createIdempotencyKey("copy-pause"),
    },
    accessToken,
  );
}

export async function stopCopySubscription(
  accessToken: string,
  subscriptionId: string,
  closeOpenPositions = true,
): Promise<void> {
  await callRpc(
    APP_COPY_ROUTES.stopSubscription,
    {
      subscriptionId,
      closeOpenPositions,
      idempotencyKey: createIdempotencyKey("copy-stop"),
    },
    accessToken,
  );
}

function mapBacktestStatus(raw: string | undefined): BacktestRunStatus {
  switch ((raw ?? "").toUpperCase()) {
    case "BACKTEST_JOB_STATUS_RUNNING":
    case "BACKTEST_JOB_STATUS_CREATED":
      return "running";
    case "BACKTEST_JOB_STATUS_PAUSED":
      return "paused";
    case "BACKTEST_JOB_STATUS_COMPLETED":
      return "completed";
    case "BACKTEST_JOB_STATUS_CANCELLED":
      return "cancelled";
    case "BACKTEST_JOB_STATUS_FAILED":
      return "failed";
    default:
      return "idle";
  }
}

export async function createBacktestJob(
  accessToken: string,
  params: BacktestStartParams & { name: string; startMs: number; endMs: number },
): Promise<{ jobId: string }> {
  const validWhales = params.traders
    .map((addr) => addr.trim().toLowerCase())
    .filter((addr) => isFullEthAddress(addr));
  if (validWhales.length === 0) {
    throw new GatewayError("远端回测需要至少 1 个完整 40 位 hex 锦鲤地址（请先登录加载真实列表）");
  }
  if (
    !Number.isFinite(params.startMs) ||
    !Number.isFinite(params.endMs) ||
    params.endMs <= params.startMs
  ) {
    throw new GatewayError("回测时间区间无效，结束时间必须晚于起始时间");
  }

  const slippageBps: 50 | 100 | 150 = params.slippageBps ?? 50;
  const sizingMode = params.sizingMode ?? "fixed_margin";
  const networkEnum = networkToProtoEnum(params.network ?? "mainnet");

  const jobConfig: Record<string, unknown> = {
    whale_addresses: validWhales,
    candle_interval: "1h",
    initial_equity_usdc: String(params.initialEquityUsd),
    leverage: String(params.leverage ?? 5),
    sizing_mode: sizingMode,
    risk_preference: params.riskPreference ?? "balanced",
    user_max_slippage_bps: slippageBps,
    stop_loss_pct: String((params.stopLossPct ?? 6) / 100),
    use_model: params.decisionEnabled,
  };
  if (sizingMode === "fixed_margin") {
    jobConfig.fixed_margin_usdc = String(
      params.fixedMarginUsdc ?? Math.max(50, Math.round(params.initialEquityUsd * 0.05)),
    );
  } else {
    jobConfig.scale_factor = String(params.proportionalRatio ?? 1);
  }

  const resp = await callRpc<Record<string, unknown>, { job?: { jobId?: string } }>(
    APP_BACKTEST_ROUTES.createBacktestJob,
    {
      name: params.name,
      network: networkEnum,
      datasetSplit: params.datasetSplit ?? "validation",
      timeRange: {
        startMs: params.startMs,
        endMs: params.endMs,
      },
      initialEquityUsdc: String(params.initialEquityUsd),
      slippageBand: slippageBpsToEnum(slippageBps),
      maxOpenSlippageBps: slippageBps,
      configSnapshotJson: JSON.stringify(jobConfig),
      idempotencyKey: createIdempotencyKey("bt-create"),
    },
    accessToken,
  );
  if (!resp.job?.jobId) {
    throw new GatewayError("创建回测任务未返回 jobId");
  }
  return { jobId: resp.job.jobId };
}

export async function getBacktestJob(accessToken: string, jobId: string): Promise<BacktestJobView> {
  const resp = await callRpc<
    { jobId: string },
    {
      job?: {
        jobId?: string;
        name?: string;
        status?: string;
        progressPct?: string;
        processedEvents?: string | number;
        totalEventsEst?: string | number;
        summaryMetricsJson?: string;
        errorMessage?: string;
        createdAtMs?: string | number;
        updatedAtMs?: string | number;
      };
    }
  >(APP_BACKTEST_ROUTES.getBacktestJob, { jobId }, accessToken);

  const job = resp.job;
  if (!job?.jobId) {
    throw new GatewayError("未查询到回测任务详情", 404);
  }

  return {
    jobId: job.jobId,
    name: job.name ?? job.jobId,
    status: mapBacktestStatus(job.status),
    progressPct: Math.min(100, Math.max(0, Number(job.progressPct ?? 0))),
    processedEvents: Number(job.processedEvents ?? 0),
    totalEventsEst: Number(job.totalEventsEst ?? 0),
    summaryMetricsJson: job.summaryMetricsJson ?? "",
    errorMessage: job.errorMessage ?? "",
    createdAtMs: Number(job.createdAtMs ?? 0),
    updatedAtMs: Number(job.updatedAtMs ?? 0),
  };
}

export async function listBacktestOperations(
  accessToken: string,
  jobId: string,
  initialEquityUsd: number,
): Promise<readonly BacktestTradeRecord[]> {
  const resp = await callRpc<
    { jobId: string; pagination: { pageSize: number } },
    {
      operations?: Array<{
        seq?: string | number;
        eventType?: string;
        coin?: string;
        action?: string;
        px?: string;
        sz?: string;
        realizedPnlUsdc?: string;
        feeUsdc?: string;
        effectiveSlippageBps?: number;
        payloadJson?: string;
        createdAtMs?: string | number;
      }>;
    }
  >(
    APP_BACKTEST_ROUTES.listBacktestOperations,
    { jobId, pagination: { pageSize: 100 } },
    accessToken,
  );

  let blindEq = initialEquityUsd;
  let modelEq = initialEquityUsd;

  return (resp.operations ?? []).map((op, idx): BacktestTradeRecord => {
    let payload: Record<string, unknown> = {};
    if (op.payloadJson) {
      try {
        payload = JSON.parse(op.payloadJson) as Record<string, unknown>;
      } catch {
        payload = {};
      }
    }

    const actionRaw = (op.action ?? String(payload.action ?? "follow")).toLowerCase();
    const action: "follow" | "skip" = actionRaw.includes("skip") ? "skip" : "follow";
    const pnl = Number(op.realizedPnlUsdc ?? payload.realized_pnl_usdc ?? 0);
    const blindDelta = Number(payload.blind_pnl_usdc ?? pnl);
    const modelDelta = action === "skip" ? 0 : Number(payload.model_pnl_usdc ?? pnl);

    blindEq = Number(payload.equity_blind_usdc ?? blindEq + blindDelta);
    modelEq = Number(payload.equity_model_usdc ?? modelEq + modelDelta);

    const createdAtMs = Number(op.createdAtMs ?? 0);
    const side: "BUY" | "SELL" = String(payload.side ?? op.eventType ?? "")
      .toUpperCase()
      .includes("SELL")
      ? "SELL"
      : "BUY";
    const rawResp =
      typeof payload.raw_response === "string"
        ? payload.raw_response
        : payload.raw_response
          ? JSON.stringify(payload.raw_response, null, 2)
          : op.payloadJson || "{}";

    const band = protoBandToLocal(String(payload.slippage_band ?? ""));
    const signalId = String(payload.signal_id ?? `bt-sig-${op.seq ?? idx}`);
    const resolvedDecisionId = String(payload.decision_id ?? `bt:${jobId}:${signalId}`);
    const decision: DecisionDetailRecord = {
      decisionId: resolvedDecisionId,
      signalId,
      coin: op.coin ?? String(payload.coin ?? "--"),
      side,
      action,
      slippageBand: action === "skip" ? "reject" : band,
      maxOpenSlippageBps: Number(op.effectiveSlippageBps ?? payload.max_open_slippage_bps ?? 0),
      cacheHit: Boolean(payload.cache_hit),
      latencyMs: parseNullableNumber(payload.latency_ms),
      degradedToRuleLayer: Boolean(payload.degraded_to_rule_layer),
      modelName: String(payload.model_name ?? "gemini-decision-2"),
      promptText: String(payload.prompt_text ?? ""),
      responseJson: rawResp,
      decidedAtMs: createdAtMs,
    };

    return {
      seq: Number(op.seq ?? idx + 1),
      tradeId: `${jobId}-${op.seq ?? idx}`,
      traderAddress: String(payload.whale_address ?? payload.trader_address ?? ""),
      coin: op.coin ?? "--",
      side,
      action,
      price: Number(op.px ?? 0),
      size: Number(op.sz ?? 0),
      pnlWithoutModelUsd: blindDelta,
      pnlWithModelUsd: modelDelta,
      equityBlindUsd: blindEq,
      equityModelUsd: modelEq,
      slippageBps: Number(op.effectiveSlippageBps ?? 0),
      executedAtMs: createdAtMs,
      timestampSec: Math.floor(createdAtMs / 1000),
      decision,
    };
  });
}

export async function controlBacktestJob(
  accessToken: string,
  jobId: string,
  action: "pause" | "resume" | "cancel",
): Promise<void> {
  const route =
    action === "pause"
      ? APP_BACKTEST_ROUTES.pauseBacktestJob
      : action === "resume"
        ? APP_BACKTEST_ROUTES.resumeBacktestJob
        : APP_BACKTEST_ROUTES.cancelBacktestJob;
  await callRpc(
    route,
    {
      jobId,
      idempotencyKey: createIdempotencyKey(`bt-${action}`),
      ...(action === "cancel" ? { reason: "用户手动取消回测" } : {}),
    },
    accessToken,
  );
}

export async function fetchDecisionDetail(
  accessToken: string,
  decisionId: string,
): Promise<{
  summary?: {
    decisionId?: string;
    signalId?: string;
    coin?: string;
    action?: string;
    slippageBand?: string;
    maxOpenSlippageBps?: number;
    degradedToRuleLayer?: boolean;
    cacheHit?: boolean;
    decidedAtMs?: string | number;
  };
  answersJson?: string;
  attributionJson?: string;
  promptText?: string;
  latencyMs?: number;
  modelName?: string;
}> {
  return callRpc(APP_DECISION_ROUTES.getDecisionDetail, { decisionId }, accessToken);
}

export async function issueStreamTicket(
  accessToken: string,
  topics: readonly string[],
): Promise<{ ticket: string; expiresAtMs: number; acceptedTopics: readonly string[] }> {
  const resp = await callRpc<
    { topics: readonly string[] },
    { ticket?: string; expiresAtMs?: string | number; acceptedTopics?: string[] }
  >(APP_STREAM_TICKET_ROUTES.issueStreamTicket, { topics }, accessToken);

  if (!resp.ticket) {
    throw new GatewayError("未能获取实时流票据");
  }
  return {
    ticket: resp.ticket,
    expiresAtMs: Number(resp.expiresAtMs ?? Date.now() + 30_000),
    acceptedTopics: resp.acceptedTopics ?? topics,
  };
}

export async function fetchMacroIndices(): Promise<readonly MacroIndexItem[]> {
  const resp = await callRpc<
    { pagination: { pageSize: number } },
    {
      points?: Array<{
        indexKey?: string;
        displayName?: string;
        value?: string;
        changeValue?: string;
        publishedAtMs?: string | number;
      }>;
    }
  >(PUBLIC_INTEL_ROUTES.listMacroIndices, { pagination: { pageSize: 10 } });

  return (resp.points ?? []).map((p) => ({
    indexKey: p.indexKey ?? "",
    displayName: p.displayName ?? p.indexKey ?? "",
    value: p.value ?? "--",
    changeValue: p.changeValue ?? "0",
    publishedAtMs: Number(p.publishedAtMs ?? 0),
  }));
}

export async function fetchIntelEvents(): Promise<readonly IntelEventRecord[]> {
  const resp = await callRpc<
    { pagination: { pageSize: number } },
    {
      events?: Array<{
        eventId?: string;
        eventCategory?: string;
        severity?: string;
        impactScope?: string;
        assetLabel?: string;
        summary?: string;
        publishedAtMs?: string | number;
      }>;
    }
  >(PUBLIC_INTEL_ROUTES.listAssetCategoryEvents, { pagination: { pageSize: 50 } });

  return (resp.events ?? [])
    .filter((ev) => (ev.eventCategory ?? "").toLowerCase() !== "none")
    .map((ev, idx): IntelEventRecord => {
      const impactText =
        ev.impactScope === "market_wide"
          ? "全市场影响"
          : ev.impactScope === "major_only"
            ? "主流币影响"
            : ev.impactScope || "风险关注";
      const summary =
        ev.summary?.trim() ||
        `影响范围：${impactText}，关联资产：${ev.assetLabel || "MARKET"}（脱敏等级 ${ev.severity ?? "0"}）。`;

      return {
        eventId: ev.eventId ?? `ev-${idx}`,
        category: mapIntelCategory(ev.eventCategory),
        eventCategoryRaw: ev.eventCategory,
        impactScope: ev.impactScope,
        severity: mapIntelSeverity(ev.severity),
        title: mapIntelTitle(ev.eventCategory, ev.assetLabel),
        summary,
        coins: ev.assetLabel && ev.assetLabel !== "MARKET" ? [ev.assetLabel] : [],
        source: ev.eventCategory ? `脱敏情报 · ${impactText}` : "脱敏情报源",
        publishedAtMs: Number(ev.publishedAtMs ?? 0),
      };
    });
}
