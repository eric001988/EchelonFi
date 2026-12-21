import {
  createClickHouseClient,
  createPgPool,
  getServiceInfraConfig,
} from '@echelonfi/service-kit';
import type { RiskPreference } from '@echelonfi/decision-core';
import { ClickHouseDecisionAuditWriter } from './attribution.js';
import { ChDatasetLoader } from './ch-dataset-loader.js';
import { loadAiResearchConfig } from './config.js';
import {
  loadActiveSkillsFromPg,
  runV2DecisionExperiment,
  type V2ExperimentRunResult,
} from './experiment-runner.js';
import { OfflineGeminiDecisionCache } from './gemini-cache.js';
import {
  computeStandardThreeWaySplit,
  ExperimentRoundRepository,
  type ExperimentDatasetSplit,
} from './promotion-gate.js';

export interface CliExperimentArgs {
  roundCode: string;
  split: ExperimentDatasetSplit;
  hypothesis: string;
  whaleAddresses: string[];
  skillIds?: string[];
  riskPreference: RiskPreference;
  initialCapitalUsdc: number;
  fixedMarginUsdc: number;
  maxLeverage: number;
  stopLossPct: number;
  dailyMaxLossPct: number;
  delaySec: number;
  maxSingleMarginRatio: number;
  userMaxAllowedMultiplier: number;
  useRealGemini: boolean;
  dryRun: boolean;
  startTimeMs?: number;
  endTimeMs?: number;
  cacheFilePath?: string | null;
}

export function parseCliExperimentArgs(argv: readonly string[]): CliExperimentArgs {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 2) {
      map.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        map.set(arg.slice(2), next);
        i += 1;
      } else {
        map.set(arg.slice(2), 'true');
      }
    }
  }

  const splitRaw = map.get('split') ?? 'validation';
  const split: ExperimentDatasetSplit =
    splitRaw === 'train' || splitRaw === 'sealed_holdout' ? splitRaw : 'validation';
  const riskRaw = map.get('risk-preference') ?? 'balanced';
  const riskPreference: RiskPreference =
    riskRaw === 'conservative' || riskRaw === 'aggressive' ? riskRaw : 'balanced';

  const whalesRaw = map.get('whales') ?? '';
  const whaleAddresses = whalesRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^0x[0-9a-f]{40}$/.test(s));

  const skillsRaw = map.get('skills');
  const skillIds = skillsRaw
    ? skillsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  return {
    roundCode: map.get('round-code') ?? `CLI-V2-${split.toUpperCase()}-${Date.now()}`,
    split,
    hypothesis: map.get('hypothesis') ?? 'CLI 本地 ClickHouse V2 决策实验',
    whaleAddresses,
    skillIds,
    riskPreference,
    initialCapitalUsdc: Number(map.get('capital') ?? 1000),
    fixedMarginUsdc: Number(map.get('margin') ?? 40),
    maxLeverage: Number(map.get('leverage') ?? 3),
    stopLossPct: Number(map.get('stop-loss') ?? 0.08),
    dailyMaxLossPct: Number(map.get('daily-max-loss') ?? 0.1),
    delaySec: Number(map.get('delay-sec') ?? 15),
    maxSingleMarginRatio: Number(map.get('max-single-margin-ratio') ?? 0.25),
    userMaxAllowedMultiplier: Number(map.get('max-mult') ?? 1.25),
    useRealGemini: map.get('use-real-gemini') === 'true',
    dryRun: map.get('dry-run') !== 'false',
    startTimeMs: map.has('start-ms') ? Number(map.get('start-ms')) : undefined,
    endTimeMs: map.has('end-ms') ? Number(map.get('end-ms')) : undefined,
    cacheFilePath: map.get('cache-file') ?? undefined,
  };
}

/**
 * 供 Phase 4 研究脚本或 CLI 直接调用的一键实验运行入口（默认本地 CH 高速读取，严守只读账号与物理盲测锁）
 */
export async function executeCliExperiment(args: CliExperimentArgs): Promise<V2ExperimentRunResult> {
  const cfg = loadAiResearchConfig();
  const infra = getServiceInfraConfig();
  const pgPool = createPgPool({ schema: 'research' });
  const chRo = createClickHouseClient({ mode: 'ro', requestTimeoutMs: 25_000 });
  const chRw = args.dryRun ? null : createClickHouseClient({ mode: 'rw', requestTimeoutMs: 25_000 });

  try {
    const loader = new ChDatasetLoader({
      url: infra.clickhouse.url,
      database: infra.clickhouse.database,
      username: infra.clickhouse.roUser,
      password: infra.clickhouse.roPassword,
      network: cfg.historyNetwork,
      pgPool,
    });

    let whaleAddresses = args.whaleAddresses;
    if (whaleAddresses.length === 0) {
      const topTraders = await loader.listAvailableTraders(3);
      whaleAddresses = topTraders.map((t) => t.traderAddress);
    }
    if (whaleAddresses.length === 0) {
      throw new Error('本地 ClickHouse 暂无可用交易者成交数据，请先指定 --whales 或等待数据中心同步');
    }

    let startTimeMs = args.startTimeMs;
    let endTimeMs = args.endTimeMs;
    if (startTimeMs === undefined || endTimeMs === undefined) {
      const maxRes = await chRo.query({
        query: `SELECT max(close_time_ms) AS max_t FROM echelonfi.hl_candles WHERE interval = '1h' AND is_closed = 1`,
        format: 'JSONEachRow',
      });
      const rows = (await maxRes.json()) as Array<{ max_t: string | number }>;
      const anchorEndMs = Number(rows[0]?.max_t ?? Date.now());
      const threeWay = computeStandardThreeWaySplit(anchorEndMs);
      const bucket =
        args.split === 'train'
          ? threeWay.discovery
          : args.split === 'sealed_holdout'
            ? threeWay.sealedHoldout
            : threeWay.validation;
      startTimeMs = startTimeMs ?? bucket.startMs;
      endTimeMs = endTimeMs ?? bucket.endMs;
    }

    const skills = await loadActiveSkillsFromPg(pgPool, args.skillIds);
    const geminiCache = new OfflineGeminiDecisionCache({
      filePath: args.cacheFilePath ?? null,
      chReadOnly: chRo,
    });

    return await runV2DecisionExperiment({
      roundCode: args.roundCode,
      datasetSplit: args.split,
      hypothesis: args.hypothesis,
      whaleAddresses,
      startTimeMs,
      endTimeMs,
      chDatasetLoader: loader,
      skills,
      riskPreference: args.riskPreference,
      initialCapitalUsdc: args.initialCapitalUsdc,
      fixedMarginUsdc: args.fixedMarginUsdc,
      maxLeverage: args.maxLeverage,
      stopLossPct: args.stopLossPct,
      dailyMaxLossPct: args.dailyMaxLossPct,
      delaySec: args.delaySec,
      maxSingleMarginRatio: args.maxSingleMarginRatio,
      userMaxAllowedMultiplier: args.userMaxAllowedMultiplier,
      useRealGemini: args.useRealGemini,
      geminiApiKey: args.useRealGemini ? cfg.geminiApiKey : null,
      geminiCache,
      auditWriter: chRw ? new ClickHouseDecisionAuditWriter(chRw) : null,
      roundRepo: args.dryRun ? null : new ExperimentRoundRepository(pgPool),
      autoSubmitPromotion: !args.dryRun,
    });
  } finally {
    await Promise.allSettled([pgPool.end(), chRo.close(), chRw?.close()]);
  }
}

const isDirectCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]?.endsWith('cli-experiment.ts') || process.argv[1]?.endsWith('cli-experiment.js'));

if (isDirectCli) {
  const args = parseCliExperimentArgs(process.argv.slice(2));
  executeCliExperiment(args)
    .then((res) => {
      console.log(
        JSON.stringify(
          {
            roundCode: res.roundCode,
            datasetSplit: res.datasetSplit,
            mode: res.mode,
            elapsedMs: res.elapsedMs,
            loadStats: res.loadStats,
            evaluatedSignals: res.decisions.length,
            blindMetrics: res.blindMetrics,
            candidateMetrics: res.candidateMetrics,
            deltaVsBlind: res.deltaVsBlind,
            attributionLabels: res.attribution.labelCounts,
            promotionDecision: res.promotionVerdict.decision,
            failedReasons: res.promotionVerdict.failedReasons,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
