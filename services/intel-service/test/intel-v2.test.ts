import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ClickHouseClient } from '@clickhouse/client';
import {
  buildUserOperationLogRow,
  createServiceApp,
  recordUserOperationLog,
  UserOperationLogger,
} from '@echelonfi/service-kit';
import type { IntelCollector } from '../src/collector.js';
import type { IntelConfig } from '../src/config.js';
import { registerIntelRoutes } from '../src/routes.js';
import {
  CLASSIFIER_VERSION,
  classifyBinanceAnnouncementTitleOnly,
  classifyMediaEventRuleV1,
  computeEffectiveAvailableAtMs,
  computeEventDedupBucket,
  EVENT_CATEGORIES,
  extractAssetTags,
  IMPACT_SCOPES,
} from '../src/classifier.js';
import {
  FG_PUB_LAG_MS,
  MEDIA_PUB_LAG_MS,
  MediaIntelCollector,
} from '../src/media-collector.js';
import {
  canonicalizeUrl,
  computeMediaItemId,
  parseFeedTimestampMs,
  parseRssFeedXml,
} from '../src/rss-parser.js';
import {
  DEFAULT_INTEL_CONCURRENCY,
  fetchAllRssSources,
  fetchBinanceCmsAnnouncements,
  RSS_MEDIA_SOURCES,
  runWithConcurrencyPool,
  type FetchLike,
} from '../src/sources.js';
import {
  buildSeedAliasesFromUniverse,
  compileAssetAliasMatcher,
  DEFAULT_INTEL_WORKER_THREADS,
  expandMediaToAssetCategoryEvents,
  IntelScheduler,
  IntelWorkerPool,
  runIntelParallelSync,
  type PingWorkerTaskOutput,
} from '../src/exports.js';

const BASE_MS = Date.UTC(2026, 9, 15, 10, 12, 0); // 10:12:00 UTC

describe('双语 rule-v1 匿名事件分类器', () => {
  it('覆盖全部 8 类 event_category 且输出合法的 impact_scope / severity / sentiment', () => {
    const cases: Array<{
      title: string;
      summary?: string;
      binanceCatalogId?: number;
      expectedCategory: (typeof EVENT_CATEGORIES)[number];
      expectedScope?: (typeof IMPACT_SCOPES)[number];
      minSeverity: number;
      maxSeverity: number;
    }> = [
      {
        title: 'Fed delivers emergency 50 bps rate hike as CPI comes in hotter than expected',
        expectedCategory: 'macro_rate_cpi',
        expectedScope: 'market_wide',
        minSeverity: 3,
        maxSeverity: 4,
      },
      {
        title: '美联储公布利率决议，降息25个基点符合通胀预期',
        expectedCategory: 'macro_rate_cpi',
        expectedScope: 'market_wide',
        minSeverity: 2,
        maxSeverity: 3,
      },
      {
        title: 'SEC sues major crypto exchange over regulatory enforcement and sanctions',
        expectedCategory: 'regulatory_enforcement',
        expectedScope: 'market_wide',
        minSeverity: 3,
        maxSeverity: 4,
      },
      {
        title: 'Binance halts withdrawals after $500M security breach and hack',
        expectedCategory: 'exchange_or_protocol_hack',
        expectedScope: 'market_wide',
        minSeverity: 4,
        maxSeverity: 4,
      },
      {
        title: 'USDT stablecoin depeg warning as peg lost below 0.94 amid bank run',
        expectedCategory: 'stablecoin_depeg',
        expectedScope: 'market_wide',
        minSeverity: 3,
        maxSeverity: 4,
      },
      {
        title: '全网爆仓超 5 亿美元，BTC 闪崩引发连环清算',
        expectedCategory: 'liquidation_cascade',
        expectedScope: 'market_wide',
        minSeverity: 3,
        maxSeverity: 3,
      },
      {
        title: 'BlackRock Bitcoin Spot ETF sees record $1.2B net inflow',
        expectedCategory: 'etf_or_institutional_flow',
        expectedScope: 'major_only',
        minSeverity: 2,
        maxSeverity: 2,
      },
      {
        title: 'Binance Will Delist ARB Spot Trading Pairs',
        binanceCatalogId: 161,
        expectedCategory: 'market_structure_other',
        expectedScope: 'single_asset_isolated',
        minSeverity: 2,
        maxSeverity: 2,
      },
      {
        title: 'Weekly community developer digest and hackathon recap',
        expectedCategory: 'none',
        minSeverity: 0,
        maxSeverity: 0,
      },
    ];

    const seenCategories = new Set<string>();
    for (const c of cases) {
      const res = classifyMediaEventRuleV1({
        title: c.title,
        summary: c.summary,
        binanceCatalogId: c.binanceCatalogId,
        publishedAtMs: BASE_MS,
      });
      seenCategories.add(res.event_category);
      assert.equal(res.event_category, c.expectedCategory, `标题 "${c.title}" 分类不匹配`);
      if (c.expectedScope) {
        assert.equal(res.impact_scope, c.expectedScope, `标题 "${c.title}" scope 不匹配`);
      }
      assert.ok(
        res.severity_level >= c.minSeverity && res.severity_level <= c.maxSeverity,
        `标题 "${c.title}" severity=${res.severity_level} 不在 [${c.minSeverity}, ${c.maxSeverity}]`,
      );
      assert.ok(res.sentiment_score >= -1 && res.sentiment_score <= 1);
      assert.equal(res.classifier_version, CLASSIFIER_VERSION);
    }

    assert.equal(seenCategories.size, EVENT_CATEGORIES.length, '应覆盖全部 8 个 event_category 枚举');
  });

  it('普通含 USDT 交易对公告绝不误报为 stablecoin_depeg', () => {
    const res = classifyBinanceAnnouncementTitleOnly({
      title: 'Binance Futures Will Launch HYPEUSDT Perpetual Contract',
      catalogId: 48,
      publishedAtMs: BASE_MS,
    });
    assert.equal(res.event_category, 'market_structure_other');
    assert.equal(res.severity_level, 1);
    assert.ok(res.asset_tags.includes('HYPE'));
  });
});

describe('跨语种去重桶 (event_dedup_bucket)', () => {
  it('英文 CoinDesk 与中文 Odaily 同一 30 分钟窗口报道同一事件生成完全一致的去重桶', () => {
    const tEn = Date.UTC(2026, 9, 15, 10, 5, 0);
    const tZh = Date.UTC(2026, 9, 15, 10, 22, 0); // 同在 [10:00, 10:30) 桶

    const enRes = classifyMediaEventRuleV1({
      title: 'BlackRock Bitcoin Spot ETF sees record net inflow as BTC surges',
      publishedAtMs: tEn,
    });
    const zhRes = classifyMediaEventRuleV1({
      title: '贝莱德比特币现货ETF昨日录得创纪录大幅净流入',
      publishedAtMs: tZh,
    });

    assert.equal(enRes.event_category, 'etf_or_institutional_flow');
    assert.equal(zhRes.event_category, 'etf_or_institutional_flow');
    assert.deepEqual(enRes.asset_tags, ['BTC']);
    assert.deepEqual(zhRes.asset_tags, ['BTC']);
    assert.equal(enRes.event_dedup_bucket, zhRes.event_dedup_bucket);

    // 跨过 30 分钟桶边界后应分属不同去重桶
    const nextBucketMs = Date.UTC(2026, 9, 15, 10, 31, 0);
    const nextBucket = computeEventDedupBucket({
      eventCategory: enRes.event_category,
      impactScope: enRes.impact_scope,
      assetTags: ['ETH', 'BTC'],
      publishedAtMs: nextBucketMs,
    });
    const reorderedBucket = computeEventDedupBucket({
      eventCategory: enRes.event_category,
      impactScope: enRes.impact_scope,
      assetTags: ['BTC', 'ETH'],
      publishedAtMs: nextBucketMs,
    });
    assert.equal(nextBucket, reorderedBucket, 'asset_tags 顺序不影响去重桶');
    assert.notEqual(nextBucket, enRes.event_dedup_bucket);
  });

  it('extractAssetTags 能正确提取中英文币名与括号币种，且过滤 SEC/ETF 等非币种缩写', () => {
    const tags = extractAssetTags('SEC approves Ethereum and 比特币 Spot ETF while listing (SUI) and SOLUSDT');
    assert.deepEqual(tags, ['BTC', 'ETH', 'SOL', 'SUI']);
  });
});

describe('双时间戳防前视门控 (effective_available_at_ms)', () => {
  it('Alternative.me F&G 严格执行 published_at_ms + 3_600_000', () => {
    const pubMs = Date.UTC(2026, 9, 15, 0, 0, 0);
    const ingestedEarly = pubMs + 10_000;
    const ingestedLate = pubMs + 10 * 3_600_000;
    assert.equal(
      computeEffectiveAvailableAtMs({
        publishedAtMs: pubMs,
        ingestedAtMs: ingestedEarly,
        isBackfilled: true,
        pubLagMs: FG_PUB_LAG_MS,
        fixedLagOnly: true,
      }),
      pubMs + 3_600_000,
    );
    assert.equal(
      computeEffectiveAvailableAtMs({
        publishedAtMs: pubMs,
        ingestedAtMs: ingestedLate,
        isBackfilled: false,
        pubLagMs: FG_PUB_LAG_MS,
        fixedLagOnly: true,
      }),
      pubMs + 3_600_000,
    );
  });

  it('Binance 历史回溯采用 published + 300_000，实时 RSS 保证 >= max(ingested, published + 300_000)', () => {
    const pubMs = BASE_MS;
    assert.equal(
      computeEffectiveAvailableAtMs({
        publishedAtMs: pubMs,
        ingestedAtMs: pubMs + 86_400_000,
        isBackfilled: true,
        pubLagMs: MEDIA_PUB_LAG_MS,
      }),
      pubMs + 300_000,
    );

    // 刚发布 30 秒抓到：受 5 分钟保守滞后保护
    assert.equal(
      computeEffectiveAvailableAtMs({
        publishedAtMs: pubMs,
        ingestedAtMs: pubMs + 30_000,
        isBackfilled: false,
        pubLagMs: MEDIA_PUB_LAG_MS,
      }),
      pubMs + 300_000,
    );

    // 发布 20 分钟后才轮询抓到：严格不得早于 ingested_at_ms，防止事后前视
    assert.equal(
      computeEffectiveAvailableAtMs({
        publishedAtMs: pubMs,
        ingestedAtMs: pubMs + 1_200_000,
        isBackfilled: false,
        pubLagMs: MEDIA_PUB_LAG_MS,
      }),
      pubMs + 1_200_000,
    );
  });
});

describe('Binance CMS 仅用不可变 title 防改稿红线', () => {
  it('分页抓取仅调用列表接口，绝不请求公告详情页且 raw_summary 恒为空串', async () => {
    const requestedUrls: string[] = [];
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('pageNo=1')) {
        return new Response(
          JSON.stringify({
            code: '000000',
            data: {
              catalogs: [
                {
                  catalogId: 161,
                  articles: [
                    {
                      id: 9001,
                      code: 'delist-xyz-code',
                      title: 'Notice of Removal of Spot Trading Pairs for ARB',
                      releaseDate: BASE_MS,
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ code: '000000', data: { catalogs: [{ catalogId: 161, articles: [] }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await fetchBinanceCmsAnnouncements({
      catalogIds: [161],
      sinceMs: BASE_MS - 86_400_000,
      maxPagesPerCatalog: 3,
      delayBetweenPagesMs: 0,
      fetchFn: mockFetch,
    });

    assert.equal(res.articles.length, 1);
    assert.ok(
      requestedUrls.every((u) => u.includes('/bapi/composite/v1/public/cms/article/list/query')),
      '严禁请求任何文章详情接口抓取正文',
    );

    const insertedBatches: Array<Array<Record<string, unknown>>> = [];
    const fakeCh = {
      query: async () => ({
        json: async () => [],
      }),
      insert: async (params: { values: Array<Record<string, unknown>> }) => {
        insertedBatches.push(params.values);
      },
    } as unknown as ClickHouseClient;

    const collector = new MediaIntelCollector({
      clickhouseRw: fakeCh,
      fetchFn: mockFetch,
    });
    const summary = await collector.syncBinanceCms({
      lookbackDays: 95,
      maxPagesPerCatalog: 2,
      isBackfill: true,
      nowMs: BASE_MS + 10_000,
    });

    assert.equal(summary.inserted, 1);
    const firstRow = insertedBatches[0]?.[0];
    assert.ok(firstRow);
    assert.equal(firstRow.raw_summary, '', 'Binance 公告必须保持 raw_summary 为空串，禁止存正文');
    assert.equal(firstRow.is_backfilled, 1);
    assert.equal(firstRow.effective_available_at_ms, BASE_MS + 300_000);
  });
});

describe('RSS / Atom XML 解析与单源故障容错隔离', () => {
  it('正确解析 RSS 2.0 + CDATA + HTML 实体 + Atom entry 并规范化 URL', () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel>
        <item>
          <title><![CDATA[SEC &amp; CFTC Issue Enforcement Action on &quot;Crypto&quot; Firm]]></title>
          <link>https://Example.COM/news/sec-action/?utm_source=rss&amp;ref=home&amp;id=42#top</link>
          <guid>guid-101</guid>
          <pubDate>Thu, 15 Oct 2026 10:12:00 GMT</pubDate>
          <description><![CDATA[<p>Regulators filed <b>charges</b> today.</p>]]></description>
          <category><![CDATA[Policy]]></category>
        </item>
      </channel></rss>`;

    const items = parseRssFeedXml(rssXml);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.title, 'SEC & CFTC Issue Enforcement Action on "Crypto" Firm');
    assert.equal(items[0]!.canonicalUrl, 'https://example.com/news/sec-action?id=42');
    assert.equal(items[0]!.summary, 'Regulators filed charges today.');
    assert.equal(items[0]!.publishedAtMs, BASE_MS);
    assert.deepEqual(items[0]!.categories, ['Policy']);

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>Bitcoin Spot ETF Sees Inflow</title>
          <link rel="alternate" href="https://news.example/btc-etf/?utm_medium=feed"/>
          <id>urn:uuid:1234</id>
          <published>2026-10-15T10:12:00Z</published>
          <summary>Strong institutional inflow.</summary>
        </entry>
      </feed>`;
    const atomItems = parseRssFeedXml(atomXml);
    assert.equal(atomItems.length, 1);
    assert.equal(atomItems[0]!.canonicalUrl, 'https://news.example/btc-etf');
    assert.equal(atomItems[0]!.publishedAtMs, BASE_MS);

    assert.equal(
      canonicalizeUrl('https://CoinDesk.com/a/b/?utm_campaign=x&b=2&a=1#frag'),
      'https://coindesk.com/a/b?a=1&b=2',
    );
    assert.equal(parseFeedTimestampMs('2026-10-15 18:12:00'), BASE_MS);
    assert.deepEqual(parseRssFeedXml('<broken><not-valid'), []);
  });

  it('9 路免 Key RSS 配置完整，单源失败不影响其他源抓取且 Immutable First-Seen 不覆写已见条目', async () => {
    assert.equal(RSS_MEDIA_SOURCES.length, 9);

    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('coindesk.com')) {
        return new Response('server error', { status: 503 });
      }
      return new Response(
        `<rss><channel><item>
          <title>Bitcoin rallies on ETF inflow</title>
          <link>https://ok.example/article-1</link>
          <pubDate>Thu, 15 Oct 2026 10:12:00 GMT</pubDate>
        </item></channel></rss>`,
        { status: 200 },
      );
    };

    const twoSources = RSS_MEDIA_SOURCES.slice(0, 2);
    const results = await fetchAllRssSources(twoSources, { fetchFn: mockFetch });
    assert.equal(results[0]!.ok, false);
    assert.equal(results[1]!.ok, true);
    assert.equal(results[1]!.items.length, 1);

    // 验证 Immutable First-Seen：ClickHouse 已存在 item_id 时绝不二次插入
    const existingItemId = computeMediaItemId(twoSources[1]!.id, 'https://ok.example/article-1');
    let insertCallCount = 0;
    const fakeCh = {
      query: async () => ({
        json: async () => [{ item_id: existingItemId }],
      }),
      insert: async () => {
        insertCallCount += 1;
      },
    } as unknown as ClickHouseClient;

    const collector = new MediaIntelCollector({ clickhouseRw: fakeCh, fetchFn: mockFetch });
    const syncRes = await collector.syncRssSources({
      sources: twoSources,
      nowMs: BASE_MS + 60_000,
    });
    assert.equal(syncRes.failedSources, 1);
    assert.equal(syncRes.succeededSources, 1);
    assert.equal(syncRes.totalSkippedExisting, 1);
    assert.equal(syncRes.totalInserted, 0);
    assert.equal(insertCallCount, 0);
  });
});

describe('统一用户操作日志工具 (operation-logger)', () => {
  it('构造合法行并自动脱敏敏感键名，且写入失败只告警绝不抛错阻断业务', async () => {
    const row = buildUserOperationLogRow(
      {
        userId: 'user-001',
        copyAccountAddress: '0xAbCdEf0123456789AbCdEf0123456789AbCdEf01',
        subscriptionId: 'sub-01',
        operationType: 'update_risk_params',
        targetEntityType: 'subscription',
        targetEntityId: 'sub-01',
        beforeState: { maxLeverage: 3, privateKey: '0xsecret' },
        afterState: { maxLeverage: 5 },
        context: { reason: 'user_adjust' },
      },
      BASE_MS,
    );

    assert.match(row.event_id, /^[0-9a-f-]{36}$/i);
    assert.equal(row.copy_account_address, '0xabcdef0123456789abcdef0123456789abcdef01');
    assert.ok(row.before_state_json.includes('[REDACTED]'));
    assert.ok(!row.before_state_json.includes('0xsecret'));

    const warnings: string[] = [];
    const failingCh = {
      insert: async () => {
        throw new Error('CH connection refused');
      },
    } as unknown as ClickHouseClient;

    const ok = await recordUserOperationLog(
      {
        userId: 'user-001',
        operationType: 'manual_close',
        targetEntityType: 'position',
        targetEntityId: 'pos-btc',
      },
      {
        clickhouse: failingCh,
        onWarn: (msg) => warnings.push(msg),
      },
    );

    assert.equal(ok, false);
    assert.equal(warnings.length, 1);

    // 验证批刷模式可正常汇总后一次刷盘
    const flushedRows: unknown[][] = [];
    const okCh = {
      insert: async (p: { values: unknown[] }) => {
        flushedRows.push(p.values);
      },
    } as unknown as ClickHouseClient;

    const batchLogger = new UserOperationLogger({
      clickhouse: okCh,
      batch: true,
      maxBatchSize: 2,
      flushIntervalMs: 60_000,
    });
    await batchLogger.record({
      userId: 'user-001',
      operationType: 'user_login',
      targetEntityType: 'user',
      targetEntityId: 'user-001',
    });
    assert.equal(flushedRows.length, 0);
    await batchLogger.record({
      userId: 'user-001',
      operationType: 'toggle_strategy',
      targetEntityType: 'strategy',
      targetEntityId: 'strat-1',
    });
    assert.equal(flushedRows.length, 1);
    assert.equal(flushedRows[0]!.length, 2);
  });
});

describe('intel-service V2 HTTP 路由（兼容 /v1/intel/latest 与 /health + 新增脱敏 PIT 与状态接口）', () => {
  it('暴露 /health、/v1/intel/latest、/v1/intel/pit、/v1/intel/macro、/v1/intel/status 且返回脱敏数据', async () => {
    const app = await createServiceApp({
      serviceName: 'intel-service',
      version: '0.2.0',
      network: 'mainnet',
      healthCheck: async () => ({
        clickhouse: { status: 'up', latencyMs: 1 },
      }),
    });

    const mockConfig: IntelConfig = {
      port: 4104,
      host: '127.0.0.1',
      network: 'mainnet',
      pollNetwork: 'mainnet',
      pollIntervalMs: 60_000,
      redisTtlSec: 300,
      topVolumeCoinsLimit: 30,
      whitelistCoins: ['BTC', 'ETH'],
      enableSnapshotPolling: false,
      enableMediaPolling: false,
      workerThreads: 4,
      useWorkerThreads: false,
      syncConcurrency: 6,
      zhFlashPollIntervalMs: 180_000,
      globalRssPollIntervalMs: 300_000,
      binancePollIntervalMs: 300_000,
      macroPollIntervalMs: 900_000,
      aliasRefreshIntervalMs: 1_800_000,
    };

    const mockCollector = {
      getSnapshots: async () => ({
        snapshots: [],
        fetchedAt: new Date(BASE_MS).toISOString(),
      }),
      getSnapshotByCoin: async () => ({}),
      getGlobalRisk: async () => ({
        riskLevel: 'normal' as const,
        globalRiskLevel: 'normal' as const,
        inMacroEventWindow: false,
        activeEventSummary: null,
        highVolCoins: [],
        extremeFundingCoins: [],
        totalCoins: 0,
        updatedAt: new Date(BASE_MS).toISOString(),
        updatedAtMs: BASE_MS,
      }),
      collectAndPersist: async () => ({
        snapshots: [],
        fetchedAt: new Date(BASE_MS).toISOString(),
        persistedCount: 0,
      }),
    } as unknown as IntelCollector;

    const mockMediaCollector = {
      queryPitAnonymizedIntel: async (p: {
        asOfMs: number;
        windowMs?: number;
        assetClass?: 'major' | 'altcoin' | 'HIP-3';
        coin?: string;
      }) => ({
        asOfMs: p.asOfMs,
        windowMs: p.windowMs ?? 21_600_000,
        assetClass: p.assetClass ?? 'major',
        coin: p.coin ?? 'BTC',
        mediaCoverageMode: 'full_rss_and_macro' as const,
        maxSeverity: 2,
        avgSentiment: -0.35,
        distinctEventCount: 1,
        dominantEventCategory: 'macro_rate_cpi' as const,
        inMacroEventWindow: false,
        categories: [
          {
            eventCategory: 'macro_rate_cpi' as const,
            impactScope: 'market_wide' as const,
            maxSeverity: 2,
            avgSentiment: -0.35,
            distinctEventCount: 1,
            latestPublishedAtMs: BASE_MS - 600_000,
          },
        ],
        fearGreed: {
          indexName: 'fear_greed_index',
          valueNum: 22,
          valueBucket5: '20-25',
          classification: 'extreme_fear',
          publishedAtMs: Date.UTC(2026, 9, 15, 0, 0, 0),
          effectiveAvailableAtMs: Date.UTC(2026, 9, 15, 1, 0, 0),
        },
      }),
      queryPitMacroIndex: async () => [
        {
          indexName: 'fear_greed_index',
          valueNum: 22,
          valueBucket5: '20-25',
          classification: 'extreme_fear',
          publishedAtMs: Date.UTC(2026, 9, 15, 0, 0, 0),
          effectiveAvailableAtMs: Date.UTC(2026, 9, 15, 1, 0, 0),
        },
      ],
      getCollectorStatus: async () => ({
        workerPool: {
          mode: 'worker_threads' as const,
          poolSize: 4,
          activeWorkers: 4,
          busyWorkers: 0,
          queuedTasks: 0,
          completedTasks: 12,
          failedTasks: 0,
          restartedWorkers: 0,
          aliasCount: 400,
          threadIds: [1, 2, 3, 4],
        },
        registry: {
          activeAliasesCount: 400,
          taxonomyCategoriesCount: 8,
          sources: [],
        },
        watermarks: [],
        mediaBySource: [{ source: 'coindesk_rss', totalItems: 15, earliestPublishedAtMs: BASE_MS, latestPublishedAtMs: BASE_MS }],
        mediaByCategory: [{ eventCategory: 'macro_rate_cpi', totalItems: 2, distinctBuckets: 1 }],
        byCategory: [{ eventCategory: 'macro_rate_cpi', expandedRows: 3, distinctItems: 2, distinctBuckets: 1, maxSeverity: 3 }],
        byAsset: [{ assetSymbol: 'BTC', assetClass: 'major', expandedRows: 10, distinctItems: 10, distinctBuckets: 8 }],
        macroIndices: [{ indexName: 'fear_greed_index', totalRows: 210, earliestPublishedAtMs: BASE_MS, latestPublishedAtMs: BASE_MS }],
      }),
      queryEventsByAsset: async (p: { coin: string }) => ({
        coin: p.coin,
        matchedAssetTag: p.coin.replace(/^xyz:/, '').replace(/^k/, '').toUpperCase(),
        asOfMs: BASE_MS,
        windowMs: 7 * 86_400_000,
        totalEvents: 1,
        distinctBuckets: 1,
        categoryBreakdown: [{ eventCategory: 'etf_or_institutional_flow' as const, count: 1, maxSeverity: 2, avgSentiment: 0.5 }],
        events: [],
      }),
      queryEventsByCategory: async (p: { category: string }) => ({
        category: p.category,
        asOfMs: BASE_MS,
        windowMs: 7 * 86_400_000,
        totalEvents: 2,
        distinctBuckets: 2,
        assetBreakdown: [{ assetSymbol: 'MARKET', assetClass: 'market_wide' as const, count: 2, maxSeverity: 3 }],
        events: [],
      }),
    } as unknown as MediaIntelCollector;

    registerIntelRoutes({
      app,
      config: mockConfig,
      collector: mockCollector,
      mediaCollector: mockMediaCollector,
    });

    try {
      const healthRes = await app.inject({ method: 'GET', url: '/health' });
      assert.equal(healthRes.statusCode, 200);

      const latestRes = await app.inject({ method: 'GET', url: '/v1/intel/latest' });
      assert.equal(latestRes.statusCode, 200);
      const latestBody = latestRes.json() as Record<string, unknown>;
      assert.ok('risk' in latestBody && 'anonymizedIntel6h' in latestBody);

      const pitRes = await app.inject({
        method: 'GET',
        url: `/v1/intel/pit?asOfMs=${BASE_MS}&assetClass=major&coin=BTC`,
      });
      assert.equal(pitRes.statusCode, 200);
      const pitBody = pitRes.json() as Record<string, unknown>;
      assert.equal(pitBody.dominantEventCategory, 'macro_rate_cpi');
      assert.equal('raw_title' in pitBody, false, '脱敏接口绝不返回原文列');

      const macroRes = await app.inject({
        method: 'GET',
        url: `/v1/intel/macro?asOfMs=${BASE_MS}&indexName=fear_greed_index`,
      });
      assert.equal(macroRes.statusCode, 200);
      assert.equal((macroRes.json() as { items: unknown[] }).items.length, 1);

      const statusRes = await app.inject({ method: 'GET', url: '/v1/intel/status' });
      assert.equal(statusRes.statusCode, 200);
      const statusJson = statusRes.json() as {
        workerPool: { poolSize: number };
        byCategory: unknown[];
        byAsset: unknown[];
        macroIndices: Array<{ totalRows: number }>;
      };
      assert.equal(statusJson.macroIndices[0]!.totalRows, 210);
      assert.equal(statusJson.workerPool.poolSize, 4);
      assert.equal(statusJson.byCategory.length, 1);
      assert.equal(statusJson.byAsset.length, 1);

      const byAssetRes = await app.inject({
        method: 'GET',
        url: `/v1/intel/by-asset/xyz:NVDA?asOfMs=${BASE_MS}`,
      });
      assert.equal(byAssetRes.statusCode, 200);
      assert.equal((byAssetRes.json() as { coin: string }).coin, 'xyz:NVDA');

      const byCatRes = await app.inject({
        method: 'GET',
        url: `/v1/intel/by-category/macro_rate_cpi?asOfMs=${BASE_MS}`,
      });
      assert.equal(byCatRes.statusCode, 200);
      assert.equal((byCatRes.json() as { category: string }).category, 'macro_rate_cpi');
    } finally {
      await app.close();
    }
  });
});

describe('受控并发池加速与零副作用库导出 (inprocess 供 data-center-service 复用)', () => {
  it('runWithConcurrencyPool 严格限制最大在途并发数 <= concurrency 且保持结果顺序', async () => {
    assert.equal(DEFAULT_INTEL_CONCURRENCY, 6);
    const items = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let inFlight = 0;
    let maxInFlight = 0;

    const results = await runWithConcurrencyPool(items, 3, async (n) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return n * 10;
    });

    assert.equal(maxInFlight, 3);
    assert.deepEqual(results, [10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });

  it('runIntelParallelSync 并行采集 F&G + Binance CMS + 9 路 RSS 且单源故障隔离不阻断其余源', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;

      if (url.includes('alternative.me')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                value: '35',
                value_classification: 'Fear',
                timestamp: String(Math.floor(BASE_MS / 1000)),
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes('binance.com')) {
        const cidMatch = url.match(/catalogId=(\d+)/);
        const cid = Number(cidMatch?.[1] ?? 48);
        const pageNo = Number(url.match(/pageNo=(\d+)/)?.[1] ?? 1);
        if (pageNo > 1) {
          return new Response(
            JSON.stringify({ code: '000000', data: { catalogs: [{ catalogId: cid, articles: [] }] } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            code: '000000',
            data: {
              catalogs: [
                {
                  catalogId: cid,
                  articles: [
                    {
                      id: cid * 100 + 1,
                      code: `code-${cid}`,
                      title: `Binance Listing Notice (SOL) #${cid}`,
                      releaseDate: BASE_MS,
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      // 模拟单路 RSS 失败，验证其余 8 路正常完成
      if (url.includes('theblock.co')) {
        return new Response('upstream timeout', { status: 504 });
      }

      return new Response(
        `<rss><channel><item>
          <title>Macro FOMC update for ${url}</title>
          <link>${url}/post-1</link>
          <pubDate>Thu, 15 Oct 2026 10:12:00 GMT</pubDate>
        </item></channel></rss>`,
        { status: 200 },
      );
    };

    const insertedTables: string[] = [];
    const fakeCh = {
      query: async () => ({ json: async () => [] }),
      insert: async (p: { table: string; values: unknown[] }) => {
        insertedTables.push(`${p.table}:${p.values.length}`);
      },
    } as unknown as ClickHouseClient;

    const result = await runIntelParallelSync(
      { clickhouseRw: fakeCh, fetchFn: mockFetch },
      {
        mode: 'realtime',
        fngLimit: 1,
        binanceDays: 2,
        binanceMaxPages: 2,
        concurrency: 6,
        nowMs: BASE_MS + 10_000,
      },
    );

    assert.ok(maxInFlight >= 4, `应显著并行执行，实际 maxInFlight=${maxInFlight}`);
    assert.equal(result.concurrency, 6);
    assert.equal(result.errors.length, 0);
    assert.equal(result.fearGreed?.inserted, 1);
    assert.equal(result.binanceCms?.inserted, 3);
    assert.equal(result.rss?.succeededSources, 8);
    assert.equal(result.rss?.failedSources, 1);
    assert.equal(result.rss?.totalInserted, 8);
    assert.ok(insertedTables.some((s) => s.startsWith('echelonfi.intel_macro_indices:1')));
    assert.ok(insertedTables.some((s) => s.startsWith('echelonfi_raw.intel_media_items:')));
  });

  it('queryPitAnonymizedIntel 对 kPEPE / xyz:AMD 自动派生基础大写 assetTag 参与匹配', async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const fakeCh = {
      query: async (p: { query: string; query_params?: Record<string, unknown> }) => {
        if (p.query.includes('assetTag')) {
          capturedParams = p.query_params;
        }
        return { json: async () => [] };
      },
    } as unknown as ClickHouseClient;

    const collector = new MediaIntelCollector({ clickhouseRw: fakeCh, clickhouseRo: fakeCh });
    await collector.queryPitAnonymizedIntel({
      asOfMs: BASE_MS,
      assetClass: 'altcoin',
      coin: 'kPEPE',
    });
    assert.equal(capturedParams?.coin, 'kPEPE');
    assert.equal(capturedParams?.assetTag, 'PEPE');

    await collector.queryPitAnonymizedIntel({
      asOfMs: BASE_MS,
      assetClass: 'HIP-3',
      coin: 'xyz:AMD',
    });
    assert.equal(capturedParams?.coin, 'xyz:AMD');
    assert.equal(capturedParams?.assetTag, 'AMD');
  });
});

describe('371+ 资产别名匹配、按分类×资产展开契约、真实 worker_threads 与常驻调度器', () => {
  it('资产别名匹配器精准识别原生加密 + kPEPE + HIP-3 中英文别名，且不误伤英文普通词', () => {
    const aliases = buildSeedAliasesFromUniverse([
      { coin: 'BTC', assetClass: 'major', marketType: 'perp', dex: '' },
      { coin: 'kPEPE', assetClass: 'altcoin', marketType: 'perp', dex: '' },
      { coin: 'xyz:NVDA', assetClass: 'HIP-3', marketType: 'hip3_perp', dex: 'xyz' },
      { coin: 'xyz:TSLA', assetClass: 'HIP-3', marketType: 'hip3_perp', dex: 'xyz' },
      { coin: 'xyz:GOLD', assetClass: 'HIP-3', marketType: 'hip3_perp', dex: 'xyz' },
    ]);
    const matcher = compileAssetAliasMatcher(aliases);

    const hitHip3 = matcher.matchText('英伟达与 Tesla 公布季度财报，现货黄金创新高，PEPE 大涨');
    const symbols = hitHip3.matched.map((m) => m.assetSymbol);
    assert.ok(symbols.includes('xyz:NVDA'));
    assert.ok(symbols.includes('xyz:TSLA'));
    assert.ok(symbols.includes('xyz:GOLD'));
    assert.ok(symbols.includes('kPEPE'));

    // 普通英文句子含 gold / open / high 小写词及单字母 S / U 所有格缩写绝不误判
    const aliasesWithSingle = buildSeedAliasesFromUniverse([
      { coin: 'BTC', assetClass: 'major', marketType: 'perp', dex: '' },
      { coin: 'S', assetClass: 'altcoin', marketType: 'perp', dex: '' },
      { coin: 'io:U', assetClass: 'HIP-3', marketType: 'hip3_perp', dex: 'io' },
    ]);
    const singleMatcher = compileAssetAliasMatcher(aliasesWithSingle);
    const noSingleFalsePos = singleMatcher.matchText(
      "Bitcoin's open market stayed high in the U.S. without a gold rush.",
    );
    assert.deepEqual(
      noSingleFalsePos.matched.map((m) => m.assetSymbol),
      ['BTC'],
    );
    const explicitSingle = singleMatcher.matchText('Binance Will List Sonic (S) and SUSDT Perpetual');
    assert.ok(explicitSingle.matched.some((m) => m.assetSymbol === 'S'));

    const noHit = matcher.matchText('The open market stayed high without a gold rush today.');
    assert.equal(noHit.primaryAsset, 'MARKET');
    assert.equal(noHit.assetClass, 'market_wide');
    assert.equal(noHit.matched.length, 0);
  });

  it('expandMediaToAssetCategoryEvents 严格遵守 #192 前缀索引契约：major_only/altcoin_sector/market_wide 必展开 MARKET 行', () => {
    const base = {
      item_id: 'item-etf-1',
      source: 'coindesk_rss' as const,
      source_category: 'global_media' as const,
      event_category: 'etf_or_institutional_flow' as const,
      primary_asset: 'BTC',
      asset_class: 'major' as const,
      severity_level: 2 as const,
      sentiment_score: 0.5,
      event_dedup_bucket: 'etf_or_institutional_flow:major_only:BTC:100',
      published_at_ms: BASE_MS,
      ingested_at_ms: BASE_MS + 10_000,
      effective_available_at_ms: BASE_MS + 300_000,
      is_backfilled: 0 as const,
      matchedAssets: [{ assetSymbol: 'BTC', assetClass: 'major' as const }],
    };

    // major_only：必须同时展开 MARKET 行与 BTC 行，避免查询 ETH 时被前缀索引过滤
    const majorRows = expandMediaToAssetCategoryEvents({ ...base, impact_scope: 'major_only' });
    assert.deepEqual(
      majorRows.map((r) => r.asset_symbol).sort(),
      ['BTC', 'MARKET'],
    );

    // altcoin_sector：同样必须展开 MARKET 行与具体资产行
    const altRows = expandMediaToAssetCategoryEvents({
      ...base,
      impact_scope: 'altcoin_sector',
      matchedAssets: [{ assetSymbol: 'kPEPE', assetClass: 'altcoin' }],
    });
    assert.deepEqual(
      altRows.map((r) => r.asset_symbol).sort(),
      ['MARKET', 'kPEPE'],
    );

    // single_asset_isolated 且有具体资产：只展开具体资产行
    const singleRows = expandMediaToAssetCategoryEvents({
      ...base,
      impact_scope: 'single_asset_isolated',
      matchedAssets: [{ assetSymbol: 'xyz:NVDA', assetClass: 'HIP-3' }],
    });
    assert.deepEqual(
      singleRows.map((r) => r.asset_symbol),
      ['xyz:NVDA'],
    );
  });

  it('IntelWorkerPool 启动真实 node:worker_threads 多线程执行任务、支持别名热更新与优雅终止', async () => {
    assert.equal(DEFAULT_INTEL_WORKER_THREADS, 4);
    const pool = new IntelWorkerPool({ size: 2, useWorkerThreads: true });
    try {
      const statsBefore = pool.getStats();
      assert.equal(statsBefore.mode, 'worker_threads');
      assert.equal(statsBefore.activeWorkers, 2);
      assert.equal(statsBefore.threadIds.length, 2);

      const newAliases = buildSeedAliasesFromUniverse([
        { coin: 'BTC', assetClass: 'major' },
        { coin: 'xyz:NVDA', assetClass: 'HIP-3' },
      ]);
      pool.updateAliases(newAliases);

      const settled = await pool.runBatch<PingWorkerTaskOutput>([
        { type: 'ping', payload: 'a' },
        { type: 'ping', payload: 'b' },
        { type: 'ping', payload: 'c' },
        { type: 'ping', payload: 'd' },
      ]);

      assert.equal(settled.length, 4);
      for (const s of settled) {
        assert.equal(s.status, 'fulfilled');
        if (s.status === 'fulfilled') {
          assert.ok(s.value.workerThreadId > 0, '应在真实工作线程中执行');
          assert.equal(s.value.aliasCount, newAliases.length);
        }
      }
      assert.equal(pool.getStats().completedTasks, 4);
    } finally {
      await pool.terminate();
      assert.equal(pool.getStats().activeWorkers, 0);
    }
  });

  it('IntelScheduler 防重入互斥锁阻断并发重入并支持优雅关停', async () => {
    let calls = 0;
    const slowMediaCollector = {
      syncRssSources: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 60));
        return {
          totalSources: 3,
          succeededSources: 3,
          failedSources: 0,
          totalFetched: 10,
          totalInserted: 2,
          totalAssetEventsInserted: 4,
          totalSkippedExisting: 8,
          categoryCounts: {},
          perSource: [],
        };
      },
    } as unknown as MediaIntelCollector;

    const cfg: IntelConfig = {
      port: 4104,
      host: '127.0.0.1',
      network: 'mainnet',
      pollNetwork: 'mainnet',
      pollIntervalMs: 60_000,
      redisTtlSec: 300,
      topVolumeCoinsLimit: 30,
      whitelistCoins: ['BTC'],
      enableSnapshotPolling: false,
      enableMediaPolling: true,
      workerThreads: 2,
      useWorkerThreads: false,
      syncConcurrency: 4,
      zhFlashPollIntervalMs: 180_000,
      globalRssPollIntervalMs: 300_000,
      binancePollIntervalMs: 300_000,
      macroPollIntervalMs: 900_000,
      aliasRefreshIntervalMs: 1_800_000,
    };

    const scheduler = new IntelScheduler({ config: cfg, mediaCollector: slowMediaCollector });
    scheduler.start({ runInitialCycle: false });
    try {
      const [first, second] = await Promise.all([
        scheduler.triggerJob('zh_flash'),
        scheduler.triggerJob('zh_flash'),
      ]);
      assert.equal(first.accepted, true);
      assert.equal(second.accepted, false);
      assert.equal(second.skipped, true);
      assert.equal(calls, 1);
      assert.equal(scheduler.getState().jobs.zh_flash.runCount, 1);
    } finally {
      await scheduler.stop(1_000);
      assert.equal(scheduler.getState().started, false);
    }
  });
});
