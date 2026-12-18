import { SERVICE_PORTS } from '@echelonfi/contracts';

const BASE_URL = process.env.AI_RESEARCH_URL ?? `http://127.0.0.1:${SERVICE_PORTS.aiResearch}`;

async function main(): Promise<void> {
  const lookbackDays = Number(process.env.LOOKBACK_DAYS ?? '10');
  const candidateLimit = Number(process.env.CANDIDATE_LIMIT ?? '20');

  console.log(`[research:backtest] 触发 AI 研究中心历史回测 (lookbackDays=${lookbackDays}, candidateLimit=${candidateLimit})...`);

  const runRes = await fetch(`${BASE_URL}/v1/research/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `CLI-Backtest-${new Date().toISOString().slice(0, 16)}`,
      lookbackDays,
      candidateLimit,
    }),
    signal: AbortSignal.timeout(180_000),
  });

  if (!runRes.ok) {
    throw new Error(`POST /v1/research/runs 失败 HTTP ${runRes.status}: ${await runRes.text()}`);
  }

  const runPayload = (await runRes.json()) as {
    run: {
      id: string;
      status: string;
      totalWhalesEvaluated: number;
      qualifiedCount: number;
      summaryMetrics: Record<string, unknown> | null;
    };
    proposal?: { id: string; targetModelVersion: string; status: string } | null;
    experiment?: { id: string; experimentIndex: number; overfitCheckPassed: boolean; leakageCheckPassed: boolean };
  };

  const detailRes = await fetch(`${BASE_URL}/v1/research/runs/${runPayload.run.id}`, {
    signal: AbortSignal.timeout(15_000),
  });
  const detail = detailRes.ok
    ? ((await detailRes.json()) as { metrics?: Array<{ delaySec: number; recommendedTier: string }> })
    : {};

  console.log(
    JSON.stringify(
      {
        runId: runPayload.run.id,
        status: runPayload.run.status,
        totalWhalesEvaluated: runPayload.run.totalWhalesEvaluated,
        qualifiedCount: runPayload.run.qualifiedCount,
        summaryMetrics: runPayload.run.summaryMetrics,
        metricsRowsCount: detail.metrics?.length ?? 0,
        experiment: runPayload.experiment ?? null,
        proposal: runPayload.proposal ?? null,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error('[research:backtest] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
