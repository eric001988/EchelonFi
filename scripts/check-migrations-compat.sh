#!/usr/bin/env bash
set -euo pipefail

# 数据库迁移 Expand-Contract 兼容性门禁：
# 默认 Expand 模式阻断破坏性 DDL 与阻塞建索引操作；
# 仅在显式设置 CONTRACT_APPROVED=true 时放行 DROP/RENAME/ALTER TYPE 删改。
# 受保护核心资产表（历史回测与实盘跟单等）为不可豁免红线，即使 CONTRACT_APPROVED=true 也不放行 DROP/TRUNCATE/DELETE FROM。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PG_DIR="$ROOT_DIR/backend/migrations/postgres"
CH_DIR="$ROOT_DIR/backend/migrations/clickhouse"
CONTRACT_APPROVED="${CONTRACT_APPROVED:-false}"

FAILED=0

PG_PROTECTED_TABLES_REGEX='(engine\.(subscriptions|signals|orders|executions|position_allocations|position_epochs)|backtest\.(jobs|job_events|job_checkpoints)|decision\.(prompt_cache|prompt_skills)|vault\.(users|accounts|transfers)|ops\.archive_manifests)\b'
CH_PROTECTED_TABLES_REGEX='((echelonfi\.)?(model_decisions|model_decision_outcomes|user_operation_logs))\b'

strip_sql_comments() {
  # 移除 -- 单行注释（保留行号便于定位，空行不折叠）
  sed -E 's/--.*$//' "$1"
}

check_protected_assets() {
  local file="$1"
  local rel="$2"
  local tables_regex="$3"
  local kind="$4"

  # 仅检查 -- +goose Up 段（剥离 -- +goose Down 初始回滚骨架），再逐语句拦截对受保护核心资产表的破坏性操作
  local hits
  hits="$(
    PROTECTED_RE="$tables_regex" python3 - "$file" <<'PY'
import os, re, sys
from pathlib import Path

raw = Path(sys.argv[1]).read_text(encoding="utf-8")
protected_re = re.compile(os.environ["PROTECTED_RE"], re.IGNORECASE)

# 仅保留 -- +goose Up 段（遇到 -- +goose Down 截断；若文件无 +goose Down 则检查全文）
parts = re.split(r"(?im)^\s*--\s*\+goose\s+Down\b", raw, maxsplit=1)
target = parts[0]

# 去除单行注释后再按分号切分语句
lines = [re.sub(r"--.*$", "", ln) for ln in target.splitlines()]
cleaned = "\n".join(lines)

for stmt in cleaned.split(";"):
    norm = re.sub(r"\s+", " ", stmt).strip()
    if not norm:
        continue
    if re.search(r"\b(DROP\s+TABLE|TRUNCATE(\s+TABLE)?|DELETE\s+FROM)\b", norm, re.IGNORECASE):
        if protected_re.search(norm):
            print(norm[:240])
PY
  )"
  if [[ -n "$hits" ]]; then
    echo "[check-migrations-compat] FAIL (${kind} 不可豁免核心资产表保护): $rel" >&2
    printf '%s\n' "$hits" >&2
    echo "  -> 历史回测与实盘跟单数据属 AI 自主进化不可丢弃核心资产，仅允许向后兼容增量演进（即使 CONTRACT_APPROVED=true 亦禁止 DROP/TRUNCATE/DELETE FROM）。" >&2
    FAILED=1
  fi
}

check_postgres_file() {
  local file="$1"
  local rel="${file#"$ROOT_DIR"/}"
  local cleaned
  cleaned="$(strip_sql_comments "$file")"

  check_protected_assets "$file" "$rel" "$PG_PROTECTED_TABLES_REGEX" "PG"

  if [[ "$CONTRACT_APPROVED" != "true" ]]; then
    local breaking_hits
    breaking_hits="$(printf '%s\n' "$cleaned" | rg -in '\b(DROP\s+COLUMN|RENAME\s+COLUMN|ALTER\s+(COLUMN\s+[^;]+\s+)?TYPE)\b' || true)"
    if [[ -n "$breaking_hits" ]]; then
      echo "[check-migrations-compat] FAIL (PG Expand 阻断删改): $rel" >&2
      printf '%s\n' "$breaking_hits" >&2
      echo "  -> 如属独立 Contract 阶段，请经评审后使用 CONTRACT_APPROVED=true 放行。" >&2
      FAILED=1
    fi
  fi

  # 检查跨行 CREATE [UNIQUE] INDEX 是否缺少 CONCURRENTLY
  local bad_index
  bad_index="$(
    printf '%s\n' "$cleaned" | rg -iU '\bCREATE\s+(UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY\b)' --pcre2 || true
  )"
  if [[ -n "$bad_index" ]]; then
    echo "[check-migrations-compat] FAIL (PG CREATE INDEX 缺少 CONCURRENTLY): $rel" >&2
    printf '%s\n' "$bad_index" >&2
    FAILED=1
  fi
}

check_clickhouse_file() {
  local file="$1"
  local rel="${file#"$ROOT_DIR"/}"

  if ! rg -iq '^\s*--\s*\+goose\s+NO\s+TRANSACTION\b' "$file"; then
    echo "[check-migrations-compat] FAIL (CH 迁移缺少 '-- +goose NO TRANSACTION'): $rel" >&2
    FAILED=1
  fi

  local cleaned
  cleaned="$(strip_sql_comments "$file")"
  check_protected_assets "$file" "$rel" "$CH_PROTECTED_TABLES_REGEX" "CH"

  if [[ "$CONTRACT_APPROVED" != "true" ]]; then
    local breaking_hits
    breaking_hits="$(printf '%s\n' "$cleaned" | rg -in '\b(DROP\s+COLUMN|RENAME\s+COLUMN|ALTER\s+TYPE)\b' || true)"
    if [[ -n "$breaking_hits" ]]; then
      echo "[check-migrations-compat] FAIL (CH Expand 阻断删改): $rel" >&2
      printf '%s\n' "$breaking_hits" >&2
      echo "  -> 如属独立 Contract 阶段，请经评审后使用 CONTRACT_APPROVED=true 放行。" >&2
      FAILED=1
    fi
  fi
}

PG_FILES=()
if [[ -d "$PG_DIR" ]]; then
  while IFS= read -r f; do PG_FILES+=("$f"); done < <(find "$PG_DIR" -maxdepth 2 -type f -name '*.sql' | sort)
fi

CH_FILES=()
if [[ -d "$CH_DIR" ]]; then
  while IFS= read -r f; do CH_FILES+=("$f"); done < <(find "$CH_DIR" -maxdepth 2 -type f -name '*.sql' | sort)
fi

if [[ ${#PG_FILES[@]} -eq 0 && ${#CH_FILES[@]} -eq 0 ]]; then
  echo "[check-migrations-compat] 未发现 PG/CH .sql 迁移文件，跳过。"
  exit 0
fi

if [[ ${#PG_FILES[@]} -gt 0 ]]; then
  for f in "${PG_FILES[@]}"; do
    check_postgres_file "$f"
  done
fi

if [[ ${#CH_FILES[@]} -gt 0 ]]; then
  for f in "${CH_FILES[@]}"; do
    check_clickhouse_file "$f"
  done
fi

if [[ "$FAILED" -ne 0 ]]; then
  exit 1
fi

echo "[check-migrations-compat] PASS: 迁移兼容性检查通过（PG=${#PG_FILES[@]}, CH=${#CH_FILES[@]}, CONTRACT_APPROVED=${CONTRACT_APPROVED}）。"
