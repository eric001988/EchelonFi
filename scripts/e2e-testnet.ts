import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExchangeClient } from '@nktkas/hyperliquid';
import type { AbstractViemLocalAccount } from '@nktkas/hyperliquid/signing';
import { PrivyClient } from '@privy-io/node';
import { getAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  CONTRACT_VERSION,
  SERVICE_PORTS,
  type AccountSummaryResponse,
  type ApiAgentDto,
  type HealthResponse,
  type SiweVerifyResponse,
} from '@echelonfi/contracts';
import { createHlClients, HlExchangeOperator, HlInfoReader, normalizePrivateKey } from '@echelonfi/hl-sdk';
import {
  checkClickHouseHealth,
  checkPgHealth,
  checkRedisHealth,
  createClickHouseClient,
  createPgPool,
  createRedisClient,
  getOptionalEnv,
  loadEnvFile,
} from '@echelonfi/service-kit';

const REPO_ROOT = '/Users/qwusr/Documents/EchelonFi';
const ENV_FILE = process.env.ENV_FILE ?? path.join(REPO_ROOT, 'env');
const DEV_BUILDER_FILE = path.join(REPO_ROOT, '.tmp-dev-builder.json');
const PRIVY_AUTH_KEY_FILE = path.join(os.tmpdir(), 'echelonfi-account-service', 'privy-auth-key.json');

function maskAddr(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function httpJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(100_000),
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T) : ({} as T);
  return { status: res.status, data };
}

async function httpJsonWithRetry<T>(
  url: string,
  init: RequestInit,
  retries = 2,
): Promise<{ status: number; data: T }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await httpJson<T>(url, init);
      if (res.status < 500 || attempt === retries) {
        return res;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      if (attempt === retries) throw err;
    }
    await sleep(1_000 * (attempt + 1));
  }
  throw lastErr;
}

function buildPrivyTypedData(viemParams: Parameters<AbstractViemLocalAccount['signTypedData']>[0]) {
  const normalize = (v: unknown): unknown => {
    if (typeof v === 'bigint') {
      return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    }
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) out[k] = normalize(val);
      return out;
    }
    return v;
  };
  const domain = viemParams.domain as Record<string, unknown>;
  const typesRaw = viemParams.types as Record<string, Array<{ name: string; type: string }>>;
  const types: Record<string, Array<{ name: string; type: string }>> = {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ],
  };
  for (const [k, fields] of Object.entries(typesRaw)) {
    if (k !== 'EIP712Domain') types[k] = fields;
  }
  return {
    domain: normalize(domain) as Record<string, unknown>,
    primary_type: String(viemParams.primaryType),
    types,
    message: normalize(viemParams.message) as Record<string, unknown>,
  };
}

async function main(): Promise<void> {
  loadEnvFile(ENV_FILE);

  const rawMasterKey = getOptionalEnv('dev_wallet_private_key');
  assert(rawMasterKey, 'env 中缺少 dev_wallet_private_key');
  const masterAccount = privateKeyToAccount(normalizePrivateKey(rawMasterKey));

  assert(fs.existsSync(DEV_BUILDER_FILE), `缺少 ${DEV_BUILDER_FILE}，请先运行 yarn dev:all 启动全栈`);
  const builderStored = JSON.parse(fs.readFileSync(DEV_BUILDER_FILE, 'utf8')) as {
    address: `0x${string}`;
    privateKey: `0x${string}`;
  };
  assert(builderStored.address && builderStored.privateKey, 'Builder 测试账户密钥不完整');
  const builderAccount = privateKeyToAccount(builderStored.privateKey);

  console.log('=== 1. SYS 阶段：基础设施隔离 & 7 微服务健康检查 & 面板可达 ===');
  const pgPool = createPgPool({ schema: 'account' });
  const pgHealth = await checkPgHealth(pgPool);
  assert.equal(pgHealth.status, 'up', 'PostgreSQL 未就绪');
  const schemasRes = await pgPool.query<{ schema_name: string }>(
    `SELECT schema_name FROM information_schema.schemata WHERE schema_name IN ('account','radar','engine','decision','research')`,
  );
  assert.equal(schemasRes.rows.length, 5, 'PG 5 个独立 schema 不完整');
  await pgPool.end();

  const chRo = createClickHouseClient({ mode: 'ro' });
  const chRoHealth = await checkClickHouseHealth(chRo);
  assert.equal(chRoHealth.status, 'up', 'ClickHouse RO 未就绪');
  const fillsCountRes = await chRo.query({
    query: 'SELECT count() AS cnt FROM echelonfi.market_fills',
    format: 'JSONEachRow',
  });
  const fillsRows = (await fillsCountRes.json()) as Array<{ cnt: string }>;
  const marketFillsCount = Number(fillsRows[0]?.cnt ?? '0');
  let chInsertBlocked = false;
  try {
    await chRo.insert({
      table: 'echelonfi.market_fills',
      values: [{ tid: 1, coin: 'ETH', side: 'B', px: 1, sz: 1, buyer: '0x0', seller: '0x0', fill_time: '2026-12-18 00:00:00.000' }],
      format: 'JSONEachRow',
    });
  } catch {
    chInsertBlocked = true;
  }
  assert.equal(chInsertBlocked, true, 'ClickHouse RO 账号居然允许 INSERT');
  await chRo.close();

  const redis = createRedisClient();
  const redisHealth = await checkRedisHealth(redis);
  assert.equal(redisHealth.status, 'up', 'Redis 未就绪');
  await redis.quit();

  const servicePorts = [
    SERVICE_PORTS.ingest,
    SERVICE_PORTS.account,
    SERVICE_PORTS.whaleRadar,
    SERVICE_PORTS.intel,
    SERVICE_PORTS.decision,
    SERVICE_PORTS.copyEngine,
    SERVICE_PORTS.aiResearch,
  ];
  for (const port of servicePorts) {
    const { status, data } = await httpJson<HealthResponse>(`http://127.0.0.2:${port}/health`);
    assert.equal(status, 200, `端口 ${port} /health 非 200`);
    assert.equal(data.contractVersion, CONTRACT_VERSION, `端口 ${port} contractVersion 不一致`);
  }
  const panelRes = await fetch(`http://127.0.0.2:${SERVICE_PORTS.panel}/`);
  assert.equal(panelRes.status, 200, 'Web Panel 5180 不可访问');
  console.log(`SYS 通过：CH market_fills=${marketFillsCount}，7 微服务 + 5180 全部健康`);

  console.log('\n=== 2. 刷新行情快照与同步排行榜（只读主网数据） ===');
  const intelRefresh = await httpJson<{ count?: number }>(
    `http://127.0.0.2:${SERVICE_PORTS.intel}/v1/snapshots/refresh`,
    { method: 'POST' },
  );
  assert.equal(intelRefresh.status, 200, 'intel /v1/snapshots/refresh 失败');
  const radarSync = await httpJsonWithRetry<{ syncedCount?: number }>(
    `http://127.0.0.2:${SERVICE_PORTS.whaleRadar}/v1/whales/sync-leaderboard`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 20 }),
      signal: AbortSignal.timeout(120_000),
    },
    2,
  );
  assert.equal(radarSync.status, 200, 'whale-radar sync-leaderboard 失败');

  console.log('\n=== 3. ACC 阶段：SIWE 0-MAU 登录 + 按需开通 Privy 多账户 ===');
  const userEoaKey = generatePrivateKey();
  const userEoa = privateKeyToAccount(userEoaKey);

  const nonceRes = await httpJson<{ nonce: string; message: string }>(
    `http://127.0.0.2:${SERVICE_PORTS.account}/v1/auth/siwe/nonce`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: userEoa.address, chainId: 421614 }),
    },
  );
  assert.equal(nonceRes.status, 200, '请求 SIWE nonce 失败');
  const siweSig = await userEoa.signMessage({ message: nonceRes.data.message });
  const verifyRes = await httpJson<SiweVerifyResponse>(
    `http://127.0.0.2:${SERVICE_PORTS.account}/v1/auth/siwe/verify`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        address: userEoa.address,
        chainId: 421614,
        message: nonceRes.data.message,
        signature: siweSig,
      }),
    },
  );
  assert.equal(verifyRes.status, 200, 'SIWE 验签登录失败');
  assert.equal(verifyRes.data.user.privyUserId, null, '纯 SIWE 登录不应触发 Privy 创建用户');
  const jwt = verifyRes.data.accessToken;
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${jwt}`,
  };

  const fundingRes = await httpJson<{ fundingAccount: { id: string; address: `0x${string}`; privyWalletId: string } }>(
    `http://127.0.0.2:${SERVICE_PORTS.account}/v1/accounts/funding`,
    { method: 'POST', headers: authHeaders, body: JSON.stringify({ network: 'testnet' }) },
  );
  assert.equal(fundingRes.status, 200, '按需开通 Privy 资金账户失败');
  const fundingAccount = fundingRes.data.fundingAccount;

  const copyARes = await httpJson<{ copyAccount: { id: string; address: `0x${string}` } }>(
    `http://127.0.0.2:${SERVICE_PORTS.account}/v1/accounts/copy`,
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ network: 'testnet', authorizeAgent: false, approveBuilderFee: false }),
    },
  );
  assert.equal(copyARes.status, 200, '创建跟单账户 A 失败');
  const copyBRes = await httpJson<{ copyAccount: { id: string; address: `0x${string}` } }>(
    `http://127.0.0.2:${SERVICE_PORTS.account}/v1/accounts/copy`,
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ network: 'testnet', authorizeAgent: false, approveBuilderFee: false }),
    },
  );
  assert.equal(copyBRes.status, 200, '创建跟单账户 B 失败');

  const copyA = copyARes.data.copyAccount;
  const copyB = copyBRes.data.copyAccount;
  console.log(
    `Privy 账户已创建 -> Funding: ${maskAddr(fundingAccount.address)}, CopyA: ${maskAddr(copyA.address)}, CopyB: ${maskAddr(copyB.address)}`,
  );

  // HL 测试网 SDK 准备（严禁触碰主网资产）
  const hlTestnet = createHlClients({ network: 'testnet' });
  const hlInfo = new HlInfoReader(hlTestnet.infoClient, hlTestnet.config);
  const masterOperator = new HlExchangeOperator(
    hlTestnet.createExchangeClient(masterAccount),
    hlTestnet.infoClient,
    hlTestnet.metaResolver,
  );
  const builderOperator = new HlExchangeOperator(
    hlTestnet.createExchangeClient(builderAccount),
    hlTestnet.infoClient,
    hlTestnet.metaResolver,
  );

  const getSpotUsdc = async (user: `0x${string}`): Promise<number> => {
    const spot = await hlInfo.getSpotClearinghouseState(user);
    const bal = spot.balances.find((b) => b.coin === 'USDC');
    return bal ? Number(bal.total) : 0;
  };
  const getPerpWithdrawable = async (user: `0x${string}`): Promise<{ accountValue: number; withdrawable: number }> => {
    const state = await hlInfo.getClearinghouseState(user);
    return {
      accountValue: Number(state.marginSummary.accountValue),
      withdrawable: Number(state.withdrawable),
    };
  };

  const masterSpotBefore = await getSpotUsdc(masterAccount.address);
  console.log(`主测试地址 ${maskAddr(masterAccount.address)} 初始测试网 Spot USDC: ${masterSpotBefore.toFixed(6)}`);
  assert(masterSpotBefore >= 200, `测试网主钱包余额不足 200 USDC (${masterSpotBefore})`);

  const subIds: string[] = [];

  try {
    console.log('\n=== 4. 注资 HL 测试网资金账户与 Builder，静默授权 Agent & 0.05% Builder Fee ===');
    const builderPerpBefore = await getPerpWithdrawable(builderAccount.address);
    if (builderPerpBefore.accountValue < 105) {
      const topUpBuilder = Math.ceil(105 - builderPerpBefore.accountValue);
      await masterOperator.transferUsdcCompatible({
        sourceAddress: masterAccount.address,
        destinationAddress: builderAccount.address,
        amount: topUpBuilder,
        preferDestPerp: true,
      });
      await sleep(1200);
    }

    // 向 Privy 资金账户注资 55 USDC（覆盖 CopyA 25 + CopyB 25 + 激活费）
    await masterOperator.transferUsdcCompatible({
      sourceAddress: masterAccount.address,
      destinationAddress: fundingAccount.address,
      amount: 55,
      preferDestPerp: true,
    });
    await sleep(1200);

    // 一键初始化 CopyA & CopyB：划转 25 USDC + 静默 ApproveAgent(30天) + ApproveBuilderFee(0.05%)
    const initARes = await httpJson<{ agent: ApiAgentDto | null; builderFeeApproved: boolean }>(
      `http://127.0.0.2:${SERVICE_PORTS.account}/v1/accounts/copy/${copyA.id}/initialize`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          initialFundUsdc: '25',
          builderAddress: builderAccount.address,
          validDays: 30,
        }),
      },
    );
    assert.equal(initARes.status, 200, `初始化 CopyA 失败: ${JSON.stringify(initARes.data)}`);
    assert(initARes.data.agent && initARes.data.builderFeeApproved, 'CopyA 授权未完成');

    const initBRes = await httpJson<{ agent: ApiAgentDto | null; builderFeeApproved: boolean }>(
      `http://127.0.0.2:${SERVICE_PORTS.account}/v1/accounts/copy/${copyB.id}/initialize`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          initialFundUsdc: '25',
          builderAddress: builderAccount.address,
          validDays: 30,
        }),
      },
    );
    assert.equal(initBRes.status, 200, `初始化 CopyB 失败: ${JSON.stringify(initBRes.data)}`);

    // ACC-04/05 提现显式签名风控断言（无签名 / 错签名 / 直提跟单账户必拒 403）
    const wNoSig = await httpJson(`http://127.0.0.2:${SERVICE_PORTS.account}/v1/transfers/withdraw`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        fromAccountId: fundingAccount.id,
        destinationAddress: masterAccount.address,
        amountUsdc: '5',
        network: 'testnet',
        nonceOrTime: Date.now(),
      }),
    });
    assert.equal(wNoSig.status, 403, '无显式签名提现未返回 403');

    const wBadSig = await httpJson(`http://127.0.0.2:${SERVICE_PORTS.account}/v1/transfers/withdraw`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        fromAccountId: fundingAccount.id,
        destinationAddress: masterAccount.address,
        amountUsdc: '5',
        network: 'testnet',
        explicitUserSignature: '0x' + '11'.repeat(65),
        nonceOrTime: Date.now(),
      }),
    });
    assert.equal(wBadSig.status, 403, '错误显式签名提现未返回 403');

    const wCopyDirect = await httpJson(`http://127.0.0.2:${SERVICE_PORTS.account}/v1/transfers/withdraw`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        fromAccountId: copyA.id,
        destinationAddress: masterAccount.address,
        amountUsdc: '5',
        network: 'testnet',
        explicitUserSignature: '0x' + '11'.repeat(65),
        nonceOrTime: Date.now(),
      }),
    });
    assert.equal(wCopyDirect.status, 403, '跟单账户直提未返回 403');
    console.log('ACC 提现拦截全部通过 (403)');

    console.log('\n=== 5. ENG 阶段：HL 测试网双账户反向开仓 + Builder Fee + 原生止损 + 平仓跳过决策 ===');
    const referralBefore = await hlInfo.getReferral(builderAccount.address);
    const builderRewardsBefore = Number(referralBefore.builderRewards);

    const whaleA = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as `0x${string}`;
    const whaleB = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as `0x${string}`;

    const subARes = await httpJson<{ id: string }>(
      `http://127.0.0.2:${SERVICE_PORTS.copyEngine}/v1/subscriptions`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          userId: verifyRes.data.user.id,
          copyAccountId: copyA.id,
          copyAccountAddress: copyA.address,
          whaleAddress: whaleA,
          network: 'testnet',
          copyMode: 'fixed_amount',
          fixedMarginUsdc: '15',
          maxLeverage: 5,
          stopLossPct: 0.08,
          decisionEnabled: true,
        }),
      },
    );
    assert.equal(subARes.status, 201, `创建订阅 A 失败: ${JSON.stringify(subARes.data)}`);
    subIds.push(subARes.data.id);

    const subBRes = await httpJson<{ id: string }>(
      `http://127.0.0.2:${SERVICE_PORTS.copyEngine}/v1/subscriptions`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          userId: verifyRes.data.user.id,
          copyAccountId: copyB.id,
          copyAccountAddress: copyB.address,
          whaleAddress: whaleB,
          network: 'testnet',
          copyMode: 'fixed_amount',
          fixedMarginUsdc: '15',
          maxLeverage: 5,
          stopLossPct: 0.08,
          decisionEnabled: true,
        }),
      },
    );
    assert.equal(subBRes.status, 201, `创建订阅 B 失败: ${JSON.stringify(subBRes.data)}`);
    subIds.push(subBRes.data.id);

    // 将 whaleA / whaleB 注入 ingest 白名单并推入真实开仓成交信号（主网/测试网参考价取当前测试网 ETH 中间价）
    const mids = await hlInfo.getAllMids();
    const ethMid = Number(mids.ETH ?? '2000');
    const baseTid = Date.now();

    await httpJson(`http://127.0.0.2:${SERVICE_PORTS.ingest}/v1/subscriptions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ whales: [whaleA, whaleB] }),
    });

    const injectOpenA = await httpJson(`http://127.0.0.2:${SERVICE_PORTS.ingest}/v1/internal/inject-fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        whaleAddress: whaleA,
        coin: 'ETH',
        side: 'B',
        px: ethMid.toFixed(2),
        sz: '0.05',
        tid: baseTid + 1,
        network: 'testnet',
      }),
    });
    assert.equal(injectOpenA.status, 200, '注入 whaleA 开多信号失败');

    const injectOpenB = await httpJson(`http://127.0.0.2:${SERVICE_PORTS.ingest}/v1/internal/inject-fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        whaleAddress: whaleB,
        coin: 'ETH',
        side: 'A',
        px: ethMid.toFixed(2),
        sz: '0.05',
        tid: baseTid + 2,
        network: 'testnet',
      }),
    });
    assert.equal(injectOpenB.status, 200, '注入 whaleB 开空信号失败');

    // 等待引擎消费并完成 HL 测试网下单与异步挂止损
    let posAVal = 0;
    let posBVal = 0;
    let ordersA: Awaited<ReturnType<typeof hlInfo.getFrontendOpenOrders>> = [];
    let ordersB: Awaited<ReturnType<typeof hlInfo.getFrontendOpenOrders>> = [];
    for (let i = 0; i < 25; i += 1) {
      await sleep(1_000);
      try {
        const [stA, stB, oA, oB] = await Promise.all([
          hlInfo.getClearinghouseState(copyA.address),
          hlInfo.getClearinghouseState(copyB.address),
          hlInfo.getFrontendOpenOrders(copyA.address),
          hlInfo.getFrontendOpenOrders(copyB.address),
        ]);
        posAVal = Number(stA.assetPositions.find((p) => p.position.coin === 'ETH')?.position.szi ?? '0');
        posBVal = Number(stB.assetPositions.find((p) => p.position.coin === 'ETH')?.position.szi ?? '0');
        ordersA = oA;
        ordersB = oB;
        const hasSlA = ordersA.some((o) => o.isTrigger && o.reduceOnly);
        const hasSlB = ordersB.some((o) => o.isTrigger && o.reduceOnly);
        if (posAVal > 0 && posBVal < 0 && hasSlA && hasSlB) break;
      } catch {
        // 容忍 HL 测试网轮询瞬时抖动，继续等待下一轮
      }
    }
    assert(posAVal > 0, `CopyA 未成功建立 ETH 多头持仓 (szi=${posAVal})`);
    assert(posBVal < 0, `CopyB 未成功建立 ETH 空头持仓 (szi=${posBVal})`);

    const [referralAfterOpen, decisionsBeforeClose] = await Promise.all([
      hlInfo.getReferral(builderAccount.address),
      httpJson<{ total: number }>(`http://127.0.0.2:${SERVICE_PORTS.decision}/v1/decisions?limit=5`),
    ]);
    assert(ordersA.some((o) => o.isTrigger && o.reduceOnly), 'CopyA 缺少原生触发止损单');
    assert(ordersB.some((o) => o.isTrigger && o.reduceOnly), 'CopyB 缺少原生触发止损单');

    const builderRewardsDelta = Number(referralAfterOpen.builderRewards) - builderRewardsBefore;
    assert(builderRewardsDelta > 0, `Builder Fee 未计入 referral.builderRewards (delta=${builderRewardsDelta})`);
    console.log(
      `开仓实测成功 -> CopyA ETH=${posAVal}, CopyB ETH=${posBVal}, BuilderRewards +${builderRewardsDelta.toFixed(6)} USDC`,
    );

    const decisionCountBeforeClose = decisionsBeforeClose.data.total;

    // 注入平仓信号：验证减/平仓跳过决策且精准平净
    await httpJson(`http://127.0.0.2:${SERVICE_PORTS.ingest}/v1/internal/inject-fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        whaleAddress: whaleA,
        coin: 'ETH',
        side: 'A',
        px: ethMid.toFixed(2),
        sz: '0.05',
        tid: baseTid + 3,
        network: 'testnet',
      }),
    });
    await httpJson(`http://127.0.0.2:${SERVICE_PORTS.ingest}/v1/internal/inject-fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        whaleAddress: whaleB,
        coin: 'ETH',
        side: 'B',
        px: ethMid.toFixed(2),
        sz: '0.05',
        tid: baseTid + 4,
        network: 'testnet',
      }),
    });

    for (let i = 0; i < 25; i += 1) {
      await sleep(1_000);
      try {
        const [stA, stB] = await Promise.all([
          hlInfo.getClearinghouseState(copyA.address),
          hlInfo.getClearinghouseState(copyB.address),
        ]);
        posAVal = Number(stA.assetPositions.find((p) => p.position.coin === 'ETH')?.position.szi ?? '0');
        posBVal = Number(stB.assetPositions.find((p) => p.position.coin === 'ETH')?.position.szi ?? '0');
        if (posAVal === 0 && posBVal === 0) break;
      } catch {
        // 容忍 HL 测试网轮询瞬时抖动
      }
    }
    assert.equal(posAVal, 0, `CopyA 平仓后仍有残余持仓 (${posAVal})`);
    assert.equal(posBVal, 0, `CopyB 平仓后仍有残余持仓 (${posBVal})`);

    const decisionsAfterClose = await httpJson<{ total: number }>(
      `http://127.0.0.2:${SERVICE_PORTS.decision}/v1/decisions?limit=5`,
    );
    assert.equal(
      decisionsAfterClose.data.total,
      decisionCountBeforeClose,
      '平仓操作居然触发了 decision-service 调用',
    );
    console.log('平仓跳过决策 + 持仓归零验证通过！');

    console.log('\n=== 6. AIR 阶段：AI 历史回测 + 提案审批 + 模型回滚 + 测试网历史信号回放 ===');
    const researchRes = await httpJson<{
      run: { id: string; status: string; totalWhalesEvaluated: number };
      proposal?: { id: string; targetModelVersion: string } | null;
    }>(`http://127.0.0.2:${SERVICE_PORTS.aiResearch}/v1/research/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'E2E-Research-Run', lookbackDays: 7, candidateLimit: 20 }),
      signal: AbortSignal.timeout(180_000),
    });
    assert(
      researchRes.status === 200 || researchRes.status === 201,
      `AI 研究回测失败 (status=${researchRes.status}): ${JSON.stringify(researchRes.data)}`,
    );
    assert(researchRes.data.run.totalWhalesEvaluated > 0, '历史回测鲸鱼数为 0');

    if (researchRes.data.proposal?.id) {
      const approveRes = await httpJson(
        `http://127.0.0.2:${SERVICE_PORTS.aiResearch}/v1/proposals/${researchRes.data.proposal.id}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operator: 'e2e-operator', comment: 'E2E 审批验证' }),
        },
      );
      assert.equal(approveRes.status, 200, '审批 AI 提案失败');

      const rollbackRes = await httpJson(
        `http://127.0.0.2:${SERVICE_PORTS.whaleRadar}/v1/models/v0.0.2-baseline/rollback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operator: 'e2e-operator', reason: 'E2E 回滚验证' }),
        },
      );
      assert.equal(rollbackRes.status, 200, '模型一键回滚失败');
    }

    const replayRes = await httpJson<{
      replay: { status: string; totalSignals: number; matchedActions: number };
    }>(
      `http://127.0.0.2:${SERVICE_PORTS.aiResearch}/v1/research/replay-testnet`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'E2E-Testnet-Replay', network: 'testnet', dryRun: true }),
        signal: AbortSignal.timeout(120_000),
      },
    );
    assert(
      replayRes.status === 200 || replayRes.status === 201,
      `测试网历史回放失败 (status=${replayRes.status}): ${JSON.stringify(replayRes.data)}`,
    );
    assert.equal(replayRes.data.replay.status, 'completed', '测试网历史回放未完成');
    console.log(
      `AI 研究中心全链路通过 -> 回测鲸鱼=${researchRes.data.run.totalWhalesEvaluated}, 回放信号=${replayRes.data.replay.totalSignals}, 匹配动作=${replayRes.data.replay.matchedActions}`,
    );
  } finally {
    console.log('\n=== 7. 回收所有测试网剩余 USDC 回主测试地址并核对残余归零 ===');
    // 1) 停止活跃订阅（确保清仓撤单）
    for (const sid of subIds) {
      await httpJson(`http://127.0.0.2:${SERVICE_PORTS.copyEngine}/v1/subscriptions/${sid}/stop`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      }).catch(() => undefined);
    }

    // 2) 通过 account-service 把 CopyA 与 CopyB 资金划回 FundingAccount
    for (const copyAcc of [copyA, copyB]) {
      const p = await getPerpWithdrawable(copyAcc.address).catch(() => ({ accountValue: 0, withdrawable: 0 }));
      if (p.withdrawable > 0.05) {
        const amt = (Math.floor(p.withdrawable * 1_000_000) / 1_000_000).toFixed(6);
        await httpJson(`http://127.0.0.2:${SERVICE_PORTS.account}/v1/transfers/internal`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            fromAccountId: copyAcc.id,
            toAccountId: fundingAccount.id,
            amountUsdc: amt,
            network: 'testnet',
          }),
        }).catch(() => undefined);
        await sleep(800);
      }
    }

    // 3) 使用 Privy Key Quorum 将 FundingAccount 剩余测试资金通过 HL 内部 sendAsset 转回主测试地址
    const privyAppId = getOptionalEnv('PRIVY_APP_ID') ?? getOptionalEnv('privy_app_id');
    const privyAppSecret = getOptionalEnv('PRIVY_APP_SECRET') ?? getOptionalEnv('privy_app_secret');
    if (privyAppId && privyAppSecret && fs.existsSync(PRIVY_AUTH_KEY_FILE)) {
      const authData = JSON.parse(fs.readFileSync(PRIVY_AUTH_KEY_FILE, 'utf8')) as { privateKey: string };
      const privy = new PrivyClient({ appId: privyAppId, appSecret: privyAppSecret });
      const fundingSigner: AbstractViemLocalAccount = {
        address: getAddress(fundingAccount.address),
        signTypedData: async (viemParams) => {
          const signed = await privy.wallets().ethereum().signTypedData(fundingAccount.privyWalletId, {
            params: { typed_data: buildPrivyTypedData(viemParams) as never },
            authorization_context: { authorization_private_keys: [authData.privateKey] },
          });
          return signed.signature as Hex;
        },
      };
      const fundingExchange = new ExchangeClient({ transport: hlTestnet.transport, wallet: fundingSigner });
      const fundingOp = new HlExchangeOperator(fundingExchange, hlTestnet.infoClient, hlTestnet.metaResolver);
      const fundPerp = await getPerpWithdrawable(fundingAccount.address);
      if (fundPerp.withdrawable > 0.05) {
        await fundingOp.transferUsdcCompatible({
          sourceAddress: fundingAccount.address,
          destinationAddress: masterAccount.address,
          amount: fundPerp.withdrawable,
          preferSourcePerp: true,
        });
        await sleep(800);
      }
    }

    // 4) Builder 剩余资金转回主测试地址
    const builderPerp = await getPerpWithdrawable(builderAccount.address);
    if (builderPerp.withdrawable > 0.05) {
      await builderOperator.transferUsdcCompatible({
        sourceAddress: builderAccount.address,
        destinationAddress: masterAccount.address,
        amount: builderPerp.withdrawable,
        preferSourcePerp: true,
      });
      await sleep(800);
    }

    const [masterSpotAfter, finalA, finalB, finalFund, finalBuilder, summary] = await Promise.all([
      getSpotUsdc(masterAccount.address),
      getPerpWithdrawable(copyA.address),
      getPerpWithdrawable(copyB.address),
      getPerpWithdrawable(fundingAccount.address),
      getPerpWithdrawable(builderAccount.address),
      httpJson<AccountSummaryResponse>(`http://127.0.0.2:${SERVICE_PORTS.account}/v1/accounts?network=testnet`, {
        headers: authHeaders,
      }),
    ]);

    console.log(
      `资金回收完成 -> 主地址 Spot: ${masterSpotBefore.toFixed(6)} -> ${masterSpotAfter.toFixed(6)} (净差 ${(masterSpotAfter - masterSpotBefore).toFixed(6)} USDC)`,
    );
    console.log(
      `临时账户残余 Perp -> Funding: ${finalFund.accountValue.toFixed(6)}, CopyA: ${finalA.accountValue.toFixed(6)}, CopyB: ${finalB.accountValue.toFixed(6)}, Builder: ${finalBuilder.accountValue.toFixed(6)} | 账户数=${summary.data.copyAccounts.length}`,
    );
  }
}

main().catch((err) => {
  console.error('[test:e2e] 验收失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
