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

export const ADMIN_RADAR_ROUTES = {
  listFilterRulesets: "/echelon.admin.RadarAdminService/ListFilterRulesets",
  createFilterRuleset: "/echelon.admin.RadarAdminService/CreateFilterRuleset",
  activateFilterRuleset: "/echelon.admin.RadarAdminService/ActivateFilterRuleset",
  triggerRadarRescore: "/echelon.admin.RadarAdminService/TriggerRadarRescore",
} as const;

export const ADMIN_DECISION_ROUTES = {
  listPromptSkills: "/echelon.admin.DecisionAdminService/ListPromptSkills",
  upsertPromptSkill: "/echelon.admin.DecisionAdminService/UpsertPromptSkill",
  listPromptCacheEntries: "/echelon.admin.DecisionAdminService/ListPromptCacheEntries",
  triggerDecisionEval: "/echelon.admin.DecisionAdminService/TriggerDecisionEval",
} as const;

export const ADMIN_INTEL_ROUTES = {
  listIntelSources: "/echelon.admin.IntelAdminService/ListIntelSources",
  updateIntelSource: "/echelon.admin.IntelAdminService/UpdateIntelSource",
  listIntelTaxonomy: "/echelon.admin.IntelAdminService/ListIntelTaxonomy",
  upsertIntelTaxonomy: "/echelon.admin.IntelAdminService/UpsertIntelTaxonomy",
  triggerIntelScrape: "/echelon.admin.IntelAdminService/TriggerIntelScrape",
} as const;

export const ADMIN_OPS_ROUTES = {
  listExperimentRounds: "/echelon.admin.OpsAdminService/ListExperimentRounds",
  getExperimentRound: "/echelon.admin.OpsAdminService/GetExperimentRound",
  triggerResearchRound: "/echelon.admin.OpsAdminService/TriggerResearchRound",
  listProposals: "/echelon.admin.OpsAdminService/ListProposals",
  approveProposal: "/echelon.admin.OpsAdminService/ApproveProposal",
  rejectProposal: "/echelon.admin.OpsAdminService/RejectProposal",
  rollbackModel: "/echelon.admin.OpsAdminService/RollbackModel",
  listDeadLetters: "/echelon.admin.OpsAdminService/ListDeadLetters",
  replayDeadLetter: "/echelon.admin.OpsAdminService/ReplayDeadLetter",
  getDataCoverage: "/echelon.admin.OpsAdminService/GetDataCoverage",
  getSyncStatus: "/echelon.admin.OpsAdminService/GetSyncStatus",
  listAsyncTasks: "/echelon.admin.OpsAdminService/ListAsyncTasks",
  cancelAsyncTask: "/echelon.admin.OpsAdminService/CancelAsyncTask",
  listRuntimeConfigs: "/echelon.admin.OpsAdminService/ListRuntimeConfigs",
  updateRuntimeConfig: "/echelon.admin.OpsAdminService/UpdateRuntimeConfig",
  listAlertEvents: "/echelon.admin.OpsAdminService/ListAlertEvents",
  ackAlertEvent: "/echelon.admin.OpsAdminService/AckAlertEvent",
  forceRotateAgent: "/echelon.admin.OpsAdminService/ForceRotateAgent",
  getSystemStatus: "/echelon.admin.OpsAdminService/GetSystemStatus",
  watchJobLogs: "/echelon.admin.OpsAdminService/WatchJobLogs",
} as const;

export const ADMIN_ROUTES = {
  radar: ADMIN_RADAR_ROUTES,
  decision: ADMIN_DECISION_ROUTES,
  intel: ADMIN_INTEL_ROUTES,
  ops: ADMIN_OPS_ROUTES,
} as const;
