export type NetworkMode = "testnet" | "mainnet";

export type ServiceHealth = "online" | "degraded" | "offline" | "pending";

export interface PaginationRequest {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface PaginationMeta {
  readonly nextCursor?: string;
  readonly hasMore: boolean;
}

export interface ErrorDetail {
  readonly code: string;
  readonly message: string;
  readonly traceId?: string;
}

export const ECHELON_PREFIX = {
  public: "/echelon.public.",
  app: "/echelon.app.",
  admin: "/echelon.admin.",
  stream: "/echelon.stream.",
} as const;
