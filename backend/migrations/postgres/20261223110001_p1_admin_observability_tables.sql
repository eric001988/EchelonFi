-- +goose Up
-- +goose NO TRANSACTION
-- P1 Expand 迁移：新增 3 张轻量可观测与治理小表（严格遵守 Expand-Contract，索引全部 CONCURRENTLY）
-- 1. collector.pipeline_progress：各采集管线统一分子/分母/速率/ETA/退避汇总表（低频更新，重启不丢）
-- 2. radar.pool_events：锦鲤/明灯池内状态转移不可变流水（解决 demoted 仅存活一轮被覆写）
-- 3. engine.user_builder_approvals：活跃订阅用户链上 Builder 授权覆盖快照

SET lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS collector.pipeline_progress (
    pipeline_key       TEXT PRIMARY KEY,
    service_name       TEXT NOT NULL,
    network            TEXT NOT NULL DEFAULT 'mainnet',
    status             TEXT NOT NULL DEFAULT 'idle',
    unit               TEXT NOT NULL DEFAULT 'items',
    completed          BIGINT NOT NULL DEFAULT 0,
    denominator        BIGINT,
    truncated_count    BIGINT NOT NULL DEFAULT 0,
    failed_count       BIGINT NOT NULL DEFAULT 0,
    rate_per_min       DOUBLE PRECISION NOT NULL DEFAULT 0,
    eta_seconds        BIGINT,
    rate_limit_reason  TEXT,
    backoff_until      TIMESTAMPTZ,
    last_error         TEXT,
    last_cycle_at      TIMESTAMPTZ,
    meta_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS radar.pool_events (
    event_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    network          TEXT NOT NULL,
    address          TEXT NOT NULL,
    event_type       TEXT NOT NULL,
    from_status      TEXT NOT NULL DEFAULT '',
    to_status        TEXT NOT NULL DEFAULT '',
    from_direction   TEXT NOT NULL DEFAULT '',
    to_direction     TEXT NOT NULL DEFAULT '',
    tier             TEXT NOT NULL DEFAULT '',
    primary_reason   TEXT NOT NULL DEFAULT '',
    reasons_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    key_metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS engine.user_builder_approvals (
    execution_network TEXT NOT NULL,
    account_addr      TEXT NOT NULL,
    builder_address   TEXT NOT NULL,
    approved_max_fee  BIGINT NOT NULL DEFAULT 0,
    required_fee      BIGINT NOT NULL DEFAULT 0,
    status            TEXT NOT NULL DEFAULT 'missing',
    checked_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (execution_network, account_addr, builder_address)
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_radar_pool_events_net_created
    ON radar.pool_events (network, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_radar_pool_events_addr
    ON radar.pool_events (network, address, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_builder_approvals_status
    ON engine.user_builder_approvals (execution_network, builder_address, status);

-- +goose Down
-- +goose NO TRANSACTION
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_builder_approvals_status;
DROP INDEX CONCURRENTLY IF EXISTS radar.idx_radar_pool_events_addr;
DROP INDEX CONCURRENTLY IF EXISTS radar.idx_radar_pool_events_net_created;
