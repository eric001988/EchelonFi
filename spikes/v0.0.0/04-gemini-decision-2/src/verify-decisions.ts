import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { DecisionsClient } from './decisions-client.js';
import { TRADING_SCENARIOS } from './scenarios.js';
import type { DecisionCallOutcome, MarketRegimeOption, PositionRatioOption } from './types.js';

const ENV_FILE_PATH = '/Users/qwusr/Documents/EchelonFi/env';

function parseArgs(): { runs: number; saveJson: boolean } {
  const args = process.argv.slice(2);
  let runs = 50;
  let saveJson = true;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--runs') {
      const next = args[i + 1];
      const parsed = next ? Number(next) : NaN;
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --runs value: ${next ?? 'missing'}`);
      }
      runs = parsed;
      i += 1;
    } else if (arg === '--no-save') {
      saveJson = false;
    }
  }
  return { runs, saveJson };
}

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

async function main(): Promise<void> {
  const { runs, saveJson } = parseArgs();

  dotenv.config({ path: ENV_FILE_PATH });
  const apiKey = process.env['gemini_api_key']?.trim();
  if (!apiKey) {
    throw new Error(`Missing gemini_api_key in ${ENV_FILE_PATH}`);
  }

  const client = new DecisionsClient(apiKey);
  const preferredTransport = client.getPreferredTransport();
  console.log(`[Init] SDK decisions.create available: ${preferredTransport === 'sdk'} | Transport: ${preferredTransport.toUpperCase()}`);
  console.log(`[Init] Model: gemini-decision-2 | Scenarios: ${TRADING_SCENARIOS.length} | Planned runs: ${runs}`);

  const outcomes: DecisionCallOutcome[] = [];
  for (let i = 0; i < runs; i += 1) {
    const scenario = TRADING_SCENARIOS[i % TRADING_SCENARIOS.length]!;
    const outcome = await client.evaluate(scenario);
    outcomes.push(outcome);

    if (outcome.ok && outcome.parsed) {
      const p = outcome.parsed;
      console.log(
        `[Run ${String(i + 1).padStart(2, '0')}/${runs}] OK ${round2(outcome.latencyMs)}ms | ${scenario.id} | ` +
        `cons=${round4(p.allow_conservative.noul)} bal=${round4(p.allow_balanced.noul)} agg=${round4(p.allow_aggressive.noul)} | ` +
        `risk=${round2(p.risk_level.riskLevel1To5)}/5 | pos=${p.position_ratio.choice} | regime=${p.market_regime.choice} | inTok=${outcome.inputTokens ?? 'n/a'}`,
      );
    } else {
      console.log(
        `[Run ${String(i + 1).padStart(2, '0')}/${runs}] FAIL ${round2(outcome.latencyMs)}ms | ${scenario.id} | err=${outcome.error ?? 'unknown'}`,
      );
    }
  }

  const successes = outcomes.filter((o) => o.ok && o.parsed);
  const latencies = successes.map((o) => o.latencyMs).sort((a, b) => a - b);
  const inputTokensList = successes.map((o) => o.inputTokens).filter((v): v is number => typeof v === 'number');

  const latencyStats = {
    totalRuns: runs,
    successCount: successes.length,
    failureCount: runs - successes.length,
    successRatePct: round2((successes.length / runs) * 100),
    minMs: latencies.length > 0 ? round2(latencies[0]!) : 0,
    p50Ms: round2(percentile(latencies, 50)),
    p95Ms: round2(percentile(latencies, 95)),
    p99Ms: round2(percentile(latencies, 99)),
    maxMs: latencies.length > 0 ? round2(latencies[latencies.length - 1]!) : 0,
    meanMs: latencies.length > 0 ? round2(latencies.reduce((acc, v) => acc + v, 0) / latencies.length) : 0,
  };

  const tokenStats = {
    samples: inputTokensList.length,
    minInputTokens: inputTokensList.length > 0 ? Math.min(...inputTokensList) : 0,
    maxInputTokens: inputTokensList.length > 0 ? Math.max(...inputTokensList) : 0,
    avgInputTokens:
      inputTokensList.length > 0
        ? round2(inputTokensList.reduce((acc, v) => acc + v, 0) / inputTokensList.length)
        : 0,
    totalInputTokens: inputTokensList.reduce((acc, v) => acc + v, 0),
  };

  const positionDist: Record<PositionRatioOption, number> = {
    '0%': 0,
    '25%': 0,
    '50%': 0,
    '75%': 0,
    '100%': 0,
  };
  const regimeDist: Record<MarketRegimeOption, number> = {
    uptrend: 0,
    downtrend: 0,
    chop: 0,
    extreme: 0,
  };

  const perScenarioSummary = TRADING_SCENARIOS.map((s) => {
    const items = successes.filter((o) => o.scenarioId === s.id && o.parsed);
    const avg = (fn: (o: DecisionCallOutcome) => number): number =>
      items.length > 0 ? round4(items.reduce((acc, item) => acc + fn(item), 0) / items.length) : 0;

    return {
      id: s.id,
      label: s.label,
      expectedProfile: s.expectedProfile,
      count: items.length,
      avgConservativeNoul: avg((o) => o.parsed!.allow_conservative.noul),
      avgBalancedNoul: avg((o) => o.parsed!.allow_balanced.noul),
      avgAggressiveNoul: avg((o) => o.parsed!.allow_aggressive.noul),
      avgRisk1To5: avg((o) => o.parsed!.risk_level.riskLevel1To5),
      positionChoices: items.map((o) => o.parsed!.position_ratio.choice),
      regimeChoices: items.map((o) => o.parsed!.market_regime.choice),
    };
  });

  for (const o of successes) {
    const p = o.parsed!;
    positionDist[p.position_ratio.choice] += 1;
    regimeDist[p.market_regime.choice] += 1;
  }

  console.log('\n=== LATENCY & SUCCESS STATS ===');
  console.log(JSON.stringify(latencyStats, null, 2));
  console.log('=== INPUT TOKEN STATS ===');
  console.log(JSON.stringify(tokenStats, null, 2));
  console.log('=== OUTPUT DISTRIBUTIONS ===');
  console.log(JSON.stringify({ positionDist, regimeDist }, null, 2));
  console.log('=== PER-SCENARIO AVERAGES ===');
  for (const row of perScenarioSummary) {
    console.log(
      `${row.id}: cons=${row.avgConservativeNoul}, bal=${row.avgBalancedNoul}, agg=${row.avgAggressiveNoul}, ` +
      `risk=${row.avgRisk1To5}/5, pos=[${row.positionChoices.join(',')}], regime=[${row.regimeChoices.join(',')}]`,
    );
  }

  // Timeout controller verification (Promise.race)
  console.log('\n=== TIMEOUT CONTROLLER VERIFICATION (Promise.race) ===');
  const testScenario = TRADING_SCENARIOS[0]!;
  const guard300 = await client.evaluateWithTimeout(testScenario, 300);
  const guardGenerous = await client.evaluateWithTimeout(testScenario, 5000);
  const guardShort = await client.evaluateWithTimeout(testScenario, 1);

  const timeoutChecks = {
    budget300ms: {
      timeoutMs: guard300.timeoutMs,
      elapsedMs: round2(guard300.elapsedMs),
      timedOut: guard300.timedOut,
      fallbackUsed: guard300.fallbackUsed,
      transport: guard300.transport,
      decisionSummary: {
        allow_conservative: guard300.decision.allow_conservative.noul,
        risk_level: round2(guard300.decision.risk_level.riskLevel1To5),
        position_ratio: guard300.decision.position_ratio.choice,
        market_regime: guard300.decision.market_regime.choice,
      },
      reason: guard300.reason,
    },
    generous5000msPassThrough: {
      timeoutMs: guardGenerous.timeoutMs,
      elapsedMs: round2(guardGenerous.elapsedMs),
      timedOut: guardGenerous.timedOut,
      fallbackUsed: guardGenerous.fallbackUsed,
      transport: guardGenerous.transport,
      decisionSummary: {
        allow_conservative: guardGenerous.decision.allow_conservative.noul,
        risk_level: round2(guardGenerous.decision.risk_level.riskLevel1To5),
        position_ratio: guardGenerous.decision.position_ratio.choice,
        market_regime: guardGenerous.decision.market_regime.choice,
      },
    },
    forcedShort1msFallback: {
      timeoutMs: guardShort.timeoutMs,
      elapsedMs: round2(guardShort.elapsedMs),
      timedOut: guardShort.timedOut,
      fallbackUsed: guardShort.fallbackUsed,
      transport: guardShort.transport,
      decisionSummary: {
        allow_conservative: guardShort.decision.allow_conservative.noul,
        risk_level: round2(guardShort.decision.risk_level.riskLevel1To5),
        position_ratio: guardShort.decision.position_ratio.choice,
        market_regime: guardShort.decision.market_regime.choice,
      },
      reason: guardShort.reason,
    },
  };
  console.log(JSON.stringify(timeoutChecks, null, 2));

  if (saveJson) {
    const reportPath = resolve(process.cwd(), `results-${runs}.json`);
    const reportPayload = {
      generatedAt: new Date().toISOString(),
      model: 'gemini-decision-2',
      transport: preferredTransport,
      latencyStats,
      tokenStats,
      distributions: { positionDist, regimeDist },
      perScenarioSummary,
      sampleSuccessOutputs: successes.slice(0, 3),
      timeoutChecks,
      failures: outcomes.filter((o) => !o.ok),
    };
    writeFileSync(reportPath, JSON.stringify(reportPayload, null, 2), 'utf8');
    console.log(`\nSaved detailed report to ${reportPath}`);
  }
}

main().catch((err) => {
  console.error('Fatal error:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
