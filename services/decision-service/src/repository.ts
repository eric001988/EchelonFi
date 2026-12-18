import type { Pool } from 'pg';
import type {
  DecisionLogDto,
  DecisionLogQuery,
  NetworkMode,
  RuleLayerResult,
  ShadowModelResult,
} from '@echelonfi/contracts';

interface DecisionRow {
  id: string;
  signal_id: string;
  network: NetworkMode;
  whale_address: string;
  coin: string;
  action: 'follow' | 'reduce' | 'skip';
  size_multiplier: number;
  risk_level: number;
  shadow_mode: boolean;
  degraded_to_rule_layer: boolean;
  reason: string;
  model_version: string;
  latency_ms: number;
  rule_layer_result: RuleLayerResult;
  shadow_model_result: ShadowModelResult | null;
  created_at: Date | string;
}

export interface InsertDecisionInput {
  signalId: string;
  network: NetworkMode;
  whaleAddress: string;
  coin: string;
  action: 'follow' | 'reduce' | 'skip';
  sizeMultiplier: number;
  riskLevel: number;
  shadowMode: boolean;
  degradedToRuleLayer: boolean;
  reason: string;
  modelVersion: string;
  latencyMs: number;
  ruleLayer: RuleLayerResult;
  shadowModel: ShadowModelResult | null;
}

function toDecisionLogDto(row: DecisionRow): DecisionLogDto {
  return {
    id: row.id,
    signalId: row.signal_id,
    whaleAddress: row.whale_address.toLowerCase() as `0x${string}`,
    coin: row.coin,
    action: row.action,
    sizeMultiplier: row.size_multiplier,
    riskLevel: row.risk_level,
    shadowMode: row.shadow_mode,
    degradedToRuleLayer: row.degraded_to_rule_layer,
    reason: row.reason,
    modelVersion: row.model_version,
    latencyMs: row.latency_ms,
    ruleLayer: row.rule_layer_result,
    shadowModel: row.shadow_model_result,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** 决策日志 PostgreSQL 数据访问层（仅操作 decision schema） */
export class DecisionRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /** 写入一条完整决策记录 */
  async insertDecision(input: InsertDecisionInput): Promise<{ id: string; createdAt: string }> {
    const res = await this.pool.query<{ id: string; created_at: Date | string }>(
      `INSERT INTO decision.decisions (
        signal_id, network, whale_address, coin, action, size_multiplier,
        risk_level, shadow_mode, degraded_to_rule_layer, reason, model_version,
        latency_ms, rule_layer_result, shadow_model_result
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb)
      RETURNING id, created_at`,
      [
        input.signalId,
        input.network,
        input.whaleAddress.toLowerCase(),
        input.coin.trim().toUpperCase(),
        input.action,
        input.sizeMultiplier,
        input.riskLevel,
        input.shadowMode,
        input.degradedToRuleLayer,
        input.reason,
        input.modelVersion,
        input.latencyMs,
        JSON.stringify(input.ruleLayer),
        input.shadowModel ? JSON.stringify(input.shadowModel) : null,
      ],
    );

    const row = res.rows[0]!;
    return {
      id: row.id,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  /** 分页查询决策日志 */
  async listDecisions(query: DecisionLogQuery): Promise<{
    items: DecisionLogDto[];
    total: number;
  }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.signalId) {
      params.push(query.signalId);
      conditions.push(`signal_id = $${params.length}`);
    }
    if (query.coin) {
      params.push(query.coin.trim().toUpperCase());
      conditions.push(`coin = $${params.length}`);
    }
    if (query.whaleAddress) {
      params.push(query.whaleAddress.toLowerCase());
      conditions.push(`whale_address = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.pool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM decision.decisions ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    params.push(query.limit, query.offset);
    const rowsRes = await this.pool.query<DecisionRow>(
      `SELECT * FROM decision.decisions ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return {
      items: rowsRes.rows.map(toDecisionLogDto),
      total,
    };
  }
}
