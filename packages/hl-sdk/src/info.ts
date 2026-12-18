import type { InfoClient } from '@nktkas/hyperliquid';
import type {
  CandleSnapshotParameters,
  CandleSnapshotResponse,
  ClearinghouseStateResponse,
  ExtraAgentsResponse,
  FrontendOpenOrdersResponse,
  L2BookResponse,
  MaxBuilderFeeResponse,
  MetaAndAssetCtxsResponse,
  OpenOrdersResponse,
  ReferralResponse,
  SpotClearinghouseStateResponse,
  UserAbstractionResponse,
  UserFillsByTimeParameters,
  UserFillsResponse,
} from '@nktkas/hyperliquid/api/info';
import type { HlNetworkConfig } from './config.js';

/** 排行榜条目（精简常用指标） */
export interface LeaderboardRow {
  ethAddress: `0x${string}`;
  displayName: string | null;
  accountValue: number;
  windowPerformances: Record<
    string,
    {
      pnl: number;
      roi: number;
      vlm: number;
    }
  >;
}

/** Hyperliquid 统一只读查询封装 */
export class HlInfoReader {
  private readonly info: InfoClient;
  private readonly config: HlNetworkConfig;

  constructor(info: InfoClient, config: HlNetworkConfig) {
    this.info = info;
    this.config = config;
  }

  getClearinghouseState(user: `0x${string}`): Promise<ClearinghouseStateResponse> {
    return this.info.clearinghouseState({ user });
  }

  getSpotClearinghouseState(user: `0x${string}`): Promise<SpotClearinghouseStateResponse> {
    return this.info.spotClearinghouseState({ user });
  }

  getOpenOrders(user: `0x${string}`): Promise<OpenOrdersResponse> {
    return this.info.openOrders({ user });
  }

  getFrontendOpenOrders(user: `0x${string}`): Promise<FrontendOpenOrdersResponse> {
    return this.info.frontendOpenOrders({ user });
  }

  getUserFills(user: `0x${string}`, aggregateByTime?: boolean): Promise<UserFillsResponse> {
    return this.info.userFills({ user, aggregateByTime });
  }

  getUserFillsByTime(params: UserFillsByTimeParameters): Promise<UserFillsResponse> {
    return this.info.userFillsByTime(params);
  }

  getCandleSnapshot(params: CandleSnapshotParameters): Promise<CandleSnapshotResponse> {
    return this.info.candleSnapshot(params);
  }

  getReferral(user: `0x${string}`): Promise<ReferralResponse> {
    return this.info.referral({ user });
  }

  getMetaAndAssetCtxs(): Promise<MetaAndAssetCtxsResponse> {
    return this.info.metaAndAssetCtxs();
  }

  getAllMids(): Promise<Record<string, string>> {
    return this.info.allMids();
  }

  getL2Book(coin: string): Promise<L2BookResponse | null> {
    return this.info.l2Book({ coin });
  }

  getUserAbstraction(user: `0x${string}`): Promise<UserAbstractionResponse> {
    return this.info.userAbstraction({ user });
  }

  getExtraAgents(user: `0x${string}`): Promise<ExtraAgentsResponse> {
    return this.info.extraAgents({ user });
  }

  getMaxBuilderFee(user: `0x${string}`, builder: `0x${string}`): Promise<MaxBuilderFeeResponse> {
    return this.info.maxBuilderFee({ user, builder });
  }

  /**
   * 查询 Hyperliquid 官方排行榜（支持截取前 N 条，避免大文件阻塞）
   */
  async getLeaderboard(limit = 100): Promise<LeaderboardRow[]> {
    const res = await fetch(this.config.leaderboardUrl, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`HL leaderboard HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      leaderboardRows?: Array<{
        ethAddress: string;
        displayName?: string | null;
        accountValue?: string;
        windowPerformances?: Array<[string, { pnl?: string; roi?: string; vlm?: string }]>;
      }>;
    };
    const rows = payload.leaderboardRows ?? [];
    return rows.slice(0, limit).map((row) => {
      const windowPerformances: LeaderboardRow['windowPerformances'] = {};
      for (const [win, perf] of row.windowPerformances ?? []) {
        windowPerformances[win] = {
          pnl: Number(perf.pnl ?? 0),
          roi: Number(perf.roi ?? 0),
          vlm: Number(perf.vlm ?? 0),
        };
      }
      return {
        ethAddress: row.ethAddress.toLowerCase() as `0x${string}`,
        displayName: row.displayName ?? null,
        accountValue: Number(row.accountValue ?? 0),
        windowPerformances,
      };
    });
  }
}
