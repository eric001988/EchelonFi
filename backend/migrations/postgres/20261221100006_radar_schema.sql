-- +goose Up
-- radar schema：内容摘要 ruleset_hash 规则集、锦鲤主表、零排行榜候选池与每日不可变快照
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS radar.filter_rulesets (
    ruleset_hash            CHAR(64) PRIMARY KEY,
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

CREATE TABLE IF NOT EXISTS radar.whales (
    address             TEXT PRIMARY KEY CHECK (address = LOWER(address)),
    source              TEXT NOT NULL CHECK (source IN ('leaderboard', 'realtime_stream', 'trades_slice_funnel', 'manual')),
    status              TEXT NOT NULL CHECK (status IN ('candidate', 'whitelisted', 'demoted', 'eliminated')),
    tier                TEXT NOT NULL CHECK (tier IN ('S', 'A', 'B', 'eliminated')),
    style_tag           TEXT,
    score               DOUBLE PRECISION,
    copyability_score   DOUBLE PRECISION,
    anti_cheat_status   TEXT NOT NULL DEFAULT 'pending',
    pnl_90d_usdc        NUMERIC(28, 10),
    win_rate            DOUBLE PRECISION,
    retention_rate_60s  DOUBLE PRECISION,
    max_drawdown        DOUBLE PRECISION,
    avg_leverage        DOUBLE PRECISION,
    ruleset_hash        CHAR(64) REFERENCES radar.filter_rulesets(ruleset_hash) ON DELETE SET NULL,
    demotion_reason     TEXT,
    metrics_snapshot    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS radar.trader_candidates (
    network                            TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    address                            TEXT NOT NULL CHECK (address = LOWER(address)),
    discovery_source                   TEXT NOT NULL CHECK (discovery_source IN ('trades_slice_funnel', 'manual', 'seed_import')) DEFAULT 'trades_slice_funnel',
    first_seen_ms                      BIGINT NOT NULL,
    last_seen_ms                       BIGINT NOT NULL,
    stream_fill_count_24h              INTEGER NOT NULL DEFAULT 0,
    stream_active_minutes_24h          INTEGER NOT NULL DEFAULT 0,
    stream_distinct_coins_24h          INTEGER NOT NULL DEFAULT 0,
    stream_notional_usd_24h            NUMERIC(28, 10) NOT NULL DEFAULT 0,
    stream_max_single_ntl_usd          NUMERIC(28, 10) NOT NULL DEFAULT 0,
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
    net_copy_expectancy_15s_raw_bps    DOUBLE PRECISION,
    net_copy_expectancy_15s_all_in_bps DOUBLE PRECISION,
    net_copy_expectancy_30s_raw_bps    DOUBLE PRECISION,
    net_copy_expectancy_30s_all_in_bps DOUBLE PRECISION,
    style_tag                          TEXT CHECK (style_tag IS NULL OR style_tag IN (
                                         'trend_swing', 'breakout_momentum', 'mean_reversion_swing',
                                         'multi_asset_rotator', 'single_asset_specialist', 'unknown'
                                       )),
    ruleset_hash                       CHAR(64) REFERENCES radar.filter_rulesets(ruleset_hash) ON DELETE SET NULL,
    metrics_snapshot                   JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_evaluated_at                  TIMESTAMPTZ,
    created_at                         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, address)
);

CREATE TABLE IF NOT EXISTS radar.candidate_pool_daily_snapshots (
    snapshot_date    DATE NOT NULL,
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    address          TEXT NOT NULL CHECK (address = LOWER(address)),
    first_seen_ms    BIGINT NOT NULL,
    backfill_status  TEXT NOT NULL CHECK (backfill_status IN (
                       'discovered', 'queued', 'l2_checking', 'l2_pruned', 'l2_passed',
                       'backfilling', 'backfilled', 'excluded_pre_filter', 'failed'
                     )),
    ruleset_hash     CHAR(64) REFERENCES radar.filter_rulesets(ruleset_hash) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (snapshot_date, network, address)
);

-- +goose Down
DROP TABLE IF EXISTS radar.candidate_pool_daily_snapshots;
DROP TABLE IF EXISTS radar.trader_candidates;
DROP TABLE IF EXISTS radar.whales;
DROP TABLE IF EXISTS radar.filter_rulesets;
