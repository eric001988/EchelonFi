import type { ServiceHealth } from "./index.js";

export interface SystemComponentStatus {
  readonly name: string;
  readonly health: ServiceHealth;
  readonly latencyMs?: number;
}

export interface GetSystemStatusResponse {
  readonly components: readonly SystemComponentStatus[];
  readonly updatedAtMs: number;
}

export const ADMIN_OPS_ROUTES = {
  approveProposal: "/echelon.admin.OpsAdminService/ApproveProposal",
  updateRuntimeConfig: "/echelon.admin.OpsAdminService/UpdateRuntimeConfig",
  getSystemStatus: "/echelon.admin.OpsAdminService/GetSystemStatus",
} as const;
