import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertSafeStreamUrl,
  computeReconnectBackoffMs,
  createEchelonStreamClient,
  type StreamConnectionState,
  type StreamEnvelope,
  type WebSocketLike,
  WS_STREAM_JSON_SUBPROTOCOL,
} from "./stream.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {}

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(String(data));
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" } as CloseEvent);
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  simulateJsonMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  simulateDrop(code = 1006, reason = "network_drop"): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

describe("proto-client stream client", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("严禁在 WebSocket URL 查询参数中携带 token/ticket", () => {
    expect(() => assertSafeStreamUrl("ws://127.0.0.1:4200/ws/stream?token=abc")).toThrow(
      /安全校验失败/,
    );
    expect(() => assertSafeStreamUrl("wss://api.example.com/ws/stream?stream_ticket=xyz")).toThrow(
      /安全校验失败/,
    );
    expect(() => assertSafeStreamUrl("ws://127.0.0.1:4200/ws/stream?access_token=123")).toThrow(
      /安全校验失败/,
    );
    expect(assertSafeStreamUrl("ws://127.0.0.1:4200/ws/stream")).toBe(
      "ws://127.0.0.1:4200/ws/stream",
    );
  });

  it("首帧优先使用一次性 streamTicket 鉴权，绝不拼接 URL token", async () => {
    const sockets: MockWebSocket[] = [];
    const states: StreamConnectionState[] = [];
    const frames: StreamEnvelope<unknown>[] = [];

    const client = createEchelonStreamClient({
      url: "ws://127.0.0.1:4200/ws/stream",
      topics: ["copy.fill", "backtest.task-1"],
      getTicket: async () => "one-time-ticket-001",
      getToken: async () => "should-not-be-used",
      pingIntervalMs: 0,
      webSocketFactory: (url, protocols) => {
        const ws = new MockWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
      onFrame: (frame) => frames.push(frame),
      onStateChange: (state) => states.push(state),
    });

    client.connect();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0];
    expect(ws?.url).toBe("ws://127.0.0.1:4200/ws/stream");
    expect(ws?.url).not.toContain("ticket");
    expect(ws?.url).not.toContain("token");
    expect(ws?.protocols).toEqual([WS_STREAM_JSON_SUBPROTOCOL]);

    ws?.simulateOpen();
    await vi.runAllTimersAsync();

    expect(ws?.sent).toHaveLength(1);
    expect(JSON.parse(ws?.sent[0] ?? "{}")).toEqual({
      auth: {
        streamTicket: "one-time-ticket-001",
        lastEventId: "",
        topics: ["copy.fill", "backtest.task-1"],
      },
    });

    ws?.simulateJsonMessage({
      eventId: "",
      topic: "",
      seq: "0",
      emittedAtMs: "1700000000000",
      authAck: {
        sessionId: "sess-1",
        expiresAtMs: "1700003600000",
        acceptedTopics: ["copy.fill", "backtest.task-1"],
      },
    });

    expect(client.getState()).toBe("open");
    expect(states).toContain("open");
    expect(frames[0]?.kind).toBe("auth_ack");

    client.close();
  });

  it("断线后按指数退避重连并在 AuthFrame 中携带最新 lastEventId 补帧", async () => {
    const sockets: MockWebSocket[] = [];
    const client = createEchelonStreamClient({
      url: "ws://127.0.0.1:4200/ws/stream",
      topics: ["copy.fill"],
      getToken: () => "bearer-jwt-fallback",
      baseBackoffMs: 500,
      maxBackoffMs: 4000,
      pingIntervalMs: 0,
      random: () => 1,
      webSocketFactory: (url, protocols) => {
        const ws = new MockWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
      onFrame: () => {},
    });

    client.connect();
    const first = sockets[0];
    first?.simulateOpen();
    await Promise.resolve();
    await Promise.resolve();

    first?.simulateJsonMessage({
      eventId: "copy.fill:42",
      topic: "copy.fill",
      seq: "42",
      emittedAtMs: "1700000001000",
      payload: { ok: true },
    });
    // 心跳帧不应覆盖业务事件游标。
    first?.simulateJsonMessage({
      eventId: "hb:999",
      topic: "",
      seq: "999",
      emittedAtMs: "1700000002000",
      heartbeat: { serverTimeMs: "1700000002000", seq: "999" },
    });
    expect(client.getLastEventId()).toBe("copy.fill:42");

    first?.simulateDrop(1006, "unexpected");
    expect(client.getState()).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    const second = sockets[1];
    second?.simulateOpen();
    await Promise.resolve();
    await Promise.resolve();

    expect(JSON.parse(second?.sent[0] ?? "{}")).toEqual({
      auth: {
        bearerToken: "bearer-jwt-fallback",
        lastEventId: "copy.fill:42",
        topics: ["copy.fill"],
      },
    });

    client.close();
  });

  it("收到 reconnectSoon 后立即优雅断开并在抖动时间后迁流重连", async () => {
    const sockets: MockWebSocket[] = [];
    const onReconnectSoon = vi.fn();
    const client = createEchelonStreamClient({
      url: "ws://127.0.0.1:4200/ws/stream",
      topics: ["ops.alerts"],
      getTicket: () => "ticket-new",
      pingIntervalMs: 0,
      random: () => 0.5,
      onReconnectSoon,
      webSocketFactory: (url, protocols) => {
        const ws = new MockWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
      onFrame: () => {},
    });

    client.connect();
    const ws1 = sockets[0];
    ws1?.simulateOpen();
    await Promise.resolve();
    await Promise.resolve();

    ws1?.simulateJsonMessage({
      eventId: "ops.alerts:7",
      topic: "ops.alerts",
      seq: "7",
      emittedAtMs: "1700000003000",
      payload: { level: "P1" },
    });

    ws1?.simulateJsonMessage({
      eventId: "",
      topic: "",
      seq: "0",
      emittedAtMs: "1700000004000",
      reconnectSoon: {
        deadlineMs: "1700000010000",
        jitterMaxMs: 1000,
        reason: "draining",
      },
    });

    expect(onReconnectSoon).toHaveBeenCalledWith({
      deadlineMs: 1700000010000,
      jitterMaxMs: 1000,
      reason: "draining",
    });
    expect(ws1?.closeCalls[0]?.reason).toBe("reconnect_soon");

    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1];
    ws2?.simulateOpen();
    await Promise.resolve();
    await Promise.resolve();

    expect(JSON.parse(ws2?.sent[0] ?? "{}")).toEqual({
      auth: {
        streamTicket: "ticket-new",
        lastEventId: "ops.alerts:7",
        topics: ["ops.alerts"],
      },
    });

    client.close();
  });

  it("computeReconnectBackoffMs 按指数增长并封顶于 maxBackoffMs", () => {
    expect(computeReconnectBackoffMs(0, 500, 4000, 1)).toBe(500);
    expect(computeReconnectBackoffMs(1, 500, 4000, 1)).toBe(1000);
    expect(computeReconnectBackoffMs(4, 500, 4000, 1)).toBe(4000);
    expect(computeReconnectBackoffMs(0, 500, 4000, 0)).toBe(375);
  });
});
