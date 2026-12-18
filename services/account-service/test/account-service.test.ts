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
import type { HlAccountExecutor } from '../src/hl/operator.js';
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
  transfers: Array<{ fromAddress: EvmAddress; toAddress: EvmAddress; amountUsdc: string }> = [];
  approvedAgents: Array<{ copyAccountAddress: EvmAddress; agentAddress: EvmAddress; validDays: number }> = [];
  approvedBuilders: Array<{ copyAccountAddress: EvmAddress; builderAddress: EvmAddress; maxFeeRate: string }> = [];
  withdrawals: Array<{ fromAddress: EvmAddress; destinationAddress: EvmAddress; amountUsdc: string }> = [];

  async transferBetweenAccounts(params: {
    network: NetworkMode;
    fromAddress: EvmAddress;
    fromPrivyWalletId: string;
    toAddress: EvmAddress;
    amountUsdc: string;
  }): Promise<{ txHash: string | null }> {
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
    this.approvedBuilders.push({
      copyAccountAddress: params.copyAccountAddress,
      builderAddress: params.builderAddress,
      maxFeeRate: params.maxFeeRate ?? '0.05%',
    });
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

  function createTestContext() {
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
    const accountService = new AccountService({
      config,
      repo,
      jwtManager,
      cipher,
      privyProvider,
      hlExecutor,
    });

    return { config, repo, jwtManager, cipher, privyProvider, hlExecutor, accountService };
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
});
