import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { NetworkModeSchema, type NetworkMode } from '@echelonfi/contracts';

const DEFAULT_ENV_PATH = '/Users/qwusr/Documents/EchelonFi/env';

let loadedEnvPath: string | null = null;

/**
 * 敏感字段脱敏工具（严禁在日志或报错中输出明文密钥）
 */
export function maskSecret(value: string | undefined | null, visibleChars = 4): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (trimmed.length <= visibleChars * 2) {
    return '***';
  }
  return `${trimmed.slice(0, visibleChars)}****${trimmed.slice(-visibleChars)}`;
}

/**
 * 安全加载环境变量文件：优先使用 ENV_FILE 覆盖，默认读取 /Users/qwusr/Documents/EchelonFi/env
 * 不会覆盖进程中已显式注入的环境变量，也不打印任何密钥内容。
 */
export function loadEnvFile(customPath?: string): string | null {
  const targetPath = path.resolve(customPath ?? process.env.ENV_FILE ?? DEFAULT_ENV_PATH);
  if (loadedEnvPath === targetPath) {
    return loadedEnvPath;
  }
  if (!fs.existsSync(targetPath)) {
    return null;
  }
  dotenv.config({ path: targetPath, override: false, quiet: true });
  loadedEnvPath = targetPath;
  return targetPath;
}

export function getOptionalEnv(key: string, defaultValue?: string): string | undefined {
  loadEnvFile();
  const val = process.env[key];
  if (val === undefined || val === '') {
    return defaultValue;
  }
  return val;
}

export function getRequiredEnv(key: string): string {
  const val = getOptionalEnv(key);
  if (!val) {
    throw new Error(`缺少必填环境变量: ${key}`);
  }
  return val;
}

export interface ServiceInfraConfig {
  network: NetworkMode;
  postgres: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
  };
  clickhouse: {
    url: string;
    database: string;
    rwUser: string;
    rwPassword: string;
    roUser: string;
    roPassword: string;
  };
  redis: {
    host: string;
    port: number;
    password?: string;
  };
}

/**
 * 读取统一基础设施连接配置（与 infra/docker-compose.yml 默认值一致，并支持环境变量覆盖）
 */
export function getServiceInfraConfig(): ServiceInfraConfig {
  loadEnvFile();
  const networkParsed = NetworkModeSchema.safeParse(
    getOptionalEnv('HL_NETWORK', 'testnet'),
  );
  const network: NetworkMode = networkParsed.success ? networkParsed.data : 'testnet';

  return {
    network,
    postgres: {
      host: getOptionalEnv('PG_HOST', '127.0.0.1')!,
      port: Number(getOptionalEnv('PG_PORT', '15432')),
      database: getOptionalEnv('PG_DATABASE', 'echelonfi')!,
      user: getOptionalEnv('PG_USER', 'echelonfi')!,
      password: getOptionalEnv('PG_PASSWORD', 'echelonfi_dev_pass')!,
    },
    clickhouse: {
      url: getOptionalEnv('CH_URL', 'http://127.0.0.1:18123')!,
      database: getOptionalEnv('CH_DATABASE', 'echelonfi')!,
      rwUser: getOptionalEnv('CH_USER', 'default')!,
      rwPassword: getOptionalEnv('CH_PASSWORD', 'echelonfi_ch_dev')!,
      roUser: getOptionalEnv('CH_RO_USER', 'echelon_research_ro')!,
      roPassword: getOptionalEnv('CH_RO_PASSWORD', 'echelonfi_ro_dev')!,
    },
    redis: {
      host: getOptionalEnv('REDIS_HOST', '127.0.0.1')!,
      port: Number(getOptionalEnv('REDIS_PORT', '16379')),
      password: getOptionalEnv('REDIS_PASSWORD'),
    },
  };
}
