import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ClickHouseClient } from '@clickhouse/client';

/** 离线缓存合法运行模式（实盘 live / shadow 严禁跨信号命中缓存！） */
export type OfflineCacheMode =
  | 'backtest_train'
  | 'backtest_val'
  | 'backtest_holdout'
  | 'research_lab';

const ALLOWED_OFFLINE_MODES = new Set<string>([
  'backtest_train',
  'backtest_val',
  'backtest_holdout',
  'research_lab',
]);

export interface DecisionCacheKeyInput {
  modelName: string;
  questionsVersion: string;
  promptHash: string;
}

export interface CachedGeminiDecisionEntry {
  cacheKey: string;
  modelName: string;
  questionsVersion: string;
  promptHash: string;
  rawAnswers: Record<string, unknown>;
  rawResponseJson: string;
  latencyMs: number;
  cachedAtMs: number;
  source: 'memory' | 'file' | 'clickhouse';
}

export interface OfflineGeminiCacheStats {
  hits: number;
  misses: number;
  chHits: number;
  writes: number;
  size: number;
  filePath: string | null;
}

export interface OfflineGeminiCacheOptions {
  /** 本地 JSONL 持久化文件路径（传 null 仅使用内存缓存） */
  filePath?: string | null;
  /** 可选只读 ClickHouse 客户端，用于跨进程/跨机器从 echelonfi.model_decisions 预热历史成功响应 */
  chReadOnly?: ClickHouseClient | null;
  /** 默认允许的最大内存条目数（防止无限膨胀） */
  maxEntries?: number;
}

/**
 * 计算严格幂等缓存键：sha256(`${modelName}:${questionsVersion}:${promptHash}`)
 */
export function computeDecisionCacheKey(input: DecisionCacheKeyInput): string {
  const payload = `${input.modelName.trim()}:${input.questionsVersion.trim()}:${input.promptHash.trim()}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * 红线护栏：仅允许离线研究/回测模式使用 promptHash 幂等缓存，实盘 live/shadow 一律阻断！
 */
export function assertOfflineCacheMode(mode: string): asserts mode is OfflineCacheMode {
  if (!ALLOWED_OFFLINE_MODES.has(mode)) {
    throw new Error(
      `安全红线阻断：promptHash 幂等缓存仅允许用于离线研究与回测模式（${[...ALLOWED_OFFLINE_MODES].join('|')}），严禁用于 mode=${mode}`,
    );
  }
}

/**
 * 离线 `promptHash` 幂等 Gemini 响应缓存：
 * - 缓存键严格为 sha256(model:questionsVersion:promptHash)；
 * - 支持本地 JSONL 持久化 + 可选 ClickHouse 只读历史回查；
 * - 保证 Phase 4 多轮消融与对比实验 100% 确定性复现并节省配额。
 */
export class OfflineGeminiDecisionCache {
  private readonly filePath: string | null;
  private readonly chReadOnly: ClickHouseClient | null;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CachedGeminiDecisionEntry>();
  private loadedFromFile = false;
  private hits = 0;
  private misses = 0;
  private chHits = 0;
  private writes = 0;

  constructor(options: OfflineGeminiCacheOptions = {}) {
    this.filePath =
      options.filePath === undefined
        ? path.resolve(process.cwd(), '.cache', 'gemini-decision-cache.jsonl')
        : options.filePath;
    this.chReadOnly = options.chReadOnly ?? null;
    this.maxEntries = Math.max(100, options.maxEntries ?? 50_000);
  }

  private ensureFileLoaded(): void {
    if (this.loadedFromFile) return;
    this.loadedFromFile = true;
    if (!this.filePath || !fs.existsSync(this.filePath)) return;

    const raw = fs.readFileSync(this.filePath, 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const parsed = JSON.parse(s) as Partial<CachedGeminiDecisionEntry>;
        if (
          typeof parsed.cacheKey === 'string' &&
          typeof parsed.modelName === 'string' &&
          typeof parsed.questionsVersion === 'string' &&
          typeof parsed.promptHash === 'string' &&
          parsed.rawAnswers &&
          typeof parsed.rawAnswers === 'object'
        ) {
          this.putInMemory({
            cacheKey: parsed.cacheKey,
            modelName: parsed.modelName,
            questionsVersion: parsed.questionsVersion,
            promptHash: parsed.promptHash,
            rawAnswers: parsed.rawAnswers as Record<string, unknown>,
            rawResponseJson:
              typeof parsed.rawResponseJson === 'string'
                ? parsed.rawResponseJson
                : JSON.stringify(parsed.rawAnswers),
            latencyMs: Number.isFinite(Number(parsed.latencyMs)) ? Number(parsed.latencyMs) : 0,
            cachedAtMs: Number.isFinite(Number(parsed.cachedAtMs)) ? Number(parsed.cachedAtMs) : 0,
            source: 'file',
          });
        }
      } catch {
        // 忽略尾部半行损坏记录，不影响已有完整条目
      }
    }
  }

  private putInMemory(entry: CachedGeminiDecisionEntry): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(entry.cacheKey)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(entry.cacheKey, entry);
  }

  private appendToFile(entry: CachedGeminiDecisionEntry): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const line = JSON.stringify({
      cacheKey: entry.cacheKey,
      modelName: entry.modelName,
      questionsVersion: entry.questionsVersion,
      promptHash: entry.promptHash,
      rawAnswers: entry.rawAnswers,
      rawResponseJson: entry.rawResponseJson,
      latencyMs: entry.latencyMs,
      cachedAtMs: entry.cachedAtMs,
    });
    fs.appendFileSync(this.filePath, `${line}\n`, 'utf8');
  }

  /**
   * 同步查内存/本地文件缓存
   */
  getSync(keyInput: DecisionCacheKeyInput, mode: string): CachedGeminiDecisionEntry | null {
    assertOfflineCacheMode(mode);
    this.ensureFileLoaded();
    const cacheKey = computeDecisionCacheKey(keyInput);
    const hit = this.entries.get(cacheKey);
    if (hit) {
      this.hits += 1;
      return hit;
    }
    return null;
  }

  /**
   * 异步查缓存（顺序：内存/本地文件 -> 可选 ClickHouse 离线历史记录）
   */
  async get(
    keyInput: DecisionCacheKeyInput,
    mode: string,
  ): Promise<CachedGeminiDecisionEntry | null> {
    assertOfflineCacheMode(mode);
    this.ensureFileLoaded();
    const cacheKey = computeDecisionCacheKey(keyInput);
    const memHit = this.entries.get(cacheKey);
    if (memHit) {
      this.hits += 1;
      return memHit;
    }

    if (this.chReadOnly) {
      try {
        const res = await this.chReadOnly.query({
          query: `
            SELECT
              raw_answers_json,
              raw_response_json,
              latency_ms,
              created_at_ms
            FROM echelonfi.model_decisions
            WHERE model_name = {modelName:String}
              AND questions_schema_version = {questionsVersion:String}
              AND prompt_hash = {promptHash:String}
              AND model_status = 'ok'
              AND mode IN ('backtest_train', 'backtest_val', 'backtest_holdout', 'research_lab')
            ORDER BY created_at_ms DESC
            LIMIT 1
          `,
          query_params: {
            modelName: keyInput.modelName,
            questionsVersion: keyInput.questionsVersion,
            promptHash: keyInput.promptHash,
          },
          format: 'JSONEachRow',
        });
        const rows = (await res.json()) as Array<{
          raw_answers_json: string;
          raw_response_json: string;
          latency_ms: number;
          created_at_ms: string | number;
        }>;
        const row = rows[0];
        if (row && row.raw_answers_json) {
          const parsedAnswers = JSON.parse(row.raw_answers_json) as Record<string, unknown>;
          const entry: CachedGeminiDecisionEntry = {
            cacheKey,
            modelName: keyInput.modelName,
            questionsVersion: keyInput.questionsVersion,
            promptHash: keyInput.promptHash,
            rawAnswers: parsedAnswers,
            rawResponseJson: row.raw_response_json || row.raw_answers_json,
            latencyMs: Number(row.latency_ms ?? 0),
            cachedAtMs: Number(row.created_at_ms ?? Date.now()),
            source: 'clickhouse',
          };
          this.putInMemory(entry);
          this.hits += 1;
          this.chHits += 1;
          return entry;
        }
      } catch {
        // ClickHouse 回查失败不影响离线回测主流程，视为未命中
      }
    }

    this.misses += 1;
    return null;
  }

  /**
   * 写入缓存（幂等，仅允许在离线模式且模型返回 ok 时写入）
   */
  set(
    keyInput: DecisionCacheKeyInput,
    value: {
      rawAnswers: Record<string, unknown>;
      rawResponseJson?: string;
      latencyMs: number;
      cachedAtMs?: number;
    },
    mode: string,
  ): CachedGeminiDecisionEntry {
    assertOfflineCacheMode(mode);
    this.ensureFileLoaded();
    const cacheKey = computeDecisionCacheKey(keyInput);
    const existing = this.entries.get(cacheKey);
    if (existing) {
      return existing;
    }

    const entry: CachedGeminiDecisionEntry = {
      cacheKey,
      modelName: keyInput.modelName,
      questionsVersion: keyInput.questionsVersion,
      promptHash: keyInput.promptHash,
      rawAnswers: value.rawAnswers,
      rawResponseJson: value.rawResponseJson ?? JSON.stringify(value.rawAnswers),
      latencyMs: value.latencyMs,
      cachedAtMs: value.cachedAtMs ?? Date.now(),
      source: 'memory',
    };
    this.putInMemory(entry);
    this.appendToFile(entry);
    this.writes += 1;
    return entry;
  }

  getStats(): OfflineGeminiCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      chHits: this.chHits,
      writes: this.writes,
      size: this.entries.size,
      filePath: this.filePath,
    };
  }

  clearMemory(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
    this.chHits = 0;
    this.writes = 0;
  }
}
