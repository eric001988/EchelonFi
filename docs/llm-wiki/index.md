---
doc_id: "wiki-index"
doc_type: "index"
title: "EchelonFi 本地 LLM Wiki 知识库总索引"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  ch_dataset_rows: 4877285
  tables: ["echelonfi.hl_candles", "echelonfi.hl_funding_rates", "echelonfi.hl_trader_fills", "echelonfi.v_intel_media_anonymized", "echelonfi.intel_macro_indices", "data_center.sync_watermarks", "radar.trader_candidates"]
tags: ["llm-wiki", "index", "data-center", "phase-2"]
anonymized_verified: false
---

# EchelonFi 本地 LLM Wiki 知识库总索引

本知识库由本地 PostgreSQL 与 ClickHouse 数据中心实时编译驱动，采用**「自动编译数据区（`AUTO:BEGIN` ~ `AUTO:END`）+ 人工与 AI 洞见评注区」**双区保护机制，作为锦鲤雷达 V2、决策机器人 V2 与 AI 研究中心多轮调优的唯一知识沉淀中枢。

## 知识导航目录

- [数据中心表结构与 PIT 契约字典](./data-dictionary.md)
- [反作弊 / 反对冲 / 反浮亏图谱](./anti-hedge-patterns.md)
- [锦鲤风格分类谱系与可跟单评分规范](./koi-taxonomy.md)
- [决策 Skill 知识档案目录](./skills/README.md)
- [多轮研究实验复盘目录](./experiments/README.md)
- [错杀（FN）与漏拦（FP）匿名案例库](./cases/README.md)
- [Wiki 自动编译与知识演进日志](./log.md)

## 本地数据中心实时画像（自动编译）

<!-- AUTO:BEGIN -->
> 最近编译时间（UTC）：`2026-12-21T01:48:59.533Z` | 校验路径：只读研究账号 `echelon_research_ro` + PostgreSQL 只读巡检

| 数据域 | 核心库表 / 视图 | 当前记录数 | 覆盖规模与跨度 |
| :--- | :--- | ---: | :--- |
| 全量永续合约宇宙 | `data_center.slice_universe_coins` | 371 | candidate_backfill_pinned=38, core_anchor=15, dynamic_top30=15, full_perp_hip3=166, full_perp_native=137（hip3_perp=193 / 4 DEX, perp=178） |
| 多周期已收盘 K 线 | `echelonfi.hl_candles` | 2759642 | 15m:1732525(371币,51.8d) / 1h:785038(371币,96.8d) / 4h:242079(371币,121.8d) |
| 全网历史资金费率 | `echelonfi.hl_funding_rates` | 785243 | 371 币种，跨度 96.7d |
| 交易切片双边流 | `echelonfi.hl_market_trades_slice` | 4086433 | 371 币种（兼容旧 `market_fills`=468932） |
| 交易者 90d 聚合明细 | `echelonfi.hl_trader_fills` | 1331268 | 1037 地址，跨度 91.7d |
| 交易者定时持仓快照 | `echelonfi.hl_trader_position_snapshots` | 10955 | 2864 地址 |
| 匿名化行业与公告情报 | `echelonfi.v_intel_media_anonymized` | 920 | 10 个实测源，`7` 类规则标签（注册源=11，别名=656） |
| 按分类×资产展开事件 | `echelonfi.intel_asset_category_events` | 1650 | 918 条独立消息展开覆盖 166 个资产符号 |
| 宏观情绪定点指数 | `echelonfi.intel_macro_indices` | 212 | fear_greed_index=212天(最新:14/extreme_fear) |
| 零排行榜候选池 | `radar.trader_candidates` | 68361 | 已深度回溯 `1008` 人；历史基准 `radar.whales`=71 |
| 决策归因与操作审计 | `v_model_decision_dataset` / `user_operation_logs` | 1712 / 5 | 已建表就绪，待 Phase 3/4 接入 |

### 同步水位线健康度（`data_center.sync_watermarks`）

| 任务类型 | 作用域数 | 正常 (`ok`) | 失败 (`failed`) | 累计同步记录数 |
| :--- | ---: | ---: | ---: | ---: |
| `hl_candles` | 1113 | 1113 | 0 | 4483695 |
| `hl_funding` | 371 | 371 | 0 | 1155326 |
| `hl_position_snapshots` | 2864 | 2864 | 0 | 10955 |
| `hl_trader_fills` | 1008 | 1008 | 0 | 1268939 |
| `hl_trader_funding` | 1008 | 1008 | 0 | 429840 |
| `hl_trader_ledger` | 1008 | 1008 | 0 | 46496 |
| `hl_trades_discovery` | 1 | 1 | 0 | 7417923 |
| `intel_binance_cms` | 1 | 1 | 0 | 257 |
| `intel_macro_indices` | 1 | 1 | 0 | 1316 |
| `intel_rss` | 9 | 9 | 0 | 661 |
<!-- AUTO:END -->

## 人工与 AI 洞见评注

- **Phase 2 阶段目标**：建立零未来函数、物理隔离原始媒体、全链路可审计的本地数据中心，摆脱对官方排行榜的依赖，实现「交易切片 + 多周期已收盘 K 线 + 资金费 + 匿名化行业/宏观情报 + 操作审计日志」同源统一落盘。
- **匿名化红线说明**：所有位于 [skills/](./skills/README.md)、[experiments/](./experiments/README.md)、[cases/](./cases/README.md) 目录的页面均必须保持 `anonymized_verified: true`，并通过 `@echelonfi/decision-core` 单源导出的 `scanAnonymizationLeaks` 扫描门禁。
