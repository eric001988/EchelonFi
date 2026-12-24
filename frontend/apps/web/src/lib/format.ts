import type { OpenSlippageBand } from "@echelonfi/proto-client";
import type {
  IntelCategoryLabel,
  RiskPreference,
  TraderStyle,
  WhaleCandidate,
} from "../types/terminal.js";

const FULL_ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * 校验是否为完整 40 位十六进制以太坊钱包地址（用于阻断脱敏地址误下单）。
 */
export function isFullEthAddress(address: string): boolean {
  return FULL_ETH_ADDRESS_RE.test(address.trim());
}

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
 * 仅保留活跃合格锦鲤：已通过反作弊、非 eliminated；当后端已提供近 7 天交易笔数时要求 >= 20 笔。
 */
export function filterEligibleTraders(
  candidates: readonly WhaleCandidate[],
): readonly WhaleCandidate[] {
  return candidates.filter(
    (item) =>
      item.status === "active" &&
      item.antiCheatPassed &&
      (item.trades7d === null || item.trades7d >= 20),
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

export function formatPct(
  ratioOrPct: number | null | undefined,
  isRatio = false,
  decimals = 2,
): string {
  if (ratioOrPct === null || ratioOrPct === undefined || !Number.isFinite(ratioOrPct)) {
    return "--";
  }
  let pct = isRatio ? ratioOrPct * 100 : ratioOrPct;
  if (Math.abs(pct) < 0.5 * 10 ** -decimals) {
    pct = 0;
  }
  return `${pct.toFixed(decimals)}%`;
}

export function formatSignedPct(
  ratioOrPct: number | null | undefined,
  isRatio = false,
  decimals = 2,
): string {
  if (ratioOrPct === null || ratioOrPct === undefined || !Number.isFinite(ratioOrPct)) {
    return "--";
  }
  let pct = isRatio ? ratioOrPct * 100 : ratioOrPct;
  if (Math.abs(pct) < 0.5 * 10 ** -decimals) {
    pct = 0;
  }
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

export function protoBandToLocal(band: string | undefined): OpenSlippageBand {
  switch ((band ?? "").toUpperCase()) {
    case "OPEN_SLIPPAGE_BAND_TIGHT":
    case "TIGHT":
      return "tight";
    case "OPEN_SLIPPAGE_BAND_WIDE":
    case "WIDE":
      return "wide";
    case "OPEN_SLIPPAGE_BAND_EXTENDED":
    case "EXTENDED":
      return "extended";
    case "OPEN_SLIPPAGE_BAND_REJECT":
    case "REJECT":
      return "reject";
    default:
      return "normal";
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

export function mapIntelCategory(rawCategory: string | undefined): IntelCategoryLabel {
  const key = (rawCategory ?? "").toLowerCase();
  if (key.includes("regulatory") || key.includes("policy") || key.includes("enforcement")) {
    return "监管政策";
  }
  if (key.includes("etf") || key.includes("institutional") || key.includes("flow")) {
    return "链上资金";
  }
  if (key.includes("hack") || key.includes("exchange") || key.includes("protocol")) {
    return "交易所动态";
  }
  if (key.includes("macro") || key.includes("rate") || key.includes("fed")) {
    return "宏观利率";
  }
  return "行业研报";
}

export function mapIntelTitle(
  rawCategory: string | undefined,
  assetLabel: string | undefined,
): string {
  const asset = assetLabel?.trim() || "全市场";
  switch ((rawCategory ?? "").toLowerCase()) {
    case "regulatory_enforcement":
      return `${asset} 相关监管执法动态`;
    case "etf_or_institutional_flow":
      return `${asset} ETF 与机构资金流动`;
    case "exchange_or_protocol_hack":
      return `${asset} 交易所或协议安全事件`;
    case "market_structure_other":
      return `${asset} 市场结构异动`;
    case "liquidation_cascade":
      return `${asset} 连环强平异动`;
    case "macro_rate_cpi":
      return `${asset} 宏观利率与 CPI 动态`;
    case "stablecoin_depeg":
      return `${asset} 稳定币脱锚风险`;
    case "listing_or_delisting":
      return `${asset} 币种上下架动态`;
    default:
      return `${asset} 市场风险事件`;
  }
}

export function mapImpactScope(rawScope: string | undefined): string {
  switch ((rawScope ?? "").toLowerCase()) {
    case "market_wide":
      return "全市场";
    case "major_only":
      return "主流币";
    case "single_asset_isolated":
      return "单币种隔离";
    case "sector_wide":
      return "板块级";
    case "venue_scoped":
      return "交易所级";
    case "asset_scoped":
      return "资产级";
    default:
      return "局部影响";
  }
}

export function mapIntelSeverity(rawSeverity: string | undefined): "high" | "medium" | "low" {
  const val = (rawSeverity ?? "").trim().toLowerCase();
  if (val === "high" || val === "critical" || val === "3" || val === "2") {
    return val === "2" ? "medium" : "high";
  }
  if (val === "medium" || val === "1") {
    return "medium";
  }
  return "low";
}

export function parseNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

export function createIdempotencyKey(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}
