import type { FastifyBaseLogger } from 'fastify';
import {
  MarketSnapshotDtoSchema,
  type MarketSnapshotDto,
  type NetworkMode,
} from '@echelonfi/contracts';

export type SnapshotSource =
  | 'request'
  | 'intel_service'
  | 'skipped_historical'
  | 'rejected_future'
  | 'rejected_stale'
  | 'rejected_invalid_time'
  | 'rejected_network_mismatch'
  | 'fallback_none';

export interface FetchSnapshotResult {
  snapshot: MarketSnapshotDto | null;
  snapshotTime: string | null;
  source: SnapshotSource;
  warning?: string;
}

/** 校验快照时间必须 <= asOfMs、新鲜度 <= maxSnapshotAgeMs，且网络匹配 */
export function validateSnapshotAt(
  snapshot: MarketSnapshotDto,
  opts: { asOfMs: number; expectedNetwork: NetworkMode; maxSnapshotAgeMs: number },
): { ok: true; snapshotTime: string } | { ok: false; source: SnapshotSource; warning: string } {
  const snapMs = Date.parse(snapshot.snapshotTime);
  if (!Number.isFinite(snapMs)) {
    return {
      ok: false,
      source: 'rejected_invalid_time',
      warning: `情报快照时间无效 (${snapshot.snapshotTime})，已拒绝使用`,
    };
  }
  if (snapMs > opts.asOfMs) {
    return {
      ok: false,
      source: 'rejected_future',
      warning: `情报快照时间 (${snapshot.snapshotTime}) 晚于决策时刻 asOfMs (${new Date(opts.asOfMs).toISOString()})，已拒绝未来快照`,
    };
  }
  const ageMs = opts.asOfMs - snapMs;
  if (ageMs > opts.maxSnapshotAgeMs) {
    return {
      ok: false,
      source: 'rejected_stale',
      warning: `情报快照超龄 (${Math.round(ageMs / 1000)}s > ${Math.round(opts.maxSnapshotAgeMs / 1000)}s)，已拒绝使用`,
    };
  }
  if (snapshot.network !== opts.expectedNetwork) {
    return {
      ok: false,
      source: 'rejected_network_mismatch',
      warning: `情报快照网络不匹配 (snapshot=${snapshot.network}, expected=${opts.expectedNetwork})，已拒绝使用`,
    };
  }
  return { ok: true, snapshotTime: new Date(snapMs).toISOString() };
}

/**
 * 校验并可选拉取币种市场快照（仅作审计记录与时点校验，决策主特征由 decision-core 按 asOfMs 构造）：
 * - 若调用方传入 snapshot，严格校验 snapshotTime <= asOfMs 与新鲜度
 * - 若为历史时点请求（nowMs - asOfMs > maxSnapshotAgeMs），严禁向 intel-service 拉取“当前”快照
 * - 实时请求向 intel-service 拉取后同样校验 snapshotTime <= asOfMs 与新鲜度
 */
export async function resolveMarketSnapshot(params: {
  provided?: MarketSnapshotDto;
  coin: string;
  network: NetworkMode;
  intelServiceUrl: string;
  timeoutMs: number;
  asOfMs: number;
  maxSnapshotAgeMs: number;
  nowMs?: number;
  fetchImpl?: typeof fetch;
  logger: Pick<FastifyBaseLogger, 'warn'>;
}): Promise<FetchSnapshotResult> {
  if (params.provided) {
    const check = validateSnapshotAt(params.provided, {
      asOfMs: params.asOfMs,
      expectedNetwork: params.network,
      maxSnapshotAgeMs: params.maxSnapshotAgeMs,
    });
    if (!check.ok) {
      params.logger.warn({ coin: params.coin, asOfMs: params.asOfMs }, check.warning);
      return { snapshot: null, snapshotTime: null, source: check.source, warning: check.warning };
    }
    return { snapshot: params.provided, snapshotTime: check.snapshotTime, source: 'request' };
  }

  const nowMs = params.nowMs ?? Date.now();
  if (nowMs - params.asOfMs > params.maxSnapshotAgeMs) {
    return {
      snapshot: null,
      snapshotTime: null,
      source: 'skipped_historical',
      warning: '历史时点决策，跳过拉取当前 intel-service 快照',
    };
  }

  const coin = params.coin.trim().toUpperCase();
  const url = `${params.intelServiceUrl.replace(/\/$/, '')}/v1/snapshots/${encodeURIComponent(coin)}?network=${params.network}`;
  const doFetch = params.fetchImpl ?? fetch;

  try {
    const res = await doFetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(params.timeoutMs),
    });
    if (!res.ok) {
      const warning = `intel-service 返回 HTTP ${res.status}，无实时审计快照`;
      params.logger.warn({ coin, network: params.network, status: res.status }, warning);
      return { snapshot: null, snapshotTime: null, source: 'fallback_none', warning };
    }

    const raw: unknown = await res.json();
    const parsed = MarketSnapshotDtoSchema.safeParse(raw);
    if (!parsed.success) {
      const warning = 'intel-service 响应格式校验失败，无实时审计快照';
      params.logger.warn({ coin, issues: parsed.error.issues }, warning);
      return { snapshot: null, snapshotTime: null, source: 'fallback_none', warning };
    }

    const check = validateSnapshotAt(parsed.data, {
      asOfMs: params.asOfMs,
      expectedNetwork: params.network,
      maxSnapshotAgeMs: params.maxSnapshotAgeMs,
    });
    if (!check.ok) {
      params.logger.warn({ coin, asOfMs: params.asOfMs }, check.warning);
      return { snapshot: null, snapshotTime: null, source: check.source, warning: check.warning };
    }

    return { snapshot: parsed.data, snapshotTime: check.snapshotTime, source: 'intel_service' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const warning = `intel-service 不可达 (${message})，无实时审计快照`;
    params.logger.warn({ coin, err: message }, warning);
    return { snapshot: null, snapshotTime: null, source: 'fallback_none', warning };
  }
}
