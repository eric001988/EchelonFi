export type NetworkMode = "testnet" | "mainnet";

export type ProtoNetworkMode =
  "NETWORK_MODE_UNSPECIFIED" | "NETWORK_MODE_MAINNET" | "NETWORK_MODE_TESTNET";

export type OpenSlippageBand = "tight" | "normal" | "wide" | "extended" | "reject";

export type ProtoOpenSlippageBand =
  | "OPEN_SLIPPAGE_BAND_UNSPECIFIED"
  | "OPEN_SLIPPAGE_BAND_TIGHT"
  | "OPEN_SLIPPAGE_BAND_NORMAL"
  | "OPEN_SLIPPAGE_BAND_WIDE"
  | "OPEN_SLIPPAGE_BAND_EXTENDED"
  | "OPEN_SLIPPAGE_BAND_REJECT";

export type AsyncTaskStatus =
  "pending" | "running" | "paused" | "succeeded" | "failed" | "cancelled";

export type OrderSide = "buy" | "sell";

export type ServiceHealth = "online" | "degraded" | "offline" | "pending";

export interface TimeRange {
  readonly startMs: number;
  readonly endMs: number;
}

export interface PaginationRequest {
  readonly pageSize?: number;
  readonly cursor?: string;
}

export interface PaginationMeta {
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly totalCount?: number;
}

export interface ErrorDetail {
  readonly code: string;
  readonly message: string;
  readonly traceId?: string;
  readonly retryable?: boolean;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface AsyncTaskReceipt {
  readonly taskId: string;
  readonly scope?: string;
  readonly status: AsyncTaskStatus;
  readonly acceptedAtMs: number;
  readonly correlationId?: string;
}

export const OPEN_SLIPPAGE_BAND_BPS = {
  tight: 30,
  normal: 50,
  wide: 100,
  extended: 150,
} as const;

export const ECHELON_PREFIX = {
  public: "/echelon.public.",
  app: "/echelon.app.",
  admin: "/echelon.admin.",
  stream: "/echelon.stream.",
} as const;

export type RpcMethodKind = "unary" | "server_streaming";

export interface RpcMethodMeta<TPath extends string = string> {
  readonly path: TPath;
  readonly kind: RpcMethodKind;
}

export interface ServiceDescriptorMeta<
  TTypeName extends string = string,
  TMethods extends Readonly<Record<string, RpcMethodMeta>> = Readonly<
    Record<string, RpcMethodMeta>
  >,
> {
  readonly typeName: TTypeName;
  readonly methods: TMethods;
}
