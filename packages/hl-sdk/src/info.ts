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
import { withHlRetry } from './retry.js';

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

export interface GetLeaderboardOptions {
  limit?: number;
  window?: 'day' | 'week' | 'month' | 'allTime';
  sortBy?: 'pnl' | 'roi' | 'vlm' | 'accountValue';
  order?: 'desc' | 'asc';
}

export interface PaginatedCandleParams {
  coin: string;
  interval: CandleSnapshotParameters['interval'];
  startTime: number;
  endTime?: number;
  /** 单窗口跨度（默认 3 天，确保 1m K 线不超过 HL 5000 根单次限制） */
  windowMs?: number;
}

export interface PaginatedUserFillsParams {
  user: `0x${string}`;
  startTime: number;
  endTime?: number;
  aggregateByTime?: boolean;
  maxFills?: number;
}

/** Hyperliquid 统一只读查询封装（内置瞬时故障指数退避重试与分页工具） */
export class HlInfoReader {
  private readonly info: InfoClient;
  private readonly config: HlNetworkConfig;

  constructor(info: InfoClient, config: HlNetworkConfig) {
    this.info = info;
    this.config = config;
  }

  getClearinghouseState(user: `0x${string}`): Promise<ClearinghouseStateResponse> {
    return withHlRetry(() => this.info.clearinghouseState({ user }));
  }

  getSpotClearinghouseState(user: `0x${string}`): Promise<SpotClearinghouseStateResponse> {
    return withHlRetry(() => this.info.spotClearinghouseState({ user }));
  }

  getOpenOrders(user: `0x${string}`): Promise<OpenOrdersResponse> {
    return withHlRetry(() => this.info.openOrders({ user }));
  }

  getFrontendOpenOrders(user: `0x${string}`): Promise<FrontendOpenOrdersResponse> {
    return withHlRetry(() => this.info.frontendOpenOrders({ user }));
  }

  getUserFills(user: `0x${string}`, aggregateByTime?: boolean): Promise<UserFillsResponse> {
    return withHlRetry(() => this.info.userFills({ user, aggregateByTime }));
  }

  getUserFillsByTime(params: UserFillsByTimeParameters): Promise<UserFillsResponse> {
    return withHlRetry(() => this.info.userFillsByTime(params));
  }

  getCandleSnapshot(params: CandleSnapshotParameters): Promise<CandleSnapshotResponse> {
    return withHlRetry(() => this.info.candleSnapshot(params));
  }

  getReferral(user: `0x${string}`): Promise<ReferralResponse> {
    return withHlRetry(() => this.info.referral({ user }));
  }

  getMetaAndAssetCtxs(): Promise<MetaAndAssetCtxsResponse> {
    return withHlRetry(() => this.info.metaAndAssetCtxs());
  }

  getAllMids(): Promise<Record<string, string>> {
    return withHlRetry(() => this.info.allMids());
  }

  getL2Book(coin: string): Promise<L2BookResponse | null> {
    return withHlRetry(() => this.info.l2Book({ coin }));
  }

  getUserAbstraction(user: `0x${string}`): Promise<UserAbstractionResponse> {
    return withHlRetry(() => this.info.userAbstraction({ user }));
  }

  getExtraAgents(user: `0x${string}`): Promise<ExtraAgentsResponse> {
    return withHlRetry(() => this.info.extraAgents({ user }));
  }

  getMaxBuilderFee(user: `0x${string}`, builder: `0x${string}`): Promise<MaxBuilderFeeResponse> {
    return withHlRetry(() => this.info.maxBuilderFee({ user, builder }));
  }

  /**
   * 分页拉取 K 线（按 <=3 天窗口切片并按开盘时间 t 去重升序拼接，防止 5000 根上限截断）
   */
  async getCandleSnapshotPaginated(
    params: PaginatedCandleParams,
  ): Promise<CandleSnapshotResponse> {
    const endTime = params.endTime ?? Date.now();
    const defaultWindowMs = 3 * 24 * 60 * 60 * 1000;
    const windowMs = Math.min(params.windowMs ?? defaultWindowMs, defaultWindowMs);
    if (params.startTime >= endTime) {
      return [];
    }

    const byTimestamp = new Map<number, CandleSnapshotResponse[number]>();
    let cursor = params.startTime;

    while (cursor < endTime) {
      const sliceEnd = Math.min(cursor + windowMs, endTime);
      const batch = await this.getCandleSnapshot({
        coin: params.coin,
        interval: params.interval,
        startTime: cursor,
        endTime: sliceEnd,
      });
      for (const candle of batch) {
        byTimestamp.set(candle.t, candle);
      }
      if (sliceEnd >= endTime) {
        break;
      }
      cursor = sliceEnd;
    }

    return [...byTimestamp.values()].sort((a, b) => a.t - b.t);
  }

  /**
   * 分页拉取指定时间区间内的用户成交（绕开单次 2000 条限制并按 tid 去重，受限于 HL 10000 条历史上限）
   */
  async getUserFillsPaginated(params: PaginatedUserFillsParams): Promise<UserFillsResponse> {
    const endTime = params.endTime ?? Date.now();
    const maxFills = params.maxFills ?? 10_000;
    const byTid = new Map<number, UserFillsResponse[number]>();

    let cursor = params.startTime;
    while (cursor <= endTime && byTid.size < maxFills) {
      const batch = await this.getUserFillsByTime({
        user: params.user,
        startTime: cursor,
        endTime,
        aggregateByTime: params.aggregateByTime,
      });
      if (batch.length === 0) {
        break;
      }

      let maxTimeInBatch = cursor;
      for (const fill of batch) {
        byTid.set(fill.tid, fill);
        if (fill.time > maxTimeInBatch) {
          maxTimeInBatch = fill.time;
        }
      }

      if (batch.length < 2000) {
        break;
      }
      const nextCursor = maxTimeInBatch + 1;
      if (nextCursor <= cursor) {
        break;
      }
      cursor = nextCursor;
    }

    return [...byTid.values()]
      .sort((a, b) => a.time - b.time || a.tid - b.tid)
      .slice(0, maxFills);
  }

  /**
   * 查询 Hyperliquid 官方排行榜（支持按时间窗指标排序与截取；兼容直接传入 limit 数字）
   */
  async getLeaderboard(
    limitOrOptions: number | GetLeaderboardOptions = 100,
  ): Promise<LeaderboardRow[]> {
    const opts: GetLeaderboardOptions =
      typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions;
    const limit = opts.limit ?? 100;

    const payload = await withHlRetry(async () => {
      const res = await fetch(this.config.leaderboardUrl, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`HL leaderboard HTTP ${res.status}`);
      }
      return (await res.json()) as {
        leaderboardRows?: Array<{
          ethAddress: string;
          displayName?: string | null;
          accountValue?: string;
          windowPerformances?: Array<[string, { pnl?: string; roi?: string; vlm?: string }]>;
        }>;
      };
    });

    const mapped: LeaderboardRow[] = (payload.leaderboardRows ?? []).map((row) => {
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

    if (opts.sortBy) {
      const windowKey = opts.window ?? 'month';
      const direction = opts.order === 'asc' ? 1 : -1;
      mapped.sort((a, b) => {
        const valA =
          opts.sortBy === 'accountValue'
            ? a.accountValue
            : (a.windowPerformances[windowKey]?.[opts.sortBy!] ?? -Infinity);
        const valB =
          opts.sortBy === 'accountValue'
            ? b.accountValue
            : (b.windowPerformances[windowKey]?.[opts.sortBy!] ?? -Infinity);
        return (valA - valB) * direction;
      });
    }

    return mapped.slice(0, limit);
  }
}
