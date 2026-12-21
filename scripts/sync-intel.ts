import {
  createClickHouseClient,
  createPgPool,
  createRedisClient,
} from '@echelonfi/service-kit';
import {
  DEFAULT_INTEL_CONCURRENCY,
  DEFAULT_INTEL_WORKER_THREADS,
  MediaIntelCollector,
} from '@echelonfi/intel-service';

interface CliOptions {
  mode: 'backfill' | 'realtime';
  fngLimit: number;
  binanceDays: number;
  binanceMaxPages: number;
  concurrency: number;
  workers: number;
  skipFng: boolean;
  skipBinance: boolean;
  skipRss: boolean;
  skipAliases: boolean;
  skipBackfillEvents: boolean;
}

function parseCliArgs(argv: string[]): CliOptions {
  const getArg = (prefix: string): string | undefined => {
    const found = argv.find((a) => a.startsWith(`${prefix}=`));
    return found ? found.slice(prefix.length + 1) : undefined;
  };
  const hasFlag = (flag: string): boolean => argv.includes(flag);

  const modeRaw = getArg('--mode') ?? 'backfill';
  const mode = modeRaw === 'realtime' ? 'realtime' : 'backfill';
  const isBackfill = mode === 'backfill';

  const envConcurrency = Number(process.env.INTEL_SYNC_CONCURRENCY ?? DEFAULT_INTEL_CONCURRENCY);
  const rawConcurrency = Number(getArg('--concurrency') ?? envConcurrency);
  const concurrency = Number.isFinite(rawConcurrency)
    ? Math.max(1, Math.min(20, Math.trunc(rawConcurrency)))
    : DEFAULT_INTEL_CONCURRENCY;

  const envWorkers = Number(process.env.INTEL_WORKER_THREADS ?? DEFAULT_INTEL_WORKER_THREADS);
  const rawWorkers = Number(getArg('--workers') ?? envWorkers);
  const workers = Number.isFinite(rawWorkers)
    ? Math.max(1, Math.min(16, Math.trunc(rawWorkers)))
    : DEFAULT_INTEL_WORKER_THREADS;

  return {
    mode,
    fngLimit: Number(getArg('--fng-limit') ?? (isBackfill ? '210' : '7')),
    binanceDays: Number(getArg('--binance-days') ?? (isBackfill ? '100' : '3')),
    binanceMaxPages: Number(getArg('--binance-pages') ?? (isBackfill ? '35' : '3')),
    concurrency,
    workers,
    skipFng: hasFlag('--skip-fng'),
    skipBinance: hasFlag('--skip-binance'),
    skipRss: hasFlag('--skip-rss'),
    skipAliases: hasFlag('--skip-aliases'),
    skipBackfillEvents: hasFlag('--skip-backfill-events'),
  };
}

function toIsoOrNull(ms: number | null): string | null {
  return ms && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const startedMs = Date.now();

  console.log(
    `[sync-intel] 开始多线程并行同步行业/媒体情报 (mode=${opts.mode}, workers=${opts.workers}, concurrency=${opts.concurrency}, fngLimit=${opts.fngLimit}, binanceDays=${opts.binanceDays})...`,
  );

  const clickhouseRw = createClickHouseClient({ mode: 'rw', requestTimeoutMs: 30_000 });
  const clickhouseRo = createClickHouseClient({ mode: 'ro', requestTimeoutMs: 30_000 });
  const pg = createPgPool({ max: 5 });
  const redis = createRedisClient();

  const collector = new MediaIntelCollector({
    clickhouseRw,
    clickhouseRo,
    pg,
    redis,
    network: 'mainnet',
    workerThreads: opts.workers,
    useWorkerThreads: true,
  });

  try {
    const report: Record<string, unknown> = {
      mode: opts.mode,
      workers: opts.workers,
      concurrency: opts.concurrency,
      startedAt: new Date(startedMs).toISOString(),
    };

    if (!opts.skipAliases) {
      const aliasSync = await collector.syncAssetAliasesFromUniverse();
      report.aliasSync = aliasSync;
      console.log(
        `[sync-intel] 资产别名同步完成: universeCoins=${aliasSync.universeCoinsLoaded}, aliasesUpserted=${aliasSync.aliasesUpserted}, activeAliasesTotal=${aliasSync.activeAliasesTotal}`,
      );
    }

    if (!opts.skipBackfillEvents) {
      const backfill = await collector.backfillHistoricalAssetCategoryEvents();
      report.historicalEventsBackfill = backfill;
      console.log(
        `[sync-intel] 历史消息展开补录完成: rawScanned=${backfill.rawItemsScanned}, alreadyExpanded=${backfill.alreadyExpandedItems}, newlyExpanded=${backfill.newlyExpandedItems}, rowsInserted=${backfill.assetEventRowsInserted}`,
      );
    }

    const parallel = await collector.syncAllParallel({
      mode: opts.mode,
      fngLimit: opts.fngLimit,
      binanceDays: opts.binanceDays,
      binanceMaxPages: opts.binanceMaxPages,
      concurrency: opts.concurrency,
      skipFng: opts.skipFng,
      skipBinance: opts.skipBinance,
      skipRss: opts.skipRss,
    });

    report.workerPoolMode = parallel.workerPoolMode;
    report.syncElapsedMs = parallel.elapsedMs;
    report.errors = parallel.errors;

    if (parallel.fearGreed) {
      const fng = parallel.fearGreed;
      report.fearGreed = {
        ...fng,
        earliestIso: toIsoOrNull(fng.earliestPublishedMs),
        latestIso: toIsoOrNull(fng.latestPublishedMs),
      };
      console.log(
        `[sync-intel] Alternative.me F&G 完成: fetched=${fng.fetched}, inserted=${fng.inserted}, thread=${fng.workerThreadId}`,
      );
    }

    if (parallel.binanceCms) {
      const binance = parallel.binanceCms;
      report.binanceCms = {
        ...binance,
        earliestIso: toIsoOrNull(binance.earliestPublishedMs),
        latestIso: toIsoOrNull(binance.latestPublishedMs),
      };
      console.log(
        `[sync-intel] Binance CMS 完成: fetched=${binance.fetched}, inserted=${binance.inserted}, assetEventsInserted=${binance.assetEventsInserted}, skippedExisting=${binance.skippedExisting}, threads=${binance.workerThreadIds.join(',')}`,
      );
    }

    if (parallel.rss) {
      const rss = parallel.rss;
      report.rss = {
        totalSources: rss.totalSources,
        succeededSources: rss.succeededSources,
        failedSources: rss.failedSources,
        totalFetched: rss.totalFetched,
        totalInserted: rss.totalInserted,
        totalAssetEventsInserted: rss.totalAssetEventsInserted,
        totalSkippedExisting: rss.totalSkippedExisting,
        categoryCounts: rss.categoryCounts,
        perSource: rss.perSource.map((s) => ({
          source: s.source,
          sourceCategory: s.sourceCategory,
          lang: s.lang,
          ok: s.ok,
          fetched: s.fetched,
          inserted: s.inserted,
          assetEventsInserted: s.assetEventsInserted,
          skippedExisting: s.skippedExisting,
          elapsedMs: s.elapsedMs,
          workerThreadId: s.workerThreadId,
          ...(s.error ? { error: s.error } : {}),
        })),
      };
      console.log(
        `[sync-intel] 9 路 RSS 完成: succeeded=${rss.succeededSources}/${rss.totalSources}, fetched=${rss.totalFetched}, inserted=${rss.totalInserted}, assetEventsInserted=${rss.totalAssetEventsInserted}, skippedExisting=${rss.totalSkippedExisting}`,
      );
    }

    const status = await collector.getCollectorStatus();
    const pitCheck = await collector.queryPitAnonymizedIntel({
      asOfMs: Date.now(),
      windowMs: 24 * 3_600_000,
      assetClass: 'major',
      coin: 'BTC',
    });

    report.workerPoolStats = status.workerPool;
    report.dbTotals = {
      registrySources: status.registry.sources.length,
      activeAliasesCount: status.registry.activeAliasesCount,
      taxonomyCategoriesCount: status.registry.taxonomyCategoriesCount,
      mediaBySource: status.mediaBySource,
      byCategory: status.byCategory,
      byAssetTop15: status.byAsset.slice(0, 15),
      macroIndices: status.macroIndices,
      watermarksCount: status.watermarks.length,
    };
    report.pitSample24h = {
      mediaCoverageMode: pitCheck.mediaCoverageMode,
      distinctEventCount: pitCheck.distinctEventCount,
      maxSeverity: pitCheck.maxSeverity,
      dominantEventCategory: pitCheck.dominantEventCategory,
      inMacroEventWindow: pitCheck.inMacroEventWindow,
      fearGreed: pitCheck.fearGreed,
    };
    report.elapsedMs = Date.now() - startedMs;

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await collector.close();
    await Promise.allSettled([
      clickhouseRw.close(),
      clickhouseRo.close(),
      pg.end(),
      redis.quit(),
    ]);
  }
}

main().catch((err) => {
  console.error('[sync-intel] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
