import { WS_STREAM_PATH } from "@echelonfi/proto-client/stream";
import type { StreamConnectionState, StreamNotification } from "../types/terminal.js";

const JSON_SUBPROTOCOL = "echelon-stream-json";

export interface StreamClientOptions {
  readonly ticket: string;
  readonly topics: readonly string[];
  readonly lastEventId?: string;
  readonly onStateChange: (state: StreamConnectionState) => void;
  readonly onEvent: (notification: StreamNotification) => void;
}

/**
 * 构造不携带任何查询参数的纯净 WS 地址，严禁在 URL 中拼接 ?token= / ?jwt=。
 */
export function buildCleanWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${WS_STREAM_PATH}`;
}

/**
 * 建立基于一次性 Ticket + AuthFrame 首帧鉴权的 /ws/stream 实时连接。
 */
export function connectStreamSocket(options: StreamClientOptions): () => void {
  const wsUrl = buildCleanWsUrl();
  options.onStateChange("connecting");

  const socket = new WebSocket(wsUrl, [JSON_SUBPROTOCOL]);
  let closedByCaller = false;

  socket.onopen = () => {
    const authFrame = {
      auth: {
        streamTicket: options.ticket,
        topics: options.topics,
        ...(options.lastEventId ? { lastEventId: options.lastEventId } : {}),
      },
    };
    socket.send(JSON.stringify(authFrame));
  };

  socket.onmessage = (event) => {
    if (typeof event.data !== "string") {
      return;
    }
    try {
      const envelope = JSON.parse(event.data) as {
        eventId?: string;
        topic?: string;
        emittedAtMs?: string | number;
        authAck?: unknown;
        heartbeat?: unknown;
        reconnectSoon?: { reason?: string };
        resyncRequired?: { topic?: string; reason?: string };
        payload?: string;
      };

      if (envelope.authAck) {
        options.onStateChange("connected");
        options.onEvent({
          eventId: envelope.eventId ?? `ack-${Date.now()}`,
          topic: envelope.topic ?? "system",
          kind: "auth_ack",
          message: "实时流 AuthFrame 握手成功（一次性 Ticket 已核销）",
          emittedAtMs: Number(envelope.emittedAtMs ?? Date.now()),
        });
        return;
      }

      if (envelope.heartbeat) {
        return;
      }

      if (envelope.reconnectSoon) {
        options.onStateChange("degraded");
        options.onEvent({
          eventId: envelope.eventId ?? `drain-${Date.now()}`,
          topic: "system",
          kind: "reconnect_soon",
          message: `网关平滑切换提示：${envelope.reconnectSoon.reason ?? "draining"}`,
          emittedAtMs: Number(envelope.emittedAtMs ?? Date.now()),
        });
        return;
      }

      if (envelope.resyncRequired) {
        options.onStateChange("degraded");
        options.onEvent({
          eventId: envelope.eventId ?? `resync-${Date.now()}`,
          topic: envelope.resyncRequired.topic ?? "system",
          kind: "resync_required",
          message: `需重同步游标：${envelope.resyncRequired.reason ?? "cursor_expired"}`,
          emittedAtMs: Number(envelope.emittedAtMs ?? Date.now()),
        });
        return;
      }

      options.onEvent({
        eventId: envelope.eventId ?? `ev-${Date.now()}`,
        topic: envelope.topic ?? "copy.events",
        kind: "payload",
        message: "收到实时业务事件帧",
        emittedAtMs: Number(envelope.emittedAtMs ?? Date.now()),
      });
    } catch {
      // 忽略异常格式帧，避免中断连接
    }
  };

  socket.onerror = () => {
    if (!closedByCaller) {
      options.onStateChange("degraded");
    }
  };

  socket.onclose = () => {
    if (!closedByCaller) {
      options.onStateChange("disconnected");
    }
  };

  return () => {
    closedByCaller = true;
    socket.close();
  };
}
