import {
  buildSeedAliasesFromUniverse,
  compileAssetAliasMatcher,
  extractBaseTicker,
  type AssetAliasRecord,
  type CompiledAssetMatcher,
  type IntelAssetClass,
} from './asset-matcher.js';
import {
  CLASSIFIER_VERSION,
  classifyBinanceAnnouncementTitleOnly,
  classifyMediaEventRuleV1,
  computeEffectiveAvailableAtMs,
  computeEventDedupBucket,
  type EventCategory,
  type ImpactScope,
} from './classifier.js';
import { computeMediaItemId, computeTitleHash } from './rss-parser.js';
import {
  fetchBinanceCmsAnnouncements,
  fetchFearAndGreedIndex,
  fetchSingleRssSource,
  type FetchLike,
  type FearGreedClassification,
  type IntelSourceCategory,
  type MediaSourceId,
  type RssMediaSourceConfig,
} from './sources.js';

export const FG_PUB_LAG_MS = 3_600_000;
export const MEDIA_PUB_LAG_MS = 300_000;

/** echelonfi_raw.intel_media_items 完整写库行结构（含 v2.2 分类与主资产列） */
export interface IntelMediaRawRow {
  item_id: string;
  source: MediaSourceId;
  source_category: IntelSourceCategory;
  source_item_id: string;
  lang: 'en' | 'zh';
  published_at_ms: number;
  ingested_at_ms: number;
  effective_available_at_ms: number;
  pub_lag_ms: number;
  is_backfilled: 0 | 1;
  canonical_url: string;
  raw_title: string;
  raw_summary: string;
  title_hash: string;
  event_dedup_bucket: string;
  event_category: EventCategory;
  impact_scope: ImpactScope;
  primary_asset: string;
  asset_class: IntelAssetClass;
  severity_level: 0 | 1 | 2 | 3 | 4;
  sentiment_score: number;
  asset_tags: string[];
  classifier_version: typeof CLASSIFIER_VERSION;
}

/** echelonfi.intel_asset_category_events 脱敏按资产×分类展开表行结构（绝不含原文/标题/URL） */
export interface IntelAssetCategoryEventRow {
  asset_symbol: string;
  event_category: EventCategory;
  source: MediaSourceId;
  source_category: IntelSourceCategory;
  asset_class: IntelAssetClass;
  impact_scope: ImpactScope;
  severity_level: 0 | 1 | 2 | 3 | 4;
  sentiment_score: number;
  event_dedup_bucket: string;
  item_id: string;
  published_at_ms: number;
  ingested_at_ms: number;
  effective_available_at_ms: number;
  is_backfilled: 0 | 1;
  classifier_version: typeof CLASSIFIER_VERSION;
}

/** echelonfi.intel_macro_indices 写库行结构 */
export interface IntelMacroIndexRow {
  index_name: 'fear_greed_index' | 'hl_chain_tvl_usd' | 'btc_dominance_pct';
  value_num: number;
  classification: FearGreedClassification | 'numeric';
  published_at_ms: number;
  ingested_at_ms: number;
  effective_available_at_ms: number;
  is_backfilled: 0 | 1;
  source: string;
}

/** 将一条脱敏元数据记录按关联资产展开为 intel_asset_category_events 行（保证绝不遗漏 MARKET 与关联币种） */
export function expandMediaToAssetCategoryEvents(params: {
  item_id: string;
  source: MediaSourceId;
  source_category: IntelSourceCategory;
  event_category: EventCategory;
  impact_scope: ImpactScope;
  primary_asset: string;
  asset_class: IntelAssetClass;
  severity_level: 0 | 1 | 2 | 3 | 4;
  sentiment_score: number;
  event_dedup_bucket: string;
  published_at_ms: number;
  ingested_at_ms: number;
  effective_available_at_ms: number;
  is_backfilled: 0 | 1;
  matchedAssets: ReadonlyArray<{ assetSymbol: string; assetClass: IntelAssetClass }>;
}): IntelAssetCategoryEventRow[] {
  const targets = new Map<string, IntelAssetClass>();

  // 1) 系统级/板块级事件（market_wide / major_only / altcoin_sector）或无法定位具体资产的事件必写 'MARKET' 行，
  //    使高速前缀索引查询 WHERE asset_symbol IN ('MARKET', coin, assetTag) 100% 覆盖 4 分支路由零遗漏！
  if (
    params.impact_scope === 'market_wide' ||
    params.impact_scope === 'major_only' ||
    params.impact_scope === 'altcoin_sector' ||
    params.primary_asset === 'MARKET' ||
    params.matchedAssets.length === 0
  ) {
    const marketRowClass: IntelAssetClass =
      params.impact_scope === 'major_only'
        ? 'major'
        : params.impact_scope === 'altcoin_sector'
          ? 'altcoin'
          : 'market_wide';
    targets.set('MARKET', marketRowClass);
  }

  // 2) 关联到的具体原生 / HIP-3 标的各自展开 1 行
  for (const a of params.matchedAssets) {
    const sym = a.assetSymbol.trim();
    if (!sym) continue;
    targets.set(sym, a.assetClass);
    // 若标的是 kPEPE 等缩放币或 xyz:NVDA，同时校验是否需要基础 Ticker（保持精确原生符号为主）
  }

  if (targets.size === 0) {
    targets.set('MARKET', 'market_wide');
  }

  const out: IntelAssetCategoryEventRow[] = [];
  for (const [assetSymbol, assetClass] of targets.entries()) {
    out.push({
      asset_symbol: assetSymbol,
      event_category: params.event_category,
      source: params.source,
      source_category: params.source_category,
      asset_class: assetClass,
      impact_scope: params.impact_scope,
      severity_level: params.severity_level,
      sentiment_score: params.sentiment_score,
      event_dedup_bucket: params.event_dedup_bucket,
      item_id: params.item_id,
      published_at_ms: params.published_at_ms,
      ingested_at_ms: params.ingested_at_ms,
      effective_available_at_ms: params.effective_available_at_ms,
      is_backfilled: params.is_backfilled,
      classifier_version: CLASSIFIER_VERSION,
    });
  }
  return out;
}

export function inferSourceCategory(source: string): IntelSourceCategory {
  if (source === 'binance_cms') return 'exchange_announcement';
  if (source === 'odaily_rss' || source === 'panews_rss' || source === 'wublock_rss') {
    return 'zh_flash';
  }
  if (source === 'alternative_me_fng' || source === 'alternative_fng') return 'macro_index';
  return 'global_media';
}

export type WorkerTaskPayload =
  | {
      type: 'rss_source';
      source: RssMediaSourceConfig;
      nowMs: number;
      timeoutMs?: number;
    }
  | {
      type: 'binance_catalog';
      catalogId: number;
      sinceMs: number;
      maxPages: number;
      pageSize: number;
      isBackfill: boolean;
      nowMs: number;
      timeoutMs?: number;
    }
  | {
      type: 'fng';
      limit: number;
      isBackfill: boolean;
      nowMs: number;
      timeoutMs?: number;
    }
  | {
      type: 'ping';
      payload: string;
    };

export interface RssWorkerTaskOutput {
  type: 'rss_source';
  source: RssMediaSourceConfig;
  ok: boolean;
  elapsedMs: number;
  rawRows: IntelMediaRawRow[];
  assetEventRows: IntelAssetCategoryEventRow[];
  error?: string;
  workerThreadId: number;
}

export interface BinanceCatalogWorkerTaskOutput {
  type: 'binance_catalog';
  catalogId: number;
  ok: boolean;
  pagesFetched: number;
  rawRows: IntelMediaRawRow[];
  assetEventRows: IntelAssetCategoryEventRow[];
  error?: string;
  workerThreadId: number;
}

export interface FngWorkerTaskOutput {
  type: 'fng';
  ok: boolean;
  rows: IntelMacroIndexRow[];
  latestValue: number | null;
  error?: string;
  workerThreadId: number;
}

export interface PingWorkerTaskOutput {
  type: 'ping';
  payload: string;
  aliasCount: number;
  workerThreadId: number;
}

export type WorkerTaskOutput =
  | RssWorkerTaskOutput
  | BinanceCatalogWorkerTaskOutput
  | FngWorkerTaskOutput
  | PingWorkerTaskOutput;

export function createDefaultMatcher(aliases?: readonly AssetAliasRecord[]): CompiledAssetMatcher {
  const effective = aliases && aliases.length > 0 ? aliases : buildSeedAliasesFromUniverse([]);
  return compileAssetAliasMatcher(effective);
}

/**
 * 线程内外单源共用的采集、解析、双语分类与 371+ 资产展开执行器
 */
export async function executeIntelWorkerTask(
  task: WorkerTaskPayload,
  ctx: {
    matcher: CompiledAssetMatcher;
    workerThreadId: number;
    fetchFn?: FetchLike;
  },
): Promise<WorkerTaskOutput> {
  if (task.type === 'ping') {
    return {
      type: 'ping',
      payload: task.payload,
      aliasCount: ctx.matcher.aliasCount,
      workerThreadId: ctx.workerThreadId,
    };
  }

  if (task.type === 'fng') {
    try {
      const points = await fetchFearAndGreedIndex({
        limit: task.limit,
        fetchFn: ctx.fetchFn,
        timeoutMs: task.timeoutMs,
      });
      const rows: IntelMacroIndexRow[] = points.map((p) => ({
        index_name: 'fear_greed_index',
        value_num: p.valueNum,
        classification: p.classification,
        published_at_ms: p.publishedAtMs,
        ingested_at_ms: task.nowMs,
        effective_available_at_ms: computeEffectiveAvailableAtMs({
          publishedAtMs: p.publishedAtMs,
          ingestedAtMs: task.nowMs,
          isBackfilled: task.isBackfill,
          pubLagMs: FG_PUB_LAG_MS,
          fixedLagOnly: true,
        }),
        is_backfilled: task.isBackfill ? 1 : 0,
        source: 'alternative_me_fng',
      }));
      return {
        type: 'fng',
        ok: true,
        rows,
        latestValue: points[points.length - 1]?.valueNum ?? null,
        workerThreadId: ctx.workerThreadId,
      };
    } catch (err) {
      return {
        type: 'fng',
        ok: false,
        rows: [],
        latestValue: null,
        error: err instanceof Error ? err.message : String(err),
        workerThreadId: ctx.workerThreadId,
      };
    }
  }

  if (task.type === 'binance_catalog') {
    const fetched = await fetchBinanceCmsAnnouncements({
      catalogIds: [task.catalogId],
      sinceMs: task.sinceMs,
      maxPagesPerCatalog: task.maxPages,
      pageSize: task.pageSize,
      concurrency: 2,
      fetchFn: ctx.fetchFn,
      timeoutMs: task.timeoutMs,
    });

    const rawRows: IntelMediaRawRow[] = [];
    const assetEventRows: IntelAssetCategoryEventRow[] = [];

    for (const art of fetched.articles) {
      const sourceItemId = `${art.catalogId}:${art.articleId}`;
      const itemId = computeMediaItemId('binance_cms', sourceItemId);
      // 强红线：Binance 公告绝对仅使用不可变 title + catalogId，禁止抓正文！
      const cls = classifyBinanceAnnouncementTitleOnly({
        title: art.title,
        catalogId: art.catalogId,
        publishedAtMs: art.releaseDateMs,
      });
      const assetMatch = ctx.matcher.matchText(art.title, cls.asset_tags);
      const mergedAssetTags = [
        ...new Set([...cls.asset_tags, ...assetMatch.assetTags.map(extractBaseTicker)]),
      ].sort();
      const dedupBucket = computeEventDedupBucket({
        eventCategory: cls.event_category,
        impactScope: cls.impact_scope,
        assetTags: mergedAssetTags,
        publishedAtMs: art.releaseDateMs,
      });
      const effectiveAtMs = computeEffectiveAvailableAtMs({
        publishedAtMs: art.releaseDateMs,
        ingestedAtMs: task.nowMs,
        isBackfilled: task.isBackfill,
        pubLagMs: MEDIA_PUB_LAG_MS,
      });

      const rawRow: IntelMediaRawRow = {
        item_id: itemId,
        source: 'binance_cms',
        source_category: 'exchange_announcement',
        source_item_id: sourceItemId,
        lang: 'en',
        published_at_ms: art.releaseDateMs,
        ingested_at_ms: task.nowMs,
        effective_available_at_ms: effectiveAtMs,
        pub_lag_ms: MEDIA_PUB_LAG_MS,
        is_backfilled: task.isBackfill ? 1 : 0,
        canonical_url: art.canonicalUrl,
        raw_title: art.title,
        raw_summary: '',
        title_hash: computeTitleHash(art.title),
        event_dedup_bucket: dedupBucket,
        event_category: cls.event_category,
        impact_scope: cls.impact_scope,
        primary_asset: assetMatch.primaryAsset,
        asset_class: assetMatch.assetClass,
        severity_level: cls.severity_level,
        sentiment_score: cls.sentiment_score,
        asset_tags: mergedAssetTags,
        classifier_version: cls.classifier_version,
      };
      rawRows.push(rawRow);
      assetEventRows.push(
        ...expandMediaToAssetCategoryEvents({
          item_id: rawRow.item_id,
          source: rawRow.source,
          source_category: rawRow.source_category,
          event_category: rawRow.event_category,
          impact_scope: rawRow.impact_scope,
          primary_asset: rawRow.primary_asset,
          asset_class: rawRow.asset_class,
          severity_level: rawRow.severity_level,
          sentiment_score: rawRow.sentiment_score,
          event_dedup_bucket: rawRow.event_dedup_bucket,
          published_at_ms: rawRow.published_at_ms,
          ingested_at_ms: rawRow.ingested_at_ms,
          effective_available_at_ms: rawRow.effective_available_at_ms,
          is_backfilled: rawRow.is_backfilled,
          matchedAssets: assetMatch.matched,
        }),
      );
    }

    const catErr = fetched.catalogErrors[0]?.error;
    return {
      type: 'binance_catalog',
      catalogId: task.catalogId,
      ok: !catErr,
      pagesFetched: fetched.pagesFetched,
      rawRows,
      assetEventRows,
      ...(catErr ? { error: catErr } : {}),
      workerThreadId: ctx.workerThreadId,
    };
  }

  // task.type === 'rss_source'
  const fetched = await fetchSingleRssSource(task.source, {
    fetchFn: ctx.fetchFn,
    timeoutMs: task.timeoutMs,
  });

  if (!fetched.ok) {
    return {
      type: 'rss_source',
      source: task.source,
      ok: false,
      elapsedMs: fetched.elapsedMs,
      rawRows: [],
      assetEventRows: [],
      error: fetched.error ?? 'RSS 拉取失败',
      workerThreadId: ctx.workerThreadId,
    };
  }

  const dedupMap = new Map<string, { raw: IntelMediaRawRow; events: IntelAssetCategoryEventRow[] }>();
  for (const item of fetched.items) {
    const dedupKey = item.canonicalUrl || item.guid || computeTitleHash(item.title);
    const itemId = computeMediaItemId(task.source.id, dedupKey);
    if (dedupMap.has(itemId)) continue;

    const publishedAtMs = item.publishedAtMs ?? task.nowMs;
    const cls = classifyMediaEventRuleV1({
      title: item.title,
      summary: item.summary,
      publishedAtMs,
    });
    const fullText = item.summary ? `${item.title} ${item.summary}` : item.title;
    const assetMatch = ctx.matcher.matchText(fullText, cls.asset_tags);
    const mergedAssetTags = [
      ...new Set([...cls.asset_tags, ...assetMatch.assetTags.map(extractBaseTicker)]),
    ].sort();
    const dedupBucket = computeEventDedupBucket({
      eventCategory: cls.event_category,
      impactScope: cls.impact_scope,
      assetTags: mergedAssetTags,
      publishedAtMs,
    });
    const effectiveAtMs = computeEffectiveAvailableAtMs({
      publishedAtMs,
      ingestedAtMs: task.nowMs,
      isBackfilled: false,
      pubLagMs: MEDIA_PUB_LAG_MS,
    });

    const rawRow: IntelMediaRawRow = {
      item_id: itemId,
      source: task.source.id,
      source_category: task.source.sourceCategory,
      source_item_id: item.guid.slice(0, 512),
      lang: task.source.lang,
      published_at_ms: publishedAtMs,
      ingested_at_ms: task.nowMs,
      effective_available_at_ms: effectiveAtMs,
      pub_lag_ms: MEDIA_PUB_LAG_MS,
      is_backfilled: 0,
      canonical_url: item.canonicalUrl,
      raw_title: item.title,
      raw_summary: item.summary,
      title_hash: computeTitleHash(item.title),
      event_dedup_bucket: dedupBucket,
      event_category: cls.event_category,
      impact_scope: cls.impact_scope,
      primary_asset: assetMatch.primaryAsset,
      asset_class: assetMatch.assetClass,
      severity_level: cls.severity_level,
      sentiment_score: cls.sentiment_score,
      asset_tags: mergedAssetTags,
      classifier_version: cls.classifier_version,
    };
    const events = expandMediaToAssetCategoryEvents({
      item_id: rawRow.item_id,
      source: rawRow.source,
      source_category: rawRow.source_category,
      event_category: rawRow.event_category,
      impact_scope: rawRow.impact_scope,
      primary_asset: rawRow.primary_asset,
      asset_class: rawRow.asset_class,
      severity_level: rawRow.severity_level,
      sentiment_score: rawRow.sentiment_score,
      event_dedup_bucket: rawRow.event_dedup_bucket,
      published_at_ms: rawRow.published_at_ms,
      ingested_at_ms: rawRow.ingested_at_ms,
      effective_available_at_ms: rawRow.effective_available_at_ms,
      is_backfilled: rawRow.is_backfilled,
      matchedAssets: assetMatch.matched,
    });

    dedupMap.set(itemId, { raw: rawRow, events });
  }

  const ordered = [...dedupMap.values()].sort(
    (a, b) => a.raw.published_at_ms - b.raw.published_at_ms,
  );
  return {
    type: 'rss_source',
    source: task.source,
    ok: true,
    elapsedMs: fetched.elapsedMs,
    rawRows: ordered.map((x) => x.raw),
    assetEventRows: ordered.flatMap((x) => x.events),
    workerThreadId: ctx.workerThreadId,
  };
}
