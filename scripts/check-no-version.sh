#!/usr/bin/env bash
set -euo pipefail

# 零业务版本号门禁：
# 扫描 proto/、backend/、frontend/apps/，阻断业务包名、路由、表列、队列名中的版本号残留。
# 仅排除生成目录、锁文件与已知第三方模块/工具自带版本路径。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PATTERN='(/v[0-9]+([^a-zA-Z0-9_]|$)|echelon\.v[0-9]+|\bschema_version\b|\bquestions_schema_version\b|\bv2_)'

# 合法第三方/工具版本路径白名单（按行精准剔除）
ALLOW_REGEX='(api\.privy\.io/v1|fapi\.binance\.com/fapi/v1|api\.bybit\.com/v5|www\.okx\.com/api/v5|pgx/v5|clickhouse-go/v2|goose/v3|math/rand/v2|msgpack/v5|github\.com/[^[:space:]"'"'"']+/v[0-9]+|connectrpc\.com/[^[:space:]"'"'"']+/v[0-9]+|golang\.org/x/[^[:space:]"'"'"']+/v[0-9]+|google\.golang\.org/[^[:space:]"'"'"']+/v[0-9]+|gopkg\.in/[^[:space:]"'"'"']+/v[0-9]+|go\.uber\.org/[^[:space:]"'"'"']+/v[0-9]+|buf\.build/[^[:space:]"'"'"']+/v[0-9]+)'

SCAN_TARGETS=()
[[ -d proto ]] && SCAN_TARGETS+=(proto)
[[ -d backend ]] && SCAN_TARGETS+=(backend)
[[ -d frontend/apps ]] && SCAN_TARGETS+=(frontend/apps)

if [[ ${#SCAN_TARGETS[@]} -eq 0 ]]; then
  echo "[check-no-version] 未发现待扫描目录，跳过。"
  exit 0
fi

RAW_HITS="$(
  rg -n --no-heading --hidden \
    --glob '!**/gen/**' \
    --glob '!**/node_modules/**' \
    --glob '!**/dist/**' \
    --glob '!**/go.mod' \
    --glob '!**/go.sum' \
    --glob '!**/.golangci.yml' \
    --glob '!**/buf.yaml' \
    --glob '!**/buf.lock' \
    --glob '!**/.git/**' \
    -e "$PATTERN" \
    "${SCAN_TARGETS[@]}" || true
)"

FILTERED_HITS="$(printf '%s\n' "$RAW_HITS" | sed '/^$/d' | rg -v -e "$ALLOW_REGEX" || true)"

if [[ -n "$FILTERED_HITS" ]]; then
  echo "[check-no-version] FAIL: 检测到违反零业务版本号铁律的命中项：" >&2
  printf '%s\n' "$FILTERED_HITS" >&2
  exit 1
fi

echo "[check-no-version] PASS: 零业务版本号检查通过（扫描范围: ${SCAN_TARGETS[*]}）。"
