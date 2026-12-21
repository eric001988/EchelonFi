import type { Pool } from 'pg';
import {
  CANDLE_INTERVAL_MS,
  ClickHousePitSource,
  ClickHouseQueryError,
  createClickHousePitSource,
  DEFAULT_CH_DATABASE,
  DEFAULT_CH_RO_USER,
  DEFAULT_CH_URL,
  DEFAULT_MACRO_INDEX_STALENESS_MS,
  DEFAULT_POSITION_SNAPSHOT_STALENESS_MS,
  HOUR_MS,
  KOI_LOOKBACK_DAYS,
  PitViolationError,
  type MediaCoverageMode,
  type PitAnonymizedIntelBucket,
  type PitAssetClass,
  type PitCandleInterval,
  type RichPitCandle,
  type RichPitFill,
  type RichPitFunding,
  type PitMacroIndex,
  type PitPositionSnapshot,
  type ExtendedPointInTimeSource,
} from '@echelonfi/decision-core';
import type { CopyBacktestCandle, RawSimFill } from './copy-preview-simulator.js';

const DAY_MS = 86_400_000;
const DEFAULT_CH_RO_DEV_PASSWORD = 'echelonfi_ro_dev';
const HL_FILLS_TRUNCATION_THRESHOLD = 10_000;

/** 带 V2 完整元数据的本地成交（同时兼容 RawSimFill 与 RichPitFill） */
export interface LocalRawSimFill extends RawSimFill {
  whaleAddress: `0x${string}`;
  tidStr: string;
  oid: string | null;
  twapId: string | null;
  marketType: 'perp' | 'hip3_perp';
  dex: string;
  dir: string;
  notionalUsd: number;
  startPosition: number;
  closedPnl: number;
  crossed: boolean;
  isSelfLiquidation: boolean;
  hash: string;
}

/** 本地内存脱敏情报事件行（来自 echelonfi.intel_asset_category_events，物理不含原文/标题/URL） */
export interface LocalIntelEventRow {
  itemId: string;
  source: string;
  assetSymbol: string;
  eventCategory: string;
  sourceCategory: string;
  assetClass: string;
  impactScope: string;
  severityLevel: number;
  sentimentScore: number;
  eventDedupBucket: string;
  publishedAtMs: number;
  ingestedAtMs: number;
  effectiveAvailableAtMs: number;
  isBackfilled: boolean;
}

/** PG data_center.slice_universe_coins 币种元数据 */
export interface UniverseCoinMeta {
  coin: string;
  assetClass: PitAssetClass;
  maxLeverage: number;
  marketType: string;
  dex: string;
  tier: string;
  isActive: boolean;
  isDelisted: boolean;
}

/** 本地 CH 高速加载统计 */
export interface LocalDatasetLoadStats {
  elapsedMs: number;
  fillsCount: number;
  candles15mCount: number;
  candles1hCount: number;
  candles4hCount: number;
  fundingCount: number;
  snapshotsCount: number;
  intelEventsCount: number;
  macroIndicesCount: number;
  universeCoinsCount: number;
  coinsCovered: string[];
  missingCandleCoins: string[];
}

/** 本地 CH 高速加载数据集 */
export interface LocalClickHouseDataset {
  network: 'mainnet' | 'testnet';
  whaleAddresses: `0x${string}`[];
  requestedStartMs: number;
  requestedEndMs: number;
  simStartMs: number;
  simEndMs: number;
  rawFills: LocalRawSimFill[];
  fillsByWhale: Map<string, RichPitFill[]>;
  candlesByInterval: Record<PitCandleInterval, Map<string, RichPitCandle[]>>;
  /** 供 copy-preview-simulator 使用的 1h K 线（仅含开盘/高低收/量，time 单位秒） */
  candles1hForSim: Map<string, CopyBacktestCandle[]>;
  fundingByCoin: Map<string, RichPitFunding[]>;
  snapshotsByWhale: Map<string, PitPositionSnapshot[]>;
  intelEvents: LocalIntelEventRow[];
  macroIndicesByName: Map<string, PitMacroIndex[]>;
  assetMaxLeverageByCoin: Map<string, number>;
  assetClassByCoin: Map<string, PitAssetClass>;
  universeTickers: string[];
  whaleDataStartMs: Map<string, number>;
  whaleHitLimit: Map<string, boolean>;
  hasLocalData: boolean;
  pitSource: RichInMemoryPitSource;
  liveChPitSource: ClickHousePitSource;
  loadStats: LocalDatasetLoadStats;
}

export interface ChDatasetLoaderOptions {
  url?: string;
  database?: string;
  username?: string;
  password?: string;
  network?: 'mainnet' | 'testnet';
  requestTimeoutMs?: number;
  pgPool?: Pool | null;
  fetchImpl?: typeof fetch;
}

export interface LoadLocalDatasetParams {
  whaleAddresses: readonly string[];
  startTimeMs: number;
  endTimeMs: number;
  /** 热身期天数，默认 30 天（覆盖 koiV2 30d 画像） */
  warmupDays?: number;
  /** 事后归因前向 K 线额外覆盖窗口（默认 24h，PIT 查询严格 <= asOfMs 绝不泄露） */
  attributionForwardMs?: number;
  /** 可选附加币种（如前端指定展示币种） */
  extraCoins?: readonly string[];
}

/**
 * 保留 HL 原生大小写（如 kPEPE / xyz:NVDA），仅对纯小写非 HIP-3 币种转大写
 */
export function normalizeHlCoin(coin: string): string {
  const trimmed = coin.trim();
  if (!trimmed) return '';
  if (trimmed.includes(':')) return trimmed;
  if (/^[a-z0-9_-]+$/.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

/**
 * 推导匹配 intel_asset_category_events.asset_symbol 的基础大写 Ticker
 */
export function deriveIntelAssetTag(coin: string): string {
  const trimmed = coin.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    return trimmed.slice(colonIdx + 1).toUpperCase();
  }
  const kMatch = /^k([A-Z][A-Z0-9]*)$/.exec(trimmed);
  if (kMatch && kMatch[1]) {
    return kMatch[1];
  }
  return trimmed.toUpperCase();
}

function parseJsonEachRow<T extends Record<string, unknown>>(body: string): T[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  const out: T[] = [];
  for (const line of trimmed.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    out.push(JSON.parse(s) as T);
  }
  return out;
}

function toFinite(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableFinite(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

function toNullableId(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return !s || s === '0' ? null : s;
}

function assertIntegerMs(value: number, label: string, method: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new PitViolationError(method, value, `参数 ${label} 必须为有限整数毫秒时间戳: ${value}`);
  }
}

function lookupCoinMap<T>(map: Map<string, T>, coin: string): T | undefined {
  const direct = map.get(coin);
  if (direct !== undefined) return direct;
  const norm = normalizeHlCoin(coin);
  if (norm !== coin) {
    const byNorm = map.get(norm);
    if (byNorm !== undefined) return byNorm;
  }
  const upper = coin.toUpperCase();
  return map.get(upper);
}

/** 升序数组上界二分：返回首个 > target 的下标 */
function upperBound<T>(arr: readonly T[], target: number, keyOf: (item: T) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keyOf(arr[mid]!) <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 升序数组下界二分：返回首个 >= target 的下标 */
function lowerBound<T>(arr: readonly T[], target: number, keyOf: (item: T) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keyOf(arr[mid]!) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface RichInMemoryPitSourceInput {
  fillsByWhale: Map<string, RichPitFill[]> | Record<string, RichPitFill[]>;
  candles15m?: Map<string, RichPitCandle[]> | Record<string, RichPitCandle[]>;
  candles1h?: Map<string, RichPitCandle[]> | Record<string, RichPitCandle[]>;
  candles4h?: Map<string, RichPitCandle[]> | Record<string, RichPitCandle[]>;
  fundingByCoin?: Map<string, RichPitFunding[]> | Record<string, RichPitFunding[]>;
  snapshotsByWhale?: Map<string, PitPositionSnapshot[]> | Record<string, PitPositionSnapshot[]>;
  intelEvents?: readonly LocalIntelEventRow[];
  macroIndicesByName?: Map<string, PitMacroIndex[]> | Record<string, PitMacroIndex[]>;
  whaleDataStartMs?: Map<string, number> | Record<string, number>;
}

function toMap<T>(src: Map<string, T> | Record<string, T> | undefined, lowercaseKey = false): Map<string, T> {
  const out = new Map<string, T>();
  if (!src) return out;
  const entries = src instanceof Map ? src.entries() : Object.entries(src);
  for (const [k, v] of entries) {
    out.set(lowercaseKey ? k.toLowerCase() : k, v);
  }
  return out;
}

/**
 * 内存高速零前视 RichPointInTimeSource：
 * - 完全实现 @echelonfi/decision-core 的 RichPointInTimeSource 契约；
 * - 源码零 Date.now() / new Date() 依赖，全部查询基于二分查找与严格点时截断；
 * - 情报窗口严格复刻 ClickHousePitSource 的 Immutable First-Seen + 双时间戳门控 + 跨语种去重。
 */
export class RichInMemoryPitSource implements ExtendedPointInTimeSource {
  private readonly fillsByWhale: Map<string, RichPitFill[]>;
  private readonly candlesByInterval: Record<PitCandleInterval, Map<string, RichPitCandle[]>>;
  private readonly fundingByCoin: Map<string, RichPitFunding[]>;
  private readonly snapshotsByWhale: Map<string, PitPositionSnapshot[]>;
  private readonly intelBySymbol: Map<string, LocalIntelEventRow[]>;
  private readonly allIntelEvents: LocalIntelEventRow[];
  private readonly macroIndicesByName: Map<string, PitMacroIndex[]>;
  private readonly dataStartByWhale: Map<string, number>;

  constructor(input: RichInMemoryPitSourceInput) {
    this.fillsByWhale = new Map();
    for (const [whale, list] of toMap(input.fillsByWhale, true).entries()) {
      const cleaned = list
        .filter((f) => (f.marketType === 'perp' || f.marketType === 'hip3_perp') && !f.coin.startsWith('@'))
        .sort((a, b) => a.timeMs - b.timeMs || a.tid.localeCompare(b.tid));
      this.fillsByWhale.set(whale, cleaned);
    }

    const buildCandlesMap = (
      src: Map<string, RichPitCandle[]> | Record<string, RichPitCandle[]> | undefined,
      interval: PitCandleInterval,
    ): Map<string, RichPitCandle[]> => {
      const intervalMs = CANDLE_INTERVAL_MS[interval];
      const out = new Map<string, RichPitCandle[]>();
      for (const [coin, bars] of toMap(src, false).entries()) {
        const cleaned = bars
          .filter((b) => b.isClosed && b.closeMs > b.openMs && b.closeMs >= b.openMs + intervalMs)
          .sort((a, b) => a.closeMs - b.closeMs || a.openMs - b.openMs);
        out.set(coin, cleaned);
      }
      return out;
    };

    this.candlesByInterval = {
      '15m': buildCandlesMap(input.candles15m, '15m'),
      '1h': buildCandlesMap(input.candles1h, '1h'),
      '4h': buildCandlesMap(input.candles4h, '4h'),
    };

    this.fundingByCoin = new Map();
    for (const [coin, rows] of toMap(input.fundingByCoin, false).entries()) {
      this.fundingByCoin.set(
        coin,
        [...rows].sort((a, b) => a.timeMs - b.timeMs),
      );
    }

    this.snapshotsByWhale = new Map();
    for (const [whale, snaps] of toMap(input.snapshotsByWhale, true).entries()) {
      this.snapshotsByWhale.set(
        whale,
        [...snaps].sort((a, b) => a.snapshotTimeMs - b.snapshotTimeMs),
      );
    }

    this.intelBySymbol = new Map();
    this.allIntelEvents = [...(input.intelEvents ?? [])].sort(
      (a, b) => a.effectiveAvailableAtMs - b.effectiveAvailableAtMs,
    );
    for (const ev of input.intelEvents ?? []) {
      const sym = ev.assetSymbol;
      let bucket = this.intelBySymbol.get(sym);
      if (!bucket) {
        bucket = [];
        this.intelBySymbol.set(sym, bucket);
      }
      bucket.push(ev);
    }
    for (const bucket of this.intelBySymbol.values()) {
      bucket.sort((a, b) => a.publishedAtMs - b.publishedAtMs || a.ingestedAtMs - b.ingestedAtMs);
    }

    this.macroIndicesByName = new Map();
    for (const [name, rows] of toMap(input.macroIndicesByName, false).entries()) {
      this.macroIndicesByName.set(
        name,
        [...rows].sort((a, b) => a.publishedAtMs - b.publishedAtMs),
      );
    }

    this.dataStartByWhale = toMap(input.whaleDataStartMs, true);
  }

  whaleDataStartMs(whale: `0x${string}`, _fromMs: number, asOfMs: number): number | null {
    const start = this.dataStartByWhale.get(whale.trim().toLowerCase());
    if (start === undefined) return null;
    return start <= asOfMs ? start : null;
  }

  whaleFillsSync(whale: `0x${string}`, fromMs: number, asOfMs: number): RichPitFill[] {
    assertIntegerMs(fromMs, 'fromMs', 'whaleFills');
    assertIntegerMs(asOfMs, 'asOfMs', 'whaleFills');
    if (fromMs >= asOfMs) return [];
    const list = this.fillsByWhale.get(whale.trim().toLowerCase());
    if (!list || list.length === 0) return [];
    const startIdx = lowerBound(list, fromMs, (f) => f.timeMs);
    // 严格 < asOfMs
    const endIdx = lowerBound(list, asOfMs, (f) => f.timeMs);
    if (endIdx <= startIdx) return [];
    return list.slice(startIdx, endIdx);
  }

  async whaleFills(whale: `0x${string}`, fromMs: number, asOfMs: number): Promise<RichPitFill[]> {
    return this.whaleFillsSync(whale, fromMs, asOfMs);
  }

  closedCandlesSync(
    coin: string,
    interval: PitCandleInterval,
    count: number,
    asOfMs: number,
  ): RichPitCandle[] {
    assertIntegerMs(asOfMs, 'asOfMs', 'closedCandles');
    if (!Number.isInteger(count) || count <= 0) return [];
    const intervalMs = CANDLE_INTERVAL_MS[interval];
    if (!intervalMs) {
      throw new PitViolationError('closedCandles', asOfMs, `不支持的 K 线周期: ${String(interval)}`);
    }
    const list = lookupCoinMap(this.candlesByInterval[interval], coin);
    if (!list || list.length === 0) return [];

    // 严格 closeMs <= asOfMs（且构造时已保证 closeMs >= openMs + intervalMs && isClosed）
    const endIdx = upperBound(list, asOfMs, (b) => b.closeMs);
    if (endIdx <= 0) return [];
    const startIdx = Math.max(0, endIdx - count);
    const slice = list.slice(startIdx, endIdx);
    // 二次断言绝不放行未收盘或跨界 K 线
    for (const b of slice) {
      if (!b.isClosed || b.closeMs > asOfMs || b.openMs + intervalMs > asOfMs) {
        throw new PitViolationError(
          'closedCandles',
          asOfMs,
          `内存 PIT 检测到越界 K 线 coin=${coin} interval=${interval} openMs=${b.openMs} closeMs=${b.closeMs}`,
        );
      }
    }
    return slice;
  }

  async closedCandles(
    coin: string,
    interval: PitCandleInterval,
    count: number,
    asOfMs: number,
  ): Promise<RichPitCandle[]> {
    return this.closedCandlesSync(coin, interval, count, asOfMs);
  }

  fundingHistorySync(coin: string, fromMs: number, asOfMs: number): RichPitFunding[] {
    assertIntegerMs(fromMs, 'fromMs', 'fundingHistory');
    assertIntegerMs(asOfMs, 'asOfMs', 'fundingHistory');
    if (fromMs > asOfMs) return [];
    const list = lookupCoinMap(this.fundingByCoin, coin);
    if (!list || list.length === 0) return [];
    const startIdx = lowerBound(list, fromMs, (r) => r.timeMs);
    const endIdx = upperBound(list, asOfMs, (r) => r.timeMs);
    if (endIdx <= startIdx) return [];
    return list.slice(startIdx, endIdx);
  }

  async fundingHistory(coin: string, fromMs: number, asOfMs: number): Promise<RichPitFunding[]> {
    return this.fundingHistorySync(coin, fromMs, asOfMs);
  }

  fundingAtSync(coin: string, asOfMs: number): RichPitFunding | null {
    assertIntegerMs(asOfMs, 'asOfMs', 'fundingAt');
    const list = lookupCoinMap(this.fundingByCoin, coin);
    if (!list || list.length === 0) return null;
    const endIdx = upperBound(list, asOfMs, (r) => r.timeMs);
    return endIdx > 0 ? list[endIdx - 1]! : null;
  }

  async fundingAt(coin: string, asOfMs: number): Promise<RichPitFunding | null> {
    return this.fundingAtSync(coin, asOfMs);
  }

  positionSnapshotAtSync(
    trader: `0x${string}`,
    asOfMs: number,
    maxStalenessMs = DEFAULT_POSITION_SNAPSHOT_STALENESS_MS,
  ): PitPositionSnapshot | null {
    assertIntegerMs(asOfMs, 'asOfMs', 'positionSnapshotAt');
    assertIntegerMs(maxStalenessMs, 'maxStalenessMs', 'positionSnapshotAt');
    if (maxStalenessMs < 0) return null;
    const list = this.snapshotsByWhale.get(trader.trim().toLowerCase());
    if (!list || list.length === 0) return null;
    const endIdx = upperBound(list, asOfMs, (s) => s.snapshotTimeMs);
    if (endIdx <= 0) return null;
    const snap = list[endIdx - 1]!;
    if (snap.snapshotTimeMs < asOfMs - maxStalenessMs) return null;
    return snap;
  }

  async positionSnapshotAt(
    trader: `0x${string}`,
    asOfMs: number,
    maxStalenessMs = DEFAULT_POSITION_SNAPSHOT_STALENESS_MS,
  ): Promise<PitPositionSnapshot | null> {
    return this.positionSnapshotAtSync(trader, asOfMs, maxStalenessMs);
  }

  anonymizedIntelWindowSync(
    asOfMs: number,
    lookbackMs: number,
    assetClass: PitAssetClass,
    coin: string,
  ): PitAnonymizedIntelBucket[] {
    assertIntegerMs(asOfMs, 'asOfMs', 'anonymizedIntelWindow');
    assertIntegerMs(lookbackMs, 'lookbackMs', 'anonymizedIntelWindow');
    if (lookbackMs < 0) return [];

    const windowStartMs = asOfMs - lookbackMs;
    const outerFromMs = windowStartMs - DAY_MS;
    const outerToMs = asOfMs + DAY_MS;
    const normCoin = normalizeHlCoin(coin);
    const assetTag = deriveIntelAssetTag(normCoin);

    const symbols = Array.from(new Set(['MARKET', normCoin, assetTag]));
    // 1. 收集候选并按 Immutable First-Seen 锁每个 item_id 首版
    const firstSeenByItem = new Map<string, LocalIntelEventRow>();
    const isSpecific = (sym: string) => sym === normCoin || sym === assetTag;

    for (const sym of symbols) {
      const list = this.intelBySymbol.get(sym);
      if (!list || list.length === 0) continue;
      const startIdx = lowerBound(list, outerFromMs, (e) => e.publishedAtMs);
      const endIdx = upperBound(list, outerToMs, (e) => e.publishedAtMs);
      for (let i = startIdx; i < endIdx; i += 1) {
        const row = list[i]!;
        const existing = firstSeenByItem.get(row.itemId);
        if (!existing) {
          firstSeenByItem.set(row.itemId, row);
          continue;
        }
        // 严格对齐 ClickHousePitSource: ingested_at_ms ASC, effective_available_at_ms ASC, 具体币优先
        const cmp =
          row.ingestedAtMs - existing.ingestedAtMs ||
          row.effectiveAvailableAtMs - existing.effectiveAvailableAtMs ||
          (isSpecific(row.assetSymbol) ? 0 : 1) - (isSpecific(existing.assetSymbol) ? 0 : 1);
        if (cmp < 0) {
          firstSeenByItem.set(row.itemId, row);
        }
      }
    }

    // 2. 严格点时截断 + 4 分支 impact_scope + 跨语种 event_dedup_bucket 去重
    const aggMap = new Map<
      string,
      {
        eventCategory: string;
        impactScope: string;
        maxSeverity: number;
        sentimentSum: number;
        rowCount: number;
        buckets: Set<string>;
        latestPublishedAtMs: number;
        latestEffectiveAvailableAtMs: number;
      }
    >();

    for (const row of firstSeenByItem.values()) {
      if (
        row.publishedAtMs < windowStartMs ||
        row.publishedAtMs > asOfMs ||
        row.effectiveAvailableAtMs > asOfMs
      ) {
        continue;
      }

      const scopeMatch =
        row.impactScope === 'market_wide' ||
        (row.impactScope === 'major_only' && assetClass === 'major') ||
        (row.impactScope === 'altcoin_sector' && assetClass === 'altcoin') ||
        isSpecific(row.assetSymbol);
      if (!scopeMatch) continue;

      const key = `${row.eventCategory}\u0000${row.impactScope}`;
      let agg = aggMap.get(key);
      if (!agg) {
        agg = {
          eventCategory: row.eventCategory,
          impactScope: row.impactScope,
          maxSeverity: row.severityLevel,
          sentimentSum: 0,
          rowCount: 0,
          buckets: new Set(),
          latestPublishedAtMs: row.publishedAtMs,
          latestEffectiveAvailableAtMs: row.effectiveAvailableAtMs,
        };
        aggMap.set(key, agg);
      }
      if (row.severityLevel > agg.maxSeverity) agg.maxSeverity = row.severityLevel;
      agg.sentimentSum += row.sentimentScore;
      agg.rowCount += 1;
      agg.buckets.add(row.eventDedupBucket);
      if (row.publishedAtMs > agg.latestPublishedAtMs) agg.latestPublishedAtMs = row.publishedAtMs;
      if (row.effectiveAvailableAtMs > agg.latestEffectiveAvailableAtMs) {
        agg.latestEffectiveAvailableAtMs = row.effectiveAvailableAtMs;
      }
    }

    return [...aggMap.values()]
      .map((a) => ({
        eventCategory: a.eventCategory,
        impactScope: a.impactScope,
        maxSeverity: a.maxSeverity,
        avgSentiment: Math.round((a.sentimentSum / Math.max(1, a.rowCount)) * 10_000) / 10_000,
        distinctEventCount: a.buckets.size,
        latestPublishedAtMs: a.latestPublishedAtMs,
        latestEffectiveAvailableAtMs: a.latestEffectiveAvailableAtMs,
      }))
      .sort(
        (a, b) =>
          b.maxSeverity - a.maxSeverity ||
          a.eventCategory.localeCompare(b.eventCategory) ||
          a.impactScope.localeCompare(b.impactScope),
      );
  }

  async anonymizedIntelWindow(
    asOfMs: number,
    lookbackMs: number,
    assetClass: PitAssetClass,
    coin: string,
  ): Promise<PitAnonymizedIntelBucket[]> {
    return this.anonymizedIntelWindowSync(asOfMs, lookbackMs, assetClass, coin);
  }

  macroIndexAtSync(
    indexKey: string,
    asOfMs: number,
    maxStalenessMs = DEFAULT_MACRO_INDEX_STALENESS_MS,
  ): PitMacroIndex | null {
    assertIntegerMs(asOfMs, 'asOfMs', 'macroIndexAt');
    assertIntegerMs(maxStalenessMs, 'maxStalenessMs', 'macroIndexAt');
    if (maxStalenessMs < 0) return null;
    const list = this.macroIndicesByName.get(indexKey.trim());
    if (!list || list.length === 0) return null;

    const minPublishedMs = asOfMs - maxStalenessMs;
    const endIdx = upperBound(list, asOfMs, (r) => r.publishedAtMs);
    for (let i = endIdx - 1; i >= 0; i -= 1) {
      const row = list[i]!;
      if (row.publishedAtMs < minPublishedMs) break;
      if (row.effectiveAvailableAtMs <= asOfMs) {
        return row;
      }
    }
    return null;
  }

  async macroIndexAt(
    indexKey: string,
    asOfMs: number,
    maxStalenessMs = DEFAULT_MACRO_INDEX_STALENESS_MS,
  ): Promise<PitMacroIndex | null> {
    return this.macroIndexAtSync(indexKey, asOfMs, maxStalenessMs);
  }

  /**
   * 零前视判定 asOfMs 时刻的本地媒体覆盖模式：
   * - 仅扫描 effectiveAvailableAtMs <= asOfMs 的已到达数据；
   * - 有非回填 RSS 实时快讯 -> full_rss_and_macro；
   * - 有宏观 F&G 或交易所公告 -> macro_and_exchange_only；
   * - 均无覆盖 -> unavailable。
   */
  intelCoverageModeAt(asOfMs: number): MediaCoverageMode {
    assertIntegerMs(asOfMs, 'asOfMs', 'intelCoverageModeAt');
    let hasLiveRss = false;
    let hasAnyIntel = false;
    const lookbackStart = asOfMs - 7 * DAY_MS;

    const endIdx = upperBound(this.allIntelEvents, asOfMs, (e) => e.effectiveAvailableAtMs);
    for (let i = endIdx - 1; i >= 0; i -= 1) {
      const ev = this.allIntelEvents[i]!;
      if (ev.effectiveAvailableAtMs < lookbackStart) break;
      if (ev.publishedAtMs > asOfMs) continue;
      hasAnyIntel = true;
      if (
        !ev.isBackfilled &&
        (ev.sourceCategory === 'global_media' || ev.sourceCategory === 'zh_flash')
      ) {
        hasLiveRss = true;
        break;
      }
    }

    if (hasLiveRss) return 'full_rss_and_macro';
    const fng = this.macroIndexAtSync('fear_greed_index', asOfMs);
    if (fng !== null || hasAnyIntel) return 'macro_and_exchange_only';
    return 'unavailable';
  }
}

export function createRichInMemoryPitSource(input: RichInMemoryPitSourceInput): RichInMemoryPitSource {
  return new RichInMemoryPitSource(input);
}

/**
 * 从 PostgreSQL data_center.slice_universe_coins 加载全量 371+ 币种元数据（含 max_leverage 与动态词表）
 */
export async function loadUniverseMetaFromPg(
  pgPool: Pool | null | undefined,
  network: 'mainnet' | 'testnet' = 'mainnet',
): Promise<UniverseCoinMeta[]> {
  if (!pgPool) return [];
  const res = await pgPool.query<{
    coin: string;
    asset_class: string;
    max_leverage: number | null;
    market_type: string;
    dex: string;
    tier: string;
    is_active: boolean;
    is_delisted: boolean;
  }>(
    `SELECT coin, asset_class, max_leverage, market_type, dex, tier, is_active, is_delisted
     FROM data_center.slice_universe_coins
     WHERE network = $1
     ORDER BY coin ASC`,
    [network],
  );
  return res.rows.map((r) => ({
    coin: String(r.coin),
    assetClass:
      r.asset_class === 'major' || r.asset_class === 'HIP-3' ? r.asset_class : 'altcoin',
    maxLeverage:
      r.max_leverage !== null && Number.isFinite(Number(r.max_leverage)) && Number(r.max_leverage) >= 1
        ? Number(r.max_leverage)
        : 10,
    marketType: String(r.market_type ?? 'perp'),
    dex: String(r.dex ?? ''),
    tier: String(r.tier ?? 'full_perp_native'),
    isActive: Boolean(r.is_active),
    isDelisted: Boolean(r.is_delisted),
  }));
}

/**
 * 本地 ClickHouse 高速数据加载器：
 * - 强制只读账号 `echelon_research_ro`（绝不接触 `echelonfi_raw.*`）；
 * - 一次性批量拉取 hl_trader_fills / hl_candles(15m/1h/4h, is_closed=1) / hl_funding_rates /
 *   hl_trader_position_snapshots / intel_asset_category_events / intel_macro_indices + PG 371 币 max_leverage；
 * - 封装为毫秒级 RichInMemoryPitSource（并同时暴露直连 ClickHousePitSource），支持无本地数据时平滑回退。
 */
export class ChDatasetLoader {
  readonly url: string;
  readonly database: string;
  readonly username: string;
  readonly network: 'mainnet' | 'testnet';
  private readonly password: string;
  private readonly requestTimeoutMs: number;
  private readonly pgPool: Pool | null;
  private readonly fetchImpl: typeof fetch;
  readonly liveChPitSource: ClickHousePitSource;

  constructor(options: ChDatasetLoaderOptions = {}) {
    this.url = (options.url ?? process.env.CH_URL ?? DEFAULT_CH_URL).replace(/\/+$/, '');
    this.database = options.database ?? process.env.CH_DATABASE ?? DEFAULT_CH_DATABASE;
    this.username = options.username ?? process.env.CH_RO_USER ?? DEFAULT_CH_RO_USER;
    if (this.username !== DEFAULT_CH_RO_USER) {
      throw new Error(
        `安全护栏阻断：ChDatasetLoader 只允许使用只读账号 ${DEFAULT_CH_RO_USER}，当前为 ${this.username}`,
      );
    }
    this.password = options.password ?? process.env.CH_RO_PASSWORD ?? DEFAULT_CH_RO_DEV_PASSWORD;
    this.network = options.network ?? 'mainnet';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 25_000;
    this.pgPool = options.pgPool ?? null;
    this.fetchImpl = options.fetchImpl ?? fetch;

    this.liveChPitSource = createClickHousePitSource({
      url: this.url,
      database: this.database,
      username: this.username,
      password: this.password,
      network: this.network,
      requestTimeoutMs: this.requestTimeoutMs,
      fetchImpl: this.fetchImpl,
    });
  }

  private async queryJsonEachRow<T extends Record<string, unknown>>(
    sql: string,
    params: Record<string, string | number>,
  ): Promise<T[]> {
    const endpoint = new URL(this.url);
    endpoint.searchParams.set('database', this.database);
    for (const [k, v] of Object.entries(params)) {
      endpoint.searchParams.set(`param_${k}`, String(v));
    }

    const headers: Record<string, string> = {
      'content-type': 'text/plain; charset=utf-8',
      'X-ClickHouse-User': this.username,
      'X-ClickHouse-Database': this.database,
    };
    if (this.password !== '') {
      headers['X-ClickHouse-Key'] = this.password;
    }

    const res = await this.fetchImpl(endpoint.toString(), {
      method: 'POST',
      headers,
      body: sql,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new ClickHouseQueryError(res.status, text);
    }
    return parseJsonEachRow<T>(text);
  }

  /**
   * 列出本地 ClickHouse 已有 90d 成交数据的交易者及时间覆盖范围（供实验批跑挑选真实锦鲤）
   */
  async listAvailableTraders(limit = 100): Promise<
    Array<{
      traderAddress: `0x${string}`;
      fillCount: number;
      minFillMs: number;
      maxFillMs: number;
      distinctCoins: number;
    }>
  > {
    const sql = `
SELECT
    trader_address,
    count() AS fill_count,
    min(fill_time_ms) AS min_fill_ms,
    max(fill_time_ms) AS max_fill_ms,
    uniqExact(coin) AS distinct_coins
FROM echelonfi.hl_trader_fills FINAL
WHERE network = {network:String}
  AND market_type != 'spot'
  AND market_type IN ('perp', 'hip3_perp')
GROUP BY trader_address
ORDER BY fill_count DESC
LIMIT {limit:UInt32}
FORMAT JSONEachRow
`.trim();
    const rows = await this.queryJsonEachRow<Record<string, unknown>>(sql, {
      network: this.network,
      limit: Math.max(1, Math.min(500, Math.floor(limit))),
    });
    return rows.map((r) => ({
      traderAddress: String(r.trader_address).toLowerCase() as `0x${string}`,
      fillCount: toFinite(r.fill_count),
      minFillMs: toFinite(r.min_fill_ms),
      maxFillMs: toFinite(r.max_fill_ms),
      distinctCoins: toFinite(r.distinct_coins),
    }));
  }

  /**
   * 批量从本地 ClickHouse + PG 加载完整回测与研究数据集
   */
  async loadDataset(params: LoadLocalDatasetParams): Promise<LocalClickHouseDataset> {
    const tStart = performance.now();
    const whaleAddresses = Array.from(
      new Set(params.whaleAddresses.map((a) => a.trim().toLowerCase() as `0x${string}`)),
    ).filter((a) => /^0x[0-9a-f]{40}$/.test(a));

    if (whaleAddresses.length === 0) {
      throw new Error('loadDataset 至少需要 1 个合法 EVM 交易者地址');
    }

    const startTimeMs = Math.floor(params.startTimeMs);
    const endTimeMs = Math.floor(params.endTimeMs);
    if (!Number.isFinite(startTimeMs) || !Number.isFinite(endTimeMs) || startTimeMs >= endTimeMs) {
      throw new Error(`无效时间窗口: [${startTimeMs}, ${endTimeMs}]`);
    }

    const warmupDays = Math.max(1, params.warmupDays ?? KOI_LOOKBACK_DAYS);
    const warmupStartMs = startTimeMs - warmupDays * DAY_MS;
    const attributionForwardMs = Math.max(0, params.attributionForwardMs ?? 24 * HOUR_MS);
    const candleQueryEndMs = endTimeMs + attributionForwardMs;

    // 1. 并行拉取交易者 90d 成交 + 持仓快照 + PG 371 币元数据
    const tradersLiteral = whaleAddresses.map((a) => `'${a}'`).join(', ');
    const fillsSql = `
SELECT
    trader_address,
    toString(tid) AS tid,
    toString(oid) AS oid,
    coin,
    market_type,
    dex,
    side,
    dir,
    toFloat64(px) AS px,
    toFloat64(sz) AS sz,
    toFloat64(notional_usd) AS notional_usd,
    toFloat64(start_position) AS start_position,
    toFloat64(closed_pnl) AS closed_pnl,
    toFloat64(fee) AS fee,
    fee_token,
    crossed,
    is_self_liquidation,
    twap_id,
    hash,
    fill_time_ms
FROM echelonfi.hl_trader_fills FINAL
WHERE network = {network:String}
  AND trader_address IN (${tradersLiteral})
  AND market_type != 'spot'
  AND market_type IN ('perp', 'hip3_perp')
  AND fill_time_ms >= {fromMs:Int64}
  AND fill_time_ms <= {toMs:Int64}
ORDER BY fill_time_ms ASC, tid ASC
FORMAT JSONEachRow
`.trim();

    const snapsSql = `
SELECT
    trader_address,
    snapshot_time_ms,
    account_abstraction,
    toFloat64(account_value) AS account_value,
    toFloat64(spot_usdc_usd) AS spot_usdc_usd,
    toFloat64(spot_usdc_hold_usd) AS spot_usdc_hold_usd,
    toFloat64(spot_usdc_available_usd) AS spot_usdc_available_usd,
    toFloat64(effective_account_value) AS effective_account_value,
    toFloat64(total_ntl_pos) AS total_ntl_pos,
    toFloat64(total_margin_used) AS total_margin_used,
    toFloat64(total_unrealized_pnl) AS total_unrealized_pnl,
    unrealized_pnl_ratio,
    perp_unrealized_pnl_ratio,
    perp_net_delta_ratio,
    toFloat64(spot_non_usdc_ntl_usd) AS spot_non_usdc_ntl_usd,
    spot_perp_hedge_ratio,
    open_positions_count,
    max_position_leverage,
    positions_json
FROM echelonfi.hl_trader_position_snapshots FINAL
WHERE network = {network:String}
  AND trader_address IN (${tradersLiteral})
  AND snapshot_time_ms >= {snapFromMs:Int64}
  AND snapshot_time_ms <= {snapToMs:Int64}
ORDER BY snapshot_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const [fillRows, snapRows, universeCoins] = await Promise.all([
      this.queryJsonEachRow<Record<string, unknown>>(fillsSql, {
        network: this.network,
        fromMs: warmupStartMs,
        toMs: endTimeMs,
      }),
      this.queryJsonEachRow<Record<string, unknown>>(snapsSql, {
        network: this.network,
        snapFromMs: startTimeMs - 2 * HOUR_MS,
        snapToMs: endTimeMs,
      }).catch(() => [] as Record<string, unknown>[]),
      loadUniverseMetaFromPg(this.pgPool, this.network).catch(() => [] as UniverseCoinMeta[]),
    ]);

    const rawFills: LocalRawSimFill[] = [];
    const fillsByWhale = new Map<string, RichPitFill[]>();
    const whaleDataStartMs = new Map<string, number>();
    const whaleHitLimit = new Map<string, boolean>();
    for (const addr of whaleAddresses) {
      fillsByWhale.set(addr, []);
    }

    const coinSet = new Set<string>(['BTC']);
    for (const extra of params.extraCoins ?? []) {
      const norm = normalizeHlCoin(extra);
      if (norm && !norm.startsWith('@')) coinSet.add(norm);
    }

    const fillCountByWhale = new Map<string, number>();
    for (const r of fillRows) {
      const coin = String(r.coin ?? '');
      const mt = String(r.market_type ?? '');
      if (!coin || coin.startsWith('@') || (mt !== 'perp' && mt !== 'hip3_perp')) continue;
      const side = String(r.side ?? '');
      if (side !== 'B' && side !== 'A') continue;

      const trader = String(r.trader_address ?? '').toLowerCase() as `0x${string}`;
      const timeMs = toFinite(r.fill_time_ms);
      const px = toFinite(r.px);
      const sz = toFinite(r.sz);
      if (px <= 0 || sz <= 0 || !Number.isFinite(timeMs)) continue;

      const tidStr = String(r.tid ?? '0');
      const tidNum = Number(tidStr);
      const oid = toNullableId(r.oid);
      const twapId = toNullableId(r.twap_id);
      const fee = toFinite(r.fee);
      const closedPnl = toFinite(r.closed_pnl);
      const startPosition = toFinite(r.start_position);
      const notionalUsd = toFinite(r.notional_usd, px * sz);
      const crossed = Number(r.crossed) === 1;
      const isSelfLiquidation = Number(r.is_self_liquidation) === 1;
      const dex = String(r.dex ?? '');
      const dir = String(r.dir ?? '');
      const hash = String(r.hash ?? '');
      const feeToken = String(r.fee_token ?? 'USDC');

      rawFills.push({
        whaleAddress: trader,
        coin,
        side,
        px,
        sz,
        timeMs,
        tid: Number.isSafeInteger(tidNum) ? tidNum : rawFills.length + 1,
        tidStr,
        oid,
        twapId,
        marketType: mt,
        dex,
        dir,
        notionalUsd,
        feeUsdc: fee,
        closedPnl,
        startPosition,
        crossed,
        isSelfLiquidation,
        hash,
      });

      const whaleList = fillsByWhale.get(trader);
      if (whaleList) {
        whaleList.push({
          timeMs,
          tid: tidStr,
          oid,
          twapId,
          coin,
          marketType: mt,
          dex,
          side,
          dir,
          px,
          sz,
          notionalUsd,
          startPosition,
          closedPnl,
          fee,
          feeToken,
          crossed,
          isSelfLiquidation,
          hash,
        });
      }

      fillCountByWhale.set(trader, (fillCountByWhale.get(trader) ?? 0) + 1);
      coinSet.add(coin);
    }

    for (const addr of whaleAddresses) {
      const list = fillsByWhale.get(addr) ?? [];
      const hitLimit = (fillCountByWhale.get(addr) ?? 0) >= HL_FILLS_TRUNCATION_THRESHOLD;
      whaleHitLimit.set(addr, hitLimit);
      const firstMs = list[0]?.timeMs;
      whaleDataStartMs.set(addr, hitLimit && firstMs !== undefined ? firstMs : warmupStartMs);
    }

    const snapshotsByWhale = new Map<string, PitPositionSnapshot[]>();
    for (const r of snapRows) {
      const trader = String(r.trader_address ?? '').toLowerCase();
      let list = snapshotsByWhale.get(trader);
      if (!list) {
        list = [];
        snapshotsByWhale.set(trader, list);
      }
      list.push({
        snapshotTimeMs: toFinite(r.snapshot_time_ms),
        accountAbstraction: String(r.account_abstraction ?? 'unknown'),
        accountValue: toFinite(r.account_value),
        spotUsdcUsd: toFinite(r.spot_usdc_usd),
        spotUsdcHoldUsd: toFinite(r.spot_usdc_hold_usd),
        spotUsdcAvailableUsd: toFinite(r.spot_usdc_available_usd),
        effectiveAccountValue: toFinite(r.effective_account_value),
        totalNtlPos: toFinite(r.total_ntl_pos),
        totalMarginUsed: toFinite(r.total_margin_used),
        totalUnrealizedPnl: toFinite(r.total_unrealized_pnl),
        unrealizedPnlRatio: toFinite(r.unrealized_pnl_ratio),
        perpUnrealizedPnlRatio: toFinite(r.perp_unrealized_pnl_ratio),
        perpNetDeltaRatio: toNullableFinite(r.perp_net_delta_ratio),
        spotNonUsdcNtlUsd: toFinite(r.spot_non_usdc_ntl_usd),
        spotPerpHedgeRatio: toNullableFinite(r.spot_perp_hedge_ratio),
        openPositionsCount: toFinite(r.open_positions_count),
        maxPositionLeverage: toFinite(r.max_position_leverage),
        positionsJson: String(r.positions_json ?? '[]'),
      });
    }

    // 2. 并行批量拉取多周期已收盘 K 线（15m/1h/4h）、资金费、匿名情报展开表与宏观情绪指数
    const targetCoins = [...coinSet];
    const coinsLiteral = targetCoins
      .map((c) => `'${c.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
      .join(', ');

    const intelSymbols = Array.from(
      new Set(['MARKET', ...targetCoins, ...targetCoins.map(deriveIntelAssetTag)]),
    );
    const intelSymbolsLiteral = intelSymbols
      .map((s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
      .join(', ');

    // 预热跨度：15m 需 32 根 (8h) -> 留 24h；1h 需 168 根 (7d) -> 留 9d；4h 需 48 根 (8d) -> 留 10d
    const candles15mFromMs = startTimeMs - 24 * HOUR_MS;
    const candles1hFromMs = startTimeMs - 9 * DAY_MS;
    const candles4hFromMs = startTimeMs - 10 * DAY_MS;
    const fundingFromMs = startTimeMs - 8 * DAY_MS;
    const intelFromMs = startTimeMs - 8 * DAY_MS;
    const macroFromMs = startTimeMs - 3 * DAY_MS;

    const makeCandleSql = (interval: PitCandleInterval) => `
SELECT
    coin,
    open_time_ms,
    close_time_ms,
    toFloat64(open) AS open,
    toFloat64(high) AS high,
    toFloat64(low) AS low,
    toFloat64(close) AS close,
    toFloat64(volume) AS volume,
    toFloat64(quote_volume) AS quote_volume,
    trade_count
FROM echelonfi.hl_candles FINAL
WHERE network = {network:String}
  AND interval = '${interval}'
  AND is_closed = 1
  AND coin IN (${coinsLiteral})
  AND close_time_ms >= {fromMs:Int64}
  AND close_time_ms <= {toMs:Int64}
ORDER BY coin ASC, close_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const fundingSql = `
SELECT
    coin,
    funding_time_ms,
    toFloat64(funding_rate) AS funding_rate,
    toFloat64(premium) AS premium
FROM echelonfi.hl_funding_rates FINAL
WHERE network = {network:String}
  AND coin IN (${coinsLiteral})
  AND funding_time_ms >= {fromMs:Int64}
  AND funding_time_ms <= {toMs:Int64}
ORDER BY coin ASC, funding_time_ms ASC
FORMAT JSONEachRow
`.trim();

    const intelSql = `
SELECT
    item_id,
    source,
    asset_symbol,
    event_category,
    source_category,
    asset_class,
    impact_scope,
    severity_level,
    sentiment_score,
    event_dedup_bucket,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled
FROM echelonfi.intel_asset_category_events
WHERE asset_symbol IN (${intelSymbolsLiteral})
  AND published_at_ms >= {fromMs:Int64}
  AND published_at_ms <= {toMs:Int64}
ORDER BY published_at_ms ASC, ingested_at_ms ASC
FORMAT JSONEachRow
`.trim();

    const macroSql = `
SELECT
    index_name,
    value_num,
    classification,
    published_at_ms,
    effective_available_at_ms,
    is_backfilled,
    source
FROM echelonfi.intel_macro_indices FINAL
WHERE published_at_ms >= {fromMs:Int64}
  AND published_at_ms <= {toMs:Int64}
ORDER BY index_name ASC, published_at_ms ASC
FORMAT JSONEachRow
`.trim();

    const [c15Rows, c1hRows, c4hRows, fundingRows, intelRows, macroRows] = await Promise.all([
      this.queryJsonEachRow<Record<string, unknown>>(makeCandleSql('15m'), {
        network: this.network,
        fromMs: candles15mFromMs,
        toMs: candleQueryEndMs,
      }).catch(() => [] as Record<string, unknown>[]),
      this.queryJsonEachRow<Record<string, unknown>>(makeCandleSql('1h'), {
        network: this.network,
        fromMs: candles1hFromMs,
        toMs: candleQueryEndMs,
      }),
      this.queryJsonEachRow<Record<string, unknown>>(makeCandleSql('4h'), {
        network: this.network,
        fromMs: candles4hFromMs,
        toMs: candleQueryEndMs,
      }).catch(() => [] as Record<string, unknown>[]),
      this.queryJsonEachRow<Record<string, unknown>>(fundingSql, {
        network: this.network,
        fromMs: fundingFromMs,
        toMs: endTimeMs,
      }).catch(() => [] as Record<string, unknown>[]),
      this.queryJsonEachRow<Record<string, unknown>>(intelSql, {
        fromMs: intelFromMs,
        toMs: endTimeMs + DAY_MS,
      }).catch(() => [] as Record<string, unknown>[]),
      this.queryJsonEachRow<Record<string, unknown>>(macroSql, {
        fromMs: macroFromMs,
        toMs: endTimeMs,
      }).catch(() => [] as Record<string, unknown>[]),
    ]);

    const parseCandles = (
      rows: Record<string, unknown>[],
      interval: PitCandleInterval,
    ): Map<string, RichPitCandle[]> => {
      const intervalMs = CANDLE_INTERVAL_MS[interval];
      const map = new Map<string, RichPitCandle[]>();
      for (const r of rows) {
        const coin = String(r.coin ?? '');
        const openMs = toFinite(r.open_time_ms);
        const closeMs = toFinite(r.close_time_ms);
        if (!coin || closeMs <= openMs || closeMs < openMs + intervalMs) continue;
        let list = map.get(coin);
        if (!list) {
          list = [];
          map.set(coin, list);
        }
        list.push({
          interval,
          openMs,
          closeMs,
          open: toFinite(r.open),
          high: toFinite(r.high),
          low: toFinite(r.low),
          close: toFinite(r.close),
          volume: toFinite(r.volume),
          quoteVolume: toFinite(r.quote_volume),
          tradeCount: toFinite(r.trade_count),
          isClosed: true,
        });
      }
      return map;
    };

    const candles15m = parseCandles(c15Rows, '15m');
    const candles1h = parseCandles(c1hRows, '1h');
    const candles4h = parseCandles(c4hRows, '4h');

    // 转换 1h K 线供 copy-preview-simulator 使用（截断至 simEndMs + 1h，确保回测期末估值清晰）
    const candles1hForSim = new Map<string, CopyBacktestCandle[]>();
    for (const [coin, bars] of candles1h.entries()) {
      const simBars: CopyBacktestCandle[] = [];
      for (const b of bars) {
        if (b.openMs > endTimeMs) break;
        simBars.push({
          time: Math.floor(b.openMs / 1000),
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
        });
      }
      if (simBars.length > 0) {
        candles1hForSim.set(coin, simBars);
      }
    }

    const fundingByCoin = new Map<string, RichPitFunding[]>();
    for (const r of fundingRows) {
      const coin = String(r.coin ?? '');
      if (!coin) continue;
      let list = fundingByCoin.get(coin);
      if (!list) {
        list = [];
        fundingByCoin.set(coin, list);
      }
      list.push({
        timeMs: toFinite(r.funding_time_ms),
        rate: toFinite(r.funding_rate),
        premium: toFinite(r.premium),
      });
    }

    const intelEvents: LocalIntelEventRow[] = intelRows.map((r) => ({
      itemId: String(r.item_id ?? ''),
      source: String(r.source ?? ''),
      assetSymbol: String(r.asset_symbol ?? 'MARKET'),
      eventCategory: String(r.event_category ?? 'none'),
      sourceCategory: String(r.source_category ?? 'global_media'),
      assetClass: String(r.asset_class ?? 'market_wide'),
      impactScope: String(r.impact_scope ?? 'market_wide'),
      severityLevel: toFinite(r.severity_level),
      sentimentScore: toFinite(r.sentiment_score),
      eventDedupBucket: String(r.event_dedup_bucket ?? ''),
      publishedAtMs: toFinite(r.published_at_ms),
      ingestedAtMs: toFinite(r.ingested_at_ms),
      effectiveAvailableAtMs: toFinite(r.effective_available_at_ms),
      isBackfilled: Number(r.is_backfilled) === 1,
    }));

    const macroIndicesByName = new Map<string, PitMacroIndex[]>();
    for (const r of macroRows) {
      const name = String(r.index_name ?? '');
      if (!name) continue;
      let list = macroIndicesByName.get(name);
      if (!list) {
        list = [];
        macroIndicesByName.set(name, list);
      }
      list.push({
        indexName: name,
        valueNum: toFinite(r.value_num),
        classification: String(r.classification ?? 'numeric'),
        publishedAtMs: toFinite(r.published_at_ms),
        effectiveAvailableAtMs: toFinite(r.effective_available_at_ms),
        isBackfilled: Number(r.is_backfilled) === 1,
        source: String(r.source ?? ''),
      });
    }

    const assetMaxLeverageByCoin = new Map<string, number>();
    const assetClassByCoin = new Map<string, PitAssetClass>();
    const universeTickers: string[] = [];
    for (const meta of universeCoins) {
      universeTickers.push(meta.coin);
      assetMaxLeverageByCoin.set(meta.coin, meta.maxLeverage);
      assetMaxLeverageByCoin.set(meta.coin.toUpperCase(), meta.maxLeverage);
      assetClassByCoin.set(meta.coin, meta.assetClass);
    }

    const pitSource = createRichInMemoryPitSource({
      fillsByWhale,
      candles15m,
      candles1h,
      candles4h,
      fundingByCoin,
      snapshotsByWhale,
      intelEvents,
      macroIndicesByName,
      whaleDataStartMs,
    });

    const coinsCovered = [...candles1h.keys()];
    const missingCandleCoins = targetCoins.filter((c) => !candles1h.has(c));
    const inWindowFillCount = rawFills.filter(
      (f) => f.timeMs >= startTimeMs && f.timeMs <= endTimeMs,
    ).length;

    return {
      network: this.network,
      whaleAddresses,
      requestedStartMs: startTimeMs,
      requestedEndMs: endTimeMs,
      simStartMs: startTimeMs,
      simEndMs: endTimeMs,
      rawFills,
      fillsByWhale,
      candlesByInterval: {
        '15m': candles15m,
        '1h': candles1h,
        '4h': candles4h,
      },
      candles1hForSim,
      fundingByCoin,
      snapshotsByWhale,
      intelEvents,
      macroIndicesByName,
      assetMaxLeverageByCoin,
      assetClassByCoin,
      universeTickers,
      whaleDataStartMs,
      whaleHitLimit,
      hasLocalData: inWindowFillCount > 0 && candles1hForSim.size > 0,
      pitSource,
      liveChPitSource: this.liveChPitSource,
      loadStats: {
        elapsedMs: Math.round((performance.now() - tStart) * 100) / 100,
        fillsCount: rawFills.length,
        candles15mCount: c15Rows.length,
        candles1hCount: c1hRows.length,
        candles4hCount: c4hRows.length,
        fundingCount: fundingRows.length,
        snapshotsCount: snapRows.length,
        intelEventsCount: intelEvents.length,
        macroIndicesCount: macroRows.length,
        universeCoinsCount: universeCoins.length,
        coinsCovered,
        missingCandleCoins,
      },
    };
  }
}

export async function loadLocalClickHouseDataset(
  params: LoadLocalDatasetParams & ChDatasetLoaderOptions,
): Promise<LocalClickHouseDataset> {
  const loader = new ChDatasetLoader(params);
  return loader.loadDataset(params);
}
