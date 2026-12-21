/** 地址脱敏格式化：0x1234...abcd */
export function shortenAddress(address: string | null | undefined, prefix = 6, suffix = 4): string {
  if (!address) return '-';
  if (address.length <= prefix + suffix + 3) return address;
  return `${address.slice(0, prefix)}...${address.slice(-suffix)}`;
}

/** 格式化数字或数值字符串 */
export function formatNumber(
  value: string | number | null | undefined,
  decimals = 2,
  fallback = '-',
): string {
  if (value === null || value === undefined || value === '') return fallback;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return num.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** 格式化带符号的 USDC 金额 */
export function formatSignedUsdc(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '-';
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '-';
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(2)} USDC`;
}

/** 格式化比例为百分比（例如 0.625 -> 62.5%） */
export function formatPct(value: number | null | undefined, decimals = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  return `${(value * 100).toFixed(decimals)}%`;
}

/** 格式化时间字符串或毫秒时间戳 */
export function formatTime(input: string | number | null | undefined): string {
  if (input === null || input === undefined || input === '') return '-';
  const date = typeof input === 'number' ? new Date(input) : new Date(input);
  if (Number.isNaN(date.getTime())) return String(input);
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/** 判断数值正负样式类名 */
export function pnlClassName(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num === 0) return '';
  return num > 0 ? 'text-pos' : 'text-neg';
}

/** 复制文本到剪贴板 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard) return false;
  await navigator.clipboard.writeText(text);
  return true;
}

/** 格式化锦鲤日均操作频率 */
export function formatWhaleFreq(tradesPerDay: number | null | undefined): string {
  if (tradesPerDay === null || tradesPerDay === undefined || !Number.isFinite(tradesPerDay)) {
    return '-';
  }
  if (tradesPerDay > 100) return '>100 次/天';
  return `${tradesPerDay.toFixed(1)} 次/天`;
}

/** 锦鲤风险风格标签中文与徽章色调映射 */
export const RISK_PROFILE_META: Record<
  'conservative' | 'balanced' | 'aggressive',
  { label: string; tone: 'ok' | 'info' | 'err' }
> = {
  conservative: { label: '保守', tone: 'ok' },
  balanced: { label: '均衡', tone: 'info' },
  aggressive: { label: '激进', tone: 'err' },
};

/** 格式化锦鲤风险风格标签 */
export function formatRiskProfileLabel(
  riskProfile: string | null | undefined,
): string | null {
  if (!riskProfile) return null;
  if (riskProfile in RISK_PROFILE_META) {
    return RISK_PROFILE_META[riskProfile as keyof typeof RISK_PROFILE_META].label;
  }
  return null;
}

/** 判定是否为异常/已淘汰/反作弊拦截账号 */
export function isAnomalyOrEliminatedKoi(koi: {
  status?: string | null;
  tier?: string | null;
  demotionReason?: string | null;
  antiCheatStatus?: string | null;
}): boolean {
  return (
    koi.status === 'eliminated' ||
    koi.status === 'demoted' ||
    koi.tier === 'eliminated' ||
    Boolean(koi.demotionReason) ||
    Boolean(koi.antiCheatStatus?.startsWith('rejected_'))
  );
}

/** 格式化综合盈亏比 / 单笔平均盈亏比（禁止显示假 ∞） */
export function formatProfitFactor(
  pf: number | null | undefined,
  noLossSample?: boolean,
): string {
  if (noLossSample) return '无亏样本';
  if (pf === null || pf === undefined || !Number.isFinite(pf)) return '-';
  if (pf >= 99) return '无亏样本';
  return pf.toFixed(2);
}

/** 格式化锦鲤核心指标摘要（风险风格 · 操作频率 · 胜率 · 盈亏比） */
export function formatWhaleMetricsBrief(koi: {
  riskProfile?: string | null;
  tradesPerDay?: number | null;
  winRate?: number | null;
  profitFactor?: number | null;
  noLossSample?: boolean;
}): string {
  const parts: string[] = [];
  const riskLabel = formatRiskProfileLabel(koi.riskProfile);
  if (riskLabel) {
    parts.push(`[${riskLabel}]`);
  }
  if (koi.tradesPerDay !== null && koi.tradesPerDay !== undefined) {
    parts.push(formatWhaleFreq(koi.tradesPerDay));
  }
  if (koi.winRate !== null && koi.winRate !== undefined) {
    parts.push(`胜${(koi.winRate * 100).toFixed(0)}%`);
  }
  if (
    !koi.noLossSample &&
    koi.profitFactor !== null &&
    koi.profitFactor !== undefined &&
    Number.isFinite(koi.profitFactor) &&
    koi.profitFactor < 99
  ) {
    parts.push(`比${koi.profitFactor.toFixed(2)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '待刷新指标';
}

const KOI_TIER_RANK: Record<string, number> = { S: 0, A: 1, B: 2, eliminated: 3 };

/** 质量排序：非异常 > 反作弊已验真 > 等级 S/A/B > 真实双边盈亏比 > 无亏样本 > 胜率 */
export function sortKoiByQuality<
  T extends {
    tier: string;
    status?: string | null;
    demotionReason?: string | null;
    antiCheatStatus?: string | null;
    profitFactor?: number | null;
    noLossSample?: boolean;
    winRate?: number | null;
  },
>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const anomDiff = Number(isAnomalyOrEliminatedKoi(a)) - Number(isAnomalyOrEliminatedKoi(b));
    if (anomDiff !== 0) return anomDiff;
    const verifiedDiff =
      Number(b.antiCheatStatus === 'passed') - Number(a.antiCheatStatus === 'passed');
    if (verifiedDiff !== 0) return verifiedDiff;
    const tierDiff = (KOI_TIER_RANK[a.tier] ?? 9) - (KOI_TIER_RANK[b.tier] ?? 9);
    if (tierDiff !== 0) return tierDiff;
    const hasRealPfA =
      !a.noLossSample &&
      a.profitFactor !== null &&
      a.profitFactor !== undefined &&
      a.profitFactor < 99;
    const hasRealPfB =
      !b.noLossSample &&
      b.profitFactor !== null &&
      b.profitFactor !== undefined &&
      b.profitFactor < 99;
    if (hasRealPfA !== hasRealPfB) return Number(hasRealPfB) - Number(hasRealPfA);
    const pfDiff = (hasRealPfB ? (b.profitFactor ?? -1) : -1) - (hasRealPfA ? (a.profitFactor ?? -1) : -1);
    if (pfDiff !== 0) return pfDiff;
    return (b.winRate ?? -1) - (a.winRate ?? -1);
  });
}
