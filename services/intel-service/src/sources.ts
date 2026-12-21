import { parseRssFeedXml, type ParsedRssItem } from './rss-parser.js';

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export const DEFAULT_INTEL_CONCURRENCY = 6;

/**
 * 通用受控并发 Worker 池（纯 TS、零依赖、保序输出）
 * 严格保证任意时刻在途并发数 <= concurrency
 */
export async function runWithConcurrencyPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(items.length, Math.trunc(concurrency) || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) break;
      results[current] = await worker(items[current]!, current);
    }
  });

  await Promise.all(runners);
  return results;
}

export type MediaSourceId =
  | 'coindesk_rss'
  | 'cointelegraph_rss'
  | 'theblock_rss'
  | 'decrypt_rss'
  | 'blockworks_rss'
  | 'dlnews_rss'
  | 'odaily_rss'
  | 'panews_rss'
  | 'wublock_rss'
  | 'binance_cms';

export type IntelSourceCategory =
  | 'zh_flash'
  | 'global_media'
  | 'exchange_announcement'
  | 'macro_index';

export interface RssMediaSourceConfig {
  id: Exclude<MediaSourceId, 'binance_cms'>;
  name: string;
  url: string;
  lang: 'en' | 'zh';
  pollGroup: 'fast' | 'standard';
  sourceCategory: 'zh_flash' | 'global_media';
  pollIntervalSec: number;
}

/** 9 个经本机实测 100% 免 Key HTTP 200 可用的行业媒体 RSS 源 */
export const RSS_MEDIA_SOURCES: readonly RssMediaSourceConfig[] = [
  {
    id: 'coindesk_rss',
    name: 'CoinDesk RSS',
    url: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
    lang: 'en',
    pollGroup: 'standard',
    sourceCategory: 'global_media',
    pollIntervalSec: 300,
  },
  {
    id: 'cointelegraph_rss',
    name: 'Cointelegraph RSS',
    url: 'https://cointelegraph.com/rss',
    lang: 'en',
    pollGroup: 'standard',
    sourceCategory: 'global_media',
    pollIntervalSec: 300,
  },
  {
    id: 'theblock_rss',
    name: 'The Block RSS',
    url: 'https://www.theblock.co/rss.xml',
    lang: 'en',
    pollGroup: 'standard',
    sourceCategory: 'global_media',
    pollIntervalSec: 300,
  },
  {
    id: 'decrypt_rss',
    name: 'Decrypt RSS',
    url: 'https://decrypt.co/feed',
    lang: 'en',
    pollGroup: 'standard',
    sourceCategory: 'global_media',
    pollIntervalSec: 300,
  },
  {
    id: 'blockworks_rss',
    name: 'Blockworks RSS',
    url: 'https://blockworks.co/feed',
    lang: 'en',
    pollGroup: 'standard',
    sourceCategory: 'global_media',
    pollIntervalSec: 300,
  },
  {
    id: 'dlnews_rss',
    name: 'DL News RSS',
    url: 'https://www.dlnews.com/arc/outboundfeeds/rss/',
    lang: 'en',
    pollGroup: 'standard',
    sourceCategory: 'global_media',
    pollIntervalSec: 300,
  },
  {
    id: 'odaily_rss',
    name: 'Odaily RSS',
    url: 'https://rss.odaily.news/rss/newsflash',
    lang: 'zh',
    pollGroup: 'fast',
    sourceCategory: 'zh_flash',
    pollIntervalSec: 180,
  },
  {
    id: 'panews_rss',
    name: 'PANews RSS',
    url: 'https://www.panewslab.com/rss.xml',
    lang: 'zh',
    pollGroup: 'fast',
    sourceCategory: 'zh_flash',
    pollIntervalSec: 180,
  },
  {
    id: 'wublock_rss',
    name: 'WuBlockchain Substack RSS',
    url: 'https://wublock.substack.com/feed',
    lang: 'zh',
    pollGroup: 'fast',
    sourceCategory: 'zh_flash',
    pollIntervalSec: 180,
  },
] as const;

export const BINANCE_CMS_CATALOGS = [
  { catalogId: 48, label: 'New Cryptocurrency Listing' },
  { catalogId: 49, label: 'Latest Binance News' },
  { catalogId: 161, label: 'Delisting' },
] as const;

export const DEFAULT_HTTP_HEADERS = {
  'user-agent': 'EchelonFi-IntelService/2.0 (+local-data-center)',
  accept: 'application/rss+xml, application/xml, text/xml, application/json, */*',
} as const;

export type FearGreedClassification =
  | 'extreme_fear'
  | 'fear'
  | 'neutral'
  | 'greed'
  | 'extreme_greed';

export interface FearGreedPoint {
  valueNum: number;
  classification: FearGreedClassification;
  publishedAtMs: number;
}

export function normalizeFearGreedClassification(
  raw: string | undefined,
  valueNum: number,
): FearGreedClassification {
  const lower = (raw ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  if (
    lower === 'extreme_fear' ||
    lower === 'fear' ||
    lower === 'neutral' ||
    lower === 'greed' ||
    lower === 'extreme_greed'
  ) {
    return lower;
  }
  if (valueNum <= 24) return 'extreme_fear';
  if (valueNum <= 44) return 'fear';
  if (valueNum <= 55) return 'neutral';
  if (valueNum <= 74) return 'greed';
  return 'extreme_greed';
}

/**
 * 拉取 Alternative.me Fear & Greed Index（支持 limit=0 全量或近 180d+ 历史回溯）
 */
export async function fetchFearAndGreedIndex(options?: {
  limit?: number;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<FearGreedPoint[]> {
  const limit = options?.limit ?? 200;
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const url = `https://api.alternative.me/fng/?limit=${limit}&format=json`;

  const res = await fetchFn(url, {
    headers: { 'user-agent': DEFAULT_HTTP_HEADERS['user-agent'], accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Alternative.me F&G HTTP ${res.status}`);
  }

  const payload = (await res.json()) as {
    data?: Array<{
      value?: string;
      value_classification?: string;
      timestamp?: string;
    }>;
  };

  const seen = new Set<number>();
  const points: FearGreedPoint[] = [];
  for (const row of payload.data ?? []) {
    const valueNum = Number(row.value);
    const tsSec = Number(row.timestamp);
    if (!Number.isFinite(valueNum) || !Number.isFinite(tsSec) || tsSec <= 0) continue;
    const publishedAtMs = Math.trunc(tsSec) * 1000;
    if (seen.has(publishedAtMs)) continue;
    seen.add(publishedAtMs);
    points.push({
      valueNum,
      classification: normalizeFearGreedClassification(row.value_classification, valueNum),
      publishedAtMs,
    });
  }

  points.sort((a, b) => a.publishedAtMs - b.publishedAtMs);
  return points;
}

export interface BinanceCmsArticleRecord {
  articleId: number;
  catalogId: number;
  code: string;
  /** 不可变标题（强红线：严禁抓正文，仅凭标题与 catalogId 分类） */
  title: string;
  releaseDateMs: number;
  canonicalUrl: string;
}

export interface BinanceCmsFetchResult {
  articles: BinanceCmsArticleRecord[];
  pagesFetched: number;
  catalogErrors: Array<{ catalogId: number; error: string }>;
}

interface RawBinanceArticle {
  id: number;
  code?: string;
  title?: string;
  releaseDate?: number;
}

async function fetchBinanceCatalogPage(params: {
  catalogId: number;
  pageNo: number;
  pageSize: number;
  fetchFn: FetchLike;
  timeoutMs: number;
}): Promise<RawBinanceArticle[]> {
  const url =
    `https://www.binance.com/bapi/composite/v1/public/cms/article/list/query` +
    `?type=1&catalogId=${params.catalogId}&pageNo=${params.pageNo}&pageSize=${params.pageSize}`;

  const res = await params.fetchFn(url, {
    headers: { 'user-agent': DEFAULT_HTTP_HEADERS['user-agent'], accept: 'application/json' },
    signal: AbortSignal.timeout(params.timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const json = (await res.json()) as {
    code?: string;
    data?: {
      catalogs?: Array<{
        catalogId: number;
        articles?: RawBinanceArticle[];
      }>;
    };
  };

  const catalogs = json.data?.catalogs ?? [];
  const matchedCatalog = catalogs.find((c) => c.catalogId === params.catalogId);
  return matchedCatalog?.articles ?? [];
}

/**
 * 并发分页拉取 Binance CMS 公告列表（多 catalog 并发池 + 单目录小批次并行翻页加速）
 * 强红线：仅返回文章列表元数据，绝不请求详情正文防改稿前视！
 */
export async function fetchBinanceCmsAnnouncements(options?: {
  catalogIds?: readonly number[];
  sinceMs?: number;
  maxPagesPerCatalog?: number;
  pageSize?: number;
  concurrency?: number;
  delayBetweenPagesMs?: number;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<BinanceCmsFetchResult> {
  const catalogIds = options?.catalogIds ?? BINANCE_CMS_CATALOGS.map((c) => c.catalogId);
  const sinceMs = options?.sinceMs ?? 0;
  const maxPagesPerCatalog = Math.max(1, options?.maxPagesPerCatalog ?? 15);
  const pageSize = Math.min(50, Math.max(5, options?.pageSize ?? 20));
  const concurrency = Math.max(1, Math.trunc(options?.concurrency ?? DEFAULT_INTEL_CONCURRENCY));
  const delayBetweenPagesMs = options?.delayBetweenPagesMs ?? 0;
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 12_000;

  // 若总并发预算充裕（例如默认 6 并发分给 3 个 catalog），每个 catalog 内允许 2 页并行翻页，严格控制总在途请求 <= concurrency
  const catalogConcurrency = Math.min(catalogIds.length, concurrency);
  const pageBatchPerCatalog =
    maxPagesPerCatalog > 2 && catalogConcurrency > 0
      ? Math.max(1, Math.min(2, Math.floor(concurrency / catalogConcurrency)))
      : 1;

  const perCatalogResults = await runWithConcurrencyPool(
    catalogIds,
    catalogConcurrency,
    async (catalogId) => {
      const localDedup = new Map<string, BinanceCmsArticleRecord>();
      let localPagesFetched = 0;

      try {
        let pageNo = 1;
        while (pageNo <= maxPagesPerCatalog) {
          const batchPageNos: number[] = [];
          for (let i = 0; i < pageBatchPerCatalog && pageNo + i <= maxPagesPerCatalog; i += 1) {
            batchPageNos.push(pageNo + i);
          }

          const batchPages = await Promise.all(
            batchPageNos.map((pn) =>
              fetchBinanceCatalogPage({
                catalogId,
                pageNo: pn,
                pageSize,
                fetchFn,
                timeoutMs,
              }),
            ),
          );
          localPagesFetched += batchPages.length;

          let shouldStop = false;
          for (const articles of batchPages) {
            if (articles.length === 0) {
              shouldStop = true;
              continue;
            }

            let oldestInPage = Number.POSITIVE_INFINITY;
            let newlyAddedInPage = 0;

            for (const art of articles) {
              const releaseDateMs = Number(art.releaseDate);
              const title = (art.title ?? '').trim();
              if (!title || !Number.isFinite(releaseDateMs) || releaseDateMs <= 0) continue;

              if (releaseDateMs < oldestInPage) {
                oldestInPage = releaseDateMs;
              }
              if (sinceMs > 0 && releaseDateMs < sinceMs) {
                continue;
              }

              const key = `${catalogId}:${art.id}`;
              if (!localDedup.has(key)) {
                const code = (art.code ?? String(art.id)).trim();
                localDedup.set(key, {
                  articleId: art.id,
                  catalogId,
                  code,
                  title,
                  releaseDateMs,
                  canonicalUrl: `https://www.binance.com/en/support/announcement/${encodeURIComponent(code)}`,
                });
                newlyAddedInPage += 1;
              }
            }

            if ((sinceMs > 0 && oldestInPage < sinceMs) || newlyAddedInPage === 0) {
              shouldStop = true;
            }
          }

          if (shouldStop) {
            break;
          }

          pageNo += batchPageNos.length;
          if (delayBetweenPagesMs > 0 && pageNo <= maxPagesPerCatalog) {
            await new Promise((resolve) => setTimeout(resolve, delayBetweenPagesMs));
          }
        }

        return {
          articles: [...localDedup.values()],
          pagesFetched: localPagesFetched,
          error: null as string | null,
          catalogId,
        };
      } catch (err) {
        return {
          articles: [...localDedup.values()],
          pagesFetched: localPagesFetched,
          error: err instanceof Error ? err.message : String(err),
          catalogId,
        };
      }
    },
  );

  const dedup = new Map<string, BinanceCmsArticleRecord>();
  const catalogErrors: Array<{ catalogId: number; error: string }> = [];
  let pagesFetched = 0;

  for (const r of perCatalogResults) {
    pagesFetched += r.pagesFetched;
    if (r.error) {
      catalogErrors.push({ catalogId: r.catalogId, error: r.error });
    }
    for (const art of r.articles) {
      dedup.set(`${art.catalogId}:${art.articleId}`, art);
    }
  }

  const articles = [...dedup.values()].sort((a, b) => a.releaseDateMs - b.releaseDateMs);
  return { articles, pagesFetched, catalogErrors };
}

export interface RssSourceFetchResult {
  source: RssMediaSourceConfig;
  ok: boolean;
  items: ParsedRssItem[];
  elapsedMs: number;
  error?: string;
}

/** 抓取单个 RSS 源（独立超时与异常捕获，失败隔离） */
export async function fetchSingleRssSource(
  source: RssMediaSourceConfig,
  options?: { fetchFn?: FetchLike; timeoutMs?: number },
): Promise<RssSourceFetchResult> {
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 12_000;
  const t0 = Date.now();
  try {
    const res = await fetchFn(source.url, {
      headers: DEFAULT_HTTP_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const elapsedMs = Date.now() - t0;
    if (!res.ok) {
      return {
        source,
        ok: false,
        items: [],
        elapsedMs,
        error: `HTTP ${res.status}`,
      };
    }
    const xml = await res.text();
    const items = parseRssFeedXml(xml);
    return {
      source,
      ok: items.length > 0,
      items,
      elapsedMs,
      ...(items.length === 0 ? { error: 'RSS 响应未解析到任何条目' } : {}),
    };
  } catch (err) {
    return {
      source,
      ok: false,
      items: [],
      elapsedMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 受控并发池拉取多路 RSS（默认 concurrency=6，单源故障完全隔离不影响全局） */
export async function fetchAllRssSources(
  sources: readonly RssMediaSourceConfig[] = RSS_MEDIA_SOURCES,
  options?: { fetchFn?: FetchLike; timeoutMs?: number; concurrency?: number },
): Promise<RssSourceFetchResult[]> {
  const concurrency = Math.max(1, Math.trunc(options?.concurrency ?? DEFAULT_INTEL_CONCURRENCY));
  return runWithConcurrencyPool(sources, concurrency, (src) =>
    fetchSingleRssSource(src, options),
  );
}
