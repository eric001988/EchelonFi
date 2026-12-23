import type { OpenSlippageBand } from "@echelonfi/proto-client";

export type TerminalTab = "radar" | "copy" | "backtest" | "intel";

export type ExecutionNetwork = "mainnet" | "testnet";

export type DataSourceMode = "live" | "demo" | "offline";

export type TraderStyle = "aggressive" | "balanced" | "conservative";

export type FollowDirection = "forward" | "reverse";

export type CopySizingMode = "proportional" | "fixed_margin";

export type RiskPreference = "conservative" | "balanced" | "aggressive";

export type SlippageLimitOption = 50 | 100 | 150;

export type BacktestStagePreset = "7d" | "1m" | "3m" | "6m" | "custom";

export type BacktestRunStatus =
  "idle" | "running" | "paused" | "completed" | "cancelled" | "failed";

export type StreamConnectionState = "disconnected" | "connecting" | "connected" | "degraded";

export interface WalletSession {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly walletAddress: string;
  readonly subjectId?: string;
  readonly chainId?: number;
  readonly expiresAtMs: number;
  readonly mode: "live" | "demo";
}

export interface FundingAccountState {
  readonly accountId: string;
  readonly role: "funding" | "primary_copy" | "copy_isolated";
  readonly address: string;
  readonly executionNetwork?: string;
  readonly availableUsdc: number;
  readonly marginUsedUsdc: number;
  readonly agentAddress?: string;
  readonly agentValidUntilMs?: number;
  readonly agentStatus?: string;
  readonly agentRenewState?: string;
  readonly provisioned: boolean;
}

export interface HlPositionSnapshot {
  readonly coin: string;
  readonly side: "LONG" | "SHORT";
  readonly size: number;
  readonly entryPx: number;
  readonly positionValue: number;
  readonly unrealizedPnl: number;
  readonly liquidationPx: number | null;
  readonly leverage: number | null;
}

export interface HlAccountState {
  readonly address: string;
  readonly network: ExecutionNetwork;
  readonly spotUsdc: number;
  readonly perpAccountValue: number;
  readonly totalUsdc: number;
  readonly withdrawable: number;
  readonly totalMarginUsed: number;
  readonly unrealizedPnl: number;
  readonly positions: readonly HlPositionSnapshot[];
  readonly updatedAtMs: number;
  readonly error?: string;
}

export interface HlPortfolioState {
  readonly loading: boolean;
  readonly error: string | null;
  readonly walletHl: HlAccountState | null;
  readonly fundingHl: HlAccountState | null;
  readonly copyHl: HlAccountState | null;
  readonly updatedAtMs: number;
}

export interface SystemBannerState {
  readonly statusLevel: string;
  readonly message: string;
  readonly defaultSignalNetwork: string;
  readonly defaultExecutionNetwork: string;
  readonly updatedAtMs: number;
}

export interface WhaleCandidate {
  readonly address: string;
  readonly isMaskedAddress?: boolean;
  readonly tier: "S" | "A" | "B";
  readonly followDirection: FollowDirection;
  readonly style: TraderStyle;
  readonly trades7d: number | null;
  readonly tradesPerDay: number | null;
  readonly winRate: number | null;
  readonly sampleTrades: number | null;
  readonly profitFactor: number | string | null;
  readonly returnRatio: number | null;
  readonly maxDrawdownRatio: number | null;
  readonly copyabilityScore: number | null;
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
  readonly latencyMs: number | null;
  readonly degradedToRuleLayer: boolean;
  readonly modelName: string;
  readonly promptText: string;
  readonly responseJson: string;
  readonly attributionJson?: string;
  readonly decidedAtMs: number;
  readonly loading?: boolean;
  readonly error?: string;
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
  readonly feeUsdc?: number;
  readonly slippageBps: number;
  readonly status: "filled" | "skipped" | "rejected" | "pending";
  readonly executedAtMs: number;
  readonly decisionId?: string;
  readonly decision?: DecisionDetailRecord;
}

export interface ActiveCopySubscription {
  readonly subscriptionId: string;
  readonly targetTraderAddress: string;
  readonly signalNetwork?: string;
  readonly executionNetwork?: string;
  readonly followDirection?: FollowDirection;
  readonly allocationUsd?: number;
  readonly sizingMode: CopySizingMode;
  readonly fixedMarginUsdc?: number;
  readonly proportionalRatio?: number;
  readonly decisionEnabled: boolean;
  readonly riskPreference: RiskPreference;
  readonly maxOpenSlippageBps: SlippageLimitOption;
  readonly maxLeverage: number;
  readonly stopLossPct: number;
  readonly takeProfitPct?: number;
  readonly dailyMaxLossPct?: number;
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

export interface BacktestJobView {
  readonly jobId: string;
  readonly name: string;
  readonly status: BacktestRunStatus;
  readonly progressPct: number;
  readonly processedEvents: number;
  readonly totalEventsEst: number;
  readonly summaryMetricsJson: string;
  readonly errorMessage: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly configSnapshotJson?: string;
}

export interface BacktestStartParams {
  readonly traders: readonly string[];
  readonly whaleDirections?: Record<string, FollowDirection>;
  readonly network?: ExecutionNetwork;
  readonly stage: BacktestStagePreset;
  readonly customStart?: string;
  readonly customEnd?: string;
  readonly datasetSplit?: "train" | "validation" | "sealed_holdout";
  readonly initialEquityUsd: number;
  readonly decisionEnabled: boolean;
  readonly sizingMode?: CopySizingMode;
  readonly fixedMarginUsdc?: number;
  readonly proportionalRatio?: number;
  readonly leverage?: number;
  readonly riskPreference?: RiskPreference;
  readonly slippageBps?: SlippageLimitOption;
  readonly stopLossPct?: number;
  readonly candleInterval?: "15m" | "1h" | "4h" | "1d";
  readonly executionLatencyMs?: number;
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

export type IntelCategoryLabel = "宏观利率" | "链上资金" | "监管政策" | "交易所动态" | "行业研报";

export interface IntelEventRecord {
  readonly eventId: string;
  readonly category: IntelCategoryLabel;
  readonly eventCategoryRaw?: string;
  readonly impactScope?: string;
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
