/// <reference path="../types/ws.d.ts" />
import WebSocket, { type RawData } from 'ws';
import type { NetworkMode } from '@echelonfi/contracts';
import { getHlNetworkConfig } from '@echelonfi/hl-sdk';
import {
  DEFAULT_SYNC_CONCURRENCY,
  runConcurrentPool,
  type HlRestClient,
  type RawMetaAndAssetCtxsResponse,
} from './rate-limiter.js';
import {
  defaultLog,
  formatDecimal,
  type ClickHouseLike,
  type HlMarketTradeSliceRow,
  type LogFn,
  type PgPoolLike,
  type SliceAssetClass,
  type SliceCoinTier,
  type SliceUniverseCoin,
} from './types.js';

/** 15 个永久锚定核心永续币种（强制含 BTC/ETH/SOL） */
export const CORE_ANCHOR_COINS = [
  'BTC',
  'ETH',
  'SOL',
  'HYPE',
  'XRP',
  'DOGE',
  'BNB',
  'SUI',
  'ADA',
  'LTC',
  'AVAX',
  'LINK',
  'AAVE',
  'UNI',
  'ARB',
] as const;

const CORE_ANCHOR_SET = new Set<string>(CORE_ANCHOR_COINS);
const MAJOR_COIN_SET = new Set<string>(['BTC', 'ETH', 'SOL']);
const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

/** 判定币种资产大类：BTC/ETH/SOL 为 major，含 ':' 为 HIP-3，其余为 altcoin */
export function classifyAssetClass(coin: string): SliceAssetClass {
  if (MAJOR_COIN_SET.has(coin)) return 'major';
  if (coin.includes(':')) return 'HIP-3';
  return 'altcoin';
}

function normalizeCoinWithDex(rawName: string, dex: string): string {
  const trimmed = rawName.trim();
  if (!dex) return trimmed;
  return trimmed.includes(':') ? trimmed : `${dex}:${trimmed}`;
}

/**
 * 从原生 metaAndAssetCtxs 选出 Top N（默认 30）核心永续币种（保留原生大小写）
 */
export function selectTopUniverseCoins(
  raw: RawMetaAndAssetCtxsResponse,
  network: NetworkMode,
  topLimit = 30,
): {
  selected: SliceUniverseCoin[];
  allMarketCtxByCoin: Map<string, SliceUniverseCoin>;
} {
  const [meta, ctxs] = raw;
  const allMarketCtxByCoin = new Map<string, SliceUniverseCoin>();
  const anchors: SliceUniverseCoin[] = [];
  const others: SliceUniverseCoin[] = [];

  for (let i = 0; i < meta.universe.length; i += 1) {
    const asset = meta.universe[i];
    const ctx = ctxs[i];
    if (!asset || !ctx || asset.isDelisted) continue;

    const markPx = Number(ctx.markPx ?? ctx.oraclePx ?? 0);
    const dayNtlVlmUsd = Number(ctx.dayNtlVlm ?? 0);
    const oiContracts = Number(ctx.openInterest ?? 0);
    const openInterestUsd =
      Number.isFinite(oiContracts) && Number.isFinite(markPx) && markPx > 0
        ? oiContracts * markPx
        : 0;
    const maxLevNum = Number(asset.maxLeverage);
    const szDecNum = Number(asset.szDecimals);

    const tier: SliceCoinTier = CORE_ANCHOR_SET.has(asset.name)
      ? 'core_anchor'
      : 'dynamic_top30';
    const item: SliceUniverseCoin = {
      network,
      coin: asset.name,
      tier,
      assetClass: classifyAssetClass(asset.name),
      dex: '',
      marketType: 'perp',
      isDelisted: false,
      isActive: true,
      dayNtlVlmUsd: Number.isFinite(dayNtlVlmUsd) ? dayNtlVlmUsd : 0,
      openInterestUsd: Number.isFinite(openInterestUsd) ? openInterestUsd : 0,
      maxLeverage: Number.isFinite(maxLevNum) && maxLevNum > 0 ? Math.trunc(maxLevNum) : null,
      szDecimals: Number.isFinite(szDecNum) && szDecNum >= 0 ? Math.trunc(szDecNum) : null,
      markPx: Number.isFinite(markPx) && markPx > 0 ? markPx : 0,
    };

    allMarketCtxByCoin.set(asset.name, item);
    if (tier === 'core_anchor') {
      anchors.push(item);
    } else {
      others.push(item);
    }
  }

  const anchorOrder = new Map<string, number>(CORE_ANCHOR_COINS.map((c, idx) => [c, idx]));
  anchors.sort((a, b) => (anchorOrder.get(a.coin) ?? 999) - (anchorOrder.get(b.coin) ?? 999));
  others.sort(
    (a, b) => b.dayNtlVlmUsd + b.openInterestUsd - (a.dayNtlVlmUsd + a.openInterestUsd),
  );

  const remain = Math.max(0, topLimit - anchors.length);
  const selected = [...anchors, ...others.slice(0, remain)];
  return { selected, allMarketCtxByCoin };
}

export interface Hip3DexUniverseInput {
  dex: string;
  response: RawMetaAndAssetCtxsResponse;
}

export interface FullUniverseSelection {
  activeCoins: SliceUniverseCoin[];
  delistedCoins: string[];
  nativeActiveCount: number;
  hip3ActiveCount: number;
  allMarketCtxByCoin: Map<string, SliceUniverseCoin>;
  markPricesByCoin: Map<string, number>;
}

/**
 * 构建全量在交易永续宇宙（原生永续 + 全部 HIP-3 DEX）：
 * - 原生永续：15 core_anchor + 15 dynamic_top30 + 其余全部在交易标 full_perp_native
 * - 全部 HIP-3 DEX：所有未下架合约标 full_perp_hip3（保留精确 dex 与原生大小写）
 * - 自动过滤并记录 isDelisted === true 的下架合约，支撑动态上下架追踪
 */
export function selectFullPerpUniverseCoins(params: {
  nativeResponse: RawMetaAndAssetCtxsResponse;
  hip3DexResponses: Hip3DexUniverseInput[];
  network: NetworkMode;
  topLimit?: number;
}): FullUniverseSelection {
  const topLimit = params.topLimit ?? 30;
  const allMarketCtxByCoin = new Map<string, SliceUniverseCoin>();
  const markPricesByCoin = new Map<string, number>();
  const delistedSet = new Set<string>();

  const anchors: SliceUniverseCoin[] = [];
  const nativeOthers: SliceUniverseCoin[] = [];
  const hip3Coins: SliceUniverseCoin[] = [];

  // 1) 原生永续
  const [nativeMeta, nativeCtxs] = params.nativeResponse;
  for (let i = 0; i < nativeMeta.universe.length; i += 1) {
    const asset = nativeMeta.universe[i];
    const ctx = nativeCtxs[i];
    if (!asset) continue;
    const coin = asset.name.trim();
    if (!coin) continue;
    if (asset.isDelisted) {
      delistedSet.add(coin);
      continue;
    }

    const markPx = Number(ctx?.markPx ?? ctx?.oraclePx ?? 0);
    const dayNtlVlmUsd = Number(ctx?.dayNtlVlm ?? 0);
    const oiContracts = Number(ctx?.openInterest ?? 0);
    const openInterestUsd =
      Number.isFinite(oiContracts) && Number.isFinite(markPx) && markPx > 0
        ? oiContracts * markPx
        : 0;
    const maxLevNum = Number(asset.maxLeverage);
    const szDecNum = Number(asset.szDecimals);

    const item: SliceUniverseCoin = {
      network: params.network,
      coin,
      tier: CORE_ANCHOR_SET.has(coin) ? 'core_anchor' : 'full_perp_native',
      assetClass: classifyAssetClass(coin),
      dex: '',
      marketType: 'perp',
      isDelisted: false,
      isActive: true,
      dayNtlVlmUsd: Number.isFinite(dayNtlVlmUsd) ? dayNtlVlmUsd : 0,
      openInterestUsd: Number.isFinite(openInterestUsd) ? openInterestUsd : 0,
      maxLeverage: Number.isFinite(maxLevNum) && maxLevNum > 0 ? Math.trunc(maxLevNum) : null,
      szDecimals: Number.isFinite(szDecNum) && szDecNum >= 0 ? Math.trunc(szDecNum) : null,
      markPx: Number.isFinite(markPx) && markPx > 0 ? markPx : 0,
    };

    if (item.tier === 'core_anchor') {
      anchors.push(item);
    } else {
      nativeOthers.push(item);
    }
  }

  const anchorOrder = new Map<string, number>(CORE_ANCHOR_COINS.map((c, idx) => [c, idx]));
  anchors.sort((a, b) => (anchorOrder.get(a.coin) ?? 999) - (anchorOrder.get(b.coin) ?? 999));
  nativeOthers.sort(
    (a, b) => b.dayNtlVlmUsd + b.openInterestUsd - (a.dayNtlVlmUsd + a.openInterestUsd),
  );

  const dynamicSlots = Math.max(0, topLimit - anchors.length);
  for (let i = 0; i < nativeOthers.length; i += 1) {
    if (i < dynamicSlots) {
      nativeOthers[i]!.tier = 'dynamic_top30';
    } else {
      nativeOthers[i]!.tier = 'full_perp_native';
    }
  }

  // 2) 全部 HIP-3 DEX 永续
  for (const dexEntry of params.hip3DexResponses) {
    const dex = dexEntry.dex.trim();
    if (!dex) continue;
    const [meta, ctxs] = dexEntry.response;
    for (let i = 0; i < meta.universe.length; i += 1) {
      const asset = meta.universe[i];
      const ctx = ctxs[i];
      if (!asset) continue;
      const coin = normalizeCoinWithDex(asset.name, dex);
      if (!coin) continue;
      if (asset.isDelisted) {
        delistedSet.add(coin);
        continue;
      }

      const markPx = Number(ctx?.markPx ?? ctx?.oraclePx ?? 0);
      const dayNtlVlmUsd = Number(ctx?.dayNtlVlm ?? 0);
      const oiContracts = Number(ctx?.openInterest ?? 0);
      const openInterestUsd =
        Number.isFinite(oiContracts) && Number.isFinite(markPx) && markPx > 0
          ? oiContracts * markPx
          : 0;
      const maxLevNum = Number(asset.maxLeverage);
      const szDecNum = Number(asset.szDecimals);

      hip3Coins.push({
        network: params.network,
        coin,
        tier: 'full_perp_hip3',
        assetClass: 'HIP-3',
        dex,
        marketType: 'hip3_perp',
        isDelisted: false,
        isActive: true,
        dayNtlVlmUsd: Number.isFinite(dayNtlVlmUsd) ? dayNtlVlmUsd : 0,
        openInterestUsd: Number.isFinite(openInterestUsd) ? openInterestUsd : 0,
        maxLeverage: Number.isFinite(maxLevNum) && maxLevNum > 0 ? Math.trunc(maxLevNum) : null,
        szDecimals: Number.isFinite(szDecNum) && szDecNum >= 0 ? Math.trunc(szDecNum) : null,
        markPx: Number.isFinite(markPx) && markPx > 0 ? markPx : 0,
      });
    }
  }

  hip3Coins.sort(
    (a, b) => b.dayNtlVlmUsd + b.openInterestUsd - (a.dayNtlVlmUsd + a.openInterestUsd),
  );

  // 去重（按精确原生币名）
  const activeCoins: SliceUniverseCoin[] = [];
  for (const item of [...anchors, ...nativeOthers, ...hip3Coins]) {
    if (allMarketCtxByCoin.has(item.coin)) continue;
    allMarketCtxByCoin.set(item.coin, item);
    if (item.markPx > 0) {
      markPricesByCoin.set(item.coin, item.markPx);
    }
    delistedSet.delete(item.coin);
    activeCoins.push(item);
  }

  return {
    activeCoins,
    delistedCoins: [...delistedSet],
    nativeActiveCount: anchors.length + nativeOthers.length,
    hip3ActiveCount: activeCoins.length - (anchors.length + nativeOthers.length),
    allMarketCtxByCoin,
    markPricesByCoin,
  };
}

export interface SyncFullUniverseResult {
  totalActiveCoins: number;
  nativeActiveCount: number;
  hip3ActiveCount: number;
  dexNames: string[];
  delistedMarkedCount: number;
  selectedCoins: SliceUniverseCoin[];
  allMarketCtxByCoin: Map<string, SliceUniverseCoin>;
  markPricesByCoin: Map<string, number>;
}

/**
 * 动态全量发现并同步全部在交易永续（原生 + 全部 HIP-3 DEX，~371+ 个）至 PG data_center.slice_universe_coins：
 * - 并发调用 metaAndAssetCtxs + perpDexs + 各 HIP-3 DEX metaAndAssetCtxs(dex)
 * - 保留既有 whale_position_pinned / candidate_backfill_pinned 的置顶优先级
 * - 自动将下架或消失的币种标记为 is_delisted = TRUE, is_active = FALSE
 */
export async function syncFullPerpUniverse(params: {
  hlClient: HlRestClient;
  pg: PgPoolLike;
  network: NetworkMode;
  topLimit?: number;
  concurrency?: number;
  onLog?: LogFn;
}): Promise<SyncFullUniverseResult> {
  const onLog = params.onLog ?? defaultLog;
  const topLimit = params.topLimit ?? 30;
  const concurrency = Math.max(1, params.concurrency ?? DEFAULT_SYNC_CONCURRENCY);

  const [nativeResponse, rawDexs] = await Promise.all([
    params.hlClient.getMetaAndAssetCtxs(),
    params.hlClient.getPerpDexs().catch((err: unknown) => {
      onLog('warn', '拉取 HL perpDexs 失败，本次将仅刷新原生永续宇宙', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }),
  ]);

  const dexNames = (Array.isArray(rawDexs) ? rawDexs : [])
    .filter((d): d is { name: string } => Boolean(d && typeof d === 'object' && typeof d.name === 'string' && d.name.trim().length > 0))
    .map((d) => d.name.trim());

  const hip3DexResponses: Hip3DexUniverseInput[] = [];
  await runConcurrentPool(dexNames, concurrency, async (dex) => {
    try {
      const response = await params.hlClient.getMetaAndAssetCtxs(dex);
      if (Array.isArray(response) && response[0]?.universe) {
        hip3DexResponses.push({ dex, response });
      }
    } catch (err) {
      onLog('warn', `拉取 HIP-3 DEX 宇宙失败已跳过: ${dex}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const selection = selectFullPerpUniverseCoins({
    nativeResponse,
    hip3DexResponses,
    network: params.network,
    topLimit,
  });

  if (selection.activeCoins.length === 0) {
    throw new Error('HL 全量永续宇宙发现为空');
  }

  // 分批 100 条 multi-values 写入 PG，保留 pinned tier 不被降级为 full_perp_*
  const CHUNK = 100;
  for (let i = 0; i < selection.activeCoins.length; i += CHUNK) {
    const chunk = selection.activeCoins.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const tuples: string[] = [];

    for (let j = 0; j < chunk.length; j += 1) {
      const item = chunk[j]!;
      const b = j * 12;
      tuples.push(
        `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, FALSE, TRUE, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}, $${b + 11}, $${b + 12}, NOW())`,
      );
      values.push(
        item.network,
        item.coin,
        item.tier,
        item.assetClass,
        item.dex,
        item.marketType,
        formatDecimal(item.dayNtlVlmUsd, 2),
        formatDecimal(item.openInterestUsd, 2),
        item.dayNtlVlmUsd,
        item.openInterestUsd,
        item.maxLeverage,
        item.szDecimals,
      );
    }

    await params.pg.query(
      `INSERT INTO data_center.slice_universe_coins (
         network, coin, tier, asset_class, dex, market_type, is_delisted, is_active,
         day_ntl_vlm_usd, open_interest_usd, day_ntl_vlm, open_interest,
         max_leverage, sz_decimals, updated_at
       ) VALUES ${tuples.join(',\n')}
       ON CONFLICT (network, coin) DO UPDATE SET
         tier = CASE
           WHEN EXCLUDED.tier IN ('core_anchor', 'dynamic_top30') THEN EXCLUDED.tier
           WHEN data_center.slice_universe_coins.tier IN ('whale_position_pinned', 'candidate_backfill_pinned')
             THEN data_center.slice_universe_coins.tier
           ELSE EXCLUDED.tier
         END,
         asset_class = EXCLUDED.asset_class,
         dex = EXCLUDED.dex,
         market_type = EXCLUDED.market_type,
         is_delisted = FALSE,
         is_active = TRUE,
         day_ntl_vlm_usd = EXCLUDED.day_ntl_vlm_usd,
         open_interest_usd = EXCLUDED.open_interest_usd,
         day_ntl_vlm = EXCLUDED.day_ntl_vlm,
         open_interest = EXCLUDED.open_interest,
         max_leverage = EXCLUDED.max_leverage,
         sz_decimals = COALESCE(EXCLUDED.sz_decimals, data_center.slice_universe_coins.sz_decimals),
         updated_at = NOW()`,
      values,
    );
  }

  // 动态追踪下架：若本次全部 DEX 均拉取成功，则将不再在交易列表中的旧币标为 is_delisted = TRUE, is_active = FALSE
  let delistedMarkedCount = 0;
  if (hip3DexResponses.length === dexNames.length) {
    const activeNames = selection.activeCoins.map((c) => c.coin);
    const delistRes = await params.pg.query(
      `UPDATE data_center.slice_universe_coins
          SET is_delisted = TRUE, is_active = FALSE, updated_at = NOW()
        WHERE network = $1
          AND is_active = TRUE
          AND NOT (coin = ANY($2::text[]))`,
      [params.network, activeNames],
    );
    delistedMarkedCount = Number(delistRes.rowCount ?? 0);
  } else if (selection.delistedCoins.length > 0) {
    const delistRes = await params.pg.query(
      `UPDATE data_center.slice_universe_coins
          SET is_delisted = TRUE, is_active = FALSE, updated_at = NOW()
        WHERE network = $1
          AND coin = ANY($2::text[])`,
      [params.network, selection.delistedCoins],
    );
    delistedMarkedCount = Number(delistRes.rowCount ?? 0);
  }

  onLog('info', '全量在交易永续宇宙（原生 + HIP-3）同步完成', {
    network: params.network,
    totalActiveCoins: selection.activeCoins.length,
    nativeActiveCount: selection.nativeActiveCount,
    hip3ActiveCount: selection.hip3ActiveCount,
    dexCount: dexNames.length,
    dexNames,
    delistedMarkedCount,
  });

  return {
    totalActiveCoins: selection.activeCoins.length,
    nativeActiveCount: selection.nativeActiveCount,
    hip3ActiveCount: selection.hip3ActiveCount,
    dexNames,
    delistedMarkedCount,
    selectedCoins: selection.activeCoins,
    allMarketCtxByCoin: selection.allMarketCtxByCoin,
    markPricesByCoin: selection.markPricesByCoin,
  };
}

/** 兼容入口：默认执行全量宇宙同步 */
export async function syncUniverseTopCoins(params: {
  hlClient: HlRestClient;
  pg: PgPoolLike;
  network: NetworkMode;
  topLimit?: number;
  concurrency?: number;
  onLog?: LogFn;
}): Promise<SyncFullUniverseResult> {
  return syncFullPerpUniverse(params);
}

/**
 * 写入 Stage 4C（candidate_backfill_pinned）或白名单持仓置顶（whale_position_pinned）币种；
 * 已属于 core_anchor / dynamic_top30 的币种保持原有 tier 不降级。
 */
export async function upsertPinnedUniverseCoins(params: {
  pg: PgPoolLike;
  network: NetworkMode;
  coins: string[];
  tier: 'whale_position_pinned' | 'candidate_backfill_pinned';
  allMarketCtxByCoin?: Map<string, SliceUniverseCoin>;
}): Promise<string[]> {
  const insertedOrUpdated: string[] = [];

  for (const rawCoin of params.coins) {
    const coin = rawCoin.trim();
    if (!coin) continue;
    const ctx = params.allMarketCtxByCoin?.get(coin);
    const assetClass = ctx?.assetClass ?? classifyAssetClass(coin);
    const dex = ctx?.dex ?? (coin.includes(':') ? coin.split(':')[0]! : '');
    const marketType = ctx?.marketType ?? (coin.includes(':') ? 'hip3_perp' : 'perp');
    const dayNtlVlm = ctx?.dayNtlVlmUsd ?? 0;
    const oiUsd = ctx?.openInterestUsd ?? 0;
    const maxLev = ctx?.maxLeverage ?? 10;
    const szDecimals = ctx?.szDecimals ?? null;

    await params.pg.query(
      `INSERT INTO data_center.slice_universe_coins (
         network, coin, tier, asset_class, dex, market_type, is_delisted, is_active,
         day_ntl_vlm_usd, open_interest_usd, day_ntl_vlm, open_interest,
         max_leverage, sz_decimals, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, FALSE, TRUE, $7, $8, $9, $10, $11, $12, NOW())
       ON CONFLICT (network, coin) DO UPDATE SET
         tier = CASE
           WHEN data_center.slice_universe_coins.tier IN ('core_anchor', 'dynamic_top30')
             THEN data_center.slice_universe_coins.tier
           ELSE EXCLUDED.tier
         END,
         asset_class = EXCLUDED.asset_class,
         dex = CASE WHEN EXCLUDED.dex <> '' THEN EXCLUDED.dex ELSE data_center.slice_universe_coins.dex END,
         market_type = EXCLUDED.market_type,
         is_active = TRUE,
         day_ntl_vlm_usd = CASE WHEN EXCLUDED.day_ntl_vlm_usd > 0 THEN EXCLUDED.day_ntl_vlm_usd ELSE data_center.slice_universe_coins.day_ntl_vlm_usd END,
         open_interest_usd = CASE WHEN EXCLUDED.open_interest_usd > 0 THEN EXCLUDED.open_interest_usd ELSE data_center.slice_universe_coins.open_interest_usd END,
         day_ntl_vlm = CASE WHEN EXCLUDED.day_ntl_vlm > 0 THEN EXCLUDED.day_ntl_vlm ELSE data_center.slice_universe_coins.day_ntl_vlm END,
         open_interest = CASE WHEN EXCLUDED.open_interest > 0 THEN EXCLUDED.open_interest ELSE data_center.slice_universe_coins.open_interest END,
         max_leverage = COALESCE(EXCLUDED.max_leverage, data_center.slice_universe_coins.max_leverage),
         sz_decimals = COALESCE(EXCLUDED.sz_decimals, data_center.slice_universe_coins.sz_decimals),
         updated_at = NOW()`,
      [
        params.network,
        coin,
        params.tier,
        assetClass,
        dex,
        marketType,
        formatDecimal(dayNtlVlm, 2),
        formatDecimal(oiUsd, 2),
        dayNtlVlm,
        oiUsd,
        maxLev,
        szDecimals,
      ],
    );
    insertedOrUpdated.push(coin);
  }

  return insertedOrUpdated;
}

/** 读取当前 PG 中活跃且未下架的切片币种（按 P0 → P1 优先级与成交额降序） */
export async function listActiveSliceCoins(
  pg: PgPoolLike,
  network: NetworkMode,
  tiers?: SliceCoinTier[],
): Promise<
  Array<{
    coin: string;
    tier: SliceCoinTier;
    assetClass: SliceAssetClass;
    dex: string;
    marketType: 'perp' | 'hip3_perp';
  }>
> {
  const orderSql = `ORDER BY CASE tier
      WHEN 'core_anchor' THEN 1
      WHEN 'dynamic_top30' THEN 2
      WHEN 'whale_position_pinned' THEN 3
      WHEN 'candidate_backfill_pinned' THEN 4
      WHEN 'full_perp_native' THEN 5
      ELSE 6
    END, COALESCE(day_ntl_vlm, day_ntl_vlm_usd::double precision, 0) DESC, coin ASC`;

  const res =
    tiers && tiers.length > 0
      ? await pg.query<{
          coin: string;
          tier: SliceCoinTier;
          asset_class: SliceAssetClass;
          dex: string | null;
          market_type: string | null;
        }>(
          `SELECT coin, tier, asset_class, dex, market_type
             FROM data_center.slice_universe_coins
            WHERE network = $1 AND is_active = TRUE AND is_delisted = FALSE AND tier = ANY($2::text[])
            ${orderSql}`,
          [network, tiers],
        )
      : await pg.query<{
          coin: string;
          tier: SliceCoinTier;
          asset_class: SliceAssetClass;
          dex: string | null;
          market_type: string | null;
        }>(
          `SELECT coin, tier, asset_class, dex, market_type
             FROM data_center.slice_universe_coins
            WHERE network = $1 AND is_active = TRUE AND is_delisted = FALSE
            ${orderSql}`,
          [network],
        );

  return res.rows.map((r) => ({
    coin: r.coin,
    tier: r.tier,
    assetClass: r.asset_class,
    dex: r.dex ?? '',
    marketType: r.market_type === 'hip3_perp' ? 'hip3_perp' : 'perp',
  }));
}

/** 判断 WS trades 成交是否属于订阅首包/滞后历史快照 */
export function isWsTradeSnapshot(params: {
  tradeTimeMs: number;
  subscribedAtMs: number;
  isFirstMessageForCoin: boolean;
  snapshotGraceMs?: number;
}): boolean {
  const graceMs = params.snapshotGraceMs ?? 10_000;
  return params.isFirstMessageForCoin || params.tradeTimeMs < params.subscribedAtMs - graceMs;
}

/** 将单笔 HL WS trade 规范化为 hl_market_trades_slice 行 */
export function buildMarketTradeSliceRow(params: {
  network: NetworkMode;
  coin: string;
  tid: number;
  side: 'B' | 'A';
  px: string;
  sz: string;
  users?: unknown;
  hash?: string;
  fillTimeMs: number;
  ingestedAtMs: number;
  isSnapshot: boolean;
  source?: string;
}): HlMarketTradeSliceRow {
  const users = Array.isArray(params.users) ? params.users : [];
  const buyer =
    typeof users[0] === 'string' && EVM_ADDRESS_RE.test(users[0]) ? users[0].toLowerCase() : '';
  const seller =
    typeof users[1] === 'string' && EVM_ADDRESS_RE.test(users[1]) ? users[1].toLowerCase() : '';
  const takerAddress = params.side === 'B' ? buyer : seller;
  const makerAddress = params.side === 'B' ? seller : buyer;
  const notionalUsd = Number(params.px) * Number(params.sz);

  return {
    network: params.network,
    coin: params.coin,
    tid: Math.trunc(params.tid),
    side: params.side,
    px: formatDecimal(params.px, 10),
    sz: formatDecimal(params.sz, 10),
    notional_usd: formatDecimal(notionalUsd, 6),
    buyer,
    seller,
    taker_address: takerAddress,
    maker_address: makerAddress,
    hash: typeof params.hash === 'string' ? params.hash : '',
    fill_time_ms: Math.trunc(params.fillTimeMs),
    ingested_at_ms: Math.trunc(params.ingestedAtMs),
    is_ws_snapshot: params.isSnapshot ? 1 : 0,
    source: params.source ?? 'hl_official_ws',
  };
}

interface RawWsTradeItem {
  coin?: unknown;
  side?: unknown;
  px?: unknown;
  sz?: unknown;
  time?: unknown;
  tid?: unknown;
  hash?: unknown;
  users?: unknown;
}

/** 一次性定时 WS 切片采流（用于冷启动 CLI 补充，结束立即关闭连接不留后台进程） */
export async function captureRealtimeTradesSlice(params: {
  ch: ClickHouseLike;
  network: NetworkMode;
  coins: string[];
  durationSeconds?: number;
  onLog?: LogFn;
}): Promise<{
  durationSeconds: number;
  totalTrades: number;
  snapshotTrades: number;
  realtimeTrades: number;
  distinctAddresses: number;
}> {
  const onLog = params.onLog ?? defaultLog;
  const durationSeconds = Math.max(5, params.durationSeconds ?? 60);
  const hlCfg = getHlNetworkConfig(params.network);

  const buffer: HlMarketTradeSliceRow[] = [];
  const seenAddresses = new Set<string>();
  const coinSubscribedAtMs = new Map<string, number>();
  const seenFirstMessageCoins = new Set<string>();

  let totalTrades = 0;
  let snapshotTrades = 0;
  let realtimeTrades = 0;
  let flushing: Promise<void> = Promise.resolve();

  const flushBatch = async (forceAll = false): Promise<void> => {
    if (buffer.length === 0) return;
    const rows = forceAll ? buffer.splice(0, buffer.length) : buffer.splice(0, 500);
    if (rows.length === 0) return;
    await params.ch.insert({
      table: 'echelonfi.hl_market_trades_slice',
      values: rows,
      format: 'JSONEachRow',
    });
  };

  onLog('info', `启动限时实时 WS trades 切片采流 (${durationSeconds}s)`, {
    network: params.network,
    coins: params.coins.length,
    wsUrl: hlCfg.wsUrl,
  });

  await new Promise<void>((resolve) => {
    const ws = new WebSocket(hlCfg.wsUrl);
    let done = false;
    let pingTimer: NodeJS.Timeout | null = null;
    let flushTimer: NodeJS.Timeout | null = null;
    let stopTimer: NodeJS.Timeout | null = null;

    const finish = (): void => {
      if (done) return;
      done = true;
      if (pingTimer) clearInterval(pingTimer);
      if (flushTimer) clearInterval(flushTimer);
      if (stopTimer) clearTimeout(stopTimer);
      ws.removeAllListeners();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'capture complete');
      }
      resolve();
    };

    ws.on('open', () => {
      const subAt = Date.now();
      for (const coin of params.coins) {
        coinSubscribedAtMs.set(coin, subAt);
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
      }
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ method: 'ping' }));
        }
      }, 20_000);
    });

    ws.on('message', (raw: RawData) => {
      const receivedAtMs = Date.now();
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      let parsed: { channel?: string; data?: unknown };
      try {
        parsed = JSON.parse(text) as { channel?: string; data?: unknown };
      } catch {
        return;
      }
      if (parsed.channel !== 'trades' || !Array.isArray(parsed.data)) return;

      const items = parsed.data as RawWsTradeItem[];
      const batchCoinsSeen = new Set<string>();
      for (const item of items) {
        if (
          !item ||
          typeof item.coin !== 'string' ||
          (item.side !== 'B' && item.side !== 'A') ||
          typeof item.px !== 'string' ||
          typeof item.sz !== 'string' ||
          typeof item.tid !== 'number' ||
          typeof item.time !== 'number'
        ) {
          continue;
        }
        const firstForCoin = !seenFirstMessageCoins.has(item.coin);
        batchCoinsSeen.add(item.coin);
        const subAt = coinSubscribedAtMs.get(item.coin) ?? receivedAtMs;
        const snapshot = isWsTradeSnapshot({
          tradeTimeMs: item.time,
          subscribedAtMs: subAt,
          isFirstMessageForCoin: firstForCoin,
        });
        const row = buildMarketTradeSliceRow({
          network: params.network,
          coin: item.coin,
          tid: item.tid,
          side: item.side,
          px: item.px,
          sz: item.sz,
          users: item.users,
          hash: typeof item.hash === 'string' ? item.hash : '',
          fillTimeMs: item.time,
          ingestedAtMs: receivedAtMs,
          isSnapshot: snapshot,
        });
        buffer.push(row);
        totalTrades += 1;
        if (snapshot) {
          snapshotTrades += 1;
        } else {
          realtimeTrades += 1;
        }
        if (row.buyer) seenAddresses.add(row.buyer);
        if (row.seller) seenAddresses.add(row.seller);
      }
      for (const c of batchCoinsSeen) {
        seenFirstMessageCoins.add(c);
      }

      if (buffer.length >= 500) {
        flushing = flushing.then(() => flushBatch(false)).catch(() => undefined);
      }
    });

    ws.on('error', (err: Error) => {
      onLog('warn', '限时 WS 切片采流出现异常', { error: err.message });
    });

    ws.on('close', () => {
      finish();
    });

    flushTimer = setInterval(() => {
      flushing = flushing.then(() => flushBatch(false)).catch(() => undefined);
    }, 1_500);

    stopTimer = setTimeout(() => {
      finish();
    }, durationSeconds * 1_000);
  });

  await flushing;
  await flushBatch(true);

  onLog('info', '限时实时 WS trades 切片采流结束并刷盘', {
    durationSeconds,
    totalTrades,
    snapshotTrades,
    realtimeTrades,
    distinctAddresses: seenAddresses.size,
  });

  return {
    durationSeconds,
    totalTrades,
    snapshotTrades,
    realtimeTrades,
    distinctAddresses: seenAddresses.size,
  };
}
