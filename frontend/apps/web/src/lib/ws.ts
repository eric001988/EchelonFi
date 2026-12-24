import {
  createEchelonStreamClient,
  type StreamEnvelope,
  WS_STREAM_PATH,
} from "@echelonfi/proto-client/stream";
import type { StreamConnectionState, StreamNotification } from "../types/terminal.js";

export interface StreamClientOptions {
  readonly ticket?: string;
  readonly getTicket?: () => Promise<string | null | undefined>;
  readonly topics: readonly string[];
  readonly lastEventId?: string;
  readonly onStateChange: (state: StreamConnectionState) => void;
  readonly onEvent: (notification: StreamNotification) => void;
  readonly onBusinessEvent?: (envelope: StreamEnvelope<unknown>) => void;
}

/**
 * 构造不携带任何查询参数的纯净 WS 地址，严禁在 URL 中拼接 ?token= / ?jwt=。
 */
export function buildCleanWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${WS_STREAM_PATH}`;
}

const TOPIC_LABELS: Record<string, string> = {
  "copy.fill": "跟单成交",
  "order.user": "订单状态",
  "backtest.progress": "回测进度",
  "public.intel": "市场情报",
  "copy.events": "跟单动态",
};

function formatTopicLabel(topic: string): string {
  return TOPIC_LABELS[topic] ?? topic;
}

function summarizePayload(topic: string, payload: unknown): string {
  const label = formatTopicLabel(topic);
  if (typeof payload === "string" && payload.trim()) {
    try {
      const decoded = JSON.parse(payload) as Record<string, unknown>;
      const msg = decoded.message ?? decoded.summary ?? decoded.action ?? decoded.status;
      if (typeof msg === "string" && msg.trim()) {
        return `${label}: ${msg}`;
      }
    } catch {
      // 可能是 base64 编码的二进制载荷，仅展示摘要长度
      return `收到实时业务帧（${label}，${payload.length} 字节编码载荷）`;
    }
  }
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const msg = obj.message ?? obj.summary ?? obj.coin ?? obj.status;
    if (typeof msg === "string" && msg.trim()) {
      return `${label}: ${msg}`;
    }
  }
  return `收到实时业务事件（${label}）`;
}

/**
 * 复用 @echelonfi/proto-client/stream 的统一客户端建立 /ws/stream 实时连接：
 * - 首帧 AuthFrame 鉴权（一次性 Ticket，绝不拼 URL Query）
 * - 自动指数退避重连、心跳 Ping、last_event_id 无损补帧与 reconnect_soon 迁流
 */
export function connectStreamSocket(options: StreamClientOptions): () => void {
  const wsUrl = buildCleanWsUrl();

  const client = createEchelonStreamClient({
    url: wsUrl,
    getTicket: options.getTicket ?? (async () => options.ticket),
    topics: options.topics,
    initialLastEventId: options.lastEventId,
    onStateChange: (state) => {
      if (state === "open") {
        options.onStateChange("connected");
      } else if (state === "connecting" || state === "authenticating") {
        options.onStateChange("connecting");
      } else if (state === "reconnecting") {
        options.onStateChange("degraded");
      } else {
        options.onStateChange("disconnected");
      }
    },
    onAuthAck: (ack) => {
      const labels = ack.acceptedTopics.map(formatTopicLabel);
      options.onEvent({
        eventId: `ack-${Date.now()}`,
        topic: "system",
        kind: "auth_ack",
        message: `实时流握手成功（已订阅 ${labels.join("、") || "默认频道"}）`,
        emittedAtMs: Date.now(),
      });
    },
    onReconnectSoon: (info) => {
      options.onStateChange("degraded");
      options.onEvent({
        eventId: `drain-${Date.now()}`,
        topic: "system",
        kind: "reconnect_soon",
        message: `网关平滑切换，正在自动重连（${info.reason || "draining"}）`,
        emittedAtMs: Date.now(),
      });
    },
    onResyncRequired: (info) => {
      options.onStateChange("degraded");
      options.onEvent({
        eventId: `resync-${Date.now()}`,
        topic: info.topic || "system",
        kind: "resync_required",
        message: `检测到游标过期，正在重同步（${info.reason || "cursor_expired"}）`,
        emittedAtMs: Date.now(),
      });
    },
    onFrame: (envelope) => {
      if (
        envelope.kind === "heartbeat" ||
        envelope.kind === "auth_ack" ||
        envelope.kind === "reconnect_soon" ||
        envelope.kind === "resync_required"
      ) {
        return;
      }
      options.onBusinessEvent?.(envelope);
      options.onEvent({
        eventId: envelope.eventId || `ev-${Date.now()}`,
        topic: envelope.topic || "copy.events",
        kind: envelope.kind,
        message: summarizePayload(envelope.topic || "copy.events", envelope.payload),
        emittedAtMs: envelope.emittedAtMs || Date.now(),
      });
    },
    onError: (err) => {
      options.onStateChange("degraded");
      options.onEvent({
        eventId: `err-${Date.now()}`,
        topic: "system",
        kind: "error",
        message: err.message || "实时流连接异常",
        emittedAtMs: Date.now(),
      });
    },
  });

  client.connect();

  return () => {
    client.close("component_unmount");
  };
}
