import crypto from 'node:crypto';
import { AppError } from '@echelonfi/service-kit';

export interface VerifiedJwtClaims {
  userId: string;
  address?: string;
}

export interface JwtAuthVerifier {
  verifyBearerToken(token: string): Promise<VerifiedJwtClaims>;
}

interface JwkKey extends crypto.JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
}

interface JwtPayload {
  sub?: string;
  userId?: string;
  address?: string;
  exp?: number;
  nbf?: number;
}

/**
 * 基于 account-service JWKS 公钥端点的轻量 RS256 JWT 验签器（支持公钥缓存与 kid 刷新）
 */
export class JwksJwtVerifier implements JwtAuthVerifier {
  private readonly jwksUrl: string;
  private readonly timeoutMs: number;
  private cachedKeys = new Map<string, crypto.KeyObject>();
  private lastFetchedAt = 0;
  private readonly cacheTtlMs = 300_000;

  constructor(accountServiceUrl: string, timeoutMs = 3_000) {
    this.jwksUrl = `${accountServiceUrl.replace(/\/$/, '')}/v1/auth/jwks.json`;
    this.timeoutMs = timeoutMs;
  }

  private async fetchKeys(forceRefresh = false): Promise<Map<string, crypto.KeyObject>> {
    if (!forceRefresh && this.cachedKeys.size > 0 && Date.now() - this.lastFetchedAt < this.cacheTtlMs) {
      return this.cachedKeys;
    }

    const res = await fetch(this.jwksUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new AppError('UNAUTHORIZED', `无法获取 JWKS 验签公钥 (status=${res.status})`, 401);
    }
    const body = (await res.json()) as { keys?: JwkKey[] };
    const nextMap = new Map<string, crypto.KeyObject>();
    for (const jwk of body.keys ?? []) {
      const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      nextMap.set(jwk.kid ?? 'default', keyObj);
    }
    if (nextMap.size === 0) {
      throw new AppError('UNAUTHORIZED', 'JWKS 未返回可用公钥', 401);
    }
    this.cachedKeys = nextMap;
    this.lastFetchedAt = Date.now();
    return nextMap;
  }

  async verifyBearerToken(token: string): Promise<VerifiedJwtClaims> {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new AppError('UNAUTHORIZED', '无效的 Bearer JWT 格式', 401);
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    let header: JwtHeader;
    let payload: JwtPayload;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as JwtHeader;
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as JwtPayload;
    } catch {
      throw new AppError('UNAUTHORIZED', 'JWT 解码失败', 401);
    }

    if (header.alg !== 'RS256') {
      throw new AppError('UNAUTHORIZED', `不支持的 JWT 算法: ${String(header.alg)}`, 401);
    }

    let keys = await this.fetchKeys(false);
    let keyObj = header.kid ? keys.get(header.kid) : keys.values().next().value;
    if (!keyObj) {
      keys = await this.fetchKeys(true);
      keyObj = header.kid ? keys.get(header.kid) : keys.values().next().value;
    }
    if (!keyObj) {
      throw new AppError('UNAUTHORIZED', '未匹配到对应的 JWKS 公钥', 401);
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = Buffer.from(sigB64, 'base64url');
    const valid = crypto.verify('RSA-SHA256', signingInput, keyObj, signature);
    if (!valid) {
      throw new AppError('UNAUTHORIZED', 'JWT 签名验证失败', 401);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp === 'number' && payload.exp <= nowSec) {
      throw new AppError('UNAUTHORIZED', 'JWT 已过期', 401);
    }
    if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 5) {
      throw new AppError('UNAUTHORIZED', 'JWT 尚未生效', 401);
    }

    const userId = payload.userId ?? payload.sub;
    if (!userId) {
      throw new AppError('UNAUTHORIZED', 'JWT 缺少 userId/sub 声明', 401);
    }

    return {
      userId,
      address: payload.address?.toLowerCase(),
    };
  }
}
