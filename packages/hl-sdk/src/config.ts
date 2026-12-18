import { ExchangeClient, HttpTransport, InfoClient } from '@nktkas/hyperliquid';
import type { NetworkMode } from '@echelonfi/contracts';
import { privateKeyToAccount } from 'viem/accounts';
import type { LocalAccount } from 'viem';

/** Hyperliquid 网络端点配置 */
export interface HlNetworkConfig {
  network: NetworkMode;
  isTestnet: boolean;
  hyperliquidChain: 'Mainnet' | 'Testnet';
  signatureChainId: number;
  apiUrl: string;
  wsUrl: string;
  leaderboardUrl: string;
}

/** 仅定义公共协议端点，不硬编码任何业务钱包或币种索引 */
export function getHlNetworkConfig(
  network: NetworkMode,
  overrides?: Partial<Pick<HlNetworkConfig, 'apiUrl' | 'wsUrl' | 'leaderboardUrl'>>,
): HlNetworkConfig {
  if (network === 'mainnet') {
    return {
      network: 'mainnet',
      isTestnet: false,
      hyperliquidChain: 'Mainnet',
      signatureChainId: 42161,
      apiUrl: overrides?.apiUrl ?? 'https://api.hyperliquid.xyz',
      wsUrl: overrides?.wsUrl ?? 'wss://api.hyperliquid.xyz/ws',
      leaderboardUrl:
        overrides?.leaderboardUrl ?? 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard',
    };
  }
  return {
    network: 'testnet',
    isTestnet: true,
    hyperliquidChain: 'Testnet',
    signatureChainId: 421614,
    apiUrl: overrides?.apiUrl ?? 'https://api.hyperliquid-testnet.xyz',
    wsUrl: overrides?.wsUrl ?? 'wss://api.hyperliquid-testnet.xyz/ws',
    leaderboardUrl:
      overrides?.leaderboardUrl ?? 'https://stats-data.hyperliquid.xyz/Testnet/leaderboard',
  };
}

/** 动态解析后的永续币种元数据 */
export interface ResolvedPerpAsset {
  coin: string;
  assetIndex: number;
  szDecimals: number;
  maxLeverage: number;
  isDelisted: boolean;
}

interface MetaCacheEntry {
  assetsByCoin: Map<string, ResolvedPerpAsset>;
  usdcSpotTokenId: string;
  fetchedAt: number;
}

/**
 * 动态元数据解析器（禁止硬编码币种索引）
 */
export class HlMetaResolver {
  private readonly info: InfoClient;
  private readonly ttlMs: number;
  private cache: MetaCacheEntry | null = null;
  private inflight: Promise<MetaCacheEntry> | null = null;

  constructor(info: InfoClient, ttlMs = 60_000) {
    this.info = info;
    this.ttlMs = ttlMs;
  }

  async refresh(): Promise<MetaCacheEntry> {
    if (this.inflight) {
      return this.inflight;
    }
    this.inflight = (async () => {
      const [meta, spotMeta] = await Promise.all([this.info.meta(), this.info.spotMeta()]);
      const assetsByCoin = new Map<string, ResolvedPerpAsset>();
      for (let i = 0; i < meta.universe.length; i += 1) {
        const item = meta.universe[i];
        if (!item) continue;
        assetsByCoin.set(item.name.toUpperCase(), {
          coin: item.name,
          assetIndex: i,
          szDecimals: item.szDecimals,
          maxLeverage: item.maxLeverage,
          isDelisted: Boolean(item.isDelisted),
        });
      }
      const usdcToken = spotMeta.tokens.find((t) => t.name === 'USDC');
      if (!usdcToken) {
        throw new Error('spotMeta 中未找到 USDC token 信息');
      }
      const entry: MetaCacheEntry = {
        assetsByCoin,
        usdcSpotTokenId: `USDC:${usdcToken.tokenId}`,
        fetchedAt: Date.now(),
      };
      this.cache = entry;
      return entry;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async getCache(): Promise<MetaCacheEntry> {
    if (this.cache && Date.now() - this.cache.fetchedAt < this.ttlMs) {
      return this.cache;
    }
    return this.refresh();
  }

  async resolveAsset(coin: string): Promise<ResolvedPerpAsset> {
    const normalized = coin.trim().toUpperCase();
    const cache = await this.getCache();
    let resolved = cache.assetsByCoin.get(normalized);
    if (!resolved) {
      const fresh = await this.refresh();
      resolved = fresh.assetsByCoin.get(normalized);
    }
    if (!resolved) {
      throw new Error(`Hyperliquid meta 中未找到币种: ${coin}`);
    }
    return resolved;
  }

  async getUsdcSpotTokenId(): Promise<string> {
    const cache = await this.getCache();
    return cache.usdcSpotTokenId;
  }

  async listPerpAssets(): Promise<ResolvedPerpAsset[]> {
    const cache = await this.getCache();
    return [...cache.assetsByCoin.values()];
  }
}

export interface CreateHlSdkOptions {
  network: NetworkMode;
  apiUrl?: string;
  wsUrl?: string;
  leaderboardUrl?: string;
  timeoutMs?: number;
  metaCacheTtlMs?: number;
}

/** 规范化十六进制私钥 */
export function normalizePrivateKey(raw: string): `0x${string}` {
  const trimmed = raw.trim();
  return (trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`) as `0x${string}`;
}

/** 构建底层 Transport 与 InfoClient */
export function createHlClients(options: CreateHlSdkOptions) {
  const config = getHlNetworkConfig(options.network, {
    apiUrl: options.apiUrl,
    wsUrl: options.wsUrl,
    leaderboardUrl: options.leaderboardUrl,
  });

  const transport = new HttpTransport({
    isTestnet: config.isTestnet,
    apiUrl: config.apiUrl,
    timeout: options.timeoutMs ?? 15_000,
  });

  const infoClient = new InfoClient({ transport });
  const metaResolver = new HlMetaResolver(infoClient, options.metaCacheTtlMs ?? 60_000);

  return {
    config,
    transport,
    infoClient,
    metaResolver,
    createExchangeClient: (wallet: LocalAccount) =>
      new ExchangeClient({ transport, wallet }),
    createExchangeClientFromKey: (privateKey: string) =>
      new ExchangeClient({
        transport,
        wallet: privateKeyToAccount(normalizePrivateKey(privateKey)),
      }),
  };
}
