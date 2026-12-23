export type AdminModuleId = "overview" | "radar" | "intel" | "decision" | "research" | "ops";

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
  readonly status: "open" | "acknowledged" | "resolved";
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
  readonly status: "pending" | "replayed" | "discarded";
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
