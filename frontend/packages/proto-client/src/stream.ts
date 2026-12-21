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
