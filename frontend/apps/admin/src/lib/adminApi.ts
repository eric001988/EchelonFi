import {
  ADMIN_DECISION_ROUTES,
  ADMIN_INTEL_ROUTES,
  ADMIN_OPS_ROUTES,
  ADMIN_RADAR_ROUTES,
} from "@echelonfi/proto-client/admin";
import { PUBLIC_AUTH_ROUTES } from "@echelonfi/proto-client/public";
import type {
  AdminBacktestJobView,
  AdminExecutionView,
  AdminOrderView,
  AdminSession,
  AdminSignalView,
  AdminSnapshot,
  AdminSubscriptionView,
  AlertEventView,
  AlertSeverity,
  BacktestAssetsPageView,
  BacktestJobProgressView,
  BuilderFeeConfigView,
  BusinessOverviewView,
  CopyTradeOverviewView,
  DeadLetterView,
  DiskWatermarkView,
  ExperimentRoundView,
  IntelSourceView,
  IntelTaxonomyView,
  LiveTaskView,
  NatsStreamView,
  NetworkBusinessSummaryView,
  NetworkModeLabel,
  OutboxSummaryView,
  PagedResult,
  PipelineProgressView,
  PromptCacheEntryView,
  PromptSkillView,
  ProposalStatus,
  ProposalView,
  RadarCandidateAdminView,
  RadarFunnelView,
  RadarPoolEventView,
  RulesetView,
  RuntimeActivityView,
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
  timeoutMs = 15_000,
): Promise<TResp> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let resp: Response;
  try {
    resp = await fetchImpl(route, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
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

export async function refreshAdminSession(
  refreshToken: string,
  currentSession: AdminSession,
): Promise<AdminSession> {
  const resp = await callConnectJson<{
    accessToken?: string;
    expiresAtMs?: string | number;
    roles?: string[];
  }>(PUBLIC_AUTH_ROUTES.refreshSession, { refreshToken });
  if (!resp.accessToken) {
    throw makeRpcError("会话续期失败，请重新登录", 401, "unauthenticated");
  }
  return {
    ...currentSession,
    accessToken: resp.accessToken,
    expiresAtMs: parseNumber(resp.expiresAtMs),
    roles: resp.roles && resp.roles.length > 0 ? resp.roles : currentSession.roles,
  };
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
  readonly forbidden?: boolean;
}

function isUnauthorizedError(reason: unknown): boolean {
  return Boolean(reason && typeof reason === "object" && (reason as RpcError).status === 401);
}

function isForbiddenError(reason: unknown): boolean {
  if (!reason || typeof reason !== "object") return false;
  if ((reason as RpcError).status === 403) return true;
  const msg = reason instanceof Error ? reason.message.toLowerCase() : "";
  return msg.includes("admin role required") || msg.includes("permission_denied");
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
    "ListAlertEvents",
    "ListDeadLetters",
  ];

  let unauthorized = false;
  let forbidden = false;
  const errors: string[] = [];
  results.forEach((res, idx) => {
    if (res.status === "rejected") {
      if (isUnauthorizedError(res.reason)) unauthorized = true;
      if (isForbiddenError(res.reason)) forbidden = true;
      errors.push(formatSettledError(labels[idx] ?? "RPC", res.reason));
    }
  });

  if (unauthorized) {
    return {
      snapshot: empty,
      source: "error",
      errors,
      unauthorized: true,
      warning: "管理员会话已失效（401），请重新登录。",
    };
  }
  if (forbidden) {
    return {
      snapshot: empty,
      source: "error",
      errors,
      forbidden: true,
      warning: "当前钱包未授予管理员权限（403），请联系管理员将其加入 ADMIN_WALLETS 白名单后重新签名。",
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
  const alertsResp = pick<{ alerts?: RawRecord[] }>(9, {});
  const dlqResp = pick<{ items?: RawRecord[] }>(10, {});
  const experimentsResp: { rounds?: RawRecord[] } = {};
  const proposalsResp: { proposals?: RawRecord[] } = {};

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
    status: a.status === "acknowledged" || a.status === "resolved" ? a.status : "firing",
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
    status:
      d.status === "replayed" || d.status === "ignored" || d.status === "open" ? d.status : "open",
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

  updateBuilderFeeConfig: (
    params: UpdateBuilderFeeConfigParams,
    accessToken?: string,
  ) => updateBuilderFeeConfig(params, accessToken),
};

export const BUILDER_FEE_NAMESPACE_PREFIX = "engine.builder_fee.";

export function isBuilderFeeNamespace(ns: string): boolean {
  return ns.trim().startsWith(BUILDER_FEE_NAMESPACE_PREFIX);
}

export function validateBuilderAddressDraft(
  raw: string,
  otherNetworkAddress?: string,
): { readonly valid: boolean; readonly error?: string; readonly normalized?: string } {
  const addr = raw.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
    return { valid: false, error: "地址格式无效，须为 42 位 0x 开头的十六进制地址" };
  }
  const lower = addr.toLowerCase();
  if (lower === "0x0000000000000000000000000000000000000000") {
    return { valid: false, error: "禁止将收款地址设置为零地址" };
  }
  if (lower === "0x000000000000000000000000000000000000dead") {
    return { valid: false, error: "禁止将收款地址设置为销毁地址" };
  }
  if (
    otherNetworkAddress &&
    otherNetworkAddress.trim() !== "" &&
    otherNetworkAddress.trim().toLowerCase() === lower
  ) {
    return { valid: false, error: "禁止与另一网络复用同一 Builder 收款地址" };
  }
  return { valid: true, normalized: addr };
}

export function buildBuilderFeeSignMessage(params: {
  readonly network: "mainnet" | "testnet";
  readonly enabled: boolean;
  readonly activeAddress: string;
  readonly feeTenthsBps: number;
  readonly graceDays: number;
  readonly forceRevokePrevious: boolean;
  readonly expectedConfigDigest: string;
  readonly timestampIso?: string;
}): string {
  const ts = params.timestampIso ?? new Date().toISOString();
  return [
    "EchelonFi Builder Fee Config Change Confirmation",
    `network: ${params.network}`,
    `enabled: ${params.enabled ? "true" : "false"}`,
    `active_address: ${params.activeAddress.trim()}`,
    `fee_tenths_bps: ${params.feeTenthsBps}`,
    `grace_days: ${params.graceDays}`,
    `force_revoke_previous: ${params.forceRevokePrevious ? "true" : "false"}`,
    `expected_config_digest: ${params.expectedConfigDigest}`,
    `timestamp: ${ts}`,
  ].join("\n");
}

export interface UpdateBuilderFeeConfigParams {
  readonly executionNetwork: NetworkModeLabel;
  readonly enabled: boolean;
  readonly activeAddress: string;
  readonly feeTenthsBps: number;
  readonly graceDays: number;
  readonly forceRevokePrevious: boolean;
  readonly expectedConfigDigest: string;
  readonly reason: string;
  readonly adminSignMessage: string;
  readonly adminSignature: string;
  readonly idempotencyKey?: string;
}

export function buildUpdateBuilderFeePayload(
  params: UpdateBuilderFeeConfigParams,
): Record<string, unknown> {
  return {
    executionNetwork: params.executionNetwork,
    enabled: params.enabled,
    activeAddress: params.activeAddress.trim(),
    feeTenthsBps: params.feeTenthsBps,
    graceDays: params.graceDays,
    forceRevokePrevious: params.forceRevokePrevious,
    expectedConfigDigest: params.expectedConfigDigest,
    reason: params.reason.trim(),
    adminSignMessage: params.adminSignMessage,
    adminSignature: params.adminSignature.trim(),
    idempotencyKey: params.idempotencyKey ?? makeIdempotencyKey("builder-fee-cfg"),
  };
}

function mapNetworkMode(raw: unknown, fallback: NetworkModeLabel): NetworkModeLabel {
  const s = String(raw ?? "");
  if (s.includes("TESTNET") || raw === 2) return "NETWORK_MODE_TESTNET";
  if (s.includes("MAINNET") || raw === 1) return "NETWORK_MODE_MAINNET";
  return fallback;
}

function mapBuilderFeeConfig(
  raw: RawRecord | undefined,
  fallbackNet: NetworkModeLabel,
): BuilderFeeConfigView | null {
  if (!raw) return null;
  const prevRaw = Array.isArray(raw.previousAddresses) ? raw.previousAddresses : [];
  return {
    executionNetwork: mapNetworkMode(raw.executionNetwork, fallbackNet),
    enabled: Boolean(raw.enabled),
    activeAddress: String(raw.activeAddress ?? ""),
    previousAddresses: prevRaw.map((v) => String(v)),
    feeTenthsBps: parseNumber(raw.feeTenthsBps),
    graceDays: parseNumber(raw.graceDays, 60),
    configDigest: String(raw.configDigest ?? ""),
    updatedBy: String(raw.updatedBy ?? ""),
    activatedAtMs: parseNumber(raw.activatedAtMs),
  };
}

function mapNetworkBusinessSummary(
  raw: RawRecord | undefined,
  fallbackNet: NetworkModeLabel,
): NetworkBusinessSummaryView {
  const cfgRaw =
    raw?.builderFeeConfig && typeof raw.builderFeeConfig === "object"
      ? (raw.builderFeeConfig as RawRecord)
      : undefined;
  return {
    executionNetwork: mapNetworkMode(raw?.executionNetwork, fallbackNet),
    executionsSyncReady: Boolean(raw?.executionsSyncReady),
    executionCount: parseNumber(raw?.executionCount),
    totalVolumeUsdc: String(raw?.totalVolumeUsdc ?? "0"),
    totalFeeUsdc: String(raw?.totalFeeUsdc ?? "0"),
    totalBuilderFeeUsdc: String(raw?.totalBuilderFeeUsdc ?? "0"),
    activeSubscriptions: parseNumber(raw?.activeSubscriptions),
    uniqueActiveAccounts: parseNumber(raw?.uniqueActiveAccounts),
    configuredMarginUsdc: String(raw?.configuredMarginUsdc ?? "0"),
    builderFeeConfig: mapBuilderFeeConfig(cfgRaw, fallbackNet),
    chainClaimedRewardsUsdc: String(raw?.chainClaimedRewardsUsdc ?? "0"),
    chainUnclaimedRewardsUsdc: String(raw?.chainUnclaimedRewardsUsdc ?? "0"),
    chainBuilderRewardsUsdc: String(raw?.chainBuilderRewardsUsdc ?? "0"),
    builderAccountValueUsdc: String(raw?.builderAccountValueUsdc ?? "0"),
    builderAbstraction: String(raw?.builderAbstraction ?? ""),
    builderAccountHealthy: Boolean(raw?.builderAccountHealthy),
    reconcileError: String(raw?.reconcileError ?? ""),
    approvalApprovedCurrent: parseNumber(raw?.approvalApprovedCurrent),
    approvalApprovedLegacy: parseNumber(raw?.approvalApprovedLegacy),
    approvalUnapproved: parseNumber(raw?.approvalUnapproved),
    totalOrderCount: parseNumber(raw?.totalOrderCount),
    addressRewards: Array.isArray(raw?.addressRewards)
      ? (raw.addressRewards as RawRecord[]).map((item) => ({
          address: String(item.address ?? ""),
          isActive: Boolean(item.isActive),
          claimedRewardsUsdc: String(item.claimedRewardsUsdc ?? "0"),
          unclaimedRewardsUsdc: String(item.unclaimedRewardsUsdc ?? "0"),
          builderRewardsUsdc: String(item.builderRewardsUsdc ?? "0"),
          accountValueUsdc: String(item.accountValueUsdc ?? "0"),
          reconcileError: String(item.reconcileError ?? ""),
        }))
      : [],
  };
}

export async function fetchBusinessOverview(
  accessToken: string,
  windowHours = 0,
): Promise<BusinessOverviewView> {
  const resp = await callConnectJson<{
    mainnet?: RawRecord;
    testnet?: RawRecord;
    observedAtMs?: unknown;
  }>(ADMIN_OPS_ROUTES.getBusinessOverview, { windowHours }, accessToken);
  return {
    mainnet: mapNetworkBusinessSummary(resp.mainnet, "NETWORK_MODE_MAINNET"),
    testnet: mapNetworkBusinessSummary(resp.testnet, "NETWORK_MODE_TESTNET"),
    observedAtMs: parseNumber(resp.observedAtMs, Date.now()),
  };
}

export async function updateBuilderFeeConfig(
  params: UpdateBuilderFeeConfigParams,
  accessToken?: string,
): Promise<{
  readonly config: BuilderFeeConfigView | null;
  readonly auditEventId: string;
  readonly alertFired: boolean;
  readonly updatedAtMs: number;
}> {
  const resp = await callConnectJson<{
    config?: RawRecord;
    auditEventId?: string;
    alertFired?: boolean;
    updatedAtMs?: unknown;
  }>(ADMIN_OPS_ROUTES.updateBuilderFeeConfig, buildUpdateBuilderFeePayload(params), accessToken);
  return {
    config: mapBuilderFeeConfig(resp.config, params.executionNetwork),
    auditEventId: String(resp.auditEventId ?? ""),
    alertFired: Boolean(resp.alertFired),
    updatedAtMs: parseNumber(resp.updatedAtMs, Date.now()),
  };
}

export async function fetchRuntimeActivity(accessToken: string): Promise<RuntimeActivityView> {
  const resp = await callConnectJson<{
    pipelines?: RawRecord[];
    liveTasks?: RawRecord[];
    natsStreams?: RawRecord[];
    outboxSummary?: RawRecord;
    backtestJobs?: RawRecord[];
    observedAtMs?: unknown;
  }>(ADMIN_OPS_ROUTES.getRuntimeActivity, {}, accessToken);

  const pipelines: PipelineProgressView[] = (resp.pipelines ?? []).map((p) => ({
    pipelineKey: String(p.pipelineKey ?? ""),
    label: String(p.label ?? ""),
    serviceName: String(p.serviceName ?? ""),
    network: String(p.network ?? "mainnet"),
    status: String(p.status ?? "idle"),
    unit: String(p.unit ?? ""),
    completed: parseNumber(p.completed),
    denominator: parseNumber(p.denominator),
    hasDenominator: Boolean(p.hasDenominator),
    truncatedCount: parseNumber(p.truncatedCount),
    failedCount: parseNumber(p.failedCount),
    ratePerMin: parseNumber(p.ratePerMin),
    etaSeconds: parseNumber(p.etaSeconds),
    hasEta: Boolean(p.hasEta),
    rateLimitReason: String(p.rateLimitReason ?? ""),
    backoffUntilMs: parseNumber(p.backoffUntilMs),
    lastError: String(p.lastError ?? ""),
    lastCycleAtMs: parseNumber(p.lastCycleAtMs),
    updatedAtMs: parseNumber(p.updatedAtMs),
    metaJson: String(p.metaJson ?? "{}"),
  }));

  const liveTasks: LiveTaskView[] = (resp.liveTasks ?? []).map((t) => ({
    service: String(t.service ?? ""),
    taskKey: String(t.taskKey ?? ""),
    state: String(t.state ?? "idle"),
    currentBatch: String(t.currentBatch ?? ""),
    progressDone: parseNumber(t.progressDone),
    progressTotal: parseNumber(t.progressTotal),
    hasTotal: Boolean(t.hasTotal),
    ratePerMin: parseNumber(t.ratePerMin),
    backlog: parseNumber(t.backlog),
    lastHeartbeatMs: parseNumber(t.lastHeartbeatMs),
    lastSuccessMs: parseNumber(t.lastSuccessMs),
    lastError: String(t.lastError ?? ""),
    retryBackoffUntilMs: parseNumber(t.retryBackoffUntilMs),
  }));

  const natsStreams: NatsStreamView[] = (resp.natsStreams ?? []).map((s) => ({
    name: String(s.name ?? ""),
    messages: parseNumber(s.messages),
    bytes: parseNumber(s.bytes),
    consumers: (Array.isArray(s.consumers) ? s.consumers : []).map((c) => {
      const cr = c as RawRecord;
      return {
        name: String(cr.name ?? ""),
        numPending: parseNumber(cr.numPending),
        numAckPending: parseNumber(cr.numAckPending),
        numRedelivered: parseNumber(cr.numRedelivered),
        numWaiting: parseNumber(cr.numWaiting),
        isOrphan: Boolean(cr.isOrphan),
      };
    }),
  }));

  const outboxSummary: OutboxSummaryView | null = resp.outboxSummary
    ? {
        pendingCount: parseNumber(resp.outboxSummary.pendingCount),
        sendingCount: parseNumber(resp.outboxSummary.sendingCount),
        deadCount: parseNumber(resp.outboxSummary.deadCount),
        oldestPendingSec: parseNumber(resp.outboxSummary.oldestPendingSec),
      }
    : null;

  const backtestJobs: BacktestJobProgressView[] = (resp.backtestJobs ?? []).map((j) => ({
    jobId: String(j.jobId ?? ""),
    name: String(j.name ?? ""),
    network: String(j.network ?? ""),
    status: String(j.status ?? ""),
    progressPct: String(j.progressPct ?? "0"),
    processedEvents: parseNumber(j.processedEvents),
    totalEventsEst: parseNumber(j.totalEventsEst),
    ownerInstanceId: String(j.ownerInstanceId ?? ""),
    errorMessage: String(j.errorMessage ?? ""),
    updatedAtMs: parseNumber(j.updatedAtMs),
  }));

  return {
    pipelines,
    liveTasks,
    natsStreams,
    outboxSummary,
    backtestJobs,
    observedAtMs: parseNumber(resp.observedAtMs, Date.now()),
  };
}

export async function fetchCopyTradeOverview(
  params: {
    readonly executionNetwork?: "" | "mainnet" | "testnet";
    readonly statusFilter?: string;
    readonly query?: string;
    readonly limit?: number;
  },
  accessToken: string,
): Promise<CopyTradeOverviewView> {
  const executionNetwork =
    params.executionNetwork === "mainnet"
      ? "NETWORK_MODE_MAINNET"
      : params.executionNetwork === "testnet"
        ? "NETWORK_MODE_TESTNET"
        : "NETWORK_MODE_UNSPECIFIED";
  const resp = await callConnectJson<{
    summary?: RawRecord;
    subscriptions?: RawRecord[];
    signals?: RawRecord[];
    orders?: RawRecord[];
    executions?: RawRecord[];
    observedAtMs?: unknown;
  }>(
    ADMIN_OPS_ROUTES.getCopyTradeOverview,
    {
      executionNetwork,
      statusFilter: params.statusFilter ?? "",
      query: params.query ?? "",
      limit: params.limit ?? 30,
    },
    accessToken,
  );
  const sumRaw = resp.summary ?? {};
  const subscriptions: AdminSubscriptionView[] = (resp.subscriptions ?? []).map((s) => ({
    id: String(s.id ?? ""),
    userWallet: String(s.userWallet ?? ""),
    copyAccountAddress: String(s.copyAccountAddress ?? ""),
    whaleAddress: String(s.whaleAddress ?? ""),
    signalNetwork: String(s.signalNetwork ?? ""),
    executionNetwork: String(s.executionNetwork ?? ""),
    status: String(s.status ?? ""),
    copyMode: String(s.copyMode ?? ""),
    followDirection: String(s.followDirection ?? "forward"),
    fixedMarginUsdc: String(s.fixedMarginUsdc ?? "0"),
    proportionalRatio: String(s.proportionalRatio ?? "0"),
    maxLeverage: parseNumber(s.maxLeverage),
    riskPreference: String(s.riskPreference ?? ""),
    decisionEnabled: Boolean(s.decisionEnabled),
    createdAtMs: parseNumber(s.createdAtMs),
    updatedAtMs: parseNumber(s.updatedAtMs),
  }));
  const signals: AdminSignalView[] = (resp.signals ?? []).map((sig) => ({
    id: String(sig.id ?? ""),
    signalNetwork: String(sig.signalNetwork ?? ""),
    whaleAddress: String(sig.whaleAddress ?? ""),
    coin: String(sig.coin ?? ""),
    signalKind: String(sig.signalKind ?? ""),
    side: String(sig.side ?? ""),
    whalePx: String(sig.whalePx ?? "0"),
    whaleSz: String(sig.whaleSz ?? "0"),
    dispatchLane: String(sig.dispatchLane ?? ""),
    dispatchStatus: String(sig.dispatchStatus ?? ""),
    signalTimeMs: parseNumber(sig.signalTimeMs),
    createdAtMs: parseNumber(sig.createdAtMs),
  }));
  const orders: AdminOrderView[] = (resp.orders ?? []).map((o) => ({
    id: String(o.id ?? ""),
    subscriptionId: String(o.subscriptionId ?? ""),
    signalId: String(o.signalId ?? ""),
    userWallet: String(o.userWallet ?? ""),
    executionNetwork: String(o.executionNetwork ?? ""),
    accountAddr: String(o.accountAddr ?? ""),
    coin: String(o.coin ?? ""),
    leg: String(o.leg ?? ""),
    side: String(o.side ?? ""),
    orderType: String(o.orderType ?? ""),
    reduceOnly: Boolean(o.reduceOnly),
    limitPx: String(o.limitPx ?? "0"),
    requestedSz: String(o.requestedSz ?? "0"),
    filledSz: String(o.filledSz ?? "0"),
    avgFillPx: String(o.avgFillPx ?? ""),
    status: String(o.status ?? ""),
    decisionId: String(o.decisionId ?? ""),
    errorCode: String(o.errorCode ?? ""),
    errorMessage: String(o.errorMessage ?? ""),
    createdAtMs: parseNumber(o.createdAtMs),
    updatedAtMs: parseNumber(o.updatedAtMs),
  }));
  const executions: AdminExecutionView[] = (resp.executions ?? []).map((e) => ({
    id: String(e.id ?? ""),
    orderId: String(e.orderId ?? ""),
    subscriptionId: String(e.subscriptionId ?? ""),
    executionNetwork: String(e.executionNetwork ?? ""),
    accountAddr: String(e.accountAddr ?? ""),
    coin: String(e.coin ?? ""),
    side: String(e.side ?? ""),
    px: String(e.px ?? "0"),
    sz: String(e.sz ?? "0"),
    feeUsdc: String(e.feeUsdc ?? "0"),
    builderFeeUsdc: String(e.builderFeeUsdc ?? "0"),
    hlTid: parseNumber(e.hlTid),
    executedAtMs: parseNumber(e.executedAtMs),
  }));
  return {
    summary: {
      activeSubscriptions: parseNumber(sumRaw.activeSubscriptions),
      totalSubscriptions: parseNumber(sumRaw.totalSubscriptions),
      totalSignals: parseNumber(sumRaw.totalSignals),
      totalOrders: parseNumber(sumRaw.totalOrders),
      filledOrders: parseNumber(sumRaw.filledOrders),
      failedOrRejectedOrders: parseNumber(sumRaw.failedOrRejectedOrders),
      totalExecutions: parseNumber(sumRaw.totalExecutions),
      totalVolumeUsdc: String(sumRaw.totalVolumeUsdc ?? "0"),
      totalBuilderFeeUsdc: String(sumRaw.totalBuilderFeeUsdc ?? "0"),
    },
    subscriptions,
    signals,
    orders,
    executions,
    observedAtMs: parseNumber(resp.observedAtMs, Date.now()),
  };
}

export async function fetchBacktestAssets(
  params: {
    readonly statusFilter?: string;
    readonly networkFilter?: string;
    readonly query?: string;
    readonly cursor?: string;
    readonly limit?: number;
  },
  accessToken: string,
): Promise<BacktestAssetsPageView> {
  const resp = await callConnectJson<{
    summary?: RawRecord;
    jobs?: RawRecord[];
    pagination?: RawRecord;
    observedAtMs?: unknown;
  }>(
    ADMIN_OPS_ROUTES.listBacktestAssets,
    {
      statusFilter: params.statusFilter ?? "",
      networkFilter: params.networkFilter ?? "",
      query: params.query ?? "",
      pagination: {
        pageSize: params.limit ?? 30,
        cursor: params.cursor ?? "",
      },
    },
    accessToken,
  );
  const sumRaw = resp.summary ?? {};
  const pgRaw = resp.pagination ?? {};
  const jobs: AdminBacktestJobView[] = (resp.jobs ?? []).map((j) => ({
    jobId: String(j.jobId ?? ""),
    userId: String(j.userId ?? ""),
    userWallet: String(j.userWallet ?? ""),
    name: String(j.name ?? ""),
    network: String(j.network ?? "mainnet"),
    datasetSplit: String(j.datasetSplit ?? "validation"),
    status: String(j.status ?? ""),
    windowStartMs: parseNumber(j.windowStartMs),
    windowEndMs: parseNumber(j.windowEndMs),
    progressPct: String(j.progressPct ?? "0"),
    processedEvents: parseNumber(j.processedEvents),
    totalEventsEst: parseNumber(j.totalEventsEst),
    ownerInstanceId: String(j.ownerInstanceId ?? ""),
    configSnapshotJson: String(j.configSnapshotJson ?? "{}"),
    summaryMetricsJson: String(j.summaryMetricsJson ?? "{}"),
    errorMessage: String(j.errorMessage ?? ""),
    startedAtMs: parseNumber(j.startedAtMs),
    completedAtMs: parseNumber(j.completedAtMs),
    createdAtMs: parseNumber(j.createdAtMs),
    updatedAtMs: parseNumber(j.updatedAtMs),
  }));
  return {
    summary: {
      totalJobs: parseNumber(sumRaw.totalJobs),
      runningJobs: parseNumber(sumRaw.runningJobs),
      queuedJobs: parseNumber(sumRaw.queuedJobs),
      completedJobs: parseNumber(sumRaw.completedJobs),
      failedJobs: parseNumber(sumRaw.failedJobs),
      cancelledJobs: parseNumber(sumRaw.cancelledJobs),
      totalJobEvents: parseNumber(sumRaw.totalJobEvents),
      totalPromptCacheEntries: parseNumber(sumRaw.totalPromptCacheEntries),
    },
    jobs,
    totalCount: parseNumber(pgRaw.totalCount, jobs.length),
    hasMore: Boolean(pgRaw.hasMore),
    nextCursor: String(pgRaw.nextCursor ?? ""),
    observedAtMs: parseNumber(resp.observedAtMs, Date.now()),
  };
}

export async function fetchRadarFunnel(
  accessToken: string,
  signalNetwork: NetworkModeLabel = "NETWORK_MODE_MAINNET",
): Promise<RadarFunnelView> {
  const resp = await callConnectJson<RawRecord>(
    ADMIN_RADAR_ROUTES.getRadarFunnel,
    { signalNetwork },
    accessToken,
  );
  return {
    totalCandidates: parseNumber(resp.totalCandidates),
    discovered: parseNumber(resp.discovered),
    l2Pruned: parseNumber(resp.l2Pruned),
    l2Passed: parseNumber(resp.l2Passed),
    backfilled: parseNumber(resp.backfilled),
    pendingEval: parseNumber(resp.pendingEval),
    l3Rejected: parseNumber(resp.l3Rejected),
    l41hRejected: parseNumber(resp.l41hRejected ?? resp.l4_1hRejected),
    l415mRejected: parseNumber(resp.l415mRejected ?? resp.l4_15mRejected),
    whitelistedTotal: parseNumber(resp.whitelistedTotal),
    forwardKoi: parseNumber(resp.forwardKoi),
    reverseBeacon: parseNumber(resp.reverseBeacon),
    forwardRetained: parseNumber(resp.forwardRetained),
    reverseRetained: parseNumber(resp.reverseRetained),
    demotedTotal: parseNumber(resp.demotedTotal),
    eliminatedTotal: parseNumber(resp.eliminatedTotal),
    sources: (Array.isArray(resp.sources) ? resp.sources : []).map((s) => {
      const sr = s as RawRecord;
      return { source: String(sr.source ?? ""), count: parseNumber(sr.count) };
    }),
    topRejectReasons: (Array.isArray(resp.topRejectReasons) ? resp.topRejectReasons : []).map(
      (r) => {
        const rr = r as RawRecord;
        return {
          reason: String(rr.reason ?? ""),
          stage: String(rr.stage ?? ""),
          count: parseNumber(rr.count),
        };
      },
    ),
    rescoreProgressDone: parseNumber(resp.rescoreProgressDone),
    rescoreProgressTotal: parseNumber(resp.rescoreProgressTotal),
    rescoreState: String(resp.rescoreState ?? "idle"),
    rescoreRatePerMin: parseNumber(resp.rescoreRatePerMin),
    observedAtMs: parseNumber(resp.observedAtMs, Date.now()),
  };
}

export interface ListRadarCandidatesParams {
  readonly signalNetwork?: NetworkModeLabel;
  readonly backfillStatusFilter?: string;
  readonly antiCheatStatusFilter?: string;
  readonly sourceFilter?: string;
  readonly addressQuery?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export async function fetchRadarCandidates(
  params: ListRadarCandidatesParams,
  accessToken: string,
): Promise<PagedResult<RadarCandidateAdminView>> {
  const resp = await callConnectJson<{
    candidates?: RawRecord[];
    pagination?: RawRecord;
  }>(
    ADMIN_RADAR_ROUTES.listRadarCandidates,
    {
      signalNetwork: params.signalNetwork ?? "NETWORK_MODE_MAINNET",
      backfillStatusFilter: params.backfillStatusFilter ?? "",
      antiCheatStatusFilter: params.antiCheatStatusFilter ?? "",
      sourceFilter: params.sourceFilter ?? "",
      addressQuery: params.addressQuery ?? "",
      pagination: { pageSize: params.limit ?? 30, cursor: params.cursor ?? "" },
    },
    accessToken,
  );
  const pg = resp.pagination ?? {};
  return {
    items: (resp.candidates ?? []).map((c) => ({
      network: String(c.network ?? "mainnet"),
      address: String(c.address ?? ""),
      discoverySource: String(c.discoverySource ?? ""),
      backfillStatus: String(c.backfillStatus ?? ""),
      antiCheatStatus: String(c.antiCheatStatus ?? ""),
      primaryReason: String(c.primaryReason ?? ""),
      fillsCount90d: parseNumber(c.fillsCount90d ?? c.fillsCount_90d),
      fillsTruncated: Boolean(c.fillsTruncated),
      priorityScore: parseNumber(c.priorityScore),
      copyabilityScore: parseNumber(c.copyabilityScore),
      styleTag: String(c.styleTag ?? ""),
      whaleStatus: String(c.whaleStatus ?? ""),
      followDirection: String(c.followDirection ?? ""),
      whaleTier: String(c.whaleTier ?? ""),
      metricsSnapshotJson: String(c.metricsSnapshotJson ?? "{}"),
      lastEvaluatedAtMs: parseNumber(c.lastEvaluatedAtMs),
      updatedAtMs: parseNumber(c.updatedAtMs),
    })),
    totalCount: parseNumber(pg.totalCount),
    hasMore: Boolean(pg.hasMore),
    nextCursor: String(pg.nextCursor ?? ""),
  };
}

export interface ListRadarPoolEventsParams {
  readonly signalNetwork?: NetworkModeLabel;
  readonly eventTypeFilter?: string;
  readonly addressQuery?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export async function fetchRadarPoolEvents(
  params: ListRadarPoolEventsParams,
  accessToken: string,
): Promise<PagedResult<RadarPoolEventView>> {
  const resp = await callConnectJson<{
    events?: RawRecord[];
    pagination?: RawRecord;
  }>(
    ADMIN_RADAR_ROUTES.listRadarPoolEvents,
    {
      signalNetwork: params.signalNetwork ?? "NETWORK_MODE_MAINNET",
      eventTypeFilter: params.eventTypeFilter ?? "",
      addressQuery: params.addressQuery ?? "",
      pagination: { pageSize: params.limit ?? 30, cursor: params.cursor ?? "" },
    },
    accessToken,
  );
  const pg = resp.pagination ?? {};
  return {
    items: (resp.events ?? []).map((e) => ({
      eventId: String(e.eventId ?? ""),
      network: String(e.network ?? "mainnet"),
      address: String(e.address ?? ""),
      eventType: String(e.eventType ?? ""),
      fromStatus: String(e.fromStatus ?? ""),
      toStatus: String(e.toStatus ?? ""),
      fromDirection: String(e.fromDirection ?? ""),
      toDirection: String(e.toDirection ?? ""),
      tier: String(e.tier ?? ""),
      primaryReason: String(e.primaryReason ?? ""),
      keyMetricsJson: String(e.keyMetricsJson ?? "{}"),
      createdAtMs: parseNumber(e.createdAtMs),
    })),
    totalCount: parseNumber(pg.totalCount),
    hasMore: Boolean(pg.hasMore),
    nextCursor: String(pg.nextCursor ?? ""),
  };
}

export async function fetchSystemStatusOnly(accessToken: string): Promise<{
  readonly services: readonly ServiceStatusView[];
  readonly disks: readonly DiskWatermarkView[];
  readonly observedAtMs: number;
}> {
  const sysStatus = await callConnectJson<{
    services?: RawRecord[];
    disks?: RawRecord[];
    observedAtMs?: unknown;
  }>(ADMIN_OPS_ROUTES.getSystemStatus, {}, accessToken);
  return {
    observedAtMs: parseNumber(sysStatus.observedAtMs, Date.now()),
    services: (sysStatus.services ?? []).map((s) => ({
      serviceName: String(s.serviceName ?? "unknown"),
      instanceId: String(s.instanceId ?? "—"),
      status: mapServiceStatus(s.status),
      buildSha: String(s.buildSha ?? "—"),
      configDigest: String(s.configDigest ?? "—"),
      startedAtMs: parseNumber(s.startedAtMs),
      version: s.version ? String(s.version) : undefined,
    })),
    disks: (sysStatus.disks ?? []).map((d) => {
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
    }),
  };
}

export async function fetchPipelineMeta(accessToken: string): Promise<{
  readonly tables: readonly TableStorageView[];
  readonly disks: readonly DiskWatermarkView[];
  readonly watermarks: readonly SyncWatermarkView[];
  readonly intelSources: readonly IntelSourceView[];
  readonly intelTaxonomies: readonly IntelTaxonomyView[];
}> {
  const [coverage, syncStatus, sourcesResp, taxonomyResp] = await Promise.all([
    callConnectJson<{ tables?: RawRecord[]; disks?: RawRecord[] }>(
      ADMIN_OPS_ROUTES.getDataCoverage,
      { databaseFilter: "echelonfi" },
      accessToken,
    ),
    callConnectJson<{ watermarks?: RawRecord[] }>(ADMIN_OPS_ROUTES.getSyncStatus, {}, accessToken),
    callConnectJson<{ sources?: RawRecord[] }>(ADMIN_INTEL_ROUTES.listIntelSources, {}, accessToken),
    callConnectJson<{ items?: RawRecord[] }>(ADMIN_INTEL_ROUTES.listIntelTaxonomy, {}, accessToken),
  ]);
  return {
    disks: (coverage.disks ?? []).map((d) => {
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
    }),
    tables: (coverage.tables ?? []).map((t) => ({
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
    })),
    watermarks: (syncStatus.watermarks ?? []).map((w) => ({
      taskType: String(w.taskType ?? "—"),
      shardId: String(w.shardId ?? "global"),
      network: String(w.network ?? "NETWORK_MODE_MAINNET") as NetworkModeLabel,
      watermarkTimeMs: parseNumber(w.watermarkTimeMs),
      ownerInstanceId: String(w.ownerInstanceId ?? "—"),
      leaseExpiresAtMs: parseNumber(w.leaseExpiresAtMs),
      updatedAtMs: parseNumber(w.updatedAtMs),
    })),
    intelSources: (sourcesResp.sources ?? []).map((s) => ({
      sourceKey: String(s.sourceKey ?? ""),
      sourceCategory: String(s.sourceCategory ?? "general"),
      lang: String(s.lang ?? "en"),
      sourceUrl: String(s.sourceUrl ?? ""),
      pollIntervalSec: parseNumber(s.pollIntervalSec, 60),
      pubLagMs: parseNumber(s.pubLagMs),
      enabled: Boolean(s.enabled),
      lastStatus: String(s.lastStatus ?? "unknown"),
      lastFetchedAtMs: parseNumber(s.lastFetchedAtMs),
    })),
    intelTaxonomies: (taxonomyResp.items ?? []).map((t) => ({
      eventCategory: String(t.eventCategory ?? ""),
      defaultImpactScope: String(t.defaultImpactScope ?? "market_wide"),
      defaultPubLagMs: parseNumber(t.defaultPubLagMs),
      riskWeight: String(t.riskWeight ?? "0"),
      defaultSeverity: String(t.defaultSeverity ?? "P2"),
      isActive: Boolean(t.isActive),
    })),
  };
}

export async function fetchRadarRulesetsOnly(
  accessToken: string,
): Promise<readonly RulesetView[]> {
  const resp = await callConnectJson<{ rulesets?: RawRecord[] }>(
    ADMIN_RADAR_ROUTES.listFilterRulesets,
    {},
    accessToken,
  );
  return (resp.rulesets ?? []).map((r) => ({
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
}

export async function fetchOpsGovernance(accessToken: string): Promise<{
  readonly alerts: readonly AlertEventView[];
  readonly deadLetters: readonly DeadLetterView[];
  readonly runtimeConfigs: readonly RuntimeConfigView[];
  readonly promptSkills: readonly PromptSkillView[];
  readonly promptCacheEntries: readonly PromptCacheEntryView[];
}> {
  const [alertsResp, dlqResp, configsResp, skillsResp, cacheResp] = await Promise.all([
    callConnectJson<{ alerts?: RawRecord[] }>(ADMIN_OPS_ROUTES.listAlertEvents, {}, accessToken),
    callConnectJson<{ items?: RawRecord[] }>(ADMIN_OPS_ROUTES.listDeadLetters, {}, accessToken),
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
  ]);
  return {
    alerts: (alertsResp.alerts ?? []).map((a) => ({
      alertId: String(a.alertId ?? ""),
      dedupKey: String(a.dedupKey ?? ""),
      severity: mapSeverity(a.severity),
      sourceService: String(a.sourceService ?? ""),
      category: String(a.category ?? ""),
      title: String(a.title ?? ""),
      summary: String(a.summary ?? ""),
      status: a.status === "acknowledged" || a.status === "resolved" ? a.status : "firing",
      occurrenceCount: parseNumber(a.occurrenceCount, 1),
      suppressedCount: parseNumber(a.suppressedCount),
      acknowledgedBy: String(a.acknowledgedBy ?? ""),
      firstSeenAtMs: parseNumber(a.firstSeenAtMs),
      lastSeenAtMs: parseNumber(a.lastSeenAtMs),
    })),
    deadLetters: (dlqResp.items ?? []).map((d) => ({
      id: String(d.id ?? ""),
      eventId: String(d.eventId ?? ""),
      originalStream: String(d.originalStream ?? "DLQ_EVENTS"),
      originalSubject: String(d.originalSubject ?? ""),
      consumerName: String(d.consumerName ?? ""),
      contractDigest: String(d.contractDigest ?? ""),
      schemaFingerprint: String(d.schemaFingerprint ?? ""),
      failureReason: String(d.failureReason ?? ""),
      deliverCount: parseNumber(d.deliverCount, 1),
      status:
        d.status === "replayed" || d.status === "ignored" || d.status === "open" ? d.status : "open",
      replayedBy: String(d.replayedBy ?? ""),
      createdAtMs: parseNumber(d.createdAtMs),
      replayedAtMs: parseNumber(d.replayedAtMs),
    })),
    runtimeConfigs: (configsResp.configs ?? []).map((c) => ({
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
    })),
    promptSkills: (skillsResp.skills ?? []).map((sk) => ({
      skillId: String(sk.skillId ?? ""),
      skillDigest: String(sk.skillDigest ?? ""),
      title: String(sk.title ?? ""),
      contentMarkdown: String(sk.contentMarkdown ?? ""),
      isActive: Boolean(sk.isActive),
      updatedAtMs: parseNumber(sk.updatedAtMs),
    })),
    promptCacheEntries: (cacheResp.entries ?? []).map((e) => ({
      promptHash: String(e.promptHash ?? ""),
      modelName: String(e.modelName ?? "—"),
      questionsHash: String(e.questionsHash ?? ""),
      hitCount: parseNumber(e.hitCount),
      sizeBytes: e.sizeBytes !== undefined && e.sizeBytes !== null ? parseNumber(e.sizeBytes) : null,
      cachedAtMs: parseNumber(e.cachedAtMs),
      lastHitAtMs: parseNumber(e.lastHitAtMs),
    })),
  };
}

export { isForbiddenError, isUnauthorizedError };
