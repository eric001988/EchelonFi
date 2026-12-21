import { z } from 'zod';
import { EvmAddressSchema } from '@echelonfi/contracts';
import { AppError } from '@echelonfi/service-kit';

const PrivateKeyHexSchema = z.string().regex(/^0x[a-fA-F0-9]{64}$/);

// 兼容 account-service 可能返回的字段命名（copyAccountAddress/accountAddress 与 agentPrivateKey/privateKey）
const InternalSignerResponseSchema = z
  .object({
    accountId: z.string().min(1),
    userId: z.string().min(1).optional(),
    copyAccountAddress: EvmAddressSchema.optional(),
    accountAddress: EvmAddressSchema.optional(),
    agentAddress: EvmAddressSchema,
    agentPrivateKey: PrivateKeyHexSchema.optional(),
    privateKey: PrivateKeyHexSchema.optional(),
    validUntil: z.string().optional(),
  })
  .refine((v) => Boolean(v.copyAccountAddress ?? v.accountAddress), {
    message: '缺少 copyAccountAddress/accountAddress 字段',
  })
  .refine((v) => Boolean(v.agentPrivateKey ?? v.privateKey), {
    message: '缺少 agentPrivateKey/privateKey 字段',
  });

export interface CopyAccountSigner {
  accountId: string;
  userId?: string;
  copyAccountAddress: `0x${string}`;
  agentAddress: `0x${string}`;
  agentPrivateKey: `0x${string}`;
  validUntil?: string;
}

export interface ConflictIsolateRequest {
  userId: string;
  network: 'mainnet' | 'testnet';
  coin: string;
  neededMarginUsdc: number;
  excludeAccountIds?: string[];
}

export interface ConflictIsolateResponse {
  copyAccount: {
    id: string;
    address: `0x${string}`;
  };
  reused: boolean;
  transferredUsdc: string;
  builderFeeApproved: boolean;
}

export interface AccountSignerProvider {
  getCopyAccountSigner(copyAccountId: string): Promise<CopyAccountSigner>;
  isolateConflictAccount?(params: ConflictIsolateRequest): Promise<ConflictIsolateResponse>;
  reclaimIsolatedAccount?(params: {
    accountId: string;
    userId: string;
  }): Promise<{ copyAccountId: string; reclaimedAmountUsdc: string }>;
}

/**
 * 调用 account-service 内部签名上下文接口（禁止打印返回中的私钥明文）
 */
export class HttpAccountClient implements AccountSignerProvider {
  private readonly baseUrl: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;

  constructor(options: {
    baseUrl: string;
    internalToken: string;
    timeoutMs?: number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.internalToken = options.internalToken;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async getCopyAccountSigner(copyAccountId: string): Promise<CopyAccountSigner> {
    const res = await fetch(
      `${this.baseUrl}/v1/internal/accounts/${encodeURIComponent(copyAccountId)}/signer`,
      {
        method: 'GET',
        headers: {
          'x-internal-token': this.internalToken,
          authorization: `Bearer ${this.internalToken}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );

    if (!res.ok) {
      let upstreamMsg = '';
      try {
        const errBody = (await res.json()) as { error?: { message?: unknown }; message?: unknown };
        if (typeof errBody?.error?.message === 'string') {
          upstreamMsg = errBody.error.message;
        } else if (typeof errBody?.message === 'string') {
          upstreamMsg = errBody.message;
        }
      } catch {
        // 上游返回非 JSON 时忽略
      }

      if (res.status === 404 || res.status === 400) {
        throw new AppError(
          'POLICY_VIOLATION',
          `${upstreamMsg || '该跟单账户尚未初始化有效的 API 钱包'}，请先在「2. 资金」页向资金账户充值、划转并完成子账户初始化`,
          400,
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new AppError(
          'UPSTREAM_ERROR',
          'account-service 内部签名接口鉴权失败，请检查 INTERNAL_SERVICE_TOKEN 配置',
          502,
        );
      }
      throw new AppError(
        'UPSTREAM_ERROR',
        `account-service 获取签名上下文失败 (HTTP ${res.status})`,
        502,
      );
    }

    const payload: unknown = await res.json();
    const parsed = InternalSignerResponseSchema.parse(payload);
    const resolvedCopyAddr = (parsed.copyAccountAddress ?? parsed.accountAddress)!;
    const resolvedKey = (parsed.agentPrivateKey ?? parsed.privateKey)!;

    return {
      accountId: parsed.accountId,
      userId: parsed.userId,
      copyAccountAddress: resolvedCopyAddr.toLowerCase() as `0x${string}`,
      agentAddress: parsed.agentAddress.toLowerCase() as `0x${string}`,
      agentPrivateKey: resolvedKey as `0x${string}`,
      validUntil: parsed.validUntil,
    };
  }

  async isolateConflictAccount(params: ConflictIsolateRequest): Promise<ConflictIsolateResponse> {
    const res = await fetch(`${this.baseUrl}/v1/internal/accounts/conflict-isolate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': this.internalToken,
        authorization: `Bearer ${this.internalToken}`,
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(Math.max(this.timeoutMs, 25_000)),
    });
    if (!res.ok) {
      let msg = `按需冲突隔离失败 (HTTP ${res.status})`;
      try {
        const errBody = (await res.json()) as { error?: { message?: string } };
        if (errBody?.error?.message) msg = errBody.error.message;
      } catch {
        // 忽略非 JSON 错误体
      }
      throw new AppError('UPSTREAM_ERROR', msg, res.status >= 500 ? 502 : 400);
    }
    const payload = (await res.json()) as {
      copyAccount: { id: string; address: string };
      reused: boolean;
      transferredUsdc: string;
      builderFeeApproved: boolean;
    };
    return {
      copyAccount: {
        id: payload.copyAccount.id,
        address: payload.copyAccount.address.toLowerCase() as `0x${string}`,
      },
      reused: Boolean(payload.reused),
      transferredUsdc: String(payload.transferredUsdc ?? '0.00'),
      builderFeeApproved: Boolean(payload.builderFeeApproved),
    };
  }

  async reclaimIsolatedAccount(params: {
    accountId: string;
    userId: string;
  }): Promise<{ copyAccountId: string; reclaimedAmountUsdc: string }> {
    const res = await fetch(
      `${this.baseUrl}/v1/internal/accounts/${encodeURIComponent(params.accountId)}/reclaim`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-token': this.internalToken,
          authorization: `Bearer ${this.internalToken}`,
        },
        body: JSON.stringify({ userId: params.userId }),
        signal: AbortSignal.timeout(Math.max(this.timeoutMs, 15_000)),
      },
    );
    if (!res.ok) {
      throw new AppError('UPSTREAM_ERROR', `回收隔离子账户资金失败 (HTTP ${res.status})`, 502);
    }
    const payload = (await res.json()) as {
      copyAccountId: string;
      reclaimedAmountUsdc: string;
    };
    return {
      copyAccountId: payload.copyAccountId,
      reclaimedAmountUsdc: String(payload.reclaimedAmountUsdc ?? '0.00'),
    };
  }
}
