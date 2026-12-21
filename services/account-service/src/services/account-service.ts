import { verifyMessage, getAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage, generateSiweNonce, parseSiweMessage, validateSiweMessage } from 'viem/siwe';
import type {
  AccountDto,
  AccountSummaryResponse,
  ApiAgentDto,
  CreateCopyAccountRequest,
  EvmAddress,
  NetworkMode,
  ProvisionFundingAccountRequest,
  ProvisionFundingAccountResponse,
  RotateApiAgentRequest,
  SiweChallengeRequest,
  SiweChallengeResponse,
  SiweVerifyRequest,
  SiweVerifyResponse,
  TransferDto,
  TransferFundsRequest,
  UserDto,
  WithdrawRequest,
} from '@echelonfi/contracts';
import { BUILDER_FEE_TENTHS_BPS } from '@echelonfi/hl-sdk';
import {
  AppError,
  recordUserOperationLog,
  type OperationLogWarnFn,
  type UserOperationLogInput,
} from '@echelonfi/service-kit';
import type { AccountServiceConfig } from '../config.js';
import type { AesGcmCipher } from '../crypto/aes-gcm.js';
import type { JwtKeyManager } from '../crypto/jwt.js';
import type { AccountRepository } from '../db/repository.js';
import type { HlAccountExecutor } from '../hl/operator.js';
import type { PrivyWalletProvider } from '../privy/provider.js';

export interface InitializeCopyAccountInput {
  initialFundUsdc?: string;
  builderAddress?: EvmAddress;
  validDays?: number;
  baseName?: string;
  authorizeAgent?: boolean;
  approveBuilderFee?: boolean;
}

export interface InitializeCopyAccountResult {
  copyAccount: AccountDto;
  agent: ApiAgentDto | null;
  transfer: TransferDto | null;
  builderFeeApproved: boolean;
}

export interface PrepareCopyAccountInput {
  network: NetworkMode;
  allocateUsdc: string;
  excludeAccountIds?: string[];
}

export interface PrepareCopyAccountResult {
  copyAccount: AccountDto;
  agent: ApiAgentDto | null;
  transfer: TransferDto | null;
  reused: boolean;
  transferredUsdc: string;
  builderFeeApproved: boolean;
}

export interface ReclaimCopyAccountResult {
  copyAccountId: string;
  reclaimedAmountUsdc: string;
  transfer: TransferDto | null;
}

export interface PrepareFundingTradingInput {
  network: NetworkMode;
  minBalanceUsdc?: string;
}

export interface PrepareFundingTradingResult {
  fundingAccount: AccountDto;
  agent: ApiAgentDto | null;
  builderFeeApproved: boolean;
  transferableUsdc: string;
  createdFunding: boolean;
}

export interface ConflictIsolateInput {
  userId: string;
  network: NetworkMode;
  coin: string;
  neededMarginUsdc: number;
  excludeAccountIds?: string[];
}

export interface ConflictIsolateResult {
  copyAccount: AccountDto;
  agent: ApiAgentDto | null;
  transfer: TransferDto | null;
  reused: boolean;
  transferredUsdc: string;
  builderFeeApproved: boolean;
}

export interface InternalAccountSignerResult {
  accountId: string;
  userId: string;
  copyAccountAddress: EvmAddress;
  accountAddress: EvmAddress;
  network: NetworkMode;
  agentId: string;
  agentAddress: EvmAddress;
  agentName: string;
  validUntil: string;
  agentPrivateKey: `0x${string}`;
  privateKey: `0x${string}`;
}

export function buildCustomUserId(address: EvmAddress): string {
  return `echelon:siwe:${address.toLowerCase()}`;
}

export function toLowerAddress(address: string): EvmAddress {
  return address.trim().toLowerCase() as `0x${string}`;
}

/**
 * 构造确定性的提现显式确认 EIP-191 签名消息，防止前端篡改金额或目标地址
 */
export function buildWithdrawConfirmationMessage(params: {
  fromAddress: EvmAddress;
  destinationAddress: EvmAddress;
  amountUsdc: string;
  network: NetworkMode;
  nonceOrTime: number;
}): string {
  return [
    'EchelonFi Withdrawal Confirmation',
    `Account: ${getAddress(params.fromAddress)}`,
    `Destination: ${getAddress(params.destinationAddress)}`,
    `Amount: ${params.amountUsdc} USDC`,
    `Network: ${params.network}`,
    `Nonce: ${params.nonceOrTime}`,
  ].join('\n');
}

/**
 * 兼容 Web 面板构造的提现显式确认消息格式
 */
export function buildPanelWithdrawConfirmationMessage(params: {
  fromAccountId: string;
  destinationAddress: string;
  amountUsdc: string;
  network: NetworkMode;
  nonceOrTime: number;
}): string {
  return [
    'EchelonFi 提现显式签名确认',
    `网络: ${params.network}`,
    `转出账户ID: ${params.fromAccountId}`,
    `接收地址: ${params.destinationAddress}`,
    `提现金额: ${params.amountUsdc} USDC`,
    `时间戳/Nonce: ${params.nonceOrTime}`,
  ].join('\n');
}

export type UserOperationLogRecorder = (
  input: UserOperationLogInput,
) => Promise<boolean> | boolean;

export interface AccountServiceDeps {
  config: AccountServiceConfig;
  repo: AccountRepository;
  jwtManager: JwtKeyManager;
  cipher: AesGcmCipher;
  privyProvider: PrivyWalletProvider;
  hlExecutor: HlAccountExecutor;
  operationLogRecorder?: UserOperationLogRecorder;
  onOperationLogWarn?: OperationLogWarnFn;
}

/**
 * 账户体系核心业务服务
 */
export class AccountService {
  private readonly config: AccountServiceConfig;
  private readonly repo: AccountRepository;
  private readonly jwtManager: JwtKeyManager;
  private readonly cipher: AesGcmCipher;
  private readonly privyProvider: PrivyWalletProvider;
  private readonly hlExecutor: HlAccountExecutor;
  private readonly operationLogRecorder: UserOperationLogRecorder;
  private readonly onOperationLogWarn: OperationLogWarnFn;

  constructor(deps: AccountServiceDeps) {
    this.config = deps.config;
    this.repo = deps.repo;
    this.jwtManager = deps.jwtManager;
    this.cipher = deps.cipher;
    this.privyProvider = deps.privyProvider;
    this.hlExecutor = deps.hlExecutor;
    this.onOperationLogWarn =
      deps.onOperationLogWarn ??
      ((message, meta) => {
        console.warn(`[account-service][operation-logger] ${message}`, meta ?? {});
      });
    this.operationLogRecorder =
      deps.operationLogRecorder ??
      ((input) => recordUserOperationLog(input, { onWarn: this.onOperationLogWarn }));
  }

  /**
   * 容错异步触发用户操作日志写入：绝不阻塞主请求，写盘失败仅告警不阻断业务
   */
  private emitOperationLog(input: UserOperationLogInput): void {
    try {
      const res = this.operationLogRecorder(input);
      if (res && typeof (res as Promise<unknown>).then === 'function') {
        void (res as Promise<unknown>).catch((err) => {
          this.onOperationLogWarn('异步写入 user_operation_logs 失败（不阻断业务主链路）', {
            operationType: input.operationType,
            userId: input.userId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } catch (err) {
      this.onOperationLogWarn('触发 user_operation_logs 异常（不阻断业务主链路）', {
        operationType: input.operationType,
        userId: input.userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 1. 生成任意链 SIWE 登录挑战（0 Privy 调用）
   */
  async createSiweChallenge(input: SiweChallengeRequest): Promise<SiweChallengeResponse> {
    const address = getAddress(input.address);
    const nonce = generateSiweNonce();
    const issuedAt = new Date();
    const expirationTime = new Date(issuedAt.getTime() + this.config.siweNonceTtlSec * 1000);

    const message = createSiweMessage({
      address,
      chainId: input.chainId,
      domain: this.config.siweDomain,
      uri: this.config.siweUri,
      nonce,
      version: '1',
      statement: 'Sign in to EchelonFi with your wallet.',
      issuedAt,
      expirationTime,
    });

    await this.repo.insertSiweNonce({
      nonce,
      address: toLowerAddress(address),
      chainId: input.chainId,
      expiresAt: expirationTime,
    });

    return {
      nonce,
      message,
      expiresAt: expirationTime.toISOString(),
    };
  }

  /**
   * 2. 验证 SIWE 签名并签发自建 RS256 JWT（0 Privy 调用 / 0 MAU）
   */
  async verifySiweLogin(input: SiweVerifyRequest): Promise<SiweVerifyResponse> {
    const checksumAddress = getAddress(input.address);
    const parsed = parseSiweMessage(input.message);

    if (!parsed.nonce || parsed.chainId !== input.chainId) {
      throw new AppError('UNAUTHORIZED', 'SIWE 消息链 ID 或 nonce 不匹配', 401);
    }

    const fieldsValid = validateSiweMessage({
      message: parsed,
      address: checksumAddress,
      domain: this.config.siweDomain,
      nonce: parsed.nonce,
    });
    if (!fieldsValid) {
      throw new AppError('UNAUTHORIZED', 'SIWE 消息结构或有效期校验未通过', 401);
    }

    let sigValid = false;
    try {
      sigValid = await verifyMessage({
        address: checksumAddress,
        message: input.message,
        signature: input.signature as Hex,
      });
    } catch {
      sigValid = false;
    }

    if (!sigValid) {
      throw new AppError('UNAUTHORIZED', 'SIWE 签名验证失败', 401);
    }

    const consumed = await this.repo.consumeSiweNonce({
      nonce: parsed.nonce,
      address: checksumAddress,
      chainId: input.chainId,
    });
    if (!consumed) {
      throw new AppError('UNAUTHORIZED', 'SIWE nonce 无效、已过期或已被使用', 401);
    }

    const user = await this.repo.upsertUserByLoginAddress(toLowerAddress(checksumAddress));
    const accessToken = await this.jwtManager.signAccessToken({
      userId: user.id,
      loginAddress: user.loginAddress,
      chainId: input.chainId,
      customUserId: buildCustomUserId(user.loginAddress),
    });

    this.emitOperationLog({
      userId: user.id,
      network: this.config.defaultNetwork,
      operationType: 'user_login',
      targetEntityType: 'user',
      targetEntityId: user.id,
      beforeState: {},
      afterState: {
        userId: user.id,
        loginAddress: user.loginAddress,
        hasPrivyUserId: Boolean(user.privyUserId),
      },
      context: {
        flow: 'siwe_verify_login',
        chainId: input.chainId,
        siweDomain: this.config.siweDomain,
        expiresInSec: this.config.jwtExpiresInSec,
      },
    });

    return {
      accessToken,
      tokenType: 'Bearer',
      expiresInSec: this.config.jwtExpiresInSec,
      user,
    };
  }

  private async ensurePrivyUser(user: UserDto): Promise<string> {
    if (user.privyUserId) {
      return user.privyUserId;
    }
    const privyUserId = await this.privyProvider.ensureCustomAuthUser(
      buildCustomUserId(user.loginAddress),
    );
    await this.repo.setUserPrivyId(user.id, privyUserId);
    return privyUserId;
  }

  /**
   * 3. 按需开通 Privy 嵌入式资金账户（单用户每网络仅 1 个，幂等）
   */
  async provisionFundingAccount(
    userId: string,
    input: ProvisionFundingAccountRequest,
  ): Promise<ProvisionFundingAccountResponse> {
    const user = await this.repo.findUserById(userId);
    if (!user) {
      throw new AppError('NOT_FOUND', '用户不存在', 404);
    }

    const existing = await this.repo.findFundingAccount(user.id, input.network);
    if (existing) {
      const privyUserId = user.privyUserId ?? (await this.ensurePrivyUser(user));
      return {
        privyUserId,
        fundingAccount: existing,
        created: false,
      };
    }

    const privyUserId = await this.ensurePrivyUser(user);
    const wallet = await this.privyProvider.createEmbeddedWallet({
      privyUserId,
      displayName: `echelon-funding-${input.network}`,
      attachCopyWithdrawDenyPolicy: false,
      reuseByDisplayName: true,
    });

    const fundingAccount = await this.repo.createAccount({
      userId: user.id,
      accountType: 'funding',
      address: toLowerAddress(wallet.address),
      privyWalletId: wallet.walletId,
      derivationIndex: 0,
      network: input.network,
    });

    this.emitOperationLog({
      userId: user.id,
      network: input.network,
      operationType: 'create_account',
      targetEntityType: 'account',
      targetEntityId: fundingAccount.id,
      beforeState: { fundingAccountExists: false },
      afterState: {
        accountId: fundingAccount.id,
        accountType: 'funding',
        address: fundingAccount.address,
        network: fundingAccount.network,
      },
      context: {
        flow: 'provision_funding_account',
        created: true,
      },
    });

    return {
      privyUserId,
      fundingAccount,
      created: true,
    };
  }

  /**
   * 4. 开通 Privy 嵌入式跟单账户（单用户每网络最多 5 个，直接多次 wallets().create 并绑定 Key Quorum + Policy）
   */
  async createCopyAccount(
    userId: string,
    input: CreateCopyAccountRequest,
  ): Promise<{
    copyAccount: AccountDto;
    initialization: InitializeCopyAccountResult | null;
  }> {
    const user = await this.repo.findUserById(userId);
    if (!user) {
      throw new AppError('NOT_FOUND', '用户不存在', 404);
    }

    const currentCount = await this.repo.countCopyAccounts(user.id, input.network);
    if (currentCount >= this.config.maxCopyAccountsPerUser) {
      throw new AppError(
        'POLICY_VIOLATION',
        `单用户在 ${input.network} 网络最多开通 ${this.config.maxCopyAccountsPerUser} 个跟单账户`,
        400,
      );
    }

    const privyUserId = await this.ensurePrivyUser(user);
    const nextIndex = await this.repo.getNextCopyDerivationIndex(user.id, input.network);
    const wallet = await this.privyProvider.createEmbeddedWallet({
      privyUserId,
      displayName: `echelon-copy-${input.network}-${nextIndex}`,
      attachCopyWithdrawDenyPolicy: true,
    });

    const copyAccount = await this.repo.createAccount({
      userId: user.id,
      accountType: 'copy',
      address: toLowerAddress(wallet.address),
      privyWalletId: wallet.walletId,
      derivationIndex: nextIndex,
      network: input.network,
    });

    let initialization: InitializeCopyAccountResult | null = null;
    if (input.initialFundUsdc && Number(input.initialFundUsdc) > 0) {
      initialization = await this.initializeCopyAccount(user.id, copyAccount.id, {
        initialFundUsdc: input.initialFundUsdc,
        authorizeAgent: input.authorizeAgent,
        approveBuilderFee: input.approveBuilderFee,
      });
    }

    this.emitOperationLog({
      userId: user.id,
      copyAccountAddress: copyAccount.address,
      network: input.network,
      operationType: 'create_account',
      targetEntityType: 'account',
      targetEntityId: copyAccount.id,
      beforeState: { copyAccountCount: currentCount },
      afterState: {
        accountId: copyAccount.id,
        accountType: 'copy',
        address: copyAccount.address,
        derivationIndex: copyAccount.derivationIndex,
        copyAccountCount: currentCount + 1,
        initialized: Boolean(initialization),
        builderFeeApproved: initialization?.builderFeeApproved ?? false,
        agentAddress: initialization?.agent?.agentAddress ?? null,
      },
      context: {
        flow: 'create_copy_account',
        initialFundUsdc: input.initialFundUsdc ?? null,
        authorizeAgent: input.authorizeAgent ?? true,
        approveBuilderFee: input.approveBuilderFee ?? true,
      },
    });

    return { copyAccount, initialization };
  }

  private async executeInternalTransfer(params: {
    userId: string;
    fromAccount: AccountDto;
    toAccount: AccountDto;
    amountUsdc: string;
    flow?: string;
  }): Promise<TransferDto> {
    if (!params.fromAccount.privyWalletId) {
      throw new AppError('CONFLICT', '转出账户未绑定 Privy 钱包 ID', 409);
    }
    if (Number(params.amountUsdc) <= 0) {
      throw new AppError('VALIDATION_ERROR', '划转金额必须大于 0', 400);
    }

    const transfer = await this.repo.createTransfer({
      userId: params.userId,
      transferType: 'internal_transfer',
      fromAddress: params.fromAccount.address,
      toAddress: params.toAccount.address,
      amountUsdc: params.amountUsdc,
      network: params.fromAccount.network,
      status: 'pending',
    });

    try {
      const res = await this.hlExecutor.transferBetweenAccounts({
        network: params.fromAccount.network,
        fromAddress: params.fromAccount.address,
        fromPrivyWalletId: params.fromAccount.privyWalletId,
        toAddress: params.toAccount.address,
        amountUsdc: params.amountUsdc,
      });
      const completed = await this.repo.updateTransferStatus(transfer.id, {
        status: 'confirmed',
        txHash: res.txHash,
      });

      const isWithdrawFromCopy =
        params.fromAccount.accountType === 'copy' && params.toAccount.accountType === 'funding';
      const copyAccountAddress =
        params.toAccount.accountType === 'copy'
          ? params.toAccount.address
          : params.fromAccount.accountType === 'copy'
            ? params.fromAccount.address
            : '';

      this.emitOperationLog({
        userId: params.userId,
        copyAccountAddress,
        network: params.fromAccount.network,
        operationType: isWithdrawFromCopy ? 'withdraw' : 'deposit',
        targetEntityType: 'transfer',
        targetEntityId: completed.id,
        beforeState: {
          transferId: transfer.id,
          status: 'pending',
          fromAccountId: params.fromAccount.id,
          fromAccountType: params.fromAccount.accountType,
          toAccountId: params.toAccount.id,
          toAccountType: params.toAccount.accountType,
        },
        afterState: {
          transferId: completed.id,
          status: completed.status,
          amountUsdc: params.amountUsdc,
          fromAddress: completed.fromAddress,
          toAddress: completed.toAddress,
          txHash: completed.txHash,
        },
        context: {
          flow: params.flow ?? 'internal_transfer',
        },
      });

      return completed;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.repo.updateTransferStatus(transfer.id, {
        status: 'failed',
        errorMessage: detail,
      });
      throw new AppError('UPSTREAM_ERROR', `Hyperliquid 内部划转失败: ${detail}`, 502);
    }
  }

  /**
   * 5. 一键初始化跟单/资金账户（资金内部划转 + 静默签 ApproveAgent + ApproveBuilderFee + 加密存储 API 私钥）
   */
  async initializeCopyAccount(
    userId: string,
    copyAccountId: string,
    input: InitializeCopyAccountInput,
  ): Promise<InitializeCopyAccountResult> {
    const copyAccount = await this.repo.findAccountById(copyAccountId);
    if (!copyAccount || copyAccount.userId !== userId) {
      throw new AppError('NOT_FOUND', '跟单账户不存在或无权访问', 404);
    }
    if (copyAccount.accountType !== 'copy' && copyAccount.accountType !== 'funding') {
      throw new AppError('VALIDATION_ERROR', '仅跟单或资金账户支持初始化交易授权', 400);
    }
    if (!copyAccount.privyWalletId) {
      throw new AppError('CONFLICT', '账户缺少 Privy 钱包 ID', 409);
    }

    let transfer: TransferDto | null = null;
    if (copyAccount.accountType === 'copy' && input.initialFundUsdc && Number(input.initialFundUsdc) > 0) {
      const fundingAccount = await this.repo.findFundingAccount(userId, copyAccount.network);
      if (!fundingAccount) {
        throw new AppError(
          'NOT_FOUND',
          `请先开通 ${copyAccount.network} 网络资金账户后再执行注资初始化`,
          404,
        );
      }
      transfer = await this.executeInternalTransfer({
        userId,
        fromAccount: fundingAccount,
        toAccount: copyAccount,
        amountUsdc: input.initialFundUsdc,
      });
    }

    let agent: ApiAgentDto | null = null;
    if (input.authorizeAgent !== false) {
      const validDays = input.validDays ?? 30;
      const baseName = input.baseName ?? 'echelon';
      const privateKey = generatePrivateKey();
      const agentAccount = privateKeyToAccount(privateKey);
      const encryptedPrivateKey = this.cipher.encrypt(privateKey);

      let approved: { agentName: string; validUntilMs: number };
      try {
        approved = await this.hlExecutor.approveCopyAgent({
          network: copyAccount.network,
          copyAccountAddress: copyAccount.address,
          copyPrivyWalletId: copyAccount.privyWalletId,
          agentAddress: agentAccount.address,
          baseName,
          validDays,
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        throw new AppError('UPSTREAM_ERROR', `Hyperliquid 授权 API 下单代理失败: ${detail}`, 502);
      }

      agent = await this.repo.replaceActiveAgent({
        accountId: copyAccount.id,
        agentAddress: toLowerAddress(agentAccount.address),
        agentName: approved.agentName,
        encryptedPrivateKey,
        validUntil: new Date(approved.validUntilMs),
      });
    }

    let builderFeeApproved = false;
    const builderAddress = input.builderAddress ?? this.config.hlBuilderAddress;
    if (input.approveBuilderFee !== false && builderAddress) {
      try {
        await this.hlExecutor.approveBuilderFee({
          network: copyAccount.network,
          copyAccountAddress: copyAccount.address,
          copyPrivyWalletId: copyAccount.privyWalletId,
          builderAddress,
          maxFeeRate: '0.05%',
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        if (detail.includes('Builder has insufficient balance')) {
          throw new AppError(
            'UPSTREAM_ERROR',
            `Hyperliquid 批准 Builder Fee 失败：当前 Builder 地址 (${builderAddress}) 在 Hyperliquid 永续账户余额不足 100 USDC 协议门槛（${detail}）`,
            502,
          );
        }
        throw new AppError('UPSTREAM_ERROR', `Hyperliquid 批准 Builder Fee 失败: ${detail}`, 502);
      }
      builderFeeApproved = true;
    }

    return {
      copyAccount,
      agent,
      transfer,
      builderFeeApproved,
    };
  }

  /**
   * 5a. 主资金账户直连跟单准备（默认模式：零新建子账户、零划转、零额外 1U 激活费）
   * - 若无同网络 funding 账户则自动静默创建；
   * - 校验可用余额 >= minBalanceUsdc；
   * - 静默签发/复用 30 天无提币权限 API Agent 并批准 0.05% Builder Fee。
   */
  async prepareFundingTrading(
    userId: string,
    input: PrepareFundingTradingInput,
  ): Promise<PrepareFundingTradingResult> {
    const user = await this.repo.findUserById(userId);
    if (!user) {
      throw new AppError('NOT_FOUND', '用户不存在', 404);
    }

    let fundingAccount = await this.repo.findFundingAccount(user.id, input.network);
    let createdFunding = false;
    if (!fundingAccount) {
      const provisioned = await this.provisionFundingAccount(user.id, { network: input.network });
      fundingAccount = provisioned.fundingAccount;
      createdFunding = provisioned.created;
    }

    const minBalance = Number(input.minBalanceUsdc ?? '10');
    const safeMinBalance = Number.isFinite(minBalance) && minBalance > 0 ? minBalance : 10;
    const fundingBal = await this.hlExecutor.getUsdcBalance({
      network: input.network,
      address: fundingAccount.address,
    });
    if (fundingBal.transferableUsdc < safeMinBalance - 0.01) {
      throw new AppError(
        'VALIDATION_ERROR',
        `资金账户可用余额不足（当前 ${fundingBal.transferableUsdc.toFixed(2)} USDC，开启跟单需至少 ${safeMinBalance.toFixed(2)} USDC）。请先向充值地址 ${fundingAccount.address} 充入 USDC。`,
        400,
      );
    }

    const existingAgent = await this.repo.findActiveAgentByAccountId(fundingAccount.id);
    const agentExpiresSoon =
      !existingAgent ||
      new Date(existingAgent.dto.validUntil).getTime() - Date.now() < 24 * 60 * 60 * 1000;

    let agent: ApiAgentDto | null = existingAgent?.dto ?? null;
    let builderFeeApproved = Boolean(existingAgent && !agentExpiresSoon && this.config.hlBuilderAddress);
    if (agentExpiresSoon) {
      const initialized = await this.initializeCopyAccount(user.id, fundingAccount.id, {
        authorizeAgent: true,
        approveBuilderFee: true,
      });
      agent = initialized.agent;
      builderFeeApproved = initialized.builderFeeApproved;
    } else if (this.config.hlBuilderAddress) {
      const approvedFee = await this.hlExecutor.getMaxBuilderFee({
        network: input.network,
        copyAccountAddress: fundingAccount.address,
        builderAddress: this.config.hlBuilderAddress,
      });
      if (approvedFee < BUILDER_FEE_TENTHS_BPS) {
        const initialized = await this.initializeCopyAccount(user.id, fundingAccount.id, {
          authorizeAgent: false,
          approveBuilderFee: true,
        });
        builderFeeApproved = initialized.builderFeeApproved;
      } else {
        builderFeeApproved = true;
      }
    }

    this.emitOperationLog({
      userId: user.id,
      copyAccountAddress: fundingAccount.address,
      network: input.network,
      operationType: createdFunding ? 'create_account' : 'update_risk_params',
      targetEntityType: 'account',
      targetEntityId: fundingAccount.id,
      beforeState: {
        createdFunding,
        hadActiveAgent: Boolean(existingAgent),
      },
      afterState: {
        accountId: fundingAccount.id,
        address: fundingAccount.address,
        transferableUsdc: fundingBal.transferableUsdc.toFixed(2),
        builderFeeApproved,
        agentAddress: agent?.agentAddress ?? null,
        agentValidUntil: agent?.validUntil ?? null,
      },
      context: {
        flow: 'prepare_funding_trading',
        directFundingMode: true,
      },
    });

    return {
      fundingAccount,
      agent,
      builderFeeApproved,
      transferableUsdc: fundingBal.transferableUsdc.toFixed(2),
      createdFunding,
    };
  }

  /**
   * 5d. 运行时按需冲突隔离：仅在同币种持仓冲突时，优先复用无冲突空闲子账户或按需新建 1 个隔离子账户，
   * 仅按实际缺口从主资金账户划转所需保证金（新地址加 1 USDC 激活费），并自动签发无提币 API Agent 与 Builder Fee。
   */
  async isolateConflictAccount(input: ConflictIsolateInput): Promise<ConflictIsolateResult> {
    const user = await this.repo.findUserById(input.userId);
    if (!user) {
      throw new AppError('NOT_FOUND', '用户不存在', 404);
    }

    const fundingAccount = await this.repo.findFundingAccount(user.id, input.network);
    if (!fundingAccount) {
      throw new AppError('NOT_FOUND', '未找到同网络主资金账户，无法执行冲突隔离', 404);
    }

    const excludeSet = new Set(input.excludeAccountIds ?? []);
    const allUserAccounts = await this.repo.listUserAccounts(user.id, input.network);
    const copyAccounts = allUserAccounts.filter((a) => a.accountType === 'copy');

    let reusableCopy: AccountDto | null = null;
    let reusableBal = { spotUsdc: 0, perpWithdrawable: 0, perpAccountValue: 0, transferableUsdc: 0 };
    for (const candidate of copyAccounts) {
      if (excludeSet.has(candidate.id)) continue;
      reusableCopy = candidate;
      reusableBal = await this.hlExecutor.getUsdcBalance({
        network: input.network,
        address: candidate.address,
      });
      break;
    }

    if (!reusableCopy && copyAccounts.length >= this.config.maxCopyAccountsPerUser) {
      throw new AppError(
        'POLICY_VIOLATION',
        `单用户在 ${input.network} 网络已达隔离子账户上限 (${this.config.maxCopyAccountsPerUser} 个)，无法为 ${input.coin} 冲突隔离`,
        400,
      );
    }

    const isNewCopy = !reusableCopy;
    const baseTarget = Math.max(15, Number.isFinite(input.neededMarginUsdc) ? input.neededMarginUsdc * 1.35 : 20);
    const targetBalance = isNewCopy ? baseTarget + 1 : baseTarget;
    const rawNeedTransfer = Math.max(0, targetBalance - reusableBal.transferableUsdc);
    const needTransfer = Math.ceil(rawNeedTransfer * 100) / 100;

    if (needTransfer > 0.01) {
      const fundingBal = await this.hlExecutor.getUsdcBalance({
        network: input.network,
        address: fundingAccount.address,
      });
      if (fundingBal.transferableUsdc < needTransfer) {
        throw new AppError(
          'INSUFFICIENT_FUNDS',
          `资金账户可用余额不足，无法为 ${input.coin} 冲突隔离划转 ${needTransfer.toFixed(2)} USDC（当前可用 ${fundingBal.transferableUsdc.toFixed(2)} USDC）`,
          400,
        );
      }
    }

    let copyAccount = reusableCopy;
    let reused = Boolean(reusableCopy);
    if (!copyAccount) {
      const privyUserId = await this.ensurePrivyUser(user);
      const nextIndex = await this.repo.getNextCopyDerivationIndex(user.id, input.network);
      const wallet = await this.privyProvider.createEmbeddedWallet({
        privyUserId,
        displayName: `echelon-copy-${input.network}-${nextIndex}`,
        attachCopyWithdrawDenyPolicy: true,
      });
      copyAccount = await this.repo.createAccount({
        userId: user.id,
        accountType: 'copy',
        address: toLowerAddress(wallet.address),
        privyWalletId: wallet.walletId,
        derivationIndex: nextIndex,
        network: input.network,
      });
      reused = false;
    }

    let transfer: TransferDto | null = null;
    const transferredUsdc = needTransfer > 0.01 ? needTransfer.toFixed(2) : '0.00';
    if (needTransfer > 0.01) {
      transfer = await this.executeInternalTransfer({
        userId: user.id,
        fromAccount: fundingAccount,
        toAccount: copyAccount,
        amountUsdc: transferredUsdc,
        flow: 'on_demand_conflict_isolate',
      });
    }

    const existingAgent = await this.repo.findActiveAgentByAccountId(copyAccount.id);
    const agentExpiresSoon =
      !existingAgent ||
      new Date(existingAgent.dto.validUntil).getTime() - Date.now() < 24 * 60 * 60 * 1000;

    let agent: ApiAgentDto | null = existingAgent?.dto ?? null;
    let builderFeeApproved = Boolean(existingAgent && !agentExpiresSoon && this.config.hlBuilderAddress);
    if (agentExpiresSoon) {
      const initialized = await this.initializeCopyAccount(user.id, copyAccount.id, {
        authorizeAgent: true,
        approveBuilderFee: true,
      });
      agent = initialized.agent;
      builderFeeApproved = initialized.builderFeeApproved;
    } else if (this.config.hlBuilderAddress) {
      const approvedFee = await this.hlExecutor.getMaxBuilderFee({
        network: input.network,
        copyAccountAddress: copyAccount.address,
        builderAddress: this.config.hlBuilderAddress,
      });
      if (approvedFee < BUILDER_FEE_TENTHS_BPS) {
        const initialized = await this.initializeCopyAccount(user.id, copyAccount.id, {
          authorizeAgent: false,
          approveBuilderFee: true,
        });
        builderFeeApproved = initialized.builderFeeApproved;
      } else {
        builderFeeApproved = true;
      }
    }

    this.emitOperationLog({
      userId: user.id,
      copyAccountAddress: copyAccount.address,
      network: input.network,
      operationType: reused ? 'update_risk_params' : 'create_account',
      targetEntityType: 'account',
      targetEntityId: copyAccount.id,
      beforeState: {
        reused,
        coin: input.coin,
        neededMarginUsdc: input.neededMarginUsdc,
      },
      afterState: {
        accountId: copyAccount.id,
        address: copyAccount.address,
        reused,
        transferredUsdc,
        builderFeeApproved,
        agentAddress: agent?.agentAddress ?? null,
      },
      context: {
        flow: 'on_demand_conflict_isolate',
        coin: input.coin,
      },
    });

    return {
      copyAccount,
      agent,
      transfer,
      reused,
      transferredUsdc,
      builderFeeApproved,
    };
  }

  /**
   * 5b. 静默准备跟单子账户（保留向后兼容；新流程默认优先走 prepareFundingTrading + 按需 isolateConflictAccount）
   */
  async prepareCopyAccount(
    userId: string,
    input: PrepareCopyAccountInput,
  ): Promise<PrepareCopyAccountResult> {
    const user = await this.repo.findUserById(userId);
    if (!user) {
      throw new AppError('NOT_FOUND', '用户不存在', 404);
    }

    const fundingAccount = await this.repo.findFundingAccount(userId, input.network);
    if (!fundingAccount) {
      throw new AppError(
        'NOT_FOUND',
        '您尚未开通资金账户，请先前往「2. 资金」页一键开户并充值 USDC',
        404,
      );
    }

    const allocateNum = Number(input.allocateUsdc);
    if (!Number.isFinite(allocateNum) || allocateNum < 10) {
      throw new AppError(
        'VALIDATION_ERROR',
        '投入跟单资金必须为不低于 10 USDC 的有效数字（满足 Hyperliquid 最小下单门槛）',
        400,
      );
    }

    const excludeSet = new Set(input.excludeAccountIds ?? []);
    const allUserAccounts = await this.repo.listUserAccounts(user.id, input.network);
    const copyAccounts = allUserAccounts.filter((a) => a.accountType === 'copy');
    const reusableCopy = copyAccounts.find((a) => !excludeSet.has(a.id)) ?? null;

    if (!reusableCopy && copyAccounts.length >= this.config.maxCopyAccountsPerUser) {
      throw new AppError(
        'POLICY_VIOLATION',
        `单用户在 ${input.network} 网络最多开通 ${this.config.maxCopyAccountsPerUser} 个隔离跟单账户`,
        400,
      );
    }

    const fundingBal = await this.hlExecutor.getUsdcBalance({
      network: input.network,
      address: fundingAccount.address,
    });
    const existingCopyBal = reusableCopy
      ? await this.hlExecutor.getUsdcBalance({
          network: input.network,
          address: reusableCopy.address,
        })
      : { spotUsdc: 0, perpWithdrawable: 0, perpAccountValue: 0, transferableUsdc: 0 };

    const rawNeedTransfer = Math.max(0, allocateNum - existingCopyBal.transferableUsdc);
    const needTransfer = Math.floor(rawNeedTransfer * 100) / 100;

    // 必须先校验资金账户可用余额充足，再创建新的 Privy 子账户，避免白占名额
    if (needTransfer > 0.01 && fundingBal.transferableUsdc < needTransfer) {
      throw new AppError(
        'VALIDATION_ERROR',
        `资金账户可用余额不足（当前 ${fundingBal.transferableUsdc.toFixed(2)} USDC，本次需划转 ${needTransfer.toFixed(2)} USDC）。请先向充值地址 ${fundingAccount.address} 充入 USDC。`,
        400,
      );
    }

    let copyAccount = reusableCopy;
    let reused = Boolean(reusableCopy);
    if (!copyAccount) {
      const privyUserId = await this.ensurePrivyUser(user);
      const nextIndex = await this.repo.getNextCopyDerivationIndex(user.id, input.network);
      const wallet = await this.privyProvider.createEmbeddedWallet({
        privyUserId,
        displayName: `echelon-copy-${input.network}-${nextIndex}`,
        attachCopyWithdrawDenyPolicy: true,
      });
      copyAccount = await this.repo.createAccount({
        userId: user.id,
        accountType: 'copy',
        address: toLowerAddress(wallet.address),
        privyWalletId: wallet.walletId,
        derivationIndex: nextIndex,
        network: input.network,
      });
      reused = false;
    }

    let transfer: TransferDto | null = null;
    const transferredUsdc = needTransfer > 0.01 ? needTransfer.toFixed(2) : '0.00';
    if (needTransfer > 0.01) {
      transfer = await this.executeInternalTransfer({
        userId: user.id,
        fromAccount: fundingAccount,
        toAccount: copyAccount,
        amountUsdc: transferredUsdc,
        flow: 'prepare_copy_account',
      });
    }

    const existingAgent = await this.repo.findActiveAgentByAccountId(copyAccount.id);
    const agentExpiresSoon =
      !existingAgent ||
      new Date(existingAgent.dto.validUntil).getTime() - Date.now() < 24 * 60 * 60 * 1000;

    let agent: ApiAgentDto | null = existingAgent?.dto ?? null;
    let builderFeeApproved = Boolean(existingAgent && !agentExpiresSoon && this.config.hlBuilderAddress);
    if (agentExpiresSoon) {
      const initialized = await this.initializeCopyAccount(user.id, copyAccount.id, {
        authorizeAgent: true,
        approveBuilderFee: true,
      });
      agent = initialized.agent;
      builderFeeApproved = initialized.builderFeeApproved;
    } else if (this.config.hlBuilderAddress) {
      const approvedFee = await this.hlExecutor.getMaxBuilderFee({
        network: input.network,
        copyAccountAddress: copyAccount.address,
        builderAddress: this.config.hlBuilderAddress,
      });
      if (approvedFee < BUILDER_FEE_TENTHS_BPS) {
        const initialized = await this.initializeCopyAccount(user.id, copyAccount.id, {
          authorizeAgent: false,
          approveBuilderFee: true,
        });
        builderFeeApproved = initialized.builderFeeApproved;
      } else {
        builderFeeApproved = true;
      }
    }

    this.emitOperationLog({
      userId: user.id,
      copyAccountAddress: copyAccount.address,
      network: input.network,
      operationType: reused ? 'update_risk_params' : 'create_account',
      targetEntityType: 'account',
      targetEntityId: copyAccount.id,
      beforeState: {
        reused,
        existingCopyBalanceUsdc: Number(existingCopyBal.transferableUsdc.toFixed(2)),
        hadActiveAgent: Boolean(existingAgent),
      },
      afterState: {
        accountId: copyAccount.id,
        address: copyAccount.address,
        reused,
        transferredUsdc,
        builderFeeApproved,
        agentAddress: agent?.agentAddress ?? null,
        agentValidUntil: agent?.validUntil ?? null,
      },
      context: {
        flow: 'prepare_copy_account',
        allocateUsdc: input.allocateUsdc,
      },
    });

    return {
      copyAccount,
      agent,
      transfer,
      reused,
      transferredUsdc,
      builderFeeApproved,
    };
  }

  /**
   * 5c. 停止跟单/冲突解除后静默将隔离子账户全部可用余额划回资金账户（支持内部按 accountId 触发）
   */
  async reclaimCopyAccountFunds(
    userId: string,
    copyAccountId: string,
  ): Promise<ReclaimCopyAccountResult> {
    const copyAccount = await this.repo.findAccountById(copyAccountId);
    if (!copyAccount || copyAccount.userId !== userId) {
      throw new AppError('NOT_FOUND', '跟单账户不存在或无权访问', 404);
    }
    if (copyAccount.accountType !== 'copy') {
      throw new AppError('VALIDATION_ERROR', '仅跟单子账户支持资金回收', 400);
    }

    const fundingAccount = await this.repo.findFundingAccount(userId, copyAccount.network);
    if (!fundingAccount) {
      throw new AppError('NOT_FOUND', '未找到同网络资金账户，无法自动划回资金', 404);
    }

    const bal = await this.hlExecutor.getUsdcBalance({
      network: copyAccount.network,
      address: copyAccount.address,
    });
    const reclaimNum = Math.floor(bal.transferableUsdc * 100) / 100;
    if (reclaimNum <= 0.01) {
      this.emitOperationLog({
        userId,
        copyAccountAddress: copyAccount.address,
        network: copyAccount.network,
        operationType: 'withdraw',
        targetEntityType: 'account',
        targetEntityId: copyAccount.id,
        beforeState: { transferableUsdc: bal.transferableUsdc },
        afterState: { reclaimedAmountUsdc: '0.00', transferId: null },
        context: { flow: 'reclaim_copy_account', skippedReason: 'zero_balance' },
      });
      return {
        copyAccountId: copyAccount.id,
        reclaimedAmountUsdc: '0.00',
        transfer: null,
      };
    }

    const reclaimedAmountUsdc = reclaimNum.toFixed(2);
    const transfer = await this.executeInternalTransfer({
      userId,
      fromAccount: copyAccount,
      toAccount: fundingAccount,
      amountUsdc: reclaimedAmountUsdc,
      flow: 'reclaim_copy_account',
    });

    return {
      copyAccountId: copyAccount.id,
      reclaimedAmountUsdc,
      transfer,
    };
  }

  /**
   * 6. 轮换 API 钱包（生成新密钥对 + 加密落库 + 静默重新授权 ApproveAgent）
   */
  async rotateApiAgent(userId: string, input: RotateApiAgentRequest): Promise<ApiAgentDto> {
    const account = await this.repo.findAccountById(input.accountId);
    if (!account || account.userId !== userId) {
      throw new AppError('NOT_FOUND', '账户不存在或无权访问', 404);
    }
    if (account.accountType !== 'copy' && account.accountType !== 'funding') {
      throw new AppError('VALIDATION_ERROR', '仅跟单或资金账户支持轮换 API 钱包', 400);
    }
    if (!account.privyWalletId) {
      throw new AppError('CONFLICT', '账户未绑定 Privy 钱包 ID', 409);
    }

    const prevAgent = await this.repo.findActiveAgentByAccountId(account.id);
    const privateKey = generatePrivateKey();
    const agentAccount = privateKeyToAccount(privateKey);
    const encryptedPrivateKey = this.cipher.encrypt(privateKey);

    const approved = await this.hlExecutor.approveCopyAgent({
      network: account.network,
      copyAccountAddress: account.address,
      copyPrivyWalletId: account.privyWalletId,
      agentAddress: agentAccount.address,
      baseName: input.baseName,
      validDays: input.validDays,
    });

    const nextAgent = await this.repo.replaceActiveAgent({
      accountId: account.id,
      agentAddress: toLowerAddress(agentAccount.address),
      agentName: approved.agentName,
      encryptedPrivateKey,
      validUntil: new Date(approved.validUntilMs),
    });

    this.emitOperationLog({
      userId,
      copyAccountAddress: account.address,
      network: account.network,
      operationType: 'update_risk_params',
      targetEntityType: 'account',
      targetEntityId: account.id,
      beforeState: {
        agentAddress: prevAgent?.dto.agentAddress ?? null,
        validUntil: prevAgent?.dto.validUntil ?? null,
      },
      afterState: {
        agentId: nextAgent.id,
        agentAddress: nextAgent.agentAddress,
        agentName: nextAgent.agentName,
        validUntil: nextAgent.validUntil,
      },
      context: {
        flow: 'rotate_api_agent',
        validDays: input.validDays,
      },
    });

    return nextAgent;
  }

  /**
   * 7. 用户账户间内部划转（funding <-> copy）
   */
  async transferFunds(userId: string, input: TransferFundsRequest): Promise<TransferDto> {
    if (input.fromAccountId === input.toAccountId) {
      throw new AppError('VALIDATION_ERROR', '转出与转入账户不能相同', 400);
    }

    const [fromAccount, toAccount] = await Promise.all([
      this.repo.findAccountById(input.fromAccountId),
      this.repo.findAccountById(input.toAccountId),
    ]);

    if (!fromAccount || fromAccount.userId !== userId) {
      throw new AppError('NOT_FOUND', '转出账户不存在或无权访问', 404);
    }
    if (!toAccount || toAccount.userId !== userId) {
      throw new AppError('NOT_FOUND', '转入账户不存在或无权访问', 404);
    }
    if (fromAccount.network !== input.network || toAccount.network !== input.network) {
      throw new AppError('VALIDATION_ERROR', '跨网络账户禁止直接内部划转', 400);
    }

    return this.executeInternalTransfer({
      userId,
      fromAccount,
      toAccount,
      amountUsdc: input.amountUsdc,
    });
  }

  /**
   * 8. 显式确认提现：强制校验原外部主钱包 EIP-191 签名，缺失或不匹配一律返回 403
   */
  async withdrawFunds(userId: string, input: WithdrawRequest): Promise<TransferDto> {
    const [user, fromAccount] = await Promise.all([
      this.repo.findUserById(userId),
      this.repo.findAccountById(input.fromAccountId),
    ]);

    if (!user) {
      throw new AppError('NOT_FOUND', '用户不存在', 404);
    }
    if (!fromAccount || fromAccount.userId !== userId) {
      throw new AppError('NOT_FOUND', '提现源账户不存在或无权访问', 404);
    }
    if (fromAccount.network !== input.network) {
      throw new AppError('VALIDATION_ERROR', '提现网络与源账户网络不一致', 400);
    }
    if (fromAccount.accountType !== 'funding') {
      throw new AppError(
        'FORBIDDEN',
        '跟单账户严禁直接提现，请先将资金划回资金账户',
        403,
      );
    }
    if (!fromAccount.privyWalletId) {
      throw new AppError('CONFLICT', '资金账户未绑定 Privy 钱包 ID', 409);
    }
    if (Number(input.amountUsdc) <= 0) {
      throw new AppError('VALIDATION_ERROR', '提现金额必须大于 0', 400);
    }

    const checksumDestination = getAddress(input.destinationAddress);
    const lowerDestination = toLowerAddress(input.destinationAddress);
    const candidateMessages = [
      buildWithdrawConfirmationMessage({
        fromAddress: fromAccount.address,
        destinationAddress: checksumDestination,
        amountUsdc: input.amountUsdc,
        network: input.network,
        nonceOrTime: input.nonceOrTime,
      }),
      buildPanelWithdrawConfirmationMessage({
        fromAccountId: fromAccount.id,
        destinationAddress: lowerDestination,
        amountUsdc: input.amountUsdc,
        network: input.network,
        nonceOrTime: input.nonceOrTime,
      }),
      buildPanelWithdrawConfirmationMessage({
        fromAccountId: fromAccount.id,
        destinationAddress: checksumDestination,
        amountUsdc: input.amountUsdc,
        network: input.network,
        nonceOrTime: input.nonceOrTime,
      }),
    ];

    let signatureValid = false;
    for (const candidateMessage of candidateMessages) {
      try {
        const ok = await verifyMessage({
          address: getAddress(user.loginAddress),
          message: candidateMessage,
          signature: input.explicitUserSignature as Hex,
        });
        if (ok) {
          signatureValid = true;
          break;
        }
      } catch {
        // 签名格式不合法时保持 false 并最终返回 403
      }
    }

    if (!signatureValid) {
      throw new AppError(
        'FORBIDDEN',
        '提现必须由原外部钱包对本次提现详情显式签名确认（签名无效或不匹配）',
        403,
      );
    }

    const replayClaimed = await this.repo.claimReplayGuard({
      key: `withdraw:${user.id}:${input.nonceOrTime}`,
      address: user.loginAddress,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
    if (!replayClaimed) {
      throw new AppError('FORBIDDEN', '提现签名 nonce 已被使用，请重新签名确认', 403);
    }

    const transfer = await this.repo.createTransfer({
      userId: user.id,
      transferType: 'withdraw',
      fromAddress: fromAccount.address,
      toAddress: lowerDestination,
      amountUsdc: input.amountUsdc,
      network: input.network,
      status: 'pending',
    });

    try {
      const res = await this.hlExecutor.withdrawToExternal({
        network: input.network,
        fromAddress: fromAccount.address,
        fromPrivyWalletId: fromAccount.privyWalletId,
        destinationAddress: checksumDestination,
        amountUsdc: input.amountUsdc,
      });
      const completed = await this.repo.updateTransferStatus(transfer.id, {
        status: 'submitted',
        txHash: res.txHash,
      });

      this.emitOperationLog({
        userId: user.id,
        network: input.network,
        operationType: 'withdraw',
        targetEntityType: 'transfer',
        targetEntityId: completed.id,
        beforeState: {
          transferId: transfer.id,
          status: 'pending',
          fromAccountId: fromAccount.id,
          fromAccountType: 'funding',
        },
        afterState: {
          transferId: completed.id,
          status: completed.status,
          amountUsdc: input.amountUsdc,
          fromAddress: completed.fromAddress,
          destinationAddress: lowerDestination,
          txHash: completed.txHash,
        },
        context: {
          flow: 'explicit_signature_withdraw',
          nonceOrTime: input.nonceOrTime,
          signatureVerified: true,
        },
      });

      return completed;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.repo.updateTransferStatus(transfer.id, {
        status: 'failed',
        errorMessage: detail,
      });
      throw new AppError('UPSTREAM_ERROR', `Hyperliquid 提现提交失败: ${detail}`, 502);
    }
  }

  /**
   * 9. 查询用户账户与有效 API 钱包总览（不含私钥）
   */
  async getAccountSummary(
    userId: string,
    network?: NetworkMode,
  ): Promise<AccountSummaryResponse> {
    const user = await this.repo.findUserById(userId);
    if (!user) {
      throw new AppError('NOT_FOUND', '用户不存在', 404);
    }

    const accounts = await this.repo.listUserAccounts(user.id, network);
    const fundingAccount = accounts.find((a) => a.accountType === 'funding') ?? null;
    const copyAccounts = accounts.filter((a) => a.accountType === 'copy');
    const allAgentAccountIds = [
      ...(fundingAccount ? [fundingAccount.id] : []),
      ...copyAccounts.map((a) => a.id),
    ];
    const activeAgents = await this.repo.listActiveAgentsByAccountIds(allAgentAccountIds);

    return {
      user,
      fundingAccount,
      copyAccounts,
      activeAgents,
    };
  }

  /**
   * 10. 查询用户资金流水
   */
  async listTransfers(params: {
    userId: string;
    network?: NetworkMode;
    transferType?: 'deposit' | 'internal_transfer' | 'withdraw';
    limit: number;
    offset: number;
  }): Promise<{ transfers: TransferDto[]; total: number }> {
    return this.repo.listTransfersByUser(params);
  }

  /**
   * 11. 内部接口：解密并返回指定交易账户（funding 直连或 copy 隔离子账户）的无提币权限 API 钱包签名材料
   */
  async getInternalAccountSigner(accountId: string): Promise<InternalAccountSignerResult> {
    const account = await this.repo.findAccountById(accountId);
    if (!account) {
      throw new AppError('NOT_FOUND', '账户不存在', 404);
    }
    if (account.accountType !== 'copy' && account.accountType !== 'funding') {
      throw new AppError('VALIDATION_ERROR', '仅资金或跟单账户提供 API 钱包签名材料', 400);
    }

    const activeAgent = await this.repo.findActiveAgentByAccountId(account.id);
    if (!activeAgent) {
      throw new AppError('NOT_FOUND', '该跟单账户尚未初始化有效的 API 钱包', 404);
    }

    const decryptedKey = this.cipher.decrypt(activeAgent.encryptedPrivateKey);
    const normalizedKey = (
      decryptedKey.startsWith('0x') ? decryptedKey : `0x${decryptedKey}`
    ) as `0x${string}`;

    const normalizedAddr = toLowerAddress(account.address);
    return {
      accountId: account.id,
      userId: account.userId,
      copyAccountAddress: normalizedAddr,
      accountAddress: normalizedAddr,
      network: account.network,
      agentId: activeAgent.dto.id,
      agentAddress: toLowerAddress(activeAgent.dto.agentAddress),
      agentName: activeAgent.dto.agentName,
      validUntil: activeAgent.dto.validUntil,
      agentPrivateKey: normalizedKey,
      privateKey: normalizedKey,
    };
  }
}
