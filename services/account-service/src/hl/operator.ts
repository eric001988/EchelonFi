import { ExchangeClient } from '@nktkas/hyperliquid';
import { getAddress } from 'viem';
import type { EvmAddress, NetworkMode } from '@echelonfi/contracts';
import { createHlClients, HlExchangeOperator, withHlRetry } from '@echelonfi/hl-sdk';
import type { PrivyWalletProvider } from '../privy/provider.js';

export interface AccountUsdcBalance {
  spotUsdc: number;
  perpWithdrawable: number;
  perpAccountValue: number;
  transferableUsdc: number;
}

export interface HlAccountExecutor {
  getUsdcBalance(params: {
    network: NetworkMode;
    address: EvmAddress;
  }): Promise<AccountUsdcBalance>;

  transferBetweenAccounts(params: {
    network: NetworkMode;
    fromAddress: EvmAddress;
    fromPrivyWalletId: string;
    toAddress: EvmAddress;
    amountUsdc: string;
  }): Promise<{ txHash: string | null }>;

  approveCopyAgent(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    copyPrivyWalletId: string;
    agentAddress: EvmAddress;
    baseName: string;
    validDays: number;
  }): Promise<{ agentName: string; validUntilMs: number }>;

  approveBuilderFee(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    copyPrivyWalletId: string;
    builderAddress: EvmAddress;
    maxFeeRate?: `${string}%`;
  }): Promise<void>;

  getMaxBuilderFee(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    builderAddress: EvmAddress;
  }): Promise<number>;

  withdrawToExternal(params: {
    network: NetworkMode;
    fromAddress: EvmAddress;
    fromPrivyWalletId: string;
    destinationAddress: EvmAddress;
    amountUsdc: string;
  }): Promise<{ txHash: string | null }>;
}

/**
 * 基于 @echelonfi/hl-sdk 与 Privy 签名适配器的 Hyperliquid 操作执行器
 */
export class SdkHlAccountExecutor implements HlAccountExecutor {
  private readonly privyProvider: PrivyWalletProvider;
  private readonly clientsByNetwork = new Map<
    NetworkMode,
    ReturnType<typeof createHlClients>
  >();

  constructor(privyProvider: PrivyWalletProvider) {
    this.privyProvider = privyProvider;
  }

  private getClients(network: NetworkMode) {
    let clients = this.clientsByNetwork.get(network);
    if (!clients) {
      clients = createHlClients({ network });
      this.clientsByNetwork.set(network, clients);
    }
    return clients;
  }

  private createExchange(network: NetworkMode, address: EvmAddress, privyWalletId: string) {
    const clients = this.getClients(network);
    const wallet = this.privyProvider.createHyperliquidWalletSigner({
      walletId: privyWalletId,
      address,
    });
    const exchange = new ExchangeClient({
      transport: clients.transport,
      wallet,
    });
    const operator = new HlExchangeOperator(exchange, clients.infoClient, clients.metaResolver);
    return { exchange, operator };
  }

  async getUsdcBalance(params: {
    network: NetworkMode;
    address: EvmAddress;
  }): Promise<AccountUsdcBalance> {
    const clients = this.getClients(params.network);
    const user = getAddress(params.address);
    try {
      const [perp, spot] = await Promise.all([
        withHlRetry(() => clients.infoClient.clearinghouseState({ user })),
        withHlRetry(() => clients.infoClient.spotClearinghouseState({ user })),
      ]);
      const spotRaw = spot.balances?.find((b) => b.coin === 'USDC')?.total ?? '0';
      const spotUsdc = Number.isFinite(Number(spotRaw)) ? Number(spotRaw) : 0;
      const perpWithdrawable = Number.isFinite(Number(perp.withdrawable ?? '0'))
        ? Number(perp.withdrawable ?? '0')
        : 0;
      const perpAccountValue = Number.isFinite(Number(perp.marginSummary?.accountValue ?? '0'))
        ? Number(perp.marginSummary?.accountValue ?? '0')
        : 0;
      return {
        spotUsdc,
        perpWithdrawable,
        perpAccountValue,
        transferableUsdc: spotUsdc + perpWithdrawable,
      };
    } catch {
      return {
        spotUsdc: 0,
        perpWithdrawable: 0,
        perpAccountValue: 0,
        transferableUsdc: 0,
      };
    }
  }

  async transferBetweenAccounts(params: {
    network: NetworkMode;
    fromAddress: EvmAddress;
    fromPrivyWalletId: string;
    toAddress: EvmAddress;
    amountUsdc: string;
  }): Promise<{ txHash: string | null }> {
    const { operator } = this.createExchange(
      params.network,
      params.fromAddress,
      params.fromPrivyWalletId,
    );
    await operator.transferUsdcCompatible({
      sourceAddress: getAddress(params.fromAddress),
      destinationAddress: getAddress(params.toAddress),
      amount: params.amountUsdc,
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
    const { operator } = this.createExchange(
      params.network,
      params.copyAccountAddress,
      params.copyPrivyWalletId,
    );
    const result = await operator.approveAgent({
      agentAddress: getAddress(params.agentAddress),
      baseName: params.baseName,
      validDays: params.validDays,
    });
    return {
      agentName: result.agentName,
      validUntilMs: result.validUntilMs,
    };
  }

  async approveBuilderFee(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    copyPrivyWalletId: string;
    builderAddress: EvmAddress;
    maxFeeRate?: `${string}%`;
  }): Promise<void> {
    const { operator } = this.createExchange(
      params.network,
      params.copyAccountAddress,
      params.copyPrivyWalletId,
    );
    await operator.approveBuilderFee({
      builder: getAddress(params.builderAddress),
      maxFeeRate: params.maxFeeRate ?? '0.05%',
    });
  }

  async getMaxBuilderFee(params: {
    network: NetworkMode;
    copyAccountAddress: EvmAddress;
    builderAddress: EvmAddress;
  }): Promise<number> {
    const clients = this.getClients(params.network);
    try {
      const fee = await withHlRetry(() =>
        clients.infoClient.maxBuilderFee({
          user: getAddress(params.copyAccountAddress),
          builder: getAddress(params.builderAddress),
        }),
      );
      return Number.isFinite(Number(fee)) ? Number(fee) : 0;
    } catch {
      return 0;
    }
  }

  async withdrawToExternal(params: {
    network: NetworkMode;
    fromAddress: EvmAddress;
    fromPrivyWalletId: string;
    destinationAddress: EvmAddress;
    amountUsdc: string;
  }): Promise<{ txHash: string | null }> {
    const { exchange } = this.createExchange(
      params.network,
      params.fromAddress,
      params.fromPrivyWalletId,
    );
    await exchange.withdraw3({
      destination: params.destinationAddress,
      amount: params.amountUsdc,
    });
    return { txHash: null };
  }
}
