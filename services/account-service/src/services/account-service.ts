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
import { AppError } from '@echelonfi/service-kit';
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

export interface AccountServiceDeps {
  config: AccountServiceConfig;
  repo: AccountRepository;
  jwtManager: JwtKeyManager;
  cipher: AesGcmCipher;
  privyProvider: PrivyWalletProvider;
  hlExecutor: HlAccountExecutor;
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

  constructor(deps: AccountServiceDeps) {
    this.config = deps.config;
    this.repo = deps.repo;
    this.jwtManager = deps.jwtManager;
    this.cipher = deps.cipher;
    this.privyProvider = deps.privyProvider;
    this.hlExecutor = deps.hlExecutor;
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

    if (input.initialFundUsdc && Number(input.initialFundUsdc) > 0) {
      const initialization = await this.initializeCopyAccount(user.id, copyAccount.id, {
        initialFundUsdc: input.initialFundUsdc,
        authorizeAgent: input.authorizeAgent,
        approveBuilderFee: input.approveBuilderFee,
      });
      return { copyAccount, initialization };
    }

    return { copyAccount, initialization: null };
  }

  private async executeInternalTransfer(params: {
    userId: string;
    fromAccount: AccountDto;
    toAccount: AccountDto;
    amountUsdc: string;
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
      return await this.repo.updateTransferStatus(transfer.id, {
        status: 'confirmed',
        txHash: res.txHash,
      });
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
   * 5. 一键初始化跟单账户（资金内部划转 + 静默签 ApproveAgent + ApproveBuilderFee + 加密存储 API 私钥）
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
    if (copyAccount.accountType !== 'copy') {
      throw new AppError('VALIDATION_ERROR', '仅跟单账户支持初始化操作', 400);
    }
    if (!copyAccount.privyWalletId) {
      throw new AppError('CONFLICT', '跟单账户缺少 Privy 钱包 ID', 409);
    }

    let transfer: TransferDto | null = null;
    if (input.initialFundUsdc && Number(input.initialFundUsdc) > 0) {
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

      const approved = await this.hlExecutor.approveCopyAgent({
        network: copyAccount.network,
        copyAccountAddress: copyAccount.address,
        copyPrivyWalletId: copyAccount.privyWalletId,
        agentAddress: agentAccount.address,
        baseName,
        validDays,
      });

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
      await this.hlExecutor.approveBuilderFee({
        network: copyAccount.network,
        copyAccountAddress: copyAccount.address,
        copyPrivyWalletId: copyAccount.privyWalletId,
        builderAddress,
        maxFeeRate: '0.05%',
      });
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
   * 6. 轮换 API 钱包（生成新密钥对 + 加密落库 + 静默重新授权 ApproveAgent）
   */
  async rotateApiAgent(userId: string, input: RotateApiAgentRequest): Promise<ApiAgentDto> {
    const account = await this.repo.findAccountById(input.accountId);
    if (!account || account.userId !== userId) {
      throw new AppError('NOT_FOUND', '账户不存在或无权访问', 404);
    }
    if (account.accountType !== 'copy') {
      throw new AppError('VALIDATION_ERROR', '仅跟单账户支持轮换 API 钱包', 400);
    }
    if (!account.privyWalletId) {
      throw new AppError('CONFLICT', '账户未绑定 Privy 钱包 ID', 409);
    }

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

    return this.repo.replaceActiveAgent({
      accountId: account.id,
      agentAddress: toLowerAddress(agentAccount.address),
      agentName: approved.agentName,
      encryptedPrivateKey,
      validUntil: new Date(approved.validUntilMs),
    });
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
      return await this.repo.updateTransferStatus(transfer.id, {
        status: 'submitted',
        txHash: res.txHash,
      });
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
    const activeAgents = await this.repo.listActiveAgentsByAccountIds(
      copyAccounts.map((a) => a.id),
    );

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
   * 11. 内部接口：解密并返回指定跟单账户的 API 钱包签名材料供 copy-engine-service 使用
   */
  async getInternalAccountSigner(accountId: string): Promise<InternalAccountSignerResult> {
    const account = await this.repo.findAccountById(accountId);
    if (!account) {
      throw new AppError('NOT_FOUND', '账户不存在', 404);
    }
    if (account.accountType !== 'copy') {
      throw new AppError('VALIDATION_ERROR', '仅跟单账户提供 API 钱包签名材料', 400);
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
