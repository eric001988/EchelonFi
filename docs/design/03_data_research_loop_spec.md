# EchelonFi 0.0.2 数据中心与 AI 研究闭环工程规范

> **文档定位**：本规范为 `EchelonFi 0.0.2` 六层无状态微服务架构的 **Phase 1~3 直接编码蓝图**，覆盖「**P1-3 数据中心重构与零 `FINAL` ClickHouse 架构**」与「**P2-1 L4 独立有状态服务与 AI 研究闭环**」。
>
> **对齐基线**：严格对齐看板 `#371`《六层无状态微服务与零停机热升级最终架构定案书》、`docs/EchelonFi_0.0.2_架构诊断与重构方案.md` 及 `docs/legacy-schema-ref/`。
>
> **硬性红线**：
> 1. **零业务版本号**：本文全部 SQL DDL、视图、表列、队列、Subject、Go 接口与字段均禁用业务版本号（如 `v1`、`v2`、`schema_version`），统一以内容哈希或摘要替代（`questions_hash`、`ruleset_hash`、`assembler_hash`、`classifier_hash`、`skill_digests`、`config_digest`、`git_commit_sha`）。
> 2. **严格分层边界**：L3/L4 严禁绕过 L5（`backend/internal/model/`）直引 PG/CH/Valkey/NATS 驱动；`os/exec` 仅允许出现在 `backend/internal/model/archive/`；L4 仅对 L2 暴露 HMAC 内部 RPC，零直连 L3。
> 3. **隔离 0.0.1**：开发端口固定使用 0.0.2 独立段（PG `127.0.0.1:25432`、CH HTTP `127.0.0.1:28123` / Native TCP `127.0.0.1:29000`、Valkey `127.0.0.1:26379`、NATS `127.0.0.1:24222` / 监控 `28222`），严禁触碰 0.0.1 运行实例与备份目录。

---

## 一、服务归位、职责边界与数据流总览

### 1.1 相关模块归位与连接池/探针预算

| 模块 | 层级 | 状态属性 | 核心职责 | 生产 `pgxpool.MaxConns` | 0.0.2 本机聚合 | 探针/RPC 端口 |
| --- | :---: | --- | --- | :---: | :---: | --- |
| `trade-collector` | L3 | 严格无状态 | 371+ 币 HL WS/REST 行情采集（`K=4~8` 分片租约 + 内存批缓冲），**直刷 CH `PrepareBatch`** | `2` | 并入 `worker-bundle` | `4208`（独立探针） |
| `intel-scraper` | L3 | 严格无状态 | 11 大免 Key 情报源抓取、规则分类、脱敏展开写 CH/PG | `3` | 并入 `worker-bundle` | `4204`（独立探针） |
| `audit-logger` | L3 | 严格无状态 | Pull 消费 `AUDIT_LOG` → 批写 CH `user_operation_logs`；含定时 DuckDB 冷归档子任务 | `3` | 并入 `worker-bundle` | `4210`（独立探针） |
| `decision-worker` | L3 | 严格无状态 | Pull 消费 `cmd.decision.evaluate` → 查 `decision.prompt_cache` / 调 Gemini → 写 CH `model_decisions` → 发 `evt.decision.recorded` | `4` | 并入 `worker-bundle` | `4205`（独立探针） |
| `radar-worker` | L3 | 严格无状态 | Pull 消费 `cmd.radar.rescore` → 反作弊/可跟单评分/风格打标 → 写 PG `radar.*` → 发 `evt.radar.scored` | `4` | 并入 `worker-bundle` | `4203`（独立探针） |
| `backtest-service` | L4 | 独立状态域 | 组合回测状态机、严格 PIT 双时间戳隔离、checkpoint 持久化、逐笔账本（独占 `backtest` schema + CH `echelon_research_ro`） | `6` | 并入 `research-bundle` | `4207`（HMAC RPC） |
| `ai-research-service` | L4 | 独立状态域 | 实验台账、数据库级盲测防偷看锁、研究/评审 Agent 编排、LLM Wiki 更新、受限 Git Bot PR（独占 `research` schema + CH `echelon_research_ro`） | `4` | 并入 `research-bundle` | `4209`（HMAC RPC） |

> 聚合启动器 `worker-bundle`（探针 `:4218`，总连接池 `12`）与 `research-bundle`（探针 `:4207`，总连接池 `8`）仅用于 0.0.2 本机开发，禁入生产单服务镜像。

### 1.2 数据中心与研究闭环拓扑

```mermaid
flowchart LR
    HL["Hyperliquid WS/REST\n(371+ 原生/HIP-3 永续)"] --> TC["trade-collector (L3)\nK=4~8 分片租约"]
    SRC["11 大免 Key 情报源\nRSS / CMS / F&G"] --> IS["intel-scraper (L3)"]
    MQ_AUDIT["NATS AUDIT_LOG\naudit.>"] --> AL["audit-logger (L3)\n含 DuckDB 冷归档"]

    TC -->|"直刷 PrepareBatch\n(无 TRADE_STREAM)"| CH[("ClickHouse 24.8\nechelonfi + echelonfi_raw")]
    IS -->|"原文隔离写 raw\n脱敏展开写主库"| CH
    AL -->|"PrepareBatch"| CH
    AL -->|"os/exec duckdb CLI\nZSTD-9 Hive Parquet"| ARCH[("冷归档目录\n+ ops.archive_manifests")]
    CH -->|"echelon_research_ro\n只读限流 + DEFINER 脱敏"| L4["backtest-service / ai-research-service (L4)"]

    TC & IS -->|"水位 / 租约 / 配置"| PG[("PostgreSQL 18.3\ncollector/ops/decision/radar/backtest/research")]
    DW["decision-worker (L3)"] -->|"命中免配额"| PG
    DW -->|"不可变决策留痕"| CH
    RW["radar-worker (L3)"] --> PG
    L4 <-->|"HMAC RPC"| GW["gateway (L2)"]
    L4 -->|"受限 Git Bot PR"| GIT["GitHub / GitLab"]
    GIT -->|"Admin 审批 + CI 单镜像"| DEPLOY["双容器排水上线 / 自动回滚"]
```

---

## 二、P1-3 数据中心重构与零 `FINAL` ClickHouse 架构

### 2.1 `trade-collector` 分片租约与五步无缝交接（彻底删除 `TRADE_STREAM`）

#### 2.1.1 为何彻底删除 `TRADE_STREAM`
- 全量 371+ 永续切片属于高频大吞吐、无跨服务扇出需求的纯时序事实，进入 JetStream 只会引入额外的磁盘放大、去重内存占用和队列积压风险。
- 0.0.2 定案由 `trade-collector` 维护内存 ring buffer，直接经 L5 `internal/model/ch` 调用 `PrepareBatch`（显式列名绑定 + LZ4 压缩）直刷 ClickHouse `echelonfi.market_trades_slice`。仅命中活跃锦鲤/策略的成交由 `whale-ingest` 写入 PG Outbox 后进入 `EXEC_FAST` / `EVT_DOMAIN`。

#### 2.1.2 `collector` schema PostgreSQL DDL

> 文件位置：`backend/migrations/postgres/<utc_ts>_collector_schema.sql`

```sql
-- +goose Up
CREATE SCHEMA IF NOT EXISTS collector;

-- 1. 分片租约表：将 371+ 活跃币种稳定哈希切分为 K=4~8 个分片（默认 K=4）
--    硬约束：单时刻最多 1 个分片处于双活交接重叠期，防止触发 Hyperliquid 429
CREATE TABLE IF NOT EXISTS collector.shard_leases (
    shard_id         INTEGER PRIMARY KEY CHECK (shard_id >= 0 AND shard_id < 64),
    shard_count      INTEGER NOT NULL CHECK (shard_count BETWEEN 1 AND 64),
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    owner            TEXT,                        -- 当前主写实例 ID（如 trade-collector-<host>-<pid>）
    draining_owner   TEXT,                        -- 正在交接排空中的旧实例 ID
    standby_owner    TEXT,                        -- 预热完成等待接管的候选实例 ID
    fence_token      BIGINT NOT NULL DEFAULT 0,   -- 每次 CAS 接管严格原子 +1
    handover_at      TIMESTAMPTZ,                 -- 进入双活重叠窗的起始时刻
    lease_expires_at TIMESTAMPTZ,                 -- TTL 10s，持有者每 3s 续期
    assigned_coins   INTEGER NOT NULL DEFAULT 0,  -- 当前分片纳管币种数
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_shard_leases_network_exp
    ON collector.shard_leases (network, lease_expires_at);

-- 2. 统一采集同步水位表（替代旧 data_center.sync_watermarks）
CREATE TABLE IF NOT EXISTS collector.sync_watermarks (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_type                TEXT NOT NULL CHECK (task_type IN (
                               'hl_trades_slice',
                               'hl_candles',
                               'hl_funding',
                               'hl_trader_fills',
                               'hl_trader_ledger',
                               'hl_trader_funding',
                               'hl_position_snapshots',
                               'intel_rss',
                               'intel_binance_cms',
                               'intel_macro_indices'
                             )),
    network                  TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    scope_key                TEXT NOT NULL,       -- 如 'shard:0' | 'BTC:15m' | '0xabc...' | 'coindesk_rss'
    last_synced_time_ms      BIGINT,              -- 最新已持久化事件时间（仅在 CH PrepareBatch 成功后推进）
    earliest_covered_time_ms BIGINT,              -- 已知最早覆盖时间（直接供 PIT 计算覆盖范围）
    last_cursor              TEXT,
    status                   TEXT NOT NULL CHECK (status IN (
                               'idle', 'running', 'ok', 'degraded', 'rate_limited', 'failed'
                             )) DEFAULT 'idle',
    consecutive_failures     INTEGER NOT NULL DEFAULT 0,
    records_synced_total     BIGINT NOT NULL DEFAULT 0,
    last_run_started_at      TIMESTAMPTZ,
    last_run_finished_at     TIMESTAMPTZ,
    last_error               TEXT,
    meta_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (task_type, network, scope_key)
);

CREATE INDEX IF NOT EXISTS idx_collector_sync_watermarks_status
    ON collector.sync_watermarks (task_type, network, status, updated_at DESC);

-- 3. 全量活跃合约宇宙表（替代旧 data_center.slice_universe_coins）
CREATE TABLE IF NOT EXISTS collector.slice_universe_coins (
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    coin             TEXT NOT NULL,               -- 保留 HL 原生混合大小写与 dex: 前缀（如 kPEPE / xyz:NVDA）
    tier             TEXT NOT NULL CHECK (tier IN (
                       'core_anchor', 'dynamic_top30', 'full_perp_native',
                       'full_perp_hip3', 'whale_position_pinned', 'candidate_backfill_pinned'
                     )),
    asset_class      TEXT NOT NULL CHECK (asset_class IN ('major', 'altcoin', 'HIP-3')),
    dex              TEXT NOT NULL DEFAULT '',
    market_type      TEXT NOT NULL CHECK (market_type IN ('perp', 'hip3_perp')) DEFAULT 'perp',
    is_active        BOOLEAN NOT NULL DEFAULT TRUE,
    is_delisted      BOOLEAN NOT NULL DEFAULT FALSE,
    day_ntl_vlm_usd  NUMERIC(24, 2) NOT NULL DEFAULT 0,
    open_interest_usd NUMERIC(24, 2) NOT NULL DEFAULT 0,
    max_leverage     INTEGER DEFAULT 10,
    sz_decimals      INTEGER,
    added_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, coin)
);

CREATE INDEX IF NOT EXISTS idx_collector_universe_active
    ON collector.slice_universe_coins (network, is_delisted, is_active, market_type, dex);
```

#### 2.1.3 分片算法与五步无缝交接协议

- **稳定分片映射**：`shard_id = fnv1a_32(network + ":" + coin) % shard_count`；`shard_count` 由 `ops.runtime_configs` 的 `code_release` 参数控制（默认 `K=4`，变更 `K` 必走双容器滚动 + `config_digest` 隔离）。
- **租约参数**：`TTL = 10s`、续期周期 `3s`、交接并发上限 **`1` 个分片**（全局 `SELECT count(*) FROM collector.shard_leases WHERE draining_owner IS NOT NULL AND handover_at > now() - interval '15 seconds'`）。

| 步骤 | 执行方 | 核心动作与 SQL/代码契约 | 失败兜底 |
| :---: | --- | --- | --- |
| **1. 预热 WS** | `new` 实例 | 对待接管分片登记 `standby_owner`（不抢 `owner`）；建立 HL WS 订阅，等待所有 `subscriptionResponse` 返回且收到首帧数据或稳定运行 `T_warmup = 2s` | 超时 `10s` 释放 `standby_owner`，旧实例持续服务，上报告警 |
| **2. CAS 接管设重叠窗** | `new` 实例 | `UPDATE collector.shard_leases SET draining_owner = owner, owner = $new, standby_owner = NULL, fence_token = fence_token + 1, handover_at = NOW(), lease_expires_at = NOW() + INTERVAL '10 seconds' WHERE shard_id = $id AND (lease_expires_at IS NULL OR lease_expires_at < NOW() OR owner = $old_draining) AND (SELECT count(*) FROM collector.shard_leases WHERE draining_owner IS NOT NULL) = 0 RETURNING fence_token` | 影响 `0` 行则退避 `1s` 重试；保证单时刻最多 1 分片双活 |
| **3. 双活重叠去重** | `new` + `old` | 重叠窗 `T_overlap = 3~5s` 内双方同步写入 ClickHouse；依靠 `market_trades_slice` 的 `ReplacingMergeTree(ingested_at_ms)` + `ORDER BY (network, coin, fill_time_ms, tid)` 以及 `LIMIT 1 BY` 查询视图天然幂等去重 | 若 HL 偶发 `429`，`new` 立即启用指数退避（`500ms → 4s`）并缩减 `T_overlap` 至 `3s` |
| **4. 有序排空关停** | `old` 实例 | 监测 `draining_owner == self` 或收 `SIGTERM` 后满 `T_overlap`：**① 发送 `unsubscribe` 并关闭 WS** → **② 等 `readLoop` 完全退出** → **③ `close(tradeChan)`** → **④ 排空内存缓冲残余** → **⑤ 执行最后一次 CH `PrepareBatch`（重试 3 次，退避 `200ms/500ms/1s`）** → 清空 `draining_owner` | 末次批写连续 3 次失败：**严禁推进 `sync_watermarks`**、不落本地盘，发 P1 告警并保留水位由步骤 5 回补 |
| **5. 窄窗异步回补** | `new` 实例 | 读 `collector.sync_watermarks(task_type='hl_trades_slice', scope_key='shard:<id>')`，异步调 HL REST 补齐 `[last_synced_time_ms - 5000, now()]`；批写成功后单调推进水位（`GREATEST`） | 失败记录 `consecutive_failures + 1` 并保持旧水位，下一轮定时重试 |

- **批刷参数基准（`trade-collector`）**：`flushInterval = 500ms`、`maxBatchRows = 5000`、`ringBufferCap = 50000`；超出 `ringBufferCap` 时丢弃最旧的**非巨鲸普通切片**（优先保护已落袋水位不前移）并触发指标 `collector_buffer_drop_total` P1 告警。

---

### 2.2 全量 ClickHouse DDL 规格（零 `FINAL`、显式列、分级 TTL）

> **迁移红线**：`backend/migrations/clickhouse/*.sql` 文件首部必须声明 `-- +goose NO TRANSACTION`；严禁原地 `DROP`/`RENAME COLUMN` 或修改 `ORDER BY`/引擎（改结构一律蓝绿新表 + 视图原子切换）；所有 `ALTER` 必须附 `SETTINGS mutations_sync = 2`。

#### 2.2.1 0.0.2 表名与历史表对照表

| 0.0.2 规范表名 | 数据库 | 存储引擎与版本列 | 分区键 | 热盘 TTL 兜底 | 历史表名（`docs/legacy-schema-ref`） |
| --- | --- | --- | --- | :---: | --- |
| `market_trades_slice` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `toYYYYMMDD(...)` | **`30 DAY DELETE`** | `hl_market_trades_slice` |
| `candles` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `(interval, toYYYYMM(...))` | `730 DAY DELETE` | `hl_candles` |
| `funding_rates` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `toYYYYMM(...)` | `730 DAY DELETE` | `hl_funding_rates` |
| `trader_fills` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `toYYYYMM(...)` | `365 DAY DELETE`（预警收紧 `45d`） | `hl_trader_fills` |
| `trader_funding_payments` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `toYYYYMM(...)` | `365 DAY DELETE`（预警收紧 `45d`） | `hl_trader_funding_payments` |
| `trader_ledger_updates` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `toYYYYMM(...)` | `365 DAY DELETE`（预警收紧 `45d`） | `hl_trader_ledger_updates` |
| `trader_position_snapshots` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `toYYYYMM(...)` | **`45 DAY DELETE`** | `hl_trader_position_snapshots` |
| `intel_asset_category_events` | `echelonfi` | `MergeTree` | `toYYYYMM(...)` | `730 DAY DELETE` | `intel_asset_category_events` |
| `intel_macro_indices` | `echelonfi` | `ReplacingMergeTree(ingested_at_ms)` | `toYYYYMM(...)` | `1095 DAY DELETE` | `intel_macro_indices` |
| `model_decisions` | `echelonfi` | `MergeTree` | `(mode, toYYYYMM(...))` | `730 DAY DELETE` | `model_decisions` |
| `model_decision_outcomes` | `echelonfi` | `ReplacingMergeTree(updated_at_ms)` | `(mode, toYYYYMM(...))` | `730 DAY DELETE` | `model_decision_outcomes` |
| `user_operation_logs` | `echelonfi` | `MergeTree` | `toYYYYMM(...)` | `365 DAY DELETE` | `user_operation_logs` |
| `intel_media_items` | `echelonfi_raw` | `MergeTree` | `toYYYYMM(...)` | `730 DAY DELETE` | `echelonfi_raw.intel_media_items` |

> **选型原则**：① **可重试/重采集/回补更新类表**（行情切片、K线、资金费、交易者历史、持仓快照、宏观指数、归因结果）采用 **`ReplacingMergeTree`**，保障交接重叠窗与重投幂等；② **不可变追加事实类表**（`intel_media_items` 严守 Immutable First-Seen 防 PIT 泄漏、`intel_asset_category_events`、`model_decisions` 每次决策唯一不可变、`user_operation_logs` 审计只增）采用 **`MergeTree`**。

#### 2.2.2 完整 DDL SQL（`backend/migrations/clickhouse/<utc_ts>_core_tables.sql`）

```sql
-- +goose Up
-- +goose NO TRANSACTION

CREATE DATABASE IF NOT EXISTS echelonfi;
CREATE DATABASE IF NOT EXISTS echelonfi_raw;

-- 1. 全网永续实时交易切片宽表（ReplacingMergeTree；热盘 30d 兜底，支持按天 DROP PARTITION）
CREATE TABLE IF NOT EXISTS echelonfi.market_trades_slice
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    coin            LowCardinality(String),            -- 保留 HL 原生大小写与 dex: 前缀
    tid             UInt64,
    side            LowCardinality(String),            -- 'B' | 'A'
    px              Decimal(28, 10),
    sz              Decimal(28, 10),
    notional_usd    Decimal(28, 6),                    -- 入口预计算 px * sz
    buyer           String,                            -- 小写 EVM 地址
    seller          String,                            -- 小写 EVM 地址
    taker_address   String,                            -- side='B' ? buyer : seller
    maker_address   String,                            -- side='B' ? seller : buyer
    hash            String DEFAULT '',
    fill_time_ms    Int64,
    ingested_at_ms  Int64,
    is_ws_snapshot  UInt8 DEFAULT 0,
    source          LowCardinality(String) DEFAULT 'hl_official_ws',

    INDEX idx_buyer_bf buyer TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_seller_bf seller TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_taker_bf taker_address TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMMDD(toDateTime(intDiv(fill_time_ms, 1000), 'UTC'))
ORDER BY (network, coin, fill_time_ms, tid)
TTL toDateTime(intDiv(fill_time_ms, 1000), 'UTC') + INTERVAL 30 DAY DELETE
SETTINGS index_granularity = 8192;

-- 2. 多周期已收盘 K 线（仅写完结 K 线 is_closed=1）
CREATE TABLE IF NOT EXISTS echelonfi.candles
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    coin            LowCardinality(String),
    interval        LowCardinality(String),            -- '15m' | '1h' | '4h'
    open_time_ms    Int64,
    close_time_ms   Int64,                             -- 严格等于 open_time_ms + interval_ms
    open            Decimal(28, 10),
    high            Decimal(28, 10),
    low             Decimal(28, 10),
    close           Decimal(28, 10),
    volume          Decimal(28, 10),
    quote_volume    Decimal(28, 6),
    trade_count     UInt32 DEFAULT 0,
    is_closed       UInt8 DEFAULT 1,
    ingested_at_ms  Int64,
    source          LowCardinality(String) DEFAULT 'hl_candle_snapshot'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY (interval, toYYYYMM(toDateTime(intDiv(open_time_ms, 1000), 'UTC')))
ORDER BY (network, coin, interval, close_time_ms, open_time_ms)
TTL toDateTime(intDiv(open_time_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 3. 全网币种资金费率与溢价率历史
CREATE TABLE IF NOT EXISTS echelonfi.funding_rates
(
    network          LowCardinality(String) DEFAULT 'mainnet',
    coin             LowCardinality(String),
    funding_time_ms  Int64,
    funding_rate     Decimal(18, 10),
    premium          Decimal(18, 10),
    ingested_at_ms   Int64,
    source           LowCardinality(String) DEFAULT 'hl_funding_history'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(funding_time_ms, 1000), 'UTC'))
ORDER BY (network, coin, funding_time_ms)
TTL toDateTime(intDiv(funding_time_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 4. 交易者完整历史成交明细（唯一写入源：REST userFillsByTime aggregateByTime=true）
CREATE TABLE IF NOT EXISTS echelonfi.trader_fills
(
    network             LowCardinality(String) DEFAULT 'mainnet',
    trader_address      String,
    tid                 UInt64,
    oid                 UInt64 DEFAULT 0,
    coin                LowCardinality(String),
    market_type         LowCardinality(String),        -- 'perp' | 'spot' | 'hip3_perp'
    dex                 LowCardinality(String) DEFAULT '',
    side                LowCardinality(String),        -- 'B' | 'A'
    dir                 LowCardinality(String),
    px                  Decimal(28, 10),
    sz                  Decimal(28, 10),
    notional_usd        Decimal(28, 6),
    start_position      Decimal(28, 10),
    closed_pnl          Decimal(24, 8),
    fee                 Decimal(24, 8),                -- 保留负值（Maker 返佣指纹）
    fee_token           LowCardinality(String) DEFAULT 'USDC',
    builder_fee         Nullable(Decimal(24, 8)),
    crossed             UInt8,                         -- 1=Taker, 0=Maker
    is_self_liquidation UInt8 DEFAULT 0,
    liquidated_user     String DEFAULT '',
    twap_id             Nullable(UInt64),
    hash                String DEFAULT '',
    is_aggregated       UInt8 DEFAULT 1,
    fill_time_ms        Int64,
    ingested_at_ms      Int64,
    source              LowCardinality(String) DEFAULT 'hl_user_fills_by_time',

    INDEX idx_trader_coin_bf coin TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(fill_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, fill_time_ms, tid, coin)
TTL toDateTime(intDiv(fill_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- 5. 交易者个人资金费收支明细
CREATE TABLE IF NOT EXISTS echelonfi.trader_funding_payments
(
    network          LowCardinality(String) DEFAULT 'mainnet',
    trader_address   String,
    coin             LowCardinality(String),
    funding_time_ms  Int64,
    usdc_amount      Decimal(24, 8),
    szi              Decimal(28, 10),
    funding_rate     Decimal(18, 10),
    n_samples        UInt16 DEFAULT 0,
    ingested_at_ms   Int64,
    source           LowCardinality(String) DEFAULT 'hl_user_funding'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(funding_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, funding_time_ms, coin)
TTL toDateTime(intDiv(funding_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- 6. 交易者非资金费账本事件（出入金/划转/强平）
CREATE TABLE IF NOT EXISTS echelonfi.trader_ledger_updates
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    trader_address  String,
    event_time_ms   Int64,
    hash            String,
    delta_type      LowCardinality(String),
    token           LowCardinality(String) DEFAULT 'USDC',
    amount          Decimal(28, 10) DEFAULT 0,
    usdc_value      Decimal(24, 6) DEFAULT 0,
    fee             Decimal(24, 8) DEFAULT 0,
    raw_delta_json  String,
    ingested_at_ms  Int64,
    source          LowCardinality(String) DEFAULT 'hl_non_funding_ledger'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(event_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, event_time_ms, hash, delta_type)
TTL toDateTime(intDiv(event_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- 7. 交易者定时持仓与浮亏快照（高密 JSON，热盘 45d 兜底 + 冷盘归档 Parquet）
CREATE TABLE IF NOT EXISTS echelonfi.trader_position_snapshots
(
    network                       LowCardinality(String) DEFAULT 'mainnet',
    trader_address                String,
    snapshot_time_ms              Int64,
    ingested_at_ms                Int64,
    account_abstraction           LowCardinality(String) DEFAULT 'unknown',
    account_value                 Decimal(24, 6),
    spot_usdc_usd                 Decimal(24, 6) DEFAULT 0,
    spot_usdc_hold_usd            Decimal(24, 6) DEFAULT 0,
    spot_usdc_available_usd       Decimal(24, 6) DEFAULT 0,
    effective_account_value       Decimal(24, 6),
    total_ntl_pos                 Decimal(24, 6),
    total_raw_usd                 Decimal(24, 6),
    total_margin_used             Decimal(24, 6),
    cross_maintenance_margin_used Decimal(24, 6),
    withdrawable                  Decimal(24, 6),
    total_unrealized_pnl          Decimal(24, 6),
    unrealized_pnl_ratio          Float64,
    perp_unrealized_pnl_ratio     Float64,
    perp_net_delta_ratio          Nullable(Float64),
    spot_non_usdc_ntl_usd         Decimal(24, 6) DEFAULT 0,
    spot_perp_hedge_ratio         Nullable(Float64),
    open_positions_count          UInt16,
    max_position_leverage         UInt16,
    positions_json                String,
    source                        LowCardinality(String) DEFAULT 'hl_clearinghouse_state'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(snapshot_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, snapshot_time_ms)
TTL toDateTime(intDiv(snapshot_time_ms, 1000), 'UTC') + INTERVAL 45 DAY DELETE
SETTINGS index_granularity = 8192;

-- 8. 行业/媒体新闻与公告原始库（物理隔离于 echelonfi_raw + 不可变 First-Seen）
CREATE TABLE IF NOT EXISTS echelonfi_raw.intel_media_items
(
    item_id                   String,
    source                    LowCardinality(String),
    source_category           LowCardinality(String) DEFAULT 'global_media',
    source_item_id            String,
    lang                      LowCardinality(String),
    published_at_ms           Int64,
    ingested_at_ms            Int64,
    effective_available_at_ms Int64,
    pub_lag_ms                Int64 DEFAULT 0,
    is_backfilled             UInt8 DEFAULT 0,
    canonical_url             String,                  -- 物理隔离，研究/决策账号不可读
    raw_title                 String,                  -- 物理隔离
    raw_summary               String,                  -- 物理隔离
    title_hash                String,
    event_dedup_bucket        String,
    event_category            LowCardinality(String),
    impact_scope              LowCardinality(String),
    primary_asset             LowCardinality(String) DEFAULT 'MARKET',
    asset_class               LowCardinality(String) DEFAULT 'market_wide',
    severity_level            UInt8,
    sentiment_score           Float32,
    asset_tags                Array(LowCardinality(String)),
    classifier_hash           FixedString(16),         -- 分类规则摘要前 16 位 hex（零业务版本号）

    INDEX idx_raw_item_id_bf item_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (published_at_ms, effective_available_at_ms, source, item_id)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 9. 资产 × 分类 × 可用时间 脱敏展开表（主库，绝不含原文/标题/URL）
CREATE TABLE IF NOT EXISTS echelonfi.intel_asset_category_events
(
    item_id                   String,
    source                    LowCardinality(String) DEFAULT '',
    asset_symbol              LowCardinality(String),
    event_category            LowCardinality(String),
    source_category           LowCardinality(String) DEFAULT 'global_media',
    asset_class               LowCardinality(String) DEFAULT 'market_wide',
    impact_scope              LowCardinality(String),
    severity_level            UInt8,
    sentiment_score           Float32,
    event_dedup_bucket        String,
    published_at_ms           Int64,
    ingested_at_ms            Int64,
    effective_available_at_ms Int64,
    is_backfilled             UInt8 DEFAULT 0,
    classifier_hash           FixedString(16),

    INDEX idx_intel_ace_category event_category TYPE set(32) GRANULARITY 4,
    INDEX idx_intel_ace_avail_minmax effective_available_at_ms TYPE minmax GRANULARITY 4,
    INDEX idx_intel_ace_pub_minmax published_at_ms TYPE minmax GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (asset_symbol, event_category, effective_available_at_ms, item_id)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 10. 宏观与市场情绪定点指数表
CREATE TABLE IF NOT EXISTS echelonfi.intel_macro_indices
(
    index_name                LowCardinality(String),
    value_num                 Float64,
    classification            LowCardinality(String),
    published_at_ms           Int64,
    ingested_at_ms            Int64,
    effective_available_at_ms Int64,
    is_backfilled             UInt8 DEFAULT 0,
    source                    LowCardinality(String)
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (index_name, published_at_ms)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 1095 DAY DELETE
SETTINGS index_granularity = 8192;

-- 11. 不可变模型决策主表（MergeTree：每笔决策只写 1 次）
CREATE TABLE IF NOT EXISTS echelonfi.model_decisions
(
    decision_id               String,
    signal_id                 String,
    user_id                   String DEFAULT '',
    subscription_id           String DEFAULT '',
    network                   LowCardinality(String) DEFAULT 'mainnet',
    mode                      LowCardinality(String),  -- 'live'|'shadow'|'backtest_train'|'backtest_val'|'backtest_holdout'
    experiment_round_id       String DEFAULT '',
    as_of_ms                  Int64,
    trader_address            String,
    coin                      LowCardinality(String),
    asset_class               LowCardinality(String),
    side                      LowCardinality(String),  -- 'buy' | 'sell'
    signal_action             LowCardinality(String),  -- 'open' | 'add'
    risk_preference           LowCardinality(String),  -- 'conservative'|'balanced'|'aggressive'

    -- 内容哈希血缘（严禁业务版本号字段）
    model_name                LowCardinality(String) DEFAULT 'gemini-decision-2',
    assembler_hash            FixedString(16),         -- Prompt Assembler 源码/模板摘要
    questions_hash            FixedString(64),         -- 规范化 questions_json 的 SHA-256 hex
    matched_skill_ids         Array(LowCardinality(String)),
    skill_digests             Array(FixedString(16)),  -- 与 matched_skill_ids 等长对齐
    prompt_hash               FixedString(64),
    features_json             String,
    assembled_prompt_input    String,
    questions_json            String DEFAULT '[]',

    model_status              LowCardinality(String),  -- 'ok'|'no_api_key'|'error'|'parse_error'|'hang_guard'
    latency_ms                Float64,
    response_json             String DEFAULT '{}',     -- 统一精简响应 JSON（answers + usage）
    error_message             String DEFAULT '',
    follow_probability        Nullable(Float64),
    risk_score_1_to_5         Nullable(UInt8),
    raw_expected_multiplier   Nullable(Float64),
    max_open_slippage_bps     Nullable(UInt16),        -- 动态价格风险区间输出（拒绝时为 NULL）
    final_action              LowCardinality(String),  -- 锁定 'follow' | 'reduce' | 'skip'
    final_size_multiplier     Float64,
    is_boosted                UInt8 DEFAULT 0,
    decision_basis            LowCardinality(String),
    hard_veto_reasons         Array(String),
    created_at_ms             Int64,

    CONSTRAINT chk_model_decisions_final_action CHECK final_action IN ('follow', 'reduce', 'skip'),
    INDEX idx_decision_signal_bf signal_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY (mode, toYYYYMM(toDateTime(intDiv(as_of_ms, 1000), 'UTC')))
ORDER BY (mode, experiment_round_id, as_of_ms, decision_id)
TTL toDateTime(intDiv(as_of_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 12. 事后归因标签表（ReplacingMergeTree：决策实时链路严禁读取）
CREATE TABLE IF NOT EXISTS echelonfi.model_decision_outcomes
(
    decision_id                     String,
    mode                            LowCardinality(String),
    experiment_round_id             String DEFAULT '',
    as_of_ms                        Int64,
    attribution_status              LowCardinality(String) DEFAULT 'pending',
    entry_ref_px                    Decimal(28, 10) DEFAULT 0,
    fwd_ret_1h                      Nullable(Float64),
    fwd_ret_4h                      Nullable(Float64),
    fwd_ret_24h                     Nullable(Float64),
    mfe_24h                         Nullable(Float64),
    mae_24h                         Nullable(Float64),
    roundtrip_id                    String DEFAULT '',
    roundtrip_hold_sec              Nullable(Int64),
    realized_roundtrip_net_pnl_usdc Nullable(Float64),
    realized_roundtrip_r_multiple   Nullable(Float64),
    blind_pnl_usdc                  Nullable(Float64),
    model_pnl_usdc                  Nullable(Float64),
    alpha_pnl_usdc                  Nullable(Float64),
    attribution_label               LowCardinality(String) DEFAULT 'pending',
    attributed_at_ms                Nullable(Int64),
    updated_at_ms                   Int64
)
ENGINE = ReplacingMergeTree(updated_at_ms)
PARTITION BY (mode, toYYYYMM(toDateTime(intDiv(as_of_ms, 1000), 'UTC')))
ORDER BY (mode, experiment_round_id, as_of_ms, decision_id)
TTL toDateTime(intDiv(as_of_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 13. 用户操作与系统变更审计日志（由 audit-logger 消费 AUDIT_LOG 写入）
CREATE TABLE IF NOT EXISTS echelonfi.user_operation_logs
(
    event_id              UUID,
    user_id               String,
    copy_account_address  String DEFAULT '',
    subscription_id       String DEFAULT '',
    network               LowCardinality(String) DEFAULT 'mainnet',
    operation_type        LowCardinality(String),      -- 含 approve_proposal/reject_proposal/switch_skill_digest/deploy_release 等
    target_entity_type    LowCardinality(String),
    target_entity_id      String,
    before_state_json     String DEFAULT '{}',
    after_state_json      String DEFAULT '{}',
    context_json          String DEFAULT '{}',
    actor_source          LowCardinality(String) DEFAULT 'web_panel',
    event_time_ms         Int64,
    ingested_at_ms        Int64,

    INDEX idx_audit_event_id_bf event_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(event_time_ms, 1000), 'UTC'))
ORDER BY (user_id, event_time_ms, event_id)
TTL toDateTime(intDiv(event_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;
```

> **`audit-logger` 幂等说明**：`user_operation_logs` 为 `MergeTree`，极少数 NATS 闪断 `>5m` 跨去重窗重投场景下，由 `audit-logger` 在 L5 查询层统一以 `event_id` 视图或 `LIMIT 1 BY event_id` 去重读取；常规窗口内由 JetStream `AUDIT_LOG` `Duplicates: 5m` + `Nats-Msg-Id` 拦截。

---

### 2.3 `LIMIT 1 BY` 分区裁剪视图与 DEFINER 脱敏物理隔离

> **严禁裸 `FINAL` 铁律**：L5 `internal/model/ch` 在编译期静态检查与 code review 中全面禁止 SQL 出现 `FINAL` 关键字。对于全部 `ReplacingMergeTree` 表，**必须**通过带时间边界的参数化视图（Parameterized View）完成分区裁剪 + `LIMIT 1 BY` 去重；普通无参视图仅允许供小窗人工排查或严格传入 `WHERE` 时间边界的 JOIN 使用。

```sql
-- +goose Up
-- +goose NO TRANSACTION

-- 1. DEFINER 脱敏物理隔离视图（仅暴露 17 个匿名结构化列）
--    echelon_research_ro 仅有权读 echelonfi.*，直查 echelonfi_raw.* 内核直接 ACCESS_DENIED
CREATE OR REPLACE VIEW echelonfi.v_intel_media_anonymized
DEFINER = default SQL SECURITY DEFINER AS
SELECT
    item_id,
    source,
    source_category,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled,
    title_hash,
    event_dedup_bucket,
    event_category,
    impact_scope,
    primary_asset,
    asset_class,
    severity_level,
    sentiment_score,
    asset_tags,
    classifier_hash
FROM echelonfi_raw.intel_media_items;

-- 2. 切片参数化分区裁剪去重视图（强制传网络 + 时间窗 + 可选币种列表，零 FINAL）
CREATE OR REPLACE VIEW echelonfi.v_market_trades_slice_dedup AS
SELECT *
FROM echelonfi.market_trades_slice
WHERE network = {network:String}
  AND fill_time_ms >= {from_ms:Int64}
  AND fill_time_ms <= {to_ms:Int64}
  AND (empty({coins:Array(String)}) OR has({coins:Array(String)}, coin))
ORDER BY network, coin, fill_time_ms, tid, ingested_at_ms DESC
LIMIT 1 BY network, coin, fill_time_ms, tid;

-- 3. 已收盘 K 线参数化裁剪去重视图（PIT 查法：close_time_ms <= cutoff_ms）
CREATE OR REPLACE VIEW echelonfi.v_candles_dedup AS
SELECT *
FROM echelonfi.candles
WHERE network = {network:String}
  AND interval = {interval:String}
  AND open_time_ms >= {from_ms:Int64}
  AND close_time_ms <= {to_ms:Int64}
  AND is_closed = 1
  AND (empty({coins:Array(String)}) OR has({coins:Array(String)}, coin))
ORDER BY network, coin, interval, close_time_ms, open_time_ms, ingested_at_ms DESC
LIMIT 1 BY network, coin, interval, close_time_ms, open_time_ms;

-- 4. 资金费率参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_funding_rates_dedup AS
SELECT *
FROM echelonfi.funding_rates
WHERE network = {network:String}
  AND funding_time_ms >= {from_ms:Int64}
  AND funding_time_ms <= {to_ms:Int64}
  AND (empty({coins:Array(String)}) OR has({coins:Array(String)}, coin))
ORDER BY network, coin, funding_time_ms, ingested_at_ms DESC
LIMIT 1 BY network, coin, funding_time_ms;

-- 5. 交易者成交参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_fills_dedup AS
SELECT *
FROM echelonfi.trader_fills
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND fill_time_ms >= {from_ms:Int64}
  AND fill_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, fill_time_ms, tid, coin, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, fill_time_ms, tid, coin;

-- 6. 交易者资金费参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_funding_payments_dedup AS
SELECT *
FROM echelonfi.trader_funding_payments
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND funding_time_ms >= {from_ms:Int64}
  AND funding_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, funding_time_ms, coin, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, funding_time_ms, coin;

-- 7. 交易者非资金费账本参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_ledger_updates_dedup AS
SELECT *
FROM echelonfi.trader_ledger_updates
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND event_time_ms >= {from_ms:Int64}
  AND event_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, event_time_ms, hash, delta_type, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, event_time_ms, hash, delta_type;

-- 8. 交易者持仓快照参数化裁剪去重视图
CREATE OR REPLACE VIEW echelonfi.v_trader_position_snapshots_dedup AS
SELECT *
FROM echelonfi.trader_position_snapshots
WHERE network = {network:String}
  AND trader_address = {trader:String}
  AND snapshot_time_ms >= {from_ms:Int64}
  AND snapshot_time_ms <= {to_ms:Int64}
ORDER BY network, trader_address, snapshot_time_ms, ingested_at_ms DESC
LIMIT 1 BY network, trader_address, snapshot_time_ms;

-- 9. 宏观指数参数化裁剪去重视图（强制 PIT 双时间戳隔离）
CREATE OR REPLACE VIEW echelonfi.v_intel_macro_indices_pit AS
SELECT *
FROM echelonfi.intel_macro_indices
WHERE index_name = {index_name:String}
  AND published_at_ms >= {from_ms:Int64}
  AND published_at_ms <= {cutoff_ms:Int64}
  AND effective_available_at_ms <= {cutoff_ms:Int64}
ORDER BY index_name, published_at_ms, ingested_at_ms DESC
LIMIT 1 BY index_name, published_at_ms;

-- 10. 决策与归因合并参数化视图（子查询预裁剪 + LIMIT 1 BY）
CREATE OR REPLACE VIEW echelonfi.v_model_decision_dataset AS
SELECT
    d.*,
    coalesce(nullIf(o.attribution_status, ''), 'pending') AS attribution_status,
    coalesce(o.entry_ref_px, toDecimal128(0, 10)) AS entry_ref_px,
    o.fwd_ret_1h,
    o.fwd_ret_4h,
    o.fwd_ret_24h,
    o.mfe_24h,
    o.mae_24h,
    coalesce(o.roundtrip_id, '') AS roundtrip_id,
    o.roundtrip_hold_sec,
    o.realized_roundtrip_net_pnl_usdc,
    o.realized_roundtrip_r_multiple,
    o.blind_pnl_usdc,
    o.model_pnl_usdc,
    o.alpha_pnl_usdc,
    coalesce(nullIf(o.attribution_label, ''), 'pending') AS attribution_label,
    o.attributed_at_ms,
    coalesce(nullIf(o.updated_at_ms, 0), d.created_at_ms) AS outcome_updated_at_ms
FROM echelonfi.model_decisions AS d
LEFT JOIN (
    SELECT *
    FROM echelonfi.model_decision_outcomes
    WHERE mode = {mode:String}
      AND as_of_ms >= {from_ms:Int64}
      AND as_of_ms <= {to_ms:Int64}
      AND ({round_id:String} = '' OR experiment_round_id = {round_id:String})
    ORDER BY mode, experiment_round_id, as_of_ms, decision_id, updated_at_ms DESC
    LIMIT 1 BY mode, experiment_round_id, decision_id
) AS o
    ON d.mode = o.mode
   AND d.experiment_round_id = o.experiment_round_id
   AND d.decision_id = o.decision_id
WHERE d.mode = {mode:String}
  AND d.as_of_ms >= {from_ms:Int64}
  AND d.as_of_ms <= {to_ms:Int64}
  AND ({round_id:String} = '' OR d.experiment_round_id = {round_id:String});
```

---

### 2.4 `system.parts` 毫秒级状态查询与 `system.disks` 双口径磁盘水位告警

#### 2.4.1 毫秒级表行数与存储状态查询（零全表 IO）

替换旧版 `SELECT count() ... FINAL`，L2 同步状态端点耗时从秒级/OOM 降至 `< 10ms`：

```sql
SELECT
    table,
    sum(rows) AS approx_rows,               -- 注意：未合并 part 前为近似行数
    sum(bytes_on_disk) AS bytes_on_disk,
    sum(data_uncompressed_bytes) AS bytes_uncompressed,
    round(sum(data_uncompressed_bytes) / nullIf(sum(bytes_on_disk), 0), 2) AS compress_ratio,
    count() AS active_parts,
    min(min_time) AS min_partition_time,
    max(max_time) AS max_partition_time,
    max(modification_time) AS last_modified_at
FROM system.parts
WHERE active = 1
  AND database = 'echelonfi'
GROUP BY table
ORDER BY bytes_on_disk DESC;
```

- **口径声明**：API 响应字段明确命名为 `approx_rows`，并在管理后台 UI 标注「基于 `system.parts` 元数据近似统计」；精确同步覆盖区间一律读取 PG `collector.sync_watermarks`。

#### 2.4.2 双口径磁盘水位告警与按优先级清理

ClickHouse 在 Docker Desktop / 虚拟磁盘环境下，`system.disks` 可能虚高汇报宿主机可用空间。监控器每 `60s` 并发采集双口径并取最小值：

- **口径 A（CH 内部视角）**：
  ```sql
  SELECT
      name,
      path,
      free_space,
      unreserved_space,
      total_space,
      round(least(free_space, unreserved_space) * 100.0 / nullIf(total_space, 0), 2) AS ch_free_pct
  FROM system.disks;
  ```
- **口径 B（宿主机真实文件系统视角）**：`audit-logger` 对 CH 数据挂载点与冷归档挂载点执行 `statfs`（`Bavail * Bsize / (Blocks * Bsize)`），计算 `host_free_pct`。
- **有效水位**：`effective_free_pct = min(ch_free_pct, host_free_pct)`。

| 水位阈值 | 级别 | 自动动作与告警策略 |
| :---: | :---: | --- |
| `< 25%` | **Yellow（预警）** | 推送 `ops.alert` 预警（Telegram/飞书，6h 去重窗）；提前触发待归档月度/日度冷切片扫描 |
| **`< 15%`** | **Orange（P1 告警）** | 立即 P1 告警（30m 去重窗）；强制启动按优先级冷归档 + `verified` 后释放旧分区 |
| `< 8%` | **Red（P0 熔断）** | 紧急 P0 告警（5m 去重窗）；暂停 `market_trades_slice` 非持仓币种切片写入与回测临时导出，待 `effective_free_pct >= 15%` 自动恢复 |

**清理优先级（严格按序，仅允许删 `ops.archive_manifests.status = 'verified'` 的已归档分区）**：
1. **P0（最先清理）**：`echelonfi.market_trades_slice` 超过 `14d`（正常 TTL `30d` 兜底）的按日分区；
2. **P1**：`echelonfi.trader_position_snapshots` 超过 `30d`（正常 TTL `45d` 兜底）的按月分区；
3. **P2**：`echelonfi.trader_fills` / `trader_funding_payments` / `trader_ledger_updates` 超过 `45d`（正常 TTL `365d` 兜底）的已归档旧分区；
4. **P3（严禁自动紧急清理）**：`candles`、`funding_rates`、`intel_asset_category_events`、`echelonfi_raw.intel_media_items`、`model_decisions`、`model_decision_outcomes`、`user_operation_logs`——仅走正常 TTL 或人工审批归档删除。

---

### 2.5 只读研究账号 `echelon_research_ro` 资源硬限流

在 `infra/clickhouse/users.d/echelon_research_ro.xml` 中强制固化（生产口令经环境变量注入，禁默认开发口令）：

```xml
<clickhouse>
    <profiles>
        <research_ro_profile>
            <readonly>1</readonly>
            <max_memory_usage>2147483648</max_memory_usage>           <!-- 2 GiB 硬上限 -->
            <max_execution_time>30</max_execution_time>               <!-- 30s 超时强杀 -->
            <max_concurrent_queries_for_user>4</max_concurrent_queries_for_user>
            <max_rows_to_read>50000000</max_rows_to_read>             <!-- 防无边界扫表 -->
            <read_overflow_mode>throw</read_overflow_mode>
            <max_result_rows>200000</max_result_rows>
            <result_overflow_mode>throw</result_overflow_mode>
            <priority>5</priority>                                    <!-- 低于实时采集写入 -->
        </research_ro_profile>
    </profiles>
    <quotas>
        <research_ro_quota>
            <interval>
                <duration>3600</duration>
                <queries>600</queries>
                <read_rows>500000000</read_rows>
                <execution_time>1800</execution_time>
            </interval>
        </research_ro_quota>
    </quotas>
</clickhouse>
```

权限授权 SQL：
```sql
GRANT SELECT ON echelonfi.* TO echelon_research_ro;
REVOKE ALL ON echelonfi_raw.* FROM echelon_research_ro;
```

---

### 2.6 `duckdb` CLI 零 CGO 按月冷归档与 `ops.archive_manifests` 账本核对

- **零 CGO 铁律**：严禁引入 DuckDB CGO Go 绑定，保持全部 Go 镜像 `~15–25MB` 纯静态编译；由 `backend/internal/model/archive/`（全仓唯一允许 `os/exec` 的包）调用预装 `duckdb` CLI，仅接收参数化白名单命令，严禁拼接用户输入防命令注入。
- **Hive 目录规范（ZSTD-9）**：
  - 按月归档表：`<ARCHIVE_ROOT>/<table>/year=YYYY/month=MM/data.parquet`
  - 按日分区但按月归档的 `market_trades_slice`：`<ARCHIVE_ROOT>/market_trades_slice/year=YYYY/month=MM/day=DD/data.parquet`（或月末合并为 `month=MM/data.parquet`）

#### 2.6.1 `ops.archive_manifests` 与 `ops.ch_archive_outbox` PG DDL

```sql
CREATE SCHEMA IF NOT EXISTS ops;

CREATE TABLE IF NOT EXISTS ops.ch_archive_outbox (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_name         TEXT NOT NULL,               -- e.g. 'market_trades_slice'
    partition_key      TEXT NOT NULL,               -- e.g. '20261101' | '202611'
    status             TEXT NOT NULL CHECK (status IN ('pending', 'exporting', 'verified', 'dropped', 'failed')) DEFAULT 'pending',
    attempt_count      INTEGER NOT NULL DEFAULT 0,
    owner_instance_id  TEXT,
    lease_expires_at   TIMESTAMPTZ,
    last_error         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (table_name, partition_key)
);

CREATE TABLE IF NOT EXISTS ops.archive_manifests (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_name         TEXT NOT NULL,
    partition_key      TEXT NOT NULL,
    hive_path          TEXT NOT NULL,               -- 相对 ARCHIVE_ROOT 的稳定路径
    file_sha256        CHAR(64) NOT NULL,
    file_bytes         BIGINT NOT NULL CHECK (file_bytes > 0),
    row_count_source   BIGINT NOT NULL CHECK (row_count_source >= 0),
    row_count_parquet  BIGINT NOT NULL CHECK (row_count_parquet = row_count_source),
    min_event_time_ms  BIGINT,
    max_event_time_ms  BIGINT,
    compression_codec  TEXT NOT NULL DEFAULT 'ZSTD',
    compression_level  INTEGER NOT NULL DEFAULT 9,
    ch_partition_dropped BOOLEAN NOT NULL DEFAULT FALSE,
    dropped_at         TIMESTAMPTZ,
    verified_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (table_name, partition_key)
);
```

#### 2.6.2 六步原子归档核对流程

1. **抢占任务**：`audit-logger` 冷归档子任务以 `FOR UPDATE SKIP LOCKED` 认领 `ops.ch_archive_outbox(status='pending')`，置 `exporting`（租约 `120s`）。
2. **只读导出至临时文件**：通过 CH HTTP/CSV 或 Parquet 流（带 `LIMIT 1 BY` 去重）写入 `<hive_path>.raw.tmp`，再由 `duckdb -c` 执行：
   ```sql
   COPY (SELECT * FROM read_parquet('<hive_path>.raw.tmp'))
   TO '<hive_path>.tmp'
   (FORMAT PARQUET, COMPRESSION ZSTD, COMPRESSION_LEVEL 9, ROW_GROUP_SIZE 100000);
   ```
3. **三项强校验**：① DuckDB 自检读取 `SELECT count(*), min(ts_col), max(ts_col) FROM read_parquet('<hive_path>.tmp')`；② 校验 `row_count_parquet == row_count_source` 且时间戳未越界分区；③ 流式计算文件 `SHA-256`。
4. **原子落盘与记账**：`os.Rename("<hive_path>.tmp", "<hive_path>")` 并删除 `.raw.tmp` → 单 PG 事务写入 `ops.archive_manifests` 并更新 `ops.ch_archive_outbox.status = 'verified'`。
5. **门禁式 `DROP PARTITION`**：仅当 `ops.archive_manifests` 存在对应 `verified` 记录且满足保留期下限（或磁盘 Red 熔断授权）时，才执行 `ALTER TABLE echelonfi.<table> DROP PARTITION '<partition_key>'`。
6. **闭环回写**：`DROP PARTITION` 成功后置 `ch_partition_dropped = TRUE, dropped_at = NOW()` 与 `outbox.status = 'dropped'`；任意步骤失败保留原 CH 分区并记录 `last_error` 等下次退避重试。

---

### 2.7 情报分类与采集器配置热更新（对接 `ops.runtime_configs`）

#### 2.7.1 `collector` 情报注册与分类字典 PG DDL

延续历史设计并去掉版本概念，保留热更新友好结构：

- `collector.intel_source_registry`（`source_key PK`、`source_category`、`lang`、`source_url`、`poll_interval_sec`、`pub_lag_ms`、`enabled`、运行健康统计）。
- `collector.intel_category_taxonomy`（8 大风险分类 `event_category PK`、`default_impact_scope`、`default_pub_lag_ms`、`risk_weight`、`default_severity`、`is_active`）。
- `collector.intel_asset_aliases`（`PK(network, alias_normalized, asset_symbol)`、`asset_class`、`lang`、`match_mode`、`priority`、`is_active`）。

#### 2.7.2 双通道更新边界（严禁“代码+热参数”混发）

| 变更类型 | 通道 | 目标配置键（`ops.runtime_configs`） | 生效机制 |
| --- | --- | --- | --- |
| 源启停、抓取间隔、`pub_lag_ms`、单源并发线程数、分类 `risk_weight`/别名增改、磁盘告警阈值 | **`config_hot_reload`** | `intel.sources`、`intel.taxonomy`、`collector.limits`、`ch.disk_thresholds` | Admin 写 PG `ops.runtime_configs` + 同事务 Outbox 发 `evt.config.updated`（辅以 `30s` 兜底轮询）；`intel-scraper` / `trade-collector` / `audit-logger` 以 **`atomic.Pointer[RuntimeConfig].Store(next)`** 零重启原子切换，在途请求持旧指针无撕裂 |
| 分片数 `K` 变更、分类解析语义重构、CH 表结构变更 | **`code_release`** | 按 **`config_digest`**（规范化 JSON SHA-256 前 16 位）不可变命名空间隔离 | 随代码 PR 走 Expand → 新镜像启动校验目标 `config_digest`（缺失则 `/readyz=503`）→ 双容器排水 → Contract 清理旧摘要 |

---

## 三、P2-1 L4 独立有状态服务与 AI 研究闭环

### 3.1 `decision.prompt_cache`（替代 7.4MB JSONL）与一次性幂等导入

#### 3.1.1 历史样本实测诊断（`docs/legacy-data-ref/gemini-decision-cache.jsonl`）
- 实测规模：**1,221 行 / 7.4 MB**，模型全部为 `gemini-decision-2`。
- 关键冗余发现：每行同时包含 `rawAnswers` 与 `rawResponseJson`（内部含 `answers`、`usage`、`sdkHttpResponse` 三键），其中 `rawAnswers` 与 `rawResponseJson.answers` 完全重复，且 `sdkHttpResponse` 携带冗余 HTTP 响应头。
- 去版本号映射：原记录中的旧问题集标签统一映射到规范化 `questions_json` 的 `SHA-256` 摘要 **`questions_hash CHAR(64)`**。

#### 3.1.2 `decision` schema 核心 PG DDL

```sql
-- +goose Up
CREATE SCHEMA IF NOT EXISTS decision;

-- 1. 模型推理去冗余缓存表（单一 response_json + 内容哈希联合主键，零业务版本号）
CREATE TABLE IF NOT EXISTS decision.prompt_cache (
    prompt_hash    CHAR(64) NOT NULL,             -- sha256(assembled_prompt_input)
    model_name     TEXT NOT NULL,                 -- e.g. 'gemini-decision-2'
    questions_hash CHAR(64) NOT NULL,             -- sha256(canonical_questions_json)
    response_json  JSONB NOT NULL,                -- 单一精简对象：仅含 {"answers": {...}, "usage": {...}}
    latency_ms     DOUBLE PRECISION NOT NULL DEFAULT 0,
    hit_count      BIGINT NOT NULL DEFAULT 0,
    cached_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_hit_at    TIMESTAMPTZ,
    PRIMARY KEY (prompt_hash, model_name, questions_hash)
);

CREATE INDEX IF NOT EXISTS idx_prompt_cache_cached_at
    ON decision.prompt_cache (cached_at DESC);

-- 2. 决策 Skill 模板注册表（使用 skill_digest 替代旧 version）
CREATE TABLE IF NOT EXISTS decision.prompt_skills (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    skill_id             TEXT NOT NULL,
    skill_digest         CHAR(16) NOT NULL,       -- sha256(trigger_dsl + prompt_block_en + counter_examples_en)[:16]
    name                 TEXT NOT NULL,
    category             TEXT NOT NULL CHECK (category IN (
                           'trend', 'regime_filter', 'anti_martingale',
                           'crowding', 'macro_news', 'koi_state', 'portfolio_risk', 'sizing'
                         )),
    status               TEXT NOT NULL CHECK (status IN ('draft', 'validation', 'active', 'archived', 'deprecated')) DEFAULT 'draft',
    priority             INTEGER NOT NULL DEFAULT 100,
    trigger_dsl          JSONB NOT NULL,
    prompt_block_en      TEXT NOT NULL,
    counter_examples_en  TEXT NOT NULL DEFAULT '',
    incompatible_skills  TEXT[] NOT NULL DEFAULT '{}',
    max_tokens           INTEGER NOT NULL DEFAULT 180 CHECK (max_tokens BETWEEN 20 AND 500),
    parent_digest        CHAR(16),
    created_by_round_id  UUID,
    change_notes         TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (skill_id, skill_digest)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_prompt_skills_one_active
    ON decision.prompt_skills (skill_id)
    WHERE status = 'active';
```

- **配额协同规则**：`decision-worker`、`backtest-service`、`ai-research-service` 在调用 Gemini API 前均必须先查 `decision.prompt_cache`；命中则递增 `hit_count`、更新 `last_hit_at`，且**不扣减**用户 Gemini UTC 自然日配额。

#### 3.1.3 一次性幂等导入规范（Phase 1 收口后清理源 JSONL）
1. 实现一次性 Go 导入工具（支持 `--dry-run` 与 `--source docs/legacy-data-ref/gemini-decision-cache.jsonl`）。
2. 逐行解析 JSON：提取 `promptHash`、`modelName`、`rawResponseJson`；解析 `rawResponseJson` 后**仅保留 `answers` 与 `usage` 两个键**（丢弃 `rawAnswers` 与 `sdkHttpResponse`），按规范化 `questions_json` 映射计算 64 位小写 hex `questions_hash`。
3. 以每批 `200` 行执行 `INSERT INTO decision.prompt_cache (...) VALUES (...) ON CONFLICT (prompt_hash, model_name, questions_hash) DO NOTHING`，保障可重复执行完全幂等。
4. 验收断言：`SELECT count(*) FROM decision.prompt_cache` 与源文件去重主键数完全一致（基准 `1,221` 行，且无空 `answers`），随机抽检 10 行字段完整性通过后，删除 `docs/legacy-data-ref/gemini-decision-cache.jsonl`。

---

### 3.2 `backtest-service` 状态机、严格 PIT 与断点续跑

#### 3.2.1 `backtest` schema PG DDL

```sql
-- +goose Up
CREATE SCHEMA IF NOT EXISTS backtest;

-- 1. 回测任务主表（状态 + 租约 + 乐观锁 Fencing 全外置 PG）
CREATE TABLE IF NOT EXISTS backtest.jobs (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            TEXT NOT NULL,
    idempotency_key    TEXT NOT NULL,
    name               TEXT NOT NULL,
    network            TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    dataset_split      TEXT NOT NULL CHECK (dataset_split IN ('train', 'validation', 'sealed_holdout')) DEFAULT 'validation',
    status             TEXT NOT NULL CHECK (status IN (
                         'created', 'running', 'paused', 'completed', 'cancelled', 'failed'
                       )) DEFAULT 'created',
    window_start_ms    BIGINT NOT NULL,
    window_end_ms      BIGINT NOT NULL CHECK (window_end_ms > window_start_ms),
    config_snapshot    JSONB NOT NULL,            -- 冻结 max_single_margin_ratio/滑点/费率/ruleset_hash/skill_digests
    progress_pct       NUMERIC(5, 2) NOT NULL DEFAULT 0,
    processed_events   BIGINT NOT NULL DEFAULT 0,
    total_events_est   BIGINT,
    owner_instance_id  TEXT,                      -- 当前认领执行实例 ID
    lease_expires_at   TIMESTAMPTZ,               -- TTL 15s，每 3s 续期
    state_epoch        BIGINT NOT NULL DEFAULT 0, -- 每次状态迁移或实例接管原子 +1
    artifact_path      TEXT,                      -- 原子 rename 完成后的 ZSTD Parquet / JSON 产物路径
    summary_metrics    JSONB,
    error_message      TEXT,
    started_at         TIMESTAMPTZ,
    completed_at       TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_backtest_jobs_claimable
    ON backtest.jobs (status, lease_expires_at, created_at)
    WHERE status IN ('created', 'running');

-- 2. 回测断点快照表（每 50 个事件或每 2s 原子刷盘）
CREATE TABLE IF NOT EXISTS backtest.job_checkpoints (
    job_id             UUID PRIMARY KEY REFERENCES backtest.jobs(id) ON DELETE CASCADE,
    state_epoch        BIGINT NOT NULL,
    cursor_time_ms     BIGINT NOT NULL,           -- 上一个已完整结算的事件时间戳
    cursor_signal_id   TEXT NOT NULL DEFAULT '',  -- 同毫秒确定性游标
    processed_events   BIGINT NOT NULL,
    portfolio_state    JSONB NOT NULL,            -- 现金/保证金/逐币持仓/挂单状态（decimal 字符串编码）
    metrics_acc        JSONB NOT NULL,            -- 净值曲线采样/回撤峰值/累计手续费与滑点
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. 回测事件流水表（供 L2 Connect Server Streaming 与 last_event_id 无损补帧）
CREATE TABLE IF NOT EXISTS backtest.job_events (
    seq                BIGSERIAL PRIMARY KEY,
    job_id             UUID NOT NULL REFERENCES backtest.jobs(id) ON DELETE CASCADE,
    event_type         TEXT NOT NULL CHECK (event_type IN (
                         'state_changed', 'progress', 'trade_simulated', 'warning', 'completed', 'failed'
                       )),
    payload_json       JSONB NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_backtest_job_events_job_seq
    ON backtest.job_events (job_id, seq);
```

#### 3.2.2 状态机与严格 PIT 双时间戳隔离

```mermaid
stateDiagram-v2
    [*] --> created
    created --> running : "claim (state_epoch+1)"
    running --> paused : "用户暂停 / 释放内存与 Goroutine"
    paused --> running : "恢复并从 checkpoint 续跑"
    running --> completed : "产物原子 rename + 汇总落库"
    running --> cancelled : "用户取消"
    paused --> cancelled : "用户取消"
    running --> failed : "不可恢复错误"
    completed --> [*]
    cancelled --> [*]
    failed --> [*]
```

- **严格 PIT 双时间戳隔离（防未来函数硬约束）**：
  - 每次模拟推进至决策时刻 `cutoff_ms` 时，查询 `echelon_research_ro` 强制携带双条件：
    - 情报事件（`v_intel_media_anonymized` / `intel_asset_category_events`）：`published_at_ms <= cutoff_ms AND effective_available_at_ms <= cutoff_ms`；
    - 宏观指数（`v_intel_macro_indices_pit`）：`published_at_ms <= cutoff_ms AND effective_available_at_ms <= cutoff_ms`；
    - 行情 K 线（`v_candles_dedup`）：`close_time_ms <= cutoff_ms`（严禁使用未收盘 K 线）；
    - 成交与快照：`fill_time_ms <= cutoff_ms` / `snapshot_time_ms <= cutoff_ms`。
- **同口径数学内核**：实盘与回测共同调用无内部依赖的 `backend/pkg/copymath/`（读取 `config_snapshot` 中冻结的 `max_single_margin_ratio`、动态 `max_open_slippage_bps` 与手续费/Builder Fee 参数），彻底消除实盘与回测口径漂移。

#### 3.2.3 零丢进度断点续跑协议
1. **认领与续租**：实例启动后每 `5s` 执行 `FOR UPDATE SKIP LOCKED` 认领 `status='created'` 或 `(status='running' AND (owner_instance_id IS NULL OR lease_expires_at < NOW()))` 的任务，原子置 `owner_instance_id=$self, lease_expires_at=NOW()+'15s', state_epoch=state_epoch+1`；运行期间每 `3s` 续租（带 `WHERE id=$id AND owner_instance_id=$self AND state_epoch=$epoch`）。
2. **Checkpoint 刷盘**：每处理 `50` 个事件或距上次刷盘 `>= 2s` 时，在单事务内更新 `backtest.job_checkpoints` + `backtest.jobs.processed_events/progress_pct` + 追加 `backtest.job_events`（**强校验 `state_epoch`**，影响 `0` 行立即中止本地协程防双写脑裂）。
3. **暂停与优雅排空**：
   - `paused` 指令：立即强刷 checkpoint，释放全部回测内存与 Goroutine。
   - `SIGTERM`：置 `/readyz=503` 停止认领新任务 → 完成当前原子步并强刷 checkpoint → **保持 `status='running'` 并置 `owner_instance_id=NULL, lease_expires_at=NULL`（严禁标 `failed`）** → `15s` 内以 `exit 0` 退出；新实例 `5s` 内无缝接管续跑，已调 Gemini 推理强命中 `decision.prompt_cache` 零重复计费。
4. **产物原子写入**：回测报表/逐笔账本 Parquet 先写 `<artifact_path>.tmp`，`fsync` 后原子 `os.Rename` 至正式路径，严禁留下半截文件。

---

### 3.3 `radar-worker` 规则集与 `research` 实验/审批/发布闭环

#### 3.3.1 `radar` schema 核心无版本号表（配合 `radar-worker`）

将历史 `radar.filter_rulesets` 中的 `ruleset_version`、`parent_version` 全面升级为内容摘要 `ruleset_hash` / `parent_hash`：

```sql
-- +goose Up
CREATE SCHEMA IF NOT EXISTS radar;

CREATE TABLE IF NOT EXISTS radar.filter_rulesets (
    ruleset_hash            CHAR(64) PRIMARY KEY, -- sha256(规范化规则 JSON)
    name                    TEXT NOT NULL,
    description             TEXT NOT NULL,
    status                  TEXT NOT NULL CHECK (status IN ('draft', 'validation', 'active', 'archived', 'rolled_back')) DEFAULT 'draft',
    pre_filter_config       JSONB NOT NULL DEFAULT '{}'::jsonb,
    anti_cheat_thresholds   JSONB NOT NULL DEFAULT '{}'::jsonb,
    copyability_weights     JSONB NOT NULL DEFAULT '{}'::jsonb,
    style_classifier_config JSONB NOT NULL DEFAULT '{}'::jsonb,
    oos_validation_summary  JSONB,
    parent_hash             CHAR(64) REFERENCES radar.filter_rulesets(ruleset_hash) ON DELETE SET NULL,
    created_by_round_id     UUID,
    activated_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_filter_rulesets_one_active
    ON radar.filter_rulesets (status)
    WHERE status = 'active';
```

> `radar.trader_candidates`、`radar.candidate_pool_daily_snapshots`、`radar.whales` 的外键与归属列同步改用 `ruleset_hash CHAR(64)`（其余业务列完整继承历史定义，确保零幸存者偏差与四大反作弊门禁一致）。

#### 3.3.2 `research` schema PG DDL（数据库级盲测锁 + 提案闭环）

```sql
-- +goose Up
CREATE SCHEMA IF NOT EXISTS research;

-- 1. 多轮实验台账（含数据库级物理盲测防偷看唯一锁）
CREATE TABLE IF NOT EXISTS research.experiment_rounds (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_code                TEXT NOT NULL UNIQUE, -- 如 'R001-koi-oos'
    experiment_type           TEXT NOT NULL CHECK (experiment_type IN (
                                'koi_ruleset_oos',
                                'decision_skills_tuning',
                                'decision_holdout_eval',
                                'end_to_end_replay'
                              )),
    dataset_split             TEXT NOT NULL CHECK (dataset_split IN ('train', 'validation', 'sealed_holdout')),
    holdout_consumed          BOOLEAN NOT NULL DEFAULT FALSE,
    window_start_ms           BIGINT NOT NULL,
    window_end_ms             BIGINT NOT NULL CHECK (window_end_ms > window_start_ms),
    koi_ruleset_hash          CHAR(64) REFERENCES radar.filter_rulesets(ruleset_hash) ON DELETE SET NULL,
    assembler_hash            CHAR(16),
    questions_hash            CHAR(64),
    skill_digests             JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{skill_id, skill_digest}, ...]
    git_commit_sha            CHAR(40),
    sizing_formula_params     JSONB NOT NULL DEFAULT '{}'::jsonb,
    hypothesis                TEXT NOT NULL,
    status                    TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'invalidated')) DEFAULT 'pending',
    blind_baseline_metrics    JSONB,
    candidate_metrics         JSONB,
    delta_vs_blind            JSONB,
    error_attribution_summary JSONB,
    leakage_audit_passed      BOOLEAN NOT NULL DEFAULT FALSE,
    leakage_audit_report      JSONB,
    overfit_check_passed      BOOLEAN NOT NULL DEFAULT FALSE,
    artifact_manifest_path    TEXT,                 -- ZSTD Parquet + manifest.json
    wiki_page_path            TEXT,                 -- docs/llm-wiki/experiments/<round_code>.md
    conclusion                TEXT,
    owner_instance_id         TEXT,
    lease_expires_at          TIMESTAMPTZ,
    state_epoch               BIGINT NOT NULL DEFAULT 0,
    started_at                TIMESTAMPTZ,
    completed_at              TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (dataset_split <> 'sealed_holdout' OR experiment_type IN ('decision_holdout_eval', 'koi_ruleset_oos'))
);

CREATE INDEX IF NOT EXISTS idx_experiment_rounds_type_split
    ON research.experiment_rounds (experiment_type, dataset_split, created_at DESC);

-- 数据库级物理防重复偷看盲测锁：同一实验类型与盲测时间窗永久只允许消耗 1 次
CREATE UNIQUE INDEX IF NOT EXISTS uq_experiment_rounds_sealed_holdout_once
    ON research.experiment_rounds (experiment_type, window_start_ms, window_end_ms)
    WHERE dataset_split = 'sealed_holdout' AND holdout_consumed = TRUE;

-- 2. 研究/评审 Agent 自动编排执行台账
CREATE TABLE IF NOT EXISTS research.agent_runs (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_id           UUID NOT NULL REFERENCES research.experiment_rounds(id) ON DELETE CASCADE,
    agent_role         TEXT NOT NULL CHECK (agent_role IN ('researcher', 'reviewer')),
    model_name         TEXT NOT NULL,
    input_digest       CHAR(64) NOT NULL,
    output_summary     JSONB,
    verdict            TEXT CHECK (verdict IS NULL OR verdict IN ('pass', 'revise', 'reject')),
    token_usage_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    cost_usd           NUMERIC(12, 6) NOT NULL DEFAULT 0,
    latency_ms         DOUBLE PRECISION,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_round_role
    ON research.agent_runs (round_id, agent_role, created_at);

-- 3. 候选迭代提案与生产发布状态表（驱动 8 步闭环）
CREATE TABLE IF NOT EXISTS research.proposals (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_id               UUID NOT NULL REFERENCES research.experiment_rounds(id) ON DELETE RESTRICT,
    target_service         TEXT NOT NULL CHECK (target_service IN ('radar-worker', 'decision-worker')),
    proposal_type          TEXT NOT NULL CHECK (proposal_type IN (
                             'koi_ruleset_change', 'decision_skills_change', 'copy_threshold_calibration'
                           )),
    title                  TEXT NOT NULL,
    status                 TEXT NOT NULL CHECK (status IN (
                             'pending_review', 'approved', 'rejected', 'releasing',
                             'deployed', 'rolled_back', 'superseded'
                           )) DEFAULT 'pending_review',
    target_artifact_digest CHAR(64) NOT NULL,     -- 对应 ruleset_hash 或 skills 组合摘要
    baseline_artifact_digest CHAR(64),
    git_branch             TEXT NOT NULL UNIQUE,  -- 确定性命名：research/<proposal_id>-<target_service>（防重复 PR）
    pr_url                 TEXT,
    pr_number              INTEGER,
    git_commit_sha         CHAR(40),              -- CI 合并/构建提交哈希
    prev_commit_sha        CHAR(40),              -- 回滚目标上一健康提交
    deployed_image_tag     TEXT,                  -- 如 radar-worker:sha-<commit>
    report_markdown        TEXT NOT NULL,
    diff_summary           JSONB NOT NULL DEFAULT '{}'::jsonb,
    metrics_comparison     JSONB NOT NULL DEFAULT '{}'::jsonb,
    reviewed_by            TEXT,
    review_comment         TEXT,
    reviewed_at            TIMESTAMPTZ,
    deployed_at            TIMESTAMPTZ,
    rolled_back_at         TIMESTAMPTZ,
    rollback_reason        TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_research_proposals_status
    ON research.proposals (status, target_service, created_at DESC);

-- 4. 提案生命周期审计事件流
CREATE TABLE IF NOT EXISTS research.proposal_events (
    seq          BIGSERIAL PRIMARY KEY,
    proposal_id  UUID NOT NULL REFERENCES research.proposals(id) ON DELETE CASCADE,
    from_status  TEXT,
    to_status    TEXT NOT NULL,
    actor        TEXT NOT NULL,
    detail_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_research_proposal_events_pid
    ON research.proposal_events (proposal_id, seq);
```

#### 3.3.3 研究 Agent + 独立评审 Agent 自动编排与 LLM Wiki 更新

当新采集与前向 Shadow 样本数达到 `ops.runtime_configs` 中配置的触发阈值（或管理员手工触发）时，`ai-research-service` 按以下确定性门禁流水线执行（每一步持久化至 `research.experiment_rounds` / `research.agent_runs`，支持重启续跑）：

1. **PIT 泄漏扰动审计（硬前置）**：随机扰动 `cutoff_ms` 之后的未来市场与情报数据，重算特征摘要，断言 `hash_before == hash_after`；未通过则 `leakage_audit_passed = FALSE`，直接中止并标 `invalidated`。
2. **研究 Agent 产出候选（`agent_role='researcher'`）**：仅允许读取 `train` / `validation` 区间匿名化特征（经 `echelon_research_ro`）与 `docs/llm-wiki/` 知识页，生成结构化候选规则集 / Skill Diff 及假设声明（强制受单轮 Token/成本预算限制）。
3. **三段评估与过拟合校验**：先在 `train` / `validation` 跑组合模拟（复用 `backtest-service` 核心 `copymath` + `decision.prompt_cache`），验证相对盲跟基线的净期望、最大回撤降幅、Calmar 与样本量稳定性，通过则置 `overfit_check_passed = TRUE`。
4. **独立评审 Agent 复核（`agent_role='reviewer'`）**：与研究 Agent **独立上下文与 Prompt**，专门审查是否存在过拟合、单币偶然收益、滑点低估、匿名化泄漏或违背 LLM Wiki 反作弊案例，返回 `pass | revise | reject`（`revise` 最多自动打回 2 轮）。
5. **唯一一次 Sealed Holdout 盲测**：仅评审 `pass` 后才允许插入 `dataset_split='sealed_holdout', holdout_consumed=TRUE`；若重复使用相同窗口，PostgreSQL 唯一索引 **`uq_experiment_rounds_sealed_holdout_once`** 直接抛出冲突并硬阻断。盲测结果仅产出通过/不通过与汇总指标，不反哺自动调参。
6. **产物固化与 LLM Wiki 更新**：
   - 将完整指标、归因摘要与逐笔回测样本原子写入 ZSTD Parquet + `manifest.json`（含全部内容哈希）；
   - 自动生成 `docs/llm-wiki/experiments/<round_code>.md`，同步更新 `docs/llm-wiki/index.md` 与 `docs/llm-wiki/log.md`（若发现新反例，沉淀至 `cases/`），严禁包含真实币名或原文泄露。

#### 3.3.4 8 步自动提案到生产双容器排水与自动回滚闭环

```mermaid
flowchart LR
    S1["1. 盲测全绿\nParquet + manifest.json\n+ LLM Wiki 更新"] --> S2["2. 受限 Git Bot 开 PR\nresearch/<proposal_id>-*\n落 pending_review"]
    S2 --> S3["3. Admin 审阅\nDiff / 报告 / Holdout 证据"]
    S3 --> S4["4. L2 ApproveProposal\nRBAC+审计+HMAC 调 L4\n状态 releasing + CI Webhook"]
    S4 --> S5["5. CI check-ci 四门禁\n按依赖仅构建变更单镜像\nradar-worker:sha-<commit>"]
    S5 --> S6["6. 部署器滚动\nmaxSurge=1 maxUnavailable=0\n新旧双容器并存"]
    S6 --> S7["7. 探活 /readyz=200\nSIGTERM old 排空 exit=0\nHMAC 回调 deployed"]
    S7 --> S8["8. 异常自动回滚\nsha-<prev> + 标 rolled_back\n+ P1 告警"]
```

| 步序 | 责任方 | 关键安全与幂等契约 |
| :---: | --- | --- |
| **1** | `ai-research-service` | 断言 `leakage_audit_passed && overfit_check_passed && reviewer=='pass' && holdout_passed`；写入 `research.proposals(status='pending_review')` |
| **2** | 受限 Git Bot | Bot Token 最小权限：**仅允许推送 `research/<proposal_id>-<target_service>` 确定性分支并开 PR，禁直推 `main`**；崩溃重试按 `git_branch` 查已有 PR 防重复开单 |
| **3** | Admin（L1 `admin`） | 审阅回测对比报告、PR 代码 Diff、LLM Wiki 更新页与 Sealed Holdout 唯一消耗凭证 |
| **4** | `gateway` (L2) → L4 | `ApproveProposal` 校验 `admin` RBAC + 写 `audit.admin.deploy` 审计流；HMAC 调 L4 将状态 CAS 置 `approved → releasing`，发送签名 CI Webhook；**严禁 L2/L4 挂载 Docker Socket 或持有集群控制凭证** |
| **5** | CI 流水线 | 强制通过 `task check-ci` 4 门禁 + 单元/集成测试；按 `go list -deps` 精准计算变更集合，仅重建目标单镜像（如 `radar-worker:sha-<commit>` 或 `decision-worker:sha-<commit>`），禁推全量未变更服务 |
| **6** | 部署器 | K8s `maxSurge: 1, maxUnavailable: 0` 或 Compose `scripts/deploy-rollout.go`（`--scale svc=2 --no-recreate`），拉起新旧双容器并存 |
| **7** | 部署器 → L2 HMAC 回调 | 探活新镜像 `/readyz==200`（带目标 `config_digest` 启动校验）→ 对旧容器发 `SIGTERM`（停拉新、排空在途、`exit 0`）→ HMAC 回调 L2 置 `deployed` 并记录 `git_commit_sha` / `prev_commit_sha` |
| **8** | 部署器 → L2 HMAC 回调 | 若新容器探活失败、排水超时或观察窗（默认 `5m`）内错误率/`P99` 延迟越界，自动切回上一健康镜像 `sha-<prev>`，HMAC 回调 L2 置 `rolled_back` 并记录 `rollback_reason` 推送 P1 告警 |

---

## 四、Phase 1~3 编码验收清单

- [ ] **Phase 1（契约与迁移）**：`collector`、`decision`、`backtest`、`research`、`radar`、`ops` 全部 PG 迁移与 CH 13 表 + 10 视图 `goose up/validate` 全绿；`task check-ci` 零业务版本号门禁、CH `NO TRANSACTION` 门禁、零 `FINAL` 静态检查通过；`gemini-decision-cache.jsonl`（1,221 行）幂等导库核验通过并删除源文件。
- [ ] **Phase 2（L5 与采集底座）**：`internal/model/ch` 实现参数化 `LIMIT 1 BY` 视图查询与显式列名 `PrepareBatch`；`internal/model/archive` 封装无 CGO `duckdb` CLI 归档与 `SHA-256`/行数强校验；`echelon_research_ro` 权限与硬限流 XML 生效，验证直查 `echelonfi_raw.*` 返回 `ACCESS_DENIED`。
- [ ] **Phase 3（运行与闭环演练）**：① 实测 `trade-collector` 双容器分片交接，单时刻双活分片 `<=1`、重叠窗零重复、末次批写失败不推进水位；② 实测 `/sync/status` `<50ms` 与双口径磁盘水位告警；③ 实测 `backtest-service` `SIGTERM` 退出保持 `running` 并在 `5s` 内被新实例续跑、`prompt_cache` 命中零重复计费；④ 实测 `uq_experiment_rounds_sealed_holdout_once` 第二次同窗盲测被 PG 硬拒及 8 步闭环回滚演练通过。
