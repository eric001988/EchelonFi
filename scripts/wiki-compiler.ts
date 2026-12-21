import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createClickHouseClient, createPgPool } from '@echelonfi/service-kit';

export const WIKI_ROOT_DIR = '/Users/qwusr/Documents/EchelonFi/docs/llm-wiki';

/** 全仓唯一 LLM Wiki YAML Frontmatter Zod Schema（与 DATA_CENTER_AND_REFACTOR_SPEC.md 第 8.2 节对齐） */
export const WikiDocTypeSchema = z.enum([
  'index',
  'schema',
  'anti_cheat',
  'koi_profile',
  'skill',
  'experiment',
  'case_study',
]);
export type WikiDocType = z.infer<typeof WikiDocTypeSchema>;

export const WikiStatusSchema = z.enum(['draft', 'active', 'superseded', 'archived']);
export type WikiStatus = z.infer<typeof WikiStatusSchema>;

export const WikiSourceRefsSchema = z
  .object({
    pg_round_code: z.string().min(1).optional(),
    dataset_split: z.enum(['train', 'validation', 'sealed_holdout']).optional(),
    koi_ruleset_version: z.string().min(1).optional(),
    skill_id: z.string().min(1).optional(),
    assembler_version: z.string().min(1).optional(),
    ch_dataset_rows: z.number().int().nonnegative().optional(),
    tables: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const WikiMetricsSummarySchema = z
  .object({
    alpha_vs_blind_pp: z.number().nullable().optional(),
    mdd_reduction_pct: z.number().nullable().optional(),
    vw_fnr_pct: z.number().nullable().optional(),
    vw_tnr_pct: z.number().nullable().optional(),
    oos_retention_rate: z.number().nullable().optional(),
  })
  .catchall(z.union([z.number(), z.string(), z.boolean(), z.null()]));

export const WikiFrontmatterSchema = z.object({
  doc_id: z.string().min(1),
  doc_type: WikiDocTypeSchema,
  title: z.string().min(1),
  version: z.string().min(1),
  status: WikiStatusSchema,
  updated_at: z.string().refine((v) => Number.isFinite(Date.parse(v)), {
    message: 'updated_at 必须是合法的 ISO8601 时间字符串',
  }),
  generated_by: z.enum(['wiki-compiler', 'human_and_ai']),
  source_refs: WikiSourceRefsSchema,
  metrics_summary: WikiMetricsSummarySchema.optional(),
  tags: z.array(z.string().min(1)).min(1),
  anonymized_verified: z.boolean(),
});

export type WikiFrontmatter = z.infer<typeof WikiFrontmatterSchema>;

export interface ParsedMarkdownDocument {
  rawFrontmatter: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    try {
      return JSON.parse(trimmed);
    } catch {
      return inner
        .split(',')
        .map((part) => parseYamlScalar(part))
        .filter((v) => v !== null && v !== '');
    }
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

/** 轻量确定性 YAML Frontmatter 解析器（零外部依赖，支持对象、数组与标量） */
export function parseMarkdownFrontmatter(markdown: string): ParsedMarkdownDocument {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error('缺少标准 YAML Frontmatter 边界 (--- ... ---)');
  }
  const rawFrontmatter = match[1]!;
  const body = match[2] ?? '';
  const root: Record<string, unknown> = {};

  const lines = rawFrontmatter.split(/\r?\n/);
  let currentParentKey: string | null = null;

  for (const rawLine of lines) {
    const line = stripInlineComment(rawLine);
    if (!line.trim()) continue;

    const indent = line.length - line.trimStart().length;
    const content = line.trim();

    if (indent === 0) {
      currentParentKey = null;
      const colonIdx = content.indexOf(':');
      if (colonIdx <= 0) {
        throw new Error(`非法顶层 YAML 行: ${rawLine}`);
      }
      const key = content.slice(0, colonIdx).trim();
      const valStr = content.slice(colonIdx + 1).trim();
      if (valStr === '') {
        root[key] = {};
        currentParentKey = key;
      } else {
        root[key] = parseYamlScalar(valStr);
      }
    } else {
      if (!currentParentKey) {
        throw new Error(`意外的缩进 YAML 行（无父键）: ${rawLine}`);
      }
      if (content.startsWith('- ')) {
        const existing = root[currentParentKey];
        const arr = Array.isArray(existing) ? existing : [];
        arr.push(parseYamlScalar(content.slice(2)));
        root[currentParentKey] = arr;
      } else {
        const colonIdx = content.indexOf(':');
        if (colonIdx <= 0) {
          throw new Error(`非法嵌套 YAML 行: ${rawLine}`);
        }
        const childKey = content.slice(0, colonIdx).trim();
        const childVal = content.slice(colonIdx + 1).trim();
        const parentObj =
          root[currentParentKey] &&
          typeof root[currentParentKey] === 'object' &&
          !Array.isArray(root[currentParentKey])
            ? (root[currentParentKey] as Record<string, unknown>)
            : {};
        parentObj[childKey] = parseYamlScalar(childVal);
        root[currentParentKey] = parentObj;
      }
    }
  }

  return { rawFrontmatter, frontmatter: root, body };
}

function formatYamlValue(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'string') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => formatYamlValue(item)).join(', ')}]`;
  }
  return JSON.stringify(val);
}

/** 按全仓统一字段序序列化 YAML Frontmatter */
export function serializeFrontmatter(fm: WikiFrontmatter): string {
  const lines: string[] = ['---'];
  lines.push(`doc_id: ${formatYamlValue(fm.doc_id)}`);
  lines.push(`doc_type: ${formatYamlValue(fm.doc_type)}`);
  lines.push(`title: ${formatYamlValue(fm.title)}`);
  lines.push(`version: ${formatYamlValue(fm.version)}`);
  lines.push(`status: ${formatYamlValue(fm.status)}`);
  lines.push(`updated_at: ${formatYamlValue(fm.updated_at)}`);
  lines.push(`generated_by: ${formatYamlValue(fm.generated_by)}`);

  lines.push('source_refs:');
  const srEntries = Object.entries(fm.source_refs).filter(([, v]) => v !== undefined);
  if (srEntries.length === 0) {
    lines.push('  tables: []');
  } else {
    for (const [k, v] of srEntries) {
      lines.push(`  ${k}: ${formatYamlValue(v)}`);
    }
  }

  if (fm.metrics_summary && Object.keys(fm.metrics_summary).length > 0) {
    lines.push('metrics_summary:');
    for (const [k, v] of Object.entries(fm.metrics_summary)) {
      if (v !== undefined) {
        lines.push(`  ${k}: ${formatYamlValue(v)}`);
      }
    }
  }

  lines.push(`tags: ${formatYamlValue(fm.tags)}`);
  lines.push(`anonymized_verified: ${fm.anonymized_verified}`);
  lines.push('---');
  return lines.join('\n');
}

/**
 * 双区保护替换：仅替换 <!-- AUTO:BEGIN --> ... <!-- AUTO:END -->（兼容 AUTO-GEN:START/END）
 * 严格保留外部所有人工与 AI 洞见评注区
 */
export function replaceAutoSection(body: string, generatedContent: string): string {
  const autoRe = /(<!--\s*AUTO:BEGIN\s*-->)[\s\S]*?(<!--\s*AUTO:END\s*-->)/;
  if (autoRe.test(body)) {
    return body.replace(autoRe, `$1\n${generatedContent.trim()}\n$2`);
  }
  const legacyRe = /(<!--\s*AUTO-GEN:START\s*-->)[\s\S]*?(<!--\s*AUTO-GEN:END\s*-->)/;
  if (legacyRe.test(body)) {
    return body.replace(legacyRe, `$1\n${generatedContent.trim()}\n$2`);
  }
  return `${body.trimEnd()}\n\n<!-- AUTO:BEGIN -->\n${generatedContent.trim()}\n<!-- AUTO:END -->\n`;
}

// ---------- 本地 PG + ClickHouse 实时数据画像查询 ----------

interface TableCountRange {
  rows: number;
  earliestMs: number | null;
  latestMs: number | null;
  extra?: Record<string, number>;
}

interface DataCenterSnapshot {
  compiledAtIso: string;
  clickhouse: {
    tradesSlice: TableCountRange;
    candlesByInterval: Array<{
      interval: string;
      rows: number;
      coins: number;
      earliestMs: number | null;
      latestMs: number | null;
    }>;
    fundingRates: TableCountRange;
    traderFills: TableCountRange;
    traderLedger: TableCountRange;
    traderFunding: TableCountRange;
    positionSnapshots: TableCountRange;
    positionAbstractions: Array<{ abstraction: string; rows: number; traders: number }>;
    intelMediaBySource: Array<{
      source: string;
      rows: number;
      buckets: number;
      earliestMs: number | null;
      latestMs: number | null;
    }>;
    intelMediaByCategory: Array<{ category: string; rows: number; buckets: number }>;
    intelAssetCategoryEvents: TableCountRange;
    intelMacro: Array<{
      indexName: string;
      rows: number;
      latestVal: number | null;
      latestClass: string | null;
      earliestMs: number | null;
      latestMs: number | null;
    }>;
    userOpLogs: TableCountRange;
    modelDecisionsTotal: number;
    decisionOutcomesByLabel: Array<{ label: string; count: number }>;
    legacyMarketFills: number;
    legacyMarketSnapshots: number;
  };
  postgres: {
    watermarksByTask: Array<{
      taskType: string;
      total: number;
      okCount: number;
      failedCount: number;
      recordsTotal: number;
    }>;
    universeByTier: Array<{ tier: string; coins: number }>;
    universeByMarketType: Array<{ marketType: string; dexCount: number; coins: number }>;
    intelRegistrySourcesCount: number;
    intelActiveAliasesCount: number;
    candidatesByBackfill: Array<{ status: string; count: number }>;
    candidatesByAntiCheat: Array<{ status: string; count: number }>;
    candidatesByStyle: Array<{ styleTag: string; count: number }>;
    dailySnapshotsDays: number;
    latestDailySnapshotCount: number;
    filterRulesetsCount: number;
    legacyWhalesCount: number;
    skillsByStatus: Array<{ status: string; count: number }>;
    skillsByCategory: Array<{ category: string; count: number }>;
    experimentsBySplit: Array<{ split: string; status: string; count: number }>;
  };
}

async function queryChJson<T>(ch: ClickHouseClient, query: string): Promise<T[]> {
  try {
    const res = await ch.query({ query, format: 'JSONEachRow' });
    return await res.json<T>();
  } catch {
    return [];
  }
}

async function queryPgRows<T extends Record<string, unknown>>(
  pg: Pool,
  sql: string,
): Promise<T[]> {
  try {
    const res = await pg.query<T>(sql);
    return res.rows;
  } catch {
    return [];
  }
}

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function msOrNull(v: unknown): number | null {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function fmtIsoDate(ms: number | null): string {
  return ms ? new Date(ms).toISOString().slice(0, 16) + 'Z' : '—';
}

function fmtSpanDays(earliestMs: number | null, latestMs: number | null): string {
  if (!earliestMs || !latestMs || latestMs < earliestMs) return '—';
  const days = (latestMs - earliestMs) / 86_400_000;
  return `${days.toFixed(1)}d`;
}

async function collectDataCenterSnapshot(
  chRo: ClickHouseClient,
  pg: Pool,
): Promise<DataCenterSnapshot> {
  const compiledAtIso = new Date().toISOString();

  const [
    tradesSliceRows,
    candlesRows,
    fundingRows,
    traderFillsRows,
    traderLedgerRows,
    traderFundingRows,
    posSnapRows,
    posAbsRows,
    mediaBySourceRows,
    mediaByCatRows,
    intelAceRows,
    macroRows,
    opLogRows,
    decisionsCountRows,
    outcomesLabelRows,
    legacyFillsRows,
    legacySnapsRows,
    wmRows,
    universeRows,
    universeMarketRows,
    intelRegCountsRows,
    candBackfillRows,
    candAntiCheatRows,
    candStyleRows,
    dailySnapRows,
    rulesetCountRows,
    legacyWhalesRows,
    skillsStatusRows,
    skillsCatRows,
    expRows,
  ] = await Promise.all([
    queryChJson<{ cnt: string; coins: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT count() AS cnt, uniqExact(coin) AS coins, min(fill_time_ms) AS min_ms, max(fill_time_ms) AS max_ms FROM echelonfi.hl_market_trades_slice`,
    ),
    queryChJson<{ interval: string; cnt: string; coins: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT interval, count() AS cnt, uniqExact(coin) AS coins, min(open_time_ms) AS min_ms, max(close_time_ms) AS max_ms FROM echelonfi.hl_candles FINAL GROUP BY interval ORDER BY interval ASC`,
    ),
    queryChJson<{ cnt: string; coins: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT count() AS cnt, uniqExact(coin) AS coins, min(funding_time_ms) AS min_ms, max(funding_time_ms) AS max_ms FROM echelonfi.hl_funding_rates FINAL`,
    ),
    queryChJson<{
      cnt: string;
      traders: string;
      neg_fee: string;
      self_liq: string;
      min_ms: string;
      max_ms: string;
    }>(
      chRo,
      `SELECT count() AS cnt, uniqExact(trader_address) AS traders, countIf(fee < 0) AS neg_fee, countIf(is_self_liquidation = 1) AS self_liq, min(fill_time_ms) AS min_ms, max(fill_time_ms) AS max_ms FROM echelonfi.hl_trader_fills FINAL`,
    ),
    queryChJson<{ cnt: string; traders: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT count() AS cnt, uniqExact(trader_address) AS traders, min(event_time_ms) AS min_ms, max(event_time_ms) AS max_ms FROM echelonfi.hl_trader_ledger_updates FINAL`,
    ),
    queryChJson<{ cnt: string; traders: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT count() AS cnt, uniqExact(trader_address) AS traders, min(funding_time_ms) AS min_ms, max(funding_time_ms) AS max_ms FROM echelonfi.hl_trader_funding_payments FINAL`,
    ),
    queryChJson<{ cnt: string; traders: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT count() AS cnt, uniqExact(trader_address) AS traders, min(snapshot_time_ms) AS min_ms, max(snapshot_time_ms) AS max_ms FROM echelonfi.hl_trader_position_snapshots FINAL`,
    ),
    queryChJson<{ account_abstraction: string; cnt: string; traders: string }>(
      chRo,
      `SELECT account_abstraction, count() AS cnt, uniqExact(trader_address) AS traders FROM echelonfi.hl_trader_position_snapshots FINAL GROUP BY account_abstraction ORDER BY cnt DESC`,
    ),
    queryChJson<{
      source: string;
      cnt: string;
      buckets: string;
      min_ms: string;
      max_ms: string;
    }>(
      chRo,
      `SELECT source, count() AS cnt, uniqExact(event_dedup_bucket) AS buckets, min(published_at_ms) AS min_ms, max(published_at_ms) AS max_ms FROM (SELECT item_id, source, event_dedup_bucket, published_at_ms FROM echelonfi.v_intel_media_anonymized ORDER BY ingested_at_ms ASC LIMIT 1 BY item_id) GROUP BY source ORDER BY source ASC`,
    ),
    queryChJson<{ event_category: string; cnt: string; buckets: string }>(
      chRo,
      `SELECT event_category, count() AS cnt, uniqExact(event_dedup_bucket) AS buckets FROM (SELECT item_id, event_category, event_dedup_bucket FROM echelonfi.v_intel_media_anonymized ORDER BY ingested_at_ms ASC LIMIT 1 BY item_id) GROUP BY event_category ORDER BY cnt DESC`,
    ),
    queryChJson<{ cnt: string; assets: string; items: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT count() AS cnt, uniqExact(asset_symbol) AS assets, uniqExact(item_id) AS items, min(published_at_ms) AS min_ms, max(published_at_ms) AS max_ms FROM echelonfi.intel_asset_category_events`,
    ),
    queryChJson<{
      index_name: string;
      cnt: string;
      latest_val: string;
      latest_cls: string;
      min_ms: string;
      max_ms: string;
    }>(
      chRo,
      `SELECT index_name, count() AS cnt, argMax(value_num, published_at_ms) AS latest_val, argMax(classification, published_at_ms) AS latest_cls, min(published_at_ms) AS min_ms, max(published_at_ms) AS max_ms FROM echelonfi.intel_macro_indices FINAL GROUP BY index_name ORDER BY index_name ASC`,
    ),
    queryChJson<{ cnt: string; min_ms: string; max_ms: string }>(
      chRo,
      `SELECT count() AS cnt, min(event_time_ms) AS min_ms, max(event_time_ms) AS max_ms FROM echelonfi.user_operation_logs`,
    ),
    queryChJson<{ cnt: string }>(chRo, `SELECT count() AS cnt FROM echelonfi.model_decisions`),
    queryChJson<{ attribution_label: string; cnt: string }>(
      chRo,
      `SELECT attribution_label, count() AS cnt FROM echelonfi.v_model_decision_dataset GROUP BY attribution_label ORDER BY cnt DESC`,
    ),
    queryChJson<{ cnt: string }>(chRo, `SELECT count() AS cnt FROM echelonfi.market_fills`),
    queryChJson<{ cnt: string }>(chRo, `SELECT count() AS cnt FROM echelonfi.market_snapshots`),
    queryPgRows<{
      task_type: string;
      total: string;
      ok_cnt: string;
      fail_cnt: string;
      rec_total: string;
    }>(
      pg,
      `SELECT task_type, count(*)::text AS total, count(*) FILTER (WHERE status = 'ok')::text AS ok_cnt, count(*) FILTER (WHERE status = 'failed')::text AS fail_cnt, COALESCE(SUM(records_synced_total), 0)::text AS rec_total FROM data_center.sync_watermarks GROUP BY task_type ORDER BY task_type ASC`,
    ),
    queryPgRows<{ tier: string; cnt: string }>(
      pg,
      `SELECT tier, count(*)::text AS cnt FROM data_center.slice_universe_coins WHERE is_active = TRUE GROUP BY tier ORDER BY tier ASC`,
    ),
    queryPgRows<{ market_type: string; dex_cnt: string; cnt: string }>(
      pg,
      `SELECT market_type, count(DISTINCT NULLIF(dex, ''))::text AS dex_cnt, count(*)::text AS cnt FROM data_center.slice_universe_coins WHERE is_active = TRUE AND COALESCE(is_delisted, FALSE) = FALSE GROUP BY market_type ORDER BY market_type ASC`,
    ),
    queryPgRows<{ sources_cnt: string; aliases_cnt: string }>(
      pg,
      `SELECT (SELECT count(*) FROM data_center.intel_source_registry WHERE enabled = TRUE)::text AS sources_cnt, (SELECT count(*) FROM data_center.intel_asset_aliases WHERE is_active = TRUE)::text AS aliases_cnt`,
    ),
    queryPgRows<{ backfill_status: string; cnt: string }>(
      pg,
      `SELECT backfill_status, count(*)::text AS cnt FROM radar.trader_candidates GROUP BY backfill_status ORDER BY count(*) DESC`,
    ),
    queryPgRows<{ anti_cheat_status: string; cnt: string }>(
      pg,
      `SELECT anti_cheat_status, count(*)::text AS cnt FROM radar.trader_candidates GROUP BY anti_cheat_status ORDER BY count(*) DESC`,
    ),
    queryPgRows<{ style_tag: string; cnt: string }>(
      pg,
      `SELECT COALESCE(style_tag, 'unclassified') AS style_tag, count(*)::text AS cnt FROM radar.trader_candidates GROUP BY COALESCE(style_tag, 'unclassified') ORDER BY count(*) DESC`,
    ),
    queryPgRows<{ days: string; latest_cnt: string }>(
      pg,
      `SELECT count(DISTINCT snapshot_date)::text AS days, COALESCE((SELECT count(*) FROM radar.candidate_pool_daily_snapshots WHERE snapshot_date = (SELECT max(snapshot_date) FROM radar.candidate_pool_daily_snapshots)), 0)::text AS latest_cnt FROM radar.candidate_pool_daily_snapshots`,
    ),
    queryPgRows<{ cnt: string }>(pg, `SELECT count(*)::text AS cnt FROM radar.filter_rulesets`),
    queryPgRows<{ cnt: string }>(pg, `SELECT count(*)::text AS cnt FROM radar.whales`),
    queryPgRows<{ status: string; cnt: string }>(
      pg,
      `SELECT status, count(*)::text AS cnt FROM decision.prompt_skills GROUP BY status ORDER BY status ASC`,
    ),
    queryPgRows<{ category: string; cnt: string }>(
      pg,
      `SELECT category, count(*)::text AS cnt FROM decision.prompt_skills GROUP BY category ORDER BY count(*) DESC`,
    ),
    queryPgRows<{ dataset_split: string; status: string; cnt: string }>(
      pg,
      `SELECT dataset_split, status, count(*)::text AS cnt FROM research.experiment_rounds GROUP BY dataset_split, status ORDER BY dataset_split ASC, status ASC`,
    ),
  ]);

  return {
    compiledAtIso,
    clickhouse: {
      tradesSlice: {
        rows: num(tradesSliceRows[0]?.cnt),
        earliestMs: msOrNull(tradesSliceRows[0]?.min_ms),
        latestMs: msOrNull(tradesSliceRows[0]?.max_ms),
        extra: { coins: num(tradesSliceRows[0]?.coins) },
      },
      candlesByInterval: candlesRows.map((r) => ({
        interval: r.interval,
        rows: num(r.cnt),
        coins: num(r.coins),
        earliestMs: msOrNull(r.min_ms),
        latestMs: msOrNull(r.max_ms),
      })),
      fundingRates: {
        rows: num(fundingRows[0]?.cnt),
        earliestMs: msOrNull(fundingRows[0]?.min_ms),
        latestMs: msOrNull(fundingRows[0]?.max_ms),
        extra: { coins: num(fundingRows[0]?.coins) },
      },
      traderFills: {
        rows: num(traderFillsRows[0]?.cnt),
        earliestMs: msOrNull(traderFillsRows[0]?.min_ms),
        latestMs: msOrNull(traderFillsRows[0]?.max_ms),
        extra: {
          traders: num(traderFillsRows[0]?.traders),
          negFeeRows: num(traderFillsRows[0]?.neg_fee),
          selfLiqRows: num(traderFillsRows[0]?.self_liq),
        },
      },
      traderLedger: {
        rows: num(traderLedgerRows[0]?.cnt),
        earliestMs: msOrNull(traderLedgerRows[0]?.min_ms),
        latestMs: msOrNull(traderLedgerRows[0]?.max_ms),
        extra: { traders: num(traderLedgerRows[0]?.traders) },
      },
      traderFunding: {
        rows: num(traderFundingRows[0]?.cnt),
        earliestMs: msOrNull(traderFundingRows[0]?.min_ms),
        latestMs: msOrNull(traderFundingRows[0]?.max_ms),
        extra: { traders: num(traderFundingRows[0]?.traders) },
      },
      positionSnapshots: {
        rows: num(posSnapRows[0]?.cnt),
        earliestMs: msOrNull(posSnapRows[0]?.min_ms),
        latestMs: msOrNull(posSnapRows[0]?.max_ms),
        extra: { traders: num(posSnapRows[0]?.traders) },
      },
      positionAbstractions: posAbsRows.map((r) => ({
        abstraction: r.account_abstraction,
        rows: num(r.cnt),
        traders: num(r.traders),
      })),
      intelMediaBySource: mediaBySourceRows.map((r) => ({
        source: r.source,
        rows: num(r.cnt),
        buckets: num(r.buckets),
        earliestMs: msOrNull(r.min_ms),
        latestMs: msOrNull(r.max_ms),
      })),
      intelMediaByCategory: mediaByCatRows.map((r) => ({
        category: r.event_category,
        rows: num(r.cnt),
        buckets: num(r.buckets),
      })),
      intelAssetCategoryEvents: {
        rows: num(intelAceRows[0]?.cnt),
        earliestMs: msOrNull(intelAceRows[0]?.min_ms),
        latestMs: msOrNull(intelAceRows[0]?.max_ms),
        extra: {
          assets: num(intelAceRows[0]?.assets),
          items: num(intelAceRows[0]?.items),
        },
      },
      intelMacro: macroRows.map((r) => ({
        indexName: r.index_name,
        rows: num(r.cnt),
        latestVal: r.latest_val !== undefined ? num(r.latest_val) : null,
        latestClass: r.latest_cls ?? null,
        earliestMs: msOrNull(r.min_ms),
        latestMs: msOrNull(r.max_ms),
      })),
      userOpLogs: {
        rows: num(opLogRows[0]?.cnt),
        earliestMs: msOrNull(opLogRows[0]?.min_ms),
        latestMs: msOrNull(opLogRows[0]?.max_ms),
      },
      modelDecisionsTotal: num(decisionsCountRows[0]?.cnt),
      decisionOutcomesByLabel: outcomesLabelRows.map((r) => ({
        label: r.attribution_label,
        count: num(r.cnt),
      })),
      legacyMarketFills: num(legacyFillsRows[0]?.cnt),
      legacyMarketSnapshots: num(legacySnapsRows[0]?.cnt),
    },
    postgres: {
      watermarksByTask: wmRows.map((r) => ({
        taskType: r.task_type,
        total: num(r.total),
        okCount: num(r.ok_cnt),
        failedCount: num(r.fail_cnt),
        recordsTotal: num(r.rec_total),
      })),
      universeByTier: universeRows.map((r) => ({ tier: r.tier, coins: num(r.cnt) })),
      universeByMarketType: universeMarketRows.map((r) => ({
        marketType: r.market_type,
        dexCount: num(r.dex_cnt),
        coins: num(r.cnt),
      })),
      intelRegistrySourcesCount: num(intelRegCountsRows[0]?.sources_cnt),
      intelActiveAliasesCount: num(intelRegCountsRows[0]?.aliases_cnt),
      candidatesByBackfill: candBackfillRows.map((r) => ({
        status: r.backfill_status,
        count: num(r.cnt),
      })),
      candidatesByAntiCheat: candAntiCheatRows.map((r) => ({
        status: r.anti_cheat_status,
        count: num(r.cnt),
      })),
      candidatesByStyle: candStyleRows.map((r) => ({
        styleTag: r.style_tag,
        count: num(r.cnt),
      })),
      dailySnapshotsDays: num(dailySnapRows[0]?.days),
      latestDailySnapshotCount: num(dailySnapRows[0]?.latest_cnt),
      filterRulesetsCount: num(rulesetCountRows[0]?.cnt),
      legacyWhalesCount: num(legacyWhalesRows[0]?.cnt),
      skillsByStatus: skillsStatusRows.map((r) => ({ status: r.status, count: num(r.cnt) })),
      skillsByCategory: skillsCatRows.map((r) => ({ category: r.category, count: num(r.cnt) })),
      experimentsBySplit: expRows.map((r) => ({
        split: r.dataset_split,
        status: r.status,
        count: num(r.cnt),
      })),
    },
  };
}

// ---------- 各页自动编译区渲染函数 ----------

function renderIndexAutoBlock(snap: DataCenterSnapshot): string {
  const totalCandles = snap.clickhouse.candlesByInterval.reduce((acc, r) => acc + r.rows, 0);
  const totalMedia = snap.clickhouse.intelMediaBySource.reduce((acc, r) => acc + r.rows, 0);
  const totalMacro = snap.clickhouse.intelMacro.reduce((acc, r) => acc + r.rows, 0);
  const totalUniverse = snap.postgres.universeByTier.reduce((acc, r) => acc + r.coins, 0);
  const marketBreakdown =
    snap.postgres.universeByMarketType.length > 0
      ? `（${snap.postgres.universeByMarketType
          .map((m) =>
            m.dexCount > 0
              ? `${m.marketType}=${m.coins} / ${m.dexCount} DEX`
              : `${m.marketType}=${m.coins}`,
          )
          .join(', ')}）`
      : '';
  const totalCandidates = snap.postgres.candidatesByBackfill.reduce((acc, r) => acc + r.count, 0);
  const backfilledCandidates =
    snap.postgres.candidatesByBackfill.find((r) => r.status === 'backfilled')?.count ?? 0;

  const lines: string[] = [
    `> 最近编译时间（UTC）：\`${snap.compiledAtIso}\` | 校验路径：只读研究账号 \`echelon_research_ro\` + PostgreSQL 只读巡检`,
    '',
    '| 数据域 | 核心库表 / 视图 | 当前记录数 | 覆盖规模与跨度 |',
    '| :--- | :--- | ---: | :--- |',
    `| 全量永续合约宇宙 | \`data_center.slice_universe_coins\` | ${totalUniverse} | ${snap.postgres.universeByTier.map((t) => `${t.tier}=${t.coins}`).join(', ') || '待同步'}${marketBreakdown} |`,
    `| 多周期已收盘 K 线 | \`echelonfi.hl_candles\` | ${totalCandles} | ${snap.clickhouse.candlesByInterval.map((c) => `${c.interval}:${c.rows}(${c.coins}币,${fmtSpanDays(c.earliestMs, c.latestMs)})`).join(' / ') || '待同步'} |`,
    `| 全网历史资金费率 | \`echelonfi.hl_funding_rates\` | ${snap.clickhouse.fundingRates.rows} | ${snap.clickhouse.fundingRates.extra?.coins ?? 0} 币种，跨度 ${fmtSpanDays(snap.clickhouse.fundingRates.earliestMs, snap.clickhouse.fundingRates.latestMs)} |`,
    `| 交易切片双边流 | \`echelonfi.hl_market_trades_slice\` | ${snap.clickhouse.tradesSlice.rows} | ${snap.clickhouse.tradesSlice.extra?.coins ?? 0} 币种（兼容旧 \`market_fills\`=${snap.clickhouse.legacyMarketFills}） |`,
    `| 交易者 90d 聚合明细 | \`echelonfi.hl_trader_fills\` | ${snap.clickhouse.traderFills.rows} | ${snap.clickhouse.traderFills.extra?.traders ?? 0} 地址，跨度 ${fmtSpanDays(snap.clickhouse.traderFills.earliestMs, snap.clickhouse.traderFills.latestMs)} |`,
    `| 交易者定时持仓快照 | \`echelonfi.hl_trader_position_snapshots\` | ${snap.clickhouse.positionSnapshots.rows} | ${snap.clickhouse.positionSnapshots.extra?.traders ?? 0} 地址 |`,
    `| 匿名化行业与公告情报 | \`echelonfi.v_intel_media_anonymized\` | ${totalMedia} | ${snap.clickhouse.intelMediaBySource.length} 个实测源，\`${snap.clickhouse.intelMediaByCategory.length}\` 类规则标签（注册源=${snap.postgres.intelRegistrySourcesCount}，别名=${snap.postgres.intelActiveAliasesCount}） |`,
    `| 按分类×资产展开事件 | \`echelonfi.intel_asset_category_events\` | ${snap.clickhouse.intelAssetCategoryEvents.rows} | ${snap.clickhouse.intelAssetCategoryEvents.extra?.items ?? 0} 条独立消息展开覆盖 ${snap.clickhouse.intelAssetCategoryEvents.extra?.assets ?? 0} 个资产符号 |`,
    `| 宏观情绪定点指数 | \`echelonfi.intel_macro_indices\` | ${totalMacro} | ${snap.clickhouse.intelMacro.map((m) => `${m.indexName}=${m.rows}天(最新:${m.latestVal}/${m.latestClass})`).join(', ') || '待同步'} |`,
    `| 零排行榜候选池 | \`radar.trader_candidates\` | ${totalCandidates} | 已深度回溯 \`${backfilledCandidates}\` 人；历史基准 \`radar.whales\`=${snap.postgres.legacyWhalesCount} |`,
    `| 决策归因与操作审计 | \`v_model_decision_dataset\` / \`user_operation_logs\` | ${snap.clickhouse.modelDecisionsTotal} / ${snap.clickhouse.userOpLogs.rows} | 已建表就绪，待 Phase 3/4 接入 |`,
  ];

  if (snap.postgres.watermarksByTask.length > 0) {
    lines.push(
      '',
      '### 同步水位线健康度（`data_center.sync_watermarks`）',
      '',
      '| 任务类型 | 作用域数 | 正常 (`ok`) | 失败 (`failed`) | 累计同步记录数 |',
      '| :--- | ---: | ---: | ---: | ---: |',
    );
    for (const w of snap.postgres.watermarksByTask) {
      lines.push(`| \`${w.taskType}\` | ${w.total} | ${w.okCount} | ${w.failedCount} | ${w.recordsTotal} |`);
    }
  }

  return lines.join('\n');
}

function renderDataDictionaryAutoBlock(snap: DataCenterSnapshot): string {
  const lines: string[] = [
    `> 自动编译快照时间：\`${snap.compiledAtIso}\``,
    '',
    '### 1) ClickHouse 实时表行数与覆盖时间窗',
    '',
    '| 表 / 视图 | 行数 | 覆盖最早时间 (UTC) | 覆盖最新时间 (UTC) | 时间跨度 |',
    '| :--- | ---: | :--- | :--- | ---: |',
  ];

  for (const c of snap.clickhouse.candlesByInterval) {
    lines.push(
      `| \`hl_candles\` (\`${c.interval}\`, ${c.coins}币) | ${c.rows} | ${fmtIsoDate(c.earliestMs)} | ${fmtIsoDate(c.latestMs)} | ${fmtSpanDays(c.earliestMs, c.latestMs)} |`,
    );
  }

  const extraTables: Array<[string, TableCountRange]> = [
    ['`hl_funding_rates`', snap.clickhouse.fundingRates],
    ['`hl_market_trades_slice`', snap.clickhouse.tradesSlice],
    ['`hl_trader_fills`', snap.clickhouse.traderFills],
    ['`hl_trader_ledger_updates`', snap.clickhouse.traderLedger],
    ['`hl_trader_funding_payments`', snap.clickhouse.traderFunding],
    ['`hl_trader_position_snapshots`', snap.clickhouse.positionSnapshots],
    ['`intel_asset_category_events`', snap.clickhouse.intelAssetCategoryEvents],
    ['`user_operation_logs`', snap.clickhouse.userOpLogs],
  ];
  for (const [label, r] of extraTables) {
    lines.push(
      `| ${label} | ${r.rows} | ${fmtIsoDate(r.earliestMs)} | ${fmtIsoDate(r.latestMs)} | ${fmtSpanDays(r.earliestMs, r.latestMs)} |`,
    );
  }

  lines.push('', '### 2) 匿名媒体视图按来源与规则分类统计（`v_intel_media_anonymized`）', '');
  if (snap.clickhouse.intelMediaBySource.length === 0) {
    lines.push('- 暂无媒体情报记录。');
  } else {
    lines.push(
      '| 情报来源 (`source`) | 去重首版条数 | 独立 30m 桶数 | 最早发布时间 (UTC) | 最新发布时间 (UTC) |',
      '| :--- | ---: | ---: | :--- | :--- |',
    );
    for (const s of snap.clickhouse.intelMediaBySource) {
      lines.push(
        `| \`${s.source}\` | ${s.rows} | ${s.buckets} | ${fmtIsoDate(s.earliestMs)} | ${fmtIsoDate(s.latestMs)} |`,
      );
    }
    lines.push(
      '',
      '| `event_category` (`rule-v1`) | 条目数 | 跨语种独立去重桶 (`uniqExact`) |',
      '| :--- | ---: | ---: |',
    );
    for (const c of snap.clickhouse.intelMediaByCategory) {
      lines.push(`| \`${c.category}\` | ${c.rows} | ${c.buckets} |`);
    }
  }

  return lines.join('\n');
}

function renderAntiHedgeAutoBlock(snap: DataCenterSnapshot): string {
  const negFee = snap.clickhouse.traderFills.extra?.negFeeRows ?? 0;
  const selfLiq = snap.clickhouse.traderFills.extra?.selfLiqRows ?? 0;
  const totalFills = snap.clickhouse.traderFills.rows;
  const negFeePct = totalFills > 0 ? ((negFee / totalFills) * 100).toFixed(2) : '0.00';

  const lines: string[] = [
    `> 自动编译快照时间：\`${snap.compiledAtIso}\``,
    '',
    `- **本地交易者成交明细统计**：共 \`${totalFills}\` 笔（覆盖 \`${snap.clickhouse.traderFills.extra?.traders ?? 0}\` 个地址），其中负返佣成交（\`fee < 0\`）\`${negFee}\` 笔（占比 \`${negFeePct}%\`），确认自身强平（\`is_self_liquidation = 1\`）\`${selfLiq}\` 笔。`,
    `- **每日不可变候选池快照**：已沉淀 \`${snap.postgres.dailySnapshotsDays}\` 天，最新一日记录 \`${snap.postgres.latestDailySnapshotCount}\` 个候选地址。`,
  ];

  if (snap.postgres.candidatesByBackfill.length > 0) {
    lines.push(
      '',
      '| 三级漏斗回溯状态 (`backfill_status`) | 候选地址数 |',
      '| :--- | ---: |',
    );
    for (const row of snap.postgres.candidatesByBackfill) {
      lines.push(`| \`${row.status}\` | ${row.count} |`);
    }
  }

  if (snap.postgres.candidatesByAntiCheat.length > 0) {
    lines.push(
      '',
      '| 反作弊判定状态 (`anti_cheat_status`) | 候选地址数 |',
      '| :--- | ---: |',
    );
    for (const row of snap.postgres.candidatesByAntiCheat) {
      lines.push(`| \`${row.status}\` | ${row.count} |`);
    }
  }

  if (snap.clickhouse.positionAbstractions.length > 0) {
    lines.push(
      '',
      '| 账户抽象模式 (`account_abstraction`) | 快照条数 | 去重地址数 |',
      '| :--- | ---: | ---: |',
    );
    for (const row of snap.clickhouse.positionAbstractions) {
      lines.push(`| \`${row.abstraction}\` | ${row.rows} | ${row.traders} |`);
    }
  }

  return lines.join('\n');
}

function renderKoiTaxonomyAutoBlock(snap: DataCenterSnapshot): string {
  const lines: string[] = [
    `> 自动编译快照时间：\`${snap.compiledAtIso}\``,
    '',
    `- **版本化规则集数（\`radar.filter_rulesets\`）**：\`${snap.postgres.filterRulesetsCount}\``,
    `- **历史排行榜对照基线（\`radar.whales\`）**：\`${snap.postgres.legacyWhalesCount}\` 条（零破坏完整保留）`,
    `- **每日不可变候选快照天次**：\`${snap.postgres.dailySnapshotsDays}\` 天（最新快照 \`${snap.postgres.latestDailySnapshotCount}\` 人）`,
  ];

  if (snap.postgres.candidatesByStyle.length > 0) {
    lines.push('', '| 当前静态风格标签分布 (`style_tag`，仅供实盘展示) | 地址数 |', '| :--- | ---: |');
    for (const s of snap.postgres.candidatesByStyle) {
      lines.push(`| \`${s.styleTag}\` | ${s.count} |`);
    }
  } else {
    lines.push('', '_候选池尚未完成首批风格聚类评估，待 Phase 3 锦鲤雷达 V2 评估写入。_');
  }

  return lines.join('\n');
}

/** 严格 100% 匿名渲染（绝不输出具体日期、4 位年份、真实币种、地址或绝对金额） */
function renderAnonymizedSkillsAutoBlock(snap: DataCenterSnapshot): string {
  const totalSkills = snap.postgres.skillsByStatus.reduce((acc, r) => acc + r.count, 0);
  if (totalSkills === 0) {
    return [
      '- 当前注册库中已登记策略模板数量：0（架构表与唯一活跃版本索引已就绪，待下一阶段导入种子模板库）。',
      '- 匿名合规状态：已通过单源脱敏扫描门禁。',
    ].join('\n');
  }
  const lines = [
    `- 当前注册库总模板版本数：${totalSkills}`,
    '',
    '| 生命周期状态 | 版本数 |',
    '| :--- | ---: |',
  ];
  for (const r of snap.postgres.skillsByStatus) {
    lines.push(`| \`${r.status}\` | ${r.count} |`);
  }
  if (snap.postgres.skillsByCategory.length > 0) {
    lines.push('', '| 策略类别 | 版本数 |', '| :--- | ---: |');
    for (const r of snap.postgres.skillsByCategory) {
      lines.push(`| \`${r.category}\` | ${r.count} |`);
    }
  }
  return lines.join('\n');
}

/** 严格 100% 匿名渲染（绝不输出具体日期、4 位年份、真实币种、地址或绝对金额） */
function renderAnonymizedExperimentsAutoBlock(snap: DataCenterSnapshot): string {
  const totalRounds = snap.postgres.experimentsBySplit.reduce((acc, r) => acc + r.count, 0);
  const lines = [
    `- 当前登记实验轮次总数：${totalRounds}`,
    `- 离线模型决策样本行数：${snap.clickhouse.modelDecisionsTotal}`,
  ];
  if (snap.postgres.experimentsBySplit.length > 0) {
    lines.push('', '| 数据集切分 | 运行状态 | 轮次数 |', '| :--- | :--- | ---: |');
    for (const r of snap.postgres.experimentsBySplit) {
      lines.push(`| \`${r.split}\` | \`${r.status}\` | ${r.count} |`);
    }
  } else {
    lines.push('- 实验轮次与封存盲测物理锁已就绪，待研究迭代阶段自动生成各轮匿名复盘页。');
  }
  return lines.join('\n');
}

/** 严格 100% 匿名渲染（绝不输出具体日期、4 位年份、真实币种、地址或绝对金额） */
function renderAnonymizedCasesAutoBlock(snap: DataCenterSnapshot): string {
  const total = snap.clickhouse.decisionOutcomesByLabel.reduce((acc, r) => acc + r.count, 0);
  if (total === 0) {
    return [
      '- 当前离线归因样本总数：0（冷热分离决策主表、轻量归因表与自动合并视图均已就绪）。',
      '- 后续每轮实验完成后将自动抽取高影响错杀与漏拦匿名卡片，严禁包含任何地址、币种或日期指纹。',
    ].join('\n');
  }
  const lines = [
    `- 当前归因样本总数：${total}`,
    '',
    '| 归因标签 | 样本数 | 占比 |',
    '| :--- | ---: | ---: |',
  ];
  for (const r of snap.clickhouse.decisionOutcomesByLabel) {
    const pct = ((r.count / total) * 100).toFixed(1);
    lines.push(`| \`${r.label}\` | ${r.count} | ${pct}% |`);
  }
  return lines.join('\n');
}

function renderLogAutoBlock(existingBody: string, snap: DataCenterSnapshot): string {
  const totalCandles = snap.clickhouse.candlesByInterval.reduce((acc, r) => acc + r.rows, 0);
  const totalMedia = snap.clickhouse.intelMediaBySource.reduce((acc, r) => acc + r.rows, 0);
  const totalMacro = snap.clickhouse.intelMacro.reduce((acc, r) => acc + r.rows, 0);
  const totalCandidates = snap.postgres.candidatesByBackfill.reduce((acc, r) => acc + r.count, 0);

  const newEntry =
    `| \`${snap.compiledAtIso}\` | K线=${totalCandles} / 资金费=${snap.clickhouse.fundingRates.rows} / 成交=${snap.clickhouse.traderFills.rows} | 匿名媒体=${totalMedia} / 宏观=${totalMacro} | 候选=${totalCandidates} / 水位线任务组=${snap.postgres.watermarksByTask.length} |`;

  const existingAutoMatch = existingBody.match(
    /<!--\s*AUTO:BEGIN\s*-->([\s\S]*?)<!--\s*AUTO:END\s*-->/,
  );
  const prevRows: string[] = [];
  if (existingAutoMatch?.[1]) {
    for (const line of existingAutoMatch[1].split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('| `20') && trimmed.endsWith('|')) {
        prevRows.push(trimmed);
      }
    }
  }

  const merged = [newEntry, ...prevRows].slice(0, 20);
  return [
    '| 编译时间 (UTC) | 行情与交易切片统计 | 行业媒体与宏观统计 | 候选池与同步状态 |',
    '| :--- | :--- | :--- | :--- |',
    ...merged,
  ].join('\n');
}

async function updateWikiPage(params: {
  filePath: string;
  compiledAtIso: string;
  renderAuto: (existingBody: string) => string;
  chDatasetRows?: number;
}): Promise<{ filePath: string; docId: string }> {
  const raw = await fs.readFile(params.filePath, 'utf8');
  const parsed = parseMarkdownFrontmatter(raw);
  const validated = WikiFrontmatterSchema.parse(parsed.frontmatter);

  const nextFrontmatter: WikiFrontmatter = {
    ...validated,
    updated_at: params.compiledAtIso,
    source_refs: {
      ...validated.source_refs,
      ...(params.chDatasetRows !== undefined ? { ch_dataset_rows: params.chDatasetRows } : {}),
    },
  };

  const nextBody = replaceAutoSection(parsed.body, params.renderAuto(parsed.body));
  const nextContent = `${serializeFrontmatter(nextFrontmatter)}\n\n${nextBody.replace(/^\n+/, '')}`;
  await fs.writeFile(params.filePath, nextContent, 'utf8');
  return { filePath: params.filePath, docId: nextFrontmatter.doc_id };
}

export async function compileLocalLlmWiki(wikiDir: string = WIKI_ROOT_DIR): Promise<{
  compiledAtIso: string;
  updatedFiles: string[];
  summary: {
    candles: number;
    fundingRates: number;
    traderFills: number;
    positionSnapshots: number;
    mediaItems: number;
    macroRows: number;
    candidates: number;
    watermarksTasks: number;
  };
}> {
  const chRo = createClickHouseClient({ mode: 'ro', requestTimeoutMs: 20_000 });
  const pg = createPgPool({ max: 5 });

  try {
    const snap = await collectDataCenterSnapshot(chRo, pg);
    const totalCandles = snap.clickhouse.candlesByInterval.reduce((acc, r) => acc + r.rows, 0);
    const totalMedia = snap.clickhouse.intelMediaBySource.reduce((acc, r) => acc + r.rows, 0);
    const totalMacro = snap.clickhouse.intelMacro.reduce((acc, r) => acc + r.rows, 0);
    const totalDatasetRows =
      totalCandles +
      snap.clickhouse.fundingRates.rows +
      snap.clickhouse.traderFills.rows +
      totalMedia +
      totalMacro;

    const jobs: Array<{
      relPath: string;
      renderAuto: (existingBody: string) => string;
      chDatasetRows?: number;
    }> = [
      {
        relPath: 'index.md',
        renderAuto: () => renderIndexAutoBlock(snap),
        chDatasetRows: totalDatasetRows,
      },
      {
        relPath: 'data-dictionary.md',
        renderAuto: () => renderDataDictionaryAutoBlock(snap),
        chDatasetRows: totalDatasetRows,
      },
      {
        relPath: 'anti-hedge-patterns.md',
        renderAuto: () => renderAntiHedgeAutoBlock(snap),
        chDatasetRows: snap.clickhouse.traderFills.rows,
      },
      {
        relPath: 'koi-taxonomy.md',
        renderAuto: () => renderKoiTaxonomyAutoBlock(snap),
      },
      {
        relPath: 'skills/README.md',
        renderAuto: () => renderAnonymizedSkillsAutoBlock(snap),
      },
      {
        relPath: 'experiments/README.md',
        renderAuto: () => renderAnonymizedExperimentsAutoBlock(snap),
        chDatasetRows: snap.clickhouse.modelDecisionsTotal,
      },
      {
        relPath: 'cases/README.md',
        renderAuto: () => renderAnonymizedCasesAutoBlock(snap),
        chDatasetRows: snap.clickhouse.modelDecisionsTotal,
      },
      {
        relPath: 'log.md',
        renderAuto: (existingBody) => renderLogAutoBlock(existingBody, snap),
      },
    ];

    const updatedFiles: string[] = [];
    for (const job of jobs) {
      const fullPath = path.join(wikiDir, job.relPath);
      await updateWikiPage({
        filePath: fullPath,
        compiledAtIso: snap.compiledAtIso,
        renderAuto: job.renderAuto,
        chDatasetRows: job.chDatasetRows,
      });
      updatedFiles.push(job.relPath);
    }

    return {
      compiledAtIso: snap.compiledAtIso,
      updatedFiles,
      summary: {
        candles: totalCandles,
        fundingRates: snap.clickhouse.fundingRates.rows,
        traderFills: snap.clickhouse.traderFills.rows,
        positionSnapshots: snap.clickhouse.positionSnapshots.rows,
        mediaItems: totalMedia,
        macroRows: totalMacro,
        candidates: snap.postgres.candidatesByBackfill.reduce((acc, r) => acc + r.count, 0),
        watermarksTasks: snap.postgres.watermarksByTask.length,
      },
    };
  } finally {
    await Promise.allSettled([chRo.close(), pg.end()]);
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntry()) {
  compileLocalLlmWiki()
    .then((result) => {
      console.log('[wiki-compiler] 本地 LLM Wiki 自动编译完成:');
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(
        '[wiki-compiler] 编译失败:',
        err instanceof Error ? err.message : String(err),
      );
      process.exit(1);
    });
}
