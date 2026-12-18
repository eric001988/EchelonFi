import type { Pool, PoolClient } from 'pg';
import type {
  WhaleDto,
  WhaleListQuery,
  WhaleModelVersionDto,
  WhaleStatus,
  WhaleTier,
} from '@echelonfi/contracts';
import { AppError } from '@echelonfi/service-kit';

interface WhaleRow {
  address: string;
  source: 'leaderboard' | 'realtime_stream' | 'manual';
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
  demotion_reason: string | null;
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

function toWhaleDto(row: WhaleRow): WhaleDto {
  return {
    address: row.address.toLowerCase() as `0x${string}`,
    source: row.source,
    status: row.status,
    tier: row.tier,
    styleTag: row.style_tag,
    score: row.score,
    pnl90dUsdc: row.pnl_90d_usdc,
    winRate: row.win_rate,
    retentionRate60s: row.retention_rate_60s,
    maxDrawdown: row.max_drawdown,
    avgLeverage: row.avg_leverage,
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

  constructor(pool: Pool) {
    this.pool = pool;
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
              WHEN radar.whales.status IN ('whitelisted', 'demoted') THEN radar.whales.tier
              ELSE EXCLUDED.tier
            END,
            style_tag = COALESCE(EXCLUDED.style_tag, radar.whales.style_tag),
            score = EXCLUDED.score,
            pnl_90d_usdc = EXCLUDED.pnl_90d_usdc,
            model_version = COALESCE(radar.whales.model_version, EXCLUDED.model_version),
            metrics_snapshot = EXCLUDED.metrics_snapshot,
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
          whales.push(toWhaleDto(row));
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

  /** 分页查询鲸鱼列表 */
  async listWhales(query: WhaleListQuery): Promise<{ items: WhaleDto[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.status) {
      params.push(query.status);
      conditions.push(`status = $${params.length}`);
    }
    if (query.tier) {
      params.push(query.tier);
      conditions.push(`tier = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.pool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM radar.whales ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    params.push(query.limit, query.offset);
    const rowsRes = await this.pool.query<WhaleRow>(
      `SELECT * FROM radar.whales ${whereClause}
       ORDER BY COALESCE(score, 0) DESC, updated_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return {
      items: rowsRes.rows.map(toWhaleDto),
      total,
    };
  }

  /** 返回当前所有白名单鲸鱼地址 */
  async listWhitelistedAddresses(): Promise<string[]> {
    const res = await this.pool.query<{ address: string }>(
      `SELECT address FROM radar.whales WHERE status = 'whitelisted' ORDER BY COALESCE(score, 0) DESC`,
    );
    return res.rows.map((r) => r.address);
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

    const demotionReason = params.whitelisted ? null : (params.reason ?? existing.demotion_reason);

    const updatedRes = await this.pool.query<WhaleRow>(
      `UPDATE radar.whales
       SET status = $2,
           tier = $3,
           demotion_reason = $4,
           updated_at = NOW()
       WHERE address = $1
       RETURNING *`,
      [addr, nextStatus, nextTier, demotionReason],
    );

    return toWhaleDto(updatedRes.rows[0]!);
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
    return toWhaleDto(row);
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
        tier = EXCLUDED.tier,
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
