export type AdminModuleId =
  | "overview"
  | "revenue"
  | "copytrade"
  | "backtest"
  | "pipeline"
  | "radar"
  | "ops";

export type ServiceHealthCode = "healthy" | "degraded" | "draining" | "unavailable" | "unspecified";

export type DiskAlertLevel = "normal" | "warning" | "low_watermark" | "circuit_break";

export type AlertSeverity = "P0" | "P1" | "P2";

export type ProposalStatus =
  "pending_review" | "releasing" | "deployed" | "rolled_back" | "rejected";

export type NetworkModeLabel = "NETWORK_MODE_MAINNET" | "NETWORK_MODE_TESTNET";

export interface AdminSession {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly walletAddress: string;
  readonly subjectId: string;
  readonly roles: readonly string[];
  readonly expiresAtMs: number;
  readonly authMode: "siwe" | "bearer";
}

export interface ServiceStatusView {
  readonly serviceName: string;
  readonly instanceId: string;
  readonly status: ServiceHealthCode;
  readonly buildSha: string;
  readonly configDigest: string;
  readonly startedAtMs: number;
  readonly version?: string;
}

export interface DiskWatermarkView {
  readonly diskName: string;
  readonly mountPath: string;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly chFreePct: number;
  readonly hostFreePct: number | null;
  readonly effectiveFreePct: number;
  readonly alertLevel: DiskAlertLevel;
}

export interface TableStorageView {
  readonly database: string;
  readonly tableName: string;
  readonly approxRows: number;
  readonly bytesOnDisk: number;
  readonly bytesUncompressed: number;
  readonly compressRatio: string;
  readonly activeParts: number;
  readonly minPartitionTimeMs: number;
  readonly maxPartitionTimeMs: number;
  readonly lastModifiedAtMs: number;
}

export interface SyncWatermarkView {
  readonly taskType: string;
  readonly shardId: string;
  readonly network: NetworkModeLabel;
  readonly watermarkTimeMs: number;
  readonly ownerInstanceId: string;
  readonly leaseExpiresAtMs: number;
  readonly updatedAtMs: number;
}

export interface CoinSyncSummary {
  readonly targetCoins: number;
  readonly syncedCoins: number;
  readonly laggingCoins: number;
  readonly failedCoins: number;
  readonly lastFullSyncAtMs: number;
  readonly activeBackfillRatePerMin: number;
}

export interface RulesetView {
  readonly rulesetHash: string;
  readonly name: string;
  readonly description: string;
  readonly status: string;
  readonly preFilterConfigJson: string;
  readonly antiCheatThresholdsJson: string;
  readonly copyabilityWeightsJson: string;
  readonly styleClassifierConfigJson: string;
  readonly oosValidationSummaryJson: string;
  readonly parentHash: string;
  readonly activatedAtMs: number;
  readonly createdAtMs: number;
}

export type CandidateStatus = "pending" | "active" | "eliminated";

export interface RadarCandidateView {
  readonly traderAddress: string;
  readonly status: CandidateStatus;
  readonly styleTag: string;
  readonly trades7d: number;
  readonly winRatePct: number;
  readonly copyabilityScore: number;
  readonly eliminatedReason: string;
  readonly lastScoredAtMs: number;
}

export interface IntelSourceView {
  readonly sourceKey: string;
  readonly sourceCategory: string;
  readonly lang: string;
  readonly sourceUrl: string;
  readonly pollIntervalSec: number;
  readonly pubLagMs: number;
  readonly enabled: boolean;
  readonly lastStatus: string;
  readonly lastFetchedAtMs: number;
}

export interface IntelTaxonomyView {
  readonly eventCategory: string;
  readonly defaultImpactScope: string;
  readonly defaultPubLagMs: number;
  readonly riskWeight: string;
  readonly defaultSeverity: string;
  readonly isActive: boolean;
}

export interface RuntimeConfigView {
  readonly configNamespace: string;
  readonly configDigest: string;
  readonly applyMode: "config_hot_reload" | "code_release";
  readonly payloadJson: string;
  readonly isActive: boolean;
  readonly status: string;
  readonly description: string;
  readonly updatedBy: string;
  readonly reason: string;
  readonly activatedAtMs: number;
  readonly createdAtMs: number;
}

export interface PromptSkillView {
  readonly skillId: string;
  readonly skillDigest: string;
  readonly title: string;
  readonly contentMarkdown: string;
  readonly isActive: boolean;
  readonly updatedAtMs: number;
}

export interface PromptCacheEntryView {
  readonly promptHash: string;
  readonly modelName: string;
  readonly questionsHash: string;
  readonly hitCount: number;
  readonly sizeBytes: number | null;
  readonly cachedAtMs: number;
  readonly lastHitAtMs: number;
}

export interface GeminiQuotaView {
  readonly utcDate: string;
  readonly usedRequests: number;
  readonly dailyLimit: number;
  readonly cacheHitRatePct: number;
  readonly totalCacheBytes: number;
  readonly totalCacheEntries: number;
  readonly totalHits: number;
}

export interface ExperimentRoundView {
  readonly roundId: string;
  readonly roundCode: string;
  readonly experimentType: string;
  readonly datasetSplit: string;
  readonly holdoutConsumed: boolean;
  readonly koiRulesetHash: string;
  readonly status: string;
  readonly leakageAuditPassed: boolean;
  readonly overfitCheckPassed: boolean;
  readonly hypothesis: string;
  readonly conclusion: string;
  readonly reviewerNote: string;
  readonly wikiPagePath: string;
  readonly createdAtMs: number;
  readonly completedAtMs: number;
}

export interface ProposalView {
  readonly proposalId: string;
  readonly roundId: string;
  readonly targetService: string;
  readonly proposalType: string;
  readonly title: string;
  readonly status: ProposalStatus;
  readonly targetArtifactDigest: string;
  readonly baselineArtifactDigest: string;
  readonly gitBranch: string;
  readonly prUrl: string;
  readonly gitCommitSha: string;
  readonly prevCommitSha: string;
  readonly deployedImageTag: string;
  readonly diffSummaryJson: string;
  readonly metricsComparisonJson: string;
  readonly reviewedBy: string;
  readonly reviewComment: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface AlertEventView {
  readonly alertId: string;
  readonly dedupKey: string;
  readonly severity: AlertSeverity;
  readonly sourceService: string;
  readonly category: string;
  readonly title: string;
  readonly summary: string;
  readonly status: "firing" | "acknowledged" | "resolved";
  readonly occurrenceCount: number;
  readonly suppressedCount: number;
  readonly acknowledgedBy: string;
  readonly firstSeenAtMs: number;
  readonly lastSeenAtMs: number;
}

export interface DeadLetterView {
  readonly id: string;
  readonly eventId: string;
  readonly originalStream: string;
  readonly originalSubject: string;
  readonly consumerName: string;
  readonly contractDigest: string;
  readonly schemaFingerprint: string;
  readonly failureReason: string;
  readonly deliverCount: number;
  readonly status: "pending" | "replayed" | "ignored" | "open";
  readonly replayedBy: string;
  readonly createdAtMs: number;
  readonly replayedAtMs: number;
}

/**
 * 180d Agent 健康监控行：物理结构上严禁包含私钥、密文、助记词或签名材料。
 */
export interface AgentHealthView {
  readonly accountId: string;
  readonly executionNetwork: NetworkModeLabel;
  readonly walletAddressMasked: string;
  readonly agentAddressMasked: string;
  readonly renewState: "active" | "rotating" | "expiring" | "expired";
  readonly expiresAtMs: number;
  readonly lastRotatedAtMs: number;
  readonly consecutiveFailures: number;
}

export const FORBIDDEN_AGENT_FIELDS = [
  "privateKey",
  "private_key",
  "encryptedKey",
  "encrypted_key",
  "ciphertext",
  "cipher_text",
  "secretKey",
  "secret_key",
  "mnemonic",
  "seedPhrase",
  "seed_phrase",
  "rawSecret",
] as const;

export interface BuilderFeeConfigView {
  readonly executionNetwork: NetworkModeLabel;
  readonly enabled: boolean;
  readonly activeAddress: string;
  readonly previousAddresses: readonly string[];
  readonly feeTenthsBps: number;
  readonly graceDays: number;
  readonly configDigest: string;
  readonly updatedBy: string;
  readonly activatedAtMs: number;
}

export interface BuilderAddressRewardView {
  readonly address: string;
  readonly isActive: boolean;
  readonly claimedRewardsUsdc: string;
  readonly unclaimedRewardsUsdc: string;
  readonly builderRewardsUsdc: string;
  readonly accountValueUsdc: string;
  readonly reconcileError: string;
}

export interface NetworkBusinessSummaryView {
  readonly executionNetwork: NetworkModeLabel;
  readonly executionsSyncReady: boolean;
  readonly executionCount: number;
  readonly totalVolumeUsdc: string;
  readonly totalFeeUsdc: string;
  readonly totalBuilderFeeUsdc: string;
  readonly activeSubscriptions: number;
  readonly uniqueActiveAccounts: number;
  readonly configuredMarginUsdc: string;
  readonly builderFeeConfig: BuilderFeeConfigView | null;
  readonly chainClaimedRewardsUsdc: string;
  readonly chainUnclaimedRewardsUsdc: string;
  readonly chainBuilderRewardsUsdc: string;
  readonly builderAccountValueUsdc: string;
  readonly builderAbstraction: string;
  readonly builderAccountHealthy: boolean;
  readonly reconcileError: string;
  readonly approvalApprovedCurrent: number;
  readonly approvalApprovedLegacy: number;
  readonly approvalUnapproved: number;
  readonly totalOrderCount: number;
  readonly addressRewards: readonly BuilderAddressRewardView[];
}

export interface BusinessOverviewView {
  readonly mainnet: NetworkBusinessSummaryView;
  readonly testnet: NetworkBusinessSummaryView;
  readonly observedAtMs: number;
}

export interface PipelineProgressView {
  readonly pipelineKey: string;
  readonly label: string;
  readonly serviceName: string;
  readonly network: string;
  readonly status: string;
  readonly unit: string;
  readonly completed: number;
  readonly denominator: number;
  readonly hasDenominator: boolean;
  readonly truncatedCount: number;
  readonly failedCount: number;
  readonly ratePerMin: number;
  readonly etaSeconds: number;
  readonly hasEta: boolean;
  readonly rateLimitReason: string;
  readonly backoffUntilMs: number;
  readonly lastError: string;
  readonly lastCycleAtMs: number;
  readonly updatedAtMs: number;
  readonly metaJson: string;
}

export interface LiveTaskView {
  readonly service: string;
  readonly taskKey: string;
  readonly state: string;
  readonly currentBatch: string;
  readonly progressDone: number;
  readonly progressTotal: number;
  readonly hasTotal: boolean;
  readonly ratePerMin: number;
  readonly backlog: number;
  readonly lastHeartbeatMs: number;
  readonly lastSuccessMs: number;
  readonly lastError: string;
  readonly retryBackoffUntilMs: number;
}

export interface NatsConsumerView {
  readonly name: string;
  readonly numPending: number;
  readonly numAckPending: number;
  readonly numRedelivered: number;
  readonly numWaiting: number;
  readonly isOrphan: boolean;
}

export interface NatsStreamView {
  readonly name: string;
  readonly messages: number;
  readonly bytes: number;
  readonly consumers: readonly NatsConsumerView[];
}

export interface OutboxSummaryView {
  readonly pendingCount: number;
  readonly sendingCount: number;
  readonly deadCount: number;
  readonly oldestPendingSec: number;
}

export interface BacktestJobProgressView {
  readonly jobId: string;
  readonly name: string;
  readonly network: string;
  readonly status: string;
  readonly progressPct: string;
  readonly processedEvents: number;
  readonly totalEventsEst: number;
  readonly ownerInstanceId: string;
  readonly errorMessage: string;
  readonly updatedAtMs: number;
}

export interface RuntimeActivityView {
  readonly pipelines: readonly PipelineProgressView[];
  readonly liveTasks: readonly LiveTaskView[];
  readonly natsStreams: readonly NatsStreamView[];
  readonly outboxSummary: OutboxSummaryView | null;
  readonly backtestJobs: readonly BacktestJobProgressView[];
  readonly observedAtMs: number;
}

export interface RadarSourceCountView {
  readonly source: string;
  readonly count: number;
}

export interface RadarRejectReasonView {
  readonly reason: string;
  readonly stage: string;
  readonly count: number;
}

export interface RadarFunnelView {
  readonly totalCandidates: number;
  readonly discovered: number;
  readonly l2Pruned: number;
  readonly l2Passed: number;
  readonly backfilled: number;
  readonly pendingEval: number;
  readonly l3Rejected: number;
  readonly l41hRejected: number;
  readonly l415mRejected: number;
  readonly whitelistedTotal: number;
  readonly forwardKoi: number;
  readonly reverseBeacon: number;
  readonly forwardRetained: number;
  readonly reverseRetained: number;
  readonly demotedTotal: number;
  readonly eliminatedTotal: number;
  readonly sources: readonly RadarSourceCountView[];
  readonly topRejectReasons: readonly RadarRejectReasonView[];
  readonly rescoreProgressDone: number;
  readonly rescoreProgressTotal: number;
  readonly rescoreState: string;
  readonly rescoreRatePerMin: number;
  readonly observedAtMs: number;
}

export interface RadarCandidateAdminView {
  readonly network: string;
  readonly address: string;
  readonly discoverySource: string;
  readonly backfillStatus: string;
  readonly antiCheatStatus: string;
  readonly primaryReason: string;
  readonly fillsCount90d: number;
  readonly fillsTruncated: boolean;
  readonly priorityScore: number;
  readonly copyabilityScore: number;
  readonly styleTag: string;
  readonly whaleStatus: string;
  readonly followDirection: string;
  readonly whaleTier: string;
  readonly metricsSnapshotJson: string;
  readonly lastEvaluatedAtMs: number;
  readonly updatedAtMs: number;
}

export interface RadarPoolEventView {
  readonly eventId: string;
  readonly network: string;
  readonly address: string;
  readonly eventType: string;
  readonly fromStatus: string;
  readonly toStatus: string;
  readonly fromDirection: string;
  readonly toDirection: string;
  readonly tier: string;
  readonly primaryReason: string;
  readonly keyMetricsJson: string;
  readonly createdAtMs: number;
}

export interface PagedResult<T> {
  readonly items: readonly T[];
  readonly totalCount: number;
  readonly hasMore: boolean;
  readonly nextCursor: string;
}

export interface CopyTradeAssetSummaryView {
  readonly activeSubscriptions: number;
  readonly totalSubscriptions: number;
  readonly totalSignals: number;
  readonly totalOrders: number;
  readonly filledOrders: number;
  readonly failedOrRejectedOrders: number;
  readonly totalExecutions: number;
  readonly totalVolumeUsdc: string;
  readonly totalBuilderFeeUsdc: string;
}

export interface AdminSubscriptionView {
  readonly id: string;
  readonly userWallet: string;
  readonly copyAccountAddress: string;
  readonly whaleAddress: string;
  readonly signalNetwork: string;
  readonly executionNetwork: string;
  readonly status: string;
  readonly copyMode: string;
  readonly followDirection: string;
  readonly fixedMarginUsdc: string;
  readonly proportionalRatio: string;
  readonly maxLeverage: number;
  readonly riskPreference: string;
  readonly decisionEnabled: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface AdminSignalView {
  readonly id: string;
  readonly signalNetwork: string;
  readonly whaleAddress: string;
  readonly coin: string;
  readonly signalKind: string;
  readonly side: string;
  readonly whalePx: string;
  readonly whaleSz: string;
  readonly dispatchLane: string;
  readonly dispatchStatus: string;
  readonly signalTimeMs: number;
  readonly createdAtMs: number;
}

export interface AdminOrderView {
  readonly id: string;
  readonly subscriptionId: string;
  readonly signalId: string;
  readonly userWallet: string;
  readonly executionNetwork: string;
  readonly accountAddr: string;
  readonly coin: string;
  readonly leg: string;
  readonly side: string;
  readonly orderType: string;
  readonly reduceOnly: boolean;
  readonly limitPx: string;
  readonly requestedSz: string;
  readonly filledSz: string;
  readonly avgFillPx: string;
  readonly status: string;
  readonly decisionId: string;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface AdminExecutionView {
  readonly id: string;
  readonly orderId: string;
  readonly subscriptionId: string;
  readonly executionNetwork: string;
  readonly accountAddr: string;
  readonly coin: string;
  readonly side: string;
  readonly px: string;
  readonly sz: string;
  readonly feeUsdc: string;
  readonly builderFeeUsdc: string;
  readonly hlTid: number;
  readonly executedAtMs: number;
}

export interface CopyTradeOverviewView {
  readonly summary: CopyTradeAssetSummaryView;
  readonly subscriptions: readonly AdminSubscriptionView[];
  readonly signals: readonly AdminSignalView[];
  readonly orders: readonly AdminOrderView[];
  readonly executions: readonly AdminExecutionView[];
  readonly observedAtMs: number;
}

export interface BacktestAssetSummaryView {
  readonly totalJobs: number;
  readonly runningJobs: number;
  readonly queuedJobs: number;
  readonly completedJobs: number;
  readonly failedJobs: number;
  readonly cancelledJobs: number;
  readonly totalJobEvents: number;
  readonly totalPromptCacheEntries: number;
}

export interface AdminBacktestJobView {
  readonly jobId: string;
  readonly userId: string;
  readonly userWallet: string;
  readonly name: string;
  readonly network: string;
  readonly datasetSplit: string;
  readonly status: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly progressPct: string;
  readonly processedEvents: number;
  readonly totalEventsEst: number;
  readonly ownerInstanceId: string;
  readonly configSnapshotJson: string;
  readonly summaryMetricsJson: string;
  readonly errorMessage: string;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface BacktestAssetsPageView {
  readonly summary: BacktestAssetSummaryView;
  readonly jobs: readonly AdminBacktestJobView[];
  readonly totalCount: number;
  readonly hasMore: boolean;
  readonly nextCursor: string;
  readonly observedAtMs: number;
}

export interface AdminSnapshot {
  readonly services: readonly ServiceStatusView[];
  readonly disks: readonly DiskWatermarkView[];
  readonly tables: readonly TableStorageView[];
  readonly watermarks: readonly SyncWatermarkView[];
  readonly coinSync: CoinSyncSummary | null;
  readonly rulesets: readonly RulesetView[];
  readonly candidates: readonly RadarCandidateView[];
  readonly intelSources: readonly IntelSourceView[];
  readonly intelTaxonomies: readonly IntelTaxonomyView[];
  readonly runtimeConfigs: readonly RuntimeConfigView[];
  readonly promptSkills: readonly PromptSkillView[];
  readonly promptCacheEntries: readonly PromptCacheEntryView[];
  readonly geminiQuota: GeminiQuotaView | null;
  readonly experiments: readonly ExperimentRoundView[];
  readonly proposals: readonly ProposalView[];
  readonly alerts: readonly AlertEventView[];
  readonly deadLetters: readonly DeadLetterView[];
  readonly agents: readonly AgentHealthView[];
  readonly businessOverview?: BusinessOverviewView | null;
  readonly runtimeActivity?: RuntimeActivityView | null;
  readonly radarFunnel?: RadarFunnelView | null;
  readonly radarCandidatesPage?: PagedResult<RadarCandidateAdminView>;
  readonly radarPoolEventsPage?: PagedResult<RadarPoolEventView>;
  readonly copyTradeOverview?: CopyTradeOverviewView | null;
  readonly backtestAssetsPage?: BacktestAssetsPageView | null;
  readonly observedAtMs: number;
}

export interface ConfirmDialogRequest {
  readonly title: string;
  readonly description: string;
  readonly tone: "info" | "warning" | "danger";
  readonly confirmLabel: string;
  readonly expectedDigest?: string;
  readonly digestLabel?: string;
  readonly summaryLines?: readonly { readonly label: string; readonly value: string }[];
  readonly requireReason?: boolean;
  readonly reasonLabel?: string;
  readonly reasonPlaceholder?: string;
  readonly defaultReason?: string;
  readonly onConfirm: (reason: string, typedDigest: string) => Promise<void> | void;
}
