import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type {
  AccountDto,
  ApiAgentDto,
  EvmAddress,
  NetworkMode,
  TransferDto,
  UserDto,
} from '@echelonfi/contracts';
import {
  buildUserOperationLogRow,
  recordUserOperationLog,
  type RecordUserOperationLogOptions,
  type UserOperationLogInput,
} from '@echelonfi/service-kit';
import { buildAccountServiceApp } from '../src/app.js';
import { loadAccountServiceConfig, type AccountServiceConfig } from '../src/config.js';
import { AesGcmCipher } from '../src/crypto/aes-gcm.js';
import { JwtKeyManager } from '../src/crypto/jwt.js';
import type {
  AccountRepository,
  CreateAccountInput,
  CreateTransferInput,
  ReplaceActiveAgentInput,
  StoredApiAgentRecord,
} from '../src/db/repository.js';
import type { AccountUsdcBalance, HlAccountExecutor } from '../src/hl/operator.js';
import type { PrivyProvisionedWallet, PrivyWalletProvider } from '../src/privy/provider.js';
import {
  AccountService,
  buildPanelWithdrawConfirmationMessage,
  buildWithdrawConfirmationMessage,
} from '../src/services/account-service.js';

class InMemoryAccountRepository implements AccountRepository {
  readonly users = new Map<string, UserDto>();
  readonly nonces = new Map<
    string,
    { address: EvmAddress; chainId: number; expiresAt: Date; consumedAt: Date | null }
  >();
  readonly accounts = new Map<string, AccountDto>();
  readonly agents = new Map<string, StoredApiAgentRecord[]>();
  readonly transfers = new Map<string, TransferDto>();

  async upsertUserByLoginAddress(loginAddress: EvmAddress): Promise<UserDto> {
    const normalized = loginAddress.toLowerCase() as `0x${string}`;
    for (const u of this.users.values()) {
      if (u.loginAddress.toLowerCase() === normalized) {
        return u;
      }
    }
    const created: UserDto = {
      id: crypto.randomUUID(),
      loginAddress: normalized,
      privyUserId: null,
      createdAt: new Date().toISOString(),
    };
    this.users.set(created.id, created);
    return created;
  }

  async findUserById(userId: string): Promise<UserDto | null> {
    return this.users.get(userId) ?? null;
  }

  async setUserPrivyId(userId: string, privyUserId: string): Promise<UserDto> {
    const user = this.users.get(userId);
    if (!user) throw new Error('User not found');
    const updated: UserDto = { ...user, privyUserId };
    this.users.set(userId, updated);
    return updated;
  }

  async insertSiweNonce(params: {
    nonce: string;
    address: EvmAddress;
    chainId: number;
    expiresAt: Date;
  }): Promise<void> {
    this.nonces.set(params.nonce, {
      address: getAddress(params.address),
      chainId: params.chainId,
      expiresAt: params.expiresAt,
      consumedAt: null,
    });
  }

  async consumeSiweNonce(params: {
    nonce: string;
    address: EvmAddress;
    chainId: number;
  }): Promise<boolean> {
    const record = this.nonces.get(params.nonce);
    if (!record) return false;
    if (record.consumedAt !== null) return false;
    if (record.expiresAt.getTime() <= Date.now()) return false;
    if (record.address.toLowerCase() !== params.address.toLowerCase()) return false;
    if (record.chainId !== params.chainId) return false;
    record.consumedAt = new Date();
    return true;
  }

  async claimReplayGuard(params: {
    key: string;
    address: EvmAddress;
    expiresAt: Date;
  }): Promise<boolean> {
    if (this.nonces.has(params.key)) return false;
    this.nonces.set(params.key, {
      address: getAddress(params.address),
      chainId: 0,
      expiresAt: params.expiresAt,
      consumedAt: new Date(),
    });
    return true;
  }

  async findFundingAccount(userId: string, network: NetworkMode): Promise<AccountDto | null> {
    for (const acc of this.accounts.values()) {
      if (acc.userId === userId && acc.accountType === 'funding' && acc.network === network) {
        return acc;
      }
    }
    return null;
  }

  async findAccountById(accountId: string): Promise<AccountDto | null> {
    return this.accounts.get(accountId) ?? null;
  }

  async listUserAccounts(userId: string, network?: NetworkMode): Promise<AccountDto[]> {
    return [...this.accounts.values()].filter(
      (a) => a.userId === userId && (!network || a.network === network),
    );
  }

  async countCopyAccounts(userId: string, network: NetworkMode): Promise<number> {
    return [...this.accounts.values()].filter(
      (a) => a.userId === userId && a.accountType === 'copy' && a.network === network,
    ).length;
  }

  async getNextCopyDerivationIndex(userId: string, network: NetworkMode): Promise<number> {
    const copies = [...this.accounts.values()].filter(
      (a) => a.userId === userId && a.accountType === 'copy' && a.network === network,
    );
    if (copies.length === 0) return 1;
    return Math.max(...copies.map((c) => c.derivationIndex)) + 1;
  }

  async createAccount(input: CreateAccountInput): Promise<AccountDto> {
    const acc: AccountDto = {
      id: crypto.randomUUID(),
      userId: input.userId,
      accountType: input.accountType,
      address: getAddress(input.address),
      privyWalletId: input.privyWalletId,
      derivationIndex: input.derivationIndex,
      network: input.network,
      createdAt: new Date().toISOString(),
    };
    this.accounts.set(acc.id, acc);
    return acc;
  }

  async listActiveAgentsByAccountIds(accountIds: string[]): Promise<ApiAgentDto[]> {
    const out: ApiAgentDto[] = [];
    for (const accountId of accountIds) {
      const list = this.agents.get(accountId) ?? [];
      for (const rec of list) {
        if (rec.dto.status === 'active' && new Date(rec.dto.validUntil).getTime() > Date.now()) {
          out.push(rec.dto);
        }
      }
    }
    return out;
  }

  async findActiveAgentByAccountId(accountId: string): Promise<StoredApiAgentRecord | null> {
    const list = this.agents.get(accountId) ?? [];
    for (const rec of list) {
      if (rec.dto.status === 'active' && new Date(rec.dto.validUntil).getTime() > Date.now()) {
        return rec;
      }
    }
    return null;
  }

  async replaceActiveAgent(input: ReplaceActiveAgentInput): Promise<ApiAgentDto> {
    const list = this.agents.get(input.accountId) ?? [];
    for (const rec of list) {
      if (rec.dto.status === 'active') {
        rec.dto = { ...rec.dto, status: 'revoked' };
      }
    }
    const dto: ApiAgentDto = {
      id: crypto.randomUUID(),
      accountId: input.accountId,
      agentAddress: getAddress(input.agentAddress),
      agentName: input.agentName,
      validUntil: input.validUntil.toISOString(),
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    list.unshift({ dto, encryptedPrivateKey: input.encryptedPrivateKey });
    this.agents.set(input.accountId, list);
    return dto;
  }

  async createTransfer(input: CreateTransferInput): Promise<TransferDto> {
    const dto: TransferDto = {
      id: crypto.randomUUID(),
      userId: input.userId,
      transferType: input.transferType,
      fromAddress: getAddress(input.fromAddress),
      toAddress: getAddress(input.toAddress),
      amountUsdc: input.amountUsdc,
      network: input.network,
      status: input.status,
      txHash: input.txHash ?? null,
      createdAt: new Date().toISOString(),
    };
    this.transfers.set(dto.id, dto);
    return dto;
  }

  async updateTransferStatus(
    transferId: string,
    update: {
      status: 'pending' | 'submitted' | 'confirmed' | 'failed';
      txHash?: string | null;
      errorMessage?: string | null;
    },
  ): Promise<TransferDto> {
    const existing = this.transfers.get(transferId);
    if (!existing) throw new Error('Transfer not found');
    const updated: TransferDto = {
      ...existing,
      status: update.status,
      txHash: update.txHash ?? existing.txHash,
    };
    this.transfers.set(transferId, updated);
    return updated;
  }

  async listTransfersByUser(params: {
    userId: string;
    network?: NetworkMode;
    transferType?: 'deposit' | 'internal_transfer' | 'withdraw';
    limit: number;
    offset: number;
  }): Promise<{ transfers: TransferDto[]; total: number }> {
    const all = [...this.transfers.values()].filter(
      (t) =>
        t.userId === params.userId &&
        (!params.network || t.network === params.network) &&
        (!params.transferType || t.transferType === params.transferType),
    );
    return {
      transfers: all.slice(params.offset, params.offset + params.limit),
      total: all.length,
    };
  }
}

class MockPrivyWalletProvider implements PrivyWalletProvider {
  userLookupCalls = 0;
  walletCreateCalls: Array<{
    privyUserId: string;
    displayName: string;
    attachCopyWithdrawDenyPolicy: boolean;
  }> = [];

  isConfigured(): boolean {
    return true;
  }

  async ensureCustomAuthUser(customUserId: string): Promise<string> {
    this.userLookupCalls += 1;
    return `did:privy:mock:${Buffer.from(customUserId).toString('hex').slice(0, 16)}`;
  }

  async createEmbeddedWallet(params: {
    privyUserId: string;
    displayName: string;
    attachCopyWithdrawDenyPolicy: boolean;
  }): Promise<PrivyProvisionedWallet> {
    this.walletCreateCalls.push(params);
    const acct = privateKeyToAccount(generatePrivateKey());
    return {
      privyUserId: params.privyUserId,
      walletId: `wallet_${crypto.randomUUID().slice(0, 12)}`,
      address: acct.address,
      additionalSigners: ['kq_mock_server_signer'],
      policyIds: params.attachCopyWithdrawDenyPolicy ? ['policy_mock_deny_withdraw'] : [],
    };
  }

  createHyperliquidWalletSigner(params: { walletId: string; address: EvmAddress }) {
    return {
      address: getAddress(params.address),
      signTypedData: async () => ('0x' + '11'.repeat(65)) as `0x${string}`,
    };
  }
}

class MockHlAccountExecutor implements HlAccountExecutor {
  balances = new Map<string, number>();
  transfers: Array<{ fromAddress: EvmAddress; toAddress: EvmAddress; amountUsdc: string }> = [];
  approvedAgents: Array<{ copyAccountAddress: EvmAddress; agentAddress: EvmAddress; validDays: number }> = [];
  approvedBuilders: Array<{ copyAccountAddress: EvmAddress; builderAddress: EvmAddress; maxFeeRate: string }> = [];
  approvedBuilderFees = new Map<string, number>();
  builderFeeError: Error | null = null;
  withdrawals: Array<{ fromAddress: EvmAddress; destinationAddress: EvmAddress; amountUsdc: string }> = [];

  async getUsdcBalance(params: {
    network: NetworkMode;
    address: EvmAddress;
  }): Promise<AccountUsdcBalance> {
    const total = this.balances.get(params.address.toLowerCase()) ?? 0;
    return {
      spotUsdc: total,
      perpWithdrawable: 0,
      perpAccountValue: 0,
      transferableUsdc: total,
    };
  }

  async transferBetweenAccounts(params: {
    network: NetworkMode;
    fromAddress: EvmAddress;
    fromPrivyWalletId: string;
    toAddress: EvmAddress;
    amountUsdc: string;
  }): Promise<{ txHash: string | null }> {
    const amt = Number(params.amountUsdc);
    const fromKey = params.fromAddress.toLowerCase();
    const toKey = params.toAddress.toLowerCase();
    if (this.balances.has(fromKey)) {
      this.balances.set(fromKey, Math.max(0, (this.balances.get(fromKey) ?? 0) - amt));
    }
    if (this.balances.has(fromKey) || this.balances.has(toKey)) {
      this.balances.set(toKey, (this.balances.get(toKey) ?? 0) + amt);
    }
    this.transfers.push({
      fromAddress: params.fromAddress,
      toAddress: params.toAddress,
      amountUsdc: params.amountUsdc,
    });
    return { txHash: null };
  }

  async approveCopyAgent(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    copyPrivyWalletId: string;
    agentAddress: EvmAddress;
    baseName: string;
    validDays: number;
  }): Promise<{ agentName: string; validUntilMs: number }> {
    this.approvedAgents.push({
      copyAccountAddress: params.copyAccountAddress,
      agentAddress: params.agentAddress,
      validDays: params.validDays,
    });
    const validUntilMs = Date.now() + params.validDays * 24 * 60 * 60 * 1000;
    return {
      agentName: `${params.baseName} valid_until ${validUntilMs}`,
      validUntilMs,
    };
  }

  async approveBuilderFee(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    copyPrivyWalletId: string;
    builderAddress: EvmAddress;
    maxFeeRate?: `${string}%`;
  }): Promise<void> {
    if (this.builderFeeError) {
      throw this.builderFeeError;
    }
    this.approvedBuilders.push({
      copyAccountAddress: params.copyAccountAddress,
      builderAddress: params.builderAddress,
      maxFeeRate: params.maxFeeRate ?? '0.05%',
    });
    const key = `${params.copyAccountAddress.toLowerCase()}:${params.builderAddress.toLowerCase()}`;
    this.approvedBuilderFees.set(key, 50);
  }

  async getMaxBuilderFee(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    builderAddress: EvmAddress;
  }): Promise<number> {
    const key = `${params.copyAccountAddress.toLowerCase()}:${params.builderAddress.toLowerCase()}`;
    return this.approvedBuilderFees.get(key) ?? 0;
  }

  async withdrawToExternal(params: {
    network: NetworkMode;
    fromAddress: EvmAddress;
    fromPrivyWalletId: string;
    destinationAddress: EvmAddress;
    amountUsdc: string;
  }): Promise<{ txHash: string | null }> {
    this.withdrawals.push({
      fromAddress: params.fromAddress,
      destinationAddress: params.destinationAddress,
      amountUsdc: params.amountUsdc,
    });
    return { txHash: null };
  }
}

describe('account-service 核心安全与业务闭环测试', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echelon-account-test-'));
  const tmpPemPath = path.join(tempDir, '.tmp-jwt-private.pem');

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function createTestContext(overrides?: {
    operationLogRecorder?: (input: UserOperationLogInput) => Promise<boolean> | boolean;
    onOperationLogWarn?: (message: string, meta?: Record<string, unknown>) => void;
  }) {
    const builderAccount = privateKeyToAccount(generatePrivateKey());
    const config: AccountServiceConfig = {
      host: '127.0.0.1',
      port: 4102,
      defaultNetwork: 'testnet',
      siweDomain: 'app.echelonfi.local',
      siweUri: 'https://app.echelonfi.local',
      siweNonceTtlSec: 300,
      jwtIssuer: 'https://auth.echelonfi.local',
      jwtAudience: 'echelonfi-app',
      jwtKid: 'echelon-test-kid-1',
      jwtExpiresInSec: 3600,
      jwtPrivateKeyPemPath: tmpPemPath,
      apiAgentEncryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      privyAuthKeyPath: path.join(tempDir, 'privy-auth-key.json'),
      internalServiceToken: 'internal-secret-token-for-test',
      hlBuilderAddress: builderAccount.address,
      maxCopyAccountsPerUser: 5,
    };

    const repo = new InMemoryAccountRepository();
    const jwtManager = new JwtKeyManager({
      privateKeyPemPath: config.jwtPrivateKeyPemPath,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      kid: config.jwtKid,
      expiresInSec: config.jwtExpiresInSec,
    });
    const cipher = new AesGcmCipher(config.apiAgentEncryptionKey);
    const privyProvider = new MockPrivyWalletProvider();
    const hlExecutor = new MockHlAccountExecutor();
    const operationLogs: UserOperationLogInput[] = [];
    const operationLogWarns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const onOperationLogWarn =
      overrides?.onOperationLogWarn ??
      ((message: string, meta?: Record<string, unknown>) => {
        operationLogWarns.push({ message, meta });
      });
    const operationLogRecorder =
      overrides?.operationLogRecorder ??
      ((input: UserOperationLogInput) => {
        operationLogs.push(input);
        return true;
      });

    const accountService = new AccountService({
      config,
      repo,
      jwtManager,
      cipher,
      privyProvider,
      hlExecutor,
      operationLogRecorder,
      onOperationLogWarn,
    });

    return {
      config,
      repo,
      jwtManager,
      cipher,
      privyProvider,
      hlExecutor,
      accountService,
      operationLogs,
      operationLogWarns,
    };
  }

  it('AES-256-GCM 加解密闭环与密文防篡改校验', () => {
    const cipher = new AesGcmCipher('super-secret-master-key-for-unit-test');
    const rawKey = generatePrivateKey();
    const encrypted = cipher.encrypt(rawKey);

    assert.match(encrypted, /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    assert.equal(encrypted.includes(rawKey.slice(2)), false);
    assert.equal(cipher.decrypt(encrypted), rawKey);

    // 篡改密文认证标签应立即失败
    const parts = encrypted.split(':');
    parts[2] = Buffer.from(crypto.randomBytes(16)).toString('base64');
    assert.throws(() => cipher.decrypt(parts.join(':')));

    // 密钥不匹配应立即失败
    const wrongCipher = new AesGcmCipher('wrong-master-key');
    assert.throws(() => wrongCipher.decrypt(encrypted));
  });

  it('SIWE 任意链登录全程 0 Privy 调用（0 MAU），支持 JWKS 验签并防止 nonce 重放', async () => {
    const ctx = createTestContext();
    const app = await buildAccountServiceApp({
      config: ctx.config,
      jwtManager: ctx.jwtManager,
      accountService: ctx.accountService,
      logger: false,
    });

    try {
      const eoa = privateKeyToAccount(generatePrivateKey());
      const chainId = 56; // BSC Mainnet

      const nonceRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/nonce',
        payload: { address: eoa.address, chainId },
      });
      assert.equal(nonceRes.statusCode, 200);
      const challenge = nonceRes.json<{ nonce: string; message: string; expiresAt: string }>();

      const signature = await eoa.signMessage({ message: challenge.message });
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: {
          address: eoa.address,
          chainId,
          message: challenge.message,
          signature,
        },
      });
      assert.equal(verifyRes.statusCode, 200);
      const verified = verifyRes.json<{
        accessToken: string;
        tokenType: string;
        user: UserDto;
      }>();
      assert.equal(verified.tokenType, 'Bearer');
      assert.equal(verified.user.loginAddress, eoa.address.toLowerCase());
      assert.equal(verified.user.privyUserId, null);

      // 关键断言：SIWE 登录全程 0 Privy 调用（0 MAU）
      assert.equal(ctx.privyProvider.userLookupCalls, 0);
      assert.equal(ctx.privyProvider.walletCreateCalls.length, 0);

      // 拉取 JWKS 公钥验证 RS256 JWT
      const jwksRes = await app.inject({ method: 'GET', url: '/v1/auth/jwks.json' });
      assert.equal(jwksRes.statusCode, 200);
      const jwks = jwksRes.json<{ keys: Array<{ kid?: string; alg?: string }> }>();
      assert.equal(jwks.keys.length, 1);
      assert.equal(jwks.keys[0]?.alg, 'RS256');

      const localJwks = createLocalJWKSet(jwks);
      const jwtChecked = await jwtVerify(verified.accessToken, localJwks, {
        issuer: ctx.config.jwtIssuer,
        audience: ctx.config.jwtAudience,
      });
      assert.equal(jwtChecked.payload.sub, verified.user.id);

      // 防重放：同一个 SIWE nonce 第二次登录必须被拒绝
      const replayRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: {
          address: eoa.address,
          chainId,
          message: challenge.message,
          signature,
        },
      });
      assert.equal(replayRes.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('Privy 按需开户幂等、最多 5 个跟单账户、初始化加密入库、显式签名提现 403 守卫与内部 signer 解密', async () => {
    const ctx = createTestContext();
    const app = await buildAccountServiceApp({
      config: ctx.config,
      jwtManager: ctx.jwtManager,
      accountService: ctx.accountService,
      logger: false,
    });

    try {
      // 1. SIWE 登录
      const eoa = privateKeyToAccount(generatePrivateKey());
      const nonceRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/nonce',
        payload: { address: eoa.address, chainId: 42161 },
      });
      const challenge = nonceRes.json<{ message: string }>();
      const siweSig = await eoa.signMessage({ message: challenge.message });
      const loginRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: {
          address: eoa.address,
          chainId: 42161,
          message: challenge.message,
          signature: siweSig,
        },
      });
      const { accessToken } = loginRes.json<{ accessToken: string }>();
      const authHeaders = { authorization: `Bearer ${accessToken}` };

      // 2. 按需开通资金账户（幂等）
      const fund1 = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding',
        headers: authHeaders,
        payload: { network: 'testnet' },
      });
      assert.equal(fund1.statusCode, 200);
      const fundBody1 = fund1.json<{ created: boolean; fundingAccount: AccountDto }>();
      assert.equal(fundBody1.created, true);

      const fund2 = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding',
        headers: authHeaders,
        payload: { network: 'testnet' },
      });
      assert.equal(fund2.statusCode, 200);
      assert.equal(fund2.json<{ created: boolean }>().created, false);
      assert.equal(
        fund2.json<{ fundingAccount: AccountDto }>().fundingAccount.id,
        fundBody1.fundingAccount.id,
      );

      // 3. 开通 5 个跟单账户（第 6 个被拒），并校验绑定了 Withdraw 拦截 Policy
      const copyAccounts: AccountDto[] = [];
      for (let i = 0; i < 5; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/accounts/copy',
          headers: authHeaders,
          payload: { network: 'testnet' },
        });
        assert.equal(res.statusCode, 200);
        copyAccounts.push(res.json<{ copyAccount: AccountDto }>().copyAccount);
      }

      const copy6 = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy',
        headers: authHeaders,
        payload: { network: 'testnet' },
      });
      assert.equal(copy6.statusCode, 400);
      assert.equal(
        ctx.privyProvider.walletCreateCalls
          .filter((c) => c.displayName.startsWith('echelon-copy-'))
          .every((c) => c.attachCopyWithdrawDenyPolicy === true),
        true,
      );

      // 4. 一键初始化第 1 个跟单账户（划转 50 USDC + 30天 ApproveAgent + 0.05% BuilderFee）
      const targetCopy = copyAccounts[0]!;
      const initRes = await app.inject({
        method: 'POST',
        url: `/v1/accounts/copy/${targetCopy.id}/initialize`,
        headers: authHeaders,
        payload: { initialFundUsdc: '50' },
      });
      assert.equal(initRes.statusCode, 200);
      const initBody = initRes.json<{
        agent: ApiAgentDto;
        transfer: TransferDto;
        builderFeeApproved: boolean;
      }>();
      assert.equal(initBody.builderFeeApproved, true);
      assert.equal(initBody.transfer.amountUsdc, '50');
      assert.equal(ctx.hlExecutor.transfers.length, 1);
      assert.equal(ctx.hlExecutor.approvedAgents[0]?.validDays, 30);
      assert.equal(ctx.hlExecutor.approvedBuilders[0]?.maxFeeRate, '0.05%');

      // 确认数据库存的是密文而非明文私钥，且 /v1/accounts 不泄露任何密文/私钥
      const storedAgent = await ctx.repo.findActiveAgentByAccountId(targetCopy.id);
      assert.ok(storedAgent);
      assert.ok(storedAgent.encryptedPrivateKey.startsWith('v1:'));

      const summaryRes = await app.inject({
        method: 'GET',
        url: '/v1/accounts?network=testnet',
        headers: authHeaders,
      });
      assert.equal(summaryRes.statusCode, 200);
      const summaryText = summaryRes.body;
      assert.equal(summaryText.includes('encryptedPrivateKey'), false);
      assert.equal(summaryText.includes('privateKey'), false);

      // 5. 内部接口校验：无 token 拒绝 403，空 x-internal-token 不覆盖合法 Bearer，正确 token 返回对齐字段
      const unauthInternal = await app.inject({
        method: 'GET',
        url: `/v1/internal/accounts/${targetCopy.id}/signer`,
      });
      assert.equal(unauthInternal.statusCode, 403);

      const emptyHeaderWithValidBearer = await app.inject({
        method: 'GET',
        url: `/v1/internal/accounts/${targetCopy.id}/signer`,
        headers: {
          'x-internal-token': '   ',
          authorization: `Bearer ${ctx.config.internalServiceToken}`,
        },
      });
      assert.equal(emptyHeaderWithValidBearer.statusCode, 200);

      const authInternal = await app.inject({
        method: 'GET',
        url: `/v1/internal/accounts/${targetCopy.id}/signer`,
        headers: { 'x-internal-token': ctx.config.internalServiceToken },
      });
      assert.equal(authInternal.statusCode, 200);
      const signerBody = authInternal.json<{
        copyAccountAddress: string;
        accountAddress: string;
        agentAddress: string;
        agentPrivateKey: `0x${string}`;
        privateKey: `0x${string}`;
      }>();
      assert.equal(signerBody.copyAccountAddress, targetCopy.address.toLowerCase());
      assert.equal(signerBody.accountAddress, targetCopy.address.toLowerCase());
      assert.equal(signerBody.agentPrivateKey, signerBody.privateKey);
      assert.equal(
        privateKeyToAccount(signerBody.agentPrivateKey).address.toLowerCase(),
        signerBody.agentAddress,
      );

      // 6. 显式确认提现安全底线测试
      const withdrawDestination = privateKeyToAccount(generatePrivateKey()).address;

      // 6a) 无显式签名 -> 403
      const noSigWithdraw = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: fundBody1.fundingAccount.id,
          destinationAddress: withdrawDestination,
          amountUsdc: '10',
          network: 'testnet',
          nonceOrTime: Date.now(),
        },
      });
      assert.equal(noSigWithdraw.statusCode, 403);

      // 6b) 错误外部钱包签名 -> 403
      const attacker = privateKeyToAccount(generatePrivateKey());
      const nonce1 = Date.now();
      const withdrawMsg = buildWithdrawConfirmationMessage({
        fromAddress: fundBody1.fundingAccount.address,
        destinationAddress: withdrawDestination,
        amountUsdc: '10',
        network: 'testnet',
        nonceOrTime: nonce1,
      });
      const attackerSig = await attacker.signMessage({ message: withdrawMsg });
      const badSigWithdraw = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: fundBody1.fundingAccount.id,
          destinationAddress: withdrawDestination,
          amountUsdc: '10',
          network: 'testnet',
          explicitUserSignature: attackerSig,
          nonceOrTime: nonce1,
        },
      });
      assert.equal(badSigWithdraw.statusCode, 403);

      // 6c) 篡改金额后使用原用户旧签名 -> 403
      const ownerSig = await eoa.signMessage({ message: withdrawMsg });
      const tamperedWithdraw = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: fundBody1.fundingAccount.id,
          destinationAddress: withdrawDestination,
          amountUsdc: '999',
          network: 'testnet',
          explicitUserSignature: ownerSig,
          nonceOrTime: nonce1,
        },
      });
      assert.equal(tamperedWithdraw.statusCode, 403);

      // 6d) 尝试从 copy 跟单账户提现（即使用户签名）-> 403
      const copyWithdrawMsg = buildWithdrawConfirmationMessage({
        fromAddress: targetCopy.address,
        destinationAddress: withdrawDestination,
        amountUsdc: '10',
        network: 'testnet',
        nonceOrTime: nonce1 + 1,
      });
      const copyOwnerSig = await eoa.signMessage({ message: copyWithdrawMsg });
      const copyWithdraw = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: targetCopy.id,
          destinationAddress: withdrawDestination,
          amountUsdc: '10',
          network: 'testnet',
          explicitUserSignature: copyOwnerSig,
          nonceOrTime: nonce1 + 1,
        },
      });
      assert.equal(copyWithdraw.statusCode, 403);
      assert.equal(ctx.hlExecutor.withdrawals.length, 0);

      // 6e) 原外部主钱包对准确提现详情显式签名 -> 200 OK
      const validWithdraw = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: fundBody1.fundingAccount.id,
          destinationAddress: withdrawDestination,
          amountUsdc: '10',
          network: 'testnet',
          explicitUserSignature: ownerSig,
          nonceOrTime: nonce1,
        },
      });
      assert.equal(validWithdraw.statusCode, 200);
      assert.equal(validWithdraw.json<TransferDto>().status, 'submitted');
      assert.equal(ctx.hlExecutor.withdrawals.length, 1);

      // 6f) 同一提现签名重放 -> 403
      const replayWithdraw = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: fundBody1.fundingAccount.id,
          destinationAddress: withdrawDestination,
          amountUsdc: '10',
          network: 'testnet',
          explicitUserSignature: ownerSig,
          nonceOrTime: nonce1,
        },
      });
      assert.equal(replayWithdraw.statusCode, 403);

      // 6g) 面板中文确认消息模板显式签名 -> 200 OK
      const nonce2 = nonce1 + 2;
      const panelMsg = buildPanelWithdrawConfirmationMessage({
        fromAccountId: fundBody1.fundingAccount.id,
        destinationAddress: withdrawDestination.toLowerCase(),
        amountUsdc: '5',
        network: 'testnet',
        nonceOrTime: nonce2,
      });
      const panelSig = await eoa.signMessage({ message: panelMsg });
      const panelWithdraw = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: fundBody1.fundingAccount.id,
          destinationAddress: withdrawDestination,
          amountUsdc: '5',
          network: 'testnet',
          explicitUserSignature: panelSig,
          nonceOrTime: nonce2,
        },
      });
      assert.equal(panelWithdraw.statusCode, 200);
      assert.equal(panelWithdraw.json<TransferDto>().status, 'submitted');

      // 7. 流水查询应包含划转与两次提现共 3 条记录
      const transfersRes = await app.inject({
        method: 'GET',
        url: '/v1/transfers?network=testnet',
        headers: authHeaders,
      });
      assert.equal(transfersRes.statusCode, 200);
      assert.equal(transfersRes.json<{ total: number }>().total, 3);
    } finally {
      await app.close();
    }
  });

  it('生产环境禁止缺省 INTERNAL_SERVICE_TOKEN / API_AGENT_ENCRYPTION_KEY / JWT 私钥配置', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevJwtPath = process.env.JWT_PRIVATE_KEY_PATH;
    const prevJwtInline = process.env.JWT_PRIVATE_KEY_PEM;
    const prevEncKey = process.env.API_AGENT_ENCRYPTION_KEY;
    const prevIntToken = process.env.INTERNAL_SERVICE_TOKEN;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.JWT_PRIVATE_KEY_PATH;
      delete process.env.JWT_PRIVATE_KEY_PEM;
      delete process.env.API_AGENT_ENCRYPTION_KEY;
      delete process.env.INTERNAL_SERVICE_TOKEN;

      assert.throws(() => loadAccountServiceConfig(), /JWT_PRIVATE_KEY/);

      process.env.JWT_PRIVATE_KEY_PATH = tmpPemPath;
      assert.throws(() => loadAccountServiceConfig(), /API_AGENT_ENCRYPTION_KEY/);

      process.env.API_AGENT_ENCRYPTION_KEY = 'prod-master-key';
      assert.throws(() => loadAccountServiceConfig(), /INTERNAL_SERVICE_TOKEN/);

      process.env.INTERNAL_SERVICE_TOKEN = 'prod-internal-token';
      const prodConfig = loadAccountServiceConfig();
      assert.equal(prodConfig.internalServiceToken, 'prod-internal-token');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevJwtPath === undefined) delete process.env.JWT_PRIVATE_KEY_PATH;
      else process.env.JWT_PRIVATE_KEY_PATH = prevJwtPath;
      if (prevJwtInline === undefined) delete process.env.JWT_PRIVATE_KEY_PEM;
      else process.env.JWT_PRIVATE_KEY_PEM = prevJwtInline;
      if (prevEncKey === undefined) delete process.env.API_AGENT_ENCRYPTION_KEY;
      else process.env.API_AGENT_ENCRYPTION_KEY = prevEncKey;
      if (prevIntToken === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
      else process.env.INTERNAL_SERVICE_TOKEN = prevIntToken;
    }
  });

  it('prepareCopyAccount 余额不足前置拦截不建钱包，充足时静默建账户/划转/授权，reclaim 自动划回', async () => {
    const ctx = createTestContext();
    const app = await buildAccountServiceApp({
      config: ctx.config,
      jwtManager: ctx.jwtManager,
      accountService: ctx.accountService,
      logger: false,
    });

    try {
      const eoa = privateKeyToAccount(generatePrivateKey());
      const nonceRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/nonce',
        payload: { address: eoa.address, chainId: 421614 },
      });
      const { message } = nonceRes.json<{ message: string }>();
      const signature = await eoa.signMessage({ message });
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: { address: eoa.address, chainId: 421614, message, signature },
      });
      const { accessToken } = verifyRes.json<{ accessToken: string }>();
      const authHeaders = { authorization: `Bearer ${accessToken}` };

      // 开通资金账户（余额初始为 0）
      const fundRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding',
        headers: authHeaders,
        payload: { network: 'testnet' },
      });
      assert.equal(fundRes.statusCode, 200);
      const fundingAddr = fundRes.json<{ fundingAccount: AccountDto }>().fundingAccount.address;
      ctx.hlExecutor.balances.set(fundingAddr.toLowerCase(), 0);

      // 1) 余额不足时 prepare 应返回 400 且不创建子账户
      const lowBalRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy/prepare',
        headers: authHeaders,
        payload: { network: 'testnet', allocateUsdc: '25' },
      });
      assert.equal(lowBalRes.statusCode, 400);
      assert.equal(ctx.privyProvider.walletCreateCalls.length, 1);

      // 2) 给资金账户充入 100 USDC 后再次 prepare -> 自动新建、划转 25、授权代理与 Builder Fee
      ctx.hlExecutor.balances.set(fundingAddr.toLowerCase(), 100);
      const okRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy/prepare',
        headers: authHeaders,
        payload: { network: 'testnet', allocateUsdc: '25' },
      });
      assert.equal(okRes.statusCode, 200);
      const okBody = okRes.json<{
        copyAccount: AccountDto;
        agent: ApiAgentDto | null;
        reused: boolean;
        transferredUsdc: string;
        builderFeeApproved: boolean;
      }>();
      assert.equal(okBody.reused, false);
      assert.equal(okBody.transferredUsdc, '25.00');
      assert.equal(okBody.builderFeeApproved, true);
      assert.ok(okBody.agent);
      assert.equal(ctx.hlExecutor.balances.get(fundingAddr.toLowerCase()), 75);
      assert.equal(ctx.hlExecutor.balances.get(okBody.copyAccount.address.toLowerCase()), 25);

      // 3) reclaim 自动将子账户剩余 25 USDC 划回资金账户
      const reclaimRes = await app.inject({
        method: 'POST',
        url: `/v1/accounts/copy/${okBody.copyAccount.id}/reclaim`,
        headers: authHeaders,
      });
      assert.equal(reclaimRes.statusCode, 200);
      assert.equal(reclaimRes.json<{ reclaimedAmountUsdc: string }>().reclaimedAmountUsdc, '25.00');
      assert.equal(ctx.hlExecutor.balances.get(fundingAddr.toLowerCase()), 100);
      assert.equal(ctx.hlExecutor.balances.get(okBody.copyAccount.address.toLowerCase()), 0);

      // 4) 再次 prepare 应优先复用空闲子账户而非再建新的
      const reuseRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy/prepare',
        headers: authHeaders,
        payload: { network: 'testnet', allocateUsdc: '30' },
      });
      assert.equal(reuseRes.statusCode, 200);
      const reuseBody = reuseRes.json<{
        copyAccount: AccountDto;
        reused: boolean;
        transferredUsdc: string;
      }>();
      assert.equal(reuseBody.reused, true);
      assert.equal(reuseBody.copyAccount.id, okBody.copyAccount.id);
      assert.equal(reuseBody.transferredUsdc, '30.00');
      assert.equal(ctx.privyProvider.walletCreateCalls.length, 2);
    } finally {
      await app.close();
    }
  });

  it('Builder 余额不足返回 502 中文提示，恢复后重试自动补签 Builder Fee 且不重复轮换 Agent 或重复划转', async () => {
    const ctx = createTestContext();
    const app = await buildAccountServiceApp({
      config: ctx.config,
      jwtManager: ctx.jwtManager,
      accountService: ctx.accountService,
      logger: false,
    });
    try {
      const eoa = privateKeyToAccount(generatePrivateKey());
      const nonceRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/nonce',
        payload: { address: eoa.address, chainId: 421614 },
      });
      const { message } = nonceRes.json<{ message: string }>();
      const signature = await eoa.signMessage({ message });
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: { address: eoa.address, chainId: 421614, message, signature },
      });
      const { accessToken } = verifyRes.json<{ accessToken: string }>();
      const authHeaders = { authorization: `Bearer ${accessToken}` };

      const fundRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding',
        headers: authHeaders,
        payload: { network: 'testnet' },
      });
      assert.equal(fundRes.statusCode, 200);
      const fundingAddr = fundRes.json<{ fundingAccount: AccountDto }>().fundingAccount.address;
      ctx.hlExecutor.balances.set(fundingAddr.toLowerCase(), 50);

      // 首次模拟 Builder 余额不足失败
      ctx.hlExecutor.builderFeeError = new Error('Builder has insufficient balance to be approved.');
      const failRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy/prepare',
        headers: authHeaders,
        payload: { network: 'testnet', allocateUsdc: '25' },
      });
      assert.equal(failRes.statusCode, 502);
      const failBody = failRes.json<{ error: { code: string; message: string } }>();
      assert.equal(failBody.error.code, 'UPSTREAM_ERROR');
      assert.ok(failBody.error.message.includes('100 USDC'), `错误文案未包含 100 USDC: ${failBody.error.message}`);
      assert.equal(ctx.hlExecutor.approvedAgents.length, 1);
      assert.equal(ctx.hlExecutor.transfers.length, 1);

      // Builder 恢复余额后重试 -> 复用子账户与 Agent，不重复划转，自动补签 Builder Fee
      ctx.hlExecutor.builderFeeError = null;
      const retryRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy/prepare',
        headers: authHeaders,
        payload: { network: 'testnet', allocateUsdc: '25' },
      });
      assert.equal(retryRes.statusCode, 200);
      const retryBody = retryRes.json<{
        reused: boolean;
        transferredUsdc: string;
        builderFeeApproved: boolean;
      }>();
      assert.equal(retryBody.reused, true);
      assert.equal(retryBody.transferredUsdc, '0.00');
      assert.equal(retryBody.builderFeeApproved, true);
      assert.equal(ctx.hlExecutor.approvedAgents.length, 1);
      assert.equal(ctx.hlExecutor.transfers.length, 1);
      assert.equal(ctx.hlExecutor.approvedBuilders.length, 1);
    } finally {
      await app.close();
    }
  });

  it('关键业务全链路触发脱敏操作日志且不含私钥/JWT/签名原文', async () => {
    const ctx = createTestContext();
    const app = await buildAccountServiceApp({
      config: ctx.config,
      jwtManager: ctx.jwtManager,
      accountService: ctx.accountService,
      logger: false,
    });

    try {
      const eoaPrivateKey = generatePrivateKey();
      const eoa = privateKeyToAccount(eoaPrivateKey);
      const nonceRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/nonce',
        payload: { address: eoa.address, chainId: 421614 },
      });
      const { message } = nonceRes.json<{ message: string }>();
      const siweSignature = await eoa.signMessage({ message });
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: { address: eoa.address, chainId: 421614, message, signature: siweSignature },
      });
      assert.equal(verifyRes.statusCode, 200);
      const { accessToken, user } = verifyRes.json<{ accessToken: string; user: UserDto }>();
      const authHeaders = { authorization: `Bearer ${accessToken}` };

      // 开通资金账户
      const fundRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding',
        headers: authHeaders,
        payload: { network: 'testnet' },
      });
      assert.equal(fundRes.statusCode, 200);
      const fundingAccount = fundRes.json<{ fundingAccount: AccountDto }>().fundingAccount;
      ctx.hlExecutor.balances.set(fundingAccount.address.toLowerCase(), 200);

      // 创建跟单子账户
      const copyRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy',
        headers: authHeaders,
        payload: { network: 'testnet', initialFundUsdc: '30' },
      });
      assert.equal(copyRes.statusCode, 200);
      const copyAccount = copyRes.json<{ copyAccount: AccountDto }>().copyAccount;

      // 内部划转 funding -> copy (deposit) 与 copy -> funding (withdraw)
      const depRes = await app.inject({
        method: 'POST',
        url: '/v1/transfers/internal',
        headers: authHeaders,
        payload: {
          fromAccountId: fundingAccount.id,
          toAccountId: copyAccount.id,
          amountUsdc: '20',
          network: 'testnet',
        },
      });
      assert.equal(depRes.statusCode, 200);

      const retRes = await app.inject({
        method: 'POST',
        url: '/v1/transfers/internal',
        headers: authHeaders,
        payload: {
          fromAccountId: copyAccount.id,
          toAccountId: fundingAccount.id,
          amountUsdc: '10',
          network: 'testnet',
        },
      });
      assert.equal(retRes.statusCode, 200);

      // 轮换 API Agent
      const rotRes = await app.inject({
        method: 'POST',
        url: `/v1/accounts/copy/${copyAccount.id}/rotate-agent`,
        headers: authHeaders,
        payload: { baseName: 'echelon', validDays: 30 },
      });
      assert.equal(rotRes.statusCode, 200);

      // 准备跟单账户（复用）+ 回收资金
      const prepRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/copy/prepare',
        headers: authHeaders,
        payload: { network: 'testnet', allocateUsdc: '50' },
      });
      assert.equal(prepRes.statusCode, 200);

      const reclaimRes = await app.inject({
        method: 'POST',
        url: `/v1/accounts/copy/${copyAccount.id}/reclaim`,
        headers: authHeaders,
      });
      assert.equal(reclaimRes.statusCode, 200);

      // 显式签名提现
      const nonceOrTime = Date.now();
      const withdrawMsg = buildWithdrawConfirmationMessage({
        fromAddress: fundingAccount.address,
        destinationAddress: eoa.address,
        amountUsdc: '15',
        network: 'testnet',
        nonceOrTime,
      });
      const withdrawSignature = await eoa.signMessage({ message: withdrawMsg });
      const wdRes = await app.inject({
        method: 'POST',
        url: '/v1/transfers/withdraw',
        headers: authHeaders,
        payload: {
          fromAccountId: fundingAccount.id,
          destinationAddress: eoa.address,
          amountUsdc: '15',
          network: 'testnet',
          nonceOrTime,
          explicitUserSignature: withdrawSignature,
        },
      });
      assert.equal(wdRes.statusCode, 200);

      const opTypes = ctx.operationLogs.map((l) => l.operationType);
      assert.ok(opTypes.includes('user_login'));
      assert.ok(opTypes.filter((t) => t === 'create_account').length >= 2);
      assert.ok(opTypes.includes('deposit'));
      assert.ok(opTypes.includes('withdraw'));
      assert.ok(opTypes.includes('update_risk_params'));

      // 验证每条日志都可通过正式 CH 行构造器校验，且绝不泄露任何敏感字段原文
      const decryptedSigner = await ctx.accountService.getInternalAccountSigner(copyAccount.id);
      const storedAgentRecords = ctx.repo.agents.get(copyAccount.id) ?? [];
      const forbiddenSecrets = [
        accessToken,
        siweSignature,
        withdrawSignature,
        eoaPrivateKey,
        decryptedSigner.agentPrivateKey,
        ...storedAgentRecords.map((r) => r.encryptedPrivateKey),
      ];

      for (const item of ctx.operationLogs) {
        assert.equal(item.userId, user.id);
        const row = buildUserOperationLogRow(item);
        const serialized = JSON.stringify(row);
        for (const secret of forbiddenSecrets) {
          assert.equal(
            serialized.includes(secret),
            false,
            `操作日志 ${row.operation_type} 不得包含敏感原文`,
          );
        }
      }
    } finally {
      await app.close();
    }
  });

  it('操作日志 ClickHouse 写盘失败时仅打 warn 告警，绝不阻断登录与资金业务主链路', async () => {
    const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const failingChClient = {
      insert: async () => {
        throw new Error('CH_DOWN_SIMULATED');
      },
    } as unknown as NonNullable<RecordUserOperationLogOptions['clickhouse']>;

    let callIndex = 0;
    const ctx = createTestContext({
      onOperationLogWarn: (message, meta) => {
        warns.push({ message, meta });
      },
      operationLogRecorder: (input) => {
        callIndex += 1;
        // 第 1 次经真实 recordUserOperationLog 触发 CH 写入失败；第 2 次模拟同步 throw
        if (callIndex === 2) {
          throw new Error('SYNC_RECORDER_BOOM');
        }
        return recordUserOperationLog(input, {
          clickhouse: failingChClient,
          onWarn: (message, meta) => warns.push({ message, meta }),
        });
      },
    });

    const app = await buildAccountServiceApp({
      config: ctx.config,
      jwtManager: ctx.jwtManager,
      accountService: ctx.accountService,
      logger: false,
    });

    try {
      const eoa = privateKeyToAccount(generatePrivateKey());
      const nonceRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/nonce',
        payload: { address: eoa.address, chainId: 421614 },
      });
      const { message } = nonceRes.json<{ message: string }>();
      const signature = await eoa.signMessage({ message });

      // 1) SIWE 登录：底层 CH 报错，业务仍 200 返回有效 JWT
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: { address: eoa.address, chainId: 421614, message, signature },
      });
      assert.equal(verifyRes.statusCode, 200);
      const { accessToken } = verifyRes.json<{ accessToken: string }>();

      // 2) 开通资金账户：recorder 同步抛错，业务仍 200 返回新账户
      const fundRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { network: 'testnet' },
      });
      assert.equal(fundRes.statusCode, 200);
      assert.equal(fundRes.json<{ created: boolean }>().created, true);

      // 等待异步 CH 写入兜底完成
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(warns.length >= 2, `期望至少记录 2 条告警，实际 ${warns.length}`);
      assert.ok(warns.some((w) => String(w.meta?.err ?? '').includes('CH_DOWN_SIMULATED')));
      assert.ok(warns.some((w) => String(w.meta?.err ?? '').includes('SYNC_RECORDER_BOOM')));
    } finally {
      await app.close();
    }
  });

  it('主资金账户直连交易授权 (prepare-trading)：0 新建子账户、0 划转、可直接获取 internal signer', async () => {
    const ctx = createTestContext({ operationLogRecorder: () => true });
    const app = await buildAccountServiceApp({
      config: ctx.config,
      jwtManager: ctx.jwtManager,
      accountService: ctx.accountService,
      logger: false,
    });

    try {
      const eoa = privateKeyToAccount(generatePrivateKey());
      const nonceRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/nonce',
        payload: { address: eoa.address, chainId: 421614 },
      });
      const { message } = nonceRes.json<{ message: string }>();
      const signature = await eoa.signMessage({ message });
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/siwe/verify',
        payload: { address: eoa.address, chainId: 421614, message, signature },
      });
      const { accessToken, user } = verifyRes.json<{ accessToken: string; user: UserDto }>();

      // 先开通 funding 账户并预置余额 100 USDC
      const fundRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { network: 'testnet' },
      });
      const { fundingAccount } = fundRes.json<{ fundingAccount: AccountDto }>();
      ctx.hlExecutor.balances.set(fundingAccount.address.toLowerCase(), 100);

      const prepRes = await app.inject({
        method: 'POST',
        url: '/v1/accounts/funding/prepare-trading',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { network: 'testnet', minBalanceUsdc: '10' },
      });
      assert.equal(prepRes.statusCode, 200);
      const prepBody = prepRes.json<{
        fundingAccount: AccountDto;
        agent: ApiAgentDto | null;
        builderFeeApproved: boolean;
      }>();
      assert.equal(prepBody.fundingAccount.id, fundingAccount.id);
      assert.ok(prepBody.agent, '应为 funding 账户静默签发 30 天 API Agent');
      assert.equal(prepBody.builderFeeApproved, true);
      assert.equal(ctx.hlExecutor.transfers.length, 0, '主资金账户直连模式不得产生任何划转');

      // 确认 getAccountSummary 同时返回 funding 的有效 Agent，且无子账户
      const summary = await ctx.accountService.getAccountSummary(user.id, 'testnet');
      assert.equal(summary.copyAccounts.length, 0, '不得提前创建任何跟单子账户');
      assert.equal(summary.activeAgents.length, 1);
      assert.equal(summary.activeAgents[0]?.accountId, fundingAccount.id);

      // 内部 signer 接口支持 funding 账户直接下单
      const signerRes = await app.inject({
        method: 'GET',
        url: `/v1/internal/accounts/${fundingAccount.id}/signer`,
        headers: { 'x-internal-token': ctx.config.internalServiceToken },
      });
      assert.equal(signerRes.statusCode, 200);
      assert.equal(
        signerRes.json<{ copyAccountAddress: string }>().copyAccountAddress.toLowerCase(),
        fundingAccount.address.toLowerCase(),
      );

      // 运行时冲突隔离：首次按需新建 1 个隔离子账户并划转缺口；二次排除首个后才新建，不排除则复用
      const iso1Res = await app.inject({
        method: 'POST',
        url: '/v1/internal/accounts/conflict-isolate',
        headers: { 'x-internal-token': ctx.config.internalServiceToken },
        payload: {
          userId: user.id,
          network: 'testnet',
          coin: 'ETH',
          neededMarginUsdc: 20,
          excludeAccountIds: [fundingAccount.id],
        },
      });
      assert.equal(iso1Res.statusCode, 200);
      const iso1 = iso1Res.json<{ copyAccount: AccountDto; reused: boolean; transferredUsdc: string }>();
      assert.equal(iso1.reused, false);
      assert.ok(Number(iso1.transferredUsdc) > 0, '首次按需隔离应划转缺口保证金');

      const iso2Res = await app.inject({
        method: 'POST',
        url: '/v1/internal/accounts/conflict-isolate',
        headers: { 'x-internal-token': ctx.config.internalServiceToken },
        payload: {
          userId: user.id,
          network: 'testnet',
          coin: 'BTC',
          neededMarginUsdc: 20,
          excludeAccountIds: [fundingAccount.id],
        },
      });
      assert.equal(iso2Res.statusCode, 200);
      const iso2 = iso2Res.json<{ copyAccount: AccountDto; reused: boolean }>();
      assert.equal(iso2.reused, true, '无冲突空闲隔离子账户应被优先复用');
      assert.equal(iso2.copyAccount.id, iso1.copyAccount.id);
    } finally {
      await app.close();
    }
  });
});
