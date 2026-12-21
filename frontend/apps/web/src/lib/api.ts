import {
  APP_ACCOUNT_ROUTES,
  APP_BACKTEST_ROUTES,
  APP_COPY_ROUTES,
  APP_DECISION_ROUTES,
  APP_STREAM_TICKET_ROUTES,
} from "@echelonfi/proto-client/app";
import {
  PUBLIC_AUTH_ROUTES,
  PUBLIC_INTEL_ROUTES,
  PUBLIC_RADAR_ROUTES,
} from "@echelonfi/proto-client/public";
import type {
  ActiveCopySubscription,
  FundingAccountState,
  IntelEventRecord,
  MacroIndexItem,
  WalletSession,
  WhaleCandidate,
} from "../types/terminal.js";
import { createIdempotencyKey, parseTraderStyle, slippageBandLabel } from "./format.js";

const DEFAULT_TIMEOUT_MS = 4500;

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

    const res = await fetch(route, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new GatewayError(errText || `RPC ${route} 失败 (${res.status})`, res.status);
    }

    return (await res.json()) as TRes;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function checkGatewayHealth(): Promise<boolean> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 1800);
  try {
    const res = await fetch("/health", { method: "GET", signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function issueSiweNonce(walletAddress: string): Promise<{
  nonce: string;
  message: string;
  expiresAtMs: number;
}> {
  const domain = window.location.host || "127.0.0.1:5280";
  const resp = await callRpc<
    { walletAddress: string; domain: string; chainId: number },
    { nonce?: string; message?: string; expiresAtMs?: string | number }
  >(PUBLIC_AUTH_ROUTES.issueSiweNonce, {
    walletAddress,
    domain,
    chainId: 42161,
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
): Promise<WalletSession> {
  const resp = await callRpc<
    { message: string; signature: string },
    {
      accessToken?: string;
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
    walletAddress: resp.walletAddress,
    subjectId: resp.subjectId,
    expiresAtMs: Number(resp.expiresAtMs ?? Date.now() + 900_000),
    mode: "live",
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
}

export async function fetchPublicLeaderboard(): Promise<readonly WhaleCandidate[]> {
  const resp = await callRpc<
    { signalNetwork: string; pagination: { pageSize: number } },
    { entries?: RawLeaderboardEntry[] }
  >(PUBLIC_RADAR_ROUTES.listLeaderboard, {
    signalNetwork: "NETWORK_MODE_MAINNET",
    pagination: { pageSize: 50 },
  });

  return (resp.entries ?? []).map((entry, idx) => {
    const sampleTrades = Number(entry.sampleTrades ?? 0);
    const tierRaw = (entry.tier ?? "B").toUpperCase();
    const tier: "S" | "A" | "B" = tierRaw === "S" ? "S" : tierRaw === "A" ? "A" : "B";
    return {
      address: entry.maskedAddress ?? `0x0000...${String(idx).padStart(4, "0")}`,
      tier,
      style: parseTraderStyle(entry.styleTags),
      trades7d: sampleTrades > 0 ? sampleTrades : 20,
      tradesPerDay: sampleTrades > 0 ? Number((sampleTrades / 7).toFixed(1)) : 2.9,
      winRate: 0.6,
      sampleTrades,
      profitFactor: null,
      returnRatio: Number(entry.returnRatio ?? 0),
      maxDrawdownRatio: Number(entry.maxDrawdownRatio ?? 0),
      copyabilityScore: Number(entry.copyabilityScore ?? 0),
      activeCoins: ["BTC", "ETH"],
      status: "active",
      antiCheatPassed: true,
      rulesetHash: entry.rulesetHash ?? "",
    };
  });
}

export async function fetchMyProfile(accessToken: string): Promise<{
  walletAddress: string;
  fundingAccount: FundingAccountState;
}> {
  const resp = await callRpc<
    Record<string, never>,
    {
      walletAddress?: string;
      fundingAddress?: string;
      accounts?: Array<{
        accountId?: string;
        role?: string;
        address?: string;
        availableUsdc?: string;
        marginUsedUsdc?: string;
        status?: string;
      }>;
    }
  >(APP_ACCOUNT_ROUTES.getMyProfile, {}, accessToken);

  const fundingRaw = resp.accounts?.find((acc) => acc.role === "funding") ?? resp.accounts?.[0];

  return {
    walletAddress: resp.walletAddress ?? "",
    fundingAccount: {
      accountId: fundingRaw?.accountId ?? "funding-pending",
      role: "funding",
      address: fundingRaw?.address ?? resp.fundingAddress ?? "",
      availableUsdc: Number(fundingRaw?.availableUsdc ?? 0),
      marginUsedUsdc: Number(fundingRaw?.marginUsedUsdc ?? 0),
      provisioned: Boolean(fundingRaw?.accountId),
    },
  };
}

export async function ensureTradingAccounts(accessToken: string): Promise<FundingAccountState> {
  const resp = await callRpc<
    { executionNetwork: string; idempotencyKey: string },
    {
      fundingAccount?: {
        accountId?: string;
        address?: string;
        availableUsdc?: string;
        marginUsedUsdc?: string;
      };
      agentValidUntilMs?: string | number;
    }
  >(
    APP_ACCOUNT_ROUTES.ensureTradingAccounts,
    {
      executionNetwork: "NETWORK_MODE_TESTNET",
      idempotencyKey: createIdempotencyKey("ensure-acct"),
    },
    accessToken,
  );

  return {
    accountId: resp.fundingAccount?.accountId ?? "funding-created",
    role: "funding",
    address: resp.fundingAccount?.address ?? "",
    availableUsdc: Number(resp.fundingAccount?.availableUsdc ?? 0),
    marginUsedUsdc: Number(resp.fundingAccount?.marginUsedUsdc ?? 0),
    agentValidUntilMs: Number(resp.agentValidUntilMs ?? 0) || undefined,
    provisioned: true,
  };
}

function slippageBpsToEnum(bps: 50 | 100 | 150): string {
  if (bps === 50) return "OPEN_SLIPPAGE_BAND_NORMAL";
  if (bps === 100) return "OPEN_SLIPPAGE_BAND_WIDE";
  return "OPEN_SLIPPAGE_BAND_EXTENDED";
}

export async function createCopySubscription(
  accessToken: string,
  input: Omit<ActiveCopySubscription, "subscriptionId" | "status" | "createdAtMs">,
): Promise<{ subscriptionId: string }> {
  const resp = await callRpc<
    Record<string, unknown>,
    { subscription?: { subscriptionId?: string } }
  >(
    APP_COPY_ROUTES.createSubscription,
    {
      targetTraderAddress: input.targetTraderAddress,
      signalNetwork: "NETWORK_MODE_MAINNET",
      executionNetwork: "NETWORK_MODE_TESTNET",
      slippageBand: slippageBpsToEnum(input.maxOpenSlippageBps),
      maxOpenSlippageBps: input.maxOpenSlippageBps,
      allocationUsd: "1000",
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

  return {
    subscriptionId: resp.subscription?.subscriptionId ?? createIdempotencyKey("sub"),
  };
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

export async function createBacktestJob(
  accessToken: string,
  params: {
    name: string;
    traders: readonly string[];
    startMs: number;
    endMs: number;
    initialEquityUsd: number;
    decisionEnabled: boolean;
  },
): Promise<{ jobId: string }> {
  const resp = await callRpc<Record<string, unknown>, { job?: { jobId?: string } }>(
    APP_BACKTEST_ROUTES.createBacktestJob,
    {
      name: params.name,
      network: "NETWORK_MODE_MAINNET",
      datasetSplit: "validation",
      timeRange: {
        startMs: params.startMs,
        endMs: params.endMs,
      },
      initialEquityUsdc: String(params.initialEquityUsd),
      slippageBand: "OPEN_SLIPPAGE_BAND_NORMAL",
      maxOpenSlippageBps: 50,
      configSnapshotJson: JSON.stringify({
        traders: params.traders,
        decisionEnabled: params.decisionEnabled,
        slippageLabel: slippageBandLabel("normal"),
      }),
      idempotencyKey: createIdempotencyKey("bt-create"),
    },
    accessToken,
  );
  return { jobId: resp.job?.jobId ?? createIdempotencyKey("bt-job") };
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
): Promise<{ answersJson?: string; attributionJson?: string }> {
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
        assetLabel?: string;
        summary?: string;
        publishedAtMs?: string | number;
      }>;
    }
  >(PUBLIC_INTEL_ROUTES.listAssetCategoryEvents, { pagination: { pageSize: 20 } });

  return (resp.events ?? []).map((ev, idx) => ({
    eventId: ev.eventId ?? `ev-${idx}`,
    category: "行业研报",
    severity: ev.severity === "high" ? "high" : ev.severity === "medium" ? "medium" : "low",
    title: ev.eventCategory ?? "市场风险事件",
    summary: ev.summary ?? "",
    coins: ev.assetLabel ? [ev.assetLabel] : ["BTC"],
    source: "PIT 脱敏情报源",
    publishedAtMs: Number(ev.publishedAtMs ?? Date.now()),
  }));
}
