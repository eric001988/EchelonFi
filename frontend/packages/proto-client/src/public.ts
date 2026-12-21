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
