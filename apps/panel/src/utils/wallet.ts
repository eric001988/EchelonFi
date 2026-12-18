import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

/** 浏览器 EIP-1193 Provider 接口 */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

export interface ConnectedBrowserWallet {
  address: `0x${string}`;
  chainId: number;
}

/** 检测并连接浏览器钱包（window.ethereum） */
export async function connectBrowserWallet(): Promise<ConnectedBrowserWallet> {
  if (!window.ethereum) {
    throw new Error('未检测到浏览器钱包扩展（window.ethereum），请安装 MetaMask / Rabby 或使用测试环境 EOA 快捷登录');
  }

  const accounts = (await window.ethereum.request({
    method: 'eth_requestAccounts',
  })) as string[];

  const address = accounts[0];
  if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
    throw new Error('浏览器钱包未返回有效的 EVM 地址');
  }

  const chainHex = (await window.ethereum.request({
    method: 'eth_chainId',
  })) as string;
  const chainId = Number.parseInt(chainHex, 16) || 1;

  return {
    address: address as `0x${string}`,
    chainId,
  };
}

/** 使用浏览器钱包进行 EIP-191 personal_sign 签名 */
export async function signWithBrowserWallet(
  address: `0x${string}`,
  message: string,
): Promise<`0x${string}`> {
  if (!window.ethereum) {
    throw new Error('未检测到浏览器钱包扩展，无法发起钱包签名');
  }

  const signature = (await window.ethereum.request({
    method: 'personal_sign',
    params: [message, address],
  })) as string;

  return signature as `0x${string}`;
}

export interface EphemeralTestEoa {
  address: `0x${string}`;
  privateKey: Hex;
}

/** 生成测试环境临时 EOA（仅存于内存，不落盘不打印明文密钥） */
export function createTestEphemeralEoa(customPrivateKey?: string): EphemeralTestEoa {
  const key = (customPrivateKey?.trim() || generatePrivateKey()) as Hex;
  if (!/^0x[a-fA-F0-9]{64}$/.test(key)) {
    throw new Error('测试私钥格式无效，须为 0x 开头的 64 位十六进制字符串');
  }
  const account = privateKeyToAccount(key);
  return {
    address: account.address,
    privateKey: key,
  };
}

/** 使用内存中的测试 EOA 签名消息（SIWE / 提现确认） */
export async function signWithTestEoa(
  privateKey: Hex,
  message: string,
): Promise<`0x${string}`> {
  const account = privateKeyToAccount(privateKey);
  return account.signMessage({ message });
}

/** 构造提现显式确认签名消息（与主钱包 EIP-191 确认契约一致） */
export function buildWithdrawConfirmMessage(params: {
  fromAccountId: string;
  destinationAddress: string;
  amountUsdc: string;
  network: string;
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
