import type { Pool } from 'pg';
import type {
  DecisionLogDto,
  DecisionLogQuery,
  NetworkMode,
  RuleLayerResult,
  ShadowModelResult,
} from '@echelonfi/contracts';

/** 存放在 rule_layer_result jsonb 里的时点审计元数据（零表结构变更，向后兼容旧记录） */
interface DecisionAuditMeta {
  asOfMs?: number;
  signalTimeMs?: number | null;
  snapshotTime?: string | null;
  features?: Record<string, unknown> | null;
}

type StoredRuleLayer = RuleLayerResult & { _audit?: DecisionAuditMeta };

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
  rule_layer_result: StoredRuleLayer;
  shadow_model_result: ShadowModelResult | null;
  created_at: Date | string;
  dataset_decision_id?: string | null;
  assembler_version?: string | null;
  matched_skill_ids?: string[] | null;
  decision_basis?: string | null;
}

export interface InsertDecisionInput {
  /** 可选指定 UUID 主键（便于与 ClickHouse echelonfi.model_decisions.decision_id 严格一致） */
  id?: string;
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
  asOfMs?: number;
  signalTimeMs?: number | null;
  snapshotTime?: string | null;
  features?: Record<string, unknown> | null;
  /** V2 可选血缘列（对齐 002_data_center_and_research_v2.sql） */
  datasetDecisionId?: string | null;
  assemblerVersion?: string | null;
  matchedSkillIds?: string[];
  decisionBasis?: string | null;
}

function toDecisionLogDto(row: DecisionRow): DecisionLogDto {
  const { _audit, ...pureRuleLayer } = row.rule_layer_result;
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
    ruleLayer: pureRuleLayer,
    shadowModel: row.shadow_model_result,
    createdAt: new Date(row.created_at).toISOString(),
    asOfMs: _audit?.asOfMs ?? null,
    signalTimeMs: _audit?.signalTimeMs ?? null,
    snapshotTime: _audit?.snapshotTime ?? null,
    features: _audit?.features ?? null,
    ...(row.dataset_decision_id !== undefined
      ? { datasetDecisionId: row.dataset_decision_id }
      : {}),
    ...(row.assembler_version !== undefined ? { assemblerVersion: row.assembler_version } : {}),
    ...(row.matched_skill_ids !== undefined && row.matched_skill_ids !== null
      ? { matchedSkillIds: row.matched_skill_ids }
      : {}),
    ...(row.decision_basis !== undefined ? { decisionBasis: row.decision_basis } : {}),
  };
}

/** 决策日志 PostgreSQL 数据访问层（仅操作 decision schema，向后兼容 V1 记录与 V2 血缘列） */
export class DecisionRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /** 写入一条完整决策记录（V1 路径零破坏；V2 路径同步写入 4 个血缘列） */
  async insertDecision(input: InsertDecisionInput): Promise<{ id: string; createdAt: string }> {
    const storedRuleLayer: StoredRuleLayer =
      input.asOfMs !== undefined ||
      input.signalTimeMs !== undefined ||
      input.snapshotTime !== undefined ||
      input.features !== undefined
        ? {
            ...input.ruleLayer,
            _audit: {
              asOfMs: input.asOfMs,
              signalTimeMs: input.signalTimeMs ?? null,
              snapshotTime: input.snapshotTime ?? null,
              features: input.features ?? null,
            },
          }
        : input.ruleLayer;

    const hasV2Lineage =
      input.id !== undefined ||
      input.datasetDecisionId !== undefined ||
      input.assemblerVersion !== undefined ||
      input.matchedSkillIds !== undefined ||
      input.decisionBasis !== undefined;

    if (!hasV2Lineage) {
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
          JSON.stringify(storedRuleLayer),
          input.shadowModel ? JSON.stringify(input.shadowModel) : null,
        ],
      );

      const row = res.rows[0]!;
      return {
        id: row.id,
        createdAt: new Date(row.created_at).toISOString(),
      };
    }

    const res = await this.pool.query<{ id: string; created_at: Date | string }>(
      input.id
        ? `INSERT INTO decision.decisions (
            id, signal_id, network, whale_address, coin, action, size_multiplier,
            risk_level, shadow_mode, degraded_to_rule_layer, reason, model_version,
            latency_ms, rule_layer_result, shadow_model_result,
            dataset_decision_id, assembler_version, matched_skill_ids, decision_basis
          ) VALUES (
            $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb,
            $16, $17, $18::text[], $19
          )
          RETURNING id, created_at`
        : `INSERT INTO decision.decisions (
            signal_id, network, whale_address, coin, action, size_multiplier,
            risk_level, shadow_mode, degraded_to_rule_layer, reason, model_version,
            latency_ms, rule_layer_result, shadow_model_result,
            dataset_decision_id, assembler_version, matched_skill_ids, decision_basis
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb,
            $15, $16, $17::text[], $18
          )
          RETURNING id, created_at`,
      [
        ...(input.id ? [input.id] : []),
        input.signalId,
        input.network,
        input.whaleAddress.toLowerCase(),
        input.coin.trim(),
        input.action,
        input.sizeMultiplier,
        input.riskLevel,
        input.shadowMode,
        input.degradedToRuleLayer,
        input.reason,
        input.modelVersion,
        input.latencyMs,
        JSON.stringify(storedRuleLayer),
        input.shadowModel ? JSON.stringify(input.shadowModel) : null,
        input.datasetDecisionId ?? input.id ?? null,
        input.assemblerVersion ?? null,
        input.matchedSkillIds ?? [],
        input.decisionBasis ?? 'model',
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
