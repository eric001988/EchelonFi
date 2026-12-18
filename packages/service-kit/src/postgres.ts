import { Pool, type PoolConfig } from 'pg';
import type { DependencyHealth } from '@echelonfi/contracts';
import { getServiceInfraConfig } from './env.js';

export interface CreatePgPoolOptions {
  /** 指定微服务专属 schema（如 account / radar / engine / decision / research） */
  schema?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  max?: number;
}

const VALID_SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * 创建 PostgreSQL 连接池，支持绑定服务专属 schema 的 search_path
 */
export function createPgPool(options: CreatePgPoolOptions = {}): Pool {
  const infra = getServiceInfraConfig();
  let searchPathOption: string | undefined;

  if (options.schema) {
    if (!VALID_SCHEMA_RE.test(options.schema)) {
      throw new Error(`非法的 PostgreSQL schema 名称: ${options.schema}`);
    }
    searchPathOption = `-c search_path=${options.schema},public`;
  }

  const config: PoolConfig = {
    host: options.host ?? infra.postgres.host,
    port: options.port ?? infra.postgres.port,
    database: options.database ?? infra.postgres.database,
    user: options.user ?? infra.postgres.user,
    password: options.password ?? infra.postgres.password,
    max: options.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...(searchPathOption ? { options: searchPathOption } : {}),
  };

  return new Pool(config);
}

/** 检测 PostgreSQL 连通性 */
export async function checkPgHealth(pool: Pool): Promise<DependencyHealth> {
  const start = Date.now();
  try {
    await pool.query('SELECT 1');
    return {
      status: 'up',
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
