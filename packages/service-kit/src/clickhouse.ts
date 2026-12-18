import { createClient, type ClickHouseClient } from '@clickhouse/client';
import type { DependencyHealth } from '@echelonfi/contracts';
import { getServiceInfraConfig } from './env.js';

export type ClickHouseAccessMode = 'rw' | 'ro';

export interface CreateClickHouseOptions {
  /** rw: 业务读写账号; ro: AI 研究只读账号 (echelon_research_ro) */
  mode?: ClickHouseAccessMode;
  url?: string;
  database?: string;
  username?: string;
  password?: string;
  requestTimeoutMs?: number;
}

/**
 * 创建 ClickHouse 客户端，统一管理读写账号与研究只读账号（echelon_research_ro）
 */
export function createClickHouseClient(options: CreateClickHouseOptions = {}): ClickHouseClient {
  const infra = getServiceInfraConfig();
  const mode = options.mode ?? 'rw';

  const username =
    options.username ?? (mode === 'ro' ? infra.clickhouse.roUser : infra.clickhouse.rwUser);
  const password =
    options.password ?? (mode === 'ro' ? infra.clickhouse.roPassword : infra.clickhouse.rwPassword);

  return createClient({
    url: options.url ?? infra.clickhouse.url,
    database: options.database ?? infra.clickhouse.database,
    username,
    password,
    request_timeout: options.requestTimeoutMs ?? 15_000,
  });
}

/** 检测 ClickHouse 连通性 */
export async function checkClickHouseHealth(
  client: ClickHouseClient,
): Promise<DependencyHealth> {
  const start = Date.now();
  try {
    const res = await client.ping();
    return {
      status: res.success ? 'up' : 'down',
      latencyMs: Date.now() - start,
      ...(res.success ? {} : { detail: res.error?.message ?? 'ClickHouse ping 失败' }),
    };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
