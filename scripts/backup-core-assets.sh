#!/usr/bin/env bash
set -euo pipefail

# 核心数据资产逻辑快照备份脚本（仓库外存储，带 SHA-256 校验与精确行数 manifest）。
# 覆盖：实盘/测试网跟单全链路、历史回测与逐笔轨迹、AI 决策缓存与归因、用户与账户、运行配置与归档清单。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PG_CONTAINER="${PG_CONTAINER:-echelonfi-next-postgres}"
CH_CONTAINER="${CH_CONTAINER:-echelonfi-next-clickhouse}"

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="${1:-/Users/qwusr/Documents/EchelonFi-backups/assets-${TIMESTAMP}}"
mkdir -p "$BACKUP_DIR"

PG_TABLES=(
  "engine.subscriptions"
  "engine.signals"
  "engine.orders"
  "engine.executions"
  "engine.position_allocations"
  "engine.position_epochs"
  "engine.user_builder_approvals"
  "backtest.jobs"
  "backtest.job_events"
  "backtest.job_checkpoints"
  "decision.prompt_cache"
  "decision.prompt_skills"
  "vault.users"
  "vault.accounts"
  "vault.transfers"
  "ops.runtime_configs"
  "ops.archive_manifests"
)

CH_TABLES=(
  "echelonfi.model_decisions"
  "echelonfi.model_decision_outcomes"
  "echelonfi.user_operation_logs"
)

GIT_SHA="$(git -C "$ROOT_DIR" rev-parse HEAD 2>/dev/null || echo 'unknown')"
CREATED_AT_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

PG_TABLE_ARGS=()
for tbl in "${PG_TABLES[@]}"; do
  PG_TABLE_ARGS+=(-t "$tbl")
done

echo "[backup-core-assets] 1/4 导出 PostgreSQL 核心资产表 -> ${BACKUP_DIR}/pg_core_assets.dump"
docker exec "$PG_CONTAINER" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --no-owner --no-privileges "$@"' _ "${PG_TABLE_ARGS[@]}" > "${BACKUP_DIR}/pg_core_assets.dump"

echo "[backup-core-assets] 2/4 统计 PostgreSQL 精确行数"
PG_COUNT_SQL=""
for i in "${!PG_TABLES[@]}"; do
  tbl="${PG_TABLES[$i]}"
  if [[ "$i" -gt 0 ]]; then
    PG_COUNT_SQL+=" UNION ALL "
  fi
  PG_COUNT_SQL+="SELECT '${tbl}' AS tbl, COUNT(*)::bigint AS cnt FROM ${tbl}"
done
PG_COUNTS_RAW="$(docker exec "$PG_CONTAINER" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -AtF"," -c "$1"' _ "$PG_COUNT_SQL")"

echo "[backup-core-assets] 3/4 导出 ClickHouse AI 决策与操作审计资产"
CH_COUNTS_RAW=""
for tbl in "${CH_TABLES[@]}"; do
  safe_name="${tbl//./_}"
  out_file="${BACKUP_DIR}/${safe_name}.jsonl.gz"
  docker exec "$CH_CONTAINER" clickhouse-client --query "SELECT * FROM ${tbl} FORMAT JSONEachRow" | gzip -c > "$out_file"
  cnt="$(docker exec "$CH_CONTAINER" clickhouse-client --query "SELECT count() FROM ${tbl}")"
  CH_COUNTS_RAW+="${tbl},${cnt}"$'\n'
done

echo "[backup-core-assets] 4/4 生成 manifest.json 与 SHA-256 校验清单"
BACKUP_DIR="$BACKUP_DIR" GIT_SHA="$GIT_SHA" CREATED_AT_UTC="$CREATED_AT_UTC" \
PG_COUNTS_RAW="$PG_COUNTS_RAW" CH_COUNTS_RAW="$CH_COUNTS_RAW" \
PG_CONTAINER="$PG_CONTAINER" CH_CONTAINER="$CH_CONTAINER" \
python3 - <<'PY'
import hashlib, json, os, pathlib

backup_dir = pathlib.Path(os.environ["BACKUP_DIR"])
pg_counts = {}
for line in os.environ["PG_COUNTS_RAW"].splitlines():
    line = line.strip()
    if not line:
        continue
    k, v = line.split(",", 1)
    pg_counts[k] = int(v)

ch_counts = {}
for line in os.environ["CH_COUNTS_RAW"].splitlines():
    line = line.strip()
    if not line:
        continue
    k, v = line.split(",", 1)
    ch_counts[k] = int(v)

files = []
for p in sorted(backup_dir.iterdir()):
    if not p.is_file() or p.name == "manifest.json":
        continue
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    files.append({
        "name": p.name,
        "bytes": p.stat().st_size,
        "sha256": h.hexdigest(),
    })

manifest = {
    "created_at_utc": os.environ["CREATED_AT_UTC"],
    "git_commit_sha": os.environ["GIT_SHA"],
    "postgres_container": os.environ["PG_CONTAINER"],
    "clickhouse_container": os.environ["CH_CONTAINER"],
    "postgres_row_counts": pg_counts,
    "clickhouse_row_counts": ch_counts,
    "files": files,
    "restore_instructions": {
        "postgres_single_db": (
            f"docker exec -i {os.environ['PG_CONTAINER']} sh -c "
            "'pg_restore -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" --data-only --disable-triggers --no-owner --no-privileges' "
            f"< {backup_dir}/pg_core_assets.dump"
        ),
        "clickhouse_example": (
            f"gzip -dc {backup_dir}/echelonfi_model_decisions.jsonl.gz | "
            f"docker exec -i {os.environ['CH_CONTAINER']} clickhouse-client "
            "--query 'INSERT INTO echelonfi.model_decisions FORMAT JSONEachRow'"
        ),
    },
}

out_path = backup_dir / "manifest.json"
out_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
print(f"[backup-core-assets] DONE -> {out_path}")
PY
