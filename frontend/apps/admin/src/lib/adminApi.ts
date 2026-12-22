import {
  ADMIN_DECISION_ROUTES,
  ADMIN_INTEL_ROUTES,
  ADMIN_OPS_ROUTES,
  ADMIN_RADAR_ROUTES,
} from "@echelonfi/proto-client/admin";
import { PUBLIC_AUTH_ROUTES } from "@echelonfi/proto-client/public";
import type {
  AdminSession,
  AdminSnapshot,
  AlertEventView,
  AlertSeverity,
  DeadLetterView,
  DiskWatermarkView,
  ExperimentRoundView,
  IntelSourceView,
  IntelTaxonomyView,
  NetworkModeLabel,
  PromptCacheEntryView,
  PromptSkillView,
  ProposalStatus,
  ProposalView,
  RulesetView,
  RuntimeConfigView,
  ServiceHealthCode,
  ServiceStatusView,
  SyncWatermarkView,
  TableStorageView,
} from "./adminTypes.js";
import {
  decodeJwtPayload,
  makeIdempotencyKey,
  normalizeDiskWatermark,
  parseNumber,
} from "./adminUtils.js";
import { createEmptyAdminSnapshot } from "./mockData.js";

export interface RpcError extends Error {
  readonly code?: string;
  readonly status?: number;
}

function makeRpcError(message: string, status?: number, code?: string): RpcError {
  const err = new Error(message) as RpcError;
  return Object.assign(err, { status, code });
}

export async function callConnectJson<TResp>(
  route: string,
  payload: Record<string, unknown>,
  accessToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TResp> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const resp = await fetchImpl(route, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    let message = `RPC 请求失败 (${resp.status})`;
    let code: string | undefined;
    try {
      const errBody = (await resp.json()) as { message?: string; code?: string };
      if (errBody.message) message = errBody.message;
      code = errBody.code;
    } catch {
      // 保留默认状态码文案
    }
    throw makeRpcError(message, resp.status, code);
  }
  return (await resp.json()) as TResp;
}

export async function checkGatewayHealth(fetchImpl: typeof fetch = fetch): Promise<{
  readonly online: boolean;
  readonly statusText: string;
}> {
  try {
    const resp = await fetchImpl("/health", { method: "GET" });
    if (resp.ok) {
      return { online: true, statusText: "网关在线" };
    }
    return { online: false, statusText: `异常 (${resp.status})` };
  } catch {
    return { online: false, statusText: "网关离线" };
  }
}

export async function issueAdminSiweNonce(
  walletAddress: string,
  chainId = 42161,
  domain = typeof window !== "undefined" ? window.location.host : "127.0.0.1:5281",
): Promise<{ readonly nonce: string; readonly message: string; readonly expiresAtMs: number }> {
  const resp = await callConnectJson<{
    nonce?: string;
    message?: string;
    expiresAtMs?: string | number;
  }>(PUBLIC_AUTH_ROUTES.issueSiweNonce, {
    walletAddress,
    domain,
    chainId,
  });
  return {
    nonce: resp.nonce ?? "",
    message: resp.message ?? "",
    expiresAtMs: parseNumber(resp.expiresAtMs),
  };
}

export async function verifyAdminSiwe(message: string, signature: string): Promise<AdminSession> {
  const resp = await callConnectJson<{
    accessToken?: string;
    refreshToken?: string;
    walletAddress?: string;
    subjectId?: string;
    roles?: string[];
    expiresAtMs?: string | number;
  }>(PUBLIC_AUTH_ROUTES.verifySiwe, { message, signature });
  if (!resp.accessToken) {
    throw makeRpcError("网关未返回有效会话令牌");
  }
  return {
    accessToken: resp.accessToken,
    refreshToken: resp.refreshToken || undefined,
    walletAddress: resp.walletAddress ?? "",
    subjectId: resp.subjectId ?? "admin",
    roles: resp.roles ?? [],
    expiresAtMs: parseNumber(resp.expiresAtMs, Date.now() + 3_600_000),
    authMode: "siwe",
  };
}

export async function validateBearerSession(
  rawToken: string,
  walletLabel?: string,
): Promise<AdminSession> {
  const trimmed = rawToken.trim();
  const claims = decodeJwtPayload(trimmed);
  if (!claims) {
    throw makeRpcError("令牌格式无效，请粘贴完整的三段式 JWT");
  }
  if (claims.expMs && claims.expMs <= Date.now()) {
    throw makeRpcError("该 JWT 已过期，请重新签发管理员会话令牌");
  }
  // 先向网关实调一次只读管理接口，确认签名有效且具备 admin 角色。
  await callConnectJson(ADMIN_OPS_ROUTES.getSystemStatus, {}, trimmed);
  return {
    accessToken: trimmed,
    walletAddress: walletLabel || claims.walletAddress || claims.sub || "Bearer-Session",
    subjectId: claims.sub ?? "admin-bearer",
    roles: claims.roles ?? ["admin"],
    expiresAtMs: claims.expMs ?? Date.now() + 3_600_000,
    authMode: "bearer",
  };
}

export async function logoutAdminSession(accessToken: string): Promise<void> {
  await callConnectJson(PUBLIC_AUTH_ROUTES.logout, { revokeAll: false }, accessToken);
}

function mapServiceStatus(raw: unknown): ServiceHealthCode {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return "healthy";
      case 2:
        return "degraded";
      case 3:
        return "draining";
      case 4:
        return "unavailable";
      default:
        return "unspecified";
    }
  }
  const s = String(raw ?? "").toUpperCase();
  if (s.includes("HEALTHY")) return "healthy";
  if (s.includes("DEGRADED")) return "degraded";
  if (s.includes("DRAINING")) return "draining";
  if (s.includes("UNAVAILABLE")) return "unavailable";
  return "unspecified";
}

function mapSeverity(raw: unknown): AlertSeverity {
  const s = String(raw ?? "").toUpperCase();
  if (s === "P0" || s === "CRITICAL") return "P0";
  if (s === "P1" || s === "HIGH" || s === "WARN" || s === "WARNING") return "P1";
  return "P2";
}

function mapProposalStatus(raw: unknown): ProposalStatus {
  const s = String(raw ?? "").toLowerCase();
  if (s === "releasing" || s === "deployed" || s === "rolled_back" || s === "rejected") return s;
  return "pending_review";
}

interface RawRecord {
  [key: string]: unknown;
}

export interface SnapshotLoadResult {
  readonly snapshot: AdminSnapshot;
  readonly source: "live" | "empty" | "error";
  readonly warning?: string;
  readonly errors: readonly string[];
  readonly unauthorized?: boolean;
}

function isUnauthorizedError(reason: unknown): boolean {
  return Boolean(reason && typeof reason === "object" && (reason as RpcError).status === 401);
}

function formatSettledError(label: string, reason: unknown): string {
  const msg = reason instanceof Error ? reason.message : "请求失败";
  return `${label}: ${msg}`;
}

export async function fetchAdminSnapshot(accessToken?: string): Promise<SnapshotLoadResult> {
  const empty = createEmptyAdminSnapshot();
  if (!accessToken) {
    return {
      snapshot: empty,
      source: "empty",
      errors: [],
      warning: "当前未登录管理员会话，请点击右上角登录后同步网关实时数据。",
    };
  }

  const results = await Promise.allSettled([
    callConnectJson<{ services?: RawRecord[]; disks?: RawRecord[]; observedAtMs?: unknown }>(
      ADMIN_OPS_ROUTES.getSystemStatus,
      {},
      accessToken,
    ),
    callConnectJson<{ tables?: RawRecord[]; disks?: RawRecord[] }>(
      ADMIN_OPS_ROUTES.getDataCoverage,
      { databaseFilter: "echelonfi" },
      accessToken,
    ),
    callConnectJson<{ watermarks?: RawRecord[] }>(ADMIN_OPS_ROUTES.getSyncStatus, {}, accessToken),
    callConnectJson<{ rulesets?: RawRecord[] }>(
      ADMIN_RADAR_ROUTES.listFilterRulesets,
      {},
      accessToken,
    ),
    callConnectJson<{ sources?: RawRecord[] }>(
      ADMIN_INTEL_ROUTES.listIntelSources,
      {},
      accessToken,
    ),
    callConnectJson<{ items?: RawRecord[] }>(ADMIN_INTEL_ROUTES.listIntelTaxonomy, {}, accessToken),
    callConnectJson<{ configs?: RawRecord[] }>(
      ADMIN_OPS_ROUTES.listRuntimeConfigs,
      { activeOnly: true },
      accessToken,
    ),
    callConnectJson<{ skills?: RawRecord[] }>(
      ADMIN_DECISION_ROUTES.listPromptSkills,
      {},
      accessToken,
    ),
    callConnectJson<{ entries?: RawRecord[] }>(
      ADMIN_DECISION_ROUTES.listPromptCacheEntries,
      {},
      accessToken,
    ),
    callConnectJson<{ rounds?: RawRecord[] }>(
      ADMIN_OPS_ROUTES.listExperimentRounds,
      {},
      accessToken,
    ),
    callConnectJson<{ proposals?: RawRecord[] }>(ADMIN_OPS_ROUTES.listProposals, {}, accessToken),
    callConnectJson<{ alerts?: RawRecord[] }>(ADMIN_OPS_ROUTES.listAlertEvents, {}, accessToken),
    callConnectJson<{ items?: RawRecord[] }>(ADMIN_OPS_ROUTES.listDeadLetters, {}, accessToken),
  ]);

  const labels = [
    "GetSystemStatus",
    "GetDataCoverage",
    "GetSyncStatus",
    "ListFilterRulesets",
    "ListIntelSources",
    "ListIntelTaxonomy",
    "ListRuntimeConfigs",
    "ListPromptSkills",
    "ListPromptCacheEntries",
    "ListExperimentRounds",
    "ListProposals",
    "ListAlertEvents",
    "ListDeadLetters",
  ];

  let unauthorized = false;
  const errors: string[] = [];
  results.forEach((res, idx) => {
    if (res.status === "rejected") {
      if (isUnauthorizedError(res.reason)) unauthorized = true;
      errors.push(formatSettledError(labels[idx] ?? "RPC", res.reason));
    }
  });

  if (unauthorized) {
    return {
      snapshot: empty,
      source: "error",
      errors,
      unauthorized: true,
      warning: "管理员会话已失效或无权限（401），请重新登录。",
    };
  }

  const pick = <T>(idx: number, fallback: T): T => {
    const res = results[idx];
    return res && res.status === "fulfilled" ? (res.value as T) : fallback;
  };

  const sysStatus = pick<{ services?: RawRecord[]; disks?: RawRecord[]; observedAtMs?: unknown }>(
    0,
    {},
  );
  const coverage = pick<{ tables?: RawRecord[]; disks?: RawRecord[] }>(1, {});
  const syncStatus = pick<{ watermarks?: RawRecord[] }>(2, {});
  const rulesetsResp = pick<{ rulesets?: RawRecord[] }>(3, {});
  const sourcesResp = pick<{ sources?: RawRecord[] }>(4, {});
  const taxonomyResp = pick<{ items?: RawRecord[] }>(5, {});
  const configsResp = pick<{ configs?: RawRecord[] }>(6, {});
  const skillsResp = pick<{ skills?: RawRecord[] }>(7, {});
  const cacheResp = pick<{ entries?: RawRecord[] }>(8, {});
  const experimentsResp = pick<{ rounds?: RawRecord[] }>(9, {});
  const proposalsResp = pick<{ proposals?: RawRecord[] }>(10, {});
  const alertsResp = pick<{ alerts?: RawRecord[] }>(11, {});
  const dlqResp = pick<{ items?: RawRecord[] }>(12, {});

  const services: ServiceStatusView[] = (sysStatus.services ?? []).map((s) => ({
    serviceName: String(s.serviceName ?? "unknown"),
    instanceId: String(s.instanceId ?? "—"),
    status: mapServiceStatus(s.status),
    buildSha: String(s.buildSha ?? "—"),
    configDigest: String(s.configDigest ?? "—"),
    startedAtMs: parseNumber(s.startedAtMs),
    version: s.version ? String(s.version) : undefined,
  }));

  const rawDisks = (coverage.disks ?? []).length > 0 ? coverage.disks : sysStatus.disks;
  const disks: DiskWatermarkView[] = (rawDisks ?? []).map((d) => {
    const rawHost = d.hostFreePct;
    const hostFreePct =
      rawHost !== undefined && rawHost !== null && String(rawHost).trim() !== ""
        ? parseNumber(rawHost)
        : null;
    return normalizeDiskWatermark({
      diskName: String(d.diskName ?? "disk"),
      mountPath: String(d.mountPath ?? "/"),
      totalBytes: parseNumber(d.totalBytes),
      freeBytes: parseNumber(d.freeBytes),
      chFreePct: parseNumber(d.chFreePct, parseNumber(d.effectiveFreePct, 0)),
      hostFreePct,
    });
  });

  const tables: TableStorageView[] = (coverage.tables ?? []).map((t) => ({
    database: String(t.database ?? "echelonfi"),
    tableName: String(t.tableName ?? "—"),
    approxRows: parseNumber(t.approxRows),
    bytesOnDisk: parseNumber(t.bytesOnDisk),
    bytesUncompressed: parseNumber(t.bytesUncompressed),
    compressRatio: String(t.compressRatio ?? "—"),
    activeParts: parseNumber(t.activeParts),
    minPartitionTimeMs: parseNumber(t.minPartitionTimeMs),
    maxPartitionTimeMs: parseNumber(t.maxPartitionTimeMs),
    lastModifiedAtMs: parseNumber(t.lastModifiedAtMs),
  }));

  const watermarks: SyncWatermarkView[] = (syncStatus.watermarks ?? []).map((w) => ({
    taskType: String(w.taskType ?? "—"),
    shardId: String(w.shardId ?? "global"),
    network: String(w.network ?? "NETWORK_MODE_MAINNET") as NetworkModeLabel,
    watermarkTimeMs: parseNumber(w.watermarkTimeMs),
    ownerInstanceId: String(w.ownerInstanceId ?? "—"),
    leaseExpiresAtMs: parseNumber(w.leaseExpiresAtMs),
    updatedAtMs: parseNumber(w.updatedAtMs),
  }));

  const rulesets: RulesetView[] = (rulesetsResp.rulesets ?? []).map((r) => ({
    rulesetHash: String(r.rulesetHash ?? ""),
    name: String(r.name ?? "未命名规则集"),
    description: String(r.description ?? ""),
    status: String(r.status ?? "draft"),
    preFilterConfigJson: String(r.preFilterConfigJson ?? "{}"),
    antiCheatThresholdsJson: String(r.antiCheatThresholdsJson ?? "{}"),
    copyabilityWeightsJson: String(r.copyabilityWeightsJson ?? "{}"),
    styleClassifierConfigJson: String(r.styleClassifierConfigJson ?? "{}"),
    oosValidationSummaryJson: String(r.oosValidationSummaryJson ?? "{}"),
    parentHash: String(r.parentHash ?? ""),
    activatedAtMs: parseNumber(r.activatedAtMs),
    createdAtMs: parseNumber(r.createdAtMs),
  }));

  const intelSources: IntelSourceView[] = (sourcesResp.sources ?? []).map((s) => ({
    sourceKey: String(s.sourceKey ?? ""),
    sourceCategory: String(s.sourceCategory ?? "general"),
    lang: String(s.lang ?? "en"),
    sourceUrl: String(s.sourceUrl ?? ""),
    pollIntervalSec: parseNumber(s.pollIntervalSec, 60),
    pubLagMs: parseNumber(s.pubLagMs),
    enabled: Boolean(s.enabled),
    lastStatus: String(s.lastStatus ?? "unknown"),
    lastFetchedAtMs: parseNumber(s.lastFetchedAtMs),
  }));

  const intelTaxonomies: IntelTaxonomyView[] = (taxonomyResp.items ?? []).map((t) => ({
    eventCategory: String(t.eventCategory ?? ""),
    defaultImpactScope: String(t.defaultImpactScope ?? "market_wide"),
    defaultPubLagMs: parseNumber(t.defaultPubLagMs),
    riskWeight: String(t.riskWeight ?? "0"),
    defaultSeverity: String(t.defaultSeverity ?? "P2"),
    isActive: Boolean(t.isActive),
  }));

  const runtimeConfigs: RuntimeConfigView[] = (configsResp.configs ?? []).map((c) => ({
    configNamespace: String(c.configNamespace ?? ""),
    configDigest: String(c.configDigest ?? ""),
    applyMode: c.applyMode === "code_release" ? "code_release" : "config_hot_reload",
    payloadJson: String(c.payloadJson ?? "{}"),
    isActive: Boolean(c.isActive),
    status: String(c.status ?? "active"),
    description: String(c.description ?? ""),
    updatedBy: String(c.updatedBy ?? ""),
    reason: String(c.reason ?? ""),
    activatedAtMs: parseNumber(c.activatedAtMs),
    createdAtMs: parseNumber(c.createdAtMs),
  }));

  const promptSkills: PromptSkillView[] = (skillsResp.skills ?? []).map((sk) => ({
    skillId: String(sk.skillId ?? ""),
    skillDigest: String(sk.skillDigest ?? ""),
    title: String(sk.title ?? ""),
    contentMarkdown: String(sk.contentMarkdown ?? ""),
    isActive: Boolean(sk.isActive),
    updatedAtMs: parseNumber(sk.updatedAtMs),
  }));

  const promptCacheEntries: PromptCacheEntryView[] = (cacheResp.entries ?? []).map((e) => ({
    promptHash: String(e.promptHash ?? ""),
    modelName: String(e.modelName ?? "—"),
    questionsHash: String(e.questionsHash ?? ""),
    hitCount: parseNumber(e.hitCount),
    sizeBytes: e.sizeBytes !== undefined && e.sizeBytes !== null ? parseNumber(e.sizeBytes) : null,
    cachedAtMs: parseNumber(e.cachedAtMs),
    lastHitAtMs: parseNumber(e.lastHitAtMs),
  }));

  const experiments: ExperimentRoundView[] = (experimentsResp.rounds ?? []).map((r) => ({
    roundId: String(r.roundId ?? ""),
    roundCode: String(r.roundCode ?? ""),
    experimentType: String(r.experimentType ?? ""),
    datasetSplit: String(r.datasetSplit ?? "validation"),
    holdoutConsumed: Boolean(r.holdoutConsumed),
    koiRulesetHash: String(r.koiRulesetHash ?? ""),
    status: String(r.status ?? "completed"),
    leakageAuditPassed: Boolean(r.leakageAuditPassed),
    overfitCheckPassed: Boolean(r.overfitCheckPassed),
    hypothesis: String(r.hypothesis ?? ""),
    conclusion: String(r.conclusion ?? ""),
    reviewerNote: typeof r.reviewerNote === "string" ? r.reviewerNote : "",
    wikiPagePath: String(r.wikiPagePath ?? ""),
    createdAtMs: parseNumber(r.createdAtMs),
    completedAtMs: parseNumber(r.completedAtMs),
  }));

  const proposals: ProposalView[] = (proposalsResp.proposals ?? []).map((p) => ({
    proposalId: String(p.proposalId ?? ""),
    roundId: String(p.roundId ?? ""),
    targetService: String(p.targetService ?? ""),
    proposalType: String(p.proposalType ?? ""),
    title: String(p.title ?? ""),
    status: mapProposalStatus(p.status),
    targetArtifactDigest: String(p.targetArtifactDigest ?? ""),
    baselineArtifactDigest: String(p.baselineArtifactDigest ?? ""),
    gitBranch: String(p.gitBranch ?? ""),
    prUrl: String(p.prUrl ?? ""),
    gitCommitSha: String(p.gitCommitSha ?? ""),
    prevCommitSha: String(p.prevCommitSha ?? ""),
    deployedImageTag: String(p.deployedImageTag ?? ""),
    diffSummaryJson: String(p.diffSummaryJson ?? "{}"),
    metricsComparisonJson: String(p.metricsComparisonJson ?? "{}"),
    reviewedBy: String(p.reviewedBy ?? ""),
    reviewComment: String(p.reviewComment ?? ""),
    createdAtMs: parseNumber(p.createdAtMs),
    updatedAtMs: parseNumber(p.updatedAtMs),
  }));

  const alerts: AlertEventView[] = (alertsResp.alerts ?? []).map((a) => ({
    alertId: String(a.alertId ?? ""),
    dedupKey: String(a.dedupKey ?? ""),
    severity: mapSeverity(a.severity),
    sourceService: String(a.sourceService ?? ""),
    category: String(a.category ?? ""),
    title: String(a.title ?? ""),
    summary: String(a.summary ?? ""),
    status: a.status === "acknowledged" || a.status === "resolved" ? a.status : "open",
    occurrenceCount: parseNumber(a.occurrenceCount, 1),
    suppressedCount: parseNumber(a.suppressedCount),
    acknowledgedBy: String(a.acknowledgedBy ?? ""),
    firstSeenAtMs: parseNumber(a.firstSeenAtMs),
    lastSeenAtMs: parseNumber(a.lastSeenAtMs),
  }));

  const deadLetters: DeadLetterView[] = (dlqResp.items ?? []).map((d) => ({
    id: String(d.id ?? ""),
    eventId: String(d.eventId ?? ""),
    originalStream: String(d.originalStream ?? "DLQ_EVENTS"),
    originalSubject: String(d.originalSubject ?? ""),
    consumerName: String(d.consumerName ?? ""),
    contractDigest: String(d.contractDigest ?? ""),
    schemaFingerprint: String(d.schemaFingerprint ?? ""),
    failureReason: String(d.failureReason ?? ""),
    deliverCount: parseNumber(d.deliverCount, 1),
    status: d.status === "replayed" || d.status === "discarded" ? d.status : "pending",
    replayedBy: String(d.replayedBy ?? ""),
    createdAtMs: parseNumber(d.createdAtMs),
    replayedAtMs: parseNumber(d.replayedAtMs),
  }));

  const allFailed = errors.length === results.length;
  return {
    source: allFailed ? "error" : "live",
    errors,
    warning:
      errors.length > 0
        ? `部分管理接口拉取失败（${errors.length}/${results.length}）：${errors.join("；")}`
        : undefined,
    snapshot: {
      observedAtMs: parseNumber(sysStatus.observedAtMs, Date.now()),
      services,
      disks,
      tables,
      watermarks,
      coinSync: null,
      rulesets,
      candidates: [],
      intelSources,
      intelTaxonomies,
      runtimeConfigs,
      promptSkills,
      promptCacheEntries,
      geminiQuota: null,
      experiments,
      proposals,
      alerts,
      deadLetters,
      agents: [],
    },
  };
}

export function buildApproveProposalPayload(params: {
  readonly proposalId: string;
  readonly expectedDigest: string;
  readonly reason: string;
}): Record<string, unknown> {
  return {
    proposalId: params.proposalId,
    decision: "PROPOSAL_DECISION_APPROVE",
    reason: params.reason.trim(),
    expectedDigest: params.expectedDigest.trim(),
  };
}

export function buildRuntimeConfigUpdatePayload(params: {
  readonly configNamespace: string;
  readonly expectedConfigDigest: string;
  readonly payloadJson: string;
  readonly reason: string;
}): Record<string, unknown> {
  return {
    configNamespace: params.configNamespace,
    expectedConfigDigest: params.expectedConfigDigest,
    applyMode: "config_hot_reload",
    payloadJson: params.payloadJson,
    reason: params.reason.trim(),
  };
}

export function buildReplayDeadLetterPayload(params: {
  readonly deadLetterId: string;
  readonly note: string;
  readonly idempotencyKey?: string;
}): Record<string, unknown> {
  return {
    deadLetterId: params.deadLetterId,
    idempotencyKey: params.idempotencyKey ?? makeIdempotencyKey("dlq-replay"),
    note: params.note.trim(),
  };
}

export function buildForceRotateAgentPayload(params: {
  readonly accountId: string;
  readonly executionNetwork: NetworkModeLabel;
  readonly reason: string;
  readonly idempotencyKey?: string;
}): Record<string, unknown> {
  return {
    accountId: params.accountId,
    executionNetwork: params.executionNetwork,
    reason: params.reason.trim(),
    idempotencyKey: params.idempotencyKey ?? makeIdempotencyKey("agent-rotate"),
  };
}

export const adminMutations = {
  triggerRadarRescore: (
    params: { signalNetwork: NetworkModeLabel; rulesetHash: string; reason: string },
    accessToken?: string,
  ) =>
    callConnectJson(
      ADMIN_RADAR_ROUTES.triggerRadarRescore,
      {
        signalNetwork: params.signalNetwork,
        rulesetHash: params.rulesetHash,
        reason: params.reason,
        idempotencyKey: makeIdempotencyKey("radar-rescore"),
      },
      accessToken,
    ),

  updateRuntimeConfig: (
    params: {
      configNamespace: string;
      expectedConfigDigest: string;
      payloadJson: string;
      reason: string;
    },
    accessToken?: string,
  ) =>
    callConnectJson<{ configDigest?: string; updatedAtMs?: unknown }>(
      ADMIN_OPS_ROUTES.updateRuntimeConfig,
      buildRuntimeConfigUpdatePayload(params),
      accessToken,
    ),

  activatePromptSkill: (skill: PromptSkillView, reason: string, accessToken?: string) =>
    callConnectJson(
      ADMIN_DECISION_ROUTES.upsertPromptSkill,
      {
        skillId: skill.skillId,
        title: skill.title,
        contentMarkdown: skill.contentMarkdown,
        activate: true,
        reason,
      },
      accessToken,
    ),

  submitReleaseProposal: (
    params: {
      targetService: string;
      targetVersion: string;
      gitCommitSha: string;
      prevCommitSha?: string;
      title: string;
      summary?: string;
      proposalType?: string;
    },
    accessToken?: string,
  ) =>
    callConnectJson<{ proposal?: RawRecord }>(
      ADMIN_OPS_ROUTES.submitReleaseProposal,
      {
        targetService: params.targetService,
        targetVersion: params.targetVersion.trim(),
        gitCommitSha: params.gitCommitSha.trim(),
        prevCommitSha: params.prevCommitSha?.trim() ?? "",
        title: params.title.trim(),
        summary: params.summary?.trim() ?? "",
        proposalType: params.proposalType ?? "service_release",
      },
      accessToken,
    ),

  approveProposal: (
    params: { proposalId: string; expectedDigest: string; reason: string },
    accessToken?: string,
  ) =>
    callConnectJson(
      ADMIN_OPS_ROUTES.approveProposal,
      buildApproveProposalPayload(params),
      accessToken,
    ),

  rejectProposal: (params: { proposalId: string; reason: string }, accessToken?: string) =>
    callConnectJson(
      ADMIN_OPS_ROUTES.rejectProposal,
      { proposalId: params.proposalId, reason: params.reason.trim() },
      accessToken,
    ),

  rollbackProposal: (params: { proposalId: string; reason: string }, accessToken?: string) =>
    callConnectJson(
      ADMIN_OPS_ROUTES.rollbackModel,
      { proposalId: params.proposalId, reason: params.reason.trim() },
      accessToken,
    ),

  ackAlertEvent: (params: { alertId: string; note: string }, accessToken?: string) =>
    callConnectJson(
      ADMIN_OPS_ROUTES.ackAlertEvent,
      { alertId: params.alertId, note: params.note.trim() },
      accessToken,
    ),

  replayDeadLetter: (params: { deadLetterId: string; note: string }, accessToken?: string) =>
    callConnectJson(
      ADMIN_OPS_ROUTES.replayDeadLetter,
      buildReplayDeadLetterPayload(params),
      accessToken,
    ),

  forceRotateAgent: (
    params: { accountId: string; executionNetwork: NetworkModeLabel; reason: string },
    accessToken?: string,
  ) =>
    callConnectJson(
      ADMIN_OPS_ROUTES.forceRotateAgent,
      buildForceRotateAgentPayload(params),
      accessToken,
    ),
};
