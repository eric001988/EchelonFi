export interface SiweNonceResponse {
  readonly nonce: string;
  readonly message?: string;
  readonly expiresAtMs: number;
}

export interface VerifySiweRequest {
  readonly message: string;
  readonly signature: string;
}

export interface VerifySiweResponse {
  readonly accessToken: string;
  readonly walletAddress: string;
  readonly expiresAtMs: number;
  readonly roles?: readonly string[];
  readonly subjectId?: string;
  readonly refreshToken?: string;
}

export const PUBLIC_AUTH_ROUTES = {
  issueSiweNonce: "/echelon.public.AuthService/IssueSiweNonce",
  verifySiwe: "/echelon.public.AuthService/VerifySiwe",
  refreshSession: "/echelon.public.AuthService/RefreshSession",
  logout: "/echelon.public.AuthService/Logout",
} as const;

export const PUBLIC_RADAR_ROUTES = {
  listLeaderboard: "/echelon.public.RadarPublicService/ListLeaderboard",
  getTraderPublicProfile: "/echelon.public.RadarPublicService/GetTraderPublicProfile",
  getActiveRulesetSummary: "/echelon.public.RadarPublicService/GetActiveRulesetSummary",
  getSystemBanner: "/echelon.public.RadarPublicService/GetSystemBanner",
} as const;

export const PUBLIC_INTEL_ROUTES = {
  listMacroIndices: "/echelon.public.IntelPublicService/ListMacroIndices",
  listAssetCategoryEvents: "/echelon.public.IntelPublicService/ListAssetCategoryEvents",
  getIntelSummary: "/echelon.public.IntelPublicService/GetIntelSummary",
} as const;

export const PUBLIC_WIKI_ROUTES = {
  listWikiPages: "/echelon.public.WikiPublicService/ListWikiPages",
  getWikiPage: "/echelon.public.WikiPublicService/GetWikiPage",
  listExperimentReports: "/echelon.public.WikiPublicService/ListExperimentReports",
} as const;

export const PUBLIC_ROUTES = {
  auth: PUBLIC_AUTH_ROUTES,
  radar: PUBLIC_RADAR_ROUTES,
  intel: PUBLIC_INTEL_ROUTES,
  wiki: PUBLIC_WIKI_ROUTES,
} as const;

/**
 * 轻量 ConnectRPC 服务描述符元数据（与 echelon.public.* 契约保持一致，不含 admin/internal 符号）。
 */
export const PUBLIC_SERVICES = {
  auth: {
    typeName: "echelon.public.AuthService",
    methods: {
      issueSiweNonce: { path: PUBLIC_AUTH_ROUTES.issueSiweNonce, kind: "unary" },
      verifySiwe: { path: PUBLIC_AUTH_ROUTES.verifySiwe, kind: "unary" },
      refreshSession: { path: PUBLIC_AUTH_ROUTES.refreshSession, kind: "unary" },
      logout: { path: PUBLIC_AUTH_ROUTES.logout, kind: "unary" },
    },
  },
  radar: {
    typeName: "echelon.public.RadarPublicService",
    methods: {
      listLeaderboard: { path: PUBLIC_RADAR_ROUTES.listLeaderboard, kind: "unary" },
      getTraderPublicProfile: { path: PUBLIC_RADAR_ROUTES.getTraderPublicProfile, kind: "unary" },
      getActiveRulesetSummary: {
        path: PUBLIC_RADAR_ROUTES.getActiveRulesetSummary,
        kind: "unary",
      },
      getSystemBanner: { path: PUBLIC_RADAR_ROUTES.getSystemBanner, kind: "unary" },
    },
  },
  intel: {
    typeName: "echelon.public.IntelPublicService",
    methods: {
      listMacroIndices: { path: PUBLIC_INTEL_ROUTES.listMacroIndices, kind: "unary" },
      listAssetCategoryEvents: {
        path: PUBLIC_INTEL_ROUTES.listAssetCategoryEvents,
        kind: "unary",
      },
      getIntelSummary: { path: PUBLIC_INTEL_ROUTES.getIntelSummary, kind: "unary" },
    },
  },
  wiki: {
    typeName: "echelon.public.WikiPublicService",
    methods: {
      listWikiPages: { path: PUBLIC_WIKI_ROUTES.listWikiPages, kind: "unary" },
      getWikiPage: { path: PUBLIC_WIKI_ROUTES.getWikiPage, kind: "unary" },
      listExperimentReports: { path: PUBLIC_WIKI_ROUTES.listExperimentReports, kind: "unary" },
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
