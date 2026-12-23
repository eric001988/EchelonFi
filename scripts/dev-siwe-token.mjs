#!/usr/bin/env node
/**
 * 本地开发专用：使用 .env 中的 DEV_WALLET_PRIVATE_KEY 走真实 SIWE 流程签发短 TTL JWT。
 * 绝不打印私钥原文，仅输出脱敏地址、过期时间与令牌供本地 dev 内存态粘贴使用。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function readEnvValue(key) {
  if (process.env[key]?.trim()) return process.env[key].trim();
  for (const filename of [".env.secrets", ".env"]) {
    try {
      const raw = readFileSync(path.join(REPO_ROOT, filename), "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (trimmed.startsWith(`${key}=`)) {
          return trimmed.slice(key.length + 1).trim().replace(/^["']|["']$/g, "");
        }
      }
    } catch {
      // 忽略缺失文件
    }
  }
  return "";
}

async function postJson(url, body) {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${text}`);
  }
  return JSON.parse(text);
}

const rawPk = readEnvValue("DEV_WALLET_PRIVATE_KEY");
const pk = rawPk.startsWith("0x") || rawPk.startsWith("0X") ? rawPk : `0x${rawPk}`;
if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) {
  console.error("错误：未在 .env 中检测到有效的 DEV_WALLET_PRIVATE_KEY");
  process.exit(1);
}

const gatewayUrl = (readEnvValue("VITE_GATEWAY_URL") || "http://127.0.0.1:4200").replace(/\/$/, "");
const { createRequire } = await import("node:module");
const requireFromFrontend = createRequire(path.join(REPO_ROOT, "frontend/package.json"));
const { privateKeyToAccount } = requireFromFrontend("viem/accounts");
const account = privateKeyToAccount(pk);

const nonceResp = await postJson(`${gatewayUrl}/echelon.public.AuthService/IssueSiweNonce`, {
  walletAddress: account.address,
  domain: process.env.DEV_SIWE_DOMAIN || "127.0.0.1:5280",
  chainId: 421614,
});
const message = nonceResp.message ?? nonceResp.siweMessage;
if (!message) {
  throw new Error(`IssueSiweNonce 未返回 message: ${JSON.stringify(nonceResp)}`);
}
const signature = await account.signMessage({ message });
const verifyResp = await postJson(`${gatewayUrl}/echelon.public.AuthService/VerifySiwe`, {
  message,
  signature,
});

const masked = `${account.address.slice(0, 6)}...${account.address.slice(-4)}`;
console.log(
  JSON.stringify(
    {
      walletMasked: masked,
      expiresAtMs: verifyResp.expiresAtMs,
      roles: verifyResp.roles ?? [],
      accessToken: verifyResp.accessToken,
    },
    null,
    2,
  ),
);
