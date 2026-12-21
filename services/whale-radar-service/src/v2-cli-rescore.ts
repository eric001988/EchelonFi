import { createPgPool, getServiceInfraConfig } from '@echelonfi/service-kit';
import { loadWhaleActivityRules } from './config.js';
import { WhaleRadarRepository } from './repository.js';
import { RadarClickHouseDataSource } from './v2-data-source.js';
import { KoiRadarV2Repository } from './v2-repository.js';
import { runRadarV2Rescore } from './v2-rescore-runner.js';

async function main() {
  const args = process.argv.slice(2);
  const windowArg = args.find((a) => a.startsWith('--windowDays='));
  const windowDays = windowArg ? Number(windowArg.split('=')[1]) : 90;
  const batchArg = args.find((a) => a.startsWith('--batchSize='));
  const batchSize = batchArg ? Math.max(10, Math.min(300, Number(batchArg.split('=')[1]) || 80)) : 80;
  const drainPending = args.includes('--drain-pending');
  const dryRun = args.includes('--dry-run');

  const infra = getServiceInfraConfig();
  const pool = createPgPool({ schema: 'radar' });
  const activityRules = loadWhaleActivityRules();
  const legacyRepo = new WhaleRadarRepository(pool, activityRules);
  const v2Repo = new KoiRadarV2Repository(pool, activityRules);
  const chSource = new RadarClickHouseDataSource({
    url: infra.clickhouse.url,
    database: infra.clickhouse.database,
    username: infra.clickhouse.roUser,
    password: infra.clickhouse.roPassword,
    network: 'mainnet',
  });

  try {
    const baseline = await v2Repo.ensureBaselineRuleset();
    console.log(
      `[V2] 生效规则集: ${baseline.rulesetVersion} (windowDays=${windowDays}, batchSize=${batchSize}, drainPending=${drainPending}, dryRun=${dryRun})`,
    );

    if (drainPending) {
      const t0 = Date.now();
      let round = 0;
      let totalEvaluated = 0;
      let totalPassed = 0;
      let totalProjected = 0;
      let totalLegacyUpdated = 0;
      const tierCounts = { S: 0, A: 0, B: 0, eliminated: 0 };
      const antiCheatCounts: Record<string, number> = {};
      const qualifiedAll: Array<{
        address: string;
        tier: string;
        score: number;
        styleTag: string;
        completeRts: number;
        exp15sAllIn: number;
        mtmMdd: number;
      }> = [];

      while (true) {
        const stats = await v2Repo.getRescoreQueueStats('mainnet');
        if (stats.pendingCount === 0) {
          console.log(`[drain] pending 队列已清零（累计已评估 ${stats.evaluatedCount} / ${stats.totalBackfilled}）`);
          break;
        }
        round += 1;
        const output = await runRadarV2Rescore(
          { chSource, v2Repo, legacyRepo },
          {
            network: 'mainnet',
            rulesetVersion: baseline.rulesetVersion,
            selectionMode: 'pending_first',
            windowDays,
            limit: batchSize,
            projectToWhales: !dryRun,
            persistToCandidates: !dryRun,
            concurrency: 4,
          },
        );
        if (output.summary.evaluatedCount === 0) break;

        totalEvaluated += output.summary.evaluatedCount;
        totalPassed += output.summary.passedAntiCheatCount;
        totalProjected += output.projectedQualifiedCount;
        totalLegacyUpdated += output.updatedExistingRejectedCount;
        tierCounts.S += output.summary.qualifiedTierCounts.S;
        tierCounts.A += output.summary.qualifiedTierCounts.A;
        tierCounts.B += output.summary.qualifiedTierCounts.B;
        tierCounts.eliminated += output.summary.qualifiedTierCounts.eliminated;
        for (const [k, v] of Object.entries(output.summary.antiCheatStatusCounts)) {
          antiCheatCounts[k] = (antiCheatCounts[k] ?? 0) + v;
        }
        for (const r of output.results.filter((x) => x.tier !== 'eliminated')) {
          qualifiedAll.push({
            address: r.address,
            tier: r.tier,
            score: r.copyabilityScore,
            styleTag: r.styleTag,
            completeRts: r.completeRoundTrips,
            exp15sAllIn: r.netCopyExpectancy15sAllInBps,
            mtmMdd: r.mtmMaxDrawdown,
          });
        }
        console.log(
          `[drain] 第 ${round} 批完成: 评估=${output.summary.evaluatedCount}, 通过=${output.summary.passedAntiCheatCount}, 新入池=${output.projectedQualifiedCount}, 耗时=${output.summary.elapsedMs}ms`,
        );
        if (dryRun) break;
      }

      const legacyPreFilterSynced = dryRun
        ? 0
        : await v2Repo.syncPreFilteredLegacyWhales('mainnet');

      console.log('\n=== 全量 pending 积压结算汇总 ===');
      console.log(
        JSON.stringify(
          {
            rounds: round,
            totalEvaluated,
            totalPassed,
            totalProjected,
            totalLegacyUpdated,
            legacyPreFilterSynced,
            tierCounts,
            antiCheatCounts,
            elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          },
          null,
          2,
        ),
      );
      if (qualifiedAll.length > 0) {
        console.log('\n=== 本次新晋 S/A/B 真锦鲤 ===');
        for (const q of qualifiedAll.sort((a, b) => b.score - a.score)) {
          console.log(JSON.stringify(q));
        }
      }
      return;
    }

    const output = await runRadarV2Rescore(
      { chSource, v2Repo, legacyRepo },
      {
        network: 'mainnet',
        rulesetVersion: baseline.rulesetVersion,
        windowDays,
        limit: 500,
        projectToWhales: !dryRun,
        persistToCandidates: !dryRun,
        concurrency: 4,
      },
    );

    console.log('\n=== 锦鲤雷达 V2 首轮真实数据集扫描摘要 ===');
    console.log(
      JSON.stringify(
        {
          network: output.summary.network,
          rulesetVersion: output.summary.rulesetVersion,
          asOfMs: output.summary.asOfMs,
          asOfIso: new Date(output.summary.asOfMs).toISOString(),
          evaluatedCount: output.summary.evaluatedCount,
          passedAntiCheatCount: output.summary.passedAntiCheatCount,
          qualifiedTierCounts: output.summary.qualifiedTierCounts,
          antiCheatStatusCounts: output.summary.antiCheatStatusCounts,
          rejectReasonCounts: output.summary.rejectReasonCounts,
          projectedQualifiedWhales: output.projectedQualifiedCount,
          updatedExistingRejectedWhales: output.updatedExistingRejectedCount,
          elapsedMs: output.summary.elapsedMs,
        },
        null,
        2,
      ),
    );

    console.log('\n=== 入围 S / A / B 级真实锦鲤清单 ===');
    for (const r of output.results.filter((x) => x.tier !== 'eliminated')) {
      console.log(
        JSON.stringify({
          address: r.address,
          tier: r.tier,
          score: r.copyabilityScore,
          styleTag: r.styleTag,
          completeRts: r.completeRoundTrips,
          winRate: r.rtWinRate,
          realizedPnlUsdc: r.realizedPnlUsdc,
          grossEqBps: r.avgGrossEqBps,
          grossNtlBps: r.avgGrossNtlBps,
          net15sRawBps: r.netCopyExpectancy15sRawBps,
          net15sAllInBps: r.netCopyExpectancy15sAllInBps,
          net30sAllInBps: r.netCopyExpectancy30sAllInBps,
          copyPfAllIn15s: r.copyPfAllIn15s,
          mtmMdd: r.mtmMaxDrawdown,
          medMaePct: r.medianRtMaePct,
          medHoldMin: r.medianHoldMinutes,
          opsPerDay: r.opsPerDay,
          effAvUsd: r.equityGuard.effectiveAccountValueUsd,
          candleCov: r.candleCoverageRatio,
          martRatio: r.martingaleAddRatio,
          softWarnings: r.softWarnings,
          tierRejectReasons: r.tierRejectReasons,
        }),
      );
    }

    console.log('\n=== 通过反作弊但未入围（负期望或评分不足）样本 ===');
    for (const r of output.results.filter((x) => x.passedAntiCheat && x.tier === 'eliminated')) {
      console.log(
        JSON.stringify({
          address: r.address,
          score: r.copyabilityScore,
          styleTag: r.styleTag,
          completeRts: r.completeRoundTrips,
          grossEqBps: r.avgGrossEqBps,
          grossNtlBps: r.avgGrossNtlBps,
          net15sRawBps: r.netCopyExpectancy15sRawBps,
          net15sAllInBps: r.netCopyExpectancy15sAllInBps,
          mtmMdd: r.mtmMaxDrawdown,
          tierRejectReasons: r.tierRejectReasons,
        }),
      );
    }

    console.log('\n=== 典型反作弊拦截解剖（按类别抽样 + 重点标本） ===');
    const keyPrefixes = [
      '0x513b',
      '0xcf90',
      '0x007d',
      '0x5732',
      '0xdf60',
      '0xb40d',
      '0x83b0',
      '0x5066',
      '0x1338',
      '0x997e',
      '0x6bde',
      '0x7b7f',
      '0x7570',
      '0xfe40',
    ];
    for (const r of output.results) {
      if (keyPrefixes.some((p) => r.address.startsWith(p))) {
        console.log(
          JSON.stringify({
            address: r.address,
            antiCheatStatus: r.antiCheatStatus,
            tier: r.tier,
            score: r.copyabilityScore,
            styleTag: r.styleTag,
            completeRts: r.completeRoundTrips,
            net15sRawBps: r.netCopyExpectancy15sRawBps,
            net15sAllInBps: r.netCopyExpectancy15sAllInBps,
            mtmMdd: r.mtmMaxDrawdown,
            effAvUsd: r.equityGuard.effectiveAccountValueUsd,
            upnlUsd: r.equityGuard.totalUnrealizedPnlUsd,
            acctUpnlRatio: r.equityGuard.accountUnrealizedPnlRatio,
            perpUpnlRatio: r.equityGuard.perpUnrealizedPnlRatio,
            spotHedge: r.equityGuard.spotPerpHedgeRatio,
            netDelta: r.equityGuard.perpNetDeltaRatio,
            selfLiq: r.selfLiquidationCount,
            martRatio: r.martingaleAddRatio,
            candleCov: r.candleCoverageRatio,
            rejectReasons: r.rejectReasons,
            softWarnings: r.softWarnings,
          }),
        );
      }
    }

    console.log('\n=== 全部被反作弊拦截样本汇总（共 ' + output.results.filter((x) => !x.passedAntiCheat).length + ' 名） ===');
    for (const r of output.results.filter((x) => !x.passedAntiCheat)) {
      console.log(
        `${r.address.slice(0, 10)}.. | ${r.antiCheatStatus.padEnd(22)} | RTs=${String(r.completeRoundTrips).padStart(3)} | ops=${r.opsPerDay.toFixed(1).padStart(6)}/d | cov=${(r.candleCoverageRatio * 100).toFixed(0).padStart(3)}% | mdd=${(r.mtmMaxDrawdown * 100).toFixed(0).padStart(3)}% | ${r.rejectReasons.slice(0, 3).join(', ')}`,
      );
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('V2 扫描失败:', err);
  process.exit(1);
});
