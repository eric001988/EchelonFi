/** data-center-service 按需补齐本地数据接口的返回结构 */
export interface EnsureCoverageResponse {
  network: string;
  traders: Array<{
    address: string;
    action: 'local_hit' | 'full_backfill' | 'incremental';
    status: 'local_hit' | 'backfilled' | 'incremental' | 'failed';
    fillsWritten: number;
    coverageStartMs: number | null;
    error?: string;
  }>;
  coins: {
    coinsRequested: number;
    candleRowsWritten: number;
    fundingRowsWritten: number;
    degraded: number;
  } | null;
  elapsedMs: number;
}

/**
 * 调用数据中心补齐本地数据（缺失的交易者成交、币种 K 线/资金费从 Hyperliquid 拉取后写入本地库）。
 * 数据中心不可达或返回异常时返回 null，由调用方决定兜底策略。
 */
export async function ensureDataCoverage(
  baseUrl: string,
  body: {
    traderAddresses: string[];
    coins?: string[];
    fromMs: number;
    toMs: number;
    intervals?: Array<'15m' | '1h' | '4h'>;
  },
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<EnsureCoverageResponse | null> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 240_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/sync/ensure-coverage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ coins: [], ...body }),
      signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as EnsureCoverageResponse;
  } catch {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted');
    return null;
  }
}
