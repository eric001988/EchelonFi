#!/usr/bin/env bash
set -euo pipefail

# 带 *.prev 自动备份、60 秒业务指标闸门与自动回滚的安全重启脚本
# 用法：./scripts/safe-rollout.sh <service> [--observe-sec 60] [--skip-smoke] [--skip-build]

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${SAFE_ROLLOUT_BIN_DIR:-/Users/qwusr/.codex/process-records/echelonfi-bins-live}"
LOG_DIR="${SAFE_ROLLOUT_LOG_DIR:-/Users/qwusr/.codex/process-records/logs}"
PID_FILE="${SAFE_ROLLOUT_PID_FILE:-/Users/qwusr/.codex/process-records/echelonfi-v021.pids}"
SLOTS_FILE="${SAFE_ROLLOUT_SLOTS_FILE:-/Users/qwusr/.codex/process-records/echelonfi-service-slots.json}"
DEV_RECORD="${SAFE_ROLLOUT_DEV_RECORD:-/Users/qwusr/.codex/process-records/echelonfi-next-dev.json}"

if [[ $# -lt 1 ]]; then
  echo "用法：$0 <service> [--observe-sec 60] [--skip-smoke] [--skip-build]" >&2
  exit 2
fi

SVC="$1"
shift
OBSERVE_SEC=60
SKIP_SMOKE=0
SKIP_BUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --observe-sec)
      OBSERVE_SEC="$2"
      shift 2
      ;;
    --skip-smoke)
      SKIP_SMOKE=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      echo "用法：$0 <service> [--observe-sec 60] [--skip-smoke] [--skip-build]"
      exit 0
      ;;
    *)
      echo "[ERROR] 未知参数：$1" >&2
      exit 2
      ;;
  esac
done

case "$SVC" in
  gateway)             PORT=4200; ENV_KEY="GATEWAY_ADDR";             NEED_SMOKE=0 ;;
  whale-ingest)        PORT=4201; ENV_KEY="WHALE_INGEST_ADDR";        NEED_SMOKE=1 ;;
  account-vault)       PORT=4202; ENV_KEY="ACCOUNT_VAULT_ADDR";       NEED_SMOKE=0 ;;
  radar-worker)        PORT=4203; ENV_KEY="RADAR_WORKER_ADDR";        NEED_SMOKE=0 ;;
  intel-scraper)       PORT=4204; ENV_KEY="INTEL_SCRAPER_ADDR";       NEED_SMOKE=1 ;;
  copy-engine)         PORT=4206; ENV_KEY="COPY_ENGINE_ADDR";         NEED_SMOKE=1 ;;
  backtest-service)    PORT=4207; ENV_KEY="BACKTEST_SERVICE_ADDR";    NEED_SMOKE=1 ;;
  trade-collector)     PORT=4208; ENV_KEY="TRADE_COLLECTOR_ADDR";     NEED_SMOKE=1 ;;
  ai-research-service) PORT=4209; ENV_KEY="AI_RESEARCH_SERVICE_ADDR"; NEED_SMOKE=0 ;;
  audit-logger)        PORT=4210; ENV_KEY="AUDIT_LOGGER_ADDR";        NEED_SMOKE=0 ;;
  outbox-relay)        PORT=4211; ENV_KEY="OUTBOX_RELAY_ADDR";        NEED_SMOKE=0 ;;
  decision-worker)     PORT=4212; ENV_KEY="DECISION_WORKER_ADDR";     NEED_SMOKE=0 ;;
  *)
    echo "[ERROR] 不支持的服务名：${SVC}" >&2
    exit 2
    ;;
esac

mkdir -p "$BIN_DIR" "$LOG_DIR"
BIN_PATH="${BIN_DIR}/${SVC}"
PREV_PATH="${BIN_DIR}/${SVC}.prev"
NEW_PATH="${BIN_DIR}/${SVC}.new"
LOG_PATH="${LOG_DIR}/live-${SVC}.log"
touch "$LOG_PATH"

update_records() {
  local new_pid="$1"
  python3 - "$PID_FILE" "$SLOTS_FILE" "$DEV_RECORD" "$ROOT_DIR" "$SVC" "$new_pid" "$PORT" <<'PY'
import datetime, json, os, subprocess, sys, time
pf, sf, dr, root, svc, npid, port = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], int(sys.argv[6]), int(sys.argv[7])
now_ms = int(time.time() * 1000)
now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

lines = []
found = False
if os.path.exists(pf):
    for line in open(pf):
        parts = line.strip().split()
        if len(parts) == 3 and parts[0] == svc:
            lines.append(f"{svc} {npid} {port}\n")
            found = True
        else:
            lines.append(line)
if not found:
    lines.append(f"{svc} {npid} {port}\n")
with open(pf, "w") as f:
    f.writelines(lines)

if os.path.exists(sf) and svc != "gateway":
    slots = json.load(open(sf))
    prev = slots.get(svc, {})
    try:
        git_sha = subprocess.check_output(["git", "-C", root, "rev-parse", "--short", "HEAD"], stderr=subprocess.DEVNULL).decode().strip()
    except Exception:
        git_sha = prev.get("git_sha", "unknown")
    slots[svc] = {
        "service": svc,
        "slot": prev.get("slot", "blue"),
        "pid": npid,
        "port": port,
        "version": prev.get("version", "v0.2.1"),
        "git_sha": git_sha,
        "health_url": f"http://127.0.0.1:{port}/health",
        "started_at_ms": now_ms,
    }
    with open(sf, "w") as f:
        json.dump(slots, f, indent=2)

if os.path.exists(dr):
    rec = json.load(open(dr))
    rec["updated_at"] = now_iso
    for p in rec.get("processes", []):
        if p.get("name") == svc:
            p["pid"] = npid
            p["started_at"] = now_iso
            p["status"] = "running"
            p["stop_hint"] = f"kill {npid}"
    with open(dr, "w") as f:
        json.dump(rec, f, indent=2, ensure_ascii=False)
PY
}

stop_service_pid() {
  local pid="$1"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" || true
  fi
  local i
  for i in $(seq 1 30); do
    if ! lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  echo "[WARN] 端口 ${PORT} 在 15s 内未释放，尝试强制终止 PID=${pid}" >&2
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" || true
    sleep 1
  fi
}

start_service_bin() {
  set -a
  # shellcheck source=/dev/null
  source "${ROOT_DIR}/.env"
  # shellcheck source=/dev/null
  source "${ROOT_DIR}/.env.secrets"
  set +a
  nohup env "${ENV_KEY}=127.0.0.1:${PORT}" "LISTEN_ADDR=127.0.0.1:${PORT}" \
    "$BIN_PATH" >>"$LOG_PATH" 2>&1 </dev/null &
  STARTED_PID=$!
  update_records "$STARTED_PID"
}

wait_health() {
  local i code
  for i in $(seq 1 20); do
    code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 2 "http://127.0.0.1:${PORT}/health" 2>/dev/null || echo "000")"
    if [[ "$code" == "200" ]]; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

HAS_PREV=0
STARTED_PID=""

rollback_prev() {
  local reason="$1"
  echo "[ROLLBACK] 闸门未通过：${reason}" >&2
  if [[ -n "$STARTED_PID" ]]; then
    stop_service_pid "$STARTED_PID"
  fi
  if [[ "$HAS_PREV" -eq 1 && -f "$PREV_PATH" ]]; then
    cp -f "$PREV_PATH" "$BIN_PATH"
    chmod +x "$BIN_PATH"
    start_service_bin
    if wait_health; then
      echo "[ROLLBACK] 已自动回滚至 ${PREV_PATH} 并恢复运行（PID=${STARTED_PID}, :${PORT} /health=200）。" >&2
    else
      echo "[ROLLBACK] 已恢复二进制 ${PREV_PATH}，但 /health 仍异常，请立即人工排查！" >&2
    fi
  else
    echo "[ROLLBACK] 未找到可回滚的 ${PREV_PATH}，请人工处理。" >&2
  fi
  exit 1
}

# 1. 前置真网与并发烟测
if [[ "$NEED_SMOKE" -eq 1 && "$SKIP_SMOKE" -eq 0 ]]; then
  echo "[1/5] 执行前置真网与 24 协程并发烟测..."
  bash "${ROOT_DIR}/scripts/smoke-net.sh"
else
  echo "[1/5] 跳过前置烟测（service=${SVC}, skip_smoke=${SKIP_SMOKE}）"
fi

# 2. 编译与备份 *.prev
if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "[2/5] 编译 ${SVC} 并备份 ${PREV_PATH}..."
  (cd "${ROOT_DIR}/backend" && go build -o "$NEW_PATH" "./services/${SVC}/cmd")
  if [[ -f "$BIN_PATH" ]]; then
    cp -f "$BIN_PATH" "$PREV_PATH"
    HAS_PREV=1
    echo "      已备份旧二进制：${PREV_PATH}"
  fi
  mv -f "$NEW_PATH" "$BIN_PATH"
else
  echo "[2/5] 跳过编译，直接使用现有 ${BIN_PATH}"
  if [[ -f "$PREV_PATH" ]]; then
    HAS_PREV=1
  fi
fi

# 3. 优雅停止旧进程
echo "[3/5] 优雅停止旧 ${SVC} (:${PORT})..."
OLD_PID="$(awk -v s="$SVC" '$1==s{print $2}' "$PID_FILE" 2>/dev/null || true)"
if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
  OLD_CMD="$(ps -p "$OLD_PID" -o comm= 2>/dev/null || true)"
  if [[ "$OLD_CMD" == *"$SVC"* ]]; then
    stop_service_pid "$OLD_PID"
  else
    echo "[ERROR] PID ${OLD_PID} 对应进程 (${OLD_CMD}) 与 ${SVC} 不匹配，中止防误杀！" >&2
    exit 1
  fi
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "[ERROR] 端口 ${PORT} 仍被占用，中止发布！" >&2
  exit 1
fi

# 4. 记录 PG 基准 UTC 时间与日志基线行号，然后启动新版
LOG_BASE_LINE="$(wc -l < "$LOG_PATH" | tr -d ' ')"
START_PG_TS=""
if [[ "$SVC" == "trade-collector" ]]; then
  START_PG_TS="$(docker exec echelonfi-next-postgres psql -At -U echelonfi -d echelonfi -c "SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US+00');")"
fi
echo "[4/5] 启动新版 ${SVC} (log_base_line=${LOG_BASE_LINE}${START_PG_TS:+, pg_ts=${START_PG_TS}})..."
start_service_bin
echo "      新版已启动：PID=${STARTED_PID}, PORT=${PORT}"

if ! wait_health; then
  rollback_prev "启动后 10s 内 /health 未返回 200"
fi
echo "      /health 探活通过（HTTP 200）"

# 5. 自动观察 N 秒 + 硬指标闸门校验
echo "[5/5] 进入 ${OBSERVE_SEC}s 硬指标观察窗口..."
ELAPSED=0
while [[ "$ELAPSED" -lt "$OBSERVE_SEC" ]]; do
  STEP=15
  REMAIN=$((OBSERVE_SEC - ELAPSED))
  if [[ "$REMAIN" -lt "$STEP" ]]; then
    STEP="$REMAIN"
  fi
  sleep "$STEP"
  ELAPSED=$((ELAPSED + STEP))

  if ! kill -0 "$STARTED_PID" 2>/dev/null; then
    rollback_prev "观察期第 ${ELAPSED}s 进程意外退出"
  fi
  HC_CODE="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 2 "http://127.0.0.1:${PORT}/health" 2>/dev/null || echo "000")"
  if [[ "$HC_CODE" != "200" ]]; then
    rollback_prev "观察期第 ${ELAPSED}s /health 返回 ${HC_CODE}"
  fi
  echo "      [心跳 ${ELAPSED}/${OBSERVE_SEC}s] PID=${STARTED_PID} 存活 /health=200"
done

# 闸门 A：检查日志（无连续 >=3 条 ERROR，且无 H2 帧错误或 netpool 限流排队超时）
LOG_CHECK="$(python3 - "$LOG_PATH" "$LOG_BASE_LINE" <<'PY'
import sys
path, base = sys.argv[1], int(sys.argv[2])
consec_err = 0
max_consec_err = 0
h2_err = 0
wait_err = 0
with open(path, errors="replace") as f:
    for idx, line in enumerate(f, 1):
        if idx <= base:
            continue
        if "malformed HTTP response" in line:
            h2_err += 1
        if "netpool: rate limit wait cancelled" in line:
            wait_err += 1
        if '"level":"ERROR"' in line or '"level": "ERROR"' in line:
            consec_err += 1
            if consec_err > max_consec_err:
                max_consec_err = consec_err
        else:
            consec_err = 0
print(f"{max_consec_err} {h2_err} {wait_err}")
PY
)"
read -r MAX_CONSEC_ERR H2_ERR WAIT_ERR <<< "$LOG_CHECK"
if [[ "$MAX_CONSEC_ERR" -ge 3 ]]; then
  rollback_prev "观察期内日志出现连续 ${MAX_CONSEC_ERR} 条 ERROR"
fi
if [[ "$H2_ERR" -gt 0 || "$WAIT_ERR" -gt 0 ]]; then
  rollback_prev "观察期内日志命中高危网络错误 (malformed_h2=${H2_ERR}, netpool_wait=${WAIT_ERR})"
fi

# 闸门 B：trade-collector 专属 PG 硬指标闸门（0 新增 failed + 核心队列在推进）
if [[ "$SVC" == "trade-collector" ]]; then
  METRICS="$(docker exec echelonfi-next-postgres psql -At -U echelonfi -d echelonfi -c "
    SELECT
      (SELECT count(*) FROM collector.sync_watermarks
        WHERE network='mainnet' AND updated_at >= '${START_PG_TS}'::timestamptz AND status='failed'),
      (SELECT count(*) FROM collector.sync_watermarks
        WHERE network='mainnet' AND updated_at >= '${START_PG_TS}'::timestamptz AND status='ok'),
      (SELECT count(*) FROM radar.trader_candidates
        WHERE network='mainnet' AND updated_at >= '${START_PG_TS}'::timestamptz);
  ")"
  IFS='|' read -r NEW_FAILED OK_ADVANCED CANDS_UPDATED <<< "$METRICS"
  echo "      [PG 硬指标] 新增failed=${NEW_FAILED}  watermark_ok推进=${OK_ADVANCED}  候选更新=${CANDS_UPDATED}"
  if [[ "$NEW_FAILED" -gt 0 ]]; then
    rollback_prev "PG sync_watermarks 观察期内出现 ${NEW_FAILED} 条新增 failed"
  fi
  if [[ "$OK_ADVANCED" -le 0 && "$CANDS_UPDATED" -le 0 ]]; then
    rollback_prev "观察期 ${OBSERVE_SEC}s 内核心采集队列零推进（ok=${OK_ADVANCED}, candidates=${CANDS_UPDATED}）"
  fi
fi

echo "=== [PASS] ${SVC} 安全重启验收通过（PID=${STARTED_PID}, 观察=${OBSERVE_SEC}s, 连续ERROR峰值=${MAX_CONSEC_ERR}, 保留回滚备份=${PREV_PATH}） ==="
