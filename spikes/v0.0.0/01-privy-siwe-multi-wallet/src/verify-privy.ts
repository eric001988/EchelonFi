import { APIError, NotFoundError, PrivyClient, generateP256KeyPair, type Wallet } from '@privy-io/node';
import { getAddress } from 'viem';
import { loadPrivyCredentials, maskValue } from './config.js';
import { runStageASiweAndJwt } from './siwe-jwt.js';
import {
  buildApproveAgentPrivyTypedData,
  buildApproveBuilderFeePrivyTypedData,
  buildWithdrawPrivyTypedData,
  HL_APPROVE_AGENT_TYPES,
  HL_EIP712_DOMAIN_TYPE,
  HL_WITHDRAW_TYPES,
  verifyHlTypedDataSignature,
} from './hl-eip712.js';

interface FormattedApiError {
  status: number | string;
  name: string;
  body: unknown;
  message: string;
}

function formatPrivyError(err: unknown): FormattedApiError {
  if (err instanceof APIError) {
    return {
      status: err.status ?? 'unknown',
      name: err.name,
      body: err.error ?? null,
      message: err.message,
    };
  }
  if (err instanceof Error) {
    return {
      status: 'non-http',
      name: err.name,
      body: null,
      message: err.message,
    };
  }
  return {
    status: 'unknown',
    name: 'UnknownError',
    body: null,
    message: String(err),
  };
}

async function listAllUserEthWallets(privy: PrivyClient, userId: string): Promise<Wallet[]> {
  const wallets: Wallet[] = [];
  for await (const w of privy.wallets().list({ user_id: userId, chain_type: 'ethereum' })) {
    wallets.push(w);
  }
  return wallets;
}

async function main(): Promise<void> {
  console.log('====================================================================');
  console.log('Spike 1: SIWE + Privy Custom Auth 多地址创建 + HL EIP-712 静默签实测');
  console.log('====================================================================\n');

  // ------------------------------------------------------------------
  // 阶段 A：纯自建 SIWE + RS256 自定义 JWT + 本地 JWKS（零 Privy 调用）
  // ------------------------------------------------------------------
  const customUserId = 'echelon-spike1-siwe-demo-user-01';
  console.log('--- [阶段 A] 纯自建 SIWE 验签 & 本地 RS256 JWT / JWKS（零 Privy 触发）---');
  const stageA = await runStageASiweAndJwt({ jwtSubject: customUserId });
  console.log('外部 EOA 地址 (BSC chainId=56):', stageA.eoaAddress);
  console.log('SIWE 验签结果 (viem):', stageA.siweVerified);
  console.log('JWT 密钥来源:', stageA.keySource);
  console.log('自定义 JWT Subject:', stageA.jwtSubject);
  console.log('自定义 JWT Issuer / Audience:', `${stageA.jwtIssuer} / ${stageA.jwtAudience}`);
  console.log('JWKS 公钥结构 (kid / alg / kty):', {
    keysCount: stageA.jwks.keys.length,
    kid: stageA.jwks.keys[0]?.kid,
    alg: stageA.jwks.keys[0]?.alg,
    kty: stageA.jwks.keys[0]?.kty,
  });
  console.log('本地 /.well-known/jwks.json 拉取验签结果 (jose):', stageA.localJwksVerified);
  console.log('此阶段是否调用 Privy API:', stageA.privyApiCalled, '(0 MAU 触发)\n');

  // ------------------------------------------------------------------
  // 阶段 B：Privy App 配置探测、Custom Auth 用户与多钱包创建/派生及稳定性验证
  // ------------------------------------------------------------------
  console.log('--- [阶段 B] Privy Server API：App 配置 + custom_auth 用户 + 多钱包创建 ---');
  const creds = loadPrivyCredentials();
  console.log('Privy App ID:', creds.appId);
  console.log('Privy App Secret:', maskValue(creds.appSecret), '(已从 env 安全加载，禁止明文输出)');

  const privy = new PrivyClient({
    appId: creds.appId,
    appSecret: creds.appSecret,
  });

  // B1. 查询 App 配置
  const appSettings = await privy.apps().getSettings();
  console.log('App 配置查询成功:', {
    id: appSettings.id,
    name: appSettings.name,
    custom_jwt_auth: appSettings.custom_jwt_auth,
    wallet_auth: appSettings.wallet_auth,
    external_wallets_for_signup_enabled: appSettings.external_wallets_for_signup_enabled,
    max_linked_wallets_per_user: appSettings.max_linked_wallets_per_user,
    embedded_wallet_config: appSettings.embedded_wallet_config,
    has_verification_key: Boolean(appSettings.verification_key),
  });

  // B2. 查询或创建绑定 custom_auth 的用户（使用固定幂等 ID 以验证重复查询稳定性）
  let user;
  let userCreatedNow = false;
  try {
    user = await privy.users().getByCustomAuthID({ custom_user_id: customUserId });
    console.log('复用已存在的 custom_auth 用户:', { userId: user.id, customUserId });
  } catch (err) {
    if (err instanceof NotFoundError) {
      user = await privy.users().create({
        linked_accounts: [{ type: 'custom_auth', custom_user_id: customUserId }],
      });
      userCreatedNow = true;
      console.log('新建 custom_auth 用户成功:', { userId: user.id, customUserId });
    } else {
      throw err;
    }
  }
  console.log('用户详情 (created_at / linked_accounts):', {
    id: user.id,
    created_at: user.created_at,
    newlyCreated: userCreatedNow,
    linked_accounts: user.linked_accounts.map((acc) => ({
      type: acc.type,
      ...('custom_user_id' in acc ? { custom_user_id: acc.custom_user_id } : {}),
      ...('address' in acc ? { address: acc.address } : {}),
    })),
  });

  // B3. 检查已有钱包并按需补足到至少 3 个以太坊嵌入式钱包（同时测试直接创建与 derivation 派生）
  const existingWallets = await listAllUserEthWallets(privy, user.id);
  console.log('当前用户已有以太坊钱包数量:', existingWallets.length);

  if (existingWallets.length === 0) {
    const w1 = await privy.wallets().create({
      chain_type: 'ethereum',
      owner: { user_id: user.id },
      display_name: 'echelon-funding-wallet',
    });
    console.log('创建第 1 个嵌入式钱包 (资金账户):', { id: w1.id, address: w1.address });
    existingWallets.push(w1);
  }

  // 测试：继续创建第 2、第 3 个嵌入式钱包（尝试普通 owner 创建，以及尝试从第 1 个钱包 derivation 派生）
  if (existingWallets.length < 2) {
    const w2 = await privy.wallets().create({
      chain_type: 'ethereum',
      owner: { user_id: user.id },
      display_name: 'echelon-copy-wallet-a',
    });
    console.log('创建第 2 个嵌入式钱包 (跟单账户 A, owner.user_id):', { id: w2.id, address: w2.address });
    existingWallets.push(w2);
  }

  if (existingWallets.length < 3) {
    const rootWallet = existingWallets[0]!;
    try {
      const w3Derived = await privy.wallets().create({
        chain_type: 'ethereum',
        owner: { user_id: user.id },
        derivation: { wallet_id: rootWallet.id },
        display_name: 'echelon-copy-wallet-b-derived',
      });
      console.log('通过 derivation 从第 1 个钱包派生第 3 个钱包成功 (跟单账户 B):', {
        id: w3Derived.id,
        address: w3Derived.address,
        rootWalletId: rootWallet.id,
      });
      existingWallets.push(w3Derived);
    } catch (deriveErr) {
      const formatted = formatPrivyError(deriveErr);
      console.log('derivation 派生钱包返回（回退到普通 owner.user_id 创建）:', formatted);
      const w3 = await privy.wallets().create({
        chain_type: 'ethereum',
        owner: { user_id: user.id },
        display_name: 'echelon-copy-wallet-b',
      });
      console.log('创建第 3 个嵌入式钱包 (跟单账户 B, owner.user_id):', { id: w3.id, address: w3.address });
      existingWallets.push(w3);
    }
  }

  // B4. 重复查询稳定性校验（连续查询两次，对比用户 ID 与钱包地址列表一致性）
  const userCheck1 = await privy.users().getByCustomAuthID({ custom_user_id: customUserId });
  const walletsCheck1 = await listAllUserEthWallets(privy, userCheck1.id);
  const userCheck2 = await privy.users().getByCustomAuthID({ custom_user_id: customUserId });
  const walletsCheck2 = await listAllUserEthWallets(privy, userCheck2.id);

  const addrSet1 = walletsCheck1.map((w) => getAddress(w.address));
  const addrSet2 = walletsCheck2.map((w) => getAddress(w.address));
  const uniqueAddrs = new Set(addrSet1);
  const isStable =
    userCheck1.id === userCheck2.id &&
    addrSet1.length === addrSet2.length &&
    addrSet1.every((addr, idx) => addr === addrSet2[idx]);

  console.log('多地址稳定性检查:', {
    userId: userCheck1.id,
    totalEthWallets: addrSet1.length,
    uniqueAddressesCount: uniqueAddrs.size,
    repeatedQueryConsistent: isStable,
    wallets: walletsCheck1.map((w) => ({
      id: w.id,
      address: w.address,
      owner_id: w.owner_id,
      policy_ids: w.policy_ids,
    })),
  });
  console.log();

  // ------------------------------------------------------------------
  // 阶段 C：实测 HL EIP-712 静默签名路径 & Policies API 探查
  // ------------------------------------------------------------------
  console.log('--- [阶段 C] HL EIP-712 静默签名机制实测 & Policies API 探查 ---');
  const userWallet1 = walletsCheck1[0]!;
  const nonce = Date.now();
  const sampleAgentAddress = getAddress(walletsCheck1[1]?.address ?? userWallet1.address);
  const approveAgentPayload = buildApproveAgentPrivyTypedData(sampleAgentAddress, nonce, 'echelon_v0');
  const approveBuilderPayload = buildApproveBuilderFeePrivyTypedData(
    '0x000000000000000000000000000000000000dEaD',
    nonce + 1,
    '0.05%',
  );
  const withdrawPayload = buildWithdrawPrivyTypedData(
    stageA.eoaAddress,
    '10.0',
    nonce + 2,
  );

  // C1. 对 user-owned 钱包不带 authorization_context 直接服务端签名
  console.log('C1) 尝试对 owner=user_id 钱包无 authorization_context 静默签 HL ApproveAgent...');
  try {
    const res = await privy.wallets().ethereum().signTypedData(userWallet1.id, {
      params: { typed_data: approveAgentPayload },
    });
    console.log('C1 意外成功:', res);
  } catch (err) {
    console.log('C1 实测拒绝详情:', formatPrivyError(err));
  }

  // C2. 对 user-owned 钱包携带阶段 A 自建 Custom JWT 尝试静默签名
  console.log('C2) 尝试对 owner=user_id 钱包携带阶段 A 自建 Custom JWT 签名...');
  try {
    const res = await privy.wallets().ethereum().signTypedData(userWallet1.id, {
      params: { typed_data: approveAgentPayload },
      authorization_context: { user_jwts: [stageA.customJwt] },
    });
    const verifiedC2 = await verifyHlTypedDataSignature({
      expectedAddress: userWallet1.address,
      typedData: approveAgentPayload,
      signature: res.signature,
    });
    console.log('C2 签名及验签成功:', {
      walletAddress: userWallet1.address,
      recoveredAddress: verifiedC2.recoveredAddress,
      matched: verifiedC2.matched,
      signaturePrefix: `${res.signature.slice(0, 14)}...`,
    });
  } catch (err) {
    console.log('C2 实测报错详情:', formatPrivyError(err));
  }

  // C3. 实测 P-256 Authorization Key + Key Quorum 服务端静默签名机制
  console.log('C3) 实测 P-256 Authorization Key (服务端托管签名者) 对 HL EIP-712 静默签名...');
  const p256KeyPair = await generateP256KeyPair();
  console.log('已生成临时 P-256 Authorization Key Pair (仅保留公钥指纹):', maskValue(p256KeyPair.publicKey, 8, 8));

  // C3-1: 测试创建 Key Quorum，并尝试创建带 additional_signers 的 user-owned 钱包
  let keyQuorumId: string | null = null;
  try {
    const kq = await privy.keyQuorums().create({
      display_name: 'echelon-spike1-server-signer',
      public_keys: [p256KeyPair.publicKey],
      authorization_threshold: 1,
    });
    keyQuorumId = kq.id;
    console.log('创建 Key Quorum 成功:', { id: kq.id, threshold: kq.authorization_threshold });

    try {
      const userWalletWithAdditionalSigner = await privy.wallets().create({
        chain_type: 'ethereum',
        owner: { user_id: user.id },
        additional_signers: [{ signer_id: kq.id }],
        display_name: 'echelon-user-wallet-with-server-signer',
      });
      console.log('创建带 additional_signers 的用户钱包结果:', {
        id: userWalletWithAdditionalSigner.id,
        address: userWalletWithAdditionalSigner.address,
        additional_signers: userWalletWithAdditionalSigner.additional_signers,
      });

      const sigRes = await privy.wallets().ethereum().signTypedData(userWalletWithAdditionalSigner.id, {
        params: { typed_data: approveAgentPayload },
        authorization_context: { authorization_private_keys: [p256KeyPair.privateKey] },
      });
      const verified = await verifyHlTypedDataSignature({
        expectedAddress: userWalletWithAdditionalSigner.address,
        typedData: approveAgentPayload,
        signature: sigRes.signature,
      });
      console.log('C3-1 用户钱包 + additional_signers 静默签 HL ApproveAgent 成功:', {
        walletAddress: userWalletWithAdditionalSigner.address,
        recoveredAddress: verified.recoveredAddress,
        matched: verified.matched,
        signaturePrefix: `${sigRes.signature.slice(0, 14)}...`,
      });
    } catch (addSignerErr) {
      console.log('C3-1 用户钱包附加 additional_signers 或签名实测报错:', formatPrivyError(addSignerErr));
    }
  } catch (kqErr) {
    console.log('创建 Key Quorum 报错:', formatPrivyError(kqErr));
  }

  // C3-2: 测试 P-256 Authorization Key 直接作为钱包 owner（服务端静默签名标准模式）
  const serverOwnedWallet = await privy.wallets().create({
    chain_type: 'ethereum',
    owner: { public_key: p256KeyPair.publicKey },
    display_name: 'echelon-spike1-server-owned-signer-test',
  });
  console.log('创建 P-256 owner 测试钱包成功:', {
    id: serverOwnedWallet.id,
    address: serverOwnedWallet.address,
    owner_id: serverOwnedWallet.owner_id,
  });

  const serverSigAgent = await privy.wallets().ethereum().signTypedData(serverOwnedWallet.id, {
    params: { typed_data: approveAgentPayload },
    authorization_context: { authorization_private_keys: [p256KeyPair.privateKey] },
  });
  const verifiedAgent = await verifyHlTypedDataSignature({
    expectedAddress: serverOwnedWallet.address,
    typedData: approveAgentPayload,
    signature: serverSigAgent.signature,
  });
  console.log('C3-2 服务端静默签 HL ApproveAgent 验签结果:', {
    walletAddress: serverOwnedWallet.address,
    recoveredAddress: verifiedAgent.recoveredAddress,
    matched: verifiedAgent.matched,
  });

  const serverSigBuilder = await privy.wallets().ethereum().signTypedData(serverOwnedWallet.id, {
    params: { typed_data: approveBuilderPayload },
    authorization_context: { authorization_private_keys: [p256KeyPair.privateKey] },
  });
  const verifiedBuilder = await verifyHlTypedDataSignature({
    expectedAddress: serverOwnedWallet.address,
    typedData: approveBuilderPayload,
    signature: serverSigBuilder.signature,
  });
  console.log('C3-2 服务端静默签 HL ApproveBuilderFee 验签结果:', {
    walletAddress: serverOwnedWallet.address,
    recoveredAddress: verifiedBuilder.recoveredAddress,
    matched: verifiedBuilder.matched,
  });

  // ------------------------------------------------------------------
  // 阶段 D：探查 Privy Policies API（按 EIP-712 primaryType / 字段配置白名单拦截）
  // ------------------------------------------------------------------
  console.log('\n--- [阶段 D] Privy Policies API 探查（eth_signTypedData_v4 EIP-712 白名单/拦截）---');
  const existingPolicies: string[] = [];
  for await (const p of privy.policies().list()) {
    existingPolicies.push(`${p.id}:${p.name}`);
  }
  console.log('当前 App 已有策略数:', existingPolicies.length, existingPolicies.slice(0, 5));

  let createdPolicyId: string | null = null;
  try {
    const policy = await privy.policies().create({
      version: '1.0',
      name: 'echelon-spike1-hl-eip712-whitelist',
      chain_type: 'ethereum',
      owner: { public_key: p256KeyPair.publicKey },
      rules: [
        {
          name: 'Allow HL ApproveAgent on Testnet',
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
              operator: 'eq',
              value: 'Testnet',
              typed_data: {
                primary_type: 'HyperliquidTransaction:ApproveAgent',
                types: {
                  EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
                  'HyperliquidTransaction:ApproveAgent': [
                    ...HL_APPROVE_AGENT_TYPES['HyperliquidTransaction:ApproveAgent'],
                  ],
                },
              },
            },
          ],
        },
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
                  'HyperliquidTransaction:Withdraw': [
                    ...HL_WITHDRAW_TYPES['HyperliquidTransaction:Withdraw'],
                  ],
                },
              },
            },
          ],
        },
      ],
    });
    createdPolicyId = policy.id;
    console.log('创建 EIP-712 Policy 成功:', {
      id: policy.id,
      name: policy.name,
      rulesCount: policy.rules.length,
    });

    // 创建一个绑定该 Policy 的钱包进行实测
    const policyWallet = await privy.wallets().create({
      chain_type: 'ethereum',
      owner: { public_key: p256KeyPair.publicKey },
      policy_ids: [policy.id],
      display_name: 'echelon-spike1-policy-enforced-wallet',
    });
    console.log('创建绑定 Policy 的测试钱包成功:', {
      id: policyWallet.id,
      address: policyWallet.address,
      policy_ids: policyWallet.policy_ids,
    });

    // 测试 1：ApproveAgent（应放行）
    try {
      const allowedSig = await privy.wallets().ethereum().signTypedData(policyWallet.id, {
        params: { typed_data: approveAgentPayload },
        authorization_context: { authorization_private_keys: [p256KeyPair.privateKey] },
      });
      const verifiedAllowed = await verifyHlTypedDataSignature({
        expectedAddress: policyWallet.address,
        typedData: approveAgentPayload,
        signature: allowedSig.signature,
      });
      console.log('Policy 测试 1 (HL ApproveAgent 应放行): 成功', {
        matched: verifiedAllowed.matched,
      });
    } catch (err) {
      console.log('Policy 测试 1 (HL ApproveAgent 应放行) 失败:', formatPrivyError(err));
    }

    // 测试 2：Withdraw（应被 DENY 规则拦截）
    try {
      const deniedSig = await privy.wallets().ethereum().signTypedData(policyWallet.id, {
        params: { typed_data: withdrawPayload },
        authorization_context: { authorization_private_keys: [p256KeyPair.privateKey] },
      });
      console.log('Policy 测试 2 (HL Withdraw 应拦截) 意外放行:', deniedSig);
    } catch (err) {
      console.log('Policy 测试 2 (HL Withdraw 应拦截) 成功拦截:', formatPrivyError(err));
    }

    // 测试 3：ApproveBuilderFee（不在 ALLOW 也不在 DENY，验证默认策略行为）
    try {
      const unmatchedSig = await privy.wallets().ethereum().signTypedData(policyWallet.id, {
        params: { typed_data: approveBuilderPayload },
        authorization_context: { authorization_private_keys: [p256KeyPair.privateKey] },
      });
      console.log('Policy 测试 3 (未匹配规则的 ApproveBuilderFee 行为): 放行', {
        signaturePrefix: `${unmatchedSig.signature.slice(0, 14)}...`,
      });
    } catch (err) {
      console.log('Policy 测试 3 (未匹配规则的 ApproveBuilderFee 行为): 拦截', formatPrivyError(err));
    }
  } catch (policyErr) {
    console.log('Policies API 实测报错:', formatPrivyError(policyErr));
  } finally {
    if (createdPolicyId) {
      try {
        await privy.policies().delete(createdPolicyId, {
          authorization_context: { authorization_private_keys: [p256KeyPair.privateKey] },
        });
        console.log('已清理临时测试 Policy:', createdPolicyId);
      } catch (cleanupErr) {
        console.log('清理临时 Policy 失败（可忽略）:', formatPrivyError(cleanupErr));
      }
    }
    if (keyQuorumId) {
      try {
        await privy.keyQuorums()._delete(keyQuorumId);
        console.log('已清理临时测试 Key Quorum:', keyQuorumId);
      } catch {
        // Key quorum 被钱包引用时可能无法删除，忽略即可
      }
    }
  }

  console.log('\n====================================================================');
  console.log('Spike 1 实测脚本执行完毕');
  console.log('====================================================================');
}

main().catch((err) => {
  console.error('Spike 1 未捕获异常:', formatPrivyError(err));
  process.exitCode = 1;
});
