import type {
  AgentHealthView,
  AlertSeverity,
  DiskAlertLevel,
  DiskWatermarkView,
  ProposalStatus,
  ServiceHealthCode,
} from "./adminTypes.js";
import { FORBIDDEN_AGENT_FIELDS } from "./adminTypes.js";

export const DISK_THRESHOLDS = {
  warning: 25,
  lowWatermark: 15,
  circuitBreak: 8,
} as const;

export interface DiskWatermarkEvaluation {
  readonly effectiveFreePct: number;
  readonly alertLevel: DiskAlertLevel;
  readonly label: string;
  readonly severity: AlertSeverity | "OK";
  readonly barClass: string;
  readonly badgeClass: string;
  readonly textClass: string;
}

export function evaluateDiskWatermark(
  chFreePct: number,
  hostFreePct: number | null,
): DiskWatermarkEvaluation {
  const safeCh = Number.isFinite(chFreePct) ? Math.max(0, Math.min(100, chFreePct)) : 0;
  const safeHost =
    hostFreePct !== null && Number.isFinite(hostFreePct)
      ? Math.max(0, Math.min(100, hostFreePct))
      : null;
  const effectiveFreePct = Number(
    (safeHost === null ? safeCh : Math.min(safeCh, safeHost)).toFixed(2),
  );

  if (effectiveFreePct < DISK_THRESHOLDS.circuitBreak) {
    return {
      effectiveFreePct,
      alertLevel: "circuit_break",
      label: "熔断 (<8%)",
      severity: "P0",
      barClass: "bg-ops-p0",
      badgeClass: "border-ops-p0/50 bg-ops-p0/15 text-ops-p0",
      textClass: "text-ops-p0",
    };
  }
  if (effectiveFreePct < DISK_THRESHOLDS.lowWatermark) {
    return {
      effectiveFreePct,
      alertLevel: "low_watermark",
      label: "低水位告警 (<15%)",
      severity: "P1",
      barClass: "bg-orange-500",
      badgeClass: "border-orange-500/50 bg-orange-500/15 text-orange-400",
      textClass: "text-orange-400",
    };
  }
  if (effectiveFreePct < DISK_THRESHOLDS.warning) {
    return {
      effectiveFreePct,
      alertLevel: "warning",
      label: "预警 (<25%)",
      severity: "P2",
      barClass: "bg-ops-p1",
      badgeClass: "border-ops-p1/50 bg-ops-p1/15 text-ops-p1",
      textClass: "text-ops-p1",
    };
  }
  return {
    effectiveFreePct,
    alertLevel: "normal",
    label: "正常",
    severity: "OK",
    barClass: "bg-ops-ok",
    badgeClass: "border-ops-ok/40 bg-ops-ok/10 text-ops-ok",
    textClass: "text-ops-ok",
  };
}

export function normalizeDiskWatermark(
  item: Omit<DiskWatermarkView, "effectiveFreePct" | "alertLevel">,
): DiskWatermarkView {
  const evaluation = evaluateDiskWatermark(item.chFreePct, item.hostFreePct);
  return {
    ...item,
    effectiveFreePct: evaluation.effectiveFreePct,
    alertLevel: evaluation.alertLevel,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 100 || idx === 0 ? 0 : 2)} ${units[idx]}`;
}

export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return Math.trunc(n).toLocaleString("zh-CN");
}

export function formatTimestamp(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

export function shortenHash(value: string, head = 8, tail = 6): string {
  if (!value) return "—";
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function formatRemainingCountdown(
  expiresAtMs: number,
  nowMs: number,
): {
  readonly label: string;
  readonly daysLeft: number;
  readonly tier: "healthy" | "expiring" | "urgent" | "expired";
} {
  const diffMs = expiresAtMs - nowMs;
  if (diffMs <= 0) {
    return { label: "已过期", daysLeft: 0, tier: "expired" };
  }
  const totalHours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const label = `${days} 天 ${hours} 小时`;
  if (days < 3) return { label, daysLeft: days, tier: "urgent" };
  if (days < 7) return { label, daysLeft: days, tier: "expiring" };
  return { label, daysLeft: days, tier: "healthy" };
}

export function serviceHealthToTone(
  status: ServiceHealthCode,
): "online" | "degraded" | "offline" | "pending" {
  switch (status) {
    case "healthy":
      return "online";
    case "degraded":
    case "draining":
      return "degraded";
    case "unavailable":
      return "offline";
    default:
      return "pending";
  }
}

export function serviceHealthLabel(status: ServiceHealthCode): string {
  switch (status) {
    case "healthy":
      return "健康";
    case "degraded":
      return "降级";
    case "draining":
      return "排空中";
    case "unavailable":
      return "不可用";
    default:
      return "未知";
  }
}

export function severityBadgeClass(severity: AlertSeverity): string {
  switch (severity) {
    case "P0":
      return "border-ops-p0/50 bg-ops-p0/15 text-ops-p0";
    case "P1":
      return "border-ops-p1/50 bg-ops-p1/15 text-ops-p1";
    case "P2":
      return "border-ops-p2/50 bg-ops-p2/15 text-ops-p2";
  }
}

export function proposalStatusMeta(status: ProposalStatus): {
  readonly label: string;
  readonly className: string;
} {
  switch (status) {
    case "pending_review":
      return {
        label: "待审批",
        className: "border-ops-p1/50 bg-ops-p1/15 text-ops-p1",
      };
    case "releasing":
      return {
        label: "发布中",
        className: "border-ops-p2/50 bg-ops-p2/15 text-ops-p2",
      };
    case "deployed":
      return {
        label: "已发布",
        className: "border-ops-ok/50 bg-ops-ok/15 text-ops-ok",
      };
    case "rolled_back":
      return {
        label: "已回滚",
        className: "border-ops-p0/50 bg-ops-p0/15 text-ops-p0",
      };
    case "rejected":
      return {
        label: "已驳回",
        className: "border-terminal-border-strong bg-ops-panel-alt text-terminal-muted",
      };
  }
}

export function validateJsonObject(text: string): {
  readonly valid: boolean;
  readonly error?: string;
  readonly parsed?: Record<string, unknown>;
} {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { valid: false, error: "配置载荷必须是 JSON 对象" };
    }
    return { valid: true, parsed: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : "JSON 语法错误",
    };
  }
}

export function summarizeJsonChanges(prevJson: string, nextJson: string): string {
  const prev = validateJsonObject(prevJson);
  const next = validateJsonObject(nextJson);
  if (!prev.valid || !next.valid || !prev.parsed || !next.parsed) {
    return "配置全文变更（待 JSON 解析校验）";
  }
  const keys = new Set([...Object.keys(prev.parsed), ...Object.keys(next.parsed)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (JSON.stringify(prev.parsed[key]) !== JSON.stringify(next.parsed[key])) {
      changed.push(key);
    }
  }
  if (changed.length === 0) return "未检测到顶层字段变更";
  return `变更字段 (${changed.length}): ${changed.join(", ")}`;
}

export function findForbiddenAgentFields(record: Record<string, unknown>): string[] {
  const forbiddenSet = new Set<string>(FORBIDDEN_AGENT_FIELDS.map((k) => k.toLowerCase()));
  return Object.keys(record).filter((key) => {
    const lower = key.toLowerCase();
    return (
      forbiddenSet.has(lower) ||
      lower.includes("private") ||
      lower.includes("cipher") ||
      lower.includes("mnemonic") ||
      lower.includes("secret")
    );
  });
}

export function sanitizeAgentList(records: readonly AgentHealthView[]): AgentHealthView[] {
  return records.map((item) => {
    const forbidden = findForbiddenAgentFields(item as unknown as Record<string, unknown>);
    if (forbidden.length > 0) {
      throw new Error(`Agent 健康视图检测到禁止字段: ${forbidden.join(", ")}`);
    }
    return {
      accountId: item.accountId,
      executionNetwork: item.executionNetwork,
      walletAddressMasked: item.walletAddressMasked,
      agentAddressMasked: item.agentAddressMasked,
      renewState: item.renewState,
      expiresAtMs: item.expiresAtMs,
      lastRotatedAtMs: item.lastRotatedAtMs,
      consecutiveFailures: item.consecutiveFailures,
    };
  });
}

export function verifyExpectedDigest(expected: string, typed: string): boolean {
  const cleanExpected = expected.trim();
  const cleanTyped = typed.trim();
  return cleanExpected.length > 0 && cleanExpected === cleanTyped;
}

export function makeIdempotencyKey(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

export function mapTaxonomySeverity(raw: unknown): {
  readonly severity: AlertSeverity;
  readonly label: string;
} {
  const text = String(raw ?? "").trim();
  const upper = text.toUpperCase();
  if (upper === "P0" || upper === "CRITICAL") return { severity: "P0", label: "P0" };
  if (upper === "P1" || upper === "HIGH" || upper === "WARN" || upper === "WARNING") {
    return { severity: "P1", label: "P1" };
  }
  if (upper === "P2") return { severity: "P2", label: "P2" };
  if (/^\d+$/.test(text)) {
    const level = Number(text);
    if (level >= 3) return { severity: "P0", label: "紧急" };
    if (level === 2) return { severity: "P1", label: "重要" };
    if (level === 1) return { severity: "P2", label: "提示" };
    return { severity: "P2", label: "常规" };
  }
  return { severity: "P2", label: text || "提示" };
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "实时";
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  const sec = ms / 1000;
  if (sec < 60) return `${Number.isInteger(sec) ? sec : sec.toFixed(1)} 秒`;
  const min = sec / 60;
  if (min < 60) return `${Number.isInteger(min) ? min : min.toFixed(1)} 分钟`;
  const hr = min / 60;
  return `${Number.isInteger(hr) ? hr : hr.toFixed(1)} 小时`;
}

export interface DecodedJwtClaims {
  readonly sub?: string;
  readonly walletAddress?: string;
  readonly roles?: readonly string[];
  readonly expMs?: number;
}

/**
 * 仅在前端解码 JWT payload 用于界面展示与基础格式校验，真实鉴权始终以网关验签为准。
 */
export function decodeJwtPayload(token: string): DecodedJwtClaims | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const parsed = JSON.parse(atob(padded)) as Record<string, unknown>;
    const roles = Array.isArray(parsed.roles)
      ? parsed.roles.filter((r): r is string => typeof r === "string")
      : undefined;
    return {
      sub: typeof parsed.sub === "string" ? parsed.sub : undefined,
      walletAddress:
        typeof parsed.wallet_address === "string"
          ? parsed.wallet_address
          : typeof parsed.walletAddress === "string"
            ? parsed.walletAddress
            : undefined,
      roles,
      expMs:
        typeof parsed.exp === "number" && Number.isFinite(parsed.exp)
          ? parsed.exp * 1000
          : undefined,
    };
  } catch {
    return null;
  }
}

export function parseNumber(raw: unknown, fallback = 0): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}
