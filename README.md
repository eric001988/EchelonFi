# EchelonFi

EchelonFi 是一套**纯非托管**的 Hyperliquid 量化跟单与历史回测系统。系统采用 **Go 六层无状态微服务架构 + React/Vite 双独立前端**，行情与信号数据全部来自主网，下单执行支持主网/测试网隔离切换。

> 开发与架构红线详见根目录 [AGENTS.md](./AGENTS.md)。

---

## 一、当前架构概览

| 层级 | 目录 | 职责说明 | 主要端口 |
| :--- | :--- | :--- | :--- |
| **L1 视图层** | `frontend/` | 双独立 React/Vite 应用：用户端 `apps/web` 与管理端 `apps/admin`，共享 `packages/ui`、`packages/proto-client`（Yarn v4 + Turborepo） | Web `:5280` / Admin `:5281` |
| **L2 网关控制层** | `backend/services/gateway` | 对外 ConnectRPC + WebSocket 实时流，负责 SIWE/JWT 鉴权、RBAC、限流与管理写审计 | 公网 `:4200` / 内部 `:4205` / 指标 `:14200` |
| **L3 无状态后台层** | `backend/services/*` | `whale-ingest`、`radar-worker`、`intel-scraper`、`copy-engine`、`trade-collector`、`audit-logger`、`outbox-relay`、`decision-worker`，基于 NATS JetStream 快慢双轨与 PG Outbox/围栏异步协作 | `:4201` / `:4203` / `:4204` / `:4206` / `:4208` / `:4210` / `:4211` / `:4212` |
| **L4 独立有状态层** | `backend/services/*` | `account-vault`（SIWE 签发与无提币权 Agent 密钥管理）、`backtest-service`（历史回测引擎）、`ai-research-service`（研究与提案服务，当前后台软下线保留代码） | `:4202` / `:4207` / `:4209` |
| **L5 契约与模型层** | `proto/`、`backend/sql/queries/`、`backend/internal/model/` | Protobuf 契约真源、SQLC 查询真源与强类型 PG/CH/Valkey/NATS 访问门面 | — |
| **L6 基础设施底座** | `infra/docker-compose.yml` | PostgreSQL 18.3、ClickHouse 24.8、Valkey 8、NATS 2.11 JetStream | PG `:25432` / CH `:28123`、`:29000` / Valkey `:26379` / NATS `:24222`、`:28222` |

核心设计约束：
- **纯非托管**：严禁保存或代签用户主钱包私钥，交易执行仅使用用户链上授权的无提币权 Agent 密钥。
- **单仓目录隔离**：保持单一 `backend/go.mod`，12 个业务服务物理隔离于 `backend/services/<svc>/{cmd,internal}`，通过 `depguard` 禁互引。
- **零业务版本号**：源码、Proto、路由、表列与队列名均不含版本号，版本由 Git 分支与 Tag 管理。

---

## 二、目录速览

- `backend/`：Go 后端单一模块（`services/` 12 个业务服务、`cmd/` 组合入口、`migrations/` 数据库迁移、`sql/queries/` SQL 真源、`gen/` 生成代码）
- `frontend/`：Yarn v4 Monorepo（`apps/web` 用户端、`apps/admin` 管理端、`packages/` 共享包）
- `proto/`：前后端与服务间 Protobuf / ConnectRPC 接口契约真源
- `infra/`：L6 Docker Compose 编排与 ClickHouse / NATS 配置文件
- `e2e/`：Playwright 浏览器端到端自动化测试
- `scripts/`：本地一键启停脚本、质量门禁与运维辅助工具
- `docs/`：架构设计说明书与项目文档
- `AGENTS.md`：项目工程约束与 AI 协作红线

---

## 三、启动前准备

### 1. 环境依赖
- **Go**（匹配 `backend/go.mod` 要求）
- **Node.js + Yarn v4**（统一使用 `yarn`，禁止 `npm`）
- **Docker & Docker Compose**
- 可选工具：**`goose`**（数据库迁移）、**`task`**（快捷任务与门禁检查）、**`sqlc` / `buf`**（修改 SQL 或 Proto 后重新生成代码）

### 2. 初始化本地环境变量
在仓库根目录执行：

```bash
cp .env.example .env
cp .env.secrets.example .env.secrets
chmod 600 .env.secrets
```

按需填好 `.env` 与 `.env.secrets`（注意核对 `PG_DSN`、`CH_NATIVE_ADDR`、`VALKEY_ADDR`、`NATS_URL` 端口与 `infra/docker-compose.yml` 保持一致；本地管理员钱包配置在 `.env` 的 `ADMIN_WALLETS` 中）。这两个文件已被 `.gitignore` 忽略，**严禁提交 Git**。

---

## 四、方式一：一键脚本启动（推荐）

仓库内置 [`scripts/local-stack.sh`](./scripts/local-stack.sh)，可一键完成容器拉起、可选迁移、12 个微服务编译启动及双前端启动（二进制放 `.tmp-bin/`，日志与 PID 放 `.tmp-logs/`）：

```bash
# 首次启动（自动起容器 + 执行 PG/CH 迁移 + 编译并启动全部前后端）
./scripts/local-stack.sh start --migrate

# 日常一键启动（跳过迁移，重新编译并启动）
./scripts/local-stack.sh start

# 快速重启（复用已编译的 .tmp-bin/ 二进制）
./scripts/local-stack.sh start --no-build

# 仅启动后端 12 个微服务（不启双前端）
./scripts/local-stack.sh start --backend-only

# 查看基础设施、12 个后端服务与双前端运行状态
./scripts/local-stack.sh status

# 查看日志文件列表或指定服务日志（最后 80 行）
./scripts/local-stack.sh logs
./scripts/local-stack.sh logs gateway

# 优雅停止（仅停止本脚本启动的进程，不会误杀外部进程）
./scripts/local-stack.sh stop

# 停止前后端并连带停止 Docker 基础设施容器（保留数据卷）
./scripts/local-stack.sh stop --with-infra
```

> 若端口已被其他方式启动的旧服务占用，脚本会提前报出占用端口与 PID 并安全退出，请先清理旧进程后再启动。

---

## 五、方式二：手动分步启动

### 第 1 步：启动 L6 基础设施
```bash
docker compose -f infra/docker-compose.yml up -d --wait
# 或使用 Taskfile：
task infra:up
```

### 第 2 步：首次启动执行数据库迁移
```bash
set -a && source .env && source .env.secrets && set +a

# PostgreSQL 迁移
goose -dir backend/migrations/postgres postgres "$PG_DSN" up

# ClickHouse 迁移（若 CH_PASSWORD 为空请去掉密码段）
goose -dir backend/migrations/clickhouse clickhouse "clickhouse://${CH_USER}:${CH_PASSWORD}@${CH_NATIVE_ADDR}/${CH_DATABASE}" up
```

### 第 3 步：启动后端服务

**选项 A：12 个微服务独立启动**（与一键脚本一致）

```bash
set -a && source .env && source .env.secrets && set +a
mkdir -p .tmp-bin .tmp-logs
export SERVICE_SLOTS_FILE="$(pwd)/.tmp-logs/service-slots.json"

# 1. 编译全部 12 个微服务
for svc in account-vault backtest-service ai-research-service whale-ingest radar-worker intel-scraper copy-engine trade-collector audit-logger outbox-relay decision-worker gateway; do
  (cd backend && go build -o "../.tmp-bin/${svc}" "./services/${svc}/cmd")
done

# 2. 按拓扑顺序启动（也可在不同终端分别运行）
ACCOUNT_VAULT_ADDR=127.0.0.1:4202       LISTEN_ADDR=127.0.0.1:4202 ./.tmp-bin/account-vault       > .tmp-logs/account-vault.log 2>&1 &
BACKTEST_SERVICE_ADDR=127.0.0.1:4207    LISTEN_ADDR=127.0.0.1:4207 ./.tmp-bin/backtest-service    > .tmp-logs/backtest-service.log 2>&1 &
AI_RESEARCH_SERVICE_ADDR=127.0.0.1:4209 LISTEN_ADDR=127.0.0.1:4209 ./.tmp-bin/ai-research-service > .tmp-logs/ai-research-service.log 2>&1 &
WHALE_INGEST_ADDR=127.0.0.1:4201        LISTEN_ADDR=127.0.0.1:4201 ./.tmp-bin/whale-ingest        > .tmp-logs/whale-ingest.log 2>&1 &
RADAR_WORKER_ADDR=127.0.0.1:4203        LISTEN_ADDR=127.0.0.1:4203 ./.tmp-bin/radar-worker        > .tmp-logs/radar-worker.log 2>&1 &
INTEL_SCRAPER_ADDR=127.0.0.1:4204       LISTEN_ADDR=127.0.0.1:4204 ./.tmp-bin/intel-scraper       > .tmp-logs/intel-scraper.log 2>&1 &
COPY_ENGINE_ADDR=127.0.0.1:4206         LISTEN_ADDR=127.0.0.1:4206 ./.tmp-bin/copy-engine         > .tmp-logs/copy-engine.log 2>&1 &
TRADE_COLLECTOR_ADDR=127.0.0.1:4208     LISTEN_ADDR=127.0.0.1:4208 ./.tmp-bin/trade-collector     > .tmp-logs/trade-collector.log 2>&1 &
AUDIT_LOGGER_ADDR=127.0.0.1:4210        LISTEN_ADDR=127.0.0.1:4210 ./.tmp-bin/audit-logger        > .tmp-logs/audit-logger.log 2>&1 &
OUTBOX_RELAY_ADDR=127.0.0.1:4211        LISTEN_ADDR=127.0.0.1:4211 ./.tmp-bin/outbox-relay        > .tmp-logs/outbox-relay.log 2>&1 &
DECISION_WORKER_ADDR=127.0.0.1:4212     LISTEN_ADDR=127.0.0.1:4212 ./.tmp-bin/decision-worker     > .tmp-logs/decision-worker.log 2>&1 &
GATEWAY_ADDR=127.0.0.1:4200             LISTEN_ADDR=127.0.0.1:4200 ./.tmp-bin/gateway             > .tmp-logs/gateway.log 2>&1 &
```

**选项 B：聚合热重载开发模式**（5 进程组合，适合日常快速调试后端）：

```bash
task dev
```

### 第 4 步：启动双前端

```bash
cd frontend
yarn install

# 分别在两个终端运行：
yarn workspace @echelonfi/web dev     # 用户端：http://127.0.0.1:5280
yarn workspace @echelonfi/admin dev   # 管理端：http://127.0.0.1:5281
```

### 第 5 步：验证访问
- 用户端 Web：`http://127.0.0.1:5280`
- 管理端 Admin：`http://127.0.0.1:5281`
- 网关健康检查：`http://127.0.0.1:4200/health`（指标端口 `http://127.0.0.1:14200/metrics`）
- NATS JetStream 监控：`http://127.0.0.1:28222/jsz`

---

## 六、常用开发与门禁命令

| 命令 | 作用 |
| :--- | :--- |
| `task gen` | 修改 SQL 或 Proto 后按顺序重新生成代码（`sqlc generate` → `buf generate`） |
| `task check:no-version` | 检查源码、Proto 与路由中的零业务版本号规范 |
| `task check:migrations` | 检查 PG/CH 迁移脚本 Expand-Contract 兼容性 |
| `task check:gitleaks` | 扫描当前工作区是否存在密钥泄露 |
| `task check:isolation` | 校验用户端 Web 构建产物未泄露管理端/内部特权符号 |
| `task smoke:net` | 10 秒真网协议连通性（HL/Binance/Bybit/OKX）+ 24 协程短超时令牌桶并发烟测 |
| `task ops:safe-rollout -- <svc>` | 安全重启单服务（前置烟测 → 备份 `*.prev` → 60 秒业务指标闸门 → 失败自动回滚） |
| `task infra:stop` | 停止 L6 基础设施容器（保留数据卷） |
