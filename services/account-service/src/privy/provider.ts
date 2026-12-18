import fs from 'node:fs';
import path from 'node:path';
import {
  generateP256KeyPair,
  NotFoundError,
  PrivyClient,
  type PrivyEthereumService,
} from '@privy-io/node';
import type { AbstractViemLocalAccount } from '@nktkas/hyperliquid/signing';
import { getAddress, type Hex } from 'viem';
import type { EvmAddress } from '@echelonfi/contracts';
import { AppError } from '@echelonfi/service-kit';
import type { AccountServiceConfig } from '../config.js';

export type PrivyTypedData = PrivyEthereumService.SignTypedDataInput['params']['typed_data'];

const HL_EIP712_DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

const HL_APPROVE_AGENT_TYPE = [
  { name: 'hyperliquidChain', type: 'string' },
  { name: 'agentAddress', type: 'address' },
  { name: 'agentName', type: 'string' },
  { name: 'nonce', type: 'uint64' },
];

const HL_APPROVE_BUILDER_FEE_TYPE = [
  { name: 'hyperliquidChain', type: 'string' },
  { name: 'maxFeeRate', type: 'string' },
  { name: 'builder', type: 'address' },
  { name: 'nonce', type: 'uint64' },
];

const HL_SEND_ASSET_TYPE = [
  { name: 'hyperliquidChain', type: 'string' },
  { name: 'destination', type: 'string' },
  { name: 'sourceDex', type: 'string' },
  { name: 'destinationDex', type: 'string' },
  { name: 'token', type: 'string' },
  { name: 'amount', type: 'string' },
  { name: 'fromSubAccount', type: 'string' },
  { name: 'nonce', type: 'uint64' },
];

const HL_WITHDRAW_TYPE = [
  { name: 'hyperliquidChain', type: 'string' },
  { name: 'destination', type: 'string' },
  { name: 'amount', type: 'string' },
  { name: 'time', type: 'uint64' },
];

const COPY_POLICY_NAME = 'echelon-copy-hl-eip712-policy';
const KEY_QUORUM_NAME = 'echelon-account-server-signer';

interface PersistedPrivyAuthKey {
  publicKey: string;
  privateKey: string;
  keyQuorumId?: string;
  copyPolicyId?: string;
}

interface ResolvedSigningSetup {
  publicKey: string;
  privateKey: string;
  keyQuorumId: string;
  copyPolicyId: string;
}

export interface PrivyProvisionedWallet {
  privyUserId: string;
  walletId: string;
  address: EvmAddress;
  additionalSigners: string[];
  policyIds: string[];
}

export interface PrivyWalletProvider {
  isConfigured(): boolean;
  ensureCustomAuthUser(customUserId: string): Promise<string>;
  createEmbeddedWallet(params: {
    privyUserId: string;
    displayName: string;
    attachCopyWithdrawDenyPolicy: boolean;
    reuseByDisplayName?: boolean;
  }): Promise<PrivyProvisionedWallet>;
  createHyperliquidWalletSigner(params: {
    walletId: string;
    address: EvmAddress;
  }): AbstractViemLocalAccount;
}

function normalizeTypedDataValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) {
      return Number(value);
    }
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(normalizeTypedDataValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = normalizeTypedDataValue(v);
    }
    return out;
  }
  return value;
}

function buildPrivyTypedDataFromViem(params: {
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: `0x${string}`;
  };
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}): PrivyTypedData {
  const primaryFields = params.types[params.primaryType];
  const filteredMessage: Record<string, unknown> = {};

  if (primaryFields) {
    for (const field of primaryFields) {
      if (field.name in params.message) {
        filteredMessage[field.name] = normalizeTypedDataValue(params.message[field.name]);
      }
    }
  } else {
    for (const [k, v] of Object.entries(params.message)) {
      filteredMessage[k] = normalizeTypedDataValue(v);
    }
  }

  const normalizedTypes: PrivyTypedData['types'] = {
    EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
  };
  for (const [key, fields] of Object.entries(params.types)) {
    if (key === 'EIP712Domain') continue;
    normalizedTypes[key] = fields.map((f) => ({ name: f.name, type: f.type }));
  }

  return {
    domain: {
      name: params.domain.name,
      version: params.domain.version,
      chainId: Number(params.domain.chainId),
      verifyingContract: getAddress(params.domain.verifyingContract),
    },
    primary_type: params.primaryType,
    types: normalizedTypes,
    message: filteredMessage,
  };
}

/**
 * 基于 @privy-io/node 的真实 Privy 嵌入式钱包提供方（严格禁止 derivation 参数）
 */
export class SdkPrivyWalletProvider implements PrivyWalletProvider {
  private readonly config: AccountServiceConfig;
  private readonly client: PrivyClient | null;
  private setup: ResolvedSigningSetup | null = null;
  private setupPromise: Promise<ResolvedSigningSetup> | null = null;

  constructor(config: AccountServiceConfig) {
    this.config = config;
    this.client =
      config.privyAppId && config.privyAppSecret
        ? new PrivyClient({
            appId: config.privyAppId,
            appSecret: config.privyAppSecret,
          })
        : null;
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  private getClient(): PrivyClient {
    if (!this.client) {
      throw new AppError(
        'UPSTREAM_ERROR',
        'Privy App 凭证未配置，无法创建或操作嵌入式钱包',
        503,
      );
    }
    return this.client;
  }

  private readPersistedAuthKey(): PersistedPrivyAuthKey | null {
    if (!fs.existsSync(this.config.privyAuthKeyPath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.config.privyAuthKeyPath, 'utf8'),
      ) as Partial<PersistedPrivyAuthKey>;
      if (parsed.publicKey && parsed.privateKey) {
        return {
          publicKey: parsed.publicKey,
          privateKey: parsed.privateKey,
          keyQuorumId: parsed.keyQuorumId,
          copyPolicyId: parsed.copyPolicyId,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private writePersistedAuthKey(data: PersistedPrivyAuthKey): void {
    fs.mkdirSync(path.dirname(this.config.privyAuthKeyPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.config.privyAuthKeyPath, JSON.stringify(data, null, 2), {
      mode: 0o600,
    });
  }

  private async ensureSigningSetup(): Promise<ResolvedSigningSetup> {
    if (this.setup) {
      return this.setup;
    }
    if (this.setupPromise) {
      return this.setupPromise;
    }

    this.setupPromise = (async () => {
      const client = this.getClient();
      const persisted = this.readPersistedAuthKey();

      let publicKey = this.config.privyAuthKeyPublic ?? persisted?.publicKey;
      let privateKey = this.config.privyAuthKeyPrivate ?? persisted?.privateKey;
      let keyQuorumId = this.config.privyKeyQuorumId ?? persisted?.keyQuorumId;
      let copyPolicyId = this.config.privyCopyPolicyId ?? persisted?.copyPolicyId;

      if (!publicKey || !privateKey) {
        const pair = await generateP256KeyPair();
        publicKey = pair.publicKey;
        privateKey = pair.privateKey;
      }

      if (!keyQuorumId) {
        const kq = await client.keyQuorums().create({
          display_name: KEY_QUORUM_NAME,
          public_keys: [publicKey],
          authorization_threshold: 1,
        });
        keyQuorumId = kq.id;
      }

      if (!copyPolicyId) {
        for await (const existing of client.policies().list()) {
          if (existing.name === COPY_POLICY_NAME) {
            copyPolicyId = existing.id;
            break;
          }
        }
      }

      if (!copyPolicyId) {
        const createdPolicy = await client.policies().create({
          version: '1.0',
          name: COPY_POLICY_NAME,
          chain_type: 'ethereum',
          owner: { public_key: publicKey },
          rules: [
            {
              name: 'Deny HL Withdraw',
              method: 'eth_signTypedData_v4',
              action: 'DENY',
              conditions: [
                {
                  field_source: 'ethereum_typed_data_message',
                  field: 'hyperliquidChain',
                  operator: 'in',
                  value: ['Testnet', 'Mainnet'],
                  typed_data: {
                    primary_type: 'HyperliquidTransaction:Withdraw',
                    types: {
                      EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
                      'HyperliquidTransaction:Withdraw': [...HL_WITHDRAW_TYPE],
                    },
                  },
                },
              ],
            },
            {
              name: 'Allow HL ApproveAgent',
              method: 'eth_signTypedData_v4',
              action: 'ALLOW',
              conditions: [
                {
                  field_source: 'ethereum_typed_data_domain',
                  field: 'verifyingContract',
                  operator: 'eq',
                  value: '0x0000000000000000000000000000000000000000',
                },
                {
                  field_source: 'ethereum_typed_data_message',
                  field: 'hyperliquidChain',
                  operator: 'in',
                  value: ['Testnet', 'Mainnet'],
                  typed_data: {
                    primary_type: 'HyperliquidTransaction:ApproveAgent',
                    types: {
                      EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
                      'HyperliquidTransaction:ApproveAgent': [...HL_APPROVE_AGENT_TYPE],
                    },
                  },
                },
              ],
            },
            {
              name: 'Allow HL ApproveBuilderFee',
              method: 'eth_signTypedData_v4',
              action: 'ALLOW',
              conditions: [
                {
                  field_source: 'ethereum_typed_data_domain',
                  field: 'verifyingContract',
                  operator: 'eq',
                  value: '0x0000000000000000000000000000000000000000',
                },
                {
                  field_source: 'ethereum_typed_data_message',
                  field: 'hyperliquidChain',
                  operator: 'in',
                  value: ['Testnet', 'Mainnet'],
                  typed_data: {
                    primary_type: 'HyperliquidTransaction:ApproveBuilderFee',
                    types: {
                      EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
                      'HyperliquidTransaction:ApproveBuilderFee': [...HL_APPROVE_BUILDER_FEE_TYPE],
                    },
                  },
                },
              ],
            },
            {
              name: 'Allow HL SendAsset',
              method: 'eth_signTypedData_v4',
              action: 'ALLOW',
              conditions: [
                {
                  field_source: 'ethereum_typed_data_domain',
                  field: 'verifyingContract',
                  operator: 'eq',
                  value: '0x0000000000000000000000000000000000000000',
                },
                {
                  field_source: 'ethereum_typed_data_message',
                  field: 'hyperliquidChain',
                  operator: 'in',
                  value: ['Testnet', 'Mainnet'],
                  typed_data: {
                    primary_type: 'HyperliquidTransaction:SendAsset',
                    types: {
                      EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
                      'HyperliquidTransaction:SendAsset': [...HL_SEND_ASSET_TYPE],
                    },
                  },
                },
              ],
            },
          ],
        });
        copyPolicyId = createdPolicy.id;
      }

      if (!this.config.privyAuthKeyPrivate) {
        this.writePersistedAuthKey({
          publicKey,
          privateKey,
          keyQuorumId,
          copyPolicyId,
        });
      }

      const resolved: ResolvedSigningSetup = {
        publicKey,
        privateKey,
        keyQuorumId,
        copyPolicyId,
      };
      this.setup = resolved;
      return resolved;
    })();

    try {
      return await this.setupPromise;
    } finally {
      this.setupPromise = null;
    }
  }

  async ensureCustomAuthUser(customUserId: string): Promise<string> {
    const client = this.getClient();
    try {
      const existing = await client.users().getByCustomAuthID({
        custom_user_id: customUserId,
      });
      return existing.id;
    } catch (err) {
      if (err instanceof NotFoundError) {
        const created = await client.users().create({
          linked_accounts: [{ type: 'custom_auth', custom_user_id: customUserId }],
        });
        return created.id;
      }
      throw err;
    }
  }

  async createEmbeddedWallet(params: {
    privyUserId: string;
    displayName: string;
    attachCopyWithdrawDenyPolicy: boolean;
    reuseByDisplayName?: boolean;
  }): Promise<PrivyProvisionedWallet> {
    const client = this.getClient();
    const setup = await this.ensureSigningSetup();

    if (params.reuseByDisplayName) {
      for await (const existing of client.wallets().list({
        user_id: params.privyUserId,
        chain_type: 'ethereum',
      })) {
        if (existing.display_name === params.displayName) {
          return {
            privyUserId: params.privyUserId,
            walletId: existing.id,
            address: getAddress(existing.address),
            additionalSigners: existing.additional_signers.map((s) => s.signer_id),
            policyIds: existing.policy_ids,
          };
        }
      }
    }

    // 注意：Privy 严禁对 user-owned 钱包传 derivation 参数，必须直接多次调用 wallets().create
    const created = await client.wallets().create({
      chain_type: 'ethereum',
      owner: { user_id: params.privyUserId },
      additional_signers: [{ signer_id: setup.keyQuorumId }],
      ...(params.attachCopyWithdrawDenyPolicy ? { policy_ids: [setup.copyPolicyId] } : {}),
      display_name: params.displayName,
    });

    return {
      privyUserId: params.privyUserId,
      walletId: created.id,
      address: getAddress(created.address),
      additionalSigners: created.additional_signers.map((s) => s.signer_id),
      policyIds: created.policy_ids,
    };
  }

  createHyperliquidWalletSigner(params: {
    walletId: string;
    address: EvmAddress;
  }): AbstractViemLocalAccount {
    return {
      address: getAddress(params.address),
      signTypedData: async (viemParams) => {
        const client = this.getClient();
        const setup = await this.ensureSigningSetup();
        const typedData = buildPrivyTypedDataFromViem(viemParams);
        const signed = await client.wallets().ethereum().signTypedData(params.walletId, {
          params: { typed_data: typedData },
          authorization_context: {
            authorization_private_keys: [setup.privateKey],
          },
        });
        return signed.signature as Hex;
      },
    };
  }
}
