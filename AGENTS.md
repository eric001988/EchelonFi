# EchelonFi 项目工程约束（AGENTS.md）

本文件为 EchelonFi 仓库的最高优先级架构与开发红线。所有改动、重构与多 Agent 协作必须遵守，确保从开发期平滑演进至 1.0.0 生产弹性部署，不走弯路。

---

## 1. 资金安全与非托管红线

- **纯非托管铁律**：系统严禁保存、经手或代签用户主钱包私钥，严禁代发提币或资金划转指令；交易执行仅使用用户主钱包链上授权的无提币权 Agent 密钥（180d TTL）。
- **风控逃命优先**：所有 `reduceOnly` 平仓、减仓与原生止损单，**绝不得**因 AI 决策否决或 Builder Fee 未授权而拦截、延迟或拒单（必要时裸单放行）。
- **密钥零泄露**：严禁提交、打印或在日志/前端/报错中回显 `.env`、`.env.secrets` 及任何私钥、密码、API Key。

---

## 2. 微服务边界与 1.0.0 弹性扩缩纪律

- **目录与编译隔离**：
  - 公共底座保留在 `backend/{gen,migrations,sql,pkg,internal/model,internal/platform}`；
  - 12 个业务服务独立位于 `backend/services/<svc>/{cmd,internal}`（`gateway`、`copy-engine`、`radar-worker`、`whale-ingest`、`outbox-relay`、`trade-collector`、`decision-worker`、`intel-scraper`、`audit-logger`、`backtest-service`、`account-vault`、`ai-research-service`）；
  - 严禁业务服务之间互相 `import`（由 `backend/.golangci.yml` 的 `depguard` 规则强检）。
- **禁止新增「单机内存孤岛」与本机路径硬编码**：
  - 任何跨实例需共享的状态（心跳、任务进度、限流、JWT 吊销、去重、分布式锁/租约）必须落 **PostgreSQL / Valkey / NATS**，严禁放入 Go 进程全局 `map` 或依赖宿主机本地文件路径。
  - *已知单机历史遗留（准生产上云前集中收口，新代码严禁效仿）*：`gateway` 内存吊销表 `MemoryRevocationStore`、`defaultServiceSlotsFile` 槽位文件、`gateway` 单共享 `EVT_DOMAIN` 消费者、以及配置热重载广播消费者多实例隔离。
- **优雅缩容能力**：所有消费队列、轮询任务与长连接服务必须维护优雅排空（`RunWithDrain` / 租约释放 / 先刷盘后 Ack），确保未来弹性缩容时不丢单、不丢审计日志。
- **多副本扩缩分层认知**：`gateway`、`copy-engine`、`decision-worker`、`backtest-service` 按无状态/租约抢占面向水平自动扩缩；`trade-collector`、`whale-ingest` 按 `shard_leases` 分片稳态部署；其余轻负载服务按 1~2 副本高可用部署。

---

## 3. 数据真源、双网隔离与防造假铁律

- **ClickHouse 严禁 `FINAL`**：禁止在后台看板、高频查询或业务大表上使用 `FINAL` 拖垮查询；容量、行数与分区信息统一查 `system.parts` 与 `system.disks`。
- **主网/测试网严格隔离**：行情、K 线、雷达筛选与历史回测统一使用主网真实数据；用户资金、跟单执行、盈利与 Builder Fee 统计严格按 `execution_network`（`mainnet` / `testnet`）隔离，严禁混算，严禁将测试地址写入主网默认配置。
- **零造假与真实进度条**：
  - 严禁编造 mock 营收、mock 成交或伪百分比进度条；
  - 尚未接通真实写入的指标必须显示 `0` 并标注真实状态；无固定总量的流式任务展示流动状态与实时速率（`items/min`），不得伪造百分比。
- **数据库迁移遵循 Expand-Contract**：
  - PG 迁移只增不删（禁止在 `Down` 或演进迁移中直接 `DROP COLUMN` / 破坏性改表）；
  - 建索引必须加 `CONCURRENTLY`，并在文件顶部声明 `-- +goose NO TRANSACTION` 与 `SET lock_timeout`，通过 `task check:migrations`。

---

## 4. 源码零业务版本号铁律

- `proto/`、`backend/`、`frontend/apps/` 中的包名、目录名、路由、表列名、队列名与代码标识符**严禁**包含业务版本号（如 `/v2`、`echelon.v2`、`v2_`、`schema_version` 等，第三方依赖路径白名单除外）。
- 版本只通过 Git 分支与 Tag（统一 `v` 前缀，如 `v0.2.0`，避免与分支同名冲突）表达。

---

## 5. 契约生成、前端隔离与工具规范

- **唯一真相源与生成顺序**：
  - RPC 与消息契约修改 `proto/`，SQL 修改 `backend/sql/queries/`；
  - 变更后统一在仓库根目录运行 `task gen`（严格先 `sqlc generate` 再 `buf generate`），**严禁手改** `backend/gen/` 与 `frontend/packages/proto-client/gen/`。
- **前端依赖与产物隔离**：
  - Node.js / 前端操作统一使用 **`yarn`**（`yarn install` / `yarn add`），严禁使用 `npm`；
  - `frontend/apps/web`（`:5280`）与 `frontend/apps/admin`（`:5281`）物理隔离，`web` 构建产物严禁泄露 `admin` 或 `internal` 特权符号（`task check:isolation` 强检）。

---

## 6. 当前阶段边界与代码简洁原则

- **单仓单模块**：保持单仓 Monorepo 与单一 `backend/go.mod`，不拆 Git 仓库、不拆多 `go.mod`、不引入 `go.work`。
- **软下线冻结模块**：「AI 研究中心」与「提案审批」当前处于软下线状态——**保留现有源码、Proto 与 `research.*` 表不删除**，但不再开发新功能，不挂载到 Admin 导航、默认请求或核心健康红灯。
- **拒绝提前过度建设**：本地开发打磨阶段不提前编写 12 套独立 Dockerfile、K8s Manifest、Helm Chart 或 Service Mesh。
- **代码简洁控制**：外部输入在入口校验一次，内部靠类型系统流转；单次逻辑就近内联；不为“理论上更稳”堆砌无意义防御分支。

---

## 7. 验证门禁与本地常驻栈约定

- **定向验证优先**：改动完成后仅运行本次改动涉及的定向 `go test` / 前端检查以及受影响的门禁脚本，除非用户明确要求，不默认跑全量慢测试。
- **常用门禁命令（仓库根目录执行）**：
  - 代码生成：`task gen`
  - 密钥扫描：`task check:gitleaks`
  - 零版本号：`task check:no-version`
  - 迁移兼容：`task check:migrations`
  - Proto/SQL：`task check:proto`、`task check:sqlc`
  - 前端隔离：`task check:isolation`
- **不误停本地运行栈**：本机常驻 13 个后端微服务（`:4200`~`:4212`、`:4299`）、双前端（`:5280`/`:5281`）与 Docker L6 容器（PG `:25432`、CH `:28123`、Valkey `:26379`、NATS `:24222`），未经明确需求不要随意停杀用户原有常驻进程。

---

## 8. 防误伤上线与发布闸门规范

- **停机取消不记红条**：`trade-collector` 等采集/同步服务的所有失败落库入口必须过滤 `context.Canceled`，禁止因正常 `SIGTERM` 重启打断在途请求而污染 `collector.sync_watermarks` 监控看板。
- **高风险改动小步分批上线**：涉及底层网络传输（`pkg/netpool`）、上游 SDK（`pkg/hlsdk`）、限流冷却或采集/执行主链路的改动，必须小步分批上线并逐个验证，严禁一次性大面积覆盖重启。
- **强制四步上线流程（`scripts/safe-rollout.sh`）**：
  1. **前置真网 + 并发烟测**：先运行 `task smoke:net`（复用真实 `netpool`/`hlsdk`/`marketcandles` 验证 Hyperliquid / Binance / Bybit / OKX 协议连通性 + 24 协程短超时令牌桶排队）；
  2. **自动备份旧二进制**：覆盖二进制前必须保留 `*.prev` 备份；
  3. **重启后 60 秒业务指标闸门**：执行 `./scripts/safe-rollout.sh <service>`（或 `task ops:safe-rollout -- <service>`），校验 `/health=200`、日志无连续 `>= 3` 条 `ERROR` 且无 `malformed HTTP response`/`netpool: rate limit wait cancelled`；对 `trade-collector` 强检 `collector.sync_watermarks` **0 新增 `failed`** 且核心队列在推进；
  4. **未达标自动回滚**：任一闸门不通过立刻自动恢复 `*.prev` 止血并退出非零状态码，**只有闸门全绿才算交付完成**。

---

## 9. 核心数据资产永续保护红线

- **不可再生核心资产范围**：用户历史回测（`backtest.jobs` / `backtest.job_events` / `backtest.job_checkpoints`）、实盘与测试网跟单全链路（`engine.subscriptions` / `engine.signals` / `engine.orders` / `engine.executions` / `engine.position_allocations` / `engine.position_epochs`）、AI 决策缓存与效果归因（`decision.prompt_cache` / `decision.prompt_skills`、ClickHouse `model_decisions` / `model_decision_outcomes` / `user_operation_logs`）以及账户与资金流水（`vault.users` / `vault.accounts` / `vault.transfers`）属于后续 AI 自主进化不可再生核心资产，**严禁因版本迭代丢弃或清空**。
- **严禁破坏性卷操作**：严禁对运行中的 PG/CH 数据卷执行 `docker compose down -v` 或任何重置数据库操作。
- **升级前强制快照校验**：任何跨版本升级、Schema 大改或迁移前，必须先执行 `task ops:backup-assets` 在仓库外生成带精确行数与 SHA-256 校验的 `manifest.json` 快照。
- **门禁不可豁免阻断**：`scripts/check-migrations-compat.sh` 对受保护核心资产表的 `DROP TABLE` / `TRUNCATE` / `DELETE FROM` 执行**不可豁免拦截**，即使 `CONTRACT_APPROVED=true` 亦禁止放行。
