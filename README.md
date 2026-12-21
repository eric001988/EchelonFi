# EchelonFi 0.0.2（全新 Go 六层无状态微服务骨架）

当前 `0.0.2` 分支已完成安全清零，准备从零构建全新的 **Go 后端（L2 Controller + L3 严格无状态后台微服务 + L4 独立有状态服务 + L5 强类型模型层 + L6 PG 18.3 / ClickHouse 24.8 / Valkey 8 / NATS JetStream）+ React/Vite 前端（Yarn v4 + Turborepo）** 六层架构。

## 重要说明

1. **`0.0.1` 历史版本隔离**：
   - `0.0.1` 分支（`8b6d1a2e`）与标签 `v0.0.1-final`（`49080074`）永久封存、不再改动；
   - 独立可运行的 0.0.1 备份副本与四重数据库/代码冷备已保存至 `/Users/qwusr/Documents/EchelonFi-0.0.1-backup/`。
2. **保留的本地资产**：
   - `env` 与 `.tmp-dev-builder.json` 已就地保留并收紧权限为 `0600`（不纳入 Git），Phase 2 实链冒烟将沿用其中 Testnet 凭证；
   - `docs/` 全量文档、研究报告与 LLM Wiki 已完整保留；
   - 旧版 SQL DDL 与 compose 已归档至 `docs/legacy-schema-ref/` 仅作字段语义参考；
   - 存量 `gemini-decision-cache.jsonl`（7.4MB / 1,221 行）已迁至本地 ignored 的 `docs/legacy-data-ref/`，待 Phase 1 导入 PostgreSQL `decision.prompt_cache`。
3. **端口与数据卷隔离**：
   - 后续 0.0.2 新 Docker 基础设施启动时将使用独立的容器名、数据卷名与端口段，绝不与当前保留运行的 0.0.1 实例冲突。
4. **开发硬约束**：
   - 后端 Go 全新实现，前端 Node.js 统一使用 Yarn v4（`nodeLinker: node-modules`，禁用 npm/pnpm/PnP）；
   - 开发阶段代码、proto、路由、表列与队列名零业务版本号（版本仅由 Git 分支体现）。
