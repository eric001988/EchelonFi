import type { NetworkMode } from '@echelonfi/contracts';
import { parseSignature, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { fetchHlAccountStates, type HlAccountStateView } from '../api/services';
import type { WalletAuthMode } from '../state/session';

const EIP712_DOMAIN_TYPES = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
] as const;

const SEND_ASSET_TYPES = {
  'HyperliquidTransaction:SendAsset': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'sourceDex', type: 'string' },
    { name: 'destinationDex', type: 'string' },
    { name: 'token', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'fromSubAccount', type: 'string' },
    { name: 'nonce', type: 'uint64' },
  ],
} as const;

interface RawSpotMeta {
  tokens?: Array<{
    name?: string;
    tokenId?: string;
  }>;
}

interface HlExchangeResponse {
  status?: string;
  response?: unknown;
}

export interface DepositUsdcParams {
  network: NetworkMode;
  walletMode: WalletAuthMode | null;
  fromAddress: string;
  testEoaPrivateKey: Hex | null;
  destinationAddress: string;
  amountUsdc: string | number;
}

export interface DepositUsdcResult {
  amount: string;
  destination: string;
  sourceDex: string;
  destinationDex: string;
  nonce: number;
}

function getHlBaseUrl(network: NetworkMode): string {
  return network === 'mainnet'
    ? 'https://api.hyperliquid.xyz'
    : 'https://api.hyperliquid-testnet.xyz';
}

/** 将 USDC 金额截断规范化为最多 6 位小数，避免浮点杂数引发协议拒单 */
export function normalizeUsdcAmount(amount: string | number): string {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`非法的 USDC 充值金额: ${String(amount)}`);
  }
  const floored = Math.floor(num * 1_000_000) / 1_000_000;
  if (floored <= 0) {
    throw new Error(`USDC 充值金额低于最小精度 (0.000001): ${String(amount)}`);
  }
  return floored.toFixed(6).replace(/\.?0+$/, '');
}

async function postHlInfo<T>(network: NetworkMode, body: Record<string, unknown>): Promise<T> {
  const endpoint = `${getHlBaseUrl(network)}/info`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        if ((res.status >= 500 || res.status === 429) && attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          continue;
        }
        throw new Error(`Hyperliquid Info 请求失败 (${res.status})`);
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Hyperliquid Info 请求失败');
}

/** 计算单个地址在 Hyperliquid 的可划转 USDC 余额（现货 + 永续可提取） */
export function getTransferableUsdc(state?: HlAccountStateView | null): number {
  if (!state) return 0;
  const spot = Number(state.spotUsdc);
  const withdrawable = Number(state.withdrawable);
  return (Number.isFinite(spot) ? spot : 0) + (Number.isFinite(withdrawable) ? withdrawable : 0);
}

/** 计算单笔 sendAsset 单侧可用的最大 USDC（unified/portfolioMargin 统一在 spot） */
export function resolveSingleSideMaxUsdc(
  state?: HlAccountStateView | null,
  abstraction?: string | null,
): number {
  if (!state) return 0;
  const spot = Number(state.spotUsdc);
  const withdrawable = Number(state.withdrawable);
  const safeSpot = Number.isFinite(spot) ? spot : 0;
  const safeWithdrawable = Number.isFinite(withdrawable) ? withdrawable : 0;
  if (abstraction === 'unifiedAccount' || abstraction === 'portfolioMargin') {
    return safeSpot;
  }
  return Math.max(safeSpot, safeWithdrawable);
}

function isUserRejectedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybeCode = (err as { code?: unknown }).code;
  if (maybeCode === 4001) return true;
  const msg = String((err as { message?: unknown }).message ?? '').toLowerCase();
  return msg.includes('user rejected') || msg.includes('denied') || msg.includes('rejected');
}

/**
 * 通过外部主钱包（浏览器钱包 eth_signTypedData_v4 或内存测试 EOA）
 * 签署 0 gas 的 Hyperliquid EIP-712 sendAsset，将 USDC 转入目标资金账户。
 */
export async function depositUsdcViaHyperliquidWallet(
  params: DepositUsdcParams,
): Promise<DepositUsdcResult> {
  const amount = normalizeUsdcAmount(params.amountUsdc);
  const amountNum = Number(amount);
  const fromLower = params.fromAddress.trim().toLowerCase() as `0x${string}`;
  const destLower = params.destinationAddress.trim().toLowerCase() as `0x${string}`;

  if (!/^0x[a-f0-9]{40}$/.test(fromLower) || !/^0x[a-f0-9]{40}$/.test(destLower)) {
    throw new Error('源地址或目标资金账户地址格式无效');
  }

  const [spotMeta, srcAbs, dstAbs, states] = await Promise.all([
    postHlInfo<RawSpotMeta>(params.network, { type: 'spotMeta' }),
    postHlInfo<string | null>(params.network, { type: 'userAbstraction', user: fromLower }).catch(
      () => null,
    ),
    postHlInfo<string | null>(params.network, { type: 'userAbstraction', user: destLower }).catch(
      () => null,
    ),
    fetchHlAccountStates(params.network, [fromLower]),
  ]);

  const usdcToken = spotMeta.tokens?.find((t) => t.name === 'USDC' && t.tokenId);
  if (!usdcToken?.tokenId) {
    throw new Error('未能从 Hyperliquid spotMeta 解析到 USDC tokenId');
  }
  const token = `USDC:${usdcToken.tokenId}`;

  const srcState = states[fromLower];
  const spotBal = Number(srcState?.spotUsdc ?? 0);
  const perpWithdrawable = Number(srcState?.withdrawable ?? 0);
  const safeSpot = Number.isFinite(spotBal) ? spotBal : 0;
  const safePerp = Number.isFinite(perpWithdrawable) ? perpWithdrawable : 0;

  const srcUnified = srcAbs === 'unifiedAccount' || srcAbs === 'portfolioMargin';
  const dstUnified = dstAbs === 'unifiedAccount' || dstAbs === 'portfolioMargin';

  // 与后端 packages/hl-sdk/src/exchange.ts transferUsdcCompatible 严格对齐
  const destinationDex = dstUnified ? 'spot' : '';

  let sourceDex: string;
  if (srcUnified) {
    if (safeSpot < amountNum) {
      throw new Error(
        `主钱包现货 USDC 不足（unified 模式可用 ${safeSpot.toFixed(2)} USDC，需充值 ${amount} USDC）`,
      );
    }
    sourceDex = 'spot';
  } else if (safePerp >= amountNum) {
    sourceDex = '';
  } else if (safeSpot >= amountNum) {
    sourceDex = 'spot';
  } else {
    const maxSingle = resolveSingleSideMaxUsdc(srcState, srcAbs);
    throw new Error(
      `主钱包单侧可用 USDC 不足（永续可提 ${safePerp.toFixed(2)} / 现货 ${safeSpot.toFixed(2)}，单笔最高可转 ${maxSingle.toFixed(2)} USDC，本次需 ${amount} USDC）`,
    );
  }

  const nonce = Date.now();
  const hyperliquidChain: 'Mainnet' | 'Testnet' =
    params.network === 'mainnet' ? 'Mainnet' : 'Testnet';

  let chainIdNum: number;
  let signatureHex: Hex;

  if (params.walletMode === 'test_eoa') {
    if (!params.testEoaPrivateKey) {
      throw new Error('页面已刷新，内存中的测试 EOA 私钥已清空，请返回登录页重新快捷登录');
    }
    chainIdNum = params.network === 'mainnet' ? 42161 : 421614;
    const account = privateKeyToAccount(params.testEoaPrivateKey);
    signatureHex = await account.signTypedData({
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: chainIdNum,
        verifyingContract: '0x0000000000000000000000000000000000000000',
      },
      types: SEND_ASSET_TYPES,
      primaryType: 'HyperliquidTransaction:SendAsset',
      message: {
        hyperliquidChain,
        destination: destLower,
        sourceDex,
        destinationDex,
        token,
        amount,
        fromSubAccount: '',
        nonce: BigInt(nonce),
      },
    });
  } else {
    if (!window.ethereum) {
      throw new Error('未检测到浏览器钱包扩展（window.ethereum），无法发起 0 gas 充值签名');
    }
    const accounts = (await window.ethereum.request({
      method: 'eth_requestAccounts',
    })) as string[];
    const activeAccount = accounts[0];
    if (!activeAccount || activeAccount.toLowerCase() !== fromLower) {
      throw new Error(
        `当前钱包选中地址 (${activeAccount ?? '未知'}) 与登录主地址 (${params.fromAddress}) 不一致，请在钱包扩展中切回主地址后重试`,
      );
    }

    const chainHex = (await window.ethereum.request({
      method: 'eth_chainId',
    })) as string;
    chainIdNum = Number.parseInt(chainHex, 16) || 1;

    const typedData = {
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: chainIdNum,
        verifyingContract: '0x0000000000000000000000000000000000000000',
      },
      types: {
        EIP712Domain: EIP712_DOMAIN_TYPES,
        ...SEND_ASSET_TYPES,
      },
      primaryType: 'HyperliquidTransaction:SendAsset',
      message: {
        hyperliquidChain,
        destination: destLower,
        sourceDex,
        destinationDex,
        token,
        amount,
        fromSubAccount: '',
        nonce,
      },
    };

    try {
      signatureHex = (await window.ethereum.request({
        method: 'eth_signTypedData_v4',
        params: [activeAccount, JSON.stringify(typedData)],
      })) as Hex;
    } catch (err) {
      if (isUserRejectedError(err)) {
        throw new Error('您已取消钱包充值签名');
      }
      throw err instanceof Error ? err : new Error('钱包 EIP-712 签名失败');
    }
  }

  const signatureChainId = `0x${chainIdNum.toString(16)}`;
  const parsed = parseSignature(signatureHex);
  const rawV = parsed.v !== undefined ? Number(parsed.v) : Number(parsed.yParity);
  const v = rawV < 27 ? rawV + 27 : rawV;

  const action = {
    type: 'sendAsset' as const,
    signatureChainId,
    hyperliquidChain,
    destination: destLower,
    sourceDex,
    destinationDex,
    token,
    amount,
    fromSubAccount: '' as const,
    nonce,
  };

  const res = await fetch(`${getHlBaseUrl(params.network)}/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action,
      nonce,
      signature: {
        r: parsed.r,
        s: parsed.s,
        v,
      },
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Hyperliquid 充值请求失败 (HTTP ${res.status})${text ? `: ${text}` : ''}`);
  }

  const json = (await res.json()) as HlExchangeResponse;
  if (json.status !== 'ok') {
    const detail =
      typeof json.response === 'string'
        ? json.response
        : JSON.stringify(json.response ?? json);
    throw new Error(`Hyperliquid 充值未通过：${detail}`);
  }

  return {
    amount,
    destination: destLower,
    sourceDex,
    destinationDex,
    nonce,
  };
}

/** 轮询目标资金账户直到可用余额达到目标值（默认最多等待 12s，每 800ms 一次） */
export async function waitForFundingBalance(params: {
  network: NetworkMode;
  address: string;
  minTransferableUsdc: number;
  timeoutMs?: number;
}): Promise<HlAccountStateView | null> {
  const timeoutMs = params.timeoutMs ?? 12_000;
  const targetAddr = params.address.trim().toLowerCase();
  const deadline = Date.now() + timeoutMs;
  let latest: HlAccountStateView | null = null;

  while (Date.now() <= deadline) {
    const states = await fetchHlAccountStates(params.network, [targetAddr]);
    latest = states[targetAddr] ?? null;
    if (getTransferableUsdc(latest) >= params.minTransferableUsdc - 0.001) {
      return latest;
    }
    if (Date.now() + 800 > deadline) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }

  return latest;
}
