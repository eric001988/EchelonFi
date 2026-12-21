export type StreamFrameKind =
  | "heartbeat"
  | "resync_required"
  | "auth_frame"
  | "subscribe"
  | "unsubscribe"
  | "cancel_task"
  | "reconnect_soon"
  | "auth_ack"
  | "ping"
  | "payload";

export interface StreamEnvelope<TPayload = unknown> {
  readonly eventId: string;
  readonly topic: string;
  readonly seq: number;
  readonly emittedAtMs: number;
  readonly schemaFingerprint?: string;
  readonly kind: StreamFrameKind;
  readonly payload: TPayload;
}

export interface CancelTaskFrame {
  readonly taskId: string;
  readonly idempotencyKey?: string;
  readonly reason?: string;
}

export const STREAM_ENDPOINT = "/echelon.stream.";
export const WS_STREAM_PATH = "/ws/stream";
export const WS_STREAM_JSON_SUBPROTOCOL = "echelon-stream-json";

const FORBIDDEN_QUERY_TOKEN_KEYS = new Set([
  "token",
  "access_token",
  "accesstoken",
  "jwt",
  "auth",
  "authorization",
  "bearer",
  "ticket",
  "stream_ticket",
  "streamticket",
]);

export type StreamConnectionState =
  "idle" | "connecting" | "authenticating" | "open" | "reconnecting" | "closed";

export interface StreamStateDetail {
  readonly attempt: number;
  readonly reason?: string;
  readonly nextRetryMs?: number;
  readonly sessionId?: string;
  readonly acceptedTopics?: readonly string[];
}

export interface AuthAckPayload {
  readonly sessionId: string;
  readonly expiresAtMs: number;
  readonly acceptedTopics: readonly string[];
}

export interface ReconnectSoonPayload {
  readonly deadlineMs: number;
  readonly jitterMaxMs: number;
  readonly reason: string;
}

export interface ResyncRequiredPayload {
  readonly topic: string;
  readonly reason: string;
  readonly earliestAvailableEventId: string;
  readonly earliestAvailableSeq: number;
  readonly latestEventId: string;
}

export interface HeartbeatPayload {
  readonly serverTimeMs: number;
  readonly seq: number;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string, protocols?: string | string[]) => WebSocketLike;

export interface CreateEchelonStreamClientOptions {
  /** 唯一实时流地址（如 `ws://127.0.0.1:4200/ws/stream`），严禁在 URL 查询参数中拼接 token/ticket。 */
  readonly url: string;
  /** 优先获取 30s 一次性不透明流票据（推荐路径）。 */
  readonly getTicket?: () => Promise<string | null | undefined> | string | null | undefined;
  /** 备用获取 Bearer JWT，仅在首帧 AuthFrame 中发送，绝不拼接到 URL。 */
  readonly getToken?: () => Promise<string | null | undefined> | string | null | undefined;
  /** 建连后首帧订阅的主题列表。 */
  readonly topics?: readonly string[];
  /** 初始断线补帧游标 `last_event_id`。 */
  readonly initialLastEventId?: string;
  /** 收到每一帧后的业务回调。 */
  readonly onFrame: (frame: StreamEnvelope<unknown>) => void;
  /** 连接状态变化回调。 */
  readonly onStateChange?: (state: StreamConnectionState, detail?: StreamStateDetail) => void;
  /** 收到 `auth_ack` 确认帧时的回调。 */
  readonly onAuthAck?: (ack: AuthAckPayload) => void;
  /** 收到 `resync_required` 强制重同步帧时的回调。 */
  readonly onResyncRequired?: (info: ResyncRequiredPayload) => void;
  /** 收到 `reconnect_soon` 优雅迁流通知时的回调。 */
  readonly onReconnectSoon?: (info: ReconnectSoonPayload) => void;
  /** 错误回调（非致命鉴权/解析/建连异常）。 */
  readonly onError?: (error: Error) => void;
  /** 指数退避初始延迟（毫秒），默认 500ms。 */
  readonly baseBackoffMs?: number;
  /** 指数退避最大延迟（毫秒），默认 30000ms。 */
  readonly maxBackoffMs?: number;
  /** 主动心跳 Ping 周期（毫秒），设为 0 关闭。默认 20000ms。 */
  readonly pingIntervalMs?: number;
  /** 是否在重连时自动启用 JSON 调试子协议（浏览器默认 true）。 */
  readonly useJsonSubprotocol?: boolean;
  /** 测试或自定义环境注入 WebSocket 构造函数。 */
  readonly webSocketFactory?: WebSocketFactory;
  /** 测试可注入的随机数生成器（范围 [0, 1)）。 */
  readonly random?: () => number;
}

export interface EchelonStreamClient {
  /** 建立连接（重复调用不会创建多条并行连接）。 */
  connect(): void;
  /** 主动关闭连接并停止自动重连。 */
  close(reason?: string): void;
  /** 动态追加订阅主题（同时记入重连主题集合）。 */
  subscribe(topics: readonly string[], lastEventId?: string): void;
  /** 动态取消订阅主题。 */
  unsubscribe(topics: readonly string[]): void;
  /** 通过实时流发送取消异步任务控制帧。 */
  cancelTask(frame: CancelTaskFrame): void;
  /** 获取当前已确认的最新事件游标 `last_event_id`。 */
  getLastEventId(): string;
  /** 获取当前连接状态。 */
  getState(): StreamConnectionState;
}

/**
 * 校验实时流 URL，确保绝对没有在 Query 参数中泄露 token/jwt/ticket 等凭证。
 */
export function assertSafeStreamUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("实时流地址不能为空");
  }

  const parsed = new URL(
    trimmed,
    typeof window !== "undefined" ? window.location.href : "ws://localhost",
  );
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_QUERY_TOKEN_KEYS.has(key.toLowerCase())) {
      throw new Error(
        `安全校验失败：严禁在 WebSocket URL 中传递凭证参数 "${key}"，请使用首帧 AuthFrame`,
      );
    }
  }
  return trimmed;
}

function toSafeNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function pickString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string") {
      return val;
    }
  }
  return "";
}

function pickRecord(
  record: Record<string, unknown>,
  ...keys: string[]
): Record<string, unknown> | null {
  for (const key of keys) {
    const val = record[key];
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
  }
  return null;
}

function decodeJsonEnvelope(rawText: string): StreamEnvelope<unknown> | null {
  const parsed: unknown = JSON.parse(rawText);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const eventId = pickString(obj, "eventId", "event_id");
  const topic = pickString(obj, "topic");
  const seq = toSafeNumber(obj.seq, 0);
  const emittedAtMs = toSafeNumber(obj.emittedAtMs ?? obj.emitted_at_ms, 0);
  const schemaFingerprint = pickString(obj, "schemaFingerprint", "schema_fingerprint") || undefined;

  const heartbeat = pickRecord(obj, "heartbeat");
  if (heartbeat) {
    return {
      eventId,
      topic,
      seq,
      emittedAtMs,
      schemaFingerprint,
      kind: "heartbeat",
      payload: {
        serverTimeMs: toSafeNumber(heartbeat.serverTimeMs ?? heartbeat.server_time_ms, 0),
        seq: toSafeNumber(heartbeat.seq, 0),
      } satisfies HeartbeatPayload,
    };
  }

  const authAck = pickRecord(obj, "authAck", "auth_ack");
  if (authAck) {
    const acceptedTopicsRaw = authAck.acceptedTopics ?? authAck.accepted_topics;
    const acceptedTopics = Array.isArray(acceptedTopicsRaw)
      ? acceptedTopicsRaw.filter((item): item is string => typeof item === "string")
      : [];
    return {
      eventId,
      topic,
      seq,
      emittedAtMs,
      schemaFingerprint,
      kind: "auth_ack",
      payload: {
        sessionId: pickString(authAck, "sessionId", "session_id"),
        expiresAtMs: toSafeNumber(authAck.expiresAtMs ?? authAck.expires_at_ms, 0),
        acceptedTopics,
      } satisfies AuthAckPayload,
    };
  }

  const resync = pickRecord(obj, "resyncRequired", "resync_required");
  if (resync) {
    return {
      eventId,
      topic,
      seq,
      emittedAtMs,
      schemaFingerprint,
      kind: "resync_required",
      payload: {
        topic: pickString(resync, "topic"),
        reason: pickString(resync, "reason"),
        earliestAvailableEventId: pickString(
          resync,
          "earliestAvailableEventId",
          "earliest_available_event_id",
        ),
        earliestAvailableSeq: toSafeNumber(
          resync.earliestAvailableSeq ?? resync.earliest_available_seq,
          0,
        ),
        latestEventId: pickString(resync, "latestEventId", "latest_event_id"),
      } satisfies ResyncRequiredPayload,
    };
  }

  const reconnectSoon = pickRecord(obj, "reconnectSoon", "reconnect_soon");
  if (reconnectSoon) {
    return {
      eventId,
      topic,
      seq,
      emittedAtMs,
      schemaFingerprint,
      kind: "reconnect_soon",
      payload: {
        deadlineMs: toSafeNumber(reconnectSoon.deadlineMs ?? reconnectSoon.deadline_ms, 0),
        jitterMaxMs: toSafeNumber(reconnectSoon.jitterMaxMs ?? reconnectSoon.jitter_max_ms, 2000),
        reason: pickString(reconnectSoon, "reason"),
      } satisfies ReconnectSoonPayload,
    };
  }

  const rawKind = pickString(obj, "kind");
  const knownKind: StreamFrameKind =
    rawKind === "heartbeat" ||
    rawKind === "resync_required" ||
    rawKind === "auth_frame" ||
    rawKind === "subscribe" ||
    rawKind === "unsubscribe" ||
    rawKind === "cancel_task" ||
    rawKind === "reconnect_soon" ||
    rawKind === "auth_ack" ||
    rawKind === "ping"
      ? rawKind
      : "payload";

  return {
    eventId,
    topic,
    seq,
    emittedAtMs,
    schemaFingerprint,
    kind: knownKind,
    payload: obj.payload ?? null,
  };
}

/**
 * 计算带抖动的指数退避等待时长（毫秒）。
 */
export function computeReconnectBackoffMs(
  attempt: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  randomValue: number,
): number {
  const safeAttempt = Math.max(0, attempt);
  const exp = Math.min(maxBackoffMs, baseBackoffMs * 2 ** safeAttempt);
  const clampedRandom = Math.max(0, Math.min(1, randomValue));
  return Math.round(exp * (0.75 + clampedRandom * 0.25));
}

/**
 * 创建唯一的 `/ws/stream` 实时流客户端：
 * - 强制首帧 `AuthFrame` 认证（优先一次性 ticket，备用 Bearer JWT），严禁 URL query 传凭证；
 * - 断线指数退避重连，自动携带 `last_event_id` 执行无损补帧；
 * - 收到 `reconnect_soon` 优雅迁流通知后按随机抖动立即重连切换副本。
 */
export function createEchelonStreamClient(
  options: CreateEchelonStreamClientOptions,
): EchelonStreamClient {
  const safeUrl = assertSafeStreamUrl(options.url);
  const baseBackoffMs = options.baseBackoffMs ?? 500;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const pingIntervalMs = options.pingIntervalMs ?? 20_000;
  const useJsonSubprotocol = options.useJsonSubprotocol ?? true;
  const random = options.random ?? Math.random;
  const createSocket: WebSocketFactory =
    options.webSocketFactory ?? ((url, protocols) => new WebSocket(url, protocols));

  const topicSet = new Set<string>(options.topics ?? []);
  let lastEventId = options.initialLastEventId ?? "";
  let state: StreamConnectionState = "idle";
  let socket: WebSocketLike | null = null;
  let manuallyClosed = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let migrating = false;

  const setState = (next: StreamConnectionState, detail?: StreamStateDetail) => {
    state = next;
    options.onStateChange?.(next, detail);
  };

  const clearTimers = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const startPingLoop = () => {
    if (pingIntervalMs <= 0) {
      return;
    }
    if (pingTimer !== null) {
      clearInterval(pingTimer);
    }
    pingTimer = setInterval(() => {
      if (socket && socket.readyState === 1) {
        socket.send(JSON.stringify({ ping: { clientTsMs: String(Date.now()) } }));
      }
    }, pingIntervalMs);
  };

  const sendControlFrame = (payload: Record<string, unknown>) => {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify(payload));
    }
  };

  const scheduleReconnect = (reason: string, fixedDelayMs?: number) => {
    if (manuallyClosed || reconnectTimer !== null) {
      return;
    }
    const delayMs =
      fixedDelayMs !== undefined
        ? Math.max(0, Math.round(fixedDelayMs))
        : computeReconnectBackoffMs(reconnectAttempt, baseBackoffMs, maxBackoffMs, random());
    reconnectAttempt += 1;
    setState("reconnecting", {
      attempt: reconnectAttempt,
      reason,
      nextRetryMs: delayMs,
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!manuallyClosed) {
        openConnection();
      }
    }, delayMs);
  };

  const handleAuthHandshake = async (ws: WebSocketLike) => {
    setState("authenticating", { attempt: reconnectAttempt });
    try {
      const ticket = (await options.getTicket?.())?.trim();
      const token = ticket ? undefined : (await options.getToken?.())?.trim();
      if (manuallyClosed || socket !== ws) {
        return;
      }

      if (!ticket && !token) {
        throw new Error("缺少实时流认证凭证（ticket 或 token）");
      }

      const auth: Record<string, unknown> = {
        lastEventId,
        topics: Array.from(topicSet),
      };
      if (ticket) {
        auth.streamTicket = ticket;
      } else if (token) {
        auth.bearerToken = token;
      }
      ws.send(JSON.stringify({ auth }));
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      options.onError?.(err);
      ws.close(4401, "missing_credentials");
    }
  };

  const handleMessage = (event: MessageEvent) => {
    if (typeof event.data !== "string") {
      // 二进制帧直接透传为 payload，待上游 protobuf 解码器消费。
      options.onFrame({
        eventId: "",
        topic: "",
        seq: 0,
        emittedAtMs: Date.now(),
        kind: "payload",
        payload: event.data,
      });
      return;
    }

    let envelope: StreamEnvelope<unknown> | null;
    try {
      envelope = decodeJsonEnvelope(event.data);
    } catch (error) {
      options.onError?.(error instanceof Error ? error : new Error("实时流消息 JSON 解析失败"));
      return;
    }
    if (!envelope) {
      return;
    }

    // 仅在有效非心跳帧上推进补帧游标，保证断线重连后无损续传。
    if (envelope.kind !== "heartbeat" && envelope.kind !== "auth_ack" && envelope.eventId) {
      lastEventId = envelope.eventId;
    }

    if (envelope.kind === "auth_ack") {
      const ack = envelope.payload as AuthAckPayload;
      reconnectAttempt = 0;
      setState("open", {
        attempt: 0,
        sessionId: ack.sessionId,
        acceptedTopics: ack.acceptedTopics,
      });
      startPingLoop();
      options.onAuthAck?.(ack);
    } else if (envelope.kind === "resync_required") {
      options.onResyncRequired?.(envelope.payload as ResyncRequiredPayload);
    } else if (envelope.kind === "reconnect_soon") {
      const info = envelope.payload as ReconnectSoonPayload;
      options.onReconnectSoon?.(info);
      if (!migrating && !manuallyClosed) {
        migrating = true;
        const jitterDelayMs = Math.round(
          Math.max(0, info.jitterMaxMs) * Math.max(0, Math.min(1, random())),
        );
        const currentSocket = socket;
        socket = null;
        if (pingTimer !== null) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        currentSocket?.close(1000, "reconnect_soon");
        migrating = false;
        scheduleReconnect(info.reason || "reconnect_soon", jitterDelayMs);
      }
    }

    options.onFrame(envelope);
  };

  const openConnection = () => {
    if (manuallyClosed) {
      return;
    }
    clearTimers();
    setState("connecting", { attempt: reconnectAttempt });

    let ws: WebSocketLike;
    try {
      ws = useJsonSubprotocol
        ? createSocket(safeUrl, [WS_STREAM_JSON_SUBPROTOCOL])
        : createSocket(safeUrl);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      options.onError?.(err);
      scheduleReconnect("socket_init_failed");
      return;
    }

    socket = ws;

    ws.onopen = () => {
      if (socket !== ws || manuallyClosed) {
        return;
      }
      void handleAuthHandshake(ws);
    };

    ws.onmessage = (event) => {
      if (socket !== ws || manuallyClosed) {
        return;
      }
      handleMessage(event);
    };

    ws.onerror = () => {
      if (socket !== ws || manuallyClosed) {
        return;
      }
      options.onError?.(new Error("实时流连接异常"));
    };

    ws.onclose = (event) => {
      if (socket !== ws) {
        return;
      }
      socket = null;
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (manuallyClosed) {
        setState("closed", { attempt: 0, reason: event?.reason || "client_closed" });
        return;
      }
      scheduleReconnect(event?.reason || `close_${event?.code ?? 1006}`);
    };
  };

  return {
    connect() {
      if (socket !== null || state === "connecting" || state === "authenticating") {
        return;
      }
      manuallyClosed = false;
      openConnection();
    },
    close(reason = "client_closed") {
      manuallyClosed = true;
      clearTimers();
      const current = socket;
      socket = null;
      current?.close(1000, reason);
      setState("closed", { attempt: 0, reason });
    },
    subscribe(topics, cursor) {
      const normalized = topics.map((t) => t.trim()).filter(Boolean);
      if (normalized.length === 0) {
        return;
      }
      for (const topic of normalized) {
        topicSet.add(topic);
      }
      sendControlFrame({
        subscribe: {
          topics: normalized,
          lastEventId: cursor ?? lastEventId,
        },
      });
    },
    unsubscribe(topics) {
      const normalized = topics.map((t) => t.trim()).filter(Boolean);
      if (normalized.length === 0) {
        return;
      }
      for (const topic of normalized) {
        topicSet.delete(topic);
      }
      sendControlFrame({
        unsubscribe: {
          topics: normalized,
        },
      });
    },
    cancelTask(frame) {
      sendControlFrame({
        cancelTask: {
          taskId: frame.taskId,
          idempotencyKey: frame.idempotencyKey ?? "",
          reason: frame.reason ?? "",
        },
      });
    },
    getLastEventId() {
      return lastEventId;
    },
    getState() {
      return state;
    },
  };
}
