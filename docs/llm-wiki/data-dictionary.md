---
doc_id: "wiki-data-dictionary"
doc_type: "schema"
title: "本地数据中心表结构、权限隔离与 PIT 查询字典"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  ch_dataset_rows: 4877285
  tables: ["echelonfi.hl_market_trades_slice", "echelonfi.hl_candles", "echelonfi.hl_funding_rates", "echelonfi.hl_trader_fills", "echelonfi.hl_trader_ledger_updates", "echelonfi.hl_trader_funding_payments", "echelonfi.hl_trader_position_snapshots", "echelonfi.v_intel_media_anonymized", "echelonfi.intel_macro_indices", "echelonfi.user_operation_logs", "echelonfi.model_decisions", "echelonfi.model_decision_outcomes", "echelonfi.v_model_decision_dataset"]
tags: ["schema", "clickhouse", "postgres", "pit-contract"]
anonymized_verified: false
---

# 本地数据中心表结构、权限隔离与 PIT 查询字典

本页汇总 EchelonFi v2 本地数据中心的 ClickHouse 与 PostgreSQL 核心表结构、只读权限隔离边界与点时查询（Point-In-Time）硬契约。返回 [总索引](./index.md)。

## 核心表实时覆盖概览（自动编译）

<!-- AUTO:BEGIN -->
> 自动编译快照时间：`2026-12-21T01:48:59.533Z`

### 1) ClickHouse 实时表行数与覆盖时间窗

| 表 / 视图 | 行数 | 覆盖最早时间 (UTC) | 覆盖最新时间 (UTC) | 时间跨度 |
| :--- | ---: | :--- | :--- | ---: |
| `hl_candles` (`15m`, 371币) | 1732525 | 2026-10-30T07:15Z | 2026-12-21T01:45Z | 51.8d |
| `hl_candles` (`1h`, 371币) | 785038 | 2026-09-15T07:00Z | 2026-12-21T01:00Z | 96.8d |
| `hl_candles` (`4h`, 371币) | 242079 | 2026-08-21T04:00Z | 2026-12-21T00:00Z | 121.8d |
| `hl_funding_rates` | 785243 | 2026-09-15T08:00Z | 2026-12-21T01:00Z | 96.7d |
| `hl_market_trades_slice` | 4086433 | 2026-12-14T09:46Z | 2026-12-21T01:48Z | 6.7d |
| `hl_trader_fills` | 1331268 | 2026-09-20T09:30Z | 2026-12-21T01:40Z | 91.7d |
| `hl_trader_ledger_updates` | 46709 | 2026-06-22T11:50Z | 2026-12-21T01:25Z | 181.6d |
| `hl_trader_funding_payments` | 431280 | 2026-09-21T00:00Z | 2026-12-21T01:00Z | 91.0d |
| `hl_trader_position_snapshots` | 10955 | 2026-12-19T07:37Z | 2026-12-21T01:46Z | 1.8d |
| `intel_asset_category_events` | 1650 | 2025-12-02T15:01Z | 2026-12-21T01:43Z | 383.4d |
| `user_operation_logs` | 5 | 2026-12-19T12:04Z | 2026-12-19T12:16Z | 0.0d |

### 2) 匿名媒体视图按来源与规则分类统计（`v_intel_media_anonymized`）

| 情报来源 (`source`) | 去重首版条数 | 独立 30m 桶数 | 最早发布时间 (UTC) | 最新发布时间 (UTC) |
| :--- | ---: | ---: | :--- | :--- |
| `binance_cms` | 257 | 255 | 2026-09-10T09:30Z | 2026-12-18T15:57Z |
| `blockworks_rss` | 50 | 50 | 2025-12-02T15:01Z | 2026-01-07T14:00Z |
| `coindesk_rss` | 20 | 19 | 2026-12-17T11:06Z | 2026-12-21T00:22Z |
| `cointelegraph_rss` | 36 | 35 | 2026-12-17T09:26Z | 2026-12-21T01:32Z |
| `decrypt_rss` | 39 | 38 | 2026-12-15T13:38Z | 2026-12-20T15:01Z |
| `dlnews_rss` | 40 | 37 | 2026-04-30T09:52Z | 2026-12-17T19:25Z |
| `odaily_rss` | 195 | 181 | 2026-12-19T06:22Z | 2026-12-21T01:43Z |
| `panews_rss` | 234 | 199 | 2026-12-18T11:16Z | 2026-12-21T01:39Z |
| `theblock_rss` | 27 | 27 | 2026-12-17T16:55Z | 2026-12-20T21:48Z |
| `wublock_rss` | 22 | 22 | 2026-11-30T11:47Z | 2026-12-20T10:46Z |

| `event_category` (`rule-v1`) | 条目数 | 跨语种独立去重桶 (`uniqExact`) |
| :--- | ---: | ---: |
| `none` | 582 | 470 |
| `market_structure_other` | 160 | 157 |
| `exchange_or_protocol_hack` | 87 | 78 |
| `regulatory_enforcement` | 46 | 39 |
| `macro_rate_cpi` | 24 | 22 |
| `etf_or_institutional_flow` | 14 | 14 |
| `liquidation_cascade` | 7 | 7 |
<!-- AUTO:END -->

## 一、ClickHouse 核心数据表与物理安全视图

| 库表 / 视图 | 引擎 / 安全属性 | 核心用途 | 点时（PIT）与防泄露硬约束 |
| :--- | :--- | :--- | :--- |
| `echelonfi.hl_market_trades_slice` | `ReplacingMergeTree(ingested_at_ms)` | Top 30 + Pinned 双边成交流 | 标记 `is_ws_snapshot`，区分 `taker_address`/`maker_address` |
| `echelonfi.hl_candles` | `ReplacingMergeTree(ingested_at_ms)` | `15m / 1h / 4h` 已收盘 K 线 | 仅落盘 `is_closed = 1`，查询严格 `close_time_ms <= asOfMs` |
| `echelonfi.hl_funding_rates` | `ReplacingMergeTree(ingested_at_ms)` | 全网币种每小时资金费与溢价 | 严格 `funding_time_ms <= asOfMs`，最新值超 3h 置 `null` |
| `echelonfi.hl_trader_fills` | `ReplacingMergeTree(ingested_at_ms)` | 交易者聚合历史成交明细 | 唯一写源 `REST aggregateByTime=true`，严格 `fill_time_ms < asOfMs`，保留负 `fee` 与 `is_self_liquidation` |
| `echelonfi.hl_trader_ledger_updates` | `ReplacingMergeTree(ingested_at_ms)` | 交易者非资金费账本事件 | 用于 TWR 净值还原（剥离出入金）与强平交叉核验 |
| `echelonfi.hl_trader_funding_payments` | `ReplacingMergeTree(ingested_at_ms)` | 交易者个人资金费结算明细 | 用于精准计算资金费套利主导比 $S_{\text{fund}}$ |
| `echelonfi.hl_trader_position_snapshots` | `ReplacingMergeTree(ingested_at_ms)` | 交易者定时持仓与浮亏快照 | 落盘 `account_abstraction` 与零双算 `effective_account_value` / `perp_unrealized_pnl_ratio`；历史无快照严格返回 `null` |
| `echelonfi_raw.intel_media_items` | `MergeTree`（独立原始隔离库） | 原始新闻与交易所公告审计底表 | **`echelon_research_ro` 内核级 `ACCESS_DENIED`**；Immutable First-Seen |
| `echelonfi.v_intel_media_anonymized` | `SQL SECURITY DEFINER` 视图 | 100% 匿名化媒体事件特征 | 剥离原文/标题/URL；暴露 `source_category` / `primary_asset` / `asset_class` 共 17 匿名列 |
| `echelonfi.intel_asset_category_events` | `MergeTree`（前缀索引展开表） | 按 `asset_symbol × event_category × effective_available_at_ms` 高速点查 | 物理不含原文/标题/URL；`market_wide`/`major_only`/`altcoin_sector` 必同步展开 `'MARKET'` 行保障 4 分支零遗漏 |
| `echelonfi.intel_macro_indices` | `ReplacingMergeTree(ingested_at_ms)` | 宏观情绪定点指数（如 F&G） | 严格 `effective_available_at_ms = published_at_ms + 3_600_000` |
| `echelonfi.user_operation_logs` | `MergeTree` | 统一用户操作审计日志 | 旁路非阻塞写入，记录登录/开户/充提/订阅/调参/开关/手动平仓 |
| `echelonfi.model_decisions` | `MergeTree`（不可变） | 决策模型输入特征与裁决主表 | `final_action` 严格锁定 `follow / reduce / skip` |
| `echelonfi.model_decision_outcomes` | `ReplacingMergeTree(updated_at_ms)` | 事后 `1h/4h/24h/平仓` 归因表 | 离线单队列串行全列合并回填，决策链路严禁读取 |
| `echelonfi.v_model_decision_dataset` | 自动 `argMax` 合并视图 | 研究分析统一数据集视图 | 消除下游漏写 `FINAL` 导致统计翻倍 |

## 二、PostgreSQL 业务与研究增量表

- **`data_center.sync_watermarks`**：记录 K 线、资金费、交易者回溯、宏观指数、交易所公告及 9 路 RSS 的断点水位线与连续失败计数。
- **`data_center.slice_universe_coins`**：动态追踪全量在交易永续合约宇宙（原生永续 + 全部 HIP-3 DEX 永续，支持 `core_anchor`、`dynamic_top30`、`full_perp_native`、`full_perp_hip3`、`whale_position_pinned`、`candidate_backfill_pinned` 分层与 `dex`/`market_type`/`is_delisted` 上下架追踪），`BTC` 永久锚定。
- **`data_center.intel_source_registry` / `intel_category_taxonomy` / `intel_asset_aliases`**：支撑 `intel-service (4104)` 独立多线程常驻消息采集微服务的源健康度注册、8 大分类元数据以及 371+ 原生/HIP-3 资产中英文别名映射。
- **`radar.trader_candidates`** & **`radar.candidate_pool_daily_snapshots`**：零排行榜三级漏斗（L1→L2→L3）候选交易者池与每日不可变快照（防冷启动幸存者偏差）。
- **`radar.filter_rulesets`**：版本化锦鲤筛选与反作弊规则集。
- **`decision.prompt_skills`**：版本化决策 Skill 模板库（`uq_prompt_skills_one_active` 保障同 `skill_id` 至多 1 个活跃版）。
- **`research.experiment_rounds`**：多轮调优与 Holdout 盲测治理表（`uq_experiment_rounds_sealed_holdout_once` 物理锁防止重复消费同一盲测窗）。

## 人工与 AI 洞见评注

- 既有核心业务表 `account.*`、`engine.*`、`radar.whales`（68 条历史样本）与 `decision.decisions`（122 条历史记录）保持零破坏兼容，便于新旧算法同窗对照。
- 历史冷启动窗口（部署上线 `T+0` 前）仅包含可回溯源（F&G 180d+ 与交易所历史公告 95d+，且公告仅凭不可变标题分类），严禁事后抓取历史新闻正文回填。
