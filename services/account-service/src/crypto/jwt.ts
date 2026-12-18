import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  exportJWK,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
  type JWK,
} from 'jose';
import type { EvmAddress } from '@echelonfi/contracts';

export interface JwtKeyConfig {
  privateKeyPemPath: string;
  privateKeyPemInline?: string;
  issuer: string;
  audience: string;
  kid: string;
  expiresInSec: number;
}

export interface AuthJwtClaims {
  userId: string;
  loginAddress: EvmAddress;
  chainId: number;
  customUserId: string;
}

function loadOrCreateRsaKeyPairPem(config: JwtKeyConfig): {
  privateKeyPem: string;
  publicKeyPem: string;
  keySource: 'inline' | 'existing-pem' | 'generated-tmp-pem';
} {
  if (config.privateKeyPemInline?.trim()) {
    const privateKeyPem = config.privateKeyPemInline.trim();
    const publicKeyPem = crypto
      .createPublicKey(privateKeyPem)
      .export({ type: 'spki', format: 'pem' })
      .toString();
    return { privateKeyPem, publicKeyPem, keySource: 'inline' };
  }

  const targetPath = path.resolve(config.privateKeyPemPath);
  if (fs.existsSync(targetPath)) {
    const privateKeyPem = fs.readFileSync(targetPath, 'utf8');
    const publicKeyPem = crypto
      .createPublicKey(privateKeyPem)
      .export({ type: 'spki', format: 'pem' })
      .toString();
    return { privateKeyPem, publicKeyPem, keySource: 'existing-pem' };
  }

  const generated = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(targetPath, generated.privateKey, { mode: 0o600 });

  return {
    privateKeyPem: generated.privateKey,
    publicKeyPem: generated.publicKey,
    keySource: 'generated-tmp-pem',
  };
}

export type JoseCryptoKey = Awaited<ReturnType<typeof importPKCS8>>;

/**
 * RS256 JWT 签发、验签与 JWKS 公钥管理器
 */
export class JwtKeyManager {
  private readonly config: JwtKeyConfig;
  private privateKey: JoseCryptoKey | null = null;
  private publicKey: JoseCryptoKey | null = null;
  private cachedJwks: { keys: JWK[] } | null = null;
  private keySource: 'inline' | 'existing-pem' | 'generated-tmp-pem' | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(config: JwtKeyConfig) {
    this.config = config;
  }

  async init(): Promise<void> {
    if (this.privateKey && this.publicKey && this.cachedJwks) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = (async () => {
      const { privateKeyPem, publicKeyPem, keySource } = loadOrCreateRsaKeyPairPem(this.config);
      this.keySource = keySource;
      this.privateKey = await importPKCS8(privateKeyPem, 'RS256');
      this.publicKey = await importSPKI(publicKeyPem, 'RS256');

      const publicJwk = await exportJWK(this.publicKey);
      publicJwk.kid = this.config.kid;
      publicJwk.alg = 'RS256';
      publicJwk.use = 'sig';
      this.cachedJwks = { keys: [publicJwk] };
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  getKeySource(): string {
    return this.keySource ?? 'uninitialized';
  }

  async getJwks(): Promise<{ keys: JWK[] }> {
    await this.init();
    return this.cachedJwks!;
  }

  async signAccessToken(claims: AuthJwtClaims): Promise<string> {
    await this.init();
    return new SignJWT({
      wallet_address: claims.loginAddress,
      chain_id: claims.chainId,
      custom_user_id: claims.customUserId,
      auth_method: 'siwe',
    })
      .setProtectedHeader({
        alg: 'RS256',
        kid: this.config.kid,
        typ: 'JWT',
      })
      .setIssuer(this.config.issuer)
      .setAudience(this.config.audience)
      .setSubject(claims.userId)
      .setIssuedAt()
      .setExpirationTime(`${this.config.expiresInSec}s`)
      .sign(this.privateKey!);
  }

  async verifyAccessToken(token: string): Promise<AuthJwtClaims> {
    await this.init();
    const { payload } = await jwtVerify(token, this.publicKey!, {
      issuer: this.config.issuer,
      audience: this.config.audience,
    });

    const userId = payload.sub;
    const loginAddress = payload.wallet_address;
    const chainId = payload.chain_id;
    const customUserId = payload.custom_user_id;

    if (
      typeof userId !== 'string' ||
      typeof loginAddress !== 'string' ||
      typeof chainId !== 'number' ||
      typeof customUserId !== 'string'
    ) {
      throw new Error('JWT payload 缺少必要用户字段');
    }

    return {
      userId,
      loginAddress: loginAddress as EvmAddress,
      chainId,
      customUserId,
    };
  }
}
