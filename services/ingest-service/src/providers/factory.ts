import type { IngestProviderType, NetworkMode } from '@echelonfi/contracts';
import { HlOfficialWsProvider } from './hl-official-ws-provider.js';
import type { MarketDataProvider, MarketDataProviderHooks } from './types.js';

export interface CreateMarketDataProviderOptions {
  providerType: IngestProviderType;
  network: NetworkMode;
  topCoinsLimit: number;
  maxUserFillsWhales: number;
  initialWhales?: string[];
  hooks: MarketDataProviderHooks;
}

/**
 * 可插拔数据源工厂（0.4.0 将在此接入 QuickNodeGrpcProvider 与 HydromancerProvider）
 */
export function createMarketDataProvider(
  options: CreateMarketDataProviderOptions,
): MarketDataProvider {
  switch (options.providerType) {
    case 'hl_official_ws':
      return new HlOfficialWsProvider({
        network: options.network,
        topCoinsLimit: options.topCoinsLimit,
        maxUserFillsWhales: options.maxUserFillsWhales,
        initialWhales: options.initialWhales,
        hooks: options.hooks,
      });
    case 'quicknode_grpc':
      throw new Error('quicknode_grpc 数据源插槽已预留，将于 0.4.0 版本启用');
    case 'hydromancer':
      throw new Error('hydromancer 数据源插槽已预留，将于 0.4.0 版本启用');
  }
}
