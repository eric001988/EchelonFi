-- ============================================================================
-- EchelonFi 0.0.2 PostgreSQL 增量幂等迁移脚本 (002_data_center_and_research.sql)
-- 兼容 PostgreSQL 18.3；严格零破坏已有 account.* / engine.* / radar.whales / decision.decisions
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. data_center schema（数据中心同步编排与切片配置）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS data_center;

CREATE TABLE IF NOT EXISTS data_center.sync_watermarks (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_type                 TEXT NOT NULL CHECK (task_type IN (
                                'hl_candles',
                                'hl_funding',
                                'hl_trader_fills',
                                'hl_trader_ledger',
                                'hl_trader_funding',
                                'hl_position_snapshots',
                                'hl_trades_discovery',
                                'intel_rss',
                                'intel_binance_cms',
                                'intel_macro_indices'
                              )),
    network                   TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    scope_key                 TEXT NOT NULL,            -- 例如 'BTC:15m' | '0xabc...' | 'coindesk_rss'
    last_synced_time_ms       BIGINT,                   -- 已同步到的最新事件时间戳
    earliest_covered_time_ms  BIGINT,                   -- 已知最早覆盖起点（直接供 PIT 计算 whaleDataStartMs）
    last_cursor               TEXT,                     -- 可选分页游标
    status                    TEXT NOT NULL CHECK (status IN ('idle', 'running', 'ok', 'degraded', 'rate_limited', 'failed')) DEFAULT 'idle',
    consecutive_failures      INTEGER NOT NULL DEFAULT 0,
    records_synced_total      BIGINT NOT NULL DEFAULT 0,
    last_run_started_at       TIMESTAMPTZ,
    last_run_finished_at      TIMESTAMPTZ,
    last_error                TEXT,
    meta_json                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (task_type, network, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_sync_watermarks_task_status
    ON data_center.sync_watermarks (task_type, network, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS data_center.slice_universe_coins (
    network            TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    coin               TEXT NOT NULL,
    tier               TEXT NOT NULL CHECK (tier IN (
                         'core_anchor',
                         'dynamic_top30',
                         'full_perp_native',
                         'full_perp_hip3',
                         'whale_position_pinned',
                         'candidate_backfill_pinned'
                       )),
    asset_class        TEXT NOT NULL CHECK (asset_class IN ('major', 'altcoin', 'HIP-3')),
    dex                TEXT NOT NULL DEFAULT '',        -- 原生永续为空串，HIP-3 为 dex 前缀（如 'xyz' / 'flx' / 'hyna'）
    market_type        TEXT NOT NULL DEFAULT 'perp',    -- 推荐值 'perp' | 'hip3_perp'
    is_active          BOOLEAN NOT NULL DEFAULT TRUE,
    is_delisted        BOOLEAN NOT NULL DEFAULT FALSE,  -- 追踪上游 metaAndAssetCtxs.isDelisted 上下架状态
    day_ntl_vlm_usd    NUMERIC(24, 2) NOT NULL DEFAULT 0,
    open_interest_usd  NUMERIC(24, 2) NOT NULL DEFAULT 0,
    day_ntl_vlm        DOUBLE PRECISION,                -- 浮点口径 24h 名义成交额（与全量宇宙发现同步）
    open_interest      DOUBLE PRECISION,                -- 浮点口径未平仓合约量
    max_leverage       INTEGER DEFAULT 10,
    sz_decimals        INTEGER,                         -- HL 合约下单精度小数位
    added_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, coin)
);

-- 幂等增量升级已存在的 data_center.slice_universe_coins（支持全量原生 + HIP-3 动态宇宙与上下架追踪）
ALTER TABLE data_center.slice_universe_coins
    ADD COLUMN IF NOT EXISTS dex TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS market_type TEXT NOT NULL DEFAULT 'perp',
    ADD COLUMN IF NOT EXISTS is_delisted BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS max_leverage INTEGER DEFAULT 10,
    ADD COLUMN IF NOT EXISTS sz_decimals INTEGER,
    ADD COLUMN IF NOT EXISTS day_ntl_vlm DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS open_interest DOUBLE PRECISION;

ALTER TABLE data_center.slice_universe_coins
    ALTER COLUMN max_leverage DROP NOT NULL;

DO $$
DECLARE
    v_constraint_def TEXT;
BEGIN
    SELECT pg_get_constraintdef(oid)
    INTO v_constraint_def
    FROM pg_constraint
    WHERE conname = 'slice_universe_coins_tier_check'
      AND conrelid = 'data_center.slice_universe_coins'::regclass;

    IF v_constraint_def IS NULL THEN
        ALTER TABLE data_center.slice_universe_coins ADD CONSTRAINT slice_universe_coins_tier_check
            CHECK (tier IN (
                'core_anchor',
                'dynamic_top30',
                'full_perp_native',
                'full_perp_hip3',
                'whale_position_pinned',
                'candidate_backfill_pinned'
            ));
    ELSIF position('full_perp_native' IN v_constraint_def) = 0
       OR position('full_perp_hip3' IN v_constraint_def) = 0 THEN
        ALTER TABLE data_center.slice_universe_coins DROP CONSTRAINT slice_universe_coins_tier_check;
        ALTER TABLE data_center.slice_universe_coins ADD CONSTRAINT slice_universe_coins_tier_check
            CHECK (tier IN (
                'core_anchor',
                'dynamic_top30',
                'full_perp_native',
                'full_perp_hip3',
                'whale_position_pinned',
                'candidate_backfill_pinned'
            ));
    END IF;
END $$;

-- 幂等补齐存量行的 dex / market_type / day_ntl_vlm / open_interest（不覆盖已写入值）
UPDATE data_center.slice_universe_coins
SET dex = split_part(coin, ':', 1),
    market_type = 'hip3_perp'
WHERE position(':' IN coin) > 0
  AND dex = '';

UPDATE data_center.slice_universe_coins
SET day_ntl_vlm = day_ntl_vlm_usd::double precision
WHERE day_ntl_vlm IS NULL;

UPDATE data_center.slice_universe_coins
SET open_interest = open_interest_usd::double precision
WHERE open_interest IS NULL;

CREATE INDEX IF NOT EXISTS idx_slice_universe_active
    ON data_center.slice_universe_coins (network, is_active, tier);
CREATE INDEX IF NOT EXISTS idx_slice_universe_market_active
    ON data_center.slice_universe_coins (network, is_delisted, is_active, market_type, dex);

-- ----------------------------------------------------------------------------
-- 1b. 情报采集微服务注册与分类/资产映射表（支撑 intel-service 4104 独立常驻与高速分类检索）
-- ----------------------------------------------------------------------------

-- 情报源注册与运行健康状态表
CREATE TABLE IF NOT EXISTS data_center.intel_source_registry (
    source_key           TEXT PRIMARY KEY,               -- 例如 'coindesk_rss' | 'odaily_rss' | 'binance_cms' | 'alternative_fng'
    name                 TEXT NOT NULL,
    source_category      TEXT NOT NULL CHECK (source_category IN (
                           'global_media', 'zh_flash', 'exchange_announcement', 'macro_index'
                         )),
    lang                 TEXT NOT NULL CHECK (lang IN ('en', 'zh', 'multi')) DEFAULT 'en',
    source_url           TEXT NOT NULL,
    poll_interval_sec    INTEGER NOT NULL CHECK (poll_interval_sec >= 30) DEFAULT 300,
    pub_lag_ms           BIGINT NOT NULL DEFAULT 300000, -- 保守发布滞后缓冲（RSS/公告 300_000, F&G 3_600_000）
    enabled              BOOLEAN NOT NULL DEFAULT TRUE,
    last_success_at      TIMESTAMPTZ,
    last_error_at        TIMESTAMPTZ,
    last_error           TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    total_items_synced   BIGINT NOT NULL DEFAULT 0,
    meta_json            JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_intel_source_registry_cat_enabled
    ON data_center.intel_source_registry (source_category, enabled);

-- 幂等预置 11 个实测可用免 Key 情报源
INSERT INTO data_center.intel_source_registry (
    source_key, name, source_category, lang, source_url, poll_interval_sec, pub_lag_ms, enabled
) VALUES
    ('coindesk_rss',      'CoinDesk RSS',              'global_media',          'en', 'https://www.coindesk.com/arc/outboundfeeds/rss/', 300, 300000, TRUE),
    ('cointelegraph_rss', 'Cointelegraph RSS',         'global_media',          'en', 'https://cointelegraph.com/rss',                   300, 300000, TRUE),
    ('theblock_rss',      'The Block RSS',             'global_media',          'en', 'https://www.theblock.co/rss.xml',                 300, 300000, TRUE),
    ('decrypt_rss',       'Decrypt RSS',               'global_media',          'en', 'https://decrypt.co/feed',                         300, 300000, TRUE),
    ('blockworks_rss',    'Blockworks RSS',            'global_media',          'en', 'https://blockworks.co/feed',                      300, 300000, TRUE),
    ('dlnews_rss',        'DL News RSS',               'global_media',          'en', 'https://www.dlnews.com/arc/outboundfeeds/rss/',   300, 300000, TRUE),
    ('odaily_rss',        'Odaily RSS',                'zh_flash',              'zh', 'https://rss.odaily.news/rss/newsflash',           180, 300000, TRUE),
    ('panews_rss',        'PANews RSS',                'zh_flash',              'zh', 'https://www.panewslab.com/rss.xml',               180, 300000, TRUE),
    ('wublock_rss',       'WuBlockchain Substack RSS', 'zh_flash',              'zh', 'https://wublock.substack.com/feed',               180, 300000, TRUE),
    ('binance_cms',       'Binance CMS Announcements', 'exchange_announcement', 'en', 'https://www.binance.com/bapi/composite/v1/public/cms/article/list/query', 300, 300000, TRUE),
    ('alternative_fng',   'Alternative.me Fear & Greed', 'macro_index',         'en', 'https://api.alternative.me/fng/?format=json',     900, 3600000, TRUE)
ON CONFLICT (source_key) DO NOTHING;

-- 8 大情报分类元数据表（带幂等默认种子）
CREATE TABLE IF NOT EXISTS data_center.intel_category_taxonomy (
    event_category       TEXT PRIMARY KEY CHECK (event_category IN (
                           'macro_rate_cpi',
                           'regulatory_enforcement',
                           'exchange_or_protocol_hack',
                           'stablecoin_depeg',
                           'liquidation_cascade',
                           'etf_or_institutional_flow',
                           'market_structure_other',
                           'none'
                         )),
    name_zh              TEXT NOT NULL,
    name_en              TEXT NOT NULL,
    description          TEXT NOT NULL DEFAULT '',
    default_impact_scope TEXT NOT NULL CHECK (default_impact_scope IN (
                           'market_wide', 'major_only', 'altcoin_sector', 'single_asset_isolated'
                         )),
    default_pub_lag_ms   BIGINT NOT NULL DEFAULT 300000,
    risk_weight          DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    default_severity     INTEGER NOT NULL CHECK (default_severity BETWEEN 0 AND 4) DEFAULT 1,
    is_active            BOOLEAN NOT NULL DEFAULT TRUE,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO data_center.intel_category_taxonomy (
    event_category, name_zh, name_en, description, default_impact_scope, default_pub_lag_ms, risk_weight, default_severity
) VALUES
    ('macro_rate_cpi',            '宏观利率与通胀',     'Macro Rate & CPI',           'FOMC/利率决议/CPI/非农/关税与衰退等宏观冲击',   'market_wide',           300000, 1.3, 2),
    ('regulatory_enforcement',    '监管执法与制裁',     'Regulatory Enforcement',     'SEC/CFTC 起诉、国家级禁令、制裁冻结与合规调查', 'market_wide',           300000, 1.4, 3),
    ('exchange_or_protocol_hack', '交易所与协议安全事件', 'Exchange or Protocol Hack',  '黑客攻击、漏洞被盗、暂停提现与平台资不抵债',     'market_wide',           300000, 1.5, 3),
    ('stablecoin_depeg',          '稳定币脱锚危机',     'Stablecoin Depeg',           'USDT/USDC 等主流稳定币锚定偏离与储备审计危机',  'market_wide',           300000, 1.6, 3),
    ('liquidation_cascade',       '连环清算与插针暴跌', 'Liquidation Cascade',        '全网大规模爆仓、连环清算与极端流动性踩踏',       'market_wide',           300000, 1.2, 2),
    ('etf_or_institutional_flow', 'ETF 与机构资金流',   'ETF & Institutional Flow',   '现货 ETF 净流入/流出与大型机构财库增减持动态',  'major_only',            300000, 0.9, 1),
    ('market_structure_other',    '上下架与市场结构',   'Market Structure & Listing', '交易所上下架、永续上线、大额解锁与主网升级',     'single_asset_isolated', 300000, 0.8, 1),
    ('none',                      '常规行业资讯',       'General News (None)',        '未命中风险分类规则的常规快讯与观点专栏',         'market_wide',           300000, 0.0, 0)
ON CONFLICT (event_category) DO NOTHING;

-- 资产别名映射表（对接 371+ 永续原生及 HIP-3 标的，支持中英文精准匹配与跨 DEX 1:N 映射）
CREATE TABLE IF NOT EXISTS data_center.intel_asset_aliases (
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    alias_normalized TEXT NOT NULL,                      -- 小写去首尾空白规范化匹配键
    alias_raw        TEXT NOT NULL,                      -- 原始别名展示文本
    asset_symbol     TEXT NOT NULL,                      -- 目标规范资产（保留 HL 原生大小写与 dex: 前缀）
    asset_class      TEXT NOT NULL CHECK (asset_class IN ('major', 'altcoin', 'HIP-3', 'market_wide')) DEFAULT 'altcoin',
    lang             TEXT NOT NULL CHECK (lang IN ('en', 'zh', 'ticker')) DEFAULT 'en',
    match_mode       TEXT NOT NULL CHECK (match_mode IN ('word_boundary', 'substring', 'exact')) DEFAULT 'word_boundary',
    priority         INTEGER NOT NULL DEFAULT 100,       -- 数值越小越优先
    source           TEXT NOT NULL DEFAULT 'seed',       -- 'seed' | 'universe_sync' | 'manual'
    is_active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, alias_normalized, asset_symbol)
);
CREATE INDEX IF NOT EXISTS idx_intel_asset_aliases_symbol
    ON data_center.intel_asset_aliases (network, asset_symbol, is_active);
CREATE INDEX IF NOT EXISTS idx_intel_asset_aliases_active_lookup
    ON data_center.intel_asset_aliases (network, is_active, lang, priority ASC);

-- 幂等预置核心原生加密资产与高频 HIP-3 美股/大宗中英文别名种子（其余 371+ 合约由 intel-service 自动同步补充）
INSERT INTO data_center.intel_asset_aliases (
    network, alias_normalized, alias_raw, asset_symbol, asset_class, lang, match_mode, priority, source
) VALUES
    ('mainnet', 'bitcoin',      'Bitcoin',      'BTC',          'major',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '比特币',       '比特币',       'BTC',          'major',   'zh', 'substring',     10, 'seed'),
    ('mainnet', '大饼',         '大饼',         'BTC',          'major',   'zh', 'substring',     20, 'seed'),
    ('mainnet', 'ethereum',     'Ethereum',     'ETH',          'major',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'ether',        'Ether',        'ETH',          'major',   'en', 'word_boundary', 20, 'seed'),
    ('mainnet', '以太坊',       '以太坊',       'ETH',          'major',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'solana',       'Solana',       'SOL',          'major',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '索拉纳',       '索拉纳',       'SOL',          'major',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'hyperliquid',  'Hyperliquid',  'HYPE',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'ripple',       'Ripple',       'XRP',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '瑞波',         '瑞波',         'XRP',          'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'dogecoin',     'Dogecoin',     'DOGE',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '狗狗币',       '狗狗币',       'DOGE',         'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'binance coin', 'Binance Coin', 'BNB',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '币安币',       '币安币',       'BNB',          'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'cardano',      'Cardano',      'ADA',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'litecoin',     'Litecoin',     'LTC',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '莱特币',       '莱特币',       'LTC',          'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'avalanche',    'Avalanche',    'AVAX',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'chainlink',    'Chainlink',    'LINK',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'uniswap',      'Uniswap',      'UNI',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'arbitrum',     'Arbitrum',     'ARB',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'pepe',         'PEPE',         'kPEPE',        'altcoin', 'en', 'word_boundary', 15, 'seed'),
    ('mainnet', 'nvidia',       'Nvidia',       'xyz:NVDA',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '英伟达',       '英伟达',       'xyz:NVDA',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'tesla',        'Tesla',        'xyz:TSLA',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '特斯拉',       '特斯拉',       'xyz:TSLA',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'apple',        'Apple',        'xyz:AAPL',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '苹果公司',     '苹果公司',     'xyz:AAPL',     'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'google',       'Google',       'xyz:GOOGL',    'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '谷歌',         '谷歌',         'xyz:GOOGL',    'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'microsoft',    'Microsoft',    'xyz:MSFT',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '微软',         '微软',         'xyz:MSFT',     'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'amazon',       'Amazon',       'xyz:AMZN',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '亚马逊',       '亚马逊',       'xyz:AMZN',     'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'microstrategy','MicroStrategy','xyz:MSTR',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'strategy',     'Strategy',     'xyz:MSTR',     'HIP-3',   'en', 'word_boundary', 30, 'seed'),
    ('mainnet', 'coinbase',     'Coinbase',     'xyz:COIN',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', 'gold',         'Gold',         'xyz:GOLD',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '黄金',         '黄金',         'xyz:GOLD',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', '现货黄金',     '现货黄金',     'xyz:GOLD',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'silver',       'Silver',       'xyz:SILVER',   'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '白银',         '白银',         'xyz:SILVER',   'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'brent oil',    'Brent Oil',    'xyz:BRENTOIL', 'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '布伦特原油',   '布伦特原油',   'xyz:BRENTOIL', 'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'crude oil',    'Crude Oil',    'xyz:CL',       'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '原油',         '原油',         'xyz:CL',       'HIP-3',   'zh', 'substring',     20, 'seed')
ON CONFLICT (network, alias_normalized, asset_symbol) DO NOTHING;

-- ============================================================================
-- 2. radar schema 增量扩展（零排行榜候选发现池 + 每日不可变快照 + 版本化规则集）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS radar;

CREATE TABLE IF NOT EXISTS radar.filter_rulesets (
    ruleset_version         TEXT PRIMARY KEY,           -- 如 'koi-v2.0.0'
    name                    TEXT NOT NULL,
    description             TEXT NOT NULL,
    status                  TEXT NOT NULL CHECK (status IN ('draft', 'validation', 'active', 'archived', 'rolled_back')) DEFAULT 'draft',
    pre_filter_config       JSONB NOT NULL DEFAULT '{}'::jsonb,  -- 公开流漏斗阈值（活跃分钟/跨币数/名义额）
    anti_cheat_thresholds   JSONB NOT NULL DEFAULT '{}'::jsonb,  -- 对冲/做市/浮亏/稀疏阈值
    copyability_weights     JSONB NOT NULL DEFAULT '{}'::jsonb,  -- 净期望/留存/回撤/一致性权重
    style_classifier_config JSONB NOT NULL DEFAULT '{}'::jsonb,  -- 风格聚类规则
    oos_validation_summary  JSONB,                               -- Walk-Forward 样本外验证摘要
    parent_version          TEXT REFERENCES radar.filter_rulesets(ruleset_version) ON DELETE SET NULL,
    created_by_round_id     UUID,
    activated_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS radar.trader_candidates (
    network                            TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    address                            TEXT NOT NULL,   -- 小写 EVM 地址
    discovery_source                   TEXT NOT NULL CHECK (discovery_source IN ('trades_slice_funnel', 'manual', 'legacy_migration')) DEFAULT 'trades_slice_funnel',
    first_seen_ms                      BIGINT NOT NULL,
    last_seen_ms                       BIGINT NOT NULL,
    stream_fill_count_24h              INTEGER NOT NULL DEFAULT 0,
    stream_active_minutes_24h          INTEGER NOT NULL DEFAULT 0, -- 24h 去重分钟桶数（防单笔扫簿拆单误杀大户）
    stream_distinct_coins_24h          INTEGER NOT NULL DEFAULT 0, -- 24h 涉及去重币种数（区分多币做市商与单币大户）
    stream_notional_usd_24h            NUMERIC(24, 2) NOT NULL DEFAULT 0,
    stream_max_single_ntl_usd          NUMERIC(24, 2) NOT NULL DEFAULT 0,
    stream_taker_ratio                 DOUBLE PRECISION,
    priority_score                     DOUBLE PRECISION NOT NULL DEFAULT 0,
    backfill_status                    TEXT NOT NULL CHECK (backfill_status IN (
                                         'discovered', 'queued', 'l2_checking', 'l2_pruned', 'l2_passed',
                                         'backfilling', 'backfilled', 'excluded_pre_filter', 'failed'
                                       )) DEFAULT 'discovered',
    backfill_attempts                  INTEGER NOT NULL DEFAULT 0,
    fills_earliest_ms                  BIGINT,
    fills_latest_ms                    BIGINT,
    fills_count_90d                    INTEGER NOT NULL DEFAULT 0,
    fills_truncated                    BOOLEAN NOT NULL DEFAULT FALSE,
    anti_cheat_status                  TEXT NOT NULL CHECK (anti_cheat_status IN (
                                         'pending', 'passed',
                                         'rejected_mm', 'rejected_arb_hedge',
                                         'rejected_floating_loss', 'rejected_lucky_sparse',
                                         'rejected_inactive', 'rejected_price_coverage'
                                       )) DEFAULT 'pending',
    anti_cheat_reasons                 JSONB NOT NULL DEFAULT '[]'::jsonb,
    copyability_score                  DOUBLE PRECISION,
    net_copy_expectancy_15s_raw_bps    DOUBLE PRECISION, -- 不含 Builder Fee 的 15s 净可跟单期望 (bps)
    net_copy_expectancy_15s_all_in_bps DOUBLE PRECISION, -- 含 Builder Fee (5bps/边) 的 15s 净期望（A/S 准入与回测统一硬口径）
    net_copy_expectancy_30s_raw_bps    DOUBLE PRECISION, -- 不含 Builder Fee 的 30s 净可跟单期望 (bps)
    net_copy_expectancy_30s_all_in_bps DOUBLE PRECISION, -- 含 Builder Fee (5bps/边) 的 30s 净期望 (bps)
    style_tag                          TEXT CHECK (style_tag IS NULL OR style_tag IN (
                                         'trend_swing', 'breakout_momentum', 'mean_reversion_swing',
                                         'multi_asset_rotator', 'single_asset_specialist', 'unknown'
                                       )),
    ruleset_version                    TEXT REFERENCES radar.filter_rulesets(ruleset_version) ON DELETE SET NULL,
    metrics_snapshot                   JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_evaluated_at                  TIMESTAMPTZ,
    created_at                         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, address)
);
CREATE INDEX IF NOT EXISTS idx_trader_candidates_queue
    ON radar.trader_candidates (network, backfill_status, priority_score DESC);
CREATE INDEX IF NOT EXISTS idx_trader_candidates_eval
    ON radar.trader_candidates (network, anti_cheat_status, copyability_score DESC NULLS LAST);

-- 每日不可变候选池快照表（自 T+0 起按日冻结历史候选池，用于彻底消除后续回测幸存者偏差）
CREATE TABLE IF NOT EXISTS radar.candidate_pool_daily_snapshots (
    snapshot_date    DATE NOT NULL,
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    address          TEXT NOT NULL,
    first_seen_ms    BIGINT NOT NULL,
    backfill_status  TEXT NOT NULL CHECK (backfill_status IN (
                       'discovered', 'queued', 'l2_checking', 'l2_pruned', 'l2_passed',
                       'backfilling', 'backfilled', 'excluded_pre_filter', 'failed'
                     )),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (snapshot_date, network, address)
);
CREATE INDEX IF NOT EXISTS idx_candidate_pool_daily_snapshots_network_date
    ON radar.candidate_pool_daily_snapshots (network, snapshot_date DESC);

-- 对现有 radar.whales 做向后兼容可选扩展（保留原有 68 条历史记录完整无损）
ALTER TABLE radar.whales
    ADD COLUMN IF NOT EXISTS ruleset_version TEXT,
    ADD COLUMN IF NOT EXISTS copyability_score DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS anti_cheat_status TEXT DEFAULT 'legacy_unchecked';

DO $$
DECLARE
    v_constraint_def TEXT;
BEGIN
    SELECT pg_get_constraintdef(oid)
    INTO v_constraint_def
    FROM pg_constraint
    WHERE conname = 'whales_source_check'
      AND conrelid = 'radar.whales'::regclass;

    IF v_constraint_def IS NULL THEN
        ALTER TABLE radar.whales ADD CONSTRAINT whales_source_check
            CHECK (source IN ('leaderboard', 'realtime_stream', 'trades_slice_funnel', 'manual'));
    ELSIF position('trades_slice_funnel' IN v_constraint_def) = 0 THEN
        ALTER TABLE radar.whales DROP CONSTRAINT whales_source_check;
        ALTER TABLE radar.whales ADD CONSTRAINT whales_source_check
            CHECK (source IN ('leaderboard', 'realtime_stream', 'trades_slice_funnel', 'manual'));
    END IF;
END $$;

-- ============================================================================
-- 3. decision schema 增量扩展（多套决策 Skill / Prompt 模板版本化注册表）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS decision;

CREATE TABLE IF NOT EXISTS decision.prompt_skills (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    skill_id             TEXT NOT NULL,                 -- 如 'trend-resonance' | 'martingale-knife-guard'
    version              TEXT NOT NULL,                 -- 语义版本如 'v1.0.0'
    name                 TEXT NOT NULL,
    category             TEXT NOT NULL CHECK (category IN (
                           'trend', 'regime_filter', 'anti_martingale',
                           'crowding', 'macro_news', 'koi_state', 'portfolio_risk', 'sizing'
                         )),
    status               TEXT NOT NULL CHECK (status IN ('draft', 'validation', 'active', 'archived', 'deprecated')) DEFAULT 'draft',
    priority             INTEGER NOT NULL DEFAULT 100,  -- 路由命中超过 3 个时按 priority ASC 择优截断
    trigger_dsl          JSONB NOT NULL,                -- 纯基于无前视 SkillDecisionFeatures 的确定性触发条件 DSL
    prompt_block_en      TEXT NOT NULL,                 -- 注入给 gemini-decision-2 的高信噪比匿名指令块
    counter_examples_en  TEXT NOT NULL DEFAULT '',      -- 反例警戒线（均匿名化）
    incompatible_skills  TEXT[] NOT NULL DEFAULT '{}',  -- 互斥 skill_id 列表，避免冲突稀释注意力
    max_tokens           INTEGER NOT NULL DEFAULT 180 CHECK (max_tokens BETWEEN 20 AND 500),
    parent_version       TEXT,
    created_by_round_id  UUID,
    change_notes         TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (skill_id, version)
);
CREATE INDEX IF NOT EXISTS idx_prompt_skills_status_priority
    ON decision.prompt_skills (status, priority ASC, skill_id);

-- 同一 skill_id 在任意时刻最多只能有 1 个 active 版本
CREATE UNIQUE INDEX IF NOT EXISTS uq_prompt_skills_one_active
    ON decision.prompt_skills (skill_id)
    WHERE status = 'active';

-- 对现有 decision.decisions 追加可选血缘关联列（保持原有 122 条记录与 action CHECK ('follow','reduce','skip') 零改动！）
ALTER TABLE decision.decisions
    ADD COLUMN IF NOT EXISTS dataset_decision_id TEXT,
    ADD COLUMN IF NOT EXISTS assembler_version TEXT,
    ADD COLUMN IF NOT EXISTS matched_skill_ids TEXT[] DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS decision_basis TEXT DEFAULT 'model';

-- ============================================================================
-- 4. research schema 增量扩展（多轮实验治理 + Holdout 盲测防重复消耗锁）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS research;

CREATE TABLE IF NOT EXISTS research.experiment_rounds (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_code                TEXT NOT NULL UNIQUE,     -- 如 'R001-koi-v2-oos', 'R002-skills-v1-val'
    experiment_type           TEXT NOT NULL CHECK (experiment_type IN (
                                'koi_ruleset_oos',
                                'decision_skills_tuning',
                                'decision_holdout_eval',
                                'end_to_end_replay'
                              )),
    dataset_split             TEXT NOT NULL CHECK (dataset_split IN ('train', 'validation', 'sealed_holdout')),
    holdout_consumed          BOOLEAN NOT NULL DEFAULT FALSE, -- 标记该盲测窗是否已被消耗
    window_start_ms           BIGINT NOT NULL,
    window_end_ms             BIGINT NOT NULL CHECK (window_end_ms > window_start_ms),
    koi_ruleset_version       TEXT REFERENCES radar.filter_rulesets(ruleset_version) ON DELETE SET NULL,
    assembler_version         TEXT,
    questions_schema_version  TEXT,
    active_skill_versions     JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{skill_id, version}, ...]
    sizing_formula_params     JSONB NOT NULL DEFAULT '{}'::jsonb, -- 仓位融合权重与阈值快照（可完全复现）
    hypothesis                TEXT NOT NULL,
    status                    TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'invalidated')) DEFAULT 'pending',
    blind_baseline_metrics    JSONB,                    -- 同期盲跟基线指标
    candidate_metrics         JSONB,                    -- 本轮实验指标
    delta_vs_blind            JSONB,                    -- 相对盲跟 Alpha / 回撤降幅 / Calmar 增益
    error_attribution_summary JSONB,                    -- FN 错杀率 / FP 漏拦率 / 归因分布
    leakage_audit_passed      BOOLEAN NOT NULL DEFAULT FALSE,
    leakage_audit_report      JSONB,                    -- 未来数据扰动不变性审计结果
    wiki_page_path            TEXT,                     -- 对应自动编译的 docs/llm-wiki/experiments/<round_code>.md
    conclusion                TEXT,
    started_at                TIMESTAMPTZ,
    completed_at              TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (dataset_split <> 'sealed_holdout' OR experiment_type IN ('decision_holdout_eval', 'koi_ruleset_oos'))
);
CREATE INDEX IF NOT EXISTS idx_experiment_rounds_type_split
    ON research.experiment_rounds (experiment_type, dataset_split, created_at DESC);

-- 数据库级物理防反复偷看盲测集锁：
-- 同一 (experiment_type, window_start_ms, window_end_ms) 的 sealed_holdout 一旦 holdout_consumed=TRUE，
-- 禁止再次插入已消耗记录（如需再次盲测必须启用全新更晚的时间窗口！）
CREATE UNIQUE INDEX IF NOT EXISTS uq_experiment_rounds_sealed_holdout_once
    ON research.experiment_rounds (experiment_type, window_start_ms, window_end_ms)
    WHERE dataset_split = 'sealed_holdout' AND holdout_consumed = TRUE;

-- 2026-12-21 按需冲突隔离路由：主资金账户直连跟单，仅在同币种持仓冲突时按需写入子账户路由
ALTER TABLE engine.subscriptions
    ADD COLUMN IF NOT EXISTS coin_account_routes JSONB NOT NULL DEFAULT '{}'::jsonb;
