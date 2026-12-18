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
