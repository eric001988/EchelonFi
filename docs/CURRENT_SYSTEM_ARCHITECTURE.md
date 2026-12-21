# EchelonFi（雁阵）· 当前系统架构文档（现状盘点版）

> 本文档仅整理**当前已在仓库中落地实现并运行的系统架构与功能模块**，不包含任何未完成的后续阶段规划。

## 一、系统总体架构图

```mermaid
flowchart TB
  subgraph L1["1. 终端交互层"]
    PANEL["Web 量化终端 apps/panel (:5180)\n7 页面 + 5 组件 · Vite 反向代理"]
  end

  subgraph L2["2. 8 大独立微服务层 (TypeScript / Fastify)"]
    ING["ingest-service (:4101)\nHL 实时信号采集与去重"]
    ACC["account-service (:4102)\nSIWE / 主账户直连 / 按需冲突隔离"]
    RAD["whale-radar-service (:4103)\nV2/V3 反作弊 + 常驻增量结算调度器"]
    INT["intel-service (:4104)\n常驻 4 线程情报与别名采集"]
    DEC["decision-service (:4105)\nSkill 引擎 + Gemini + 37 列审计"]
    ENG["copy-engine-service (:4106)\n默认 1.0x 执行引擎 + 安全停单"]
    RES["ai-research-service (:4107)\n模拟回测 / 前向 Shadow / Wiki API"]
    DC["data-center-service (:4108)\n常驻 371 永续采集与 L1/L2/L3 回溯"]
  end

  subgraph L3["3. 4 大共享核心包 (packages/*)"]
    CON["@echelonfi/contracts\nZod 契约与 Streams 协议"]
    CORE["@echelonfi/decision-core\nRound-Trip / MtM / 匿名器 / PromptAssembler"]
    SDK["@echelonfi/hl-sdk\nHyperliquid Info & Exchange SDK"]
    KIT["@echelonfi/service-kit\nFastify 工厂 / DB 客户端 / OperationLogger"]
  end

  subgraph L4["4. 本地存储与知识基座"]
    PG[("PostgreSQL 18 (:15432)\n6 Schemas")]
    CH[("ClickHouse 24.8 (:18123)\nechelonfi + echelonfi_raw 隔离视图")]
    RD[("Redis 7 (:16379)\nStreams 信号总线 + 缓存")]
    WIKI["docs/llm-wiki/\n22 份已验匿名 Markdown 档案"]
  end

  subgraph L5["5. 外部生态依赖"]
    HL["Hyperliquid 主/测网\n(WS + REST · 371 永续)"]
    PRV["Privy 嵌入式钱包\n(按需开户)"]
    GEM["Gemini API\n(gemini-decision-2 / 3.5-flash-lite)"]
    SRC["11 大免 Key 情报源\n(RSS / Binance CMS / F&G)"]
  end

  PANEL --> ING & ACC & RAD & INT & DEC & ENG & RES & DC
  HL --> DC & ING
  SRC --> INT
  PRV --> ACC
  GEM --> DEC & RES
  DC --> CH & PG
  INT --> CH & PG
  ING --> RD & CH
  RAD --> CH & PG & RD
  DEC --> CORE & INT & CH & PG
  ENG --> RD & ACC & DEC & HL & PG & CH
  RES --> CORE & CH & PG & WIKI
  ACC --> PG & HL
  ING & ACC & RAD & INT & DEC & ENG & RES & DC -.-> CON & KIT
  DC & ING & ACC & ENG & RAD -.-> SDK
```

## 二、8 大微服务端口与职责速查

| 端口 | 服务名 | 源码目录 | 核心职责 | 常驻形态 |
| :---: | :--- | :--- | :--- | :--- |
| `4101` | `ingest-service` | `services/ingest-service/src/` | 订阅 HL 官方 WS 实时成交、幂等去重、推 Redis Streams 与落兼容表 | `dev:all` 托管 |
| `4102` | `account-service` | `services/account-service/src/` | SIWE 登录（0 Privy MAU）、主资金账户直连交易授权、按需冲突隔离子账户与回收、提现 EIP-191 守卫 | `dev:all` 托管 |
| `4103` | `whale-radar-service` | `services/whale-radar-service/src/` | 四大反作弊检测器、双口径全摩擦评分、风险风格打标、**内置 `RadarV2RescoreScheduler` 常驻增量结算调度器** | `dev:all` 托管 + 内置定时调度 |
| `4104` | `intel-service` | `services/intel-service/src/` | 4 线程 `worker_threads` 抓取 11 大免 Key 源、8 大分类脱敏、656 条资产别名匹配 | **独立常驻**（`dev:all` 自动复用） |
| `4105` | `decision-service` | `services/decision-service/src/` | 自适应路由 `v2.0.0` / `v3.0.0` / `v3.1.0-arena-fusion`、调用 `gemini-decision-2`、前向 Shadow 异步观测、37 列落盘 | `dev:all` 托管 |
| `4106` | `copy-engine-service` | `services/copy-engine-service/src/` | 消费信号执行跟单、默认锁死 `1.0x`、单边不利追高拦截、平仓永久豁免直通、同币冲突按需溢出隔离子账户 | `dev:all` 托管 |
| `4107` | `ai-research-service` | `services/ai-research-service/src/` | 用户跟单前 K 线模拟回测、实验与归因、前向 Shadow 汇总 API、LLM Wiki 防穿越只读 API | `dev:all` 托管 |
| `4108` | `data-center-service` | `services/data-center-service/src/` | 4 分片 WS 采集全量 371 活跃永续（178 原生 + 193 HIP-3）、15m/1h/4h K 线、资金费率、L1/L2/L3 漏斗与 90 天回溯、持仓浮亏快照 | **独立常驻**（`dev:all` 自动复用） |
| `5180` | `apps/panel` | `apps/panel/src/` | 7 大业务页面 + 5 大复用组件，Vite 反向代理全部 8 个微服务 | `dev:all` 托管 |

## 三、双库核心表归属（实时数据快照）

### ClickHouse 24.8 (`:18123 / 19000`)
- `echelonfi.hl_market_trades_slice`：全量 371 永续实时双边成交切片（425万+ 行，TTL 90d）
- `echelonfi.hl_candles`：15m / 1h / 4h 已收盘 K 线（368万+ 行，TTL 730d）
- `echelonfi.hl_funding_rates`：全网每小时资金费率与溢价率（79.4万+ 行，TTL 730d）
- `echelonfi.hl_trader_fills`：候选交易者 90d 完整历史成交（137万+ 行，保留负返佣与自强平标记）
- `echelonfi.hl_trader_funding_payments`：个人资金费收支流水（44.3万+ 行）
- `echelonfi.hl_trader_ledger_updates`：非资金费账本（出入金/划转/强平，4.75万+ 行）
- `echelonfi.hl_trader_position_snapshots`：定时持仓与浮亏快照（防 Unified Account 洗白，1.12万+ 行）
- `echelonfi.model_decisions`（37 列完整对话）& `echelonfi.model_decision_outcomes`（事后归因）
- `echelonfi_raw.intel_media_items`（物理隔离原文）→ `echelonfi.v_intel_media_anonymized`（DEFINER 脱敏视图）+ `echelonfi.intel_asset_category_events`
- `echelonfi.user_operation_logs` & 兼容旧表 `market_fills` / `market_snapshots`

### PostgreSQL 18 (`:15432`)
- `data_center`：`slice_universe_coins`（371 活跃永续）、`sync_watermarks`、`intel_source_registry`、`intel_category_taxonomy`、`intel_asset_aliases`
- `radar`：`filter_rulesets`（`v2.0.0-baseline` active）、`trader_candidates`（6.92万+ 发现池，已回溯 **1,037 人全部结算完毕**，`pending=0`）、`candidate_pool_daily_snapshots`、`whales`（含 **25 位** V2 验真 S/A/B 锦鲤）
- `decision`：`prompt_skills`（`v2.0.0` active 8 条、`v3.0.0-arena-fusion` validation 8 条、`v3.1.0-arena-fusion` validation 8 条）
- `research`：`experiment_rounds`（含 2 条 `sealed_holdout` 物理唯一锁 `holdout_consumed=t`）
- `account` / `engine`：账户加密密钥、主资金账户直连状态、订阅与 `coin_account_routes` 按需隔离路由

## 四、可视化交互文档
- 交互式架构图：[EchelonFi_现状系统架构图.html](./EchelonFi_现状系统架构图.html)
- 交互式功能模块思维导图：[EchelonFi_现状功能模块思维导图.html](./EchelonFi_现状功能模块思维导图.html)
