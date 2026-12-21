import type { NetworkMode, RescoreRadarV2Response } from '@echelonfi/contracts';
import {
  evaluateKoiCandidateV2,
  type KoiV2EvaluationResult,
} from './v2-engine.js';
import type { RadarClickHouseDataSource } from './v2-data-source.js';
import type { CandidateSelectionMode, KoiRadarV2Repository } from './v2-repository.js';
import type { WhaleRadarRepository } from './repository.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RunRadarV2RescoreParams {
  network: NetworkMode;
  rulesetVersion?: string;
  addresses?: string[];
  asOfMs?: number;
  windowDays?: number;
  limit?: number;
  selectionMode?: CandidateSelectionMode;
  staleAfterHours?: number;
  projectToWhales?: boolean;
  persistToCandidates?: boolean;
  concurrency?: number;
}

export interface RunRadarV2RescoreOutput {
  summary: RescoreRadarV2Response;
  results: KoiV2EvaluationResult[];
  projectedQualifiedCount: number;
  updatedExistingRejectedCount: number;
}

/**
 * 锦鲤雷达 V2 端到端数据中心重算编排器：
 * 1. 从 PG 加载目标版本化规则集（默认 active / v2.0.0-baseline）与币种流动性分档表；
 * 2. 从 PG radar.trader_candidates 读取已回溯（backfilled）或指定候选地址；
 * 3. 经只读账号 echelon_research_ro 从 ClickHouse 并行拉取交易者成交/资金费/账本/持仓快照与共享缓存多周期 K 线/资金费率；
 * 4. 逐地址运行严格 PIT 的 evaluateKoiCandidateV2（复用 decision-core reconstructRoundTrips + computeRoundTripMtM）；
 * 5. 批量写回 PG radar.trader_candidates 并同步投影优质锦鲤与反作弊状态至 radar.whales。
 */
export async function runRadarV2Rescore(
  deps: {
    chSource: RadarClickHouseDataSource;
    v2Repo: KoiRadarV2Repository;
    legacyRepo: WhaleRadarRepository;
  },
  params: RunRadarV2RescoreParams,
): Promise<RunRadarV2RescoreOutput> {
  const startedAt = Date.now();
  const network = params.network;
  const asOfMs = params.asOfMs ?? Date.now();
  const windowDays = params.windowDays ?? 90;
  const fromMs = asOfMs - windowDays * DAY_MS;

  const [ruleset, coinLiquidityByCoin, targets, baselineModelVersion] = await Promise.all([
    deps.v2Repo.getRulesetConfig(params.rulesetVersion),
    deps.v2Repo.loadCoinLiquidityMap(network),
    deps.v2Repo.listBackfilledCandidates(network, {
      addresses: params.addresses,
      limit: params.limit ?? 200,
      selectionMode: params.selectionMode,
      staleAfterHours: params.staleAfterHours,
    }),
    deps.legacyRepo.ensureBaselineModel(),
  ]);

  if (targets.length === 0) {
    return {
      summary: {
        network,
        rulesetVersion: ruleset.rulesetVersion,
        asOfMs,
        windowDays,
        evaluatedCount: 0,
        passedAntiCheatCount: 0,
        qualifiedTierCounts: { S: 0, A: 0, B: 0, eliminated: 0 },
        antiCheatStatusCounts: {},
        rejectReasonCounts: {},
        projectedWhalesCount: 0,
        elapsedMs: Date.now() - startedAt,
        qualifiedKois: [],
      },
      results: [],
      projectedQualifiedCount: 0,
      updatedExistingRejectedCount: 0,
    };
  }

  const discoverySourceByAddr = new Map<
    string,
    'trades_slice_funnel' | 'manual' | 'legacy_migration'
  >();
  for (const t of targets) {
    discoverySourceByAddr.set(t.address.toLowerCase(), t.discoverySource);
  }

  const marketCache = deps.chSource.createMarketDataCache(fromMs, asOfMs);
  const results: KoiV2EvaluationResult[] = [];
  const concurrency = Math.max(1, Math.min(8, params.concurrency ?? 4));

  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const target = targets[cursor++]!;
      const bundle = await deps.chSource.fetchTraderBundle(target.address, fromMs, asOfMs);
      if (bundle.coins.length > 0) {
        await marketCache.ensureCoinsLoaded(bundle.coins);
      }
      const evaluation = evaluateKoiCandidateV2({
        address: target.address,
        asOfMs,
        windowDays,
        fills: bundle.fills,
        fundingPayments: bundle.fundingPayments,
        ledgerUpdates: bundle.ledgerUpdates,
        positionSnapshots: bundle.positionSnapshots,
        candles1hByCoin: marketCache.candles1hByCoin,
        candles15mByCoin: marketCache.candles15mByCoin,
        candles4hByCoin: marketCache.candles4hByCoin,
        fundingRatesByCoin: marketCache.fundingRatesByCoin,
        coinLiquidityByCoin,
        pitVol1hByCoin: marketCache.pitVol1hByCoin,
        fillsTruncated: target.fillsTruncated,
        ruleset,
      });
      results.push(evaluation);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));

  // 按综合评分与 15s 全摩擦净期望降序排序，便于展示与确定性输出
  results.sort(
    (a, b) =>
      Number(b.passedAntiCheat) - Number(a.passedAntiCheat) ||
      b.copyabilityScore - a.copyabilityScore ||
      b.netCopyExpectancy15sAllInBps - a.netCopyExpectancy15sAllInBps ||
      a.address.localeCompare(b.address),
  );

  if (params.persistToCandidates !== false) {
    await deps.v2Repo.saveCandidateEvaluations(network, results);
  }

  let projectedQualifiedCount = 0;
  let updatedExistingRejectedCount = 0;
  if (params.projectToWhales !== false) {
    const proj = await deps.v2Repo.projectEvaluationsToWhales(
      results,
      discoverySourceByAddr,
      baselineModelVersion,
    );
    projectedQualifiedCount = proj.upsertedQualifiedCount;
    updatedExistingRejectedCount = proj.updatedExistingRejectedCount;
  }

  const qualifiedTierCounts = { S: 0, A: 0, B: 0, eliminated: 0 };
  const antiCheatStatusCounts: Record<string, number> = {};
  const rejectReasonCounts: Record<string, number> = {};

  for (const r of results) {
    qualifiedTierCounts[r.tier] += 1;
    antiCheatStatusCounts[r.antiCheatStatus] =
      (antiCheatStatusCounts[r.antiCheatStatus] ?? 0) + 1;
    for (const reason of r.rejectReasons) {
      const ruleTag = reason.split(':')[0] ?? reason;
      rejectReasonCounts[ruleTag] = (rejectReasonCounts[ruleTag] ?? 0) + 1;
    }
  }

  const qualifiedKois = results
    .filter((r) => r.tier === 'S' || r.tier === 'A' || r.tier === 'B')
    .map((r) => ({
      address: r.address,
      tier: r.tier,
      styleTag: r.styleTag,
      copyabilityScore: r.copyabilityScore,
      completeRoundTrips: r.completeRoundTrips,
      netCopyExpectancy15sRawBps: r.netCopyExpectancy15sRawBps,
      netCopyExpectancy15sAllInBps: r.netCopyExpectancy15sAllInBps,
      netCopyExpectancy30sAllInBps: r.netCopyExpectancy30sAllInBps,
      mtmMaxDrawdown: r.mtmMaxDrawdown,
      candleCoverageRatio: r.candleCoverageRatio,
    }));

  const summary: RescoreRadarV2Response = {
    network,
    rulesetVersion: ruleset.rulesetVersion,
    asOfMs,
    windowDays,
    evaluatedCount: results.length,
    passedAntiCheatCount: results.filter((r) => r.passedAntiCheat).length,
    qualifiedTierCounts,
    antiCheatStatusCounts,
    rejectReasonCounts,
    projectedWhalesCount: projectedQualifiedCount,
    elapsedMs: Date.now() - startedAt,
    qualifiedKois,
  };

  return {
    summary,
    results,
    projectedQualifiedCount,
    updatedExistingRejectedCount,
  };
}
