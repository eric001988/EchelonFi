-- ============================================================================
-- EchelonFi v2.1 ClickHouse 本地数据中心幂等迁移脚本 (002_data_center_v2.sql)
-- 适用版本：ClickHouse 24.8+（已验证 24.8.14.39 原生支持 SQL SECURITY DEFINER）
--
-- 设计原则与红线：
--   1. 幂等可重放：全部采用 CREATE DATABASE/TABLE IF NOT EXISTS 与 CREATE OR REPLACE VIEW；
--   2. 零破坏兼容：保留既有 echelonfi.market_fills 与 echelonfi.market_snapshots 完整无损；
--   3. 物理隔离防泄露：原始媒体表置于独立库 echelonfi_raw，主库仅暴露 DEFINER 脱敏视图；
--   4. 凭据约定：echelon_research_ro 本地默认密码与 infra/docker-compose.yml 中的
--      CH_RO_PASSWORD 默认值（echelonfi_ro_dev）保持同级开发约定；生产或自定义环境请通过
--      环境变量 CH_RO_PASSWORD 经 scripts/apply-migrations-v2.ts 注入轮换，严禁沿用开发口令。
-- ============================================================================

CREATE DATABASE IF NOT EXISTS echelonfi;
CREATE DATABASE IF NOT EXISTS echelonfi_raw;

-- ----------------------------------------------------------------------------
-- 1. 全网交易切片宽表（全量原生 + HIP-3 永续实时双边成交流，零排行榜自主发现底座）
--    注：coin 为大小写敏感 LowCardinality(String)，完整保留 HL 原生混合大小写与 dex:COIN（如 kPEPE / xyz:NVDA）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_market_trades_slice
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    coin            LowCardinality(String),
    tid             UInt64,
    side            LowCardinality(String),          -- 'B' (买方吃单) | 'A' (卖方吃单)
    px              Decimal(28, 10),
    sz              Decimal(28, 10),
    notional_usd    Decimal(28, 6),                  -- 入口预计算 px * sz
    buyer           String,                          -- 小写 EVM 地址
    seller          String,                          -- 小写 EVM 地址
    taker_address   String,                          -- side='B' ? buyer : seller
    maker_address   String,                          -- side='B' ? seller : buyer
    hash            String DEFAULT '',
    fill_time_ms    Int64,                           -- HL 撮合毫秒时间戳
    ingested_at_ms  Int64,                           -- 本地落盘毫秒时间戳
    is_ws_snapshot  UInt8 DEFAULT 0,                 -- 1=订阅首包历史快照, 0=实时增量
    source          LowCardinality(String) DEFAULT 'hl_official_ws',

    INDEX idx_buyer_bf buyer TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_seller_bf seller TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_taker_bf taker_address TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMMDD(toDateTime(intDiv(fill_time_ms, 1000), 'UTC'))
ORDER BY (network, coin, fill_time_ms, tid)
TTL toDateTime(intDiv(fill_time_ms, 1000), 'UTC') + INTERVAL 90 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 2. 多周期已收盘 K 线（15m / 1h / 4h；强制仅落盘完结 K 线，close_time_ms 排序优先）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_candles
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    coin            LowCardinality(String),
    interval        LowCardinality(String),          -- '15m' | '1h' | '4h'
    open_time_ms    Int64,                           -- HL 原生 t
    close_time_ms   Int64,                           -- 严格等于 open_time_ms + interval_ms（右闭边界）
    open            Decimal(28, 10),
    high            Decimal(28, 10),
    low             Decimal(28, 10),
    close           Decimal(28, 10),
    volume          Decimal(28, 10),                 -- HL 原生 v (base)
    quote_volume    Decimal(28, 6),                  -- 估算成交额 close * volume
    trade_count     UInt32 DEFAULT 0,                -- HL 原生 n
    is_closed       UInt8 DEFAULT 1,                 -- 写入端强约束只写已收盘 K 线 (1)
    ingested_at_ms  Int64,
    source          LowCardinality(String) DEFAULT 'hl_candle_snapshot'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY (interval, toYYYYMM(toDateTime(intDiv(open_time_ms, 1000), 'UTC')))
ORDER BY (network, coin, interval, close_time_ms, open_time_ms)
TTL toDateTime(intDiv(open_time_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 3. 全网币种资金费率与溢价率历史（每小时一条，支撑 7d 分位数与 8h 斜率）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_funding_rates
(
    network          LowCardinality(String) DEFAULT 'mainnet',
    coin             LowCardinality(String),
    funding_time_ms  Int64,                          -- HL 原生结算时间戳
    funding_rate     Decimal(18, 10),
    premium          Decimal(18, 10),                -- HL 原生 premium 溢价率
    ingested_at_ms   Int64,
    source           LowCardinality(String) DEFAULT 'hl_funding_history'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(funding_time_ms, 1000), 'UTC'))
ORDER BY (network, coin, funding_time_ms)
TTL toDateTime(intDiv(funding_time_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 4a. 交易者完整历史成交明细（唯一写入源：REST userFillsByTime aggregateByTime=true）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_fills
(
    network             LowCardinality(String) DEFAULT 'mainnet',
    trader_address      String,                      -- 小写 EVM 地址
    tid                 UInt64,
    oid                 UInt64 DEFAULT 0,
    coin                LowCardinality(String),      -- 原始币种名（如 BTC / @272 / xyz:AMD）
    market_type         LowCardinality(String),      -- 'perp' | 'spot' | 'hip3_perp'
    dex                 LowCardinality(String) DEFAULT '', -- HIP-3 前缀如 'xyz'，主永续为空
    side                LowCardinality(String),      -- 'B' | 'A'
    dir                 LowCardinality(String),      -- 'Open Long'|'Close Long'|'Open Short'|'Close Short'|'Long > Short'|'Short > Long'|'Buy'|'Sell'
    px                  Decimal(28, 10),
    sz                  Decimal(28, 10),
    notional_usd        Decimal(28, 6),
    start_position      Decimal(28, 10),             -- HL 原生 startPosition（成交前持仓量）
    closed_pnl          Decimal(24, 8),              -- HL 原生 closedPnl
    fee                 Decimal(24, 8),              -- HL 原生 fee（必须保留负值！Maker 返佣 fee < 0 为做市商高精度指纹）
    fee_token           LowCardinality(String) DEFAULT 'USDC',
    builder_fee         Nullable(Decimal(24, 8)),
    crossed             UInt8,                       -- 1=Taker吃单, 0=Maker挂单
    is_self_liquidation UInt8 DEFAULT 0,             -- 严格按 lower(liquidation.liquidatedUser)==trader_address 判定
    liquidated_user     String DEFAULT '',           -- 原始 liquidation.liquidatedUser（小写），无则空串
    twap_id             Nullable(UInt64),
    hash                String DEFAULT '',
    is_aggregated       UInt8 DEFAULT 1,             -- 1=来自 aggregateByTime=true
    fill_time_ms        Int64,
    ingested_at_ms      Int64,
    source              LowCardinality(String) DEFAULT 'hl_user_fills_by_time'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(fill_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, fill_time_ms, tid, coin)
TTL toDateTime(intDiv(fill_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 4b. 交易者非资金费账本事件（出入金/划转/强平，用于净值 TWR 还原与防造假）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_ledger_updates
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    trader_address  String,
    event_time_ms   Int64,
    hash            String,
    delta_type      LowCardinality(String),          -- deposit|withdraw|send|spotTransfer|liquidation|vaultDeposit|...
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

-- ----------------------------------------------------------------------------
-- 4c. 交易者个人资金费收支明细（精准识别资金费套利/对冲号）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_funding_payments
(
    network          LowCardinality(String) DEFAULT 'mainnet',
    trader_address   String,
    coin             LowCardinality(String),
    funding_time_ms  Int64,
    usdc_amount      Decimal(24, 8),                 -- 正=收资金费，负=付资金费
    szi              Decimal(28, 10),                -- 结算时刻带符号持仓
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

-- ----------------------------------------------------------------------------
-- 5. 交易者定时持仓与浮亏快照（含 account_abstraction 防 Unified Account 洗白/双算）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_position_snapshots
(
    network                       LowCardinality(String) DEFAULT 'mainnet',
    trader_address                String,
    snapshot_time_ms              Int64,             -- 取自 HL clearinghouseState.time
    ingested_at_ms                Int64,
    account_abstraction           LowCardinality(String) DEFAULT 'unknown', -- 'disabled'|'unifiedAccount'|'portfolioMargin'|'dexAbstraction'|'unknown'
    account_value                 Decimal(24, 6),    -- HL clearinghouseState.marginSummary.accountValue
    spot_usdc_usd                 Decimal(24, 6) DEFAULT 0, -- HL spotClearinghouseState USDC total（审计留痕）
    spot_usdc_hold_usd            Decimal(24, 6) DEFAULT 0, -- HL spotClearinghouseState USDC hold（防与 perp 抵押双算）
    spot_usdc_available_usd       Decimal(24, 6) DEFAULT 0, -- greatest(spot_usdc_usd - spot_usdc_hold_usd, 0)
    effective_account_value       Decimal(24, 6),    -- unifiedAccount/portfolioMargin: account_value + spot_usdc_available_usd；普通账户恒等于 account_value
    total_ntl_pos                 Decimal(24, 6),
    total_raw_usd                 Decimal(24, 6),
    total_margin_used             Decimal(24, 6),
    cross_maintenance_margin_used Decimal(24, 6),
    withdrawable                  Decimal(24, 6),
    total_unrealized_pnl          Decimal(24, 6),    -- 全部活跃仓位 unrealizedPnl 合计
    unrealized_pnl_ratio          Float64,           -- 账户级: total_unrealized_pnl / greatest(effective_account_value, 1)
    perp_unrealized_pnl_ratio     Float64,           -- 永续保证金级防稀释: total_unrealized_pnl / greatest(account_value, total_margin_used, 1)
    perp_net_delta_ratio          Nullable(Float64), -- |sum(signed_pos_val)| / sum(|pos_val|)，无持仓时 NULL
    spot_non_usdc_ntl_usd         Decimal(24, 6) DEFAULT 0, -- 非稳定币现货持仓名义估值
    spot_perp_hedge_ratio         Nullable(Float64), -- 现货多头与永续空头同标的名义重合率（未补采时 NULL）
    open_positions_count          UInt16,
    max_position_leverage         UInt16,
    positions_json                String,            -- JSON 数组：每仓 coin/szi/entryPx/positionValue/unrealizedPnl/liquidationPx/leverage/cumFunding
    source                        LowCardinality(String) DEFAULT 'hl_clearinghouse_state'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(snapshot_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, snapshot_time_ms)
TTL toDateTime(intDiv(snapshot_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 6a. 行业/媒体新闻与交易所公告（物理隔离于 echelonfi_raw 库 + Immutable First-Seen）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi_raw.intel_media_items
(
    item_id                   String,                 -- sha256(source + ':' + canonical_dedup_key)
    source                    LowCardinality(String), -- coindesk_rss|cointelegraph_rss|theblock_rss|decrypt_rss|blockworks_rss|dlnews_rss|odaily_rss|panews_rss|wublock_rss|binance_cms
    source_category           LowCardinality(String) DEFAULT 'global_media', -- global_media|zh_flash|exchange_announcement|macro_index
    source_item_id            String,                 -- 原始 guid / catalogId:articleId
    lang                      LowCardinality(String), -- 'en' | 'zh'
    published_at_ms           Int64,                  -- 上游声明发布时间（精确到秒/毫秒）
    ingested_at_ms            Int64,                  -- 本地首次抓取入库墙钟时间（不可覆写）
    effective_available_at_ms Int64,                  -- PIT 硬门控时间：实时=greatest(published,ingested)，回溯=published+pub_lag_ms
    pub_lag_ms                Int64 DEFAULT 0,        -- 保守发布滞后缓冲（历史源统一 300_000）
    is_backfilled             UInt8 DEFAULT 0,        -- 0=实时捕获, 1=历史回溯（Binance CMS 仅用 title 分类）
    canonical_url             String,                 -- 物理隔离于 echelonfi_raw，研究/决策账号无权读取
    raw_title                 String,                 -- 物理隔离于 echelonfi_raw，研究/决策账号无权读取
    raw_summary               String,                 -- 物理隔离于 echelonfi_raw，研究/决策账号无权读取
    title_hash                String,                 -- 单源标题规范化指纹
    event_dedup_bucket        String,                 -- 跨语种同事件去重桶: category:scope:sorted_assets:30m_bucket
    -- 确定性规则预处理后的 100% 匿名化特征列（无实体/无日期/无原文）
    event_category            LowCardinality(String), -- none|macro_rate_cpi|regulatory_enforcement|exchange_or_protocol_hack|stablecoin_depeg|liquidation_cascade|etf_or_institutional_flow|market_structure_other
    impact_scope              LowCardinality(String), -- market_wide|major_only|altcoin_sector|single_asset_isolated
    primary_asset             LowCardinality(String) DEFAULT 'MARKET',      -- 主关联资产（全市场记 'MARKET'，具体币保留 HL 原生大小写与 dex: 前缀）
    asset_class               LowCardinality(String) DEFAULT 'market_wide', -- market_wide|major|altcoin|HIP-3
    severity_level            UInt8,                  -- 0..4
    sentiment_score           Float32,                -- -1.0..+1.0
    asset_tags                Array(LowCardinality(String)), -- 仅用于 SQL has(asset_tags, coin) 过滤，严禁入 Prompt
    classifier_version        LowCardinality(String) DEFAULT 'rule-v1'
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (published_at_ms, effective_available_at_ms, source, item_id)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 幂等增量升级已存在的 echelonfi_raw.intel_media_items（兼容存量历史行）
ALTER TABLE echelonfi_raw.intel_media_items
    ADD COLUMN IF NOT EXISTS source_category LowCardinality(String) DEFAULT 'global_media',
    ADD COLUMN IF NOT EXISTS primary_asset LowCardinality(String) DEFAULT 'MARKET',
    ADD COLUMN IF NOT EXISTS asset_class LowCardinality(String) DEFAULT 'market_wide';

-- 物理隔离脱敏视图（ClickHouse 24.8 原生 DEFINER 权限穿越）：
-- 仅暴露 17 个匿名结构化列，彻底隔离 raw_title / raw_summary / canonical_url；
-- echelon_research_ro 仅有权查询本视图，直查 echelonfi_raw.* 将被内核 ACCESS_DENIED 阻断！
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
    classifier_version
FROM echelonfi_raw.intel_media_items;

-- ----------------------------------------------------------------------------
-- 6a-2. 按「资产 × 分类 × 可用时间」前缀索引的脱敏事件展开表（主库，绝对不含原文/标题/URL）
--       天然供 echelon_research_ro 与 PIT 点查毫秒级检索，支持全量 371+ 永续原生及 HIP-3 标的
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.intel_asset_category_events
(
    item_id                   String,
    source                    LowCardinality(String) DEFAULT '',
    asset_symbol              LowCardinality(String), -- 全市场宏观记 'MARKET'，具体资产保留 HL 原名或基础 Ticker（大小写敏感）
    event_category            LowCardinality(String), -- 8 大分类枚举
    source_category           LowCardinality(String) DEFAULT 'global_media', -- global_media|zh_flash|exchange_announcement|macro_index
    asset_class               LowCardinality(String) DEFAULT 'market_wide',  -- market_wide|major|altcoin|HIP-3
    impact_scope              LowCardinality(String), -- market_wide|major_only|altcoin_sector|single_asset_isolated
    severity_level            UInt8,                  -- 0..4
    sentiment_score           Float32,                -- -1.0..+1.0
    event_dedup_bucket        String,                 -- 跨语种同事件 30m 去重桶
    published_at_ms           Int64,
    ingested_at_ms            Int64,
    effective_available_at_ms Int64,
    is_backfilled             UInt8 DEFAULT 0,
    classifier_version        LowCardinality(String) DEFAULT 'rule-v1',

    INDEX idx_intel_ace_category event_category TYPE set(32) GRANULARITY 4,
    INDEX idx_intel_ace_avail_minmax effective_available_at_ms TYPE minmax GRANULARITY 4,
    INDEX idx_intel_ace_pub_minmax published_at_ms TYPE minmax GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (asset_symbol, event_category, effective_available_at_ms, item_id)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 6b. 宏观与市场情绪定点指数表（Alternative.me Fear & Greed 等）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.intel_macro_indices
(
    index_name                LowCardinality(String), -- 'fear_greed_index' | 'hl_chain_tvl_usd' | 'btc_dominance_pct'
    value_num                 Float64,
    classification            LowCardinality(String), -- 'extreme_fear'|'fear'|'neutral'|'greed'|'extreme_greed'|'numeric'
    published_at_ms           Int64,                  -- 指数基准时间（如 F&G 当日 00:00:00 UTC）
    ingested_at_ms            Int64,
    effective_available_at_ms Int64,                  -- F&G 强制 published_at_ms + 3_600_000 (UTC 01:00 后可见)
    is_backfilled             UInt8 DEFAULT 0,
    source                    LowCardinality(String)
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (index_name, published_at_ms)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 1095 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 7. 用户操作与人工干预审计日志（覆盖登录/开户/充提/订阅/调参/策略开关/手动干预全量落盘）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.user_operation_logs
(
    event_id              UUID,
    user_id               String,
    copy_account_address  String DEFAULT '',
    subscription_id       String DEFAULT '',
    network               LowCardinality(String) DEFAULT 'mainnet',
    operation_type        LowCardinality(String),    -- user_login|create_account|deposit|withdraw|select_koi|subscribe_koi|unsubscribe_koi|pause_sub|resume_sub|update_risk_params|toggle_strategy|manual_close|manual_reduce|decouple_coin|approve_proposal|reject_proposal|switch_skill_version
    target_entity_type    LowCardinality(String),    -- user|account|transfer|koi|subscription|position|strategy|skill|ruleset|proposal
    target_entity_id      String,
    before_state_json     String DEFAULT '{}',
    after_state_json      String DEFAULT '{}',
    context_json          String DEFAULT '{}',
    actor_source          LowCardinality(String) DEFAULT 'web_panel', -- web_panel|api|system_circuit_breaker
    event_time_ms         Int64,
    ingested_at_ms        Int64
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(event_time_ms, 1000), 'UTC'))
ORDER BY (user_id, event_time_ms, event_id)
TTL toDateTime(intDiv(event_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 8a. 不可变模型决策主表（MergeTree：每笔决策只写 1 次，完整保留对话输入/问题/原始报文/裁决）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.model_decisions
(
    decision_id               String,                -- 唯一主键（UUID）
    signal_id                 String,
    user_id                   String DEFAULT '',     -- 触发本次决策关联用户 ID（离线回测可为空串）
    subscription_id           String DEFAULT '',     -- 触发本次决策关联跟单订阅 ID（离线回测可为空串）
    network                   LowCardinality(String) DEFAULT 'mainnet',
    mode                      LowCardinality(String), -- 'live'|'shadow'|'backtest_train'|'backtest_val'|'backtest_holdout'
    experiment_round_id       String DEFAULT '',     -- 关联 PG research.experiment_rounds.id，实盘为空
    as_of_ms                  Int64,                 -- 严格决策时刻 t
    trader_address            String,
    coin                      LowCardinality(String),
    asset_class               LowCardinality(String), -- 'major'|'altcoin'|'HIP-3'
    side                      LowCardinality(String), -- 'buy'|'sell'
    signal_action             LowCardinality(String), -- 'open'|'add'
    risk_preference           LowCardinality(String), -- 'conservative'|'balanced'|'aggressive'

    -- Prompt Assembler、问题清单与 Skill 血缘
    model_name                LowCardinality(String) DEFAULT 'gemini-decision-2',
    assembler_version         LowCardinality(String),
    questions_schema_version  LowCardinality(String),
    matched_skill_ids         Array(LowCardinality(String)),
    skill_versions            Array(LowCardinality(String)),
    prompt_hash               String,                -- sha256(assembled_prompt_input)，兼作 Phase 4 幂等缓存键
    features_v2_json          String,                -- 完整 DecisionFeaturesV2 匿名快照
    assembled_prompt_input    String,                -- 100% 匿名化的实际输入文本
    questions_json            String DEFAULT '[]',   -- 发给决策模型的完整问题列表 JSON

    -- 模型原始返回、解析答复与最终裁决（方案 A 零破坏：final_action 严格为 follow|reduce|skip，无 'boost'）
    model_status              LowCardinality(String), -- 'ok'|'no_api_key'|'error'|'parse_error'|'hang_guard'
    latency_ms                Float64,
    raw_response_json         String DEFAULT '',     -- 模型原始返回报文 JSON（完整对话留痕）
    raw_answers_json          String,                -- 解析后的结构化答复 JSON（含 probabilities/noul/score/choice）
    error_message             String DEFAULT '',     -- 调用异常/解析失败时的错误明细
    follow_probability        Nullable(Float64),
    risk_score_1_to_5         Nullable(UInt8),
    raw_expected_multiplier   Nullable(Float64),
    final_action              LowCardinality(String), -- 严格锁定 'follow'|'reduce'|'skip'
    final_size_multiplier     Float64,               -- 高确信放大为 1.25（此时 final_action='follow', is_boosted=1）
    is_boosted                UInt8 DEFAULT 0,       -- 1 表示 final_size_multiplier > 1.0
    decision_basis            LowCardinality(String), -- 'hard_veto'|'model_unavailable'|'model_below_threshold'|'model'|'model_conviction_boost'
    hard_veto_reasons         Array(String),
    created_at_ms             Int64,

    CONSTRAINT chk_model_decisions_final_action CHECK final_action IN ('follow', 'reduce', 'skip')
)
ENGINE = MergeTree
PARTITION BY (mode, toYYYYMM(toDateTime(intDiv(as_of_ms, 1000), 'UTC')))
ORDER BY (mode, experiment_round_id, as_of_ms, decision_id)
TTL toDateTime(intDiv(as_of_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 幂等增量升级已存在的 echelonfi.model_decisions（补齐完整模型对话记录字段）
ALTER TABLE echelonfi.model_decisions
    ADD COLUMN IF NOT EXISTS user_id String DEFAULT '',
    ADD COLUMN IF NOT EXISTS subscription_id String DEFAULT '',
    ADD COLUMN IF NOT EXISTS questions_json String DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS raw_response_json String DEFAULT '',
    ADD COLUMN IF NOT EXISTS error_message String DEFAULT '';

-- ----------------------------------------------------------------------------
-- 8b. 轻量事后归因标签表（ReplacingMergeTree：离线单队列串行合并回填，决策链路严禁读取！）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.model_decision_outcomes
(
    decision_id                     String,
    mode                            LowCardinality(String),
    experiment_round_id             String DEFAULT '',
    as_of_ms                        Int64,
    attribution_status              LowCardinality(String) DEFAULT 'pending', -- pending|partial_1h|partial_4h|complete_24h|closed
    entry_ref_px                    Decimal(28, 10) DEFAULT 0,                -- 含延迟模拟/实际成交基准价
    fwd_ret_1h                      Nullable(Float64),                        -- 同方向 1h 净收益率
    fwd_ret_4h                      Nullable(Float64),                        -- 同方向 4h 净收益率
    fwd_ret_24h                     Nullable(Float64),                        -- 同方向 24h 净收益率
    mfe_24h                         Nullable(Float64),                        -- 24h 最大有利偏移
    mae_24h                         Nullable(Float64),                        -- 24h 最大不利偏移
    roundtrip_id                    String DEFAULT '',
    roundtrip_hold_sec              Nullable(Int64),
    realized_roundtrip_net_pnl_usdc Nullable(Float64),
    realized_roundtrip_r_multiple   Nullable(Float64),
    blind_pnl_usdc                  Nullable(Float64),                        -- 盲跟 (1.0x) 同成本净盈亏
    model_pnl_usdc                  Nullable(Float64),                        -- 模型介入后按 final_size_multiplier 净盈亏
    alpha_pnl_usdc                  Nullable(Float64),                        -- model_pnl_usdc - blind_pnl_usdc
    attribution_label               LowCardinality(String) DEFAULT 'pending', -- pending|true_positive_follow|size_boost_win|size_boost_loss|true_negative_block|size_cut_saved|false_negative_missed_winner|size_cut_missed|false_positive_bad_follow|neutral
    attributed_at_ms                Nullable(Int64),
    updated_at_ms                   Int64                                     -- ReplacingMergeTree 版本列（单队列全列合并写入防 Lost Update）
)
ENGINE = ReplacingMergeTree(updated_at_ms)
PARTITION BY (mode, toYYYYMM(toDateTime(intDiv(as_of_ms, 1000), 'UTC')))
ORDER BY (mode, experiment_round_id, as_of_ms, decision_id)
TTL toDateTime(intDiv(as_of_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 8c. 自动 argMax 去重合并分析视图（按 (mode, experiment_round_id, decision_id) 关联支持分区裁剪）
-- ----------------------------------------------------------------------------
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
    coalesce(nullIf(o.latest_updated_at_ms, 0), d.created_at_ms) AS updated_at_ms
FROM echelonfi.model_decisions AS d
LEFT JOIN (
    SELECT
        m.mode AS mode,
        m.experiment_round_id AS experiment_round_id,
        m.decision_id AS decision_id,
        argMax(m.attribution_status, m.updated_at_ms) AS attribution_status,
        argMax(m.entry_ref_px, m.updated_at_ms) AS entry_ref_px,
        argMax(m.fwd_ret_1h, m.updated_at_ms) AS fwd_ret_1h,
        argMax(m.fwd_ret_4h, m.updated_at_ms) AS fwd_ret_4h,
        argMax(m.fwd_ret_24h, m.updated_at_ms) AS fwd_ret_24h,
        argMax(m.mfe_24h, m.updated_at_ms) AS mfe_24h,
        argMax(m.mae_24h, m.updated_at_ms) AS mae_24h,
        argMax(m.roundtrip_id, m.updated_at_ms) AS roundtrip_id,
        argMax(m.roundtrip_hold_sec, m.updated_at_ms) AS roundtrip_hold_sec,
        argMax(m.realized_roundtrip_net_pnl_usdc, m.updated_at_ms) AS realized_roundtrip_net_pnl_usdc,
        argMax(m.realized_roundtrip_r_multiple, m.updated_at_ms) AS realized_roundtrip_r_multiple,
        argMax(m.blind_pnl_usdc, m.updated_at_ms) AS blind_pnl_usdc,
        argMax(m.model_pnl_usdc, m.updated_at_ms) AS model_pnl_usdc,
        argMax(m.alpha_pnl_usdc, m.updated_at_ms) AS alpha_pnl_usdc,
        argMax(m.attribution_label, m.updated_at_ms) AS attribution_label,
        argMax(m.attributed_at_ms, m.updated_at_ms) AS attributed_at_ms,
        max(m.updated_at_ms) AS latest_updated_at_ms
    FROM echelonfi.model_decision_outcomes AS m
    GROUP BY m.mode, m.experiment_round_id, m.decision_id
) AS o
    ON d.mode = o.mode
   AND d.experiment_round_id = o.experiment_round_id
   AND d.decision_id = o.decision_id;

-- ----------------------------------------------------------------------------
-- 9. 最小权限隔离：只读研究账号仅可查询 echelonfi.*（含 DEFINER 脱敏视图），
--    显式撤销 echelonfi_raw.* 一切权限，物理阻断原文/标题/URL 访问。
--    说明：本地开发默认口令同 infra/docker-compose.yml（CH_RO_PASSWORD:-echelonfi_ro_dev）；
--    生产环境请通过环境变量 CH_RO_PASSWORD 经 scripts/apply-migrations-v2.ts 注入覆盖。
-- ----------------------------------------------------------------------------
CREATE USER IF NOT EXISTS echelon_research_ro
    IDENTIFIED WITH plaintext_password BY 'echelonfi_ro_dev';

GRANT SELECT ON echelonfi.* TO echelon_research_ro;
REVOKE ALL ON echelonfi_raw.* FROM echelon_research_ro;
