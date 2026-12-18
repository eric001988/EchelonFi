import type { FastifyBaseLogger } from 'fastify';
import {
  SyncWhitelistSubscriptionResponseSchema,
  type SyncWhitelistSubscriptionRequest,
} from '@echelonfi/contracts';

export interface IngestSyncResult {
  ok: boolean;
  subscribedWhales?: number;
  subscribedCoins?: number;
  warning?: string;
}

/**
 * 同步白名单订阅地址到 ingest-service（PUT /v1/subscriptions）。
 * 若 ingest-service 未启动或超时，容错降级并记录警告，不阻断核心业务落库。
 */
export async function syncWhitelistToIngest(params: {
  ingestServiceUrl: string;
  timeoutMs: number;
  whales: string[];
  logger: FastifyBaseLogger;
}): Promise<IngestSyncResult> {
  const endpoint = `${params.ingestServiceUrl.replace(/\/$/, '')}/v1/subscriptions`;
  const payload: SyncWhitelistSubscriptionRequest = {
    whales: params.whales.map((w) => w.toLowerCase() as `0x${string}`),
  };

  try {
    const response = await fetch(endpoint, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(params.timeoutMs),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      const warning = `ingest-service 返回 HTTP ${response.status}: ${errBody.slice(0, 200)}`;
      params.logger.warn({ endpoint, status: response.status }, warning);
      return { ok: false, warning };
    }

    const json: unknown = await response.json();
    const parsed = SyncWhitelistSubscriptionResponseSchema.safeParse(json);
    if (!parsed.success) {
      const warning = 'ingest-service /v1/subscriptions 响应格式不匹配，已容错继续';
      params.logger.warn({ endpoint }, warning);
      return { ok: true, subscribedWhales: params.whales.length, warning };
    }

    return {
      ok: true,
      subscribedWhales: parsed.data.subscribedWhales,
      subscribedCoins: parsed.data.subscribedCoins,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const warning = `ingest-service 不可达，已容错降级跳过订阅同步 (${message})`;
    params.logger.warn({ endpoint, err: message }, warning);
    return { ok: false, warning };
  }
}
