import { getAddress, recoverTypedDataAddress, type Hex } from 'viem';
import type { PrivyEthereumService } from '@privy-io/node';

export type PrivyTypedData = PrivyEthereumService.SignTypedDataInput['params']['typed_data'];

export const HL_EIP712_DOMAIN = {
  name: 'HyperliquidSignTransaction',
  version: '1',
  chainId: 421614, // Arbitrum Sepolia (HL Testnet signatureChainId: 0x66eee)
  verifyingContract: '0x0000000000000000000000000000000000000000' as const,
} as const;

export const HL_EIP712_DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
] as const;

export const HL_APPROVE_AGENT_TYPES = {
  'HyperliquidTransaction:ApproveAgent': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'agentAddress', type: 'address' },
    { name: 'agentName', type: 'string' },
    { name: 'nonce', type: 'uint64' },
  ],
} as const;

export const HL_APPROVE_BUILDER_FEE_TYPES = {
  'HyperliquidTransaction:ApproveBuilderFee': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'maxFeeRate', type: 'string' },
    { name: 'builder', type: 'address' },
    { name: 'nonce', type: 'uint64' },
  ],
} as const;

export const HL_WITHDRAW_TYPES = {
  'HyperliquidTransaction:Withdraw': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' },
  ],
} as const;

export function buildApproveAgentPrivyTypedData(
  agentAddress: `0x${string}`,
  nonce: number,
  agentName = 'echelon_v0',
): PrivyTypedData {
  return {
    domain: { ...HL_EIP712_DOMAIN },
    primary_type: 'HyperliquidTransaction:ApproveAgent',
    types: {
      EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
      'HyperliquidTransaction:ApproveAgent': [...HL_APPROVE_AGENT_TYPES['HyperliquidTransaction:ApproveAgent']],
    },
    message: {
      hyperliquidChain: 'Testnet',
      agentAddress,
      agentName,
      nonce,
    },
  };
}

export function buildApproveBuilderFeePrivyTypedData(
  builder: `0x${string}`,
  nonce: number,
  maxFeeRate = '0.05%',
): PrivyTypedData {
  return {
    domain: { ...HL_EIP712_DOMAIN },
    primary_type: 'HyperliquidTransaction:ApproveBuilderFee',
    types: {
      EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
      'HyperliquidTransaction:ApproveBuilderFee': [
        ...HL_APPROVE_BUILDER_FEE_TYPES['HyperliquidTransaction:ApproveBuilderFee'],
      ],
    },
    message: {
      hyperliquidChain: 'Testnet',
      maxFeeRate,
      builder,
      nonce,
    },
  };
}

export function buildWithdrawPrivyTypedData(
  destination: `0x${string}`,
  amount: string,
  time: number,
): PrivyTypedData {
  return {
    domain: { ...HL_EIP712_DOMAIN },
    primary_type: 'HyperliquidTransaction:Withdraw',
    types: {
      EIP712Domain: [...HL_EIP712_DOMAIN_TYPE],
      'HyperliquidTransaction:Withdraw': [...HL_WITHDRAW_TYPES['HyperliquidTransaction:Withdraw']],
    },
    message: {
      hyperliquidChain: 'Testnet',
      destination,
      amount,
      time,
    },
  };
}

/**
 * 使用 viem recoverTypedDataAddress 还原签名者地址并比对预期钱包地址。
 */
export async function verifyHlTypedDataSignature(params: {
  expectedAddress: string;
  typedData: PrivyTypedData;
  signature: string;
}): Promise<{ recoveredAddress: `0x${string}`; matched: boolean }> {
  const { expectedAddress, typedData, signature } = params;

  const domain = {
    name: String(typedData.domain.name),
    version: String(typedData.domain.version),
    chainId: Number(typedData.domain.chainId),
    verifyingContract: getAddress(String(typedData.domain.verifyingContract)),
  };

  // viem recoverTypedDataAddress 不需要 EIP712Domain 出现在 types 里（viem 会自动处理）
  const typesWithoutDomain: Record<string, Array<{ name: string; type: string }>> = {};
  for (const [key, fields] of Object.entries(typedData.types)) {
    if (key !== 'EIP712Domain') {
      typesWithoutDomain[key] = fields.map((f) => ({ name: f.name, type: f.type }));
    }
  }

  // 把 uint64 字段转成 bigint 供 viem 严格校验
  const normalizedMessage: Record<string, unknown> = { ...typedData.message };
  if (typeof normalizedMessage.nonce === 'number') {
    normalizedMessage.nonce = BigInt(normalizedMessage.nonce);
  }
  if (typeof normalizedMessage.time === 'number') {
    normalizedMessage.time = BigInt(normalizedMessage.time);
  }

  const recoveredAddress = await recoverTypedDataAddress({
    domain,
    types: typesWithoutDomain,
    primaryType: typedData.primary_type,
    message: normalizedMessage,
    signature: signature as Hex,
  });

  const matched = getAddress(recoveredAddress) === getAddress(expectedAddress);
  return { recoveredAddress, matched };
}
