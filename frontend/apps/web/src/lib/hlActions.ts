import type { ExecutionNetwork } from "../types/terminal.js";
import type { Eip1193Provider } from "./walletProviders.js";

const HL_MAINNET_EXCHANGE = "https://api.hyperliquid.xyz/exchange";
const HL_TESTNET_EXCHANGE = "https://api.hyperliquid-testnet.xyz/exchange";

const ARBITRUM_ONE_CHAIN_ID = 42161;
const ARBITRUM_SEPOLIA_CHAIN_ID = 421614;
let lastNonceMs = 0;

function nextMonotonicNonce(): number {
  const now = Date.now();
  lastNonceMs = now > lastNonceMs ? now : lastNonceMs + 1;
  return lastNonceMs;
}

export interface ParsedSignature {
  readonly r: string;
  readonly s: string;
  readonly v: number;
}

export interface HlActionResult {
  readonly status: string;
  readonly raw: unknown;
}

function getExchangeUrl(network: ExecutionNetwork): string {
  return network === "mainnet" ? HL_MAINNET_EXCHANGE : HL_TESTNET_EXCHANGE;
}

function getHlChainLabel(network: ExecutionNetwork): "Mainnet" | "Testnet" {
  return network === "mainnet" ? "Mainnet" : "Testnet";
}

function toHexChainId(chainId: number): string {
  return `0x${chainId.toString(16)}`;
}

/**
 * 解析 65 字节 EIP-712 十六进制签名为 Hyperliquid exchange 要求的 { r, s, v }。
 */
export function splitSignature(sigHex: string): ParsedSignature {
  const clean = sigHex.trim().replace(/^0x/i, "");
  if (clean.length !== 130) {
    throw new Error(`钱包签名长度异常（期望 130 hex，收到 ${clean.length}）`);
  }
  const r = `0x${clean.slice(0, 64)}`;
  const s = `0x${clean.slice(64, 128)}`;
  let v = Number.parseInt(clean.slice(128, 130), 16);
  if (v < 27) {
    v += 27;
  }
  return { r, s, v };
}

/**
 * 切换钱包至 Hyperliquid 目标 EVM 链（Mainnet -> Arbitrum One, Testnet -> Arbitrum Sepolia）。
 * 遇 4902 自动触发 wallet_addEthereumChain；若用户拒绝切换或处于错误链，显式抛错阻断。
 */
export async function ensureEvmChainForHyperliquid(
  provider: Eip1193Provider,
  network: ExecutionNetwork,
): Promise<number> {
  const target = network === "mainnet" ? ARBITRUM_ONE_CHAIN_ID : ARBITRUM_SEPOLIA_CHAIN_ID;
  const targetHex = toHexChainId(target);

  let current = 0;
  try {
    const raw = (await provider.request({ method: "eth_chainId" })) as string;
    const parsed = Number.parseInt(raw, 16);
    if (Number.isFinite(parsed) && parsed > 0) {
      current = parsed;
    }
  } catch {
    throw new Error("无法读取钱包当前网络 chainId，请解锁钱包后重试。");
  }
  if (current === target) {
    return target;
  }
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: targetHex }],
    });
    return target;
  } catch (err) {
    const code = (err as { code?: number } | null)?.code;
    if (code === 4902 && network === "testnet") {
      try {
        await provider.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: targetHex,
              chainName: "Arbitrum Sepolia",
              nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
              rpcUrls: ["https://sepolia-rollup.arbitrum.io/rpc"],
              blockExplorerUrls: ["https://sepolia.arbiscan.io"],
            },
          ],
        });
        return target;
      } catch {
        throw new Error("添加 Arbitrum Sepolia 测试网络被拒绝，请在钱包中手动添加后重试。");
      }
    }
    const label = network === "mainnet" ? "Arbitrum One (42161)" : "Arbitrum Sepolia (421614)";
    throw new Error(`请先将钱包切换至 ${label} 网络后再签署授权或提币。`);
  }
}

async function assertConnectedWalletMatches(
  provider: Eip1193Provider,
  expectedAddress: string,
): Promise<void> {
  try {
    const accounts = (await provider.request({ method: "eth_accounts" })) as string[];
    if (
      Array.isArray(accounts) &&
      accounts.length > 0 &&
      !accounts.some((a) => a.toLowerCase() === expectedAddress.trim().toLowerCase())
    ) {
      throw new Error("当前钱包激活地址与登录账户不一致，请切换回对应钱包地址后重试。");
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("不一致")) {
      throw err;
    }
  }
}

async function postHlExchange(network: ExecutionNetwork, body: object): Promise<HlActionResult> {
  const resp = await fetch(getExchangeUrl(network), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  if (!resp.ok) {
    const msg = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    throw new Error(`Hyperliquid 请求失败 (HTTP ${resp.status}): ${msg}`);
  }
  const obj = parsed as { status?: string; response?: unknown } | null;
  if (obj?.status === "err") {
    const errText =
      typeof obj.response === "string" ? obj.response : JSON.stringify(obj.response ?? parsed);
    if (errText.toLowerCase().includes("must deposit")) {
      throw new Error(
        "Hyperliquid 要求该钱包先有余额激活（存入至少 5 USDC 到您的 HL 账户）才能签署交易授权。",
      );
    }
    throw new Error(`Hyperliquid 拒绝操作：${errText}`);
  }
  return { status: obj?.status ?? "ok", raw: parsed };
}

/**
 * 纯非托管：唤起用户主钱包签署 Hyperliquid 官方 ApproveAgent（无提币权、仅允许交易下单）。
 * 签名直发 Hyperliquid 官方 /exchange，后端绝不接触主钱包私钥。
 */
export async function submitApproveAgentViaWallet(params: {
  provider: Eip1193Provider;
  accountAddress: string;
  network: ExecutionNetwork;
  agentAddress: string;
  agentName?: string;
}): Promise<HlActionResult> {
  await assertConnectedWalletMatches(params.provider, params.accountAddress);
  const chainId = await ensureEvmChainForHyperliquid(params.provider, params.network);
  const signatureChainId = toHexChainId(chainId);
  const hyperliquidChain = getHlChainLabel(params.network);
  const nonce = nextMonotonicNonce();
  const suffix = params.agentAddress.replace(/^0x/i, "").toLowerCase().slice(0, 6);
  const fallbackName = `ech-${params.network === "mainnet" ? "mn" : "tn"}-${suffix}`;
  const agentName = (params.agentName?.trim() || fallbackName).slice(0, 16);

  const typedData = {
    domain: {
      name: "HyperliquidSignTransaction",
      version: "1",
      chainId,
      verifyingContract: "0x0000000000000000000000000000000000000000",
    },
    primaryType: "HyperliquidTransaction:ApproveAgent",
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      "HyperliquidTransaction:ApproveAgent": [
        { name: "hyperliquidChain", type: "string" },
        { name: "agentAddress", type: "address" },
        { name: "agentName", type: "string" },
        { name: "nonce", type: "uint64" },
      ],
    },
    message: {
      hyperliquidChain,
      agentAddress: params.agentAddress,
      agentName,
      nonce,
    },
  };

  const sigHex = (await params.provider.request({
    method: "eth_signTypedData_v4",
    params: [params.accountAddress, JSON.stringify(typedData)],
  })) as string;

  return postHlExchange(params.network, {
    action: {
      type: "approveAgent",
      hyperliquidChain,
      signatureChainId,
      agentAddress: params.agentAddress,
      agentName,
      nonce,
    },
    nonce,
    signature: splitSignature(sigHex),
  });
}

/**
 * 纯非托管：唤起用户主钱包签署 Hyperliquid 官方 ApproveBuilderFee（允许平台按上限收取跟单服务费，无提币权）。
 * 签名直发 Hyperliquid 官方 /exchange，后端绝不接触主钱包私钥。
 */
export async function submitApproveBuilderFeeViaWallet(params: {
  provider: Eip1193Provider;
  accountAddress: string;
  network: ExecutionNetwork;
  builderAddress: string;
  maxFeeRate: string;
}): Promise<HlActionResult> {
  const builder = params.builderAddress.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(builder) || /^0x0{40}$/.test(builder)) {
    throw new Error("无效的 Builder 收款地址");
  }
  const maxFeeRate = params.maxFeeRate.trim();
  if (!/^\d+(?:\.\d+)?%$/.test(maxFeeRate)) {
    throw new Error("maxFeeRate 格式须为百分比字符串（如 0.05%）");
  }
  await assertConnectedWalletMatches(params.provider, params.accountAddress);
  const chainId = await ensureEvmChainForHyperliquid(params.provider, params.network);
  const signatureChainId = toHexChainId(chainId);
  const hyperliquidChain = getHlChainLabel(params.network);
  const nonce = nextMonotonicNonce();

  const typedData = {
    domain: {
      name: "HyperliquidSignTransaction",
      version: "1",
      chainId,
      verifyingContract: "0x0000000000000000000000000000000000000000",
    },
    primaryType: "HyperliquidTransaction:ApproveBuilderFee",
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      "HyperliquidTransaction:ApproveBuilderFee": [
        { name: "hyperliquidChain", type: "string" },
        { name: "maxFeeRate", type: "string" },
        { name: "builder", type: "address" },
        { name: "nonce", type: "uint64" },
      ],
    },
    message: {
      hyperliquidChain,
      maxFeeRate,
      builder,
      nonce,
    },
  };

  const sigHex = (await params.provider.request({
    method: "eth_signTypedData_v4",
    params: [params.accountAddress, JSON.stringify(typedData)],
  })) as string;

  return postHlExchange(params.network, {
    action: {
      type: "approveBuilderFee",
      hyperliquidChain,
      signatureChainId,
      maxFeeRate,
      builder,
      nonce,
    },
    nonce,
    signature: splitSignature(sigHex),
  });
}

/**
 * 纯非托管：唤起用户主钱包亲签 Hyperliquid 官方 Withdraw (withdraw3) 并直发官方桥。
 * 平台后端完全不经手资金与签名。
 */
export async function submitWithdrawViaWallet(params: {
  provider: Eip1193Provider;
  accountAddress: string;
  network: ExecutionNetwork;
  destinationAddress: string;
  amountUsdc: string;
}): Promise<HlActionResult> {
  const cleanedAmount = params.amountUsdc.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(cleanedAmount) || Number(cleanedAmount) <= 0) {
    throw new Error("请输入大于 0 的十进制提币金额（最多 6 位小数，不支持科学计数法）");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(params.destinationAddress.trim())) {
    throw new Error("接收地址必须是有效的 42 位 0x 以太坊地址");
  }

  await assertConnectedWalletMatches(params.provider, params.accountAddress);
  const chainId = await ensureEvmChainForHyperliquid(params.provider, params.network);
  const signatureChainId = toHexChainId(chainId);
  const hyperliquidChain = getHlChainLabel(params.network);
  const time = nextMonotonicNonce();
  const destination = params.destinationAddress.trim();

  const typedData = {
    domain: {
      name: "HyperliquidSignTransaction",
      version: "1",
      chainId,
      verifyingContract: "0x0000000000000000000000000000000000000000",
    },
    primaryType: "HyperliquidTransaction:Withdraw",
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      "HyperliquidTransaction:Withdraw": [
        { name: "hyperliquidChain", type: "string" },
        { name: "destination", type: "string" },
        { name: "amount", type: "string" },
        { name: "time", type: "uint64" },
      ],
    },
    message: {
      hyperliquidChain,
      destination,
      amount: cleanedAmount,
      time,
    },
  };

  const sigHex = (await params.provider.request({
    method: "eth_signTypedData_v4",
    params: [params.accountAddress, JSON.stringify(typedData)],
  })) as string;

  return postHlExchange(params.network, {
    action: {
      type: "withdraw3",
      hyperliquidChain,
      signatureChainId,
      destination,
      amount: cleanedAmount,
      time,
    },
    nonce: time,
    signature: splitSignature(sigHex),
  });
}
