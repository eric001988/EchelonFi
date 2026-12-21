---
doc_id: "wiki-log"
doc_type: "index"
title: "本地 LLM Wiki 编译与知识演进日志"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  tables: ["data_center.sync_watermarks", "research.experiment_rounds"]
tags: ["llm-wiki", "changelog", "audit"]
anonymized_verified: false
---

# 本地 LLM Wiki 编译与知识演进日志

本页记录 `scripts/wiki-compiler.ts` 的历次自动编译快照、本地数据中心覆盖演进与关键研究里程碑。返回 [总索引](./index.md)。

## 自动编译流水记录

<!-- AUTO:BEGIN -->
| 编译时间 (UTC) | 行情与交易切片统计 | 行业媒体与宏观统计 | 候选池与同步状态 |
| :--- | :--- | :--- | :--- |
| `2026-12-21T01:48:59.533Z` | K线=2759642 / 资金费=785243 / 成交=1331268 | 匿名媒体=920 / 宏观=212 | 候选=68361 / 水位线任务组=10 |
| `2026-12-19T13:03:44.358Z` | K线=2721462 / 资金费=778871 / 成交=349538 | 匿名媒体=645 / 宏观=210 | 候选=33361 / 水位线任务组=10 |
| `2026-12-19T08:57:06.905Z` | K线=511837 / 资金费=148483 / 成交=173367 | 匿名媒体=592 / 宏观=210 | 候选=22217 / 水位线任务组=10 |
| `2026-12-19T08:40:21.273Z` | K线=511837 / 资金费=148483 / 成交=173367 | 匿名媒体=588 / 宏观=210 | 候选=22217 / 水位线任务组=10 |
| `2026-12-19T07:31:04.221Z` | K线=90600 / 资金费=0 / 成交=0 | 匿名媒体=579 / 宏观=210 | 候选=22217 / 水位线任务组=5 |
| `2026-12-19T07:29:58.161Z` | K线=0 / 资金费=0 / 成交=0 | 匿名媒体=579 / 宏观=210 | 候选=22217 / 水位线任务组=4 |
<!-- AUTO:END -->

## 人工里程碑备注

- **Phase 1 定稿**：完成三方红队架构评审（4 项 P0 与 6 组 P1 全部闭环），确立 ClickHouse `echelonfi_raw` 物理分库 + `SQL SECURITY DEFINER` 脱敏视图、零双算 Unified Account 公式与全仓唯一 LLM Wiki Frontmatter Schema。
- **Phase 2 基建启动**：部署 ClickHouse & PostgreSQL `002` 增量迁移，上线行业/媒体情报采集器 V2、Hyperliquid 切片同步引擎与 `@echelonfi/decision-core` 点时数据源。
- **Phase 5 与 `v3.1.0-arena-fusion` 启动（2026-12-21）**：释放 Docker 构建缓存恢复分析型存储空间；精修 `chop-whipsaw-filter` 解除滞后四小时趋势指标对早期强顺势启动浪的误杀并注册 `v3.1.0-arena-fusion`（验证态，线上活跃基线仍锁死 `v2.0.0`），启动严格零重叠前向影子观察窗首轮二十笔真实决策模型采样（零缓存、零泄露）；完成主资金账户直连跟单与按需同币冲突隔离子账户改造及前端面板全维度适配。
