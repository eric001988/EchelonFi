-- +goose NO TRANSACTION
-- +goose Up

-- ClickHouse 核心数据库与 13 张业务表初始化（零业务版本号、零 FINAL 基表）。
-- 红线说明：
--   1. 本迁移严禁对 echelon_research_ro 执行 CREATE/ALTER/GRANT USER（该账号由 users.d XML 托管）。
--   2. 后续任何涉及数据变更的 ALTER 语句均须附带 SETTINGS mutations_sync = 2。
--   3. ReplacingMergeTree 基表严禁业务查询裸写 FINAL，须走 LIMIT 1 BY 分区裁剪视图。

CREATE DATABASE IF NOT EXISTS echelonfi;
CREATE DATABASE IF NOT EXISTS echelonfi_raw;

-- 1. 全网永续实时交易切片宽表（ReplacingMergeTree；按日分区 + bloom_filter + 45d TTL 兜底）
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
TTL toDateTime(intDiv(fill_time_ms, 1000), 'UTC') + INTERVAL 45 DAY DELETE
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
    classifier_hash           FixedString(16),         -- 分类规则摘要前 16 位 hex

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

-- +goose Down
DROP TABLE IF EXISTS echelonfi.user_operation_logs;
DROP TABLE IF EXISTS echelonfi.model_decision_outcomes;
DROP TABLE IF EXISTS echelonfi.model_decisions;
DROP TABLE IF EXISTS echelonfi.intel_macro_indices;
DROP TABLE IF EXISTS echelonfi.intel_asset_category_events;
DROP TABLE IF EXISTS echelonfi_raw.intel_media_items;
DROP TABLE IF EXISTS echelonfi.trader_position_snapshots;
DROP TABLE IF EXISTS echelonfi.trader_ledger_updates;
DROP TABLE IF EXISTS echelonfi.trader_funding_payments;
DROP TABLE IF EXISTS echelonfi.trader_fills;
DROP TABLE IF EXISTS echelonfi.funding_rates;
DROP TABLE IF EXISTS echelonfi.candles;
DROP TABLE IF EXISTS echelonfi.market_trades_slice;
