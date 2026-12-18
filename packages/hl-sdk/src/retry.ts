/** 指数退避重试选项 */
export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const TRANSIENT_PATTERNS = [
  '502',
  '503',
  '504',
  '429',
  'bad gateway',
  'service unavailable',
  'gateway timeout',
  'too many requests',
  '<!doctype',
  '<html',
  'econnreset',
  'etimedout',
  'econnrefused',
  'socket hang up',
  'fetch failed',
  'network error',
  'aborted',
];

/** 判断是否为临时网络/网关抖动错误（业务拒单与格式错误不重试） */
export function isTransientHlError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return TRANSIENT_PATTERNS.some((p) => msg.includes(p));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 带指数退避的重试封装（默认最多重试 2 次，共 3 次尝试）
 */
export async function withHlRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 300;
  const maxDelayMs = options.maxDelayMs ?? 3000;

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isTransientHlError(err)) {
        throw err;
      }
      const delayMs = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      attempt += 1;
      await sleep(delayMs);
    }
  }
}
