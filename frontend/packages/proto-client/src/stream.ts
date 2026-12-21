export type StreamFrameKind = "auth" | "heartbeat" | "resync_required" | "event";

export interface StreamEnvelope<TPayload = unknown> {
  readonly kind: StreamFrameKind;
  readonly sequence: number;
  readonly sentAtMs: number;
  readonly payload: TPayload;
}

export const STREAM_ENDPOINT = "/echelon.stream.";
