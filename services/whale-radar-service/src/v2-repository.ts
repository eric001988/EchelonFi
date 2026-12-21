import type { Pool } from 'pg';
import type {
  AntiCheatStatus,
  CandidateBackfillStatus,
  KoiCandidateDto,
  KoiCandidateListQuery,
  KoiFilterRulesetDto,
  KoiRulesetStatus,
  KoiStyleTag,
  NetworkMode,
  RulesetPromotionGateResult,
  WhaleTier,
} from '@echelonfi/contracts';
import { AppError } from '@echelonfi/service-kit';
import type { CoinLiquidityInfo, KoiV2EvaluationResult } from './v2-engine.js';
import {
  BASELINE_V2_RULESET_VERSION,
  buildRulesetConfigFromJson,
  DEFAULT_KOI_RULESET_V2_BASELINE,
  type KoiFilterRulesetConfig,
} from './v2-ruleset.js';
import {
  classifyKoiRiskProfile,
  DEFAULT_ACTIVITY_RULES,
  evaluateWhaleActivity,
  type FreqLabel,
  type WhaleActivityRules,
} from './profile-analyzer.js';

interface FilterRulesetRow {
  ruleset_version: string;
  name: string;
  description: string;
  status: KoiRulesetStatus;
  pre_filter_config: Record<string, unknown>;
  anti_cheat_thresholds: Record<string, unknown>;
  copyability_weights: Record<string, unknown>;
  style_classifier_config: Record<string, unknown>;
  oos_validation_summary: Record<string, unknown> | null;
  parent_version: string | null;
  created_by_round_id: string | null;
  activated_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface TraderCandidateRow {
  network: NetworkMode;
  address: string;
  discovery_source: 'trades_slice_funnel' | 'manual' | 'legacy_migration';
  first_seen_ms: string | number;
  last_seen_ms: string | number;
  priority_score: number;
  backfill_status: CandidateBackfillStatus;
  fills_count_90d: number;
  fills_truncated: boolean;
  anti_cheat_status: AntiCheatStatus;
  anti_cheat_reasons: unknown;
  copyability_score: number | null;
  net_copy_expectancy_15s_raw_bps: number | null;
  net_copy_expectancy_15s_all_in_bps: number | null;
  net_copy_expectancy_30s_raw_bps: number | null;
  net_copy_expectancy_30s_all_in_bps: number | null;
  style_tag: KoiStyleTag | null;
  ruleset_version: string | null;
  metrics_snapshot: Record<string, unknown> | null;
  last_evaluated_at: Date | string | null;
  updated_at: Date | string;
}

export interface BackfilledCandidateTarget {
  address: `0x${string}`;
  discoverySource: 'trades_slice_funnel' | 'manual' | 'legacy_migration';
  fillsTruncated: boolean;
  fillsCount90d: number;
}

export type CandidateSelectionMode = 'priority' | 'pending_first' | 'stale_refresh';

export interface RescoreQueueStats {
  totalBackfilled: number;
  pendingCount: number;
  evaluatedCount: number;
  passedCount: number;
  staleCount: number;
}

export interface CreateRulesetInput {
  rulesetVersion: string;
  name: string;
  description: string;
  status?: KoiRulesetStatus;
  preFilterConfig?: Record<string, unknown>;
  antiCheatThresholds?: Record<string, unknown>;
  copyabilityWeights?: Record<string, unknown>;
  styleClassifierConfig?: Record<string, unknown>;
  parentVersion?: string | null;
  createdByRoundId?: string | null;
}

function classifyFreqLabel(opsPerDay: number): FreqLabel {
  if (opsPerDay < 1) return '超低频波段';
  if (opsPerDay <= 5) return '低频波段';
  if (opsPerDay <= 20) return '中频日内';
  return '高频交易';
}

function toStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string');
}

function readNum(obj: Record<string, unknown> | null | undefined, key: string): number | null {
  if (!obj) return null;
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function toRulesetDto(row: FilterRulesetRow): KoiFilterRulesetDto {
  return {
    rulesetVersion: row.ruleset_version,
    name: row.name,
    description: row.description,
    status: row.status,
    preFilterConfig: row.pre_filter_config ?? {},
    antiCheatThresholds: row.anti_cheat_thresholds ?? {},
    copyabilityWeights: row.copyability_weights ?? {},
    styleClassifierConfig: row.style_classifier_config ?? {},
    oosValidationSummary: row.oos_validation_summary ?? null,
    parentVersion: row.parent_version,
    createdByRoundId: row.created_by_round_id,
    activatedAt: row.activated_at ? new Date(row.activated_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toCandidateDto(row: TraderCandidateRow): KoiCandidateDto {
  const snap = row.metrics_snapshot ?? {};
  const v2 = (snap.v2 && typeof snap.v2 === 'object' ? snap.v2 : snap) as Record<string, unknown>;
  const tierRaw = v2.tier;
  const tier: WhaleTier | null =
    tierRaw === 'S' || tierRaw === 'A' || tierRaw === 'B' || tierRaw === 'eliminated'
      ? tierRaw
      : null;

  const softWarnings = toStringArray(v2.softWarnings);
  const mtmMaxDrawdown = readNum(v2, 'mtmMaxDrawdown');
  const equityGuardObj =
    v2.equityGuard && typeof v2.equityGuard === 'object'
      ? (v2.equityGuard as Record<string, unknown>)
      : null;
  const maxPosLev = readNum(equityGuardObj, 'maxPositionLeverage');
  const avgLeverage = readNum(v2, 'estimatedAvgLeverage') ?? (maxPosLev !== null && maxPosLev > 0 ? maxPosLev : null);
  const risk = classifyKoiRiskProfile({
    avgLeverage,
    mtmMaxDrawdown,
    tradesPerDay: readNum(v2, 'opsPerDay'),
    styleTag: row.style_tag,
    softWarnings,
  });

  return {
    network: row.network,
    address: row.address.toLowerCase() as `0x${string}`,
    discoverySource: row.discovery_source,
    firstSeenMs: Number(row.first_seen_ms),
    lastSeenMs: Number(row.last_seen_ms),
    priorityScore: Number(row.priority_score ?? 0),
    backfillStatus: row.backfill_status,
    fillsCount90d: Number(row.fills_count_90d ?? 0),
    fillsTruncated: Boolean(row.fills_truncated),
    antiCheatStatus: row.anti_cheat_status,
    rejectReasons: toStringArray(row.anti_cheat_reasons),
    softWarnings,
    tier,
    copyabilityScore: row.copyability_score,
    netCopyExpectancy15sRawBps: row.net_copy_expectancy_15s_raw_bps,
    netCopyExpectancy15sAllInBps: row.net_copy_expectancy_15s_all_in_bps,
    netCopyExpectancy30sRawBps: row.net_copy_expectancy_30s_raw_bps,
    netCopyExpectancy30sAllInBps: row.net_copy_expectancy_30s_all_in_bps,
    completeRoundTrips: readNum(v2, 'completeRoundTrips'),
    mtmMaxDrawdown,
    candleCoverageRatio: readNum(v2, 'candleCoverageRatio'),
    styleTag: row.style_tag,
    riskProfile: risk.riskProfile,
    riskProfileReason: risk.riskProfileReason,
    rulesetVersion: row.ruleset_version,
    metricsSnapshot: snap,
    lastEvaluatedAt: row.last_evaluated_at ? new Date(row.last_evaluated_at).toISOString() : null,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** 锦鲤雷达 V2 PostgreSQL 数据访问层（读写 radar.filter_rulesets / trader_candidates / whales + 只读 data_center.slice_universe_coins） */
export class KoiRadarV2Repository {
  private readonly pool: Pool;
  private readonly activityRules: WhaleActivityRules;

  constructor(pool: Pool, activityRules: WhaleActivityRules = DEFAULT_ACTIVITY_RULES) {
    this.pool = pool;
    this.activityRules = activityRules;
  }

  /** 幂等初始化默认基线规则集 v2.0.0-baseline，返回当前生效版本 */
  async ensureBaselineRuleset(): Promise<KoiFilterRulesetConfig> {
    const activeRes = await this.pool.query<FilterRulesetRow>(
      `SELECT * FROM radar.filter_rulesets WHERE status = 'active' ORDER BY activated_at DESC NULLS LAST, created_at DESC LIMIT 1`,
    );
    if (activeRes.rows[0]) {
      return this.rowToConfig(activeRes.rows[0]);
    }

    const base = DEFAULT_KOI_RULESET_V2_BASELINE;
    const inserted = await this.pool.query<FilterRulesetRow>(
      `INSERT INTO radar.filter_rulesets (
        ruleset_version, name, description, status,
        pre_filter_config, anti_cheat_thresholds, copyability_weights, style_classifier_config,
        activated_at, updated_at
      ) VALUES ($1, $2, $3, 'active', $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, NOW(), NOW())
      ON CONFLICT (ruleset_version) DO UPDATE SET
        status = CASE WHEN radar.filter_rulesets.status = 'draft' THEN 'active' ELSE radar.filter_rulesets.status END,
        activated_at = COALESCE(radar.filter_rulesets.activated_at, NOW()),
        updated_at = NOW()
      RETURNING *`,
      [
        base.rulesetVersion,
        base.name,
        base.description,
        JSON.stringify(base.preFilter),
        JSON.stringify(base.antiCheat),
        JSON.stringify(base.copyability),
        JSON.stringify(base.styleClassifier),
      ],
    );
    return this.rowToConfig(inserted.rows[0]!);
  }

  private rowToConfig(row: FilterRulesetRow): KoiFilterRulesetConfig {
    return buildRulesetConfigFromJson({
      rulesetVersion: row.ruleset_version,
      name: row.name,
      description: row.description,
      preFilterConfig: row.pre_filter_config,
      antiCheatThresholds: row.anti_cheat_thresholds,
      copyabilityWeights: row.copyability_weights,
      styleClassifierConfig: row.style_classifier_config,
    });
  }

  /** 读取指定版本的规则集配置（缺省取当前 active 规则集） */
  async getRulesetConfig(version?: string): Promise<KoiFilterRulesetConfig> {
    if (!version) {
      return this.ensureBaselineRuleset();
    }
    const res = await this.pool.query<FilterRulesetRow>(
      `SELECT * FROM radar.filter_rulesets WHERE ruleset_version = $1`,
      [version],
    );
    if (!res.rows[0]) {
      if (version === BASELINE_V2_RULESET_VERSION) {
        return this.ensureBaselineRuleset();
      }
      throw new AppError('NOT_FOUND', `未找到筛选规则集版本: ${version}`, 404);
    }
    return this.rowToConfig(res.rows[0]);
  }

  /** 查询全部版本化规则集 */
  async listRulesets(): Promise<{
    items: KoiFilterRulesetDto[];
    activeVersion: string | null;
  }> {
    const res = await this.pool.query<FilterRulesetRow>(
      `SELECT * FROM radar.filter_rulesets ORDER BY created_at DESC`,
    );
    const items = res.rows.map(toRulesetDto);
    const activeVersion = items.find((i) => i.status === 'active')?.rulesetVersion ?? null;
    return { items, activeVersion };
  }

  /** 创建或更新规则集（将局部覆盖自动与基线参数合并，确保全量可复现） */
  async upsertRuleset(input: CreateRulesetInput): Promise<KoiFilterRulesetDto> {
    const merged = buildRulesetConfigFromJson({
      rulesetVersion: input.rulesetVersion,
      name: input.name,
      description: input.description,
      preFilterConfig: input.preFilterConfig,
      antiCheatThresholds: input.antiCheatThresholds,
      copyabilityWeights: input.copyabilityWeights,
      styleClassifierConfig: input.styleClassifierConfig,
    });
    const status: KoiRulesetStatus = input.status ?? 'draft';

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (status === 'active') {
        await client.query(
          `UPDATE radar.filter_rulesets
           SET status = 'archived', updated_at = NOW()
           WHERE status = 'active' AND ruleset_version <> $1`,
          [merged.rulesetVersion],
        );
      }
      const res = await client.query<FilterRulesetRow>(
        `INSERT INTO radar.filter_rulesets (
          ruleset_version, name, description, status,
          pre_filter_config, anti_cheat_thresholds, copyability_weights, style_classifier_config,
          parent_version, created_by_round_id, activated_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11, NOW())
        ON CONFLICT (ruleset_version) DO UPDATE SET
          name = EXCLUDED.name,
          description = EXCLUDED.description,
          status = EXCLUDED.status,
          pre_filter_config = EXCLUDED.pre_filter_config,
          anti_cheat_thresholds = EXCLUDED.anti_cheat_thresholds,
          copyability_weights = EXCLUDED.copyability_weights,
          style_classifier_config = EXCLUDED.style_classifier_config,
          parent_version = COALESCE(EXCLUDED.parent_version, radar.filter_rulesets.parent_version),
          created_by_round_id = COALESCE(EXCLUDED.created_by_round_id, radar.filter_rulesets.created_by_round_id),
          activated_at = COALESCE(EXCLUDED.activated_at, radar.filter_rulesets.activated_at),
          updated_at = NOW()
        RETURNING *`,
        [
          merged.rulesetVersion,
          merged.name,
          merged.description,
          status,
          JSON.stringify(merged.preFilter),
          JSON.stringify(merged.antiCheat),
          JSON.stringify(merged.copyability),
          JSON.stringify(merged.styleClassifier),
          input.parentVersion ?? null,
          input.createdByRoundId ?? null,
          status === 'active' ? new Date() : null,
        ],
      );
      await client.query('COMMIT');
      return toRulesetDto(res.rows[0]!);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** 持久化 Promotion Gate 晋级检验结果（达标写入 validation + pending_approval；不达标归档 archived + rejected） */
  async savePromotionGateResult(
    rulesetVersion: string,
    gateResult: RulesetPromotionGateResult,
    oosContext: Record<string, unknown>,
  ): Promise<KoiFilterRulesetDto> {
    const summaryPayload = {
      ...oosContext,
      promotionDecision: gateResult.decision,
      approvedForSubmission: gateResult.approvedForSubmission,
      promotionChecks: gateResult.checks,
      promotionReasons: gateResult.reasons,
      promotionSummary: gateResult.summary,
      evaluatedAt: gateResult.evaluatedAt,
    };

    const res = await this.pool.query<FilterRulesetRow>(
      `UPDATE radar.filter_rulesets
       SET status = CASE WHEN status = 'active' THEN status ELSE $2 END,
           oos_validation_summary = $3::jsonb,
           updated_at = NOW()
       WHERE ruleset_version = $1
       RETURNING *`,
      [rulesetVersion, gateResult.targetDbStatus, JSON.stringify(summaryPayload)],
    );
    if (!res.rows[0]) {
      throw new AppError('NOT_FOUND', `未找到待晋级检验的规则集版本: ${rulesetVersion}`, 404);
    }
    return toRulesetDto(res.rows[0]);
  }

  /** 加载全量活跃币种流动性分档映射（来自 data_center.slice_universe_coins） */
  async loadCoinLiquidityMap(network: NetworkMode): Promise<Record<string, CoinLiquidityInfo>> {
    const res = await this.pool.query<{
      coin: string;
      asset_class: string;
      market_type: string;
      day_ntl_vlm: number | null;
      day_ntl_vlm_usd: string | null;
    }>(
      `SELECT coin, asset_class, market_type, day_ntl_vlm, day_ntl_vlm_usd::text AS day_ntl_vlm_usd
       FROM data_center.slice_universe_coins
       WHERE network = $1`,
      [network],
    );
    const out: Record<string, CoinLiquidityInfo> = {};
    for (const r of res.rows) {
      const vlm =
        r.day_ntl_vlm !== null && Number.isFinite(r.day_ntl_vlm)
          ? r.day_ntl_vlm
          : Number(r.day_ntl_vlm_usd ?? 0);
      out[r.coin] = {
        coin: r.coin,
        assetClass: r.asset_class,
        marketType: r.market_type,
        dayNtlVlmUsd: Number.isFinite(vlm) ? vlm : 0,
      };
    }
    return out;
  }

  /** 读取待评估的已回溯候选地址列表（支持定向地址、优先未结算队列与过期滚动刷新） */
  async listBackfilledCandidates(
    network: NetworkMode,
    options?: {
      addresses?: string[];
      limit?: number;
      selectionMode?: CandidateSelectionMode;
      staleAfterHours?: number;
    },
  ): Promise<BackfilledCandidateTarget[]> {
    if (options?.addresses && options.addresses.length > 0) {
      const normalized = Array.from(
        new Set(options.addresses.map((a) => a.trim().toLowerCase())),
      );
      const res = await this.pool.query<{
        address: string;
        discovery_source: 'trades_slice_funnel' | 'manual' | 'legacy_migration';
        fills_truncated: boolean;
        fills_count_90d: number;
      }>(
        `SELECT address, discovery_source, fills_truncated, fills_count_90d
         FROM radar.trader_candidates
         WHERE network = $1 AND address = ANY($2::text[])`,
        [network, normalized],
      );
      const found = new Map(res.rows.map((r) => [r.address.toLowerCase(), r]));
      return normalized.map((addr) => {
        const r = found.get(addr);
        return {
          address: addr as `0x${string}`,
          discoverySource: r?.discovery_source ?? 'manual',
          fillsTruncated: Boolean(r?.fills_truncated),
          fillsCount90d: Number(r?.fills_count_90d ?? 0),
        };
      });
    }

    const limit = Math.max(1, Math.min(1000, options?.limit ?? 200));
    const mode = options?.selectionMode ?? 'priority';
    let sql: string;
    let params: unknown[];

    if (mode === 'pending_first') {
      sql = `SELECT address, discovery_source, fills_truncated, fills_count_90d
             FROM radar.trader_candidates
             WHERE network = $1 AND backfill_status = 'backfilled' AND anti_cheat_status = 'pending'
             ORDER BY priority_score DESC, updated_at ASC, address ASC
             LIMIT $2`;
      params = [network, limit];
    } else if (mode === 'stale_refresh') {
      const staleHours = Math.max(0.5, options?.staleAfterHours ?? 6);
      sql = `SELECT address, discovery_source, fills_truncated, fills_count_90d
             FROM radar.trader_candidates
             WHERE network = $1
               AND backfill_status = 'backfilled'
               AND (last_evaluated_at IS NULL OR last_evaluated_at < NOW() - ($2::double precision * INTERVAL '1 hour'))
             ORDER BY (anti_cheat_status = 'passed') DESC, last_evaluated_at ASC NULLS FIRST, priority_score DESC
             LIMIT $3`;
      params = [network, staleHours, limit];
    } else {
      sql = `SELECT address, discovery_source, fills_truncated, fills_count_90d
             FROM radar.trader_candidates
             WHERE network = $1 AND backfill_status = 'backfilled'
             ORDER BY priority_score DESC, address ASC
             LIMIT $2`;
      params = [network, limit];
    }

    const res = await this.pool.query<{
      address: string;
      discovery_source: 'trades_slice_funnel' | 'manual' | 'legacy_migration';
      fills_truncated: boolean;
      fills_count_90d: number;
    }>(sql, params);
    return res.rows.map((r) => ({
      address: r.address.toLowerCase() as `0x${string}`,
      discoverySource: r.discovery_source,
      fillsTruncated: Boolean(r.fills_truncated),
      fillsCount90d: Number(r.fills_count_90d ?? 0),
    }));
  }

  /** 统计已深度回溯候选队列的结算进度 */
  async getRescoreQueueStats(
    network: NetworkMode,
    staleAfterHours = 6,
  ): Promise<RescoreQueueStats> {
    const staleHours = Math.max(0.5, staleAfterHours);
    const res = await this.pool.query<{
      total_backfilled: string;
      pending_count: string;
      evaluated_count: string;
      passed_count: string;
      stale_count: string;
    }>(
      `SELECT
         COUNT(*)::text AS total_backfilled,
         COUNT(*) FILTER (WHERE anti_cheat_status = 'pending')::text AS pending_count,
         COUNT(*) FILTER (WHERE anti_cheat_status <> 'pending')::text AS evaluated_count,
         COUNT(*) FILTER (WHERE anti_cheat_status = 'passed')::text AS passed_count,
         COUNT(*) FILTER (
           WHERE last_evaluated_at IS NULL
              OR last_evaluated_at < NOW() - ($2::double precision * INTERVAL '1 hour')
         )::text AS stale_count
       FROM radar.trader_candidates
       WHERE network = $1 AND backfill_status = 'backfilled'`,
      [network, staleHours],
    );
    const row = res.rows[0];
    return {
      totalBackfilled: Number(row?.total_backfilled ?? 0),
      pendingCount: Number(row?.pending_count ?? 0),
      evaluatedCount: Number(row?.evaluated_count ?? 0),
      passedCount: Number(row?.passed_count ?? 0),
      staleCount: Number(row?.stale_count ?? 0),
    };
  }

  /** 将已在数据中心漏斗预筛/L2剪枝淘汰的旧排行榜 legacy_unchecked 账号同步标为 eliminated（跳过 whitelisted/demoted） */
  async syncPreFilteredLegacyWhales(network: NetworkMode): Promise<number> {
    const res = await this.pool.query(
      `UPDATE radar.whales w
       SET status = 'eliminated',
           tier = 'eliminated',
           anti_cheat_status = 'rejected_mm',
           demotion_reason = '数据中心漏斗预筛淘汰 (' || c.backfill_status || ')',
           updated_at = NOW()
       FROM radar.trader_candidates c
       WHERE c.network = $1
         AND lower(c.address) = lower(w.address)
         AND w.anti_cheat_status = 'legacy_unchecked'
         AND w.status NOT IN ('whitelisted', 'demoted')
         AND c.backfill_status IN ('excluded_pre_filter', 'l2_pruned')`,
      [network],
    );
    return res.rowCount ?? 0;
  }

  /** 分页查询 V2 候选池（附带全池反作弊状态计数） */
  async listCandidates(query: KoiCandidateListQuery): Promise<{
    items: KoiCandidateDto[];
    total: number;
    statusBreakdown: Record<string, number>;
  }> {
    const network: NetworkMode = query.network ?? 'mainnet';
    const conditions: string[] = ['network = $1'];
    const params: unknown[] = [network];

    if (query.backfillStatus) {
      params.push(query.backfillStatus);
      conditions.push(`backfill_status = $${params.length}`);
    }
    if (query.onlyPassed) {
      conditions.push(`anti_cheat_status = 'passed'`);
    } else if (query.antiCheatStatus) {
      params.push(query.antiCheatStatus);
      conditions.push(`anti_cheat_status = $${params.length}`);
    }
    if (query.styleTag) {
      params.push(query.styleTag);
      conditions.push(`style_tag = $${params.length}`);
    }
    if (query.tier) {
      params.push(query.tier);
      conditions.push(`metrics_snapshot->'v2'->>'tier' = $${params.length}`);
    }
    if (query.minScore !== undefined) {
      params.push(query.minScore);
      conditions.push(`COALESCE(copyability_score, 0) >= $${params.length}`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const [countRes, breakdownRes] = await Promise.all([
      this.pool.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM radar.trader_candidates ${whereClause}`,
        params,
      ),
      this.pool.query<{ anti_cheat_status: string; cnt: string }>(
        `SELECT anti_cheat_status, COUNT(*)::text AS cnt
         FROM radar.trader_candidates
         WHERE network = $1 AND backfill_status = 'backfilled'
         GROUP BY anti_cheat_status`,
        [network],
      ),
    ]);

    const listParams = [...params, query.limit, query.offset];
    const rowsRes = await this.pool.query<TraderCandidateRow>(
      `SELECT *
       FROM radar.trader_candidates
       ${whereClause}
       ORDER BY (anti_cheat_status = 'passed') DESC,
                COALESCE(copyability_score, -1) DESC,
                COALESCE(net_copy_expectancy_15s_all_in_bps, -9999) DESC,
                priority_score DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    const statusBreakdown: Record<string, number> = {};
    for (const r of breakdownRes.rows) {
      statusBreakdown[r.anti_cheat_status] = Number(r.cnt);
    }

    return {
      items: rowsRes.rows.map(toCandidateDto),
      total: Number(countRes.rows[0]?.total ?? 0),
      statusBreakdown,
    };
  }

  /** 将 V2 评分与反作弊结果批量落盘 PG radar.trader_candidates（保留既有 l1/l2/legacy 元数据） */
  async saveCandidateEvaluations(
    network: NetworkMode,
    results: readonly KoiV2EvaluationResult[],
  ): Promise<number> {
    if (results.length === 0) return 0;
    const client = await this.pool.connect();
    let updated = 0;
    try {
      await client.query('BEGIN');
      for (const r of results) {
        const v2Snapshot = {
          v2: {
            evaluatedAtMs: r.asOfMs,
            windowDays: r.windowDays,
            rulesetVersion: r.rulesetVersion,
            snapshotCoverageMode: r.snapshotCoverageMode,
            tier: r.tier,
            antiCheatStatus: r.antiCheatStatus,
            rejectReasons: r.rejectReasons,
            softWarnings: r.softWarnings,
            tierRejectReasons: r.tierRejectReasons,
            copyabilityScore: r.copyabilityScore,
            scoreBreakdown: r.scoreBreakdown,
            styleTag: r.styleTag,
            styleDiagnostics: r.styleDiagnostics,
            completeRoundTrips: r.completeRoundTrips,
            openRoundTrips: r.openRoundTrips,
            preExistingRoundTrips: r.preExistingRoundTrips,
            totalPerpFills: r.totalPerpFills,
            rtWinRate: r.rtWinRate,
            realizedProfitFactor: r.realizedProfitFactor,
            payoffRatio: r.payoffRatio,
            realizedPnlUsdc: r.realizedPnlUsdc,
            netFundingUsdc: r.netFundingUsdc,
            fundingDominanceShare: r.fundingDominanceShare,
            opsPerDay: r.opsPerDay,
            recentOps7d: r.recentOps7d,
            activeDays: r.activeDays,
            lastFillTimeMs: r.lastFillTimeMs,
            medianHoldMinutes: r.medianHoldMinutes,
            rebateRatio: r.rebateRatio,
            makerNotionalRatio: r.makerNotionalRatio,
            top1ProfitShare: r.top1ProfitShare,
            exTop1NetCopyPnlRawUsdc: r.exTop1NetCopyPnlRawUsdc,
            exTop1NetCopyPnlAllInUsdc: r.exTop1NetCopyPnlAllInUsdc,
            candleCoverageRatio: r.candleCoverageRatio,
            copyPfRaw15s: r.copyPfRaw15s,
            copyPfAllIn15s: r.copyPfAllIn15s,
            retentionRaw30s: r.retentionRaw30s,
            retentionAllIn30s: r.retentionAllIn30s,
            avgGrossEqBps: r.avgGrossEqBps,
            avgGrossNtlBps: r.avgGrossNtlBps,
            weightedBaseFrictionRawBps: r.weightedBaseFrictionRawBps,
            weightedBaseFrictionAllInBps: r.weightedBaseFrictionAllInBps,
            b5DynamicFloorBps: r.b5DynamicFloorBps,
            mtmMaxDrawdown: r.mtmMaxDrawdown,
            fillImpliedMtmMdd: r.fillImpliedMtmMdd,
            twrMaxDrawdown: r.twrMaxDrawdown,
            medianRtMaePct: r.medianRtMaePct,
            totalAdds: r.totalAdds,
            martingaleAdds: r.martingaleAdds,
            martingaleAddRatio: r.martingaleAddRatio,
            deepEscalationRtRatio: r.deepEscalationRtRatio,
            selfLiqFillCount: r.selfLiqFillCount,
            selfLiqLedgerCount: r.selfLiqLedgerCount,
            selfLiquidationCount: r.selfLiquidationCount,
            equityGuard: r.equityGuard,
          },
        };

        const res = await client.query(
          `UPDATE radar.trader_candidates
           SET anti_cheat_status = $3,
               anti_cheat_reasons = $4::jsonb,
               copyability_score = $5,
               net_copy_expectancy_15s_raw_bps = $6,
               net_copy_expectancy_15s_all_in_bps = $7,
               net_copy_expectancy_30s_raw_bps = $8,
               net_copy_expectancy_30s_all_in_bps = $9,
               style_tag = $10,
               ruleset_version = $11,
               metrics_snapshot = COALESCE(metrics_snapshot, '{}'::jsonb) || $12::jsonb,
               last_evaluated_at = NOW(),
               updated_at = NOW()
           WHERE network = $1 AND address = $2`,
          [
            network,
            r.address.toLowerCase(),
            r.antiCheatStatus,
            JSON.stringify(r.rejectReasons),
            r.copyabilityScore,
            r.netCopyExpectancy15sRawBps,
            r.netCopyExpectancy15sAllInBps,
            r.netCopyExpectancy30sRawBps,
            r.netCopyExpectancy30sAllInBps,
            r.styleTag,
            r.rulesetVersion,
            JSON.stringify(v2Snapshot),
          ],
        );
        updated += res.rowCount ?? 0;
      }
      await client.query('COMMIT');
      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * 同步投影优质 S/A/B 级锦鲤至 radar.whales（并更新库内已存在的被淘汰锚点样本的 V2 反作弊元数据）：
   * - 严格保持与既有前端/下游 API（GET /v1/whales）100% 向后兼容；
   * - 保留既有活跃度字段（lastTradeTimeMs / recentTrades7d / closedTradeCount / tradesPerDay / freqLabel / isActive）；
   * - 不删除历史对照样本，不覆盖人工 demoted / whitelisted 状态。
   */
  async projectEvaluationsToWhales(
    results: readonly KoiV2EvaluationResult[],
    discoverySourceByAddr: ReadonlyMap<string, 'trades_slice_funnel' | 'manual' | 'legacy_migration'>,
    baselineModelVersion: string,
  ): Promise<{ upsertedQualifiedCount: number; updatedExistingRejectedCount: number }> {
    if (results.length === 0) {
      return { upsertedQualifiedCount: 0, updatedExistingRejectedCount: 0 };
    }
    const client = await this.pool.connect();
    let upsertedQualifiedCount = 0;
    let updatedExistingRejectedCount = 0;

    try {
      await client.query('BEGIN');
      for (const r of results) {
        const addr = r.address.toLowerCase();
        const activity = evaluateWhaleActivity(
          {
            profiled: true,
            lastTradeTimeMs: r.lastFillTimeMs,
            closedTradeCount: r.completeRoundTrips,
            tradesPerDay: r.opsPerDay,
            recentTrades7d: r.recentOps7d,
          },
          this.activityRules,
          r.asOfMs,
        );
        const noLossSample =
          r.completeRoundTrips > 0 &&
          r.realizedProfitFactor !== null &&
          r.realizedProfitFactor >= 99;
        const risk = classifyKoiRiskProfile({
          avgLeverage: r.estimatedAvgLeverage,
          mtmMaxDrawdown: r.mtmMaxDrawdown,
          tradesPerDay: r.opsPerDay,
          styleTag: r.styleTag,
          softWarnings: r.softWarnings,
        });

        const metricsPatch = {
          tradesPerDay: r.opsPerDay,
          freqLabel: classifyFreqLabel(r.opsPerDay),
          profitFactor: noLossSample ? null : r.realizedProfitFactor,
          payoffRatio: noLossSample ? null : r.payoffRatio,
          noLossSample,
          riskProfile: risk.riskProfile,
          riskProfileReason: risk.riskProfileReason,
          closedTradeCount: r.completeRoundTrips,
          completeRoundTrips: r.completeRoundTrips,
          sampleFillCount: r.totalPerpFills,
          lastTradeTimeMs: r.lastFillTimeMs,
          recentTrades7d: r.recentOps7d,
          isActive: activity.isActive,
          inactiveReason: activity.inactiveReason,
          baseTier: r.tier,
          rejectReasons: r.rejectReasons,
          softWarnings: r.softWarnings,
          tierRejectReasons: r.tierRejectReasons,
          netCopyExpectancy15sRawBps: r.netCopyExpectancy15sRawBps,
          netCopyExpectancy15sAllInBps: r.netCopyExpectancy15sAllInBps,
          netCopyExpectancy30sRawBps: r.netCopyExpectancy30sRawBps,
          netCopyExpectancy30sAllInBps: r.netCopyExpectancy30sAllInBps,
          copyPfAllIn15s: r.copyPfAllIn15s,
          retentionAllIn30s: r.retentionAllIn30s,
          mtmMaxDrawdown: r.mtmMaxDrawdown,
          candleCoverageRatio: r.candleCoverageRatio,
          effectiveAccountValueUsd: r.equityGuard.effectiveAccountValueUsd,
          accountValue: r.equityGuard.effectiveAccountValueUsd,
          v2EvaluatedAt: new Date(r.asOfMs).toISOString(),
        };

        if (r.tier === 'S' || r.tier === 'A' || r.tier === 'B') {
          const discSrc = discoverySourceByAddr.get(addr);
          const whaleSource = discSrc === 'manual' ? 'manual' : 'trades_slice_funnel';

          await client.query(
            `INSERT INTO radar.whales (
              address, source, status, tier, style_tag, score, pnl_90d_usdc,
              win_rate, retention_rate_60s, max_drawdown, avg_leverage,
              model_version, ruleset_version, copyability_score, anti_cheat_status,
              demotion_reason, metrics_snapshot, updated_at
            ) VALUES (
              $1, $2, 'candidate', $3, $4, $5, $6,
              $7, $8, $9, $10,
              $11, $12, $13, $14,
              NULL, $15::jsonb, NOW()
            )
            ON CONFLICT (address) DO UPDATE SET
              tier = CASE
                WHEN radar.whales.status = 'demoted' THEN radar.whales.tier
                ELSE EXCLUDED.tier
              END,
              status = CASE
                WHEN radar.whales.status IN ('whitelisted', 'demoted') THEN radar.whales.status
                ELSE 'candidate'
              END,
              style_tag = EXCLUDED.style_tag,
              score = EXCLUDED.score,
              pnl_90d_usdc = EXCLUDED.pnl_90d_usdc,
              win_rate = EXCLUDED.win_rate,
              retention_rate_60s = EXCLUDED.retention_rate_60s,
              max_drawdown = EXCLUDED.max_drawdown,
              avg_leverage = COALESCE(EXCLUDED.avg_leverage, radar.whales.avg_leverage),
              ruleset_version = EXCLUDED.ruleset_version,
              copyability_score = EXCLUDED.copyability_score,
              anti_cheat_status = EXCLUDED.anti_cheat_status,
              demotion_reason = CASE
                WHEN radar.whales.status = 'demoted' THEN radar.whales.demotion_reason
                ELSE NULL
              END,
              metrics_snapshot = COALESCE(radar.whales.metrics_snapshot, '{}'::jsonb) || EXCLUDED.metrics_snapshot,
              updated_at = NOW()`,
            [
              addr,
              whaleSource,
              r.tier,
              r.styleTag,
              r.copyabilityScore,
              r.realizedPnlUsdc.toFixed(6),
              r.rtWinRate,
              r.retentionAllIn30s,
              r.mtmMaxDrawdown,
              r.estimatedAvgLeverage,
              baselineModelVersion,
              r.rulesetVersion,
              r.copyabilityScore,
              r.antiCheatStatus,
              JSON.stringify(metricsPatch),
            ],
          );
          upsertedQualifiedCount += 1;
        } else {
          // 仅同步更新已存在于 radar.whales 的淘汰/反作弊记录（保留历史样本审计痕迹，不凭空向 whales 灌入垃圾地址）
          const reasonText =
            r.rejectReasons.length > 0
              ? `V2反作弊拦截: ${r.rejectReasons.slice(0, 3).join('; ')}`
              : `V2评分淘汰: ${r.tierRejectReasons.slice(0, 2).join('; ')}`;
          const upd = await client.query(
            `UPDATE radar.whales
             SET tier = CASE WHEN status = 'whitelisted' THEN tier ELSE 'eliminated' END,
                 status = CASE WHEN status IN ('whitelisted', 'demoted') THEN status ELSE 'eliminated' END,
                 style_tag = COALESCE($2, style_tag),
                 score = $3,
                 win_rate = COALESCE($4, win_rate),
                 max_drawdown = COALESCE($5, max_drawdown),
                 ruleset_version = $6,
                 copyability_score = $3,
                 anti_cheat_status = $7,
                 demotion_reason = CASE WHEN status = 'whitelisted' THEN demotion_reason ELSE $8 END,
                 metrics_snapshot = COALESCE(metrics_snapshot, '{}'::jsonb) || $9::jsonb,
                 updated_at = NOW()
             WHERE address = $1`,
            [
              addr,
              r.styleTag,
              r.copyabilityScore,
              r.rtWinRate,
              r.mtmMaxDrawdown,
              r.rulesetVersion,
              r.antiCheatStatus,
              reasonText,
              JSON.stringify(metricsPatch),
            ],
          );
          updatedExistingRejectedCount += upd.rowCount ?? 0;
        }
      }
      await client.query('COMMIT');
      return { upsertedQualifiedCount, updatedExistingRejectedCount };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
