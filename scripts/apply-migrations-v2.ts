import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface MigrationConfig {
  pgContainer: string;
  pgUser: string;
  pgDatabase: string;
  chUrl: string;
  chUser: string;
  chPassword: string;
  chRoUser: string;
  chRoPassword: string;
  chRoPasswordFromEnv: boolean;
  skipVerify: boolean;
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const PG_MIGRATION_PATH = path.join(
  REPO_ROOT,
  'infra/postgres/init/002_data_center_and_research_v2.sql',
);
const CH_MIGRATION_PATH = path.join(
  REPO_ROOT,
  'infra/clickhouse/init/002_data_center_v2.sql',
);

const DEFAULT_CH_DEV_PASSWORD = 'echelonfi_ch_dev';
const DEFAULT_CH_RO_DEV_PASSWORD = 'echelonfi_ro_dev';

function loadConfig(): MigrationConfig {
  const skipVerify = process.argv.includes('--skip-verify');
  const chRoPasswordEnv = process.env.CH_RO_PASSWORD;

  return {
    pgContainer: process.env.PG_CONTAINER ?? 'echelonfi-postgres',
    pgUser: process.env.PG_USER ?? 'echelonfi',
    pgDatabase: process.env.PG_DATABASE ?? 'echelonfi',
    chUrl: (process.env.CH_URL ?? 'http://127.0.0.1:18123').replace(/\/+$/, ''),
    chUser: process.env.CH_USER ?? 'default',
    chPassword: process.env.CH_PASSWORD ?? DEFAULT_CH_DEV_PASSWORD,
    chRoUser: process.env.CH_RO_USER ?? 'echelon_research_ro',
    chRoPassword: chRoPasswordEnv && chRoPasswordEnv.length > 0
      ? chRoPasswordEnv
      : DEFAULT_CH_RO_DEV_PASSWORD,
    chRoPasswordFromEnv: Boolean(chRoPasswordEnv && chRoPasswordEnv.length > 0),
    skipVerify,
  };
}

/**
 * 切分 ClickHouse SQL 脚本为单条可执行语句，安全处理行注释、块注释与单引号字面量。
 */
function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;
  let inSingleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < sql.length) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        current += ch;
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (inSingleQuote) {
      current += ch;
      if (ch === '\\' && next.length > 0) {
        current += next;
        i += 2;
        continue;
      }
      if (ch === "'" && next === "'") {
        current += next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
      }
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }

  return statements;
}

function escapeSqlStringLiteral(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

function runPsql(config: MigrationConfig, sqlInput: string, extraArgs: string[] = []): string {
  const args = [
    'exec',
    '-i',
    config.pgContainer,
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    config.pgUser,
    '-d',
    config.pgDatabase,
    ...extraArgs,
  ];
  return execFileSync('docker', args, {
    input: sqlInput,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function execClickHouse(
  chUrl: string,
  user: string,
  password: string,
  query: string,
): Promise<{ ok: boolean; status: number; body: string }> {
  const res = await fetch(`${chUrl}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-ClickHouse-User': user,
      'X-ClickHouse-Key': password,
    },
    body: query,
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.text();
  return { ok: res.ok, status: res.status, body };
}

function summarizeStatement(stmt: string): string {
  const oneLine = stmt.replace(/\s+/g, ' ').trim();
  return oneLine.length > 96 ? `${oneLine.slice(0, 96)}...` : oneLine;
}

async function applyPostgresMigration(config: MigrationConfig): Promise<void> {
  const sql = fs.readFileSync(PG_MIGRATION_PATH, 'utf8');
  console.log(`[migrate:pg] 开始执行 ${path.relative(REPO_ROOT, PG_MIGRATION_PATH)} ...`);
  runPsql(config, sql, ['-q']);
  console.log('[migrate:pg] PostgreSQL 002 幂等迁移执行成功。');
}

async function applyClickHouseMigration(config: MigrationConfig): Promise<void> {
  const sql = fs.readFileSync(CH_MIGRATION_PATH, 'utf8');
  const statements = splitSqlStatements(sql);
  console.log(
    `[migrate:ch] 开始执行 ${path.relative(REPO_ROOT, CH_MIGRATION_PATH)}（共 ${statements.length} 条语句）...`,
  );

  for (let idx = 0; idx < statements.length; idx += 1) {
    const stmt = statements[idx]!;
    const result = await execClickHouse(config.chUrl, config.chUser, config.chPassword, stmt);
    if (!result.ok) {
      throw new Error(
        `ClickHouse 第 ${idx + 1}/${statements.length} 条语句执行失败 (HTTP ${result.status}): ${summarizeStatement(stmt)}\n${result.body}`,
      );
    }
  }

  // 若通过环境变量显式指定了 CH_RO_PASSWORD，则幂等同步只读账号口令（日志不回显密码）
  if (config.chRoPasswordFromEnv) {
    const escaped = escapeSqlStringLiteral(config.chRoPassword);
    const alterSql = `ALTER USER ${config.chRoUser} IDENTIFIED WITH plaintext_password BY '${escaped}'`;
    const alterRes = await execClickHouse(config.chUrl, config.chUser, config.chPassword, alterSql);
    if (!alterRes.ok) {
      throw new Error(`同步 ${config.chRoUser} 环境变量密码失败 (HTTP ${alterRes.status}): ${alterRes.body}`);
    }
    console.log(`[migrate:ch] 已通过 CH_RO_PASSWORD 环境变量同步 ${config.chRoUser} 口令（已脱敏）。`);
  }

  console.log(`[migrate:ch] ClickHouse 002 幂等迁移执行成功（${statements.length}/${statements.length}）。`);
}

async function verifyMigrations(config: MigrationConfig): Promise<void> {
  console.log('[verify] 开始执行 PostgreSQL 与 ClickHouse 结构、隔离与零破坏校验...');

  // 1. PostgreSQL 新表、索引与存量表零破坏校验
  const pgCheckSql = `
    SELECT json_build_object(
      'v2_tables', (
        SELECT json_agg(table_schema || '.' || table_name ORDER BY table_schema, table_name)
        FROM information_schema.tables
        WHERE (table_schema, table_name) IN (
          ('data_center', 'sync_watermarks'),
          ('data_center', 'slice_universe_coins'),
          ('data_center', 'intel_source_registry'),
          ('data_center', 'intel_category_taxonomy'),
          ('data_center', 'intel_asset_aliases'),
          ('radar', 'filter_rulesets'),
          ('radar', 'trader_candidates'),
          ('radar', 'candidate_pool_daily_snapshots'),
          ('decision', 'prompt_skills'),
          ('research', 'experiment_rounds')
        )
      ),
      'intel_seed_counts', json_build_object(
        'sources', (SELECT count(*) FROM data_center.intel_source_registry),
        'categories', (SELECT count(*) FROM data_center.intel_category_taxonomy),
        'aliases', (SELECT count(*) FROM data_center.intel_asset_aliases)
      ),
      'required_indexes', (
        SELECT json_agg(indexname ORDER BY indexname)
        FROM pg_indexes
        WHERE indexname IN (
          'uq_experiment_rounds_sealed_holdout_once',
          'uq_prompt_skills_one_active'
        )
      ),
      'decisions_action_check', (
        SELECT pg_get_constraintdef(oid)
        FROM pg_constraint
        WHERE conname = 'decisions_action_check'
          AND conrelid = 'decision.decisions'::regclass
      ),
      'whales_source_check', (
        SELECT pg_get_constraintdef(oid)
        FROM pg_constraint
        WHERE conname = 'whales_source_check'
          AND conrelid = 'radar.whales'::regclass
      ),
      'slice_universe_tier_check', (
        SELECT pg_get_constraintdef(oid)
        FROM pg_constraint
        WHERE conname = 'slice_universe_coins_tier_check'
          AND conrelid = 'data_center.slice_universe_coins'::regclass
      ),
      'slice_universe_v2_columns', (
        SELECT json_agg(column_name ORDER BY column_name)
        FROM information_schema.columns
        WHERE table_schema = 'data_center'
          AND table_name = 'slice_universe_coins'
          AND column_name IN (
            'dex',
            'market_type',
            'is_delisted',
            'max_leverage',
            'sz_decimals',
            'day_ntl_vlm',
            'open_interest'
          )
      ),
      'legacy_counts', json_build_object(
        'radar_whales', (SELECT count(*) FROM radar.whales),
        'decision_decisions', (SELECT count(*) FROM decision.decisions),
        'account_users', (SELECT count(*) FROM account.users),
        'account_accounts', (SELECT count(*) FROM account.accounts),
        'account_api_agents', (SELECT count(*) FROM account.api_agents),
        'account_transfers', (SELECT count(*) FROM account.transfers),
        'account_siwe_nonces', (SELECT count(*) FROM account.siwe_nonces),
        'engine_subscriptions', (SELECT count(*) FROM engine.subscriptions),
        'engine_signals', (SELECT count(*) FROM engine.signals),
        'engine_orders', (SELECT count(*) FROM engine.orders),
        'engine_executions', (SELECT count(*) FROM engine.executions)
      )
    );
  `;
  const pgJsonRaw = runPsql(config, pgCheckSql, ['-t', '-A']).trim();
  const pgReport = JSON.parse(pgJsonRaw) as {
    v2_tables: string[] | null;
    intel_seed_counts: { sources: number; categories: number; aliases: number };
    required_indexes: string[] | null;
    decisions_action_check: string | null;
    whales_source_check: string | null;
    slice_universe_tier_check: string | null;
    slice_universe_v2_columns: string[] | null;
    legacy_counts: Record<string, number>;
  };

  if ((pgReport.v2_tables?.length ?? 0) !== 10) {
    throw new Error(`PG v2 新表数量不完整: ${JSON.stringify(pgReport.v2_tables)}`);
  }
  if (
    (pgReport.intel_seed_counts?.categories ?? 0) < 8 ||
    (pgReport.intel_seed_counts?.sources ?? 0) < 11 ||
    (pgReport.intel_seed_counts?.aliases ?? 0) < 20
  ) {
    throw new Error(`PG 情报元数据种子数量异常: ${JSON.stringify(pgReport.intel_seed_counts)}`);
  }
  if ((pgReport.required_indexes?.length ?? 0) !== 2) {
    throw new Error(`PG 关键局部唯一索引缺失: ${JSON.stringify(pgReport.required_indexes)}`);
  }
  if (
    !pgReport.decisions_action_check ||
    pgReport.decisions_action_check.includes('boost') ||
    !pgReport.decisions_action_check.includes('follow') ||
    !pgReport.decisions_action_check.includes('reduce') ||
    !pgReport.decisions_action_check.includes('skip')
  ) {
    throw new Error(`PG decision.decisions action 约束异常: ${pgReport.decisions_action_check}`);
  }
  if (!pgReport.whales_source_check?.includes('trades_slice_funnel')) {
    throw new Error(`PG radar.whales source 约束未包含 trades_slice_funnel: ${pgReport.whales_source_check}`);
  }
  if (
    !pgReport.slice_universe_tier_check?.includes('full_perp_native') ||
    !pgReport.slice_universe_tier_check?.includes('full_perp_hip3')
  ) {
    throw new Error(
      `PG data_center.slice_universe_coins tier 约束未包含全量原生/HIP-3 枚举: ${pgReport.slice_universe_tier_check}`,
    );
  }
  if ((pgReport.slice_universe_v2_columns?.length ?? 0) !== 7) {
    throw new Error(
      `PG data_center.slice_universe_coins 扩展列不完整: ${JSON.stringify(pgReport.slice_universe_v2_columns)}`,
    );
  }
  if ((pgReport.legacy_counts.radar_whales ?? 0) < 68) {
    throw new Error(`PG radar.whales 存量异常: ${pgReport.legacy_counts.radar_whales}`);
  }

  // 2. ClickHouse 库表、脱敏列与旧表零破坏校验
  const chTablesRes = await execClickHouse(
    config.chUrl,
    config.chUser,
    config.chPassword,
    `
      SELECT database, name, engine
      FROM system.tables
      WHERE database IN ('echelonfi', 'echelonfi_raw')
      ORDER BY database, name
      FORMAT JSON
    `,
  );
  if (!chTablesRes.ok) {
    throw new Error(`查询 ClickHouse system.tables 失败: ${chTablesRes.body}`);
  }
  const chTablesJson = JSON.parse(chTablesRes.body) as {
    data: Array<{ database: string; name: string; engine: string }>;
  };
  const chObjectSet = new Set(chTablesJson.data.map((row) => `${row.database}.${row.name}`));
  const requiredChObjects = [
    'echelonfi.market_fills',
    'echelonfi.market_snapshots',
    'echelonfi.hl_market_trades_slice',
    'echelonfi.hl_candles',
    'echelonfi.hl_funding_rates',
    'echelonfi.hl_trader_fills',
    'echelonfi.hl_trader_ledger_updates',
    'echelonfi.hl_trader_funding_payments',
    'echelonfi.hl_trader_position_snapshots',
    'echelonfi.intel_asset_category_events',
    'echelonfi.intel_macro_indices',
    'echelonfi.user_operation_logs',
    'echelonfi.model_decisions',
    'echelonfi.model_decision_outcomes',
    'echelonfi.v_intel_media_anonymized',
    'echelonfi.v_model_decision_dataset',
    'echelonfi_raw.intel_media_items',
  ];
  const missingChObjects = requiredChObjects.filter((name) => !chObjectSet.has(name));
  if (missingChObjects.length > 0) {
    throw new Error(`ClickHouse 缺失对象: ${missingChObjects.join(', ')}`);
  }

  // 校验脱敏视图绝对不暴露原文列且包含新增 3 匿名列
  const viewColsRes = await execClickHouse(
    config.chUrl,
    config.chUser,
    config.chPassword,
    `
      SELECT name
      FROM system.columns
      WHERE database = 'echelonfi' AND table = 'v_intel_media_anonymized'
      FORMAT JSON
    `,
  );
  if (!viewColsRes.ok) {
    throw new Error(`查询脱敏视图列失败: ${viewColsRes.body}`);
  }
  const viewCols = (
    JSON.parse(viewColsRes.body) as { data: Array<{ name: string }> }
  ).data.map((col) => col.name);
  const forbiddenCols = ['raw_title', 'raw_summary', 'canonical_url'].filter((col) =>
    viewCols.includes(col),
  );
  if (forbiddenCols.length > 0) {
    throw new Error(`脱敏视图泄露禁止列: ${forbiddenCols.join(', ')}`);
  }
  const requiredNewViewCols = ['source_category', 'primary_asset', 'asset_class'].filter(
    (col) => !viewCols.includes(col),
  );
  if (requiredNewViewCols.length > 0) {
    throw new Error(`脱敏视图缺失新增匿名列: ${requiredNewViewCols.join(', ')}`);
  }

  // 校验 intel_asset_category_events 绝对不含原文列
  const aceColsRes = await execClickHouse(
    config.chUrl,
    config.chUser,
    config.chPassword,
    `
      SELECT name
      FROM system.columns
      WHERE database = 'echelonfi' AND table = 'intel_asset_category_events'
      FORMAT JSON
    `,
  );
  if (!aceColsRes.ok) {
    throw new Error(`查询 intel_asset_category_events 列失败: ${aceColsRes.body}`);
  }
  const aceCols = (
    JSON.parse(aceColsRes.body) as { data: Array<{ name: string }> }
  ).data.map((col) => col.name);
  const forbiddenAceCols = ['raw_title', 'raw_summary', 'canonical_url'].filter((col) =>
    aceCols.includes(col),
  );
  if (forbiddenAceCols.length > 0) {
    throw new Error(`intel_asset_category_events 泄露禁止列: ${forbiddenAceCols.join(', ')}`);
  }

  // 校验 model_decisions 与 v_model_decision_dataset 包含完整对话落盘列，且 user_operation_logs 列完整
  const auditColsRes = await execClickHouse(
    config.chUrl,
    config.chUser,
    config.chPassword,
    `
      SELECT table, groupArray(name) AS cols
      FROM system.columns
      WHERE database = 'echelonfi'
        AND table IN ('model_decisions', 'v_model_decision_dataset', 'user_operation_logs')
      GROUP BY table
      FORMAT JSON
    `,
  );
  if (!auditColsRes.ok) {
    throw new Error(`查询决策/操作日志表列失败: ${auditColsRes.body}`);
  }
  const auditColsMap = new Map<string, string[]>();
  for (const row of (
    JSON.parse(auditColsRes.body) as { data: Array<{ table: string; cols: string[] }> }
  ).data) {
    auditColsMap.set(row.table, row.cols);
  }
  const requiredDecisionDialogCols = [
    'user_id',
    'subscription_id',
    'assembled_prompt_input',
    'questions_json',
    'raw_response_json',
    'raw_answers_json',
    'error_message',
    'matched_skill_ids',
    'features_v2_json',
    'latency_ms',
  ];
  for (const tbl of ['model_decisions', 'v_model_decision_dataset']) {
    const cols = auditColsMap.get(tbl) ?? [];
    const missing = requiredDecisionDialogCols.filter((c) => !cols.includes(c));
    if (missing.length > 0) {
      throw new Error(`ClickHouse echelonfi.${tbl} 缺失完整对话列: ${missing.join(', ')}`);
    }
  }
  const requiredOpLogCols = [
    'event_id',
    'user_id',
    'copy_account_address',
    'subscription_id',
    'network',
    'operation_type',
    'target_entity_type',
    'target_entity_id',
    'before_state_json',
    'after_state_json',
    'context_json',
    'actor_source',
    'event_time_ms',
    'ingested_at_ms',
  ];
  const opLogCols = auditColsMap.get('user_operation_logs') ?? [];
  const missingOpCols = requiredOpLogCols.filter((c) => !opLogCols.includes(c));
  if (missingOpCols.length > 0) {
    throw new Error(`ClickHouse echelonfi.user_operation_logs 缺失列: ${missingOpCols.join(', ')}`);
  }

  // 3. echelon_research_ro 物理隔离实测
  const roViewRes = await execClickHouse(
    config.chUrl,
    config.chRoUser,
    config.chRoPassword,
    'SELECT count() AS cnt FROM echelonfi.v_intel_media_anonymized FORMAT JSON',
  );
  if (!roViewRes.ok) {
    throw new Error(
      `${config.chRoUser} 查询 echelonfi.v_intel_media_anonymized 失败 (HTTP ${roViewRes.status}): ${roViewRes.body}`,
    );
  }

  const roAceRes = await execClickHouse(
    config.chUrl,
    config.chRoUser,
    config.chRoPassword,
    'SELECT count() AS cnt FROM echelonfi.intel_asset_category_events FORMAT JSON',
  );
  if (!roAceRes.ok) {
    throw new Error(
      `${config.chRoUser} 查询 echelonfi.intel_asset_category_events 失败 (HTTP ${roAceRes.status}): ${roAceRes.body}`,
    );
  }

  const roDatasetViewRes = await execClickHouse(
    config.chUrl,
    config.chRoUser,
    config.chRoPassword,
    'SELECT count() AS cnt FROM echelonfi.v_model_decision_dataset FORMAT JSON',
  );
  if (!roDatasetViewRes.ok) {
    throw new Error(
      `${config.chRoUser} 查询 echelonfi.v_model_decision_dataset 失败 (HTTP ${roDatasetViewRes.status}): ${roDatasetViewRes.body}`,
    );
  }

  const roRawRes = await execClickHouse(
    config.chUrl,
    config.chRoUser,
    config.chRoPassword,
    'SELECT count() AS cnt FROM echelonfi_raw.intel_media_items FORMAT JSON',
  );
  if (roRawRes.ok || !roRawRes.body.includes('ACCESS_DENIED')) {
    throw new Error(
      `严重安全缺陷：${config.chRoUser} 访问 echelonfi_raw.intel_media_items 未返回 ACCESS_DENIED！(HTTP ${roRawRes.status}): ${roRawRes.body}`,
    );
  }

  console.log(
    JSON.stringify(
      {
        status: 'verified',
        postgres: {
          v2TablesCount: pgReport.v2_tables?.length ?? 0,
          intelSeedCounts: pgReport.intel_seed_counts,
          requiredIndexes: pgReport.required_indexes,
          decisionsActionCheck: pgReport.decisions_action_check,
          sliceUniverseTierCheck: pgReport.slice_universe_tier_check,
          sliceUniverseV2Columns: pgReport.slice_universe_v2_columns,
          legacyCounts: pgReport.legacy_counts,
        },
        clickhouse: {
          objectsCount: chTablesJson.data.length,
          anonymizedViewColumns: viewCols,
          assetCategoryEventsColumns: aceCols,
          modelDecisionsColumnsCount: (auditColsMap.get('model_decisions') ?? []).length,
          vModelDecisionDatasetColumnsCount: (auditColsMap.get('v_model_decision_dataset') ?? []).length,
          userOperationLogsColumnsCount: opLogCols.length,
          researchRoChecks: {
            vIntelMediaAnonymizedHttpStatus: roViewRes.status,
            intelAssetCategoryEventsHttpStatus: roAceRes.status,
            vModelDecisionDatasetHttpStatus: roDatasetViewRes.status,
            rawIntelMediaItemsHttpStatus: roRawRes.status,
            rawIntelMediaItemsDenied: roRawRes.body.includes('ACCESS_DENIED'),
          },
        },
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const config = loadConfig();
  await applyPostgresMigration(config);
  await applyClickHouseMigration(config);
  if (!config.skipVerify) {
    await verifyMigrations(config);
  }
}

main().catch((err) => {
  console.error('[apply-migrations-v2] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
