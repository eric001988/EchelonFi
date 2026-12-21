import type { OpenSlippageBand } from "@echelonfi/proto-client";
import type { RiskPreference, TraderStyle, WhaleCandidate } from "../types/terminal.js";

/**
 * 缩短以太坊钱包地址（例如 0x7fda...24316）。
 */
export function shortenAddress(address: string, prefixLen = 6, suffixLen = 5): string {
  const trimmed = address.trim();
  if (!trimmed) {
    return "--";
  }
  if (trimmed.includes("...") && trimmed.length <= 16) {
    return trimmed;
  }
  if (trimmed.length <= prefixLen + suffixLen + 3) {
    return trimmed;
  }
  return `${trimmed.slice(0, prefixLen)}...${trimmed.slice(-suffixLen)}`;
}

/**
 * 安全格式化有限盈亏比：严禁输出 ∞、Infinity、-Infinity 或 NaN。
 */
export function formatProfitFactor(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") {
    return "--";
  }
  const raw = typeof value === "string" ? value.trim() : value;
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (lower.includes("inf") || lower.includes("∞") || lower === "nan") {
      return "--";
    }
  }
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return "--";
  }
  return num.toFixed(2);
}

/**
 * 仅保留活跃合格锦鲤：近 7 天交易笔数 >= 20 且已通过反作弊、非 eliminated。
 */
export function filterEligibleTraders(
  candidates: readonly WhaleCandidate[],
): readonly WhaleCandidate[] {
  return candidates.filter(
    (item) => item.status === "active" && item.antiCheatPassed && item.trades7d >= 20,
  );
}

export function formatUsd(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) {
    return "$0.00";
  }
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}

export function formatSignedUsd(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) {
    return "$0.00";
  }
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${formatUsd(Math.abs(value), decimals)}`;
}

export function formatPct(ratioOrPct: number, isRatio = false, decimals = 2): string {
  if (!Number.isFinite(ratioOrPct)) {
    return "--";
  }
  const pct = isRatio ? ratioOrPct * 100 : ratioOrPct;
  return `${pct.toFixed(decimals)}%`;
}

export function formatSignedPct(ratioOrPct: number, isRatio = false, decimals = 2): string {
  if (!Number.isFinite(ratioOrPct)) {
    return "--";
  }
  const pct = isRatio ? ratioOrPct * 100 : ratioOrPct;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(decimals)}%`;
}

export function formatTimeShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "--:--:--";
  }
  const date = new Date(ms);
  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatDateTimeShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "--";
  }
  const date = new Date(ms);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mi = String(date.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function styleLabel(style: TraderStyle): string {
  switch (style) {
    case "aggressive":
      return "激进";
    case "balanced":
      return "均衡";
    case "conservative":
      return "保守";
  }
}

export function riskPreferenceLabel(risk: RiskPreference): string {
  switch (risk) {
    case "conservative":
      return "保守";
    case "balanced":
      return "均衡";
    case "aggressive":
      return "激进";
  }
}

export function slippageBandLabel(band: OpenSlippageBand): string {
  switch (band) {
    case "tight":
      return "极窄 (30 bps / 0.3%)";
    case "normal":
      return "标准 (50 bps / 0.5%)";
    case "wide":
      return "较宽 (100 bps / 1.0%)";
    case "extended":
      return "扩展 (150 bps / 1.5%)";
    case "reject":
      return "拒绝开仓 (reject)";
  }
}

export function parseTraderStyle(tags: readonly string[] | undefined): TraderStyle {
  const joined = (tags ?? []).join(" ").toLowerCase();
  if (joined.includes("agg") || joined.includes("激进") || joined.includes("momentum")) {
    return "aggressive";
  }
  if (joined.includes("cons") || joined.includes("保守") || joined.includes("defensive")) {
    return "conservative";
  }
  return "balanced";
}

export function createIdempotencyKey(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}
