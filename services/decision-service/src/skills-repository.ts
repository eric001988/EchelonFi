import type { Pool } from 'pg';
import type {
  CreatePromptSkillRequest,
  PromptSkillDto,
  PromptSkillQuery,
  SkillCategoryDto,
  SkillStatusDto,
} from '@echelonfi/contracts';
import {
  assertPromptAnonymized,
  DEFAULT_DECISION_SKILLS_V2,
  validateTriggerDsl,
  type SkillDefinition,
  type TriggerExpr,
} from '@echelonfi/decision-core';
import { AppError } from '@echelonfi/service-kit';

interface PromptSkillRow {
  id: string;
  skill_id: string;
  version: string;
  name: string;
  category: SkillCategoryDto;
  status: SkillStatusDto;
  priority: number;
  trigger_dsl: Record<string, unknown>;
  prompt_block_en: string;
  counter_examples_en: string;
  incompatible_skills: string[];
  max_tokens: number;
  parent_version: string | null;
  created_by_round_id: string | null;
  change_notes: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface PromptSkillsStore {
  seedDefaultSkills(): Promise<{ inserted: number; skipped: number }>;
  listSkills(query?: PromptSkillQuery): Promise<PromptSkillDto[]>;
  listActiveSkillDefinitions(): Promise<SkillDefinition[]>;
  listSkillDefinitionsByVersion?(version: string): Promise<SkillDefinition[]>;
  createSkill(input: CreatePromptSkillRequest): Promise<PromptSkillDto>;
  activateSkillVersion(skillId: string, version: string): Promise<PromptSkillDto>;
}

function rowToDto(row: PromptSkillRow): PromptSkillDto {
  return {
    id: row.id,
    skillId: row.skill_id,
    version: row.version,
    name: row.name,
    category: row.category,
    status: row.status,
    priority: row.priority,
    triggerDsl: row.trigger_dsl,
    promptBlockEn: row.prompt_block_en,
    counterExamplesEn: row.counter_examples_en ?? '',
    incompatibleSkills: Array.isArray(row.incompatible_skills) ? row.incompatible_skills : [],
    maxTokens: row.max_tokens,
    parentVersion: row.parent_version,
    createdByRoundId: row.created_by_round_id,
    changeNotes: row.change_notes,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function dtoToSkillDefinition(dto: PromptSkillDto): SkillDefinition {
  return {
    skillId: dto.skillId,
    version: dto.version,
    name: dto.name,
    category: dto.category,
    priority: dto.priority,
    incompatibleSkills: dto.incompatibleSkills,
    triggerDsl: dto.triggerDsl as unknown as TriggerExpr,
    promptBlockEn: dto.promptBlockEn,
    counterExamplesEn: dto.counterExamplesEn,
    maxTokens: dto.maxTokens,
  };
}

function validateSkillPayload(input: {
  triggerDsl: Record<string, unknown>;
  promptBlockEn: string;
  counterExamplesEn: string;
  dynamicTickers?: readonly string[];
}): void {
  const dslErrors = validateTriggerDsl(input.triggerDsl);
  if (dslErrors.length > 0) {
    throw new AppError('VALIDATION_ERROR', `triggerDsl 校验失败: ${dslErrors.join('; ')}`, 400);
  }
  const combinedPrompt = [input.promptBlockEn, input.counterExamplesEn].filter(Boolean).join('\n');
  try {
    assertPromptAnonymized(combinedPrompt, {
      dynamicTickers: input.dynamicTickers,
      context: 'prompt-skill-write',
    });
  } catch (err) {
    throw new AppError(
      'VALIDATION_ERROR',
      err instanceof Error ? err.message : 'Skill 文本未通过匿名化安检门',
      400,
    );
  }
}

/**
 * PG decision.prompt_skills 版本化 Skill 模板库仓库：
 * - 启动自动幂等灌入 8 套 v2.0.0 种子 Skill（尊重 uq_prompt_skills_one_active 唯一索引）；
 * - 支持按状态/分类查询、创建新版本（强校验 DSL 白名单与匿名化安检门）及事务性版本切换。
 */
export class PromptSkillsRepository implements PromptSkillsStore {
  private readonly pool: Pool;
  private readonly dynamicTickersProvider?: () => readonly string[];

  constructor(pool: Pool, options: { dynamicTickersProvider?: () => readonly string[] } = {}) {
    this.pool = pool;
    this.dynamicTickersProvider = options.dynamicTickersProvider;
  }

  /** 启动自动幂等灌入 8 套默认种子 Skill（v2.0.0） */
  async seedDefaultSkills(): Promise<{ inserted: number; skipped: number }> {
    let inserted = 0;
    let skipped = 0;

    for (const skill of DEFAULT_DECISION_SKILLS_V2) {
      const existing = await this.pool.query<{ id: string }>(
        `SELECT id FROM decision.prompt_skills WHERE skill_id = $1 AND version = $2 LIMIT 1`,
        [skill.skillId, skill.version],
      );
      if (existing.rows.length > 0) {
        skipped += 1;
        continue;
      }

      const activeCheck = await this.pool.query<{ id: string }>(
        `SELECT id FROM decision.prompt_skills WHERE skill_id = $1 AND status = 'active' LIMIT 1`,
        [skill.skillId],
      );
      const targetStatus: SkillStatusDto = activeCheck.rows.length > 0 ? 'archived' : 'active';

      const res = await this.pool.query(
        `INSERT INTO decision.prompt_skills (
          skill_id, version, name, category, status, priority, trigger_dsl,
          prompt_block_en, counter_examples_en, incompatible_skills, max_tokens,
          parent_version, change_notes
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::text[], $11, NULL, $12)
        ON CONFLICT (skill_id, version) DO NOTHING`,
        [
          skill.skillId,
          skill.version,
          skill.name,
          skill.category,
          targetStatus,
          skill.priority,
          JSON.stringify(skill.triggerDsl),
          skill.promptBlockEn,
          skill.counterExamplesEn,
          [...skill.incompatibleSkills],
          skill.maxTokens,
          'Phase 3 默认 8 套正交决策 Skill 种子初始化',
        ],
      );

      if ((res.rowCount ?? 0) > 0) inserted += 1;
      else skipped += 1;
    }

    return { inserted, skipped };
  }

  async listSkills(query: PromptSkillQuery = {}): Promise<PromptSkillDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.status) {
      params.push(query.status);
      conditions.push(`status = $${params.length}`);
    }
    if (query.category) {
      params.push(query.category);
      conditions.push(`category = $${params.length}`);
    }
    if (query.skillId) {
      params.push(query.skillId);
      conditions.push(`skill_id = $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.pool.query<PromptSkillRow>(
      `SELECT * FROM decision.prompt_skills ${where}
       ORDER BY priority ASC, skill_id ASC, created_at DESC`,
      params,
    );
    return res.rows.map(rowToDto);
  }

  async listActiveSkillDefinitions(): Promise<SkillDefinition[]> {
    const active = await this.listSkills({ status: 'active' });
    return active.map(dtoToSkillDefinition);
  }

  async listSkillDefinitionsByVersion(version: string): Promise<SkillDefinition[]> {
    const res = await this.pool.query<PromptSkillRow>(
      `SELECT * FROM decision.prompt_skills
       WHERE version = $1
       ORDER BY priority ASC, skill_id ASC`,
      [version],
    );
    return res.rows.map(rowToDto).map(dtoToSkillDefinition);
  }

  async createSkill(input: CreatePromptSkillRequest): Promise<PromptSkillDto> {
    validateSkillPayload({
      triggerDsl: input.triggerDsl,
      promptBlockEn: input.promptBlockEn,
      counterExamplesEn: input.counterExamplesEn,
      dynamicTickers: this.dynamicTickersProvider?.(),
    });

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (input.status === 'active') {
        await client.query(
          `UPDATE decision.prompt_skills
           SET status = 'archived', updated_at = NOW()
           WHERE skill_id = $1 AND status = 'active'`,
          [input.skillId],
        );
      }

      const res = await client.query<PromptSkillRow>(
        `INSERT INTO decision.prompt_skills (
          skill_id, version, name, category, status, priority, trigger_dsl,
          prompt_block_en, counter_examples_en, incompatible_skills, max_tokens,
          parent_version, created_by_round_id, change_notes
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::text[], $11, $12, $13, $14)
        RETURNING *`,
        [
          input.skillId,
          input.version,
          input.name,
          input.category,
          input.status,
          input.priority,
          JSON.stringify(input.triggerDsl),
          input.promptBlockEn,
          input.counterExamplesEn,
          input.incompatibleSkills,
          input.maxTokens,
          input.parentVersion ?? null,
          input.createdByRoundId ?? null,
          input.changeNotes ?? null,
        ],
      );
      await client.query('COMMIT');
      return rowToDto(res.rows[0]!);
    } catch (err) {
      await client.query('ROLLBACK');
      const pgErr = err as { code?: string; detail?: string };
      if (pgErr.code === '23505') {
        throw new AppError(
          'CONFLICT',
          `Skill ${input.skillId}@${input.version} 已存在，已发布版本禁止原地覆盖，请派生新版本号`,
          409,
        );
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async activateSkillVersion(skillId: string, version: string): Promise<PromptSkillDto> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const targetRes = await client.query<PromptSkillRow>(
        `SELECT * FROM decision.prompt_skills WHERE skill_id = $1 AND version = $2 FOR UPDATE`,
        [skillId, version],
      );
      if (targetRes.rows.length === 0) {
        throw new AppError('NOT_FOUND', `未找到 Skill ${skillId}@${version}`, 404);
      }

      await client.query(
        `UPDATE decision.prompt_skills
         SET status = 'archived', updated_at = NOW()
         WHERE skill_id = $1 AND status = 'active' AND version <> $2`,
        [skillId, version],
      );

      const updatedRes = await client.query<PromptSkillRow>(
        `UPDATE decision.prompt_skills
         SET status = 'active', updated_at = NOW()
         WHERE skill_id = $1 AND version = $2
         RETURNING *`,
        [skillId, version],
      );
      await client.query('COMMIT');
      return rowToDto(updatedRes.rows[0]!);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

/** 内存版 Skill 仓库（供无 PG 依赖单测使用，预置 8 套 v2.0.0 默认种子 Skill） */
export function createInMemoryPromptSkillsStore(
  initialSkills: readonly SkillDefinition[] = DEFAULT_DECISION_SKILLS_V2,
): PromptSkillsStore {
  const rows: PromptSkillDto[] = initialSkills.map((s, idx) => ({
    id: `mem-skill-${idx + 1}`,
    skillId: s.skillId,
    version: s.version,
    name: s.name,
    category: s.category,
    status: 'active',
    priority: s.priority,
    triggerDsl: s.triggerDsl as unknown as Record<string, unknown>,
    promptBlockEn: s.promptBlockEn,
    counterExamplesEn: s.counterExamplesEn,
    incompatibleSkills: [...s.incompatibleSkills],
    maxTokens: s.maxTokens,
    parentVersion: null,
    createdByRoundId: null,
    changeNotes: 'in-memory seed',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }));

  return {
    async seedDefaultSkills() {
      return { inserted: 0, skipped: rows.length };
    },
    async listSkills(query = {}) {
      return rows
        .filter((r) => {
          if (query.status && r.status !== query.status) return false;
          if (query.category && r.category !== query.category) return false;
          if (query.skillId && r.skillId !== query.skillId) return false;
          return true;
        })
        .sort((a, b) => a.priority - b.priority || a.skillId.localeCompare(b.skillId));
    },
    async listActiveSkillDefinitions() {
      return rows
        .filter((r) => r.status === 'active')
        .sort((a, b) => a.priority - b.priority || a.skillId.localeCompare(b.skillId))
        .map(dtoToSkillDefinition);
    },
    async listSkillDefinitionsByVersion(version) {
      return rows
        .filter((r) => r.version === version)
        .sort((a, b) => a.priority - b.priority || a.skillId.localeCompare(b.skillId))
        .map(dtoToSkillDefinition);
    },
    async createSkill(input) {
      validateSkillPayload({
        triggerDsl: input.triggerDsl,
        promptBlockEn: input.promptBlockEn,
        counterExamplesEn: input.counterExamplesEn,
      });
      if (rows.some((r) => r.skillId === input.skillId && r.version === input.version)) {
        throw new AppError('CONFLICT', `Skill ${input.skillId}@${input.version} 已存在`, 409);
      }
      if (input.status === 'active') {
        for (const r of rows) {
          if (r.skillId === input.skillId && r.status === 'active') r.status = 'archived';
        }
      }
      const nowIso = new Date().toISOString();
      const dto: PromptSkillDto = {
        id: `mem-skill-${rows.length + 1}`,
        skillId: input.skillId,
        version: input.version,
        name: input.name,
        category: input.category,
        status: input.status,
        priority: input.priority,
        triggerDsl: input.triggerDsl,
        promptBlockEn: input.promptBlockEn,
        counterExamplesEn: input.counterExamplesEn,
        incompatibleSkills: [...input.incompatibleSkills],
        maxTokens: input.maxTokens,
        parentVersion: input.parentVersion ?? null,
        createdByRoundId: input.createdByRoundId ?? null,
        changeNotes: input.changeNotes ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      rows.push(dto);
      return dto;
    },
    async activateSkillVersion(skillId, version) {
      const target = rows.find((r) => r.skillId === skillId && r.version === version);
      if (!target) {
        throw new AppError('NOT_FOUND', `未找到 Skill ${skillId}@${version}`, 404);
      }
      for (const r of rows) {
        if (r.skillId === skillId && r.status === 'active') r.status = 'archived';
      }
      target.status = 'active';
      target.updatedAt = new Date().toISOString();
      return target;
    },
  };
}
