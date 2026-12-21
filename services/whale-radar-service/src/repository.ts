import type { Pool, PoolClient } from 'pg';
import type {
  WhaleDto,
  WhaleListQuery,
  WhaleModelVersionDto,
  WhaleStatus,
  WhaleTier,
} from '@echelonfi/contracts';
import { AppError } from '@echelonfi/service-kit';
import {
  capTierByActivity,
  classifyKoiRiskProfile,
  DAY_MS,
  DEFAULT_ACTIVITY_RULES,
  evaluateWhaleActivity,
  type WhaleActivityRules,
  type WhaleTradingProfile,
} from './profile-analyzer.js';

interface WhaleRow {
  address: string;
  source: 'leaderboard' | 'realtime_stream' | 'trades_slice_funnel' | 'manual';
  status: WhaleStatus;
  tier: WhaleTier;
  style_tag: string | null;
  score: number | null;
  pnl_90d_usdc: string | null;
  win_rate: number | null;
  retention_rate_60s: number | null;
  max_drawdown: number | null;
  avg_leverage: number | null;
  model_version: string | null;
  ruleset_version?: string | null;
  copyability_score?: number | null;
  anti_cheat_status?: string | null;
  demotion_reason: string | null;
  metrics_snapshot?: Record<string, unknown> | null;
  updated_at: Date | string;
}

interface WhaleModelVersionRow {
  version: string;
  description: string;
  rules_config: Record<string, unknown>;
  weights_config: Record<string, unknown>;
  status: 'draft' | 'shadow' | 'active' | 'rolled_back' | 'archived';
  approved_by: string | null;
  activated_at: Date | string | null;
  created_at: Date | string;
}

export interface LeaderboardUpsertItem {
  address: string;
  tier: WhaleTier;
  styleTag: string | null;
  score: number;
  pnl90dUsdc: string;
  modelVersion: string;
  metricsSnapshot: Record<string, unknown>;
}

export interface ModelWhaleRecommendation {
  address: string;
  tier: WhaleTier;
  score?: number;
  winRate?: number;
  retentionRate60s?: number;
  maxDrawdown?: number;
  avgLeverage?: number;
  pnl90dUsdc?: string;
  styleTag?: string;
  autoWhitelist?: boolean;
  reason?: string;
}

export interface ApplyModelInput {
  version: string;
  description: string;
  rulesConfig: Record<string, unknown>;
  weightsConfig: Record<string, unknown>;
  approvedBy: string;
  activate: boolean;
  recommendations: ModelWhaleRecommendation[];
}

interface WhaleVersionSnapshotEntry {
  address: string;
  status: WhaleStatus;
  tier: WhaleTier;
  score: number | null;
}

const BASELINE_MODEL_VERSION = 'v0.0.1-baseline';

function readNullableNumber(obj: Record<string, unknown> | null | undefined, key: string): number | null {
  if (!obj) return null;
  const val = obj[key];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return null;
}

export function toWhaleDto(
  row: WhaleRow,
  activityRules: WhaleActivityRules = DEFAULT_ACTIVITY_RULES,
  nowMs = Date.now(),
): WhaleDto {
  const snap = row.metrics_snapshot ?? null;
  const freqLabelRaw = snap?.freqLabel;
  const tradesPerDay = readNullableNumber(snap, 'tradesPerDay');
  const closedTradeCount = readNullableNumber(snap, 'closedTradeCount');
  const lastTradeTimeMs = readNullableNumber(snap, 'lastTradeTimeMs');
  const recentTrades7d = readNullableNumber(snap, 'recentTrades7d');

  const hasActivitySnapshot = Boolean(
    snap && Object.prototype.hasOwnProperty.call(snap, 'lastTradeTimeMs'),
  );
  const activity = hasActivitySnapshot
    ? evaluateWhaleActivity(
        {
          profiled: true,
          lastTradeTimeMs,
          closedTradeCount,
          tradesPerDay,
          recentTrades7d,
        },
        activityRules,
        nowMs,
      )
    : typeof snap?.isActive === 'boolean'
      ? {
          isActive: snap.isActive,
          inactiveReason: typeof snap.inactiveReason === 'string' ? snap.inactiveReason : null,
        }
      : evaluateWhaleActivity(
          {
            profiled: false,
            lastTradeTimeMs: null,
            closedTradeCount,
            tradesPerDay,
            recentTrades7d,
          },
          activityRules,
          nowMs,
        );

  const rejectReasonsRaw = snap?.rejectReasons;
  const softWarningsRaw = snap?.softWarnings;
  const softWarnings = Array.isArray(softWarningsRaw)
    ? softWarningsRaw.filter((x): x is string => typeof x === 'string')
    : undefined;
  const completeRoundTrips = readNullableNumber(snap, 'completeRoundTrips');
  const rawPf = readNullableNumber(snap, 'profitFactor');
  const rawPayoff = readNullableNumber(snap, 'payoffRatio');
  const noLossSample = snap?.noLossSample === true || (rawPf !== null && rawPf >= 99);
  const profitFactor = noLossSample ? null : rawPf;
  const payoffRatio = noLossSample || (rawPayoff !== null && rawPayoff >= 99) ? null : rawPayoff;
  const mtmMaxDrawdown = readNullableNumber(snap, 'mtmMaxDrawdown');
  const risk = classifyKoiRiskProfile({
    avgLeverage: row.avg_leverage,
    mtmMaxDrawdown,
    maxDrawdown: row.max_drawdown,
    tradesPerDay,
    styleTag: row.style_tag,
    softWarnings,
  });

  return {
    address: row.address.toLowerCase() as `0x${string}`,
    source: row.source,
    status: row.status,
    tier: capTierByActivity(row.tier, activity.isActive),
    styleTag: row.style_tag,
    score: row.score,
    pnl90dUsdc: row.pnl_90d_usdc,
    winRate: row.win_rate,
    retentionRate60s: row.retention_rate_60s,
    maxDrawdown: row.max_drawdown,
    avgLeverage: row.avg_leverage,
    tradesPerDay,
    profitFactor,
    payoffRatio,
    closedTradeCount: closedTradeCount !== null ? Math.max(0, Math.round(closedTradeCount)) : null,
    freqLabel: typeof freqLabelRaw === 'string' ? freqLabelRaw : null,
    isActive: activity.isActive,
    lastTradeTimeMs,
    recentTrades7d: recentTrades7d !== null ? Math.max(0, Math.round(recentTrades7d)) : null,
    inactiveReason: activity.inactiveReason,
    rulesetVersion: row.ruleset_version ?? null,
    copyabilityScore: row.copyability_score ?? null,
    antiCheatStatus: row.anti_cheat_status ?? null,
    rejectReasons: Array.isArray(rejectReasonsRaw)
      ? rejectReasonsRaw.filter((x): x is string => typeof x === 'string')
      : undefined,
    softWarnings,
    completeRoundTrips:
      completeRoundTrips !== null ? Math.max(0, Math.round(completeRoundTrips)) : null,
    netCopyExpectancy15sRawBps: readNullableNumber(snap, 'netCopyExpectancy15sRawBps'),
    netCopyExpectancy15sAllInBps: readNullableNumber(snap, 'netCopyExpectancy15sAllInBps'),
    netCopyExpectancy30sRawBps: readNullableNumber(snap, 'netCopyExpectancy30sRawBps'),
    netCopyExpectancy30sAllInBps: readNullableNumber(snap, 'netCopyExpectancy30sAllInBps'),
    mtmMaxDrawdown,
    candleCoverageRatio: readNullableNumber(snap, 'candleCoverageRatio'),
    riskProfile: risk.riskProfile,
    riskProfileReason: risk.riskProfileReason,
    noLossSample,
    modelVersion: row.model_version,
    demotionReason: row.demotion_reason,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toModelDto(row: WhaleModelVersionRow): WhaleModelVersionDto {
  return {
    version: row.version,
    description: row.description,
    rulesConfig: row.rules_config ?? {},
    weightsConfig: row.weights_config ?? {},
    status: row.status,
    approvedBy: row.approved_by,
    activatedAt: row.activated_at ? new Date(row.activated_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** 鲸鱼雷达 PostgreSQL 数据访问层（仅操作 radar schema） */
export class WhaleRadarRepository {
  private readonly pool: Pool;
  private readonly activityRules: WhaleActivityRules;

  constructor(pool: Pool, activityRules: WhaleActivityRules = DEFAULT_ACTIVITY_RULES) {
    this.pool = pool;
    this.activityRules = activityRules;
  }

  /** 构造排除已淘汰/异常/反作弊拦截账号的 SQL 条件 */
  private buildNotEliminatedSql(): string {
    return `(
      status NOT IN ('eliminated', 'demoted')
      AND tier <> 'eliminated'
      AND demotion_reason IS NULL
      AND COALESCE(anti_cheat_status, '') NOT LIKE 'rejected_%'
    )`;
  }

  /** 构造与 evaluateWhaleActivity 口径严格一致的 SQL 活跃判定表达式 */
  private buildActiveSql(params: unknown[], nowMs: number): string {
    const cutoffMs = nowMs - this.activityRules.maxIdleDays * DAY_MS;
    params.push(
      cutoffMs,
      this.activityRules.minRecentTrades7d,
      this.activityRules.minClosedTrades,
      this.activityRules.minTradesPerDay,
    );
    const cutoffIdx = params.length - 3;
    const minRecent7dIdx = params.length - 2;
    const minClosedIdx = params.length - 1;
    const minTpdIdx = params.length;
    return `(
      (
        jsonb_typeof(metrics_snapshot->'lastTradeTimeMs') = 'number'
        AND (metrics_snapshot->>'lastTradeTimeMs')::double precision >= $${cutoffIdx}
        AND COALESCE((metrics_snapshot->>'recentTrades7d')::double precision, 0) >= $${minRecent7dIdx}
        AND (
          COALESCE((metrics_snapshot->>'closedTradeCount')::double precision, 0) >= $${minClosedIdx}
          OR COALESCE((metrics_snapshot->>'tradesPerDay')::double precision, 0) >= $${minTpdIdx}
        )
      )
      OR (
        NOT (metrics_snapshot ? 'lastTradeTimeMs')
        AND (metrics_snapshot->>'isActive') = 'true'
        AND COALESCE((metrics_snapshot->>'recentTrades7d')::double precision, 0) >= $${minRecent7dIdx}
      )
    )`;
  }

  /** 确保存在初始基线模型版本 */
  async ensureBaselineModel(): Promise<string> {
    const activeRes = await this.pool.query<{ version: string }>(
      `SELECT version FROM radar.whale_model_versions WHERE status = 'active' ORDER BY activated_at DESC NULLS LAST LIMIT 1`,
    );
    const active = activeRes.rows[0]?.version;
    if (active) {
      return active;
    }

    const anyRes = await this.pool.query<{ version: string }>(
      `SELECT version FROM radar.whale_model_versions LIMIT 1`,
    );
    if (anyRes.rows.length === 0) {
      await this.pool.query(
        `INSERT INTO radar.whale_model_versions (
          version, description, rules_config, weights_config, status, approved_by, activated_at
        ) VALUES ($1, $2, $3::jsonb, $4::jsonb, 'active', 'system', NOW())
        ON CONFLICT (version) DO NOTHING`,
        [
          BASELINE_MODEL_VERSION,
          '0.0.1 初始基线筛选模型（排行榜净收益与账户规模初筛）',
          JSON.stringify({ minAccountValueUsdc: 10000, excludeNegativePnl: false }),
          JSON.stringify({ pnlWeight: 0.45, roiWeight: 0.35, accountValueWeight: 0.2 }),
        ],
      );
      return BASELINE_MODEL_VERSION;
    }

    return anyRes.rows[0]!.version;
  }

  /** 批量写入/更新排行榜候选鲸鱼（保留已有白名单或人工降级状态） */
  async upsertLeaderboardWhales(items: LeaderboardUpsertItem[]): Promise<{
    insertedCount: number;
    updatedCount: number;
    whales: WhaleDto[];
  }> {
    if (items.length === 0) {
      return { insertedCount: 0, updatedCount: 0, whales: [] };
    }

    const client = await this.pool.connect();
    const nowMs = Date.now();
    let insertedCount = 0;
    let updatedCount = 0;
    const whales: WhaleDto[] = [];

    try {
      await client.query('BEGIN');
      for (const item of items) {
        const res = await client.query<WhaleRow & { inserted: boolean }>(
          `INSERT INTO radar.whales (
            address, source, status, tier, style_tag, score, pnl_90d_usdc, model_version, metrics_snapshot, updated_at
          ) VALUES ($1, 'leaderboard', 'candidate', $2, $3, $4, $5, $6, $7::jsonb, NOW())
          ON CONFLICT (address) DO UPDATE SET
            tier = CASE
              WHEN radar.whales.status IN ('whitelisted', 'demoted') OR radar.whales.tier = 'eliminated' THEN radar.whales.tier
              WHEN (radar.whales.metrics_snapshot->>'isActive') = 'false' AND EXCLUDED.tier IN ('S', 'A') THEN 'B'
              ELSE EXCLUDED.tier
            END,
            style_tag = COALESCE(EXCLUDED.style_tag, radar.whales.style_tag),
            score = EXCLUDED.score,
            pnl_90d_usdc = EXCLUDED.pnl_90d_usdc,
            model_version = COALESCE(radar.whales.model_version, EXCLUDED.model_version),
            metrics_snapshot = COALESCE(radar.whales.metrics_snapshot, '{}'::jsonb) || EXCLUDED.metrics_snapshot,
            updated_at = NOW()
          RETURNING *, (xmax = 0) AS inserted`,
          [
            item.address.toLowerCase(),
            item.tier,
            item.styleTag,
            item.score,
            item.pnl90dUsdc,
            item.modelVersion,
            JSON.stringify(item.metricsSnapshot),
          ],
        );

        const row = res.rows[0];
        if (row) {
          if (row.inserted) {
            insertedCount += 1;
          } else {
            updatedCount += 1;
          }
          whales.push(toWhaleDto(row, this.activityRules, nowMs));
        }
      }
      await client.query('COMMIT');
      return { insertedCount, updatedCount, whales };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** 分页查询鲸鱼列表（默认只返回活跃且非异常淘汰的锦鲤） */
  async listWhales(query: WhaleListQuery): Promise<{ items: WhaleDto[]; total: number }> {
    const nowMs = Date.now();
    const includeInactive = query.includeInactive === true;
    const explicitEliminatedFilter =
      query.includeEliminated === true ||
      query.status === 'eliminated' ||
      query.status === 'demoted' ||
      query.tier === 'eliminated';
    const conditions: string[] = [];
    const countParams: unknown[] = [];

    if (!explicitEliminatedFilter) {
      conditions.push(this.buildNotEliminatedSql());
    }

    let whereActiveSql: string | null = null;
    if (!includeInactive || query.tier) {
      whereActiveSql = this.buildActiveSql(countParams, nowMs);
    }
    if (!includeInactive && whereActiveSql) {
      conditions.push(whereActiveSql);
    }
    if (query.status) {
      countParams.push(query.status);
      conditions.push(`status = $${countParams.length}`);
    }
    if (query.tier) {
      countParams.push(query.tier);
      if (includeInactive && whereActiveSql) {
        conditions.push(
          `(CASE WHEN NOT ${whereActiveSql} AND tier IN ('S', 'A') THEN 'B' ELSE tier END) = $${countParams.length}`,
        );
      } else {
        conditions.push(`tier = $${countParams.length}`);
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    if (query.riskProfile) {
      const listParams: unknown[] = [...countParams];
      let orderClause = `ORDER BY COALESCE(score, 0) DESC, updated_at DESC`;
      if (includeInactive) {
        const orderActiveSql = whereActiveSql ?? this.buildActiveSql(listParams, nowMs);
        orderClause = `ORDER BY (${orderActiveSql}) DESC, COALESCE(score, 0) DESC, updated_at DESC`;
      }
      const rowsRes = await this.pool.query<WhaleRow>(
        `SELECT * FROM radar.whales ${whereClause}
         ${orderClause}`,
        listParams,
      );
      const filtered = rowsRes.rows
        .map((r) => toWhaleDto(r, this.activityRules, nowMs))
        .filter((dto) => dto.riskProfile === query.riskProfile);
      return {
        items: filtered.slice(query.offset, query.offset + query.limit),
        total: filtered.length,
      };
    }

    const countRes = await this.pool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM radar.whales ${whereClause}`,
      countParams,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const listParams: unknown[] = [...countParams];
    let orderClause = `ORDER BY COALESCE(score, 0) DESC, updated_at DESC`;
    if (includeInactive) {
      const orderActiveSql = whereActiveSql ?? this.buildActiveSql(listParams, nowMs);
      orderClause = `ORDER BY (${orderActiveSql}) DESC, COALESCE(score, 0) DESC, updated_at DESC`;
    }

    listParams.push(query.limit, query.offset);
    const rowsRes = await this.pool.query<WhaleRow>(
      `SELECT * FROM radar.whales ${whereClause}
       ${orderClause}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    return {
      items: rowsRes.rows.map((r) => toWhaleDto(r, this.activityRules, nowMs)),
      total,
    };
  }

  /** 统计当前库内全部非异常淘汰锦鲤的活跃 / 休眠数量 */
  async getActivitySummary(nowMs = Date.now()): Promise<{
    total: number;
    activeCount: number;
    inactiveCount: number;
  }> {
    const params: unknown[] = [];
    const activeSql = this.buildActiveSql(params, nowMs);
    const res = await this.pool.query<{ total: string; active_count: string }>(
      `SELECT COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE ${activeSql})::text AS active_count
       FROM radar.whales
       WHERE ${this.buildNotEliminatedSql()}`,
      params,
    );
    const total = Number(res.rows[0]?.total ?? 0);
    const activeCount = Number(res.rows[0]?.active_count ?? 0);
    return { total, activeCount, inactiveCount: total - activeCount };
  }

  /** 返回当前所有白名单鲸鱼地址 */
  async listWhitelistedAddresses(): Promise<string[]> {
    const res = await this.pool.query<{ address: string }>(
      `SELECT address FROM radar.whales WHERE status = 'whitelisted' ORDER BY COALESCE(score, 0) DESC`,
    );
    return res.rows.map((r) => r.address);
  }

  /** 返回当前库内鲸鱼地址（按白名单与评分优先排序） */
  async listAllWhaleAddresses(limit = 100): Promise<string[]> {
    const res = await this.pool.query<{ address: string }>(
      `SELECT address FROM radar.whales
       ORDER BY (status = 'whitelisted') DESC, COALESCE(score, 0) DESC, updated_at DESC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => r.address);
  }

  /** 返回当前库内锦鲤地址及参考资金规模（用于回撤/杠杆估算） */
  async listWhaleAccountValues(
    limit = 100,
  ): Promise<Array<{ address: string; accountValue: number }>> {
    const res = await this.pool.query<{ address: string; account_value: string | null }>(
      `SELECT address, metrics_snapshot->>'accountValue' AS account_value
       FROM radar.whales
       ORDER BY COALESCE(score, 0) DESC, updated_at DESC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => ({
      address: r.address.toLowerCase(),
      accountValue: Number.isFinite(Number(r.account_value)) ? Number(r.account_value) : 0,
    }));
  }

  /**
   * 批量写入真实成交计算出的画像与活跃度状态（零表结构变更）：
   * - 休眠账号（isActive=false）不得保留 S/A 级，自动压至 B，原分级记入 metrics_snapshot.baseTier
   * - 恢复交易转为活跃（isActive=true）后，自动从 baseTier 恢复原分级（demoted/eliminated 不受影响）
   */
  async updateWhaleTradingProfiles(
    profiles: Map<string, WhaleTradingProfile>,
    nowMs = Date.now(),
  ): Promise<{ updatedCount: number; activeCount: number; inactiveCount: number }> {
    if (profiles.size === 0) return { updatedCount: 0, activeCount: 0, inactiveCount: 0 };
    const client = await this.pool.connect();
    let updatedCount = 0;
    let activeCount = 0;
    let inactiveCount = 0;
    try {
      await client.query('BEGIN');
      for (const [address, profile] of profiles.entries()) {
        const activity = evaluateWhaleActivity(
          {
            profiled: true,
            lastTradeTimeMs: profile.lastTradeTimeMs,
            closedTradeCount: profile.closedTradeCount,
            tradesPerDay: profile.tradesPerDay,
            recentTrades7d: profile.recentTrades7d,
          },
          this.activityRules,
          nowMs,
        );
        const res = await client.query(
          `UPDATE radar.whales
           SET win_rate = COALESCE($2, win_rate),
               max_drawdown = COALESCE($3, max_drawdown),
               avg_leverage = COALESCE($4, avg_leverage),
               tier = CASE
                 WHEN status = 'demoted' OR tier = 'eliminated' THEN tier
                 WHEN $6::boolean = false AND tier IN ('S', 'A') THEN 'B'
                 WHEN $6::boolean = true AND tier = 'B'
                      AND (metrics_snapshot->>'baseTier') IN ('S', 'A')
                   THEN metrics_snapshot->>'baseTier'
                 ELSE tier
               END,
               metrics_snapshot = (
                 CASE
                   WHEN (metrics_snapshot->>'baseTier') IS NULL AND tier IN ('S', 'A', 'B')
                     THEN COALESCE(metrics_snapshot, '{}'::jsonb) || jsonb_build_object('baseTier', tier)
                   ELSE COALESCE(metrics_snapshot, '{}'::jsonb)
                 END
               ) || $5::jsonb,
               updated_at = NOW()
           WHERE address = $1`,
          [
            address.toLowerCase(),
            profile.winRate,
            profile.maxDrawdown,
            profile.avgLeverage,
            JSON.stringify({
              tradesPerDay: profile.tradesPerDay,
              freqLabel: profile.freqLabel,
              profitFactor: profile.profitFactor,
              payoffRatio: profile.payoffRatio,
              closedTradeCount: profile.closedTradeCount,
              sampleFillCount: profile.sampleFillCount,
              hit2kCap: profile.hit2kCap,
              lastTradeTimeMs: profile.lastTradeTimeMs,
              recentTrades7d: profile.recentTrades7d,
              noLossSample: profile.noLossSample,
              riskProfile: profile.riskProfile,
              riskProfileReason: profile.riskProfileReason,
              isActive: activity.isActive,
              inactiveReason: activity.inactiveReason,
              profileAnalyzedAt: profile.analyzedAt,
            }),
            activity.isActive,
          ],
        );
        const changed = res.rowCount ?? 0;
        updatedCount += changed;
        if (changed > 0) {
          if (activity.isActive) activeCount += 1;
          else inactiveCount += 1;
        }
      }
      await client.query('COMMIT');
      return { updatedCount, activeCount, inactiveCount };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** 开关单个鲸鱼白名单状态 */
  async updateWhitelistStatus(params: {
    address: string;
    whitelisted: boolean;
    tier?: WhaleTier;
    reason?: string;
  }): Promise<WhaleDto> {
    const addr = params.address.toLowerCase();
    const existingRes = await this.pool.query<WhaleRow>(
      `SELECT * FROM radar.whales WHERE address = $1`,
      [addr],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new AppError('NOT_FOUND', `未找到鲸鱼地址: ${addr}`, 404);
    }

    const nextStatus: WhaleStatus = params.whitelisted
      ? 'whitelisted'
      : params.tier === 'eliminated'
        ? 'eliminated'
        : 'candidate';

    const nextTier: WhaleTier = params.whitelisted
      ? params.tier && params.tier !== 'eliminated'
        ? params.tier
        : existing.tier === 'eliminated'
          ? 'B'
          : existing.tier
      : params.tier ?? existing.tier;

    const nowMs = Date.now();
    const existingDto = toWhaleDto(existing, this.activityRules, nowMs);
    const safeNextTier = capTierByActivity(nextTier, existingDto.isActive === true);
    const demotionReason = params.whitelisted ? null : (params.reason ?? existing.demotion_reason);

    const updatedRes = await this.pool.query<WhaleRow>(
      `UPDATE radar.whales
       SET status = $2,
           tier = $3,
           demotion_reason = $4,
           metrics_snapshot = CASE
             WHEN $5::text IN ('S', 'A', 'B')
               THEN COALESCE(metrics_snapshot, '{}'::jsonb) || jsonb_build_object('baseTier', $5::text)
             ELSE metrics_snapshot
           END,
           updated_at = NOW()
       WHERE address = $1
       RETURNING *`,
      [addr, nextStatus, safeNextTier, demotionReason, nextTier],
    );

    return toWhaleDto(updatedRes.rows[0]!, this.activityRules, nowMs);
  }

  /** 实时降级鲸鱼 */
  async demoteWhale(address: string, reason: string): Promise<WhaleDto> {
    const addr = address.toLowerCase();
    const res = await this.pool.query<WhaleRow>(
      `UPDATE radar.whales
       SET status = 'demoted',
           tier = 'eliminated',
           demotion_reason = $2,
           updated_at = NOW()
       WHERE address = $1
       RETURNING *`,
      [addr, reason],
    );
    const row = res.rows[0];
    if (!row) {
      throw new AppError('NOT_FOUND', `未找到鲸鱼地址: ${addr}`, 404);
    }
    return toWhaleDto(row, this.activityRules, Date.now());
  }

  /** 查询模型版本列表 */
  async listModels(): Promise<{
    items: WhaleModelVersionDto[];
    activeVersion: string | null;
  }> {
    const res = await this.pool.query<WhaleModelVersionRow>(
      `SELECT * FROM radar.whale_model_versions ORDER BY created_at DESC`,
    );
    const items = res.rows.map(toModelDto);
    const active = items.find((m) => m.status === 'active')?.version ?? null;
    return { items, activeVersion: active };
  }

  /** 应用审批通过的模型版本并更新推荐白名单（同时保存版本对应的白名单与分级快照） */
  async applyModelVersion(input: ApplyModelInput): Promise<{
    model: WhaleModelVersionDto;
    updatedWhalesCount: number;
    whitelistedCount: number;
    whitelistedAddresses: string[];
  }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      if (input.activate) {
        const prevActiveRes = await client.query<{ version: string }>(
          `SELECT version FROM radar.whale_model_versions WHERE status = 'active' AND version <> $1 LIMIT 1`,
          [input.version],
        );
        const prevVersion = prevActiveRes.rows[0]?.version;
        if (prevVersion) {
          const prevSnapRes = await client.query<WhaleVersionSnapshotEntry>(
            `SELECT address, status, tier, score FROM radar.whales WHERE status = 'whitelisted' OR model_version = $1`,
            [prevVersion],
          );
          await client.query(
            `UPDATE radar.whale_model_versions
             SET status = 'archived',
                 rules_config = rules_config || $2::jsonb
             WHERE version = $1`,
            [prevVersion, JSON.stringify({ _whitelistSnapshot: prevSnapRes.rows })],
          );
        }
      }

      const modelRes = await client.query<WhaleModelVersionRow>(
        `INSERT INTO radar.whale_model_versions (
          version, description, rules_config, weights_config, status, approved_by, activated_at
        ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)
        ON CONFLICT (version) DO UPDATE SET
          description = EXCLUDED.description,
          rules_config = EXCLUDED.rules_config,
          weights_config = EXCLUDED.weights_config,
          status = EXCLUDED.status,
          approved_by = EXCLUDED.approved_by,
          activated_at = COALESCE(EXCLUDED.activated_at, radar.whale_model_versions.activated_at)
        RETURNING *`,
        [
          input.version,
          input.description,
          JSON.stringify(input.rulesConfig),
          JSON.stringify(input.weightsConfig),
          input.activate ? 'active' : 'shadow',
          input.approvedBy,
          input.activate ? new Date() : null,
        ],
      );

      let updatedWhalesCount = 0;
      for (const rec of input.recommendations) {
        const shouldWhitelist =
          rec.tier !== 'eliminated' &&
          (rec.autoWhitelist ?? (rec.tier === 'S' || rec.tier === 'A'));
        const nextStatus: WhaleStatus =
          rec.tier === 'eliminated'
            ? 'eliminated'
            : shouldWhitelist
              ? 'whitelisted'
              : 'candidate';

        await this.upsertRecommendedWhale(client, input.version, rec, nextStatus);
        updatedWhalesCount += 1;
      }

      const newSnapRes = await client.query<WhaleVersionSnapshotEntry>(
        `SELECT address, status, tier, score FROM radar.whales WHERE status = 'whitelisted' OR model_version = $1`,
        [input.version],
      );
      const updatedModelRes = await client.query<WhaleModelVersionRow>(
        `UPDATE radar.whale_model_versions
         SET rules_config = rules_config || $2::jsonb
         WHERE version = $1
         RETURNING *`,
        [input.version, JSON.stringify({ _whitelistSnapshot: newSnapRes.rows })],
      );

      const wlRes = await client.query<{ address: string }>(
        `SELECT address FROM radar.whales WHERE status = 'whitelisted' ORDER BY COALESCE(score, 0) DESC`,
      );

      await client.query('COMMIT');
      return {
        model: toModelDto((updatedModelRes.rows[0] ?? modelRes.rows[0])!),
        updatedWhalesCount,
        whitelistedCount: wlRes.rows.length,
        whitelistedAddresses: wlRes.rows.map((r) => r.address),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async upsertRecommendedWhale(
    client: PoolClient,
    modelVersion: string,
    rec: ModelWhaleRecommendation,
    nextStatus: WhaleStatus,
  ): Promise<void> {
    await client.query(
      `INSERT INTO radar.whales (
        address, source, status, tier, style_tag, score, pnl_90d_usdc,
        win_rate, retention_rate_60s, max_drawdown, avg_leverage,
        model_version, demotion_reason, updated_at
      ) VALUES ($1, 'manual', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
      ON CONFLICT (address) DO UPDATE SET
        status = CASE
          WHEN radar.whales.status = 'demoted' AND EXCLUDED.tier <> 'eliminated' THEN radar.whales.status
          ELSE EXCLUDED.status
        END,
        tier = CASE
          WHEN (radar.whales.metrics_snapshot->>'isActive') = 'false' AND EXCLUDED.tier IN ('S', 'A') THEN 'B'
          ELSE EXCLUDED.tier
        END,
        metrics_snapshot = CASE
          WHEN EXCLUDED.tier IN ('S', 'A', 'B')
            THEN COALESCE(radar.whales.metrics_snapshot, '{}'::jsonb) || jsonb_build_object('baseTier', EXCLUDED.tier)
          ELSE radar.whales.metrics_snapshot
        END,
        style_tag = COALESCE(EXCLUDED.style_tag, radar.whales.style_tag),
        score = COALESCE(EXCLUDED.score, radar.whales.score),
        pnl_90d_usdc = COALESCE(EXCLUDED.pnl_90d_usdc, radar.whales.pnl_90d_usdc),
        win_rate = COALESCE(EXCLUDED.win_rate, radar.whales.win_rate),
        retention_rate_60s = COALESCE(EXCLUDED.retention_rate_60s, radar.whales.retention_rate_60s),
        max_drawdown = COALESCE(EXCLUDED.max_drawdown, radar.whales.max_drawdown),
        avg_leverage = COALESCE(EXCLUDED.avg_leverage, radar.whales.avg_leverage),
        model_version = EXCLUDED.model_version,
        demotion_reason = CASE
          WHEN EXCLUDED.status = 'eliminated' THEN EXCLUDED.demotion_reason
          WHEN EXCLUDED.status = 'whitelisted' THEN NULL
          ELSE radar.whales.demotion_reason
        END,
        updated_at = NOW()`,
      [
        rec.address.toLowerCase(),
        nextStatus,
        rec.tier,
        rec.styleTag ?? null,
        rec.score ?? null,
        rec.pnl90dUsdc ?? null,
        rec.winRate ?? null,
        rec.retentionRate60s ?? null,
        rec.maxDrawdown ?? null,
        rec.avgLeverage ?? null,
        modelVersion,
        rec.tier === 'eliminated' ? (rec.reason ?? '模型评估淘汰') : null,
      ],
    );
  }

  /** 一键回滚到指定历史模型版本并记录操作人审计 */
  async rollbackModelVersion(
    targetVersion: string,
    operator: string,
    reason?: string,
  ): Promise<{
    rolledBackTo: WhaleModelVersionDto;
    previousActiveVersion: string | null;
    whitelistedAddresses: string[];
  }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const targetCheck = await client.query<WhaleModelVersionRow>(
        `SELECT * FROM radar.whale_model_versions WHERE version = $1`,
        [targetVersion],
      );
      if (!targetCheck.rows[0]) {
        throw new AppError('NOT_FOUND', `未找到目标模型版本: ${targetVersion}`, 404);
      }

      const prevActiveRes = await client.query<{ version: string }>(
        `SELECT version FROM radar.whale_model_versions WHERE status = 'active' LIMIT 1`,
      );
      const previousActiveVersion = prevActiveRes.rows[0]?.version ?? null;

      if (previousActiveVersion && previousActiveVersion !== targetVersion) {
        await client.query(
          `UPDATE radar.whale_model_versions SET status = 'rolled_back' WHERE version = $1`,
          [previousActiveVersion],
        );
      }

      const targetRow = targetCheck.rows[0];
      const rawSnapshot = targetRow.rules_config?._whitelistSnapshot;
      if (Array.isArray(rawSnapshot)) {
        const entries = rawSnapshot as WhaleVersionSnapshotEntry[];
        const whitelistedInTarget = entries
          .filter((e) => e.status === 'whitelisted')
          .map((e) => e.address.toLowerCase());

        // 先将不在目标版本白名单中的当前 whitelisted 鲸鱼退回 candidate
        if (whitelistedInTarget.length > 0) {
          await client.query(
            `UPDATE radar.whales
             SET status = 'candidate',
                 model_version = $1,
                 updated_at = NOW()
             WHERE status = 'whitelisted' AND NOT (address = ANY($2::text[]))`,
            [targetVersion, whitelistedInTarget],
          );
        } else {
          await client.query(
            `UPDATE radar.whales
             SET status = 'candidate',
                 model_version = $1,
                 updated_at = NOW()
             WHERE status = 'whitelisted'`,
            [targetVersion],
          );
        }

        // 逐条恢复目标版本快照中的鲸鱼状态与分级
        for (const entry of entries) {
          await client.query(
            `UPDATE radar.whales
             SET status = $2,
                 tier = $3,
                 score = COALESCE($4, score),
                 model_version = $5,
                 updated_at = NOW()
             WHERE address = $1`,
            [entry.address.toLowerCase(), entry.status, entry.tier, entry.score ?? null, targetVersion],
          );
        }
      }

      const rollbackAudit = {
        lastRollback: {
          operator,
          reason: reason ?? null,
          previousActiveVersion,
          rolledBackAt: new Date().toISOString(),
        },
      };

      const activatedRes = await client.query<WhaleModelVersionRow>(
        `UPDATE radar.whale_model_versions
         SET status = 'active',
             approved_by = $2,
             rules_config = rules_config || $3::jsonb,
             activated_at = NOW()
         WHERE version = $1
         RETURNING *`,
        [targetVersion, operator, JSON.stringify(rollbackAudit)],
      );

      const wlRes = await client.query<{ address: string }>(
        `SELECT address FROM radar.whales WHERE status = 'whitelisted' ORDER BY COALESCE(score, 0) DESC`,
      );

      await client.query('COMMIT');
      return {
        rolledBackTo: toModelDto(activatedRes.rows[0]!),
        previousActiveVersion,
        whitelistedAddresses: wlRes.rows.map((r) => r.address),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
