import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, it, vi } from "vitest";
import {
  createEchelonAuthInterceptor,
  describeConnectCode,
  EchelonApiError,
  toEchelonApiError,
} from "./transport.js";

describe("proto-client transport & error mapping", () => {
  it("将常见 ConnectRPC 状态码映射为中文可读提示", () => {
    expect(describeConnectCode(Code.Unauthenticated)).toContain("登录");
    expect(describeConnectCode(Code.PermissionDenied)).toContain("权限");
    expect(describeConnectCode(Code.ResourceExhausted)).toContain("配额");
    expect(describeConnectCode(Code.Unavailable)).toContain("暂不可用");
    expect(describeConnectCode(Code.InvalidArgument)).toContain("参数无效");
  });

  it("toEchelonApiError 保留 traceId、httpStatus 与可重试标记", () => {
    const raw = new ConnectError("service busy", Code.Unavailable, {
      "x-trace-id": "trace-abc-123",
    });
    const mapped = toEchelonApiError(raw);
    expect(mapped).toBeInstanceOf(EchelonApiError);
    expect(mapped.code).toBe(Code.Unavailable);
    expect(mapped.httpStatus).toBe(503);
    expect(mapped.retryable).toBe(true);
    expect(mapped.traceId).toBe("trace-abc-123");
    expect(mapped.rawMessage).toBe("service busy");
    expect(mapped.userMessage).toContain("暂不可用");

    const unknown = toEchelonApiError(new Error("boom"));
    expect(unknown.code).toBe(Code.Unknown);
    expect(unknown.retryable).toBe(false);
    expect(unknown.rawMessage).toBe("boom");
  });

  it("鉴权拦截器自动注入 Bearer JWT 且不覆盖已有头", async () => {
    const capturedHeaders: string[] = [];
    const interceptor = createEchelonAuthInterceptor({
      getToken: async () => "jwt-token-xyz",
    });

    const next = vi.fn(async (req: { header: Headers }) => {
      capturedHeaders.push(req.header.get("authorization") ?? "");
      return { stream: false, message: {} };
    });

    const invoke = interceptor(next as never);
    const req1 = { header: new Headers() };
    await invoke(req1 as never);
    expect(capturedHeaders[0]).toBe("Bearer jwt-token-xyz");

    const req2 = { header: new Headers({ authorization: "Bearer custom" }) };
    await invoke(req2 as never);
    expect(capturedHeaders[1]).toBe("Bearer custom");
  });

  it("收到 Unauthenticated 错误时触发 onUnauthorized 并抛出 EchelonApiError", async () => {
    const onUnauthorized = vi.fn();
    const interceptor = createEchelonAuthInterceptor({
      getToken: () => "expired-jwt",
      onUnauthorized,
    });

    const next = vi.fn(async () => {
      throw new ConnectError("token expired", Code.Unauthenticated);
    });

    const invoke = interceptor(next as never);
    await expect(invoke({ header: new Headers() } as never)).rejects.toMatchObject({
      name: "EchelonApiError",
      code: Code.Unauthenticated,
      httpStatus: 401,
    });

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onUnauthorized.mock.calls[0]?.[0]).toBeInstanceOf(EchelonApiError);
  });
});
