import type { NetworkMode } from "./index.js";

/**
 * app 命名空间请求严禁携带 user_id，统一由网关 JWT 注入。
 */
export interface CreateSubscriptionRequest {
  readonly signalNetwork: NetworkMode;
  readonly executionNetwork: NetworkMode;
  readonly maxOpenSlippageBps: number;
}

export interface SubscriptionSummary {
  readonly subscriptionId: string;
  readonly signalNetwork: NetworkMode;
  readonly executionNetwork: NetworkMode;
  readonly maxOpenSlippageBps: number;
  readonly active: boolean;
}

export const APP_COPY_ROUTES = {
  createSubscription: "/echelon.app.CopyService/CreateSubscription",
  listSubscriptions: "/echelon.app.CopyService/ListSubscriptions",
  stopSubscription: "/echelon.app.CopyService/StopSubscription",
} as const;
