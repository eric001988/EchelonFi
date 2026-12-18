import { z } from 'zod';
import { EvmAddressSchema } from '@echelonfi/contracts';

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

export interface AccountSignerProvider {
  getCopyAccountSigner(copyAccountId: string): Promise<CopyAccountSigner>;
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
      throw new Error(
        `account-service 获取签名上下文失败 (accountId=${copyAccountId}, status=${res.status})`,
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
}
