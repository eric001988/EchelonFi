import { z } from 'zod';
import { EvmAddressSchema } from '@echelonfi/contracts';

const InternalSignerResponseSchema = z.object({
  accountId: z.string().min(1),
  copyAccountAddress: EvmAddressSchema,
  agentAddress: EvmAddressSchema,
  agentPrivateKey: z.string().regex(/^0x[a-fA-F0-9]{64}$/),
  validUntil: z.string().optional(),
});

export interface CopyAccountSigner {
  accountId: string;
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

    return {
      accountId: parsed.accountId,
      copyAccountAddress: parsed.copyAccountAddress as `0x${string}`,
      agentAddress: parsed.agentAddress as `0x${string}`,
      agentPrivateKey: parsed.agentPrivateKey as `0x${string}`,
      validUntil: parsed.validUntil,
    };
  }
}
