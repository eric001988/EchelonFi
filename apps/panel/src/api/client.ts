import type { ApiErrorResponse } from '@echelonfi/contracts';

/** 统一微服务请求错误对象 */
export class ServiceApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly url: string;

  constructor(status: number, code: string, message: string, url: string, details?: unknown) {
    super(message);
    this.name = 'ServiceApiError';
    this.status = status;
    this.code = code;
    this.url = url;
    this.details = details;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
  query?: Record<string, string | number | boolean | undefined | null>;
  timeoutMs?: number;
}

/** 构造带查询参数的 URL */
function buildUrl(
  basePath: string,
  path: string,
  query?: Record<string, string | number | boolean | undefined | null>,
): string {
  const normalizedBase = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${normalizedBase}${normalizedPath}`;
  if (!query) return url;

  const params = new URLSearchParams();
  for (const [key, val] of Object.entries(query)) {
    if (val !== undefined && val !== null && val !== '') {
      params.set(key, String(val));
    }
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

/** 统一 JSON HTTP 请求封装，解析 @echelonfi/contracts 标准错误体 */
export async function apiRequest<T>(
  basePath: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { method = 'GET', body, token, query, timeoutMs = 15000 } = options;
  const url = buildUrl(basePath, path, query);

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      const apiErr = parsed as Partial<ApiErrorResponse> | null;
      const errCode = apiErr?.error?.code ?? `HTTP_${response.status}`;
      const errMsg =
        apiErr?.error?.message ??
        (typeof parsed === 'string' && parsed ? parsed : `请求失败 (${response.status})`);
      throw new ServiceApiError(response.status, errCode, errMsg, url, apiErr?.error?.details);
    }

    return parsed as T;
  } catch (err) {
    if (err instanceof ServiceApiError) throw err;
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ServiceApiError(408, 'TIMEOUT', `请求超时 (${timeoutMs}ms)`, url);
    }
    throw new ServiceApiError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? err.message : '网络请求异常，请检查微服务是否已启动',
      url,
    );
  } finally {
    window.clearTimeout(timer);
  }
}

/** 兼容直接数组或 { items, total } / 具名集合包装对象的归一化提取 */
export function normalizeList<T>(raw: unknown, altKeys: string[] = []): { items: T[]; total: number } {
  if (Array.isArray(raw)) {
    return { items: raw as T[], total: raw.length };
  }
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    const candidateKeys = ['items', ...altKeys];
    for (const key of candidateKeys) {
      const val = record[key];
      if (Array.isArray(val)) {
        const total = typeof record.total === 'number' ? record.total : val.length;
        return { items: val as T[], total };
      }
    }
  }
  return { items: [], total: 0 };
}
