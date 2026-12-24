#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${ROOT_DIR}/.tmp-bin"
LOG_DIR="${ROOT_DIR}/.tmp-logs"
PID_FILE="${LOG_DIR}/local-stack.pids"
COMPOSE_FILE="${ROOT_DIR}/infra/docker-compose.yml"

BACKEND_SERVICES=(
  "account-vault:4202:ACCOUNT_VAULT_ADDR"
  "backtest-service:4207:BACKTEST_SERVICE_ADDR"
  "ai-research-service:4209:AI_RESEARCH_SERVICE_ADDR"
  "whale-ingest:4201:WHALE_INGEST_ADDR"
  "radar-worker:4203:RADAR_WORKER_ADDR"
  "intel-scraper:4204:INTEL_SCRAPER_ADDR"
  "copy-engine:4206:COPY_ENGINE_ADDR"
  "trade-collector:4208:TRADE_COLLECTOR_ADDR"
  "audit-logger:4210:AUDIT_LOGGER_ADDR"
  "outbox-relay:4211:OUTBOX_RELAY_ADDR"
  "decision-worker:4212:DECISION_WORKER_ADDR"
  "gateway:4200:GATEWAY_ADDR"
)

usage() {
  cat <<'EOF'
用法：./scripts/local-stack.sh <command> [options]

命令：
  start [options]    一键启动本地完整系统（默认命令）
                     --no-build      跳过 Go 编译，直接复用 .tmp-bin/ 下的二进制
                     --skip-infra    跳过 Docker Compose 基础设施启动
                     --migrate       启动前使用 goose 执行 PG 与 ClickHouse 迁移
                     --backend-only  仅启动后端 12 个微服务，不启动双前端
  stop [options]     优雅停止本脚本启动的前后端进程
                     --with-infra    同时停止 Docker Compose 基础设施容器（保留数据卷）
  restart [options]  先 stop 再 start（透传 start 支持的参数）
  status             只读查看基础设施、后端 12 服务与双前端运行状态
  logs [service]     不传参列出所有日志文件；传服务名查看最后 80 行
  -h, --help         显示本帮助信息

说明：
  - 二进制产物位于 .tmp-bin/，日志与 PID 文件位于 .tmp-logs/（均已在 .gitignore）。
  - 仅停止本脚本 PID 文件记录的进程，不会强杀外部启动的进程。
EOF
}

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "[ERROR] 缺少必要命令：${cmd}，请先安装后重试。" >&2
    exit 1
  fi
}

load_env_files() {
  if [[ ! -f "${ROOT_DIR}/.env" ]]; then
    echo "[ERROR] 缺少 ${ROOT_DIR}/.env，请先执行：cp .env.example .env" >&2
    exit 1
  fi
  if [[ ! -f "${ROOT_DIR}/.env.secrets" ]]; then
    echo "[ERROR] 缺少 ${ROOT_DIR}/.env.secrets，请先执行：cp .env.secrets.example .env.secrets && chmod 600 .env.secrets" >&2
    exit 1
  fi
  set -a
  # shellcheck source=/dev/null
  source "${ROOT_DIR}/.env"
  # shellcheck source=/dev/null
  source "${ROOT_DIR}/.env.secrets"
  set +a

  if [[ -z "${SERVICE_SLOTS_FILE:-}" ]]; then
    export SERVICE_SLOTS_FILE="${LOG_DIR}/service-slots.json"
  fi
}

check_ports_free() {
  local backend_only="$1"
  local ports=()
  local entry port pids occupied=0
  for entry in "${BACKEND_SERVICES[@]}"; do
    IFS=':' read -r _ port _ <<< "$entry"
    ports+=("$port")
  done
  if [[ "$backend_only" -eq 0 ]]; then
    ports+=(5280 5281)
  fi

  if ! command -v lsof >/dev/null 2>&1; then
    return 0
  fi

  for port in "${ports[@]}"; do
    pids="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | tr '\n' ' ' | sed 's/ *$//')"
    if [[ -n "$pids" ]]; then
      echo "[ERROR] 端口 ${port} 已被占用（PID: ${pids}）。请先停止旧进程，本脚本不会强杀外部进程。" >&2
      occupied=1
    fi
  done

  if [[ "$occupied" -ne 0 ]]; then
    exit 1
  fi
}

run_migrations() {
  require_cmd goose
  if [[ -z "${PG_DSN:-}" ]]; then
    echo "[ERROR] .env.secrets 中未配置 PG_DSN，无法执行 PostgreSQL 迁移。" >&2
    exit 1
  fi
  echo "[INFO] 执行 PostgreSQL 数据库迁移..."
  goose -dir "${ROOT_DIR}/backend/migrations/postgres" postgres "$PG_DSN" up

  local ch_addr="${CH_NATIVE_ADDR:-127.0.0.1:29000}"
  local ch_db="${CH_DATABASE:-echelonfi}"
  local ch_user="${CH_USER:-default}"
  local ch_pass="${CH_PASSWORD:-}"
  local ch_dsn
  if [[ -n "$ch_pass" ]]; then
    ch_dsn="clickhouse://${ch_user}:${ch_pass}@${ch_addr}/${ch_db}"
  else
    ch_dsn="clickhouse://${ch_user}@${ch_addr}/${ch_db}"
  fi
  echo "[INFO] 执行 ClickHouse 数据库迁移..."
  goose -dir "${ROOT_DIR}/backend/migrations/clickhouse" clickhouse "$ch_dsn" up
}

build_backend_binaries() {
  require_cmd go
  mkdir -p "$BIN_DIR"
  echo "[INFO] 编译后端 12 个微服务至 .tmp-bin/ ..."
  local entry svc
  for entry in "${BACKEND_SERVICES[@]}"; do
    IFS=':' read -r svc _ _ <<< "$entry"
    echo "  - building ${svc}"
    (cd "${ROOT_DIR}/backend" && go build -o "${BIN_DIR}/${svc}" "./services/${svc}/cmd")
  done
}

write_service_slots() {
  if ! command -v python3 >/dev/null 2>&1; then
    echo "[WARN] 未检测到 python3，跳过生成 ${SERVICE_SLOTS_FILE}。"
    return 0
  fi
  mkdir -p "$(dirname "$SERVICE_SLOTS_FILE")"
  local now_ms git_sha git_ver
  now_ms="$(python3 -c 'import time; print(int(time.time() * 1000))')"
  git_sha="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
  git_ver="$(git -C "$ROOT_DIR" describe --tags --always 2>/dev/null || echo 'dev')"

  python3 - "$PID_FILE" "$SERVICE_SLOTS_FILE" "$now_ms" "$git_sha" "$git_ver" <<'PY'
import json
import os
import sys
import tempfile

pid_file, slots_file, now_ms, git_sha, git_ver = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
slots = {}
skip = {"gateway", "web", "admin"}

with open(pid_file, encoding="utf-8") as fh:
    for line in fh:
        parts = line.strip().split()
        if len(parts) != 3:
            continue
        name, pid, port = parts[0], int(parts[1]), int(parts[2])
        if name in skip:
            continue
        slots[name] = {
            "service": name,
            "slot": "blue",
            "pid": pid,
            "port": port,
            "version": git_ver,
            "git_sha": git_sha,
            "health_url": f"http://127.0.0.1:{port}/health",
            "started_at_ms": now_ms,
        }

target_dir = os.path.dirname(os.path.abspath(slots_file))
fd, tmp_path = tempfile.mkstemp(prefix=".slots-", suffix=".json", dir=target_dir)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        json.dump(slots, out, indent=2)
    os.replace(tmp_path, slots_file)
except Exception:
    if os.path.exists(tmp_path):
        os.unlink(tmp_path)
    raise
PY
}

cmd_start() {
  local no_build=0 skip_infra=0 do_migrate=0 backend_only=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --no-build) no_build=1 ;;
      --skip-infra) skip_infra=1 ;;
      --migrate) do_migrate=1 ;;
      --backend-only) backend_only=1 ;;
      -h|--help) usage; exit 0 ;;
      *) echo "[ERROR] 未知参数：$1" >&2; usage; exit 1 ;;
    esac
    shift
  done

  mkdir -p "$LOG_DIR"
  load_env_files
  check_ports_free "$backend_only"

  if [[ "$skip_infra" -eq 0 ]]; then
    require_cmd docker
    echo "[INFO] 启动 L6 基础设施容器..."
    docker compose -f "$COMPOSE_FILE" up -d --wait
  fi

  if [[ "$do_migrate" -eq 1 ]]; then
    run_migrations
  fi

  if [[ "$no_build" -eq 0 ]]; then
    build_backend_binaries
  else
    local entry svc
    for entry in "${BACKEND_SERVICES[@]}"; do
      IFS=':' read -r svc _ _ <<< "$entry"
      if [[ ! -x "${BIN_DIR}/${svc}" ]]; then
        echo "[ERROR] --no-build 模式缺少可执行文件：${BIN_DIR}/${svc}" >&2
        exit 1
      fi
    done
  fi

  : > "$PID_FILE"
  echo "[INFO] 按拓扑顺序启动后端 12 个微服务..."
  local entry svc port env_key log_file pid
  for entry in "${BACKEND_SERVICES[@]}"; do
    IFS=':' read -r svc port env_key <<< "$entry"
    log_file="${LOG_DIR}/${svc}.log"
    nohup env "${env_key}=127.0.0.1:${port}" "LISTEN_ADDR=127.0.0.1:${port}" \
      "SERVICE_SLOTS_FILE=${SERVICE_SLOTS_FILE}" \
      "${BIN_DIR}/${svc}" >"$log_file" 2>&1 < /dev/null &
    pid=$!
    echo "${svc} ${pid} ${port}" >> "$PID_FILE"
    echo "  [STARTED] ${svc} (pid=${pid}, port=${port})"
  done

  write_service_slots

  if [[ "$backend_only" -eq 0 ]]; then
    require_cmd yarn
    if [[ ! -d "${ROOT_DIR}/frontend/node_modules" ]]; then
      echo "[INFO] 首次启动，安装前端依赖（yarn install）..."
      (cd "${ROOT_DIR}/frontend" && yarn install)
    fi
    echo "[INFO] 启动双前端开发服务（web :5280 / admin :5281）..."
    nohup bash -c "cd '${ROOT_DIR}/frontend' && exec yarn workspace @echelonfi/web dev" \
      >"${LOG_DIR}/web.log" 2>&1 < /dev/null &
    pid=$!
    echo "web ${pid} 5280" >> "$PID_FILE"
    echo "  [STARTED] web (pid=${pid}, port=5280)"

    nohup bash -c "cd '${ROOT_DIR}/frontend' && exec yarn workspace @echelonfi/admin dev" \
      >"${LOG_DIR}/admin.log" 2>&1 < /dev/null &
    pid=$!
    echo "admin ${pid} 5281" >> "$PID_FILE"
    echo "  [STARTED] admin (pid=${pid}, port=5281)"
  fi

  echo "[INFO] 等待服务就绪（最多 5 秒）..."
  local waited=0
  while [[ "$waited" -lt 5 ]]; do
    if curl -fsS --max-time 1 "http://127.0.0.1:4200/health" >/dev/null 2>&1; then
      break
    fi
    sleep 1
    waited=$((waited + 1))
  done

  echo ""
  cmd_status
  echo ""
  echo "=== 访问入口 ==="
  echo "  用户端 Web : http://127.0.0.1:5280"
  echo "  管理端 Adm : http://127.0.0.1:5281"
  echo "  网关健康   : http://127.0.0.1:4200/health"
  echo "  NATS 监控  : http://127.0.0.1:28222/jsz"
  echo "  日志目录   : ${LOG_DIR}"
}

cmd_stop() {
  local with_infra=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --with-infra) with_infra=1 ;;
      -h|--help) usage; exit 0 ;;
      *) echo "[ERROR] 未知参数：$1" >&2; usage; exit 1 ;;
    esac
    shift
  done

  if [[ ! -f "$PID_FILE" ]]; then
    echo "[INFO] 未发现本脚本托管的运行记录（${PID_FILE}），不操作外部进程。"
  else
    local lines=()
    local line i name pid port waited
    while IFS= read -r line; do
      [[ -n "$line" ]] && lines+=("$line")
    done < "$PID_FILE"

    echo "[INFO] 按逆拓扑顺序优雅停止进程..."
    for ((i=${#lines[@]} - 1; i >= 0; i--)); do
      read -r name pid port <<< "${lines[$i]}"
      if kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
        waited=0
        while kill -0 "$pid" 2>/dev/null && [[ "$waited" -lt 15 ]]; do
          sleep 1
          waited=$((waited + 1))
        done
        if kill -0 "$pid" 2>/dev/null; then
          echo "  [FORCE] ${name} (pid=${pid}, port=${port}) 超时未退出，发送 SIGKILL"
          kill -KILL "$pid" 2>/dev/null || true
        else
          echo "  [STOPPED] ${name} (pid=${pid}, port=${port})"
        fi
      else
        echo "  [SKIP] ${name} (pid=${pid}, port=${port}) 已退出"
      fi
    done
    rm -f "$PID_FILE"
  fi

  if [[ "$with_infra" -eq 1 ]]; then
    require_cmd docker
    echo "[INFO] 停止 L6 基础设施容器（保留数据卷）..."
    docker compose -f "$COMPOSE_FILE" stop
  fi
}

cmd_status() {
  echo "=== L6 基础设施容器 ==="
  if command -v docker >/dev/null 2>&1; then
    docker compose -f "$COMPOSE_FILE" ps 2>/dev/null || echo "  (无法查询 docker compose 状态)"
  else
    echo "  (未安装 docker)"
  fi

  echo "=== 后端 12 微服务探活 ==="
  local entry svc port code pid_tag line p_name p_pid
  for entry in "${BACKEND_SERVICES[@]}"; do
    IFS=':' read -r svc port _ <<< "$entry"
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${port}/health" 2>/dev/null || echo '000')"
    pid_tag="-"
    if [[ -f "$PID_FILE" ]]; then
      while IFS= read -r line; do
        read -r p_name p_pid _ <<< "$line"
        if [[ "$p_name" == "$svc" ]]; then
          if kill -0 "$p_pid" 2>/dev/null; then
            pid_tag="managed:${p_pid}"
          else
            pid_tag="dead:${p_pid}"
          fi
          break
        fi
      done < "$PID_FILE"
    fi
    if [[ "$code" == "200" ]]; then
      printf "  [UP]   %-20s :%-5s http=%s (%s)\n" "$svc" "$port" "$code" "$pid_tag"
    else
      printf "  [DOWN] %-20s :%-5s http=%s (%s)\n" "$svc" "$port" "$code" "$pid_tag"
    fi
  done

  echo "=== 双前端 Dev 服务 ==="
  local fe name fport
  for fe in "web:5280" "admin:5281"; do
    IFS=':' read -r name fport <<< "$fe"
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${fport}/" 2>/dev/null || echo '000')"
    if [[ "$code" == "200" ]]; then
      printf "  [UP]   %-20s :%-5s http=%s\n" "$name" "$fport" "$code"
    else
      printf "  [DOWN] %-20s :%-5s http=%s\n" "$name" "$fport" "$code"
    fi
  done
}

cmd_logs() {
  local target="${1:-}"
  if [[ -z "$target" ]]; then
    echo "=== 可用日志文件（${LOG_DIR}）==="
    if [[ -d "$LOG_DIR" ]]; then
      ls -lh "${LOG_DIR}"/*.log 2>/dev/null || echo "  (暂无日志文件)"
    else
      echo "  (日志目录尚未创建)"
    fi
    echo "提示：执行 ./scripts/local-stack.sh logs <service> 查看最后 80 行"
    return 0
  fi
  local log_file="${LOG_DIR}/${target}.log"
  if [[ ! -f "$log_file" ]]; then
    echo "[ERROR] 未找到日志文件：${log_file}" >&2
    exit 1
  fi
  tail -n 80 "$log_file"
}

main() {
  local cmd="${1:-start}"
  if [[ $# -gt 0 ]]; then
    shift
  fi
  case "$cmd" in
    start) cmd_start "$@" ;;
    stop) cmd_stop "$@" ;;
    restart)
      cmd_stop
      cmd_start "$@"
      ;;
    status) cmd_status ;;
    logs) cmd_logs "$@" ;;
    -h|--help) usage ;;
    *)
      echo "[ERROR] 未知命令：${cmd}" >&2
      usage
      exit 1
      ;;
  esac
}

main "$@"
