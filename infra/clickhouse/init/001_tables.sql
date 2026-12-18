-- EchelonFi 0.0.1 ClickHouse 初始化脚本
-- 创建数据库、全网实时成交流宽表、行情快照表，以及 AI 研究中心专属只读账号

CREATE DATABASE IF NOT EXISTS echelonfi;

CREATE TABLE IF NOT EXISTS echelonfi.market_fills
(
    tid           UInt64,
    coin          LowCardinality(String),
    side          LowCardinality(String),
    px            Decimal(28, 10),
    sz            Decimal(28, 10),
    buyer         String,
    seller        String,
    fill_time     DateTime64(3, 'UTC'),
    ingested_at   DateTime64(3, 'UTC') DEFAULT now64(3),
    source        LowCardinality(String) DEFAULT 'hl_official_ws',
    network       LowCardinality(String) DEFAULT 'mainnet',
    hash          String DEFAULT ''
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(fill_time)
ORDER BY (coin, fill_time, tid);

CREATE TABLE IF NOT EXISTS echelonfi.market_snapshots
(
    coin              LowCardinality(String),
    network           LowCardinality(String) DEFAULT 'mainnet',
    mark_px           Decimal(28, 10),
    mid_px            Nullable(Decimal(28, 10)),
    funding_rate      Decimal(18, 10),
    open_interest     Decimal(28, 10),
    day_ntl_vlm       Decimal(28, 6),
    volatility_1h     Nullable(Float64),
    hl_cex_spread_bps Nullable(Float64),
    regime            LowCardinality(String) DEFAULT 'unknown',
    snapshot_time     DateTime64(3, 'UTC')
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(snapshot_time)
ORDER BY (coin, snapshot_time);

-- AI 研究中心专属只读账号（仅允许 SELECT，严禁 INSERT/ALTER/DROP/CREATE）
CREATE USER IF NOT EXISTS echelon_research_ro
    IDENTIFIED WITH plaintext_password BY 'echelonfi_ro_dev';

GRANT SELECT ON echelonfi.* TO echelon_research_ro;
