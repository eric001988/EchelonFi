#!/usr/bin/env bash
set -euo pipefail

MODE="dry-run"
REASON="isolated_pre_drain_ctx_fix"
CONTAINER="echelonfi-next-postgres"
PG_USER="echelonfi"
PG_DB="echelonfi"

usage() {
  cat <<'EOF'
用法：
  scripts/cleanup-outbox-dead.sh [--dry-run | --apply] [--reason <text>] [--container <name>] [--user <user>] [--db <db>]

说明：
  清理 ops.msg_outbox 中 status = 'dead' 且 last_error 精确匹配指定原因的历史死信记录。
  默认仅执行 --dry-run 预览，传入 --apply 才会在单事务内真正删除。
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      MODE="dry-run"
      shift
      ;;
    --apply)
      MODE="apply"
      shift
      ;;
    --reason)
      REASON="${2:?--reason 缺少参数}"
      shift 2
      ;;
    --container)
      CONTAINER="${2:?--container 缺少参数}"
      shift 2
      ;;
    --user)
      PG_USER="${2:?--user 缺少参数}"
      shift 2
      ;;
    --db)
      PG_DB="${2:?--db 缺少参数}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$REASON" ]]; then
  echo "错误：--reason 不能为空，防止误删全部死信" >&2
  exit 2
fi

run_psql() {
  docker exec -i "$CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -v reason="$REASON" "$@"
}

echo "=== Outbox 历史死信清理（模式: ${MODE}，原因: ${REASON}，容器: ${CONTAINER}） ==="

MATCH_COUNT="$(run_psql -tA <<'SQL'
SELECT count(*) FROM ops.msg_outbox WHERE status = 'dead' AND last_error = :'reason';
SQL
)"
MATCH_COUNT="${MATCH_COUNT//[$'\r\n ']/}"

echo "命中待清理记录数: ${MATCH_COUNT}"

if [[ "$MATCH_COUNT" -eq 0 ]]; then
  echo "无匹配记录，跳过清理。"
  run_psql -c "SELECT status, count(*) FROM ops.msg_outbox GROUP BY status ORDER BY status;"
  exit 0
fi

echo "--- 按 subject 分布预览 ---"
run_psql <<'SQL'
SELECT subject, count(*) AS cnt
FROM ops.msg_outbox
WHERE status = 'dead' AND last_error = :'reason'
GROUP BY subject
ORDER BY cnt DESC, subject ASC;
SQL

if [[ "$MODE" != "apply" ]]; then
  echo "当前为 --dry-run 预览模式，未执行任何删除。确认无误后请添加 --apply 参数执行。"
  exit 0
fi

echo "--- 执行单事务清理 ---"
DELETED_COUNT="$(run_psql -tA <<'SQL'
BEGIN;
WITH deleted AS (
  DELETE FROM ops.msg_outbox
  WHERE status = 'dead' AND last_error = :'reason'
  RETURNING event_id
)
SELECT count(*) FROM deleted;
COMMIT;
SQL
)"
DELETED_COUNT="$(echo "$DELETED_COUNT" | grep -E '^[0-9]+$' | tail -n 1)"
echo "已删除记录数: ${DELETED_COUNT}"

echo "--- 清理后 ops.msg_outbox 状态汇总 ---"
run_psql -c "SELECT status, count(*) FROM ops.msg_outbox GROUP BY status ORDER BY status;"
