-- +goose Up
-- collector schema：分片租约、统一采集水位、全量合约宇宙与情报源/分类/别名注册表
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS collector.shard_leases (
    shard_id         TEXT PRIMARY KEY,
    service_name     TEXT NOT NULL CHECK (service_name IN ('trade_collector', 'whale_ingest')),
    shard_index      INTEGER NOT NULL CHECK (shard_index >= 0 AND shard_index < 64),
    shard_count      INTEGER NOT NULL CHECK (shard_count BETWEEN 1 AND 64),
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    owner            TEXT,
    draining_owner   TEXT,
    standby_owner    TEXT,
    fence_token      BIGINT NOT NULL DEFAULT 0,
    handover_at      TIMESTAMPTZ,
    lease_expires_at TIMESTAMPTZ,
    assigned_coins   INTEGER NOT NULL DEFAULT 0,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS collector.sync_watermarks (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_type                TEXT NOT NULL CHECK (task_type IN (
                               'whale_signal_ingest',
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
    scope_key                TEXT NOT NULL,
    last_synced_time_ms      BIGINT,
    earliest_covered_time_ms BIGINT,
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

CREATE TABLE IF NOT EXISTS collector.slice_universe_coins (
    network           TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    coin              TEXT NOT NULL,
    tier              TEXT NOT NULL CHECK (tier IN (
                        'core_anchor', 'dynamic_top30', 'full_perp_native',
                        'full_perp_hip3', 'whale_position_pinned', 'candidate_backfill_pinned'
                      )),
    asset_class       TEXT NOT NULL CHECK (asset_class IN ('major', 'altcoin', 'HIP-3')),
    dex               TEXT NOT NULL DEFAULT '',
    market_type       TEXT NOT NULL CHECK (market_type IN ('perp', 'hip3_perp')) DEFAULT 'perp',
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    is_delisted       BOOLEAN NOT NULL DEFAULT FALSE,
    day_ntl_vlm_usd   NUMERIC(28, 10) NOT NULL DEFAULT 0,
    open_interest_usd NUMERIC(28, 10) NOT NULL DEFAULT 0,
    max_leverage      INTEGER DEFAULT 10,
    sz_decimals       INTEGER,
    added_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, coin)
);

CREATE TABLE IF NOT EXISTS collector.intel_source_registry (
    source_key           TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    source_category      TEXT NOT NULL CHECK (source_category IN (
                           'global_media', 'zh_flash', 'exchange_announcement', 'macro_index'
                         )),
    lang                 TEXT NOT NULL CHECK (lang IN ('en', 'zh', 'multi')) DEFAULT 'en',
    source_url           TEXT NOT NULL,
    poll_interval_sec    INTEGER NOT NULL CHECK (poll_interval_sec >= 30) DEFAULT 300,
    pub_lag_ms           BIGINT NOT NULL DEFAULT 300000,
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

-- 注：binance_cms 的外部 API 地址含路径段，由 ops.runtime_configs 动态下发，避免在迁移中硬编码
INSERT INTO collector.intel_source_registry (
    source_key, name, source_category, lang, source_url, poll_interval_sec, pub_lag_ms, enabled
) VALUES
    ('coindesk_rss',      'CoinDesk RSS',                'global_media',          'en', 'https://www.coindesk.com/arc/outboundfeeds/rss/', 300, 300000, TRUE),
    ('cointelegraph_rss', 'Cointelegraph RSS',           'global_media',          'en', 'https://cointelegraph.com/rss',                   300, 300000, TRUE),
    ('theblock_rss',      'The Block RSS',               'global_media',          'en', 'https://www.theblock.co/rss.xml',                 300, 300000, TRUE),
    ('decrypt_rss',       'Decrypt RSS',                 'global_media',          'en', 'https://decrypt.co/feed',                         300, 300000, TRUE),
    ('blockworks_rss',    'Blockworks RSS',              'global_media',          'en', 'https://blockworks.co/feed',                      300, 300000, TRUE),
    ('dlnews_rss',        'DL News RSS',                 'global_media',          'en', 'https://www.dlnews.com/arc/outboundfeeds/rss/',   300, 300000, TRUE),
    ('odaily_rss',        'Odaily RSS',                  'zh_flash',              'zh', 'https://rss.odaily.news/rss/newsflash',           180, 300000, TRUE),
    ('panews_rss',        'PANews RSS',                  'zh_flash',              'zh', 'https://www.panewslab.com/rss.xml',               180, 300000, TRUE),
    ('wublock_rss',       'WuBlockchain Substack RSS',   'zh_flash',              'zh', 'https://wublock.substack.com/feed',               180, 300000, TRUE),
    ('binance_cms',       'Binance CMS Announcements',   'exchange_announcement', 'en', '',                                                300, 300000, FALSE),
    ('alternative_fng',   'Alternative.me Fear & Greed', 'macro_index',           'en', 'https://api.alternative.me/fng/?format=json',     900, 3600000, TRUE)
ON CONFLICT (source_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS collector.intel_category_taxonomy (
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
    risk_weight          NUMERIC(10, 4) NOT NULL DEFAULT 1.0000,
    default_severity     INTEGER NOT NULL CHECK (default_severity BETWEEN 0 AND 4) DEFAULT 1,
    is_active            BOOLEAN NOT NULL DEFAULT TRUE,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO collector.intel_category_taxonomy (
    event_category, name_zh, name_en, description, default_impact_scope, default_pub_lag_ms, risk_weight, default_severity
) VALUES
    ('macro_rate_cpi',            '宏观利率与通胀',       'Macro Rate & CPI',           'FOMC/利率决议/CPI/非农/关税与衰退等宏观冲击',   'market_wide',           300000, 1.3000, 2),
    ('regulatory_enforcement',    '监管执法与制裁',       'Regulatory Enforcement',     'SEC/CFTC 起诉、国家级禁令、制裁冻结与合规调查', 'market_wide',           300000, 1.4000, 3),
    ('exchange_or_protocol_hack', '交易所与协议安全事件', 'Exchange or Protocol Hack',  '黑客攻击、漏洞被盗、暂停提现与平台资不抵债',     'market_wide',           300000, 1.5000, 3),
    ('stablecoin_depeg',          '稳定币脱锚危机',       'Stablecoin Depeg',           'USDT/USDC 等主流稳定币锚定偏离与储备审计危机',  'market_wide',           300000, 1.6000, 3),
    ('liquidation_cascade',       '连环清算与插针暴跌',   'Liquidation Cascade',        '全网大规模爆仓、连环清算与极端流动性踩踏',       'market_wide',           300000, 1.2000, 2),
    ('etf_or_institutional_flow', 'ETF 与机构资金流',     'ETF & Institutional Flow',   '现货 ETF 净流入/流出与大型机构财库增减持动态',  'major_only',            300000, 0.9000, 1),
    ('market_structure_other',    '上下架与市场结构',     'Market Structure & Listing', '交易所上下架、永续上线、大额解锁与主网升级',     'single_asset_isolated', 300000, 0.8000, 1),
    ('none',                      '常规行业资讯',         'General News (None)',        '未命中风险分类规则的常规快讯与观点专栏',         'market_wide',           300000, 0.0000, 0)
ON CONFLICT (event_category) DO NOTHING;

CREATE TABLE IF NOT EXISTS collector.intel_asset_aliases (
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    alias_normalized TEXT NOT NULL,
    alias_raw        TEXT NOT NULL,
    asset_symbol     TEXT NOT NULL,
    asset_class      TEXT NOT NULL CHECK (asset_class IN ('major', 'altcoin', 'HIP-3', 'market_wide')) DEFAULT 'altcoin',
    lang             TEXT NOT NULL CHECK (lang IN ('en', 'zh', 'ticker')) DEFAULT 'en',
    match_mode       TEXT NOT NULL CHECK (match_mode IN ('word_boundary', 'substring', 'exact')) DEFAULT 'word_boundary',
    priority         INTEGER NOT NULL DEFAULT 100,
    source           TEXT NOT NULL DEFAULT 'seed',
    is_active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, alias_normalized, asset_symbol)
);

INSERT INTO collector.intel_asset_aliases (
    network, alias_normalized, alias_raw, asset_symbol, asset_class, lang, match_mode, priority, source
) VALUES
    ('mainnet', 'bitcoin',       'Bitcoin',       'BTC',          'major',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '比特币',        '比特币',        'BTC',          'major',   'zh', 'substring',     10, 'seed'),
    ('mainnet', '大饼',          '大饼',          'BTC',          'major',   'zh', 'substring',     20, 'seed'),
    ('mainnet', 'ethereum',      'Ethereum',      'ETH',          'major',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'ether',         'Ether',         'ETH',          'major',   'en', 'word_boundary', 20, 'seed'),
    ('mainnet', '以太坊',        '以太坊',        'ETH',          'major',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'solana',        'Solana',        'SOL',          'major',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '索拉纳',        '索拉纳',        'SOL',          'major',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'hyperliquid',   'Hyperliquid',   'HYPE',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'ripple',        'Ripple',        'XRP',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '瑞波',          '瑞波',          'XRP',          'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'dogecoin',      'Dogecoin',      'DOGE',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '狗狗币',        '狗狗币',        'DOGE',         'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'binance coin',  'Binance Coin',  'BNB',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '币安币',        '币安币',        'BNB',          'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'cardano',       'Cardano',       'ADA',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'litecoin',      'Litecoin',      'LTC',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '莱特币',        '莱特币',        'LTC',          'altcoin', 'zh', 'substring',     10, 'seed'),
    ('mainnet', 'avalanche',     'Avalanche',     'AVAX',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'chainlink',     'Chainlink',     'LINK',         'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'uniswap',       'Uniswap',       'UNI',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'arbitrum',      'Arbitrum',      'ARB',          'altcoin', 'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'pepe',          'PEPE',          'kPEPE',        'altcoin', 'en', 'word_boundary', 15, 'seed'),
    ('mainnet', 'nvidia',        'Nvidia',        'xyz:NVDA',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '英伟达',        '英伟达',        'xyz:NVDA',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'tesla',         'Tesla',         'xyz:TSLA',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '特斯拉',        '特斯拉',        'xyz:TSLA',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'apple',         'Apple',         'xyz:AAPL',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '苹果公司',      '苹果公司',      'xyz:AAPL',     'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'google',        'Google',        'xyz:GOOGL',    'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '谷歌',          '谷歌',          'xyz:GOOGL',    'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'microsoft',     'Microsoft',     'xyz:MSFT',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '微软',          '微软',          'xyz:MSFT',     'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'amazon',        'Amazon',        'xyz:AMZN',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '亚马逊',        '亚马逊',        'xyz:AMZN',     'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'microstrategy', 'MicroStrategy', 'xyz:MSTR',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', 'strategy',      'Strategy',      'xyz:MSTR',     'HIP-3',   'en', 'word_boundary', 30, 'seed'),
    ('mainnet', 'coinbase',      'Coinbase',      'xyz:COIN',     'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', 'gold',          'Gold',          'xyz:GOLD',     'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '黄金',          '黄金',          'xyz:GOLD',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', '现货黄金',      '现货黄金',      'xyz:GOLD',     'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'silver',        'Silver',        'xyz:SILVER',   'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '白银',          '白银',          'xyz:SILVER',   'HIP-3',   'zh', 'substring',     15, 'seed'),
    ('mainnet', 'brent oil',     'Brent Oil',     'xyz:BRENTOIL', 'HIP-3',   'en', 'word_boundary', 10, 'seed'),
    ('mainnet', '布伦特原油',    '布伦特原油',    'xyz:BRENTOIL', 'HIP-3',   'zh', 'substring',     10, 'seed'),
    ('mainnet', 'crude oil',     'Crude Oil',     'xyz:CL',       'HIP-3',   'en', 'word_boundary', 15, 'seed'),
    ('mainnet', '原油',          '原油',          'xyz:CL',       'HIP-3',   'zh', 'substring',     20, 'seed')
ON CONFLICT (network, alias_normalized, asset_symbol) DO NOTHING;

-- +goose Down
DROP TABLE IF EXISTS collector.intel_asset_aliases;
DROP TABLE IF EXISTS collector.intel_category_taxonomy;
DROP TABLE IF EXISTS collector.intel_source_registry;
DROP TABLE IF EXISTS collector.slice_universe_coins;
DROP TABLE IF EXISTS collector.sync_watermarks;
DROP TABLE IF EXISTS collector.shard_leases;
