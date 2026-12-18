import type { Pool } from 'pg';
import type {
  BacktestRunDto,
  DatasetSplit,
  ProposalType,
  ResearchExperimentDto,
  ResearchProposalDto,
  TestnetReplayRunDto,
  WhaleBacktestMetricDto,
} from '@echelonfi/contracts';
import type { WhaleSingleDelayResult } from './backtest-simulator.js';

interface BacktestRunRow {
  id: string;
  name: string;
  split: DatasetSplit;
  status: BacktestRunDto['status'];
  start_time_ms: string | number;
  end_time_ms: string | number;
  delays_sec: number[];
  total_whales_evaluated: number;
  qualified_count: number;
  summary_metrics: Record<string, unknown> | null;
  error_message: string | null;
  created_at: Date | string;
  completed_at: Date | string | null;
}

interface WhaleBacktestMetricRow {
  id: string;
  run_id: string;
  whale_address: string;
  delay_sec: number;
  raw_pnl_usdc: string;
  follower_net_pnl_usdc: string;
  retention_rate: number;
  max_drawdown: number;
  sharpe_ratio: number | null;
  trade_count: number;
  recommended_tier: WhaleBacktestMetricDto['recommendedTier'];
}

interface ResearchProposalRow {
  id: string;
  title: string;
  proposal_type: ProposalType;
  status: ResearchProposalDto['status'];
  target_model_version: string;
  baseline_model_version: string | null;
  backtest_run_id: string | null;
  report_markdown: string;
  proposed_config: Record<string, unknown>;
  metrics_comparison: Record<string, unknown>;
  reviewer_notes: string | null;
  reviewed_by: string | null;
  review_comment: string | null;
  reviewed_at: Date | string | null;
  created_at: Date | string;
}

interface ResearchExperimentRow {
  id: string;
  hypothesis: string;
  experiment_index: number;
  parameters: Record<string, unknown>;
  validation_metrics: Record<string, unknown>;
  overfit_check_passed: boolean;
  leakage_check_passed: boolean;
  created_at: Date | string;
}

interface TestnetReplayRunRow {
  id: string;
  name: string;
  network: TestnetReplayRunDto['network'];
  whale_address: string;
  status: TestnetReplayRunDto['status'];
  total_signals: number;
  matched_actions: number;
  reconciliation_diff_usdc: string | null;
  report_summary: Record<string, unknown> | null;
  created_at: Date | string;
  completed_at: Date | string | null;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapBacktestRun(row: BacktestRunRow): BacktestRunDto {
  return {
    id: row.id,
    name: row.name,
    split: row.split,
    status: row.status,
    startTimeMs: Number(row.start_time_ms),
    endTimeMs: Number(row.end_time_ms),
    delaysSec: Array.isArray(row.delays_sec) ? row.delays_sec.map(Number) : [30, 60, 180],
    totalWhalesEvaluated: Number(row.total_whales_evaluated),
    qualifiedCount: Number(row.qualified_count),
    summaryMetrics: row.summary_metrics ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: toIso(row.created_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

function mapWhaleMetric(row: WhaleBacktestMetricRow): WhaleBacktestMetricDto {
  return {
    id: row.id,
    runId: row.run_id,
    whaleAddress: row.whale_address as `0x${string}`,
    delaySec: Number(row.delay_sec),
    rawPnlUsdc: String(row.raw_pnl_usdc),
    followerNetPnlUsdc: String(row.follower_net_pnl_usdc),
    retentionRate: Number(row.retention_rate),
    maxDrawdown: Number(row.max_drawdown),
    sharpeRatio: row.sharpe_ratio !== null ? Number(row.sharpe_ratio) : null,
    tradeCount: Number(row.trade_count),
    recommendedTier: row.recommended_tier,
  };
}

function mapProposal(row: ResearchProposalRow): ResearchProposalDto {
  return {
    id: row.id,
    title: row.title,
    proposalType: row.proposal_type,
    status: row.status,
    targetModelVersion: row.target_model_version,
    baselineModelVersion: row.baseline_model_version,
    backtestRunId: row.backtest_run_id,
    reportMarkdown: row.report_markdown,
    proposedConfig: row.proposed_config ?? {},
    metricsComparison: row.metrics_comparison ?? {},
    reviewerNotes: row.reviewer_notes,
    reviewedBy: row.reviewed_by,
    reviewComment: row.review_comment,
    reviewedAt: row.reviewed_at ? toIso(row.reviewed_at) : null,
    createdAt: toIso(row.created_at),
  };
}

function mapExperiment(row: ResearchExperimentRow): ResearchExperimentDto {
  return {
    id: row.id,
    hypothesis: row.hypothesis,
    experimentIndex: Number(row.experiment_index),
    parameters: row.parameters ?? {},
    validationMetrics: row.validation_metrics ?? {},
    overfitCheckPassed: Boolean(row.overfit_check_passed),
    leakageCheckPassed: Boolean(row.leakage_check_passed),
    createdAt: toIso(row.created_at),
  };
}

function mapReplayRun(row: TestnetReplayRunRow): TestnetReplayRunDto {
  return {
    id: row.id,
    name: row.name,
    network: row.network,
    whaleAddress: row.whale_address as `0x${string}`,
    status: row.status,
    totalSignals: Number(row.total_signals),
    matchedActions: Number(row.matched_actions),
    reconciliationDiffUsdc: row.reconciliation_diff_usdc,
    reportSummary: row.report_summary ?? null,
    createdAt: toIso(row.created_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
  };
}

export class ResearchRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async createBacktestRun(params: {
    name: string;
    split: DatasetSplit;
    startTimeMs: number;
    endTimeMs: number;
    delaysSec: number[];
  }): Promise<BacktestRunDto> {
    const res = await this.pool.query<BacktestRunRow>(
      `INSERT INTO research.backtest_runs
         (name, split, status, start_time_ms, end_time_ms, delays_sec)
       VALUES ($1, $2, 'running', $3, $4, $5::jsonb)
       RETURNING *`,
      [
        params.name,
        params.split,
        params.startTimeMs,
        params.endTimeMs,
        JSON.stringify(params.delaysSec),
      ],
    );
    return mapBacktestRun(res.rows[0]!);
  }

  async completeBacktestRun(params: {
    id: string;
    totalWhalesEvaluated: number;
    qualifiedCount: number;
    summaryMetrics: Record<string, unknown>;
  }): Promise<BacktestRunDto> {
    const res = await this.pool.query<BacktestRunRow>(
      `UPDATE research.backtest_runs
       SET status = 'completed',
           total_whales_evaluated = $2,
           qualified_count = $3,
           summary_metrics = $4::jsonb,
           completed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        params.id,
        params.totalWhalesEvaluated,
        params.qualifiedCount,
        JSON.stringify(params.summaryMetrics),
      ],
    );
    return mapBacktestRun(res.rows[0]!);
  }

  async failBacktestRun(id: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE research.backtest_runs
       SET status = 'failed', error_message = $2, completed_at = NOW()
       WHERE id = $1`,
      [id, errorMessage],
    );
  }

  async insertWhaleBacktestMetrics(
    runId: string,
    metrics: readonly WhaleSingleDelayResult[],
  ): Promise<WhaleBacktestMetricDto[]> {
    if (metrics.length === 0) return [];

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted: WhaleBacktestMetricDto[] = [];
      for (const m of metrics) {
        const res = await client.query<WhaleBacktestMetricRow>(
          `INSERT INTO research.whale_backtest_metrics
             (run_id, whale_address, delay_sec, raw_pnl_usdc, follower_net_pnl_usdc,
              retention_rate, max_drawdown, sharpe_ratio, trade_count, recommended_tier)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            runId,
            m.whaleAddress,
            m.delaySec,
            m.rawPnlUsdc.toFixed(6),
            m.followerNetPnlUsdc.toFixed(6),
            m.retentionRate,
            m.maxDrawdown,
            m.sharpeRatio,
            m.tradeCount,
            m.recommendedTier,
          ],
        );
        inserted.push(mapWhaleMetric(res.rows[0]!));
      }
      await client.query('COMMIT');
      return inserted;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listBacktestRuns(params: {
    limit: number;
    offset: number;
    status?: string;
  }): Promise<{ items: BacktestRunDto[]; total: number }> {
    const cond = params.status ? 'WHERE status = $3' : '';
    const args: unknown[] = [params.limit, params.offset];
    if (params.status) args.push(params.status);

    const [rowsRes, countRes] = await Promise.all([
      this.pool.query<BacktestRunRow>(
        `SELECT * FROM research.backtest_runs ${cond} ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
        args,
      ),
      this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM research.backtest_runs ${params.status ? 'WHERE status = $1' : ''}`,
        params.status ? [params.status] : [],
      ),
    ]);

    return {
      items: rowsRes.rows.map(mapBacktestRun),
      total: Number(countRes.rows[0]?.cnt ?? 0),
    };
  }

  async getBacktestRunDetail(id: string): Promise<{
    run: BacktestRunDto;
    metrics: WhaleBacktestMetricDto[];
    proposals: ResearchProposalDto[];
  } | null> {
    const runRes = await this.pool.query<BacktestRunRow>(
      'SELECT * FROM research.backtest_runs WHERE id = $1',
      [id],
    );
    const runRow = runRes.rows[0];
    if (!runRow) return null;

    const [metricsRes, proposalsRes] = await Promise.all([
      this.pool.query<WhaleBacktestMetricRow>(
        `SELECT * FROM research.whale_backtest_metrics
         WHERE run_id = $1
         ORDER BY
           CASE recommended_tier WHEN 'S' THEN 1 WHEN 'A' THEN 2 WHEN 'B' THEN 3 ELSE 4 END,
           delay_sec ASC,
           follower_net_pnl_usdc DESC`,
        [id],
      ),
      this.pool.query<ResearchProposalRow>(
        'SELECT * FROM research.research_proposals WHERE backtest_run_id = $1 ORDER BY created_at DESC',
        [id],
      ),
    ]);

    return {
      run: mapBacktestRun(runRow),
      metrics: metricsRes.rows.map(mapWhaleMetric),
      proposals: proposalsRes.rows.map(mapProposal),
    };
  }

  async getNextExperimentIndex(): Promise<number> {
    const res = await this.pool.query<{ max_idx: number | null }>(
      'SELECT MAX(experiment_index) AS max_idx FROM research.research_experiments',
    );
    return Number(res.rows[0]?.max_idx ?? 0) + 1;
  }

  async createExperiment(params: {
    hypothesis: string;
    experimentIndex: number;
    parameters: Record<string, unknown>;
    validationMetrics: Record<string, unknown>;
    overfitCheckPassed: boolean;
    leakageCheckPassed: boolean;
  }): Promise<ResearchExperimentDto> {
    const res = await this.pool.query<ResearchExperimentRow>(
      `INSERT INTO research.research_experiments
         (hypothesis, experiment_index, parameters, validation_metrics,
          overfit_check_passed, leakage_check_passed)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
       RETURNING *`,
      [
        params.hypothesis,
        params.experimentIndex,
        JSON.stringify(params.parameters),
        JSON.stringify(params.validationMetrics),
        params.overfitCheckPassed,
        params.leakageCheckPassed,
      ],
    );
    return mapExperiment(res.rows[0]!);
  }

  async listExperiments(params: {
    limit: number;
    offset: number;
  }): Promise<{ items: ResearchExperimentDto[]; total: number }> {
    const [rowsRes, countRes] = await Promise.all([
      this.pool.query<ResearchExperimentRow>(
        'SELECT * FROM research.research_experiments ORDER BY created_at DESC LIMIT $1 OFFSET $2',
        [params.limit, params.offset],
      ),
      this.pool.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM research.research_experiments',
      ),
    ]);
    return {
      items: rowsRes.rows.map(mapExperiment),
      total: Number(countRes.rows[0]?.cnt ?? 0),
    };
  }

  async createProposal(params: {
    title: string;
    proposalType: ProposalType;
    targetModelVersion: string;
    baselineModelVersion: string | null;
    backtestRunId: string | null;
    reportMarkdown: string;
    proposedConfig: Record<string, unknown>;
    metricsComparison: Record<string, unknown>;
    reviewerNotes: string | null;
  }): Promise<ResearchProposalDto> {
    const res = await this.pool.query<ResearchProposalRow>(
      `INSERT INTO research.research_proposals
         (title, proposal_type, status, target_model_version, baseline_model_version,
          backtest_run_id, report_markdown, proposed_config, metrics_comparison, reviewer_notes)
       VALUES ($1, $2, 'pending_review', $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)
       RETURNING *`,
      [
        params.title,
        params.proposalType,
        params.targetModelVersion,
        params.baselineModelVersion,
        params.backtestRunId,
        params.reportMarkdown,
        JSON.stringify(params.proposedConfig),
        JSON.stringify(params.metricsComparison),
        params.reviewerNotes,
      ],
    );
    return mapProposal(res.rows[0]!);
  }

  async listProposals(params: {
    limit: number;
    offset: number;
    status?: string;
  }): Promise<{ items: ResearchProposalDto[]; total: number }> {
    const cond = params.status ? 'WHERE status = $3' : '';
    const args: unknown[] = [params.limit, params.offset];
    if (params.status) args.push(params.status);

    const [rowsRes, countRes] = await Promise.all([
      this.pool.query<ResearchProposalRow>(
        `SELECT * FROM research.research_proposals ${cond} ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
        args,
      ),
      this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM research.research_proposals ${params.status ? 'WHERE status = $1' : ''}`,
        params.status ? [params.status] : [],
      ),
    ]);
    return {
      items: rowsRes.rows.map(mapProposal),
      total: Number(countRes.rows[0]?.cnt ?? 0),
    };
  }

  async getProposalById(id: string): Promise<ResearchProposalDto | null> {
    const res = await this.pool.query<ResearchProposalRow>(
      'SELECT * FROM research.research_proposals WHERE id = $1',
      [id],
    );
    return res.rows[0] ? mapProposal(res.rows[0]) : null;
  }

  async reviewProposal(params: {
    id: string;
    status: 'approved' | 'rejected';
    operator: string;
    comment?: string;
  }): Promise<ResearchProposalDto | null> {
    const res = await this.pool.query<ResearchProposalRow>(
      `UPDATE research.research_proposals
       SET status = $2,
           reviewed_by = $3,
           review_comment = $4,
           reviewed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [params.id, params.status, params.operator, params.comment ?? null],
    );
    return res.rows[0] ? mapProposal(res.rows[0]) : null;
  }

  async findTopHoldoutWhale(): Promise<{
    whaleAddress: `0x${string}`;
    runId: string;
    startTimeMs: number;
    endTimeMs: number;
  } | null> {
    const res = await this.pool.query<{
      whale_address: string;
      run_id: string;
      start_time_ms: string;
      end_time_ms: string;
    }>(
      `SELECT m.whale_address, m.run_id, r.start_time_ms, r.end_time_ms
       FROM research.whale_backtest_metrics m
       JOIN research.backtest_runs r ON r.id = m.run_id
       WHERE r.status = 'completed'
         AND m.delay_sec = 60
       ORDER BY
         CASE m.recommended_tier WHEN 'S' THEN 1 WHEN 'A' THEN 2 WHEN 'B' THEN 3 ELSE 4 END,
         m.follower_net_pnl_usdc DESC
       LIMIT 1`,
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      whaleAddress: row.whale_address as `0x${string}`,
      runId: row.run_id,
      startTimeMs: Number(row.start_time_ms),
      endTimeMs: Number(row.end_time_ms),
    };
  }

  async createTestnetReplayRun(params: {
    name: string;
    network: TestnetReplayRunDto['network'];
    whaleAddress: string;
  }): Promise<TestnetReplayRunDto> {
    const res = await this.pool.query<TestnetReplayRunRow>(
      `INSERT INTO research.testnet_replay_runs
         (name, network, whale_address, status)
       VALUES ($1, $2, $3, 'running')
       RETURNING *`,
      [params.name, params.network, params.whaleAddress],
    );
    return mapReplayRun(res.rows[0]!);
  }

  async completeTestnetReplayRun(params: {
    id: string;
    status: 'completed' | 'failed';
    totalSignals: number;
    matchedActions: number;
    reconciliationDiffUsdc: string | null;
    reportSummary: Record<string, unknown>;
  }): Promise<TestnetReplayRunDto> {
    const res = await this.pool.query<TestnetReplayRunRow>(
      `UPDATE research.testnet_replay_runs
       SET status = $2,
           total_signals = $3,
           matched_actions = $4,
           reconciliation_diff_usdc = $5,
           report_summary = $6::jsonb,
           completed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        params.id,
        params.status,
        params.totalSignals,
        params.matchedActions,
        params.reconciliationDiffUsdc,
        JSON.stringify(params.reportSummary),
      ],
    );
    return mapReplayRun(res.rows[0]!);
  }

  async listTestnetReplayRuns(params: {
    limit: number;
    offset: number;
  }): Promise<{ items: TestnetReplayRunDto[]; total: number }> {
    const [rowsRes, countRes] = await Promise.all([
      this.pool.query<TestnetReplayRunRow>(
        'SELECT * FROM research.testnet_replay_runs ORDER BY created_at DESC LIMIT $1 OFFSET $2',
        [params.limit, params.offset],
      ),
      this.pool.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM research.testnet_replay_runs',
      ),
    ]);
    return {
      items: rowsRes.rows.map(mapReplayRun),
      total: Number(countRes.rows[0]?.cnt ?? 0),
    };
  }
}
