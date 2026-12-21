import type { OpenSlippageBand } from "@echelonfi/proto-client";

export type TerminalTab = "radar" | "copy" | "backtest" | "intel";

export type TraderStyle = "aggressive" | "balanced" | "conservative";

export type CopySizingMode = "proportional" | "fixed_margin";

export type RiskPreference = "conservative" | "balanced" | "aggressive";

export type SlippageLimitOption = 50 | 100 | 150;

export type BacktestStagePreset = "7d" | "1m" | "3m" | "6m" | "custom";

export type BacktestRunStatus = "idle" | "running" | "paused" | "completed" | "cancelled";

export type StreamConnectionState = "disconnected" | "connecting" | "connected" | "degraded";

export interface WalletSession {
  readonly accessToken: string;
  readonly walletAddress: string;
  readonly subjectId?: string;
  readonly expiresAtMs: number;
  readonly mode: "live" | "demo";
}

export interface FundingAccountState {
  readonly accountId: string;
  readonly role: "funding" | "primary_copy" | "copy_isolated";
  readonly address: string;
  readonly availableUsdc: number;
  readonly marginUsedUsdc: number;
  readonly agentValidUntilMs?: number;
  readonly provisioned: boolean;
}

export interface WhaleCandidate {
  readonly address: string;
  readonly tier: "S" | "A" | "B";
  readonly style: TraderStyle;
  readonly trades7d: number;
  readonly tradesPerDay: number;
  readonly winRate: number;
  readonly sampleTrades: number;
  readonly profitFactor: number | string | null;
  readonly returnRatio: number;
  readonly maxDrawdownRatio: number;
  readonly copyabilityScore: number;
  readonly activeCoins: readonly string[];
  readonly status: "active" | "eliminated" | "paused";
  readonly antiCheatPassed: boolean;
  readonly rulesetHash: string;
}

export interface DecisionDetailRecord {
  readonly decisionId: string;
  readonly signalId: string;
  readonly coin: string;
  readonly side: "BUY" | "SELL";
  readonly action: "follow" | "skip";
  readonly slippageBand: OpenSlippageBand;
  readonly maxOpenSlippageBps: number;
  readonly cacheHit: boolean;
  readonly latencyMs: number;
  readonly degradedToRuleLayer: boolean;
  readonly modelName: string;
  readonly promptText: string;
  readonly responseJson: string;
  readonly decidedAtMs: number;
}

export interface CopyOperationRecord {
  readonly id: string;
  readonly subscriptionId: string;
  readonly traderAddress: string;
  readonly coin: string;
  readonly side: "BUY" | "SELL";
  readonly leg: "OPEN" | "CLOSE" | "REDUCE";
  readonly price: number;
  readonly size: number;
  readonly notionalUsd: number;
  readonly realizedPnlUsd: number;
  readonly slippageBps: number;
  readonly status: "filled" | "skipped" | "rejected" | "pending";
  readonly executedAtMs: number;
  readonly decision: DecisionDetailRecord;
}

export interface ActiveCopySubscription {
  readonly subscriptionId: string;
  readonly targetTraderAddress: string;
  readonly sizingMode: CopySizingMode;
  readonly fixedMarginUsdc?: number;
  readonly proportionalRatio?: number;
  readonly decisionEnabled: boolean;
  readonly riskPreference: RiskPreference;
  readonly maxOpenSlippageBps: SlippageLimitOption;
  readonly maxLeverage: number;
  readonly stopLossPct: number;
  readonly status: "active" | "paused" | "stopped";
  readonly createdAtMs: number;
}

export interface BacktestMetricsSnapshot {
  readonly finalEquityUsd: number;
  readonly returnPct: number;
  readonly maxDrawdownPct: number;
  readonly winRatePct: number;
  readonly tradeCount: number;
}

export interface BacktestComparisonSummary {
  readonly blindFollow: BacktestMetricsSnapshot;
  readonly withDecisionModel: BacktestMetricsSnapshot;
  readonly alphaPct: number;
}

export interface BacktestTradeRecord {
  readonly seq: number;
  readonly tradeId: string;
  readonly traderAddress: string;
  readonly coin: string;
  readonly side: "BUY" | "SELL";
  readonly action: "follow" | "skip";
  readonly price: number;
  readonly size: number;
  readonly pnlWithoutModelUsd: number;
  readonly pnlWithModelUsd: number;
  readonly equityBlindUsd: number;
  readonly equityModelUsd: number;
  readonly slippageBps: number;
  readonly executedAtMs: number;
  readonly timestampSec: number;
  readonly decision: DecisionDetailRecord;
}

export interface KlineCandle {
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export interface TradeMarkerPoint {
  readonly time: number;
  readonly side: "BUY" | "SELL";
  readonly label: string;
  readonly skipped?: boolean;
}

export interface MacroIndexItem {
  readonly indexKey: string;
  readonly displayName: string;
  readonly value: string;
  readonly changeValue: string;
  readonly publishedAtMs: number;
}

export interface IntelEventRecord {
  readonly eventId: string;
  readonly category: "宏观利率" | "链上资金" | "监管政策" | "交易所动态" | "行业研报";
  readonly severity: "high" | "medium" | "low";
  readonly title: string;
  readonly summary: string;
  readonly coins: readonly string[];
  readonly source: string;
  readonly publishedAtMs: number;
}

export interface StreamNotification {
  readonly eventId: string;
  readonly topic: string;
  readonly kind: string;
  readonly message: string;
  readonly emittedAtMs: number;
}

export interface EthereumProvider {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
}

declare global {
  interface Window {
    ethereum?: EthereumProvider;
  }
}
