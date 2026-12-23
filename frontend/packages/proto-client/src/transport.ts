import { Code, ConnectError, type Interceptor, type Transport } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";

/**
 * ConnectRPC 状态码对应的中文可读错误说明。
 */
const CONNECT_CODE_MESSAGES: Readonly<Record<Code, string>> = {
  [Code.Canceled]: "请求已取消",
  [Code.Unknown]: "发生未知错误，请稍后重试",
  [Code.InvalidArgument]: "请求参数无效，请检查输入",
  [Code.DeadlineExceeded]: "请求超时，请检查网络后重试",
  [Code.NotFound]: "请求的资源不存在",
  [Code.AlreadyExists]: "资源已存在，请勿重复提交",
  [Code.PermissionDenied]: "当前账号无权限执行该操作",
  [Code.ResourceExhausted]: "配额或频率已达上限，请稍后再试",
  [Code.FailedPrecondition]: "当前状态不满足操作前提",
  [Code.Aborted]: "操作因并发冲突中止，请刷新后重试",
  [Code.OutOfRange]: "参数超出允许范围",
  [Code.Unimplemented]: "当前服务暂不支持该接口",
  [Code.Internal]: "服务内部错误，请稍后重试",
  [Code.Unavailable]: "服务暂不可用，请稍后重试",
  [Code.DataLoss]: "数据异常或已损坏",
  [Code.Unauthenticated]: "登录状态已失效，请重新连接钱包签名登录",
};

const CONNECT_CODE_HTTP_STATUS: Readonly<Record<Code, number>> = {
  [Code.Canceled]: 499,
  [Code.Unknown]: 500,
  [Code.InvalidArgument]: 400,
  [Code.DeadlineExceeded]: 504,
  [Code.NotFound]: 404,
  [Code.AlreadyExists]: 409,
  [Code.PermissionDenied]: 403,
  [Code.ResourceExhausted]: 429,
  [Code.FailedPrecondition]: 412,
  [Code.Aborted]: 409,
  [Code.OutOfRange]: 400,
  [Code.Unimplemented]: 501,
  [Code.Internal]: 500,
  [Code.Unavailable]: 503,
  [Code.DataLoss]: 500,
  [Code.Unauthenticated]: 401,
};

const RETRYABLE_CODES = new Set<Code>([
  Code.Unavailable,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Aborted,
]);

/**
 * 将 ConnectRPC 错误码映射为中文可读提示。
 */
export function describeConnectCode(code: Code): string {
  return CONNECT_CODE_MESSAGES[code] ?? "请求失败，请稍后重试";
}

/**
 * 统一的 EchelonFi ConnectRPC 错误封装，保留原始错误码与中文用户提示。
 */
export class EchelonApiError extends Error {
  readonly code: Code;
  readonly httpStatus: number;
  readonly userMessage: string;
  readonly rawMessage: string;
  readonly retryable: boolean;
  readonly traceId?: string;
  override readonly cause?: unknown;

  constructor(params: {
    code: Code;
    rawMessage: string;
    userMessage?: string;
    traceId?: string;
    cause?: unknown;
  }) {
    const userMessage = params.userMessage ?? describeConnectCode(params.code);
    super(userMessage);
    this.name = "EchelonApiError";
    this.code = params.code;
    this.httpStatus = CONNECT_CODE_HTTP_STATUS[params.code] ?? 500;
    this.rawMessage = params.rawMessage;
    this.userMessage = userMessage;
    this.retryable = RETRYABLE_CODES.has(params.code);
    this.traceId = params.traceId;
    this.cause = params.cause;
  }
}

/**
 * 将任意异常归一化为 `EchelonApiError`，便于 UI 层统一展示中文错误信息。
 */
export function toEchelonApiError(error: unknown): EchelonApiError {
  if (error instanceof EchelonApiError) {
    return error;
  }

  if (error instanceof ConnectError) {
    const traceId = error.metadata.get("x-trace-id") ?? error.metadata.get("x-request-id");
    const rawMessage = error.rawMessage || error.message;
    return new EchelonApiError({
      code: error.code,
      rawMessage,
      userMessage: describeConnectCode(error.code),
      traceId: traceId ?? undefined,
      cause: error,
    });
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  return new EchelonApiError({
    code: Code.Unknown,
    rawMessage,
    userMessage: describeConnectCode(Code.Unknown),
    cause: error,
  });
}

export interface CreateEchelonTransportOptions {
  /** 网关基地址（例如同源 `"/"` 或 `"http://127.0.0.1:4200"`）。 */
  readonly baseUrl: string;
  /** 动态获取当前会话 Bearer JWT。 */
  readonly getToken?: () => Promise<string | null | undefined> | string | null | undefined;
  /** 收到未认证错误（Code.Unauthenticated / HTTP 401）时的统一回调。 */
  readonly onUnauthorized?: (error: EchelonApiError) => void;
  /** 是否使用 Protobuf 二进制线格式（默认 JSON，便于调试与网关代理）。 */
  readonly useBinaryFormat?: boolean;
  /** 默认请求超时时间（毫秒）。 */
  readonly defaultTimeoutMs?: number;
  /** 可选自定义 fetch 实现（用于测试或凭证配置）。 */
  readonly fetch?: typeof globalThis.fetch;
  /** 额外拦截器，会在内置鉴权与错误归一化拦截器之后执行。 */
  readonly interceptors?: readonly Interceptor[];
}

/**
 * 创建内置 Bearer JWT 注入、未认证回调与错误归一化的 ConnectRPC Web 拦截器。
 */
export function createEchelonAuthInterceptor(
  options: Pick<CreateEchelonTransportOptions, "getToken" | "onUnauthorized">,
): Interceptor {
  return (next) => async (req) => {
    if (options.getToken && !req.header.has("authorization")) {
      const token = (await options.getToken())?.trim();
      if (token) {
        req.header.set("authorization", `Bearer ${token}`);
      }
    }

    try {
      return await next(req);
    } catch (error) {
      const apiError = toEchelonApiError(error);
      if (apiError.code === Code.Unauthenticated) {
        options.onUnauthorized?.(apiError);
      }
      throw apiError;
    }
  };
}

/**
 * 构造 EchelonFi 统一的 ConnectRPC Web Transport。
 */
export function createEchelonTransport(options: CreateEchelonTransportOptions): Transport {
  const authInterceptor = createEchelonAuthInterceptor({
    getToken: options.getToken,
    onUnauthorized: options.onUnauthorized,
  });

  return createConnectTransport({
    baseUrl: options.baseUrl,
    useBinaryFormat: options.useBinaryFormat ?? false,
    defaultTimeoutMs: options.defaultTimeoutMs,
    fetch: options.fetch,
    interceptors: [authInterceptor, ...(options.interceptors ?? [])],
  });
}
