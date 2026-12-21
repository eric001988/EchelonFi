import type { ClickHouseClient } from '@clickhouse/client';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { NetworkMode } from '@echelonfi/contracts';
import {
  buildSeedAliasesFromUniverse,
  compileAssetAliasMatcher,
  extractBaseTicker,
  type AssetAliasRecord,
  type IntelAssetClass,
  type UniverseCoinRecord,
} from './asset-matcher.js';
import type { EventCategory, ImpactScope } from './classifier.js';
import {
  BINANCE_CMS_CATALOGS,
  DEFAULT_INTEL_CONCURRENCY,
  RSS_MEDIA_SOURCES,
  type FetchLike,
  type IntelSourceCategory,
  type MediaSourceId,
  type RssMediaSourceConfig,
} from './sources.js';
import {
  DEFAULT_INTEL_WORKER_THREADS,
  IntelWorkerPool,
  type IntelWorkerPoolStats,
} from './worker-pool.js';
import {
  expandMediaToAssetCategoryEvents,
  FG_PUB_LAG_MS,
  inferSourceCategory,
  MEDIA_PUB_LAG_MS,
  type BinanceCatalogWorkerTaskOutput,
  type FngWorkerTaskOutput,
  type IntelAssetCategoryEventRow,
  type IntelMacroIndexRow,
  type IntelMediaRawRow,
  type RssWorkerTaskOutput,
  type WorkerTaskPayload,
} from './worker-tasks.js';

export { FG_PUB_LAG_MS, MEDIA_PUB_LAG_MS };
export type { IntelAssetCategoryEventRow, IntelMacroIndexRow, IntelMediaRawRow };

const REDIS_SEEN_IDS_KEY = 'echelon:intel:media:seen_ids';
const REDIS_SEEN_IDS_TTL_SEC = 30 * 86_400;

export interface SyncFearAndGreedSummary {
  fetched: number;
  inserted: number;
  earliestPublishedMs: number | null;
  latestPublishedMs: number | null;
  workerThreadId?: number;
}

export interface SyncBinanceCmsSummary {
  fetched: number;
  inserted: number;
  assetEventsInserted: number;
  skippedExisting: number;
  pagesFetched: number;
  earliestPublishedMs: number | null;
  latestPublishedMs: number | null;
  catalogErrors: Array<{ catalogId: number; error: string }>;
  categoryCounts: Record<string, number>;
  workerThreadIds: number[];
}

export interface SyncSingleRssSummary {
  source: RssMediaSourceConfig['id'];
  sourceCategory: 'zh_flash' | 'global_media';
  name: string;
  lang: 'en' | 'zh';
  ok: boolean;
  fetched: number;
  inserted: number;
  assetEventsInserted: number;
  skippedExisting: number;
  elapsedMs: number;
  earliestPublishedMs: number | null;
  latestPublishedMs: number | null;
  workerThreadId: number;
  error?: string;
}

export interface SyncRssBatchSummary {
  totalSources: number;
  succeededSources: number;
  failedSources: number;
  totalFetched: number;
  totalInserted: number;
  totalAssetEventsInserted: number;
  totalSkippedExisting: number;
  categoryCounts: Record<string, number>;
  perSource: SyncSingleRssSummary[];
}

export interface SyncAllParallelResult {
  concurrency: number;
  workerPoolMode: 'worker_threads' | 'direct';
  elapsedMs: number;
  fearGreed: SyncFearAndGreedSummary | null;
  binanceCms: SyncBinanceCmsSummary | null;
  rss: SyncRssBatchSummary | null;
  errors: Array<{ task: 'fng' | 'binance' | 'rss'; error: string }>;
}

export interface SyncAliasesSummary {
  universeCoinsLoaded: number;
  aliasesUpserted: number;
  activeAliasesTotal: number;
}

export interface BackfillAssetEventsSummary {
  rawItemsScanned: number;
  alreadyExpandedItems: number;
  newlyExpandedItems: number;
  assetEventRowsInserted: number;
}

export interface PitAnonymizedCategoryAgg {
  eventCategory: EventCategory;
  impactScope: ImpactScope;
  maxSeverity: number;
  avgSentiment: number;
  distinctEventCount: number;
  latestPublishedAtMs: number;
}

export interface PitMacroIndexDto {
  indexName: string;
  valueNum: number;
  /** 5 分宽桶化字符串（如 "40-45"），避免向大模型泄露单日精确指数指纹 */
  valueBucket5: string;
  classification: string;
  publishedAtMs: number;
  effectiveAvailableAtMs: number;
}

export interface PitAnonymizedIntelResult {
  asOfMs: number;
  windowMs: number;
  assetClass: 'major' | 'altcoin' | 'HIP-3';
  coin: string;
  mediaCoverageMode: 'full_rss_and_macro' | 'macro_and_exchange_only';
  maxSeverity: number;
  avgSentiment: number;
  distinctEventCount: number;
  dominantEventCategory: EventCategory;
  inMacroEventWindow: boolean;
  categories: PitAnonymizedCategoryAgg[];
  fearGreed: PitMacroIndexDto | null;
}

export interface AnonymizedAssetEventDto {
  itemId: string;
  assetSymbol: string;
  eventCategory: EventCategory;
  source: string;
  sourceCategory: IntelSourceCategory;
  assetClass: IntelAssetClass;
  impactScope: ImpactScope;
  severityLevel: number;
  sentimentScore: number;
  eventDedupBucket: string;
  publishedAtMs: number;
  ingestedAtMs: number;
  effectiveAvailableAtMs: number;
  isBackfilled: boolean;
}

export interface QueryEventsByAssetResult {
  coin: string;
  matchedAssetTag: string;
  asOfMs: number;
  windowMs: number;
  totalEvents: number;
  distinctBuckets: number;
  categoryBreakdown: Array<{
    eventCategory: EventCategory;
    count: number;
    maxSeverity: number;
    avgSentiment: number;
  }>;
  events: AnonymizedAssetEventDto[];
}

export interface QueryEventsByCategoryResult {
  category: EventCategory;
  asOfMs: number;
  windowMs: number;
  totalEvents: number;
  distinctBuckets: number;
  assetBreakdown: Array<{
    assetSymbol: string;
    assetClass: IntelAssetClass;
    count: number;
    maxSeverity: number;
  }>;
  events: AnonymizedAssetEventDto[];
}

export interface IntelCollectorStatusDto {
  workerPool: IntelWorkerPoolStats;
  registry: {
    activeAliasesCount: number;
    taxonomyCategoriesCount: number;
    sources: Array<{
      sourceKey: string;
      name: string;
      sourceCategory: string;
      lang: string;
      pollIntervalSec: number;
      enabled: boolean;
      lastSuccessAt: string | null;
      lastErrorAt: string | null;
      lastError: string | null;
      consecutiveFailures: number;
      totalItemsSynced: number;
    }>;
  };
  watermarks: Array<{
    taskType: string;
    network: string;
    scopeKey: string;
    status: string;
    lastSyncedTimeMs: number | null;
    earliestCoveredTimeMs: number | null;
    recordsSyncedTotal: number;
    consecutiveFailures: number;
    lastRunFinishedAt: string | null;
    lastError: string | null;
  }>;
  mediaBySource: Array<{
    source: string;
    totalItems: number;
    earliestPublishedAtMs: number | null;
    latestPublishedAtMs: number | null;
  }>;
  mediaByCategory: Array<{
    eventCategory: string;
    totalItems: number;
    distinctBuckets: number;
  }>;
  byCategory: Array<{
    eventCategory: string;
    expandedRows: number;
    distinctItems: number;
    distinctBuckets: number;
    maxSeverity: number;
  }>;
  byAsset: Array<{
    assetSymbol: string;
    assetClass: string;
    expandedRows: number;
    distinctItems: number;
    distinctBuckets: number;
  }>;
  macroIndices: Array<{
    indexName: string;
    totalRows: number;
    earliestPublishedAtMs: number | null;
    latestPublishedAtMs: number | null;
  }>;
}

export interface MediaIntelCollectorDeps {
  clickhouseRw: ClickHouseClient;
  /** 点时匿名读取强制走只读连接（echelon_research_ro），物理隔离 echelonfi_raw */
  clickhouseRo?: ClickHouseClient;
  pg?: Pool | null;
  redis?: Redis | null;
  network?: NetworkMode;
  fetchFn?: FetchLike;
  /** 可选外部多线程工作池（若未传则内部按需创建，传 fetchFn 时自动切 direct 模式） */
  workerPool?: IntelWorkerPool;
  workerThreads?: number;
  useWorkerThreads?: boolean;
}

type SyncWatermarkTaskType = 'intel_macro_indices' | 'intel_binance_cms' | 'intel_rss';
type SyncWatermarkStatus = 'idle' | 'running' | 'ok' | 'degraded' | 'rate_limited' | 'failed';

function toBucket5(val: number): string {
  const clamped = Math.max(0, Math.min(100, val));
  const low = Math.floor(clamped / 5) * 5;
  const high = Math.min(100, low + 5);
  return `${low}-${high}`;
}

function incrementCategoryCount(map: Record<string, number>, category: string): void {
  map[category] = (map[category] ?? 0) + 1;
}

function normalizeQueryCoin(rawCoin: string): { coin: string; assetTag: string } {
  const trimmed = rawCoin.trim();
  const coin = /^[a-z0-9]+$/.test(trimmed) ? trimmed.toUpperCase() : trimmed;
  const assetTag = extractBaseTicker(coin);
  return { coin, assetTag };
}

/**
 * 行业与媒体情报采集器 V2.2（多线程 worker_threads + 按分类×资产高速展开表）
 * - 负责 F&G 宏观情绪、Binance CMS 公告（仅标题防改稿）及 9 路免 Key RSS 多线程采集落盘
 * - 双写 echelonfi_raw.intel_media_items 与高速脱敏索引表 echelonfi.intel_asset_category_events
 * - 强制执行 Immutable First-Seen、双时间戳防前视、PG 3 张注册/映射表与 sync_watermarks 追踪
 * - 对外所有点时/按资产/按分类查询仅通过 echelon_research_ro 读脱敏表与视图
 */
export class MediaIntelCollector {
  private readonly chRw: ClickHouseClient;
  private readonly chRo: ClickHouseClient;
  private readonly pg: Pool | null;
  private readonly redis: Redis | null;
  private readonly network: NetworkMode;
  private workerPool: IntelWorkerPool | null;
  private readonly ownsWorkerPool: boolean;
  private readonly workerPoolInitOpts: {
    size: number;
    useWorkerThreads: boolean;
    fetchFn?: FetchLike;
  };
  private loadedAliases: AssetAliasRecord[] = [];

  constructor(deps: MediaIntelCollectorDeps) {
    this.chRw = deps.clickhouseRw;
    this.chRo = deps.clickhouseRo ?? deps.clickhouseRw;
    this.pg = deps.pg ?? null;
    this.redis = deps.redis ?? null;
    this.network = deps.network ?? 'mainnet';
    this.workerPoolInitOpts = {
      size: deps.workerThreads ?? DEFAULT_INTEL_WORKER_THREADS,
      useWorkerThreads: deps.fetchFn ? false : (deps.useWorkerThreads ?? true),
      fetchFn: deps.fetchFn,
    };

    if (deps.workerPool) {
      this.workerPool = deps.workerPool;
      this.ownsWorkerPool = false;
    } else {
      // 懒初始化：仅读查询路径不创建任何后台工作线程，彻底杜绝无用线程滞留进程
      this.workerPool = null;
      this.ownsWorkerPool = true;
    }
  }

  private getOrCreateWorkerPool(): IntelWorkerPool {
    if (!this.workerPool) {
      this.workerPool = new IntelWorkerPool({
        size: this.workerPoolInitOpts.size,
        useWorkerThreads: this.workerPoolInitOpts.useWorkerThreads,
        fetchFn: this.workerPoolInitOpts.fetchFn,
        aliases: this.loadedAliases,
      });
    }
    return this.workerPool;
  }

  getWorkerPoolStats(): IntelWorkerPoolStats {
    if (!this.workerPool) {
      return {
        mode: this.workerPoolInitOpts.useWorkerThreads ? 'worker_threads' : 'direct',
        poolSize: this.workerPoolInitOpts.size,
        activeWorkers: 0,
        busyWorkers: 0,
        queuedTasks: 0,
        completedTasks: 0,
        failedTasks: 0,
        restartedWorkers: 0,
        aliasCount: this.loadedAliases.length,
        threadIds: [],
      };
    }
    return this.workerPool.getStats();
  }

  /** 关闭内部创建的 worker_threads 线程池（外部注入的池由调用方管理） */
  async close(): Promise<void> {
    if (this.ownsWorkerPool && this.workerPool) {
      await this.workerPool.terminate();
      this.workerPool = null;
    }
  }

  /**
   * 从 PG data_center.slice_universe_coins 同步全部 371+ 在交易原生/HIP-3 永续别名至
   * data_center.intel_asset_aliases，并热更新所有工作线程的资产别名词典
   */
  async syncAssetAliasesFromUniverse(): Promise<SyncAliasesSummary> {
    if (!this.pg) {
      const defaults = buildSeedAliasesFromUniverse([]);
      this.loadedAliases = defaults;
      this.workerPool?.updateAliases(defaults);
      return {
        universeCoinsLoaded: 0,
        aliasesUpserted: 0,
        activeAliasesTotal: defaults.length,
      };
    }

    const universeRes = await this.pg.query<{
      coin: string;
      asset_class: string | null;
      market_type: string | null;
      dex: string | null;
    }>(
      `
      SELECT coin, asset_class, market_type, dex
      FROM data_center.slice_universe_coins
      WHERE network = $1
        AND is_active = TRUE
        AND COALESCE(is_delisted, FALSE) = FALSE
      ORDER BY coin ASC
      `,
      [this.network],
    );

    const universeCoins: UniverseCoinRecord[] = universeRes.rows.map((r) => ({
      coin: r.coin,
      assetClass: r.asset_class,
      marketType: r.market_type,
      dex: r.dex,
    }));

    const seedRecords = buildSeedAliasesFromUniverse(universeCoins);
    let aliasesUpserted = 0;

    // 批量幂等写入 data_center.intel_asset_aliases（保留已有高优先级手工/种子配置）
    const chunkSize = 150;
    for (let i = 0; i < seedRecords.length; i += chunkSize) {
      const chunk = seedRecords.slice(i, i + chunkSize);
      const values: unknown[] = [];
      const placeholders: string[] = [];

      for (let j = 0; j < chunk.length; j += 1) {
        const rec = chunk[j]!;
        const baseIdx = j * 9;
        const hasCjk = /[\u4e00-\u9fff]/.test(rec.alias);
        const pgLang = rec.lang === 'zh' || hasCjk ? 'zh' : rec.lang === 'en' ? 'en' : 'ticker';
        const matchMode = hasCjk
          ? 'substring'
          : pgLang === 'ticker'
            ? 'exact'
            : 'word_boundary';
        const priority = pgLang === 'zh' || pgLang === 'en' ? 30 : 80;

        placeholders.push(
          `($${baseIdx + 1}, $${baseIdx + 2}, $${baseIdx + 3}, $${baseIdx + 4}, $${baseIdx + 5}, $${baseIdx + 6}, $${baseIdx + 7}, $${baseIdx + 8}, $${baseIdx + 9})`,
        );
        values.push(
          this.network,
          rec.alias.trim().toLowerCase(),
          rec.alias.trim(),
          rec.assetSymbol,
          rec.assetClass,
          pgLang,
          matchMode,
          priority,
          'universe_sync',
        );
      }

      const res = await this.pg.query(
        `
        INSERT INTO data_center.intel_asset_aliases (
          network, alias_normalized, alias_raw, asset_symbol, asset_class, lang, match_mode, priority, source
        )
        VALUES ${placeholders.join(', ')}
        ON CONFLICT (network, alias_normalized, asset_symbol) DO NOTHING
        `,
        values,
      );
      aliasesUpserted += res.rowCount ?? 0;
    }

    // 加载全量活跃别名刷新多线程池
    const loadedRes = await this.pg.query<{
      asset_symbol: string;
      alias_raw: string;
      lang: 'en' | 'zh' | 'ticker';
      asset_class: IntelAssetClass;
    }>(
      `
      SELECT asset_symbol, alias_raw, lang, asset_class
      FROM data_center.intel_asset_aliases
      WHERE network = $1 AND is_active = TRUE
      ORDER BY priority ASC, asset_symbol ASC
      `,
      [this.network],
    );

    const activeAliases: AssetAliasRecord[] = loadedRes.rows.map((r) => ({
      assetSymbol: r.asset_symbol,
      alias: r.alias_raw,
      lang: r.lang === 'ticker' ? 'both' : r.lang,
      assetClass: r.asset_class,
    }));

    this.loadedAliases = activeAliases;
    this.workerPool?.updateAliases(activeAliases);

    return {
      universeCoinsLoaded: universeCoins.length,
      aliasesUpserted,
      activeAliasesTotal: activeAliases.length,
    };
  }

  /**
   * 幂等将 echelonfi_raw.intel_media_items 中存量历史条目（如既有 588 条）按最新 371+ 别名表
   * 展开补录至高速脱敏表 echelonfi.intel_asset_category_events（绝不修改 raw 历史时间戳）
   */
  async backfillHistoricalAssetCategoryEvents(): Promise<BackfillAssetEventsSummary> {
    if (this.loadedAliases.length === 0) {
      await this.syncAssetAliasesFromUniverse().catch(() => undefined);
    }
    const matcher = compileAssetAliasMatcher(
      this.loadedAliases.length > 0 ? this.loadedAliases : buildSeedAliasesFromUniverse([]),
    );

    const [rawRes, existingRes] = await Promise.all([
      this.chRw.query({
        query: `
          SELECT
            item_id,
            source,
            published_at_ms,
            ingested_at_ms,
            effective_available_at_ms,
            is_backfilled,
            raw_title,
            raw_summary,
            event_dedup_bucket,
            event_category,
            impact_scope,
            severity_level,
            sentiment_score,
            asset_tags
          FROM echelonfi_raw.intel_media_items
          ORDER BY ingested_at_ms ASC
          LIMIT 1 BY item_id
        `,
        format: 'JSONEachRow',
      }),
      this.chRw.query({
        query: `SELECT DISTINCT item_id FROM echelonfi.intel_asset_category_events`,
        format: 'JSONEachRow',
      }),
    ]);

    const rawRows = await rawRes.json<{
      item_id: string;
      source: MediaSourceId;
      published_at_ms: number | string;
      ingested_at_ms: number | string;
      effective_available_at_ms: number | string;
      is_backfilled: number | string;
      raw_title: string;
      raw_summary: string;
      event_dedup_bucket: string;
      event_category: EventCategory;
      impact_scope: ImpactScope;
      severity_level: number | string;
      sentiment_score: number | string;
      asset_tags: string[];
    }>();

    const existingRows = await existingRes.json<{ item_id: string }>();
    const existingSet = new Set(existingRows.map((r) => r.item_id));

    const toInsert: IntelAssetCategoryEventRow[] = [];
    let newlyExpandedItems = 0;

    for (const row of rawRows) {
      if (existingSet.has(row.item_id)) continue;
      newlyExpandedItems += 1;

      const sourceCategory = inferSourceCategory(row.source);
      // Binance 公告仅用不可变 title，RSS 合并 title + summary
      const textForMatch =
        row.source === 'binance_cms' || !row.raw_summary
          ? row.raw_title
          : `${row.raw_title} ${row.raw_summary}`;
      const match = matcher.matchText(textForMatch, row.asset_tags ?? []);

      toInsert.push(
        ...expandMediaToAssetCategoryEvents({
          item_id: row.item_id,
          source: row.source,
          source_category: sourceCategory,
          event_category: row.event_category,
          impact_scope: row.impact_scope,
          primary_asset: match.primaryAsset,
          asset_class: match.assetClass,
          severity_level: Number(row.severity_level) as 0 | 1 | 2 | 3 | 4,
          sentiment_score: Number(row.sentiment_score),
          event_dedup_bucket: row.event_dedup_bucket,
          published_at_ms: Number(row.published_at_ms),
          ingested_at_ms: Number(row.ingested_at_ms),
          effective_available_at_ms: Number(row.effective_available_at_ms),
          is_backfilled: Number(row.is_backfilled) ? 1 : 0,
          matchedAssets: match.matched,
        }),
      );
    }

    if (toInsert.length > 0) {
      const chunkSize = 1000;
      for (let i = 0; i < toInsert.length; i += chunkSize) {
        await this.chRw.insert({
          table: 'echelonfi.intel_asset_category_events',
          values: toInsert.slice(i, i + chunkSize),
          format: 'JSONEachRow',
        });
      }
    }

    return {
      rawItemsScanned: rawRows.length,
      alreadyExpandedItems: rawRows.length - newlyExpandedItems,
      newlyExpandedItems,
      assetEventRowsInserted: toInsert.length,
    };
  }

  /** 同步 Alternative.me Fear & Greed Index（经多线程池拉取） */
  async syncFearAndGreed(options?: {
    limit?: number;
    isBackfill?: boolean;
    nowMs?: number;
  }): Promise<SyncFearAndGreedSummary> {
    const startedAt = new Date();
    const nowMs = options?.nowMs ?? Date.now();
    const limit = options?.limit ?? 200;
    const isBackfill = options?.isBackfill ?? limit > 7;

    try {
      const out = await this.getOrCreateWorkerPool().runTask<FngWorkerTaskOutput>({
        type: 'fng',
        limit,
        isBackfill,
        nowMs,
      });

      if (!out.ok) {
        throw new Error(out.error ?? 'Alternative.me F&G 拉取失败');
      }

      if (out.rows.length > 0) {
        await this.chRw.insert({
          table: 'echelonfi.intel_macro_indices',
          values: out.rows,
          format: 'JSONEachRow',
        });
      }

      const earliest = out.rows[0]?.published_at_ms ?? null;
      const latest = out.rows[out.rows.length - 1]?.published_at_ms ?? null;

      await Promise.all([
        this.upsertSyncWatermark({
          taskType: 'intel_macro_indices',
          scopeKey: 'fear_greed_index',
          status: out.rows.length > 0 ? 'ok' : 'degraded',
          lastSyncedTimeMs: latest,
          earliestCoveredTimeMs: earliest,
          recordsSyncedDelta: out.rows.length,
          startedAt,
          finishedAt: new Date(),
          lastError: null,
          meta: { limit, isBackfill, latestValue: out.latestValue, workerThreadId: out.workerThreadId },
        }),
        this.updateSourceRegistry({
          sourceKey: 'alternative_fng',
          ok: true,
          itemsSyncedDelta: out.rows.length,
          meta: { limit, latestValue: out.latestValue, workerThreadId: out.workerThreadId },
        }),
      ]);

      return {
        fetched: out.rows.length,
        inserted: out.rows.length,
        earliestPublishedMs: earliest,
        latestPublishedMs: latest,
        workerThreadId: out.workerThreadId,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await Promise.all([
        this.upsertSyncWatermark({
          taskType: 'intel_macro_indices',
          scopeKey: 'fear_greed_index',
          status: 'failed',
          recordsSyncedDelta: 0,
          startedAt,
          finishedAt: new Date(),
          lastError: msg,
          meta: { limit, isBackfill },
        }),
        this.updateSourceRegistry({
          sourceKey: 'alternative_fng',
          ok: false,
          itemsSyncedDelta: 0,
          error: msg,
        }),
      ]);
      throw err;
    }
  }

  /**
   * 同步 Binance CMS 公开公告（3 个 catalog 派发至多线程池并行抓取与分类）
   * 强红线：仅用不可变 title + catalogId 分类，绝不抓正文，raw_summary 恒为空串
   */
  async syncBinanceCms(options?: {
    lookbackDays?: number;
    maxPagesPerCatalog?: number;
    pageSize?: number;
    concurrency?: number;
    isBackfill?: boolean;
    nowMs?: number;
  }): Promise<SyncBinanceCmsSummary> {
    const startedAt = new Date();
    const nowMs = options?.nowMs ?? Date.now();
    const lookbackDays = options?.lookbackDays ?? 100;
    const isBackfill = options?.isBackfill ?? lookbackDays > 3;
    const sinceMs = lookbackDays > 0 ? nowMs - lookbackDays * 86_400_000 : 0;
    const maxPages = options?.maxPagesPerCatalog ?? (isBackfill ? 20 : 2);
    const pageSize = options?.pageSize ?? 20;

    try {
      const tasks: WorkerTaskPayload[] = BINANCE_CMS_CATALOGS.map((c) => ({
        type: 'binance_catalog',
        catalogId: c.catalogId,
        sinceMs,
        maxPages,
        pageSize,
        isBackfill,
        nowMs,
      }));

      const settled = await this.getOrCreateWorkerPool().runBatch<BinanceCatalogWorkerTaskOutput>(tasks);
      const rawMap = new Map<string, IntelMediaRawRow>();
      const eventMap = new Map<string, IntelAssetCategoryEventRow[]>();
      const catalogErrors: Array<{ catalogId: number; error: string }> = [];
      const threadIds = new Set<number>();
      let pagesFetched = 0;

      for (let i = 0; i < settled.length; i += 1) {
        const res = settled[i]!;
        const cid = BINANCE_CMS_CATALOGS[i]!.catalogId;
        if (res.status === 'rejected') {
          catalogErrors.push({
            catalogId: cid,
            error: res.reason instanceof Error ? res.reason.message : String(res.reason),
          });
          continue;
        }
        const out = res.value;
        pagesFetched += out.pagesFetched;
        threadIds.add(out.workerThreadId);
        if (!out.ok && out.error) {
          catalogErrors.push({ catalogId: out.catalogId, error: out.error });
        }
        for (const r of out.rawRows) {
          if (!rawMap.has(r.item_id)) {
            rawMap.set(r.item_id, r);
          }
        }
        for (const ev of out.assetEventRows) {
          const list = eventMap.get(ev.item_id) ?? [];
          list.push(ev);
          eventMap.set(ev.item_id, list);
        }
      }

      const candidates = [...rawMap.values()].sort((a, b) => a.published_at_ms - b.published_at_ms);
      const unseen = await this.filterUnseenRows(candidates);
      const unseenEvents = unseen.flatMap((r) => eventMap.get(r.item_id) ?? []);

      if (unseen.length > 0) {
        await this.chRw.insert({
          table: 'echelonfi_raw.intel_media_items',
          values: unseen,
          format: 'JSONEachRow',
        });
        if (unseenEvents.length > 0) {
          await this.chRw.insert({
            table: 'echelonfi.intel_asset_category_events',
            values: unseenEvents,
            format: 'JSONEachRow',
          });
        }
        await this.markSeenItemIds(unseen.map((r) => r.item_id));
      }

      const categoryCounts: Record<string, number> = {};
      for (const row of candidates) {
        incrementCategoryCount(categoryCounts, row.event_category);
      }

      const earliest = candidates[0]?.published_at_ms ?? null;
      const latest = candidates[candidates.length - 1]?.published_at_ms ?? null;
      const status: SyncWatermarkStatus =
        catalogErrors.length === 0 ? 'ok' : candidates.length > 0 ? 'degraded' : 'failed';
      const errText =
        catalogErrors.length > 0
          ? catalogErrors.map((e) => `cat=${e.catalogId}:${e.error}`).join('; ')
          : null;

      await Promise.all([
        this.upsertSyncWatermark({
          taskType: 'intel_binance_cms',
          scopeKey: 'binance_cms',
          status,
          lastSyncedTimeMs: latest,
          earliestCoveredTimeMs: earliest,
          recordsSyncedDelta: unseen.length,
          startedAt,
          finishedAt: new Date(),
          lastError: errText,
          meta: {
            lookbackDays,
            pagesFetched,
            fetched: candidates.length,
            inserted: unseen.length,
            assetEventsInserted: unseenEvents.length,
            skippedExisting: candidates.length - unseen.length,
            workerThreadIds: [...threadIds],
          },
        }),
        this.updateSourceRegistry({
          sourceKey: 'binance_cms',
          ok: status !== 'failed',
          itemsSyncedDelta: unseen.length,
          error: errText ?? undefined,
          meta: {
            fetched: candidates.length,
            inserted: unseen.length,
            assetEventsInserted: unseenEvents.length,
            workerThreadIds: [...threadIds],
          },
        }),
      ]);

      return {
        fetched: candidates.length,
        inserted: unseen.length,
        assetEventsInserted: unseenEvents.length,
        skippedExisting: candidates.length - unseen.length,
        pagesFetched,
        earliestPublishedMs: earliest,
        latestPublishedMs: latest,
        catalogErrors,
        categoryCounts,
        workerThreadIds: [...threadIds],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await Promise.all([
        this.upsertSyncWatermark({
          taskType: 'intel_binance_cms',
          scopeKey: 'binance_cms',
          status: 'failed',
          recordsSyncedDelta: 0,
          startedAt,
          finishedAt: new Date(),
          lastError: msg,
          meta: { lookbackDays },
        }),
        this.updateSourceRegistry({
          sourceKey: 'binance_cms',
          ok: false,
          itemsSyncedDelta: 0,
          error: msg,
        }),
      ]);
      throw err;
    }
  }

  /**
   * 同步 9 路实测免 Key RSS 实时新闻（多线程池并发抓取/解析/分类/展开，单源故障隔离）
   */
  async syncRssSources(options?: {
    sources?: readonly RssMediaSourceConfig[];
    pollGroup?: 'fast' | 'standard' | 'all';
    sourceCategory?: 'zh_flash' | 'global_media' | 'all';
    concurrency?: number;
    nowMs?: number;
  }): Promise<SyncRssBatchSummary> {
    const startedAt = new Date();
    const nowMs = options?.nowMs ?? Date.now();
    const baseSources = options?.sources ?? RSS_MEDIA_SOURCES;

    let targetSources = baseSources;
    if (options?.sourceCategory && options.sourceCategory !== 'all') {
      targetSources = targetSources.filter((s) => s.sourceCategory === options.sourceCategory);
    } else if (options?.pollGroup && options.pollGroup !== 'all') {
      targetSources = targetSources.filter((s) => s.pollGroup === options.pollGroup);
    }

    const payloads: WorkerTaskPayload[] = targetSources.map((source) => ({
      type: 'rss_source',
      source,
      nowMs,
    }));

    const settled = await this.getOrCreateWorkerPool().runBatch<RssWorkerTaskOutput>(payloads);

    const perSource: SyncSingleRssSummary[] = [];
    const categoryCounts: Record<string, number> = {};
    let totalFetched = 0;
    let totalInserted = 0;
    let totalAssetEventsInserted = 0;
    let totalSkippedExisting = 0;
    let succeededSources = 0;
    let failedSources = 0;

    for (let i = 0; i < settled.length; i += 1) {
      const src = targetSources[i]!;
      const item = settled[i]!;

      if (item.status === 'rejected' || !item.value.ok) {
        const errMsg =
          item.status === 'rejected'
            ? item.reason instanceof Error
              ? item.reason.message
              : String(item.reason)
            : (item.value.error ?? 'RSS 拉取失败');
        const elapsedMs = item.status === 'fulfilled' ? item.value.elapsedMs : 0;
        const threadId = item.status === 'fulfilled' ? item.value.workerThreadId : -1;

        failedSources += 1;
        await Promise.all([
          this.upsertSyncWatermark({
            taskType: 'intel_rss',
            scopeKey: src.id,
            status: 'failed',
            recordsSyncedDelta: 0,
            startedAt,
            finishedAt: new Date(),
            lastError: errMsg,
            meta: { url: src.url, elapsedMs, workerThreadId: threadId },
          }),
          this.updateSourceRegistry({
            sourceKey: src.id,
            ok: false,
            itemsSyncedDelta: 0,
            error: errMsg,
            meta: { elapsedMs, workerThreadId: threadId },
          }),
        ]);

        perSource.push({
          source: src.id,
          sourceCategory: src.sourceCategory,
          name: src.name,
          lang: src.lang,
          ok: false,
          fetched: 0,
          inserted: 0,
          assetEventsInserted: 0,
          skippedExisting: 0,
          elapsedMs,
          earliestPublishedMs: null,
          latestPublishedMs: null,
          workerThreadId: threadId,
          error: errMsg,
        });
        continue;
      }

      const out = item.value;
      const candidates = out.rawRows;
      const unseen = await this.filterUnseenRows(candidates);
      const unseenIds = new Set(unseen.map((r) => r.item_id));
      const unseenEvents = out.assetEventRows.filter((e) => unseenIds.has(e.item_id));

      if (unseen.length > 0) {
        await this.chRw.insert({
          table: 'echelonfi_raw.intel_media_items',
          values: unseen,
          format: 'JSONEachRow',
        });
        if (unseenEvents.length > 0) {
          await this.chRw.insert({
            table: 'echelonfi.intel_asset_category_events',
            values: unseenEvents,
            format: 'JSONEachRow',
          });
        }
        await this.markSeenItemIds(unseen.map((r) => r.item_id));
      }

      for (const row of candidates) {
        incrementCategoryCount(categoryCounts, row.event_category);
      }

      const earliest = candidates[0]?.published_at_ms ?? null;
      const latest = candidates[candidates.length - 1]?.published_at_ms ?? null;
      const skipped = candidates.length - unseen.length;

      succeededSources += 1;
      totalFetched += candidates.length;
      totalInserted += unseen.length;
      totalAssetEventsInserted += unseenEvents.length;
      totalSkippedExisting += skipped;

      await Promise.all([
        this.upsertSyncWatermark({
          taskType: 'intel_rss',
          scopeKey: src.id,
          status: 'ok',
          lastSyncedTimeMs: latest,
          earliestCoveredTimeMs: earliest,
          recordsSyncedDelta: unseen.length,
          startedAt,
          finishedAt: new Date(),
          lastError: null,
          meta: {
            lang: src.lang,
            sourceCategory: src.sourceCategory,
            elapsedMs: out.elapsedMs,
            fetched: candidates.length,
            inserted: unseen.length,
            assetEventsInserted: unseenEvents.length,
            skippedExisting: skipped,
            workerThreadId: out.workerThreadId,
          },
        }),
        this.updateSourceRegistry({
          sourceKey: src.id,
          ok: true,
          itemsSyncedDelta: unseen.length,
          meta: {
            elapsedMs: out.elapsedMs,
            fetched: candidates.length,
            inserted: unseen.length,
            assetEventsInserted: unseenEvents.length,
            workerThreadId: out.workerThreadId,
          },
        }),
      ]);

      perSource.push({
        source: src.id,
        sourceCategory: src.sourceCategory,
        name: src.name,
        lang: src.lang,
        ok: true,
        fetched: candidates.length,
        inserted: unseen.length,
        assetEventsInserted: unseenEvents.length,
        skippedExisting: skipped,
        elapsedMs: out.elapsedMs,
        earliestPublishedMs: earliest,
        latestPublishedMs: latest,
        workerThreadId: out.workerThreadId,
      });
    }

    return {
      totalSources: targetSources.length,
      succeededSources,
      failedSources,
      totalFetched,
      totalInserted,
      totalAssetEventsInserted,
      totalSkippedExisting,
      categoryCounts,
      perSource,
    };
  }

  /**
   * 一键多线程全并行采集加速：并行执行 F&G + Binance CMS + 9 路 RSS，单源异常完全隔离
   */
  async syncAllParallel(options?: {
    mode?: 'backfill' | 'realtime';
    fngLimit?: number;
    binanceDays?: number;
    binanceMaxPages?: number;
    concurrency?: number;
    skipFng?: boolean;
    skipBinance?: boolean;
    skipRss?: boolean;
    nowMs?: number;
  }): Promise<SyncAllParallelResult> {
    const startedMs = Date.now();
    const mode = options?.mode ?? 'backfill';
    const isBackfill = mode === 'backfill';
    const concurrency = Math.max(1, Math.trunc(options?.concurrency ?? DEFAULT_INTEL_CONCURRENCY));
    const nowMs = options?.nowMs;

    let fearGreed: SyncFearAndGreedSummary | null = null;
    let binanceCms: SyncBinanceCmsSummary | null = null;
    let rss: SyncRssBatchSummary | null = null;
    const errors: Array<{ task: 'fng' | 'binance' | 'rss'; error: string }> = [];

    const tasks: Array<Promise<void>> = [];

    if (!options?.skipFng) {
      tasks.push(
        this.syncFearAndGreed({
          limit: options?.fngLimit ?? (isBackfill ? 210 : 7),
          isBackfill,
          nowMs,
        })
          .then((res) => {
            fearGreed = res;
          })
          .catch((err) => {
            errors.push({
              task: 'fng',
              error: err instanceof Error ? err.message : String(err),
            });
          }),
      );
    }

    if (!options?.skipBinance) {
      tasks.push(
        this.syncBinanceCms({
          lookbackDays: options?.binanceDays ?? (isBackfill ? 100 : 3),
          maxPagesPerCatalog: options?.binanceMaxPages ?? (isBackfill ? 35 : 3),
          pageSize: 20,
          concurrency,
          isBackfill,
          nowMs,
        })
          .then((res) => {
            binanceCms = res;
          })
          .catch((err) => {
            errors.push({
              task: 'binance',
              error: err instanceof Error ? err.message : String(err),
            });
          }),
      );
    }

    if (!options?.skipRss) {
      tasks.push(
        this.syncRssSources({
          pollGroup: 'all',
          concurrency,
          nowMs,
        })
          .then((res) => {
            rss = res;
          })
          .catch((err) => {
            errors.push({
              task: 'rss',
              error: err instanceof Error ? err.message : String(err),
            });
          }),
      );
    }

    await Promise.all(tasks);

    return {
      concurrency,
      workerPoolMode: this.getWorkerPoolStats().mode,
      elapsedMs: Date.now() - startedMs,
      fearGreed,
      binanceCms,
      rss,
      errors,
    };
  }

  /**
   * 脱敏点时查询接口（升级走高速前缀索引表 echelonfi.intel_asset_category_events，仅通过 echelon_research_ro 只读）
   * 严格执行红队两层 SQL：内层按 asset_symbol 前缀索引 + ORDER BY ingested_at_ms ASC LIMIT 1 BY item_id 锁首版，
   * 外层施加 PIT 门控与完整 4 分支 impact_scope 路由 + uniqExact(event_dedup_bucket)
   */
  async queryPitAnonymizedIntel(params: {
    asOfMs: number;
    windowMs?: number;
    assetClass?: 'major' | 'altcoin' | 'HIP-3';
    coin?: string;
  }): Promise<PitAnonymizedIntelResult> {
    const asOfMs = Math.trunc(params.asOfMs);
    const windowMs = Math.max(60_000, Math.trunc(params.windowMs ?? 6 * 3_600_000));
    const assetClass = params.assetClass ?? 'major';
    const { coin, assetTag } = normalizeQueryCoin(params.coin ?? 'BTC');

    const [mediaRes, coverageRes, fearGreed] = await Promise.all([
      this.chRo.query({
        query: `
          SELECT
            event_category,
            impact_scope,
            max(severity_level) AS max_severity,
            round(avg(sentiment_score), 4) AS avg_sentiment,
            uniqExact(event_dedup_bucket) AS distinct_event_count,
            max(published_at_ms) AS latest_published_at_ms
          FROM (
            SELECT
              item_id,
              asset_symbol,
              event_category,
              impact_scope,
              severity_level,
              sentiment_score,
              event_dedup_bucket,
              published_at_ms,
              ingested_at_ms,
              effective_available_at_ms
            FROM echelonfi.intel_asset_category_events
            WHERE asset_symbol IN ('MARKET', {coin:String}, {assetTag:String})
              AND published_at_ms >= {asOfMs:Int64} - {windowMs:Int64} - 86400000
              AND published_at_ms <= {asOfMs:Int64} + 86400000
            ORDER BY ingested_at_ms ASC, effective_available_at_ms ASC, if(asset_symbol IN ({coin:String}, {assetTag:String}), 0, 1) ASC
            LIMIT 1 BY item_id
          )
          WHERE published_at_ms >= {asOfMs:Int64} - {windowMs:Int64}
            AND published_at_ms <= {asOfMs:Int64}
            AND effective_available_at_ms <= {asOfMs:Int64}
            AND (
              impact_scope = 'market_wide'
              OR (impact_scope = 'major_only' AND {assetClass:String} = 'major')
              OR (impact_scope = 'altcoin_sector' AND {assetClass:String} = 'altcoin')
              OR asset_symbol = {coin:String}
              OR asset_symbol = {assetTag:String}
            )
          GROUP BY event_category, impact_scope
        `,
        query_params: { asOfMs, windowMs, assetClass, coin, assetTag },
        format: 'JSONEachRow',
      }),
      this.chRo.query({
        query: `
          SELECT countIf(is_backfilled = 0) AS realtime_rss_cnt
          FROM echelonfi.intel_asset_category_events
          WHERE published_at_ms >= {asOfMs:Int64} - 86400000
            AND published_at_ms <= {asOfMs:Int64}
            AND effective_available_at_ms <= {asOfMs:Int64}
        `,
        query_params: { asOfMs },
        format: 'JSONEachRow',
      }),
      this.queryPitMacroIndex({ asOfMs, indexName: 'fear_greed_index', limit: 1 }).then(
        (rows) => rows[0] ?? null,
      ),
    ]);

    const rawAggRows = await mediaRes.json<{
      event_category: EventCategory;
      impact_scope: ImpactScope;
      max_severity: number | string;
      avg_sentiment: number | string;
      distinct_event_count: number | string;
      latest_published_at_ms: number | string;
    }>();

    const coverageRows = await coverageRes.json<{ realtime_rss_cnt: number | string }>();
    const hasRealtimeRss = Number(coverageRows[0]?.realtime_rss_cnt ?? 0) > 0;

    const categories: PitAnonymizedCategoryAgg[] = rawAggRows.map((row) => ({
      eventCategory: row.event_category,
      impactScope: row.impact_scope,
      maxSeverity: Number(row.max_severity),
      avgSentiment: Number(row.avg_sentiment),
      distinctEventCount: Number(row.distinct_event_count),
      latestPublishedAtMs: Number(row.latest_published_at_ms),
    }));

    let maxSeverity = 0;
    let totalDistinctEvents = 0;
    let weightedSentimentSum = 0;
    let dominantCategory: EventCategory = 'none';
    let dominantScore = -1;
    let inMacroEventWindow = false;

    for (const c of categories) {
      if (c.maxSeverity > maxSeverity) maxSeverity = c.maxSeverity;
      totalDistinctEvents += c.distinctEventCount;
      weightedSentimentSum += c.avgSentiment * c.distinctEventCount;

      if (c.eventCategory !== 'none') {
        const rankScore = c.maxSeverity * 100 + c.distinctEventCount;
        if (rankScore > dominantScore) {
          dominantScore = rankScore;
          dominantCategory = c.eventCategory;
        }
      }

      if (c.impactScope === 'market_wide' && c.maxSeverity >= 3 && c.eventCategory !== 'none') {
        inMacroEventWindow = true;
      }
    }

    const avgSentiment =
      totalDistinctEvents > 0
        ? Number((weightedSentimentSum / totalDistinctEvents).toFixed(4))
        : 0;

    return {
      asOfMs,
      windowMs,
      assetClass,
      coin,
      mediaCoverageMode: hasRealtimeRss ? 'full_rss_and_macro' : 'macro_and_exchange_only',
      maxSeverity,
      avgSentiment,
      distinctEventCount: totalDistinctEvents,
      dominantEventCategory: dominantCategory,
      inMacroEventWindow,
      categories,
      fearGreed,
    };
  }

  /** 按资产高速直查脱敏展开表 echelonfi.intel_asset_category_events（走 asset_symbol 最左前缀索引） */
  async queryEventsByAsset(params: {
    coin: string;
    asOfMs?: number;
    windowMs?: number;
    category?: EventCategory;
    minSeverity?: number;
    limit?: number;
  }): Promise<QueryEventsByAssetResult> {
    const asOfMs = Math.trunc(params.asOfMs ?? Date.now());
    const windowMs = Math.max(60_000, Math.trunc(params.windowMs ?? 7 * 86_400_000));
    const minSeverity = Math.max(0, Math.min(4, Math.trunc(params.minSeverity ?? 0)));
    const limit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 50)));
    const { coin, assetTag } = normalizeQueryCoin(params.coin);
    const hasCategory = Boolean(params.category);

    const res = await this.chRo.query({
      query: `
        SELECT
          item_id,
          asset_symbol,
          event_category,
          source,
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
        FROM (
          SELECT *
          FROM echelonfi.intel_asset_category_events
          WHERE asset_symbol IN ({coin:String}, {assetTag:String})
            AND published_at_ms >= {asOfMs:Int64} - {windowMs:Int64} - 86400000
            AND published_at_ms <= {asOfMs:Int64} + 86400000
          ORDER BY ingested_at_ms ASC
          LIMIT 1 BY item_id
        )
        WHERE published_at_ms >= {asOfMs:Int64} - {windowMs:Int64}
          AND published_at_ms <= {asOfMs:Int64}
          AND effective_available_at_ms <= {asOfMs:Int64}
          AND severity_level >= {minSeverity:UInt8}
          ${hasCategory ? 'AND event_category = {category:String}' : ''}
        ORDER BY effective_available_at_ms DESC
        LIMIT {limit:UInt32}
      `,
      query_params: {
        coin,
        assetTag,
        asOfMs,
        windowMs,
        minSeverity,
        limit,
        ...(hasCategory ? { category: params.category } : {}),
      },
      format: 'JSONEachRow',
    });

    const rows = await res.json<{
      item_id: string;
      asset_symbol: string;
      event_category: EventCategory;
      source: string;
      source_category: IntelSourceCategory;
      asset_class: IntelAssetClass;
      impact_scope: ImpactScope;
      severity_level: number | string;
      sentiment_score: number | string;
      event_dedup_bucket: string;
      published_at_ms: number | string;
      ingested_at_ms: number | string;
      effective_available_at_ms: number | string;
      is_backfilled: number | string;
    }>();

    const events: AnonymizedAssetEventDto[] = rows.map((r) => ({
      itemId: r.item_id,
      assetSymbol: r.asset_symbol,
      eventCategory: r.event_category,
      source: r.source,
      sourceCategory: r.source_category,
      assetClass: r.asset_class,
      impactScope: r.impact_scope,
      severityLevel: Number(r.severity_level),
      sentimentScore: Number(r.sentiment_score),
      eventDedupBucket: r.event_dedup_bucket,
      publishedAtMs: Number(r.published_at_ms),
      ingestedAtMs: Number(r.ingested_at_ms),
      effectiveAvailableAtMs: Number(r.effective_available_at_ms),
      isBackfilled: Number(r.is_backfilled) === 1,
    }));

    const catMap = new Map<
      EventCategory,
      { count: number; maxSeverity: number; sentimentSum: number }
    >();
    const bucketSet = new Set<string>();
    for (const ev of events) {
      bucketSet.add(ev.eventDedupBucket);
      const curr = catMap.get(ev.eventCategory) ?? { count: 0, maxSeverity: 0, sentimentSum: 0 };
      curr.count += 1;
      if (ev.severityLevel > curr.maxSeverity) curr.maxSeverity = ev.severityLevel;
      curr.sentimentSum += ev.sentimentScore;
      catMap.set(ev.eventCategory, curr);
    }

    return {
      coin,
      matchedAssetTag: assetTag,
      asOfMs,
      windowMs,
      totalEvents: events.length,
      distinctBuckets: bucketSet.size,
      categoryBreakdown: [...catMap.entries()]
        .map(([eventCategory, v]) => ({
          eventCategory,
          count: v.count,
          maxSeverity: v.maxSeverity,
          avgSentiment: Number((v.sentimentSum / v.count).toFixed(4)),
        }))
        .sort((a, b) => b.count - a.count),
      events,
    };
  }

  /** 按分类高速直查脱敏展开表 echelonfi.intel_asset_category_events */
  async queryEventsByCategory(params: {
    category: EventCategory;
    asOfMs?: number;
    windowMs?: number;
    assetSymbol?: string;
    minSeverity?: number;
    limit?: number;
  }): Promise<QueryEventsByCategoryResult> {
    const asOfMs = Math.trunc(params.asOfMs ?? Date.now());
    const windowMs = Math.max(60_000, Math.trunc(params.windowMs ?? 7 * 86_400_000));
    const minSeverity = Math.max(0, Math.min(4, Math.trunc(params.minSeverity ?? 0)));
    const limit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 50)));
    const hasAsset = Boolean(params.assetSymbol);
    const assetNorm = params.assetSymbol ? normalizeQueryCoin(params.assetSymbol) : null;

    const res = await this.chRo.query({
      query: `
        SELECT
          item_id,
          asset_symbol,
          event_category,
          source,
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
        FROM (
          SELECT *
          FROM echelonfi.intel_asset_category_events
          WHERE event_category = {category:String}
            ${hasAsset ? 'AND asset_symbol IN ({coin:String}, {assetTag:String})' : ''}
            AND published_at_ms >= {asOfMs:Int64} - {windowMs:Int64} - 86400000
            AND published_at_ms <= {asOfMs:Int64} + 86400000
          ORDER BY ingested_at_ms ASC
          LIMIT 1 BY (item_id, asset_symbol)
        )
        WHERE published_at_ms >= {asOfMs:Int64} - {windowMs:Int64}
          AND published_at_ms <= {asOfMs:Int64}
          AND effective_available_at_ms <= {asOfMs:Int64}
          AND severity_level >= {minSeverity:UInt8}
        ORDER BY effective_available_at_ms DESC
        LIMIT {limit:UInt32}
      `,
      query_params: {
        category: params.category,
        asOfMs,
        windowMs,
        minSeverity,
        limit,
        ...(assetNorm ? { coin: assetNorm.coin, assetTag: assetNorm.assetTag } : {}),
      },
      format: 'JSONEachRow',
    });

    const rows = await res.json<{
      item_id: string;
      asset_symbol: string;
      event_category: EventCategory;
      source: string;
      source_category: IntelSourceCategory;
      asset_class: IntelAssetClass;
      impact_scope: ImpactScope;
      severity_level: number | string;
      sentiment_score: number | string;
      event_dedup_bucket: string;
      published_at_ms: number | string;
      ingested_at_ms: number | string;
      effective_available_at_ms: number | string;
      is_backfilled: number | string;
    }>();

    const events: AnonymizedAssetEventDto[] = rows.map((r) => ({
      itemId: r.item_id,
      assetSymbol: r.asset_symbol,
      eventCategory: r.event_category,
      source: r.source,
      sourceCategory: r.source_category,
      assetClass: r.asset_class,
      impactScope: r.impact_scope,
      severityLevel: Number(r.severity_level),
      sentimentScore: Number(r.sentiment_score),
      eventDedupBucket: r.event_dedup_bucket,
      publishedAtMs: Number(r.published_at_ms),
      ingestedAtMs: Number(r.ingested_at_ms),
      effectiveAvailableAtMs: Number(r.effective_available_at_ms),
      isBackfilled: Number(r.is_backfilled) === 1,
    }));

    const assetMap = new Map<
      string,
      { assetClass: IntelAssetClass; count: number; maxSeverity: number }
    >();
    const bucketSet = new Set<string>();
    for (const ev of events) {
      bucketSet.add(ev.eventDedupBucket);
      const curr = assetMap.get(ev.assetSymbol) ?? {
        assetClass: ev.assetClass,
        count: 0,
        maxSeverity: 0,
      };
      curr.count += 1;
      if (ev.severityLevel > curr.maxSeverity) curr.maxSeverity = ev.severityLevel;
      assetMap.set(ev.assetSymbol, curr);
    }

    return {
      category: params.category,
      asOfMs,
      windowMs,
      totalEvents: events.length,
      distinctBuckets: bucketSet.size,
      assetBreakdown: [...assetMap.entries()]
        .map(([assetSymbol, v]) => ({
          assetSymbol,
          assetClass: v.assetClass,
          count: v.count,
          maxSeverity: v.maxSeverity,
        }))
        .sort((a, b) => b.count - a.count),
      events,
    };
  }

  /** 点时查询宏观情绪指标（严格 published_at_ms <= asOfMs AND effective_available_at_ms <= asOfMs） */
  async queryPitMacroIndex(params: {
    asOfMs: number;
    indexName?: string;
    limit?: number;
    maxStalenessMs?: number;
  }): Promise<PitMacroIndexDto[]> {
    const asOfMs = Math.trunc(params.asOfMs);
    const indexName = params.indexName ?? 'fear_greed_index';
    const limit = Math.min(365, Math.max(1, Math.trunc(params.limit ?? 1)));
    const maxStalenessMs =
      params.maxStalenessMs ?? (limit === 1 ? 172_800_000 : 365 * 86_400_000);

    const res = await this.chRo.query({
      query: `
        SELECT
          index_name,
          value_num,
          classification,
          published_at_ms,
          effective_available_at_ms
        FROM echelonfi.intel_macro_indices FINAL
        WHERE index_name = {indexName:String}
          AND published_at_ms <= {asOfMs:Int64}
          AND effective_available_at_ms <= {asOfMs:Int64}
          AND published_at_ms >= {asOfMs:Int64} - {maxStalenessMs:Int64}
        ORDER BY published_at_ms DESC
        LIMIT {limit:UInt32}
      `,
      query_params: { indexName, asOfMs, maxStalenessMs, limit },
      format: 'JSONEachRow',
    });

    const rows = await res.json<{
      index_name: string;
      value_num: number | string;
      classification: string;
      published_at_ms: number | string;
      effective_available_at_ms: number | string;
    }>();

    return rows.map((row) => {
      const valueNum = Number(row.value_num);
      return {
        indexName: row.index_name,
        valueNum,
        valueBucket5: toBucket5(valueNum),
        classification: row.classification,
        publishedAtMs: Number(row.published_at_ms),
        effectiveAvailableAtMs: Number(row.effective_available_at_ms),
      };
    });
  }

  /** 查询情报采集健康度、多线程池、每源注册状态以及按分类/按资产统计（绝不含原文） */
  async getCollectorStatus(): Promise<IntelCollectorStatusDto> {
    const [registry, watermarks, bySourceRes, byCatViewRes, byCatAceRes, byAssetAceRes, macroRes] =
      await Promise.all([
        this.readPgRegistryStatus(),
        this.readPgWatermarks(),
        this.chRo.query({
          query: `
            SELECT
              source,
              count() AS total_items,
              min(published_at_ms) AS earliest_ms,
              max(published_at_ms) AS latest_ms
            FROM (
              SELECT item_id, source, published_at_ms
              FROM echelonfi.v_intel_media_anonymized
              ORDER BY ingested_at_ms ASC
              LIMIT 1 BY item_id
            )
            GROUP BY source
            ORDER BY source ASC
          `,
          format: 'JSONEachRow',
        }),
        this.chRo.query({
          query: `
            SELECT
              event_category,
              count() AS total_items,
              uniqExact(event_dedup_bucket) AS distinct_buckets
            FROM (
              SELECT item_id, event_category, event_dedup_bucket
              FROM echelonfi.v_intel_media_anonymized
              ORDER BY ingested_at_ms ASC
              LIMIT 1 BY item_id
            )
            GROUP BY event_category
            ORDER BY total_items DESC
          `,
          format: 'JSONEachRow',
        }),
        this.chRo.query({
          query: `
            SELECT
              event_category,
              count() AS expanded_rows,
              uniqExact(item_id) AS distinct_items,
              uniqExact(event_dedup_bucket) AS distinct_buckets,
              max(severity_level) AS max_severity
            FROM echelonfi.intel_asset_category_events
            GROUP BY event_category
            ORDER BY distinct_items DESC
          `,
          format: 'JSONEachRow',
        }),
        this.chRo.query({
          query: `
            SELECT
              asset_symbol,
              any(asset_class) AS asset_class,
              count() AS expanded_rows,
              uniqExact(item_id) AS distinct_items,
              uniqExact(event_dedup_bucket) AS distinct_buckets
            FROM echelonfi.intel_asset_category_events
            GROUP BY asset_symbol
            ORDER BY distinct_items DESC
            LIMIT 30
          `,
          format: 'JSONEachRow',
        }),
        this.chRo.query({
          query: `
            SELECT
              index_name,
              count() AS total_rows,
              min(published_at_ms) AS earliest_ms,
              max(published_at_ms) AS latest_ms
            FROM echelonfi.intel_macro_indices FINAL
            GROUP BY index_name
            ORDER BY index_name ASC
          `,
          format: 'JSONEachRow',
        }),
      ]);

    const bySourceRows = await bySourceRes.json<{
      source: string;
      total_items: number | string;
      earliest_ms: number | string;
      latest_ms: number | string;
    }>();
    const byCatViewRows = await byCatViewRes.json<{
      event_category: string;
      total_items: number | string;
      distinct_buckets: number | string;
    }>();
    const byCatAceRows = await byCatAceRes.json<{
      event_category: string;
      expanded_rows: number | string;
      distinct_items: number | string;
      distinct_buckets: number | string;
      max_severity: number | string;
    }>();
    const byAssetAceRows = await byAssetAceRes.json<{
      asset_symbol: string;
      asset_class: string;
      expanded_rows: number | string;
      distinct_items: number | string;
      distinct_buckets: number | string;
    }>();
    const macroRows = await macroRes.json<{
      index_name: string;
      total_rows: number | string;
      earliest_ms: number | string;
      latest_ms: number | string;
    }>();

    return {
      workerPool: this.getWorkerPoolStats(),
      registry,
      watermarks,
      mediaBySource: bySourceRows.map((r) => ({
        source: r.source,
        totalItems: Number(r.total_items),
        earliestPublishedAtMs: Number(r.earliest_ms) || null,
        latestPublishedAtMs: Number(r.latest_ms) || null,
      })),
      mediaByCategory: byCatViewRows.map((r) => ({
        eventCategory: r.event_category,
        totalItems: Number(r.total_items),
        distinctBuckets: Number(r.distinct_buckets),
      })),
      byCategory: byCatAceRows.map((r) => ({
        eventCategory: r.event_category,
        expandedRows: Number(r.expanded_rows),
        distinctItems: Number(r.distinct_items),
        distinctBuckets: Number(r.distinct_buckets),
        maxSeverity: Number(r.max_severity),
      })),
      byAsset: byAssetAceRows.map((r) => ({
        assetSymbol: r.asset_symbol,
        assetClass: r.asset_class,
        expandedRows: Number(r.expanded_rows),
        distinctItems: Number(r.distinct_items),
        distinctBuckets: Number(r.distinct_buckets),
      })),
      macroIndices: macroRows.map((r) => ({
        indexName: r.index_name,
        totalRows: Number(r.total_rows),
        earliestPublishedAtMs: Number(r.earliest_ms) || null,
        latestPublishedAtMs: Number(r.latest_ms) || null,
      })),
    };
  }

  /** Immutable First-Seen 过滤：已存在的 item_id 绝不覆写历史记录 */
  private async filterUnseenRows(rows: IntelMediaRawRow[]): Promise<IntelMediaRawRow[]> {
    if (rows.length === 0) return [];

    const existingIds = new Set<string>();
    const allIds = rows.map((r) => r.item_id);

    if (this.redis) {
      try {
        const flags = await this.redis.smismember(REDIS_SEEN_IDS_KEY, ...allIds);
        for (let i = 0; i < allIds.length; i += 1) {
          if (flags[i] === 1) {
            existingIds.add(allIds[i]!);
          }
        }
      } catch {
        // Redis 不可用时无缝回退至 ClickHouse 精确查重
      }
    }

    const remainingIds = allIds.filter((id) => !existingIds.has(id));
    if (remainingIds.length > 0) {
      const chunkSize = 500;
      for (let i = 0; i < remainingIds.length; i += chunkSize) {
        const chunk = remainingIds.slice(i, i + chunkSize);
        const res = await this.chRw.query({
          query: `
            SELECT DISTINCT item_id
            FROM echelonfi_raw.intel_media_items
            WHERE item_id IN {ids:Array(String)}
          `,
          query_params: { ids: chunk },
          format: 'JSONEachRow',
        });
        const found = await res.json<{ item_id: string }>();
        for (const f of found) {
          existingIds.add(f.item_id);
        }
      }
    }

    return rows.filter((r) => !existingIds.has(r.item_id));
  }

  private async markSeenItemIds(itemIds: string[]): Promise<void> {
    if (!this.redis || itemIds.length === 0) return;
    try {
      const pipeline = this.redis.pipeline();
      pipeline.sadd(REDIS_SEEN_IDS_KEY, ...itemIds);
      pipeline.expire(REDIS_SEEN_IDS_KEY, REDIS_SEEN_IDS_TTL_SEC);
      await pipeline.exec();
    } catch {
      // Redis 缓存更新失败不影响主写入结果
    }
  }

  private async updateSourceRegistry(params: {
    sourceKey: string;
    ok: boolean;
    itemsSyncedDelta: number;
    error?: string;
    meta?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.pg) return;
    try {
      if (params.ok) {
        await this.pg.query(
          `
          UPDATE data_center.intel_source_registry
          SET
            last_success_at = NOW(),
            last_error = $2,
            consecutive_failures = 0,
            total_items_synced = total_items_synced + $3,
            meta_json = $4::jsonb,
            updated_at = NOW()
          WHERE source_key = $1
          `,
          [
            params.sourceKey,
            params.error ?? null,
            params.itemsSyncedDelta,
            JSON.stringify(params.meta ?? {}),
          ],
        );
      } else {
        await this.pg.query(
          `
          UPDATE data_center.intel_source_registry
          SET
            last_error_at = NOW(),
            last_error = $2,
            consecutive_failures = consecutive_failures + 1,
            meta_json = $3::jsonb,
            updated_at = NOW()
          WHERE source_key = $1
          `,
          [params.sourceKey, params.error ?? '同步失败', JSON.stringify(params.meta ?? {})],
        );
      }
    } catch {
      // 注册表状态更新失败不阻断采集主链路
    }
  }

  private async upsertSyncWatermark(params: {
    taskType: SyncWatermarkTaskType;
    scopeKey: string;
    status: SyncWatermarkStatus;
    lastSyncedTimeMs?: number | null;
    earliestCoveredTimeMs?: number | null;
    recordsSyncedDelta: number;
    startedAt: Date;
    finishedAt: Date;
    lastError: string | null;
    meta?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.pg) return;
    try {
      await this.pg.query(
        `
        INSERT INTO data_center.sync_watermarks (
          task_type,
          network,
          scope_key,
          last_synced_time_ms,
          earliest_covered_time_ms,
          status,
          consecutive_failures,
          records_synced_total,
          last_run_started_at,
          last_run_finished_at,
          last_error,
          meta_json,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, NOW())
        ON CONFLICT (task_type, network, scope_key)
        DO UPDATE SET
          last_synced_time_ms = COALESCE(
            GREATEST(data_center.sync_watermarks.last_synced_time_ms, EXCLUDED.last_synced_time_ms),
            EXCLUDED.last_synced_time_ms,
            data_center.sync_watermarks.last_synced_time_ms
          ),
          earliest_covered_time_ms = COALESCE(
            LEAST(data_center.sync_watermarks.earliest_covered_time_ms, EXCLUDED.earliest_covered_time_ms),
            EXCLUDED.earliest_covered_time_ms,
            data_center.sync_watermarks.earliest_covered_time_ms
          ),
          status = EXCLUDED.status,
          consecutive_failures = CASE
            WHEN EXCLUDED.status = 'failed' THEN data_center.sync_watermarks.consecutive_failures + 1
            ELSE 0
          END,
          records_synced_total = data_center.sync_watermarks.records_synced_total + EXCLUDED.records_synced_total,
          last_run_started_at = EXCLUDED.last_run_started_at,
          last_run_finished_at = EXCLUDED.last_run_finished_at,
          last_error = EXCLUDED.last_error,
          meta_json = EXCLUDED.meta_json,
          updated_at = NOW()
        `,
        [
          params.taskType,
          this.network,
          params.scopeKey,
          params.lastSyncedTimeMs ?? null,
          params.earliestCoveredTimeMs ?? null,
          params.status,
          params.status === 'failed' ? 1 : 0,
          params.recordsSyncedDelta,
          params.startedAt.toISOString(),
          params.finishedAt.toISOString(),
          params.lastError,
          JSON.stringify(params.meta ?? {}),
        ],
      );
    } catch {
      // PG 水位线写入失败不中断情报主链路
    }
  }

  private async readPgRegistryStatus(): Promise<IntelCollectorStatusDto['registry']> {
    if (!this.pg) {
      return { activeAliasesCount: this.loadedAliases.length, taxonomyCategoriesCount: 8, sources: [] };
    }
    try {
      const [srcRes, aliasCntRes, taxCntRes] = await Promise.all([
        this.pg.query<{
          source_key: string;
          name: string;
          source_category: string;
          lang: string;
          poll_interval_sec: number;
          enabled: boolean;
          last_success_at: Date | null;
          last_error_at: Date | null;
          last_error: string | null;
          consecutive_failures: number;
          total_items_synced: string;
        }>(
          `
          SELECT
            source_key, name, source_category, lang, poll_interval_sec, enabled,
            last_success_at, last_error_at, last_error, consecutive_failures, total_items_synced
          FROM data_center.intel_source_registry
          ORDER BY source_category ASC, source_key ASC
          `,
        ),
        this.pg.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM data_center.intel_asset_aliases WHERE network = $1 AND is_active = TRUE`,
          [this.network],
        ),
        this.pg.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM data_center.intel_category_taxonomy WHERE is_active = TRUE`,
        ),
      ]);

      return {
        activeAliasesCount: Number(aliasCntRes.rows[0]?.cnt ?? 0),
        taxonomyCategoriesCount: Number(taxCntRes.rows[0]?.cnt ?? 0),
        sources: srcRes.rows.map((r) => ({
          sourceKey: r.source_key,
          name: r.name,
          sourceCategory: r.source_category,
          lang: r.lang,
          pollIntervalSec: r.poll_interval_sec,
          enabled: r.enabled,
          lastSuccessAt: r.last_success_at ? r.last_success_at.toISOString() : null,
          lastErrorAt: r.last_error_at ? r.last_error_at.toISOString() : null,
          lastError: r.last_error,
          consecutiveFailures: r.consecutive_failures,
          totalItemsSynced: Number(r.total_items_synced),
        })),
      };
    } catch {
      return { activeAliasesCount: this.loadedAliases.length, taxonomyCategoriesCount: 8, sources: [] };
    }
  }

  private async readPgWatermarks(): Promise<IntelCollectorStatusDto['watermarks']> {
    if (!this.pg) return [];
    try {
      const res = await this.pg.query<{
        task_type: string;
        network: string;
        scope_key: string;
        status: string;
        last_synced_time_ms: string | null;
        earliest_covered_time_ms: string | null;
        records_synced_total: string;
        consecutive_failures: number;
        last_run_finished_at: Date | null;
        last_error: string | null;
      }>(
        `
        SELECT
          task_type,
          network,
          scope_key,
          status,
          last_synced_time_ms,
          earliest_covered_time_ms,
          records_synced_total,
          consecutive_failures,
          last_run_finished_at,
          last_error
        FROM data_center.sync_watermarks
        WHERE task_type IN ('intel_macro_indices', 'intel_binance_cms', 'intel_rss')
        ORDER BY task_type ASC, scope_key ASC
        `,
      );
      return res.rows.map((r) => ({
        taskType: r.task_type,
        network: r.network,
        scopeKey: r.scope_key,
        status: r.status,
        lastSyncedTimeMs: r.last_synced_time_ms ? Number(r.last_synced_time_ms) : null,
        earliestCoveredTimeMs: r.earliest_covered_time_ms
          ? Number(r.earliest_covered_time_ms)
          : null,
        recordsSyncedTotal: Number(r.records_synced_total),
        consecutiveFailures: r.consecutive_failures,
        lastRunFinishedAt: r.last_run_finished_at ? r.last_run_finished_at.toISOString() : null,
        lastError: r.last_error,
      }));
    } catch {
      return [];
    }
  }
}
