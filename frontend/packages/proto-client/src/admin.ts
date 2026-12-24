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
  getRadarFunnel: "/echelon.admin.RadarAdminService/GetRadarFunnel",
  listRadarCandidates: "/echelon.admin.RadarAdminService/ListRadarCandidates",
  listRadarPoolEvents: "/echelon.admin.RadarAdminService/ListRadarPoolEvents",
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
  submitReleaseProposal: "/echelon.admin.OpsAdminService/SubmitReleaseProposal",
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
  getBusinessOverview: "/echelon.admin.OpsAdminService/GetBusinessOverview",
  updateBuilderFeeConfig: "/echelon.admin.OpsAdminService/UpdateBuilderFeeConfig",
  getRuntimeActivity: "/echelon.admin.OpsAdminService/GetRuntimeActivity",
  getCopyTradeOverview: "/echelon.admin.OpsAdminService/GetCopyTradeOverview",
  listBacktestAssets: "/echelon.admin.OpsAdminService/ListBacktestAssets",
  watchJobLogs: "/echelon.admin.OpsAdminService/WatchJobLogs",
} as const;

export const ADMIN_ROUTES = {
  radar: ADMIN_RADAR_ROUTES,
  decision: ADMIN_DECISION_ROUTES,
  intel: ADMIN_INTEL_ROUTES,
  ops: ADMIN_OPS_ROUTES,
} as const;

/**
 * 轻量 ConnectRPC 管理端服务描述符元数据（仅限 admin 应用引用）。
 */
export const ADMIN_SERVICES = {
  radar: {
    typeName: "echelon.admin.RadarAdminService",
    methods: {
      listFilterRulesets: { path: ADMIN_RADAR_ROUTES.listFilterRulesets, kind: "unary" },
      createFilterRuleset: { path: ADMIN_RADAR_ROUTES.createFilterRuleset, kind: "unary" },
      activateFilterRuleset: { path: ADMIN_RADAR_ROUTES.activateFilterRuleset, kind: "unary" },
      triggerRadarRescore: { path: ADMIN_RADAR_ROUTES.triggerRadarRescore, kind: "unary" },
      getRadarFunnel: { path: ADMIN_RADAR_ROUTES.getRadarFunnel, kind: "unary" },
      listRadarCandidates: { path: ADMIN_RADAR_ROUTES.listRadarCandidates, kind: "unary" },
      listRadarPoolEvents: { path: ADMIN_RADAR_ROUTES.listRadarPoolEvents, kind: "unary" },
    },
  },
  decision: {
    typeName: "echelon.admin.DecisionAdminService",
    methods: {
      listPromptSkills: { path: ADMIN_DECISION_ROUTES.listPromptSkills, kind: "unary" },
      upsertPromptSkill: { path: ADMIN_DECISION_ROUTES.upsertPromptSkill, kind: "unary" },
      listPromptCacheEntries: {
        path: ADMIN_DECISION_ROUTES.listPromptCacheEntries,
        kind: "unary",
      },
      triggerDecisionEval: { path: ADMIN_DECISION_ROUTES.triggerDecisionEval, kind: "unary" },
    },
  },
  intel: {
    typeName: "echelon.admin.IntelAdminService",
    methods: {
      listIntelSources: { path: ADMIN_INTEL_ROUTES.listIntelSources, kind: "unary" },
      updateIntelSource: { path: ADMIN_INTEL_ROUTES.updateIntelSource, kind: "unary" },
      listIntelTaxonomy: { path: ADMIN_INTEL_ROUTES.listIntelTaxonomy, kind: "unary" },
      upsertIntelTaxonomy: { path: ADMIN_INTEL_ROUTES.upsertIntelTaxonomy, kind: "unary" },
      triggerIntelScrape: { path: ADMIN_INTEL_ROUTES.triggerIntelScrape, kind: "unary" },
    },
  },
  ops: {
    typeName: "echelon.admin.OpsAdminService",
    methods: {
      listExperimentRounds: { path: ADMIN_OPS_ROUTES.listExperimentRounds, kind: "unary" },
      getExperimentRound: { path: ADMIN_OPS_ROUTES.getExperimentRound, kind: "unary" },
      triggerResearchRound: { path: ADMIN_OPS_ROUTES.triggerResearchRound, kind: "unary" },
      listProposals: { path: ADMIN_OPS_ROUTES.listProposals, kind: "unary" },
      submitReleaseProposal: { path: ADMIN_OPS_ROUTES.submitReleaseProposal, kind: "unary" },
      approveProposal: { path: ADMIN_OPS_ROUTES.approveProposal, kind: "unary" },
      rejectProposal: { path: ADMIN_OPS_ROUTES.rejectProposal, kind: "unary" },
      rollbackModel: { path: ADMIN_OPS_ROUTES.rollbackModel, kind: "unary" },
      listDeadLetters: { path: ADMIN_OPS_ROUTES.listDeadLetters, kind: "unary" },
      replayDeadLetter: { path: ADMIN_OPS_ROUTES.replayDeadLetter, kind: "unary" },
      getDataCoverage: { path: ADMIN_OPS_ROUTES.getDataCoverage, kind: "unary" },
      getSyncStatus: { path: ADMIN_OPS_ROUTES.getSyncStatus, kind: "unary" },
      listAsyncTasks: { path: ADMIN_OPS_ROUTES.listAsyncTasks, kind: "unary" },
      cancelAsyncTask: { path: ADMIN_OPS_ROUTES.cancelAsyncTask, kind: "unary" },
      listRuntimeConfigs: { path: ADMIN_OPS_ROUTES.listRuntimeConfigs, kind: "unary" },
      updateRuntimeConfig: { path: ADMIN_OPS_ROUTES.updateRuntimeConfig, kind: "unary" },
      listAlertEvents: { path: ADMIN_OPS_ROUTES.listAlertEvents, kind: "unary" },
      ackAlertEvent: { path: ADMIN_OPS_ROUTES.ackAlertEvent, kind: "unary" },
      forceRotateAgent: { path: ADMIN_OPS_ROUTES.forceRotateAgent, kind: "unary" },
      getSystemStatus: { path: ADMIN_OPS_ROUTES.getSystemStatus, kind: "unary" },
      getCopyTradeOverview: { path: ADMIN_OPS_ROUTES.getCopyTradeOverview, kind: "unary" },
      listBacktestAssets: { path: ADMIN_OPS_ROUTES.listBacktestAssets, kind: "unary" },
      watchJobLogs: { path: ADMIN_OPS_ROUTES.watchJobLogs, kind: "server_streaming" },
    },
  },
} as const;

export {
  type CreateEchelonTransportOptions,
  createEchelonAuthInterceptor,
  createEchelonTransport,
  describeConnectCode,
  EchelonApiError,
  toEchelonApiError,
} from "./transport.js";
