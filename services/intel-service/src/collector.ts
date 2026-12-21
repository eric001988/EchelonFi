import type { ClickHouseClient } from '@clickhouse/client';
import type { Redis } from 'ioredis';
import type { MarketSnapshotDto, NetworkMode } from '@echelonfi/contracts';
import { createHlClients, HlInfoReader } from '@echelonfi/hl-sdk';
import { AppError } from '@echelonfi/service-kit';
import type { IntelConfig } from './config.js';
import type { MediaIntelCollector } from './media-collector.js';

interface ClickHouseSnapshotRow {
  coin: string;
  network: NetworkMode;
  mark_px: string;
  mid_px: string | null;
  funding_rate: string;
  open_interest: string;
  day_ntl_vlm: string;
  volatility_1h: number | null;
  hl_cex_spread_bps: number | null;
  regime: MarketSnapshotDto['regime'];
  snapshot_time: string;
}

function toClickHouseDateTime64(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function formatFixedDecimal(raw: string | number | null | undefined, scale: number): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return '0';
  return num.toFixed(scale);
}

function redisCoinKey(network: NetworkMode, coin: string): string {
  return `echelon:intel:snapshot:${network}:${coin.toUpperCase()}`;
}

function redisLatestListKey(network: NetworkMode): string {
  return `echelon:intel:snapshots:${network}:latest`;
}

interface PriceSample {
  ts: number;
  px: number;
}

const MIN_VOL_SAMPLE_INTERVAL_MS = 10_000;

/** 根据时间序列对数收益率二次变差与 24h 基准估算 1h 实现波动率 */
function estimateVolatility1h(params: {
  history: PriceSample[];
  markPx: number;
  prevDayPx: number;
}): number {
  const { history, markPx, prevDayPx } = params;
  if (history.length >= 3) {
    const first = history[0]!;
    const last = history[history.length - 1]!;
    const totalDtSec = (last.ts - first.ts) / 1000;

    if (totalDtSec >= 60) {
      let sumSqReturns = 0;
      let validSteps = 0;
      for (let i = 1; i < history.length; i += 1) {
        const prev = history[i - 1]!;
        const curr = history[i]!;
        if (prev.px > 0 && curr.px > 0 && curr.ts > prev.ts) {
          const logRet = Math.log(curr.px / prev.px);
          sumSqReturns += logRet * logRet;
          validSteps += 1;
        }
      }
      if (validSteps >= 2) {
        const vol1h = Math.sqrt(sumSqReturns * (3600 / totalDtSec));
        return Number(vol1h.toFixed(6));
      }
    }
  }

  if (prevDayPx > 0 && markPx > 0) {
    const ret24h = Math.abs(markPx - prevDayPx) / prevDayPx;
    return Number((ret24h / Math.sqrt(24)).toFixed(6));
  }

  return 0;
}

/** 判定短线市场状态（regime） */
function classifyRegime(params: {
  markPx: number;
  prevDayPx: number;
  fundingRate: number;
  volatility1h: number;
}): MarketSnapshotDto['regime'] {
  const { markPx, prevDayPx, fundingRate, volatility1h } = params;
  const change24h = prevDayPx > 0 ? (markPx - prevDayPx) / prevDayPx : 0;
  const absFunding = Math.abs(fundingRate);

  if (volatility1h >= 0.03 || absFunding >= 0.0005 || Math.abs(change24h) >= 0.12) {
    return 'extreme';
  }
  if (change24h >= 0.02) {
    return 'uptrend';
  }
  if (change24h <= -0.02) {
    return 'downtrend';
  }
  return 'chop';
}

/** 市场情报采集器（ClickHouse 持久化 + Redis 热缓存） */
export class IntelCollector {
  private readonly clickhouse: ClickHouseClient;
  private readonly redis: Redis;
  private readonly config: IntelConfig;
  private readonly mediaCollector?: MediaIntelCollector;
  private readonly priceHistory = new Map<string, PriceSample[]>();

  constructor(
    clickhouse: ClickHouseClient,
    redis: Redis,
    config: IntelConfig,
    mediaCollector?: MediaIntelCollector,
  ) {
    this.clickhouse = clickhouse;
    this.redis = redis;
    this.config = config;
    this.mediaCollector = mediaCollector;
  }

  /** 采集 HL metaAndAssetCtxs 并写入 ClickHouse market_snapshots 与 Redis 缓存 */
  async collectAndPersist(options?: {
    network?: NetworkMode;
    extraCoins?: string[];
  }): Promise<{
    snapshots: MarketSnapshotDto[];
    fetchedAt: string;
    persistedCount: number;
  }> {
    const network = options?.network ?? this.config.pollNetwork;
    const { infoClient, config: hlConfig } = createHlClients({ network });
    const reader = new HlInfoReader(infoClient, hlConfig);
    const [meta, assetCtxs] = await reader.getMetaAndAssetCtxs();

    const targetCoinsSet = new Set<string>(
      [...this.config.whitelistCoins, ...(options?.extraCoins ?? [])].map((c) =>
        c.trim().toUpperCase(),
      ),
    );

    // 补充当前全网 24h 成交量靠前的主流活跃永续币种
    const ranked = meta.universe
      .map((u, idx) => ({
        coin: u.name.toUpperCase(),
        isDelisted: Boolean(u.isDelisted),
        ctx: assetCtxs[idx],
        vlm: Number(assetCtxs[idx]?.dayNtlVlm ?? 0),
      }))
      .filter((item) => !item.isDelisted && item.ctx !== undefined)
      .sort((a, b) => b.vlm - a.vlm);

    for (const item of ranked.slice(0, this.config.topVolumeCoinsLimit)) {
      targetCoinsSet.add(item.coin);
    }

    const now = new Date();
    const fetchedAt = now.toISOString();
    const chTime = toClickHouseDateTime64(now);

    const snapshots: MarketSnapshotDto[] = [];
    const chRows: ClickHouseSnapshotRow[] = [];

    for (let i = 0; i < meta.universe.length; i += 1) {
      const asset = meta.universe[i];
      const ctx = assetCtxs[i];
      if (!asset || !ctx || asset.isDelisted) continue;

      const coin = asset.name.toUpperCase();
      if (!targetCoinsSet.has(coin)) continue;

      const markPxNum = Number(ctx.markPx);
      const prevDayPxNum = Number(ctx.prevDayPx);
      const fundingNum = Number(ctx.funding);
      const oraclePxNum = Number(ctx.oraclePx);

      const histKey = `${network}:${coin}`;
      const history = this.priceHistory.get(histKey) ?? [];
      const nowMs = now.getTime();
      if (Number.isFinite(markPxNum) && markPxNum > 0) {
        const lastSample = history[history.length - 1];
        if (!lastSample || nowMs - lastSample.ts >= MIN_VOL_SAMPLE_INTERVAL_MS) {
          history.push({ ts: nowMs, px: markPxNum });
          if (history.length > 120) {
            history.shift();
          }
          this.priceHistory.set(histKey, history);
        }
      }

      const volatility1h = estimateVolatility1h({
        history,
        markPx: markPxNum,
        prevDayPx: prevDayPxNum,
      });

      // HL Mark-Oracle Proxy Basis (bps)；待 0.2.0 接入外部 CEX 现货行情后切换为真实 HL-CEX 价差
      const hlCexSpreadBps =
        Number.isFinite(oraclePxNum) && oraclePxNum > 0 && Number.isFinite(markPxNum)
          ? Number((((markPxNum - oraclePxNum) / oraclePxNum) * 10_000).toFixed(4))
          : null;

      const regime = classifyRegime({
        markPx: markPxNum,
        prevDayPx: prevDayPxNum,
        fundingRate: fundingNum,
        volatility1h,
      });

      const markPx = formatFixedDecimal(ctx.markPx, 10) ?? '0';
      const midPx = formatFixedDecimal(ctx.midPx, 10);
      const fundingRate = formatFixedDecimal(ctx.funding, 10) ?? '0';
      const openInterest = formatFixedDecimal(ctx.openInterest, 10) ?? '0';
      const dayNtlVlm = formatFixedDecimal(ctx.dayNtlVlm, 6) ?? '0';

      snapshots.push({
        coin,
        network,
        markPx,
        midPx,
        fundingRate,
        openInterest,
        dayNtlVlm,
        volatility1h,
        hlCexSpreadBps,
        regime,
        snapshotTime: fetchedAt,
      });

      chRows.push({
        coin,
        network,
        mark_px: markPx,
        mid_px: midPx,
        funding_rate: fundingRate,
        open_interest: openInterest,
        day_ntl_vlm: dayNtlVlm,
        volatility_1h: volatility1h,
        hl_cex_spread_bps: hlCexSpreadBps,
        regime,
        snapshot_time: chTime,
      });
    }

    if (chRows.length > 0) {
      await this.clickhouse.insert({
        table: 'market_snapshots',
        values: chRows,
        format: 'JSONEachRow',
      });

      const pipeline = this.redis.pipeline();
      for (const snap of snapshots) {
        pipeline.set(
          redisCoinKey(network, snap.coin),
          JSON.stringify(snap),
          'EX',
          this.config.redisTtlSec,
        );
      }
      pipeline.set(
        redisLatestListKey(network),
        JSON.stringify({ snapshots, fetchedAt }),
        'EX',
        this.config.redisTtlSec,
      );
      await pipeline.exec();
    }

    return {
      snapshots,
      fetchedAt,
      persistedCount: chRows.length,
    };
  }

  /** 获取最新市场快照列表（优先命中 Redis 热键，未命中降级查询 ClickHouse；testnet 无数据时自动回退 mainnet 情报） */
  async getSnapshots(params: {
    coins?: string[];
    network: NetworkMode;
  }): Promise<{ snapshots: MarketSnapshotDto[]; fetchedAt: string }> {
    const { coins, network } = params;
    const direct = await this.readSnapshotsForNetwork(network, coins);
    if (direct.snapshots.length > 0 || network === this.config.pollNetwork) {
      return direct;
    }
    return this.readSnapshotsForNetwork(this.config.pollNetwork, coins);
  }

  private async readSnapshotsForNetwork(
    network: NetworkMode,
    coins?: string[],
  ): Promise<{ snapshots: MarketSnapshotDto[]; fetchedAt: string }> {
    if (coins && coins.length > 0) {
      const normalized = [...new Set(coins.map((c) => c.trim().toUpperCase()).filter(Boolean))];
      const cachedRaw = await this.redis.mget(normalized.map((c) => redisCoinKey(network, c)));
      const found: MarketSnapshotDto[] = [];
      const missing: string[] = [];

      for (let i = 0; i < normalized.length; i += 1) {
        const raw = cachedRaw[i];
        const coin = normalized[i]!;
        if (raw) {
          found.push(JSON.parse(raw) as MarketSnapshotDto);
        } else {
          missing.push(coin);
        }
      }

      if (missing.length > 0) {
        const chFallback = await this.queryClickHouseSnapshots(network, missing);
        found.push(...chFallback);
      }

      return {
        snapshots: found,
        fetchedAt: new Date().toISOString(),
      };
    }

    const latestCached = await this.redis.get(redisLatestListKey(network));
    if (latestCached) {
      return JSON.parse(latestCached) as {
        snapshots: MarketSnapshotDto[];
        fetchedAt: string;
      };
    }

    const snapshots = await this.queryClickHouseSnapshots(network);
    return {
      snapshots,
      fetchedAt: new Date().toISOString(),
    };
  }

  /** 获取单个币种最新市场快照（testnet 无数据时自动回退 mainnet 情报） */
  async getSnapshotByCoin(coin: string, network: NetworkMode): Promise<MarketSnapshotDto> {
    const found = await this.readSnapshotByCoinForNetwork(coin, network);
    if (found) {
      return found;
    }
    if (network !== this.config.pollNetwork) {
      const fallback = await this.readSnapshotByCoinForNetwork(coin, this.config.pollNetwork);
      if (fallback) {
        return fallback;
      }
    }
    throw new AppError(
      'NOT_FOUND',
      `未找到币种 ${coin.trim().toUpperCase()} (${network}) 的行情快照`,
      404,
    );
  }

  private async readSnapshotByCoinForNetwork(
    coin: string,
    network: NetworkMode,
  ): Promise<MarketSnapshotDto | null> {
    const normalized = coin.trim().toUpperCase();
    const cached = await this.redis.get(redisCoinKey(network, normalized));
    if (cached) {
      return JSON.parse(cached) as MarketSnapshotDto;
    }

    const rows = await this.queryClickHouseSnapshots(network, [normalized]);
    const found = rows[0];
    if (!found) {
      return null;
    }

    await this.redis.set(
      redisCoinKey(network, normalized),
      JSON.stringify(found),
      'EX',
      this.config.redisTtlSec,
    );
    return found;
  }

  /** 聚合当前全局市场风险状态 */
  async getGlobalRisk(network: NetworkMode): Promise<{
    riskLevel: 'normal' | 'elevated' | 'extreme';
    globalRiskLevel: 'normal' | 'elevated' | 'extreme';
    inMacroEventWindow: boolean;
    activeEventSummary: string | null;
    highVolCoins: string[];
    extremeFundingCoins: string[];
    totalCoins: number;
    updatedAt: string;
    updatedAtMs: number;
  }> {
    const { snapshots, fetchedAt } = await this.getSnapshots({ network });
    const highVolCoins: string[] = [];
    const extremeFundingCoins: string[] = [];

    for (const s of snapshots) {
      const vol = s.volatility1h ?? 0;
      const funding = Math.abs(Number(s.fundingRate));
      if (s.regime === 'extreme' || vol >= 0.03) {
        highVolCoins.push(s.coin);
      }
      if (Number.isFinite(funding) && funding >= 0.0005) {
        extremeFundingCoins.push(s.coin);
      }
    }

    let riskLevel: 'normal' | 'elevated' | 'extreme' = 'normal';
    if (extremeFundingCoins.length >= 2 || highVolCoins.length >= 3) {
      riskLevel = 'extreme';
    } else if (extremeFundingCoins.length >= 1 || highVolCoins.length >= 1) {
      riskLevel = 'elevated';
    }

    const updatedAtMs = Date.parse(fetchedAt) || Date.now();
    const summaryParts: string[] = [];
    if (highVolCoins.length > 0) {
      summaryParts.push(`高波动币种: ${highVolCoins.slice(0, 5).join(', ')}`);
    }
    if (extremeFundingCoins.length > 0) {
      summaryParts.push(`极端资金费: ${extremeFundingCoins.slice(0, 5).join(', ')}`);
    }

    let inMacroEventWindow = false;
    if (this.mediaCollector) {
      try {
        const pit = await this.mediaCollector.queryPitAnonymizedIntel({
          asOfMs: updatedAtMs,
          windowMs: 6 * 3_600_000,
          assetClass: 'major',
          coin: 'BTC',
        });
        inMacroEventWindow = pit.inMacroEventWindow;
        if (pit.maxSeverity >= 4) {
          riskLevel = 'extreme';
        } else if (pit.inMacroEventWindow && riskLevel === 'normal') {
          riskLevel = 'elevated';
        }
        if (pit.dominantEventCategory !== 'none' && pit.maxSeverity >= 2) {
          summaryParts.push(
            `近6h匿名情报事件: ${pit.dominantEventCategory}(severity=${pit.maxSeverity}, count=${pit.distinctEventCount})`,
          );
        }
      } catch {
        // 匿名情报视图暂不可用时静默降级，不阻断原有风险接口
      }
    }

    return {
      riskLevel,
      globalRiskLevel: riskLevel,
      inMacroEventWindow,
      activeEventSummary: summaryParts.length > 0 ? summaryParts.join('；') : null,
      highVolCoins,
      extremeFundingCoins,
      totalCoins: snapshots.length,
      updatedAt: new Date(updatedAtMs).toISOString(),
      updatedAtMs,
    };
  }

  private async queryClickHouseSnapshots(
    network: NetworkMode,
    coins?: string[],
  ): Promise<MarketSnapshotDto[]> {
    const hasCoins = Boolean(coins && coins.length > 0);
    const query = `
      SELECT
        coin,
        network,
        toString(mark_px) AS mark_px,
        if(isNull(mid_px), NULL, toString(mid_px)) AS mid_px,
        toString(funding_rate) AS funding_rate,
        toString(open_interest) AS open_interest,
        toString(day_ntl_vlm) AS day_ntl_vlm,
        volatility_1h,
        hl_cex_spread_bps,
        regime,
        formatDateTime(snapshot_time, '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS snapshot_time
      FROM market_snapshots
      WHERE network = {network:String}
        ${hasCoins ? 'AND coin IN {coins:Array(String)}' : ''}
      ORDER BY snapshot_time DESC
      LIMIT 1 BY coin
    `;

    const resultSet = await this.clickhouse.query({
      query,
      query_params: {
        network,
        ...(hasCoins ? { coins } : {}),
      },
      format: 'JSONEachRow',
    });

    const rows = await resultSet.json<ClickHouseSnapshotRow>();
    return rows.map((row) => ({
      coin: row.coin,
      network: row.network,
      markPx: row.mark_px,
      midPx: row.mid_px,
      fundingRate: row.funding_rate,
      openInterest: row.open_interest,
      dayNtlVlm: row.day_ntl_vlm,
      volatility1h: row.volatility_1h,
      hlCexSpreadBps: row.hl_cex_spread_bps,
      regime: row.regime ?? 'unknown',
      snapshotTime: row.snapshot_time,
    }));
  }
}
