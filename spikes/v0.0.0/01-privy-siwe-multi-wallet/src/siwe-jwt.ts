import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyMessage } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  createSiweMessage,
  generateSiweNonce,
  parseSiweMessage,
  validateSiweMessage,
} from 'viem/siwe';
import {
  createRemoteJWKSet,
  exportJWK,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
  type JWK,
} from 'jose';

export interface StageAResult {
  eoaAddress: `0x${string}`;
  chainId: number;
  siweVerified: boolean;
  keySource: 'persisted-pem' | 'ephemeral';
  jwtKid: string;
  jwtIssuer: string;
  jwtAudience: string;
  jwtSubject: string;
  customJwt: string;
  jwks: { keys: JWK[] };
  localJwksVerified: boolean;
  privyApiCalled: false;
}

export interface StageAOptions {
  jwtSubject?: string;
}

/**
 * 阶段 A：纯自建 SIWE 验签 + 本地 RS256 JWT 签发 + JWKS 公钥服务闭环验证。
 * 全程不调用 Privy 任何接口，确保登录本身触发 0 MAU。
 */
export async function runStageASiweAndJwt(options?: StageAOptions): Promise<StageAResult> {
  // 1. 模拟外部 EOA（例如用户在 MetaMask 连接到 BSC 主网 chainId=56）
  // 注意：临时测试私钥仅保存在局部变量内存中用于模拟前端签名，严禁打印到任何输出
  const eoaPrivateKey = generatePrivateKey();
  const eoaAccount = privateKeyToAccount(eoaPrivateKey);
  const chainId = 56; // BSC Mainnet，也可为 ETH (1) 等任意 EVM 链
  const domain = 'app.echelonfi.local';
  const uri = 'https://app.echelonfi.local';
  const nonce = generateSiweNonce();
  const issuedAt = new Date();

  const siweMessage = createSiweMessage({
    address: eoaAccount.address,
    chainId,
    domain,
    nonce,
    uri,
    version: '1',
    statement: 'Sign in to EchelonFi (Spike 1 zero-MAU SIWE verification)',
    issuedAt,
  });

  const siweSignature = await eoaAccount.signMessage({ message: siweMessage });

  // 2. 本地后端使用 viem 验证 SIWE 消息格式与签名（不调用 Privy）
  const parsed = parseSiweMessage(siweMessage);
  const fieldsValid = validateSiweMessage({
    message: parsed,
    address: eoaAccount.address,
    domain,
    nonce,
  });
  const sigValid = await verifyMessage({
    address: eoaAccount.address,
    message: siweMessage,
    signature: siweSignature,
  });
  const siweVerified = fieldsValid && sigValid;

  if (!siweVerified) {
    throw new Error('阶段 A 失败：本地 SIWE 消息或签名校验未通过');
  }

  // 3. 加载持久化 RS256 测试密钥对（若不存在则回退为临时生成）并构造标准 JWKS JSON 结构
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const privPemPath = resolve(projectRoot, '.tmp-jwt-private.pem');
  const pubPemPath = resolve(projectRoot, '.tmp-jwt-public.pem');

  let publicKey: CryptoKey;
  let privateKey: CryptoKey;
  let keySource: 'persisted-pem' | 'ephemeral';

  if (existsSync(privPemPath) && existsSync(pubPemPath)) {
    const privPem = readFileSync(privPemPath, 'utf8');
    const pubPem = readFileSync(pubPemPath, 'utf8');
    privateKey = await importPKCS8(privPem, 'RS256');
    publicKey = await importSPKI(pubPem, 'RS256');
    keySource = 'persisted-pem';
  } else {
    const generated = await generateKeyPair('RS256', {
      modulusLength: 2048,
    });
    publicKey = generated.publicKey;
    privateKey = generated.privateKey;
    keySource = 'ephemeral';
  }

  const jwtKid = 'echelon-spike1-rs256-key-1';
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = jwtKid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  const jwks: { keys: JWK[] } = { keys: [publicJwk] };

  // 4. 签发自定义 RS256 JWT（传给 Privy Custom Auth）
  const jwtIssuer = 'https://auth.echelonfi.local';
  const jwtAudience = 'echelonfi-app';
  const jwtSubject = options?.jwtSubject ?? `echelon:siwe:${eoaAccount.address.toLowerCase()}`;

  const customJwt = await new SignJWT({
    wallet_address: eoaAccount.address,
    chain_id: chainId,
    auth_method: 'siwe',
  })
    .setProtectedHeader({ alg: 'RS256', kid: jwtKid, typ: 'JWT' })
    .setIssuer(jwtIssuer)
    .setAudience(jwtAudience)
    .setSubject(jwtSubject)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey);

  // 5. 启动临时本地 HTTP 服务暴露 /.well-known/jwks.json，验证 Remote JWKS 拉取与 JWT 验签
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/.well-known/jwks.json' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(jwks));
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  let localJwksVerified = false;
  try {
    const addr = server.address() as AddressInfo | null;
    if (!addr) {
      throw new Error('无法获取临时 JWKS HTTP 服务监听端口');
    }
    const jwksUrl = new URL(`http://127.0.0.1:${addr.port}/.well-known/jwks.json`);
    const remoteJwks = createRemoteJWKSet(jwksUrl);
    const verified = await jwtVerify(customJwt, remoteJwks, {
      issuer: jwtIssuer,
      audience: jwtAudience,
    });
    localJwksVerified = verified.payload.sub === jwtSubject;
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  if (!localJwksVerified) {
    throw new Error('阶段 A 失败：通过本地 /.well-known/jwks.json 验签 JWT 失败');
  }

  return {
    eoaAddress: eoaAccount.address,
    chainId,
    siweVerified,
    keySource,
    jwtKid,
    jwtIssuer,
    jwtAudience,
    jwtSubject,
    customJwt,
    jwks,
    localJwksVerified,
    privyApiCalled: false,
  };
}
