import { readFileSync } from 'node:fs';
import { parse as parseDotenv } from 'dotenv';

export const ENV_FILE_PATH = '/Users/qwusr/Documents/EchelonFi/env';

export interface PrivyCredentials {
  readonly appId: string;
  readonly appSecret: string;
}

/**
 * 脱敏展示字符串，仅保留前后极少字符，严禁泄露完整密钥。
 */
export function maskValue(value: string, prefixLen = 4, suffixLen = 4): string {
  if (value.length <= prefixLen + suffixLen) {
    return '***';
  }
  return `${value.slice(0, prefixLen)}...${value.slice(-suffixLen)} (len=${value.length})`;
}

/**
 * 从 `/Users/qwusr/Documents/EchelonFi/env` 读取 `privy_app_id` 与 `privy_app_secret`。
 * 仅在内存返回凭证，不向进程日志或 stdout 打印明文 secret。
 */
export function loadPrivyCredentials(): PrivyCredentials {
  const raw = readFileSync(ENV_FILE_PATH, 'utf8');
  const parsed = parseDotenv(raw);

  const appId = parsed.privy_app_id?.trim();
  const appSecret = parsed.privy_app_secret?.trim();

  if (!appId) {
    throw new Error(`环境变量 privy_app_id 缺失或为空（来源：${ENV_FILE_PATH}）`);
  }
  if (!appSecret) {
    throw new Error(`环境变量 privy_app_secret 缺失或为空（来源：${ENV_FILE_PATH}）`);
  }

  return { appId, appSecret };
}
