# EchelonFi（雁阵）· 0.0.2

> **分支与演进约定**：`0.0.1` 分支（标签 `v0.0.1-final`）已完成整合清理并永久封存。当前 `0.0.2` 分支以 `v0.0.1-final` 为唯一起点独立演进，此后不再与 `0.0.1` 合并，所有内部功能版本划分从 `0.0.2` 零起点重新统一定名。

EchelonFi（雁阵）是一套面向 Hyperliquid 生态的非托管量化跟单与 AI 决策研究系统，包含全量行情与成交数据中心、多线程市场情报采集、锦鲤雷达（反作弊检测与常驻增量结算）、双层快速决策引擎（`gemini-decision-2` + 版本化 Skill）、跟单执行引擎、AI 量化研究与回测中心以及 Web 控制台。

## 目录结构

```text
EchelonFi/
├── apps/panel/              # React + Vite Web 控制台（默认端口 5180）
├── services/
│   ├── ingest-service/      # 实时 WebSocket 信号接入服务（4101）
│   ├── account-service/     # SIWE 登录、资金账户、子账户与代理授权（4102）
│   ├── whale-radar-service/ # 锦鲤雷达、画像分析与常驻增量结算调度（4103）
│   ├── intel-service/       # 多线程市场情报与宏观指标常驻采集（4104）
│   ├── decision-service/    # 双层决策模型与 Skill 路由服务（4105）
│   ├── copy-engine-service/ # 跟单订阅、风控执行与按需冲突隔离（4106）
│   ├── ai-research-service/ # 历史回测、实时对比任务与 AI 研究服务（4107）
│   └── data-center-service/ # 全量 371+ 永续交易数据常驻采集与按需补齐（4108）
├── packages/                # 共享契约、HL SDK、决策内核与服务脚手架
├── infra/                   # Docker Compose 与 PG / ClickHouse 初始化 SQL
├── scripts/                 # 全栈编排（dev-all.ts）、迁移、校验与研究脚本
└── docs/                    # 系统架构文档、交互式架构图/思维导图与 LLM Wiki
```

## 环境准备

### 1. 基础环境
- Node.js 20+
- Yarn `1.22.22`（本项目统一使用 `yarn`，请勿使用 `npm`）
- Docker 与 Docker Compose

### 2. 安装依赖并编译

> **重要**：`dev:all` 和独立常驻采集服务均直接运行编译后的 `dist/index.js`。首次启动或修改任意后端服务 / `packages/*` 代码后，请先执行 `yarn build`。

```bash
yarn install
yarn build
```

### 3. 配置环境变量

在仓库根目录创建 `env` 文件（已在 `.gitignore` 中忽略，**严禁提交到 Git**），填入以下键名：

```env
privy_app_id=你的_Privy_App_ID
privy_app_secret=你的_Privy_App_Secret
dev_wallet_private_key=你的测试网主钱包私钥（0x...）
gemini_api_key=你的_Gemini_API_Key
```

常用可选环境变量：
- `HL_NETWORK`：`testnet`（默认）或 `mainnet`
- `COPY_ENGINE_EXECUTION_MODE`：默认 `real_hl`
- `DATA_CENTER_PORT`：默认 `4108`
- `INTEL_PORT`：默认 `4104`
- `INTEL_WORKER_THREADS`：默认 `4`

## 启动基础设施（Docker 常驻容器）

启动 PostgreSQL（`15432`）、ClickHouse（`18123` / `19000`）与 Redis（`16379`）：

```bash
yarn infra:up
```

首次启动或更新数据库 schema 后，执行幂等迁移脚本（初始化表结构与只读账号 `echelon_research_ro`）：

```bash
yarn tsx scripts/apply-migrations.ts
```

查看容器状态：

```bash
docker ps --filter "name=echelonfi-"
```

停止基础设施（保留数据卷）：

```bash
yarn infra:stop
```

> 若需彻底移除容器（仍保留命名数据卷），可执行 `yarn infra:down`。

## 启动常驻服务（独立后台长期运行）

建议将以下两个数据采集微服务作为**独立常驻进程**长期运行，持续同步全量 371+ 永续交易数据与多线程市场情报；后续重启业务系统（`yarn dev:all`）时不会中断采集。

前置准备（如已编译可跳过 `yarn build`）：

```bash
yarn build && mkdir -p .tmp-logs
```

### 1. 交易数据中心 `data-center-service (4108)`

后台常驻启动（禁用内嵌情报采集，与 `intel-service` 解耦）：

```bash
DC_ENABLE_EMBEDDED_INTEL=false DATA_CENTER_PORT=4108 \
  nohup node services/data-center-service/dist/index.js \
  </dev/null >> .tmp-logs/data-center-4108.log 2>&1 &
```

前台调试启动：

```bash
DC_ENABLE_EMBEDDED_INTEL=false yarn dev:data-center
```

### 2. 市场情报采集 `intel-service (4104)`

后台常驻启动（启用 4 线程 `worker_threads` 并行采集）：

```bash
INTEL_PORT=4104 INTEL_WORKER_THREADS=4 \
  nohup node services/intel-service/dist/index.js \
  </dev/null >> .tmp-logs/intel-4104.log 2>&1 &
```

前台调试启动：

```bash
INTEL_WORKER_THREADS=4 yarn dev:intel
```

### 3. 健康检查、日志查看与优雅停止

```bash
# 健康与同步状态检查
curl -s http://127.0.0.1:4108/health
curl -s http://127.0.0.1:4108/v1/sync/status
curl -s http://127.0.0.1:4104/health
curl -s http://127.0.0.1:4104/v1/intel/status

# 实时查看日志
tail -f .tmp-logs/data-center-4108.log
tail -f .tmp-logs/intel-4104.log

# 查找 PID 并优雅停止（切勿误停其他进程）
lsof -nP -iTCP:4108 -sTCP:LISTEN
lsof -nP -iTCP:4104 -sTCP:LISTEN
kill -TERM <PID>
```

## 启动完整系统

确认 Docker 基础设施已就绪（常驻服务 `4108` / `4104` 已启动或交由脚本自动拉起）后，在根目录执行：

```bash
yarn build && yarn dev:all
```

说明：
- `scripts/dev-all.ts` 启动前会自动探活 `4108`（`data-center-service`）与 `4104`（`intel-service`）：**若已常驻运行则直接复用，未启动则自动拉起**；
- 随后并行拉起其余 6 个业务微服务及前端控制台，等待全部 `/health` 就绪后输出各服务 PID；
- 控制台访问地址：`http://127.0.0.1:5180`；
- 各服务日志目录：`.tmp-logs/<service-name>.log`；
- 按 `Ctrl+C`（或发送 `SIGINT` / `SIGTERM`）会优雅关闭由 `dev:all` 托管的子进程，**不会关闭外部独立常驻的 `4108` 与 `4104` 进程**。

### 单模块热重载开发（可选）

```bash
# 前端控制台（默认监听 5180）
yarn --cwd apps/panel dev

# 单个后端微服务示例
yarn --cwd services/ai-research-service dev
```

## 服务与端口总览

| 组件 | 端口 | 说明 | 健康检查 / 访问地址 |
| --- | --- | --- | --- |
| PostgreSQL | `15432` | 账户、订阅、锦鲤池、Skill、实验轮次 | `pg_isready`（容器内） |
| ClickHouse | `18123` / `19000` | 全量成交切片、K 线、资金费、情报、模型决策审计 | `http://127.0.0.1:18123/ping` |
| Redis | `16379` | 实时队列、锁与缓存 | `redis-cli ping`（容器内） |
| `ingest-service` | `4101` | HL 实时成交 WebSocket 接入 | `http://127.0.0.1:4101/health` |
| `account-service` | `4102` | SIWE 认证、资金/子账户管理与代理授权 | `http://127.0.0.1:4102/health` |
| `whale-radar-service` | `4103` | 锦鲤雷达、风险标签与常驻增量结算调度 | `http://127.0.0.1:4103/health` |
| `intel-service` | `4104` | 多线程消息/宏观情报采集（建议常驻） | `http://127.0.0.1:4104/health` |
| `decision-service` | `4105` | 双层决策引擎与版本化 Skill 路由 | `http://127.0.0.1:4105/health` |
| `copy-engine-service` | `4106` | 跟单执行引擎与按需冲突子账户隔离 | `http://127.0.0.1:4106/health` |
| `ai-research-service` | `4107` | 历史回测（实时对比/暂停/详情）与 AI 研究 | `http://127.0.0.1:4107/health` |
| `data-center-service` | `4108` | 全量 371+ 永续采集与按需补齐（建议常驻） | `http://127.0.0.1:4108/health` |
| `web-panel` | `5180` | 前端管理与跟单控制台 | `http://127.0.0.1:5180` |

## 架构文档索引

- 0.0.2 架构诊断与重构方案：[docs/EchelonFi_0.0.2_架构诊断与重构方案.md](docs/EchelonFi_0.0.2_架构诊断与重构方案.md)
- 0.0.2 系统全景与重构导图：[docs/雁阵系统0.0.2.xmind](docs/雁阵系统0.0.2.xmind)
- 文档目录总览：[docs/README.md](docs/README.md)
