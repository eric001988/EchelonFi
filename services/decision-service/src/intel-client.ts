import type { FastifyBaseLogger } from 'fastify';
import {
  MarketSnapshotDtoSchema,
  type MarketSnapshotDto,
  type NetworkMode,
} from '@echelonfi/contracts';

export interface FetchSnapshotResult {
  snapshot: MarketSnapshotDto | null;
  source: 'request' | 'intel_service' | 'fallback_none';
  warning?: string;
}

/**
 * 获取币种市场快照；若请求未携带则从 intel-service 拉取，失败时容错回退
 */
export async function resolveMarketSnapshot(params: {
  provided?: MarketSnapshotDto;
  coin: string;
  network: NetworkMode;
  intelServiceUrl: string;
  timeoutMs: number;
  logger: FastifyBaseLogger;
}): Promise<FetchSnapshotResult> {
  if (params.provided) {
    return { snapshot: params.provided, source: 'request' };
  }

  const coin = params.coin.trim().toUpperCase();
  const url = `${params.intelServiceUrl.replace(/\/$/, '')}/v1/snapshots/${encodeURIComponent(coin)}?network=${params.network}`;

  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(params.timeoutMs),
    });
    if (!res.ok) {
      const warning = `intel-service 返回 HTTP ${res.status}，回退为无快照保守规则评估`;
      params.logger.warn({ coin, network: params.network, status: res.status }, warning);
      return { snapshot: null, source: 'fallback_none', warning };
    }

    const raw: unknown = await res.json();
    const parsed = MarketSnapshotDtoSchema.safeParse(raw);
    if (!parsed.success) {
      const warning = 'intel-service 响应格式校验失败，回退为无快照保守规则评估';
      params.logger.warn({ coin, issues: parsed.error.issues }, warning);
      return { snapshot: null, source: 'fallback_none', warning };
    }

    return { snapshot: parsed.data, source: 'intel_service' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const warning = `intel-service 不可达 (${message})，回退为无快照保守规则评估`;
    params.logger.warn({ coin, err: message }, warning);
    return { snapshot: null, source: 'fallback_none', warning };
  }
}
