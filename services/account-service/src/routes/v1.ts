import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateCopyAccountRequestSchema,
  EvmAddressSchema,
  NetworkModeSchema,
  PaginationQuerySchema,
  ProvisionFundingAccountRequestSchema,
  RotateApiAgentRequestSchema,
  SiweChallengeRequestSchema,
  SiweVerifyRequestSchema,
  TransferFundsRequestSchema,
  WithdrawRequestSchema,
} from '@echelonfi/contracts';
import { AppError, parseWithSchema } from '@echelonfi/service-kit';
import type { AccountServiceConfig } from '../config.js';
import type { AuthJwtClaims, JwtKeyManager } from '../crypto/jwt.js';
import type { AccountService } from '../services/account-service.js';

const AccountIdParamSchema = z.object({
  id: z.string().min(1),
});

const AccountsQuerySchema = z.object({
  network: NetworkModeSchema.optional(),
});

const TransfersQuerySchema = PaginationQuerySchema.extend({
  network: NetworkModeSchema.optional(),
  transferType: z.enum(['deposit', 'internal_transfer', 'withdraw']).optional(),
});

const InitializeCopyBodySchema = z.object({
  initialFundUsdc: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  builderAddress: EvmAddressSchema.optional(),
  validDays: z.number().int().min(1).max(180).optional(),
  baseName: z.string().min(1).max(32).optional(),
  authorizeAgent: z.boolean().optional(),
  approveBuilderFee: z.boolean().optional(),
});

const PrepareCopyAccountBodySchema = z.object({
  network: NetworkModeSchema.default('testnet'),
  allocateUsdc: z.string().regex(/^\d+(\.\d+)?$/),
  excludeAccountIds: z.array(z.string().min(1)).optional(),
});

const PrepareFundingTradingBodySchema = z.object({
  network: NetworkModeSchema.default('testnet'),
  minBalanceUsdc: z.string().regex(/^\d+(\.\d+)?$/).optional(),
});

const InternalConflictIsolateBodySchema = z.object({
  userId: z.string().min(1),
  network: NetworkModeSchema.default('testnet'),
  coin: z.string().min(1),
  neededMarginUsdc: z.number().finite().positive().default(20),
  excludeAccountIds: z.array(z.string().min(1)).optional(),
});

const InternalReclaimBodySchema = z.object({
  userId: z.string().min(1),
});

const WithdrawRawBodySchema = z.object({
  fromAccountId: z.string().min(1),
  destinationAddress: EvmAddressSchema,
  amountUsdc: z.string().regex(/^\d+(\.\d+)?$/),
  network: NetworkModeSchema.default('testnet'),
  explicitUserSignature: z.string().optional(),
  nonceOrTime: z.number().int().positive(),
});

async function requireAuthUser(
  request: FastifyRequest,
  jwtManager: JwtKeyManager,
): Promise<AuthJwtClaims> {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppError('UNAUTHORIZED', '缺少 Bearer 访问令牌', 401);
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    throw new AppError('UNAUTHORIZED', '访问令牌为空', 401);
  }
  try {
    return await jwtManager.verifyAccessToken(token);
  } catch {
    throw new AppError('UNAUTHORIZED', '访问令牌无效或已过期', 401);
  }
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireInternalToken(request: FastifyRequest, expectedToken: string): void {
  const rawHeader = request.headers['x-internal-token'];
  const headerToken =
    typeof rawHeader === 'string' && rawHeader.trim().length > 0 ? rawHeader.trim() : undefined;

  const authHeader = request.headers.authorization;
  const rawBearer =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : undefined;
  const bearerToken = rawBearer && rawBearer.length > 0 ? rawBearer : undefined;

  const provided = headerToken ?? bearerToken;

  if (!provided || !expectedToken || !safeTokenEquals(provided, expectedToken)) {
    throw new AppError('FORBIDDEN', '内部服务访问令牌无效或缺失', 403);
  }
}

export interface RegisterRoutesDeps {
  config: AccountServiceConfig;
  jwtManager: JwtKeyManager;
  accountService: AccountService;
}

/**
 * 注册 account-service v1 HTTP 路由
 */
export function registerV1Routes(app: FastifyInstance, deps: RegisterRoutesDeps): void {
  const { config, jwtManager, accountService } = deps;

  // 1. 自建 SIWE 登录与 JWKS（0 Privy 调用 / 0 MAU）
  app.post('/v1/auth/siwe/nonce', async (request) => {
    const body = parseWithSchema(SiweChallengeRequestSchema, request.body);
    return accountService.createSiweChallenge(body);
  });

  app.post('/v1/auth/siwe/verify', async (request) => {
    const body = parseWithSchema(SiweVerifyRequestSchema, request.body);
    return accountService.verifySiweLogin(body);
  });

  app.get('/v1/auth/jwks.json', async () => {
    return jwtManager.getJwks();
  });

  app.get('/.well-known/jwks.json', async () => {
    return jwtManager.getJwks();
  });

  // 2. 按需开通嵌入式资金账户与跟单账户
  app.post('/v1/accounts/funding', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const body = parseWithSchema(ProvisionFundingAccountRequestSchema, request.body ?? {});
    return accountService.provisionFundingAccount(claims.userId, body);
  });

  app.post('/v1/accounts/copy', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const body = parseWithSchema(CreateCopyAccountRequestSchema, request.body ?? {});
    return accountService.createCopyAccount(claims.userId, body);
  });

  // 2a. 主资金账户直连跟单准备（默认模式：零子账户、零划转、零额外 1U 激活费）
  app.post('/v1/accounts/funding/prepare-trading', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const body = parseWithSchema(PrepareFundingTradingBodySchema, request.body ?? {});
    return accountService.prepareFundingTrading(claims.userId, body);
  });

  // 2b. 极简静默编排（向后兼容）：自动校验余额 -> 复用/新建子账户 -> 划转 -> 授权 API 代理与 Builder Fee
  app.post('/v1/accounts/copy/prepare', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const body = parseWithSchema(PrepareCopyAccountBodySchema, request.body ?? {});
    return accountService.prepareCopyAccount(claims.userId, body);
  });

  // 2c. 停止跟单后静默将子账户可用资金划回资金账户
  app.post('/v1/accounts/copy/:id/reclaim', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const params = parseWithSchema(AccountIdParamSchema, request.params);
    return accountService.reclaimCopyAccountFunds(claims.userId, params.id);
  });

  // 3. 一键初始化跟单账户 & API 钱包轮换
  app.post('/v1/accounts/copy/:id/initialize', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const params = parseWithSchema(AccountIdParamSchema, request.params);
    const body = parseWithSchema(InitializeCopyBodySchema, request.body ?? {});
    return accountService.initializeCopyAccount(claims.userId, params.id, body);
  });

  app.post('/v1/accounts/copy/:id/rotate-agent', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const params = parseWithSchema(AccountIdParamSchema, request.params);
    const body = parseWithSchema(RotateApiAgentRequestSchema, {
      ...(typeof request.body === 'object' && request.body !== null ? request.body : {}),
      accountId: params.id,
    });
    return accountService.rotateApiAgent(claims.userId, body);
  });

  app.post('/v1/accounts/agents/rotate', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const body = parseWithSchema(RotateApiAgentRequestSchema, request.body);
    return accountService.rotateApiAgent(claims.userId, body);
  });

  app.post('/v1/accounts/:id/agents/rotate', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const params = parseWithSchema(AccountIdParamSchema, request.params);
    const body = parseWithSchema(RotateApiAgentRequestSchema, {
      ...(typeof request.body === 'object' && request.body !== null ? request.body : {}),
      accountId: params.id,
    });
    return accountService.rotateApiAgent(claims.userId, body);
  });

  // 4. 账户总览与资金流水查询
  app.get('/v1/accounts', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const query = parseWithSchema(AccountsQuerySchema, request.query ?? {});
    return accountService.getAccountSummary(claims.userId, query.network);
  });

  app.get('/v1/transfers', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const query = parseWithSchema(TransfersQuerySchema, request.query ?? {});
    return accountService.listTransfers({
      userId: claims.userId,
      network: query.network,
      transferType: query.transferType,
      limit: query.limit,
      offset: query.offset,
    });
  });

  app.post('/v1/transfers/internal', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const body = parseWithSchema(TransferFundsRequestSchema, request.body);
    return accountService.transferFunds(claims.userId, body);
  });

  app.post('/v1/transfers', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const body = parseWithSchema(TransferFundsRequestSchema, request.body);
    return accountService.transferFunds(claims.userId, body);
  });

  // 5. 显式确认提现：缺失或不匹配显式签名一律返回 403
  app.post('/v1/transfers/withdraw', async (request) => {
    const claims = await requireAuthUser(request, jwtManager);
    const rawBody = parseWithSchema(WithdrawRawBodySchema, request.body);
    if (!rawBody.explicitUserSignature) {
      throw new AppError(
        'FORBIDDEN',
        '缺少原外部钱包显式签名确认，禁止执行提现',
        403,
      );
    }
    const parsedStrict = WithdrawRequestSchema.safeParse(rawBody);
    if (!parsedStrict.success) {
      throw new AppError(
        'FORBIDDEN',
        '提现显式签名格式非法，禁止执行提现',
        403,
        parsedStrict.error.issues,
      );
    }
    return accountService.withdrawFunds(claims.userId, parsedStrict.data);
  });

  // 6. 内部服务接口：供 copy-engine-service 获取解密后的 API 钱包签名材料
  app.get('/v1/internal/accounts/:id/signer', async (request) => {
    requireInternalToken(request, config.internalServiceToken);
    const params = parseWithSchema(AccountIdParamSchema, request.params);
    return accountService.getInternalAccountSigner(params.id);
  });

  // 6b. 内部服务接口：同币种持仓冲突时按需复用/创建隔离子账户并按缺口划转授权
  app.post('/v1/internal/accounts/conflict-isolate', async (request) => {
    requireInternalToken(request, config.internalServiceToken);
    const body = parseWithSchema(InternalConflictIsolateBodySchema, request.body);
    return accountService.isolateConflictAccount(body);
  });

  // 6c. 内部服务接口：隔离子账户全平空仓后自动将闲置余额划回主资金账户
  app.post('/v1/internal/accounts/:id/reclaim', async (request) => {
    requireInternalToken(request, config.internalServiceToken);
    const params = parseWithSchema(AccountIdParamSchema, request.params);
    const body = parseWithSchema(InternalReclaimBodySchema, request.body);
    return accountService.reclaimCopyAccountFunds(body.userId, params.id);
  });
}
