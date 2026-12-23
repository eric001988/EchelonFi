#!/usr/bin/env bash
set -euo pipefail

# 前端 web 构建产物隔离门禁：
# 若 frontend/apps/web/dist 已构建，禁止 JS 产物中出现 admin/internal 特权符号或测试钱包标记。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="$ROOT_DIR/frontend/apps/web/dist"

if [[ ! -d "$DIST_DIR" ]]; then
  echo "[check-bundle-isolation] 未发现 frontend/apps/web/dist，跳过产物扫描。"
  exit 0
fi

FORBIDDEN='(proto/echelon/internal|echelon\.admin\.|ApproveProposal|RollbackModel|UpdateRuntimeConfig|test_eoa)'

HITS="$(
  rg -n --no-heading \
    --glob '*.js' \
    --glob '*.mjs' \
    --glob '*.cjs' \
    -e "$FORBIDDEN" \
    "$DIST_DIR" || true
)"

if [[ -n "$HITS" ]]; then
  echo "[check-bundle-isolation] FAIL: frontend/apps/web/dist 泄露特权符号：" >&2
  printf '%s\n' "$HITS" >&2
  exit 1
fi

echo "[check-bundle-isolation] PASS: web 构建产物隔离检查通过。"
