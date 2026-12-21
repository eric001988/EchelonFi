export interface SiweNonceResponse {
  readonly nonce: string;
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
}

export const PUBLIC_AUTH_ROUTES = {
  issueSiweNonce: "/echelon.public.AuthService/IssueSiweNonce",
  verifySiwe: "/echelon.public.AuthService/VerifySiwe",
} as const;
