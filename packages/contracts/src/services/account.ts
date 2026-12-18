import { z } from 'zod';
import { EvmAddressSchema, NetworkModeSchema } from '../common.js';

/** 1. SIWE 登录挑战请求 */
export const SiweChallengeRequestSchema = z.object({
  address: EvmAddressSchema,
  chainId: z.number().int().positive(),
});
export type SiweChallengeRequest = z.infer<typeof SiweChallengeRequestSchema>;

/** SIWE 登录挑战响应 */
export const SiweChallengeResponseSchema = z.object({
  nonce: z.string().min(1),
  message: z.string().min(1),
  expiresAt: z.string(),
});
export type SiweChallengeResponse = z.infer<typeof SiweChallengeResponseSchema>;

/** 2. SIWE 验签登录请求 */
export const SiweVerifyRequestSchema = z.object({
  address: EvmAddressSchema,
  chainId: z.number().int().positive(),
  message: z.string().min(1),
  signature: z.string().regex(/^0x[a-fA-F0-9]+$/, '无效的签名格式'),
});
export type SiweVerifyRequest = z.infer<typeof SiweVerifyRequestSchema>;

/** 用户基础 DTO */
export const UserDtoSchema = z.object({
  id: z.string().min(1),
  loginAddress: EvmAddressSchema,
  privyUserId: z.string().nullable(),
  createdAt: z.string(),
});
export type UserDto = z.infer<typeof UserDtoSchema>;

/** SIWE 验签登录响应 */
export const SiweVerifyResponseSchema = z.object({
  accessToken: z.string().min(1),
  tokenType: z.literal('Bearer'),
  expiresInSec: z.number().int().positive(),
  user: UserDtoSchema,
});
export type SiweVerifyResponse = z.infer<typeof SiweVerifyResponseSchema>;

/** 3. 按需开通 Privy 嵌入式资金账户请求 */
export const ProvisionFundingAccountRequestSchema = z.object({
  network: NetworkModeSchema.default('testnet'),
});
export type ProvisionFundingAccountRequest = z.infer<typeof ProvisionFundingAccountRequestSchema>;

/** 账户 DTO（资金账户 / 跟单账户） */
export const AccountDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  accountType: z.enum(['funding', 'copy']),
  address: EvmAddressSchema,
  privyWalletId: z.string().nullable(),
  derivationIndex: z.number().int().nonnegative(),
  network: NetworkModeSchema,
  createdAt: z.string(),
});
export type AccountDto = z.infer<typeof AccountDtoSchema>;

/** 按需开通资金账户响应 */
export const ProvisionFundingAccountResponseSchema = z.object({
  privyUserId: z.string().min(1),
  fundingAccount: AccountDtoSchema,
  created: z.boolean(),
});
export type ProvisionFundingAccountResponse = z.infer<
  typeof ProvisionFundingAccountResponseSchema
>;

/** 4. 创建跟单账户请求（单用户最多 5 个） */
export const CreateCopyAccountRequestSchema = z.object({
  network: NetworkModeSchema.default('testnet'),
  initialFundUsdc: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  authorizeAgent: z.boolean().default(true),
  approveBuilderFee: z.boolean().default(true),
});
export type CreateCopyAccountRequest = z.infer<typeof CreateCopyAccountRequestSchema>;

/** API 钱包 DTO */
export const ApiAgentDtoSchema = z.object({
  id: z.string().min(1),
  accountId: z.string().min(1),
  agentAddress: EvmAddressSchema,
  agentName: z.string().min(1),
  validUntil: z.string(),
  status: z.enum(['active', 'rotating', 'revoked', 'expired']),
  createdAt: z.string(),
});
export type ApiAgentDto = z.infer<typeof ApiAgentDtoSchema>;

/** 5. 授权或轮换 API 钱包请求 */
export const RotateApiAgentRequestSchema = z.object({
  accountId: z.string().min(1),
  validDays: z.number().int().min(1).max(180).default(30),
  baseName: z.string().min(1).max(32).default('echelon'),
});
export type RotateApiAgentRequest = z.infer<typeof RotateApiAgentRequestSchema>;

/** 6. 资金划转请求（资金账户 <-> 跟单账户） */
export const TransferFundsRequestSchema = z.object({
  fromAccountId: z.string().min(1),
  toAccountId: z.string().min(1),
  amountUsdc: z.string().regex(/^\d+(\.\d+)?$/),
  network: NetworkModeSchema.default('testnet'),
});
export type TransferFundsRequest = z.infer<typeof TransferFundsRequestSchema>;

/** 7. 提现请求（必须由用户外部主钱包显式签名确认） */
export const WithdrawRequestSchema = z.object({
  fromAccountId: z.string().min(1),
  destinationAddress: EvmAddressSchema,
  amountUsdc: z.string().regex(/^\d+(\.\d+)?$/),
  network: NetworkModeSchema.default('testnet'),
  explicitUserSignature: z.string().regex(/^0x[a-fA-F0-9]+$/),
  nonceOrTime: z.number().int().positive(),
});
export type WithdrawRequest = z.infer<typeof WithdrawRequestSchema>;

/** 资金流水 DTO */
export const TransferDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  transferType: z.enum(['deposit', 'internal_transfer', 'withdraw']),
  fromAddress: EvmAddressSchema,
  toAddress: EvmAddressSchema,
  amountUsdc: z.string(),
  network: NetworkModeSchema,
  status: z.enum(['pending', 'submitted', 'confirmed', 'failed']),
  txHash: z.string().nullable(),
  createdAt: z.string(),
});
export type TransferDto = z.infer<typeof TransferDtoSchema>;

/** 账户总览响应 */
export const AccountSummaryResponseSchema = z.object({
  user: UserDtoSchema,
  fundingAccount: AccountDtoSchema.nullable(),
  copyAccounts: z.array(AccountDtoSchema),
  activeAgents: z.array(ApiAgentDtoSchema),
});
export type AccountSummaryResponse = z.infer<typeof AccountSummaryResponseSchema>;
