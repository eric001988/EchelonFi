-- +goose Up
-- engine schema：信号拆分双网络、position_epochs 唯一资金栅栏、订单状态机、分订阅归属与修复/回收任务
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS engine.subscriptions (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                   UUID NOT NULL,
    copy_account_id           UUID NOT NULL,
    copy_account_address      TEXT NOT NULL CHECK (copy_account_address = LOWER(copy_account_address)),
    whale_address             TEXT NOT NULL CHECK (whale_address = LOWER(whale_address)),
    signal_network            TEXT NOT NULL DEFAULT 'mainnet' CHECK (signal_network IN ('mainnet', 'testnet')),
    execution_network         TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    status                    TEXT NOT NULL CHECK (status IN ('active', 'paused', 'stopped', 'circuit_broken')),
    copy_mode                 TEXT NOT NULL CHECK (copy_mode IN ('fixed_amount', 'proportional')),
    fixed_margin_usdc         NUMERIC(28, 10) NOT NULL CHECK (fixed_margin_usdc >= 0),
    proportional_ratio        NUMERIC(12, 6) NOT NULL DEFAULT 1.000000 CHECK (proportional_ratio > 0),
    max_leverage              INTEGER NOT NULL DEFAULT 5 CHECK (max_leverage BETWEEN 1 AND 50),
    max_single_margin_ratio   NUMERIC(6, 4) NOT NULL CHECK (max_single_margin_ratio > 0 AND max_single_margin_ratio <= 0.5000),
    max_open_slippage_bps     INTEGER NOT NULL CHECK (max_open_slippage_bps BETWEEN 1 AND 150),
    anti_knife_floor_bps      INTEGER NOT NULL DEFAULT 200 CHECK (anti_knife_floor_bps BETWEEN 0 AND 1000),
    stop_loss_pct             NUMERIC(8, 6) NOT NULL CHECK (stop_loss_pct > 0 AND stop_loss_pct < 1),
    take_profit_pct           NUMERIC(8, 6) CHECK (take_profit_pct IS NULL OR (take_profit_pct > 0 AND take_profit_pct < 10)),
    daily_max_loss_pct        NUMERIC(8, 6) NOT NULL CHECK (daily_max_loss_pct > 0 AND daily_max_loss_pct <= 1),
    risk_preference           TEXT NOT NULL DEFAULT 'balanced' CHECK (risk_preference IN ('conservative', 'balanced', 'aggressive')),
    decision_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    allow_early_reduce        BOOLEAN NOT NULL DEFAULT FALSE,
    coin_account_routes       JSONB NOT NULL DEFAULT '{}'::jsonb,
    decoupled_coins           JSONB NOT NULL DEFAULT '[]'::jsonb,
    config_digest             CHAR(16) NOT NULL,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (copy_account_address, whale_address, signal_network, execution_network)
);

CREATE TABLE IF NOT EXISTS engine.position_epochs (
    execution_network TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr      TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin              TEXT NOT NULL,
    open_epoch        BIGINT NOT NULL DEFAULT 0 CHECK (open_epoch >= 0),
    pending_risk_cnt  INTEGER NOT NULL DEFAULT 0 CHECK (pending_risk_cnt >= 0),
    fence_token       BIGINT NOT NULL DEFAULT 0 CHECK (fence_token >= 0),
    lease_owner       TEXT,
    lease_expires_at  TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (execution_network, account_addr, coin)
);

CREATE TABLE IF NOT EXISTS engine.signals (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    signal_network    TEXT NOT NULL CHECK (signal_network IN ('mainnet', 'testnet')),
    whale_address     TEXT NOT NULL CHECK (whale_address = LOWER(whale_address)),
    coin              TEXT NOT NULL,
    source_tid        BIGINT NOT NULL,
    leg_seq           INTEGER NOT NULL DEFAULT 0 CHECK (leg_seq >= 0),
    signal_kind       TEXT NOT NULL CHECK (signal_kind IN ('open', 'add', 'reduce', 'close', 'flip_close', 'flip_open')),
    side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    whale_px          NUMERIC(28, 10) NOT NULL CHECK (whale_px > 0),
    whale_sz          NUMERIC(28, 10) NOT NULL CHECK (whale_sz > 0),
    closed_pnl_usdc   NUMERIC(28, 10) NOT NULL DEFAULT 0,
    signal_time_ms    BIGINT NOT NULL,
    ingested_at_ms    BIGINT NOT NULL,
    ingest_source     TEXT NOT NULL CHECK (ingest_source IN ('hl_ws_user_fills', 'hl_rest_backfill')),
    dispatch_lane     TEXT NOT NULL CHECK (dispatch_lane IN ('fast.copy.urgent', 'fast.copy.open')),
    dispatch_status   TEXT NOT NULL DEFAULT 'queued' CHECK (dispatch_status IN ('queued', 'published', 'skipped_stale', 'failed')),
    contract_digest   CHAR(16) NOT NULL,
    outbox_event_id   UUID,
    raw_payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (signal_network, whale_address, coin, source_tid, leg_seq)
);

CREATE TABLE IF NOT EXISTS engine.orders (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id         UUID NOT NULL REFERENCES engine.subscriptions(id),
    signal_id               UUID NOT NULL REFERENCES engine.signals(id),
    execution_network       TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr            TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin                    TEXT NOT NULL,
    leg                     TEXT NOT NULL CHECK (leg IN ('entry', 'add', 'reduce', 'close', 'flip_close', 'flip_open', 'stop_loss')),
    leg_seq                 INTEGER NOT NULL DEFAULT 0,
    side                    TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    order_type              TEXT NOT NULL CHECK (order_type IN ('ioc_limit', 'stop_loss')),
    reduce_only             BOOLEAN NOT NULL DEFAULT FALSE,
    cloid                   TEXT NOT NULL UNIQUE CHECK (cloid ~ '^0x[0-9a-f]{32}$'),
    hl_oid                  BIGINT,
    observed_open_epoch     BIGINT,
    fence_token             BIGINT,
    expires_after_ms        BIGINT,
    effective_slippage_bps  INTEGER CHECK (effective_slippage_bps IS NULL OR effective_slippage_bps BETWEEN 1 AND 150),
    slippage_source         TEXT CHECK (slippage_source IS NULL OR slippage_source IN ('model_band_capped', 'user_cap_rule_fallback', 'risk_reducing_exempt')),
    limit_px                NUMERIC(28, 10) NOT NULL CHECK (limit_px > 0),
    requested_sz            NUMERIC(28, 10) NOT NULL CHECK (requested_sz > 0),
    filled_sz               NUMERIC(28, 10) NOT NULL DEFAULT 0 CHECK (filled_sz >= 0),
    avg_fill_px             NUMERIC(28, 10),
    status                  TEXT NOT NULL CHECK (status IN (
                                'RECEIVED',
                                'EVALUATING',
                                'READY_TO_SUBMIT',
                                'SUBMITTING',
                                'SUBMITTED_PENDING_VERIFY',
                                'FILLED',
                                'PARTIAL',
                                'CANCELED',
                                'EXPIRED_SAFE',
                                'REJECTED',
                                'ABORTED_SUPERSEDED'
                            )),
    cross_network_mode      BOOLEAN NOT NULL DEFAULT FALSE,
    config_digest           CHAR(16) NOT NULL,
    decision_id             UUID,
    error_code              TEXT,
    error_message           TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS engine.executions (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id          UUID NOT NULL REFERENCES engine.orders(id),
    subscription_id   UUID NOT NULL REFERENCES engine.subscriptions(id),
    execution_network TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr      TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin              TEXT NOT NULL,
    side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    px                NUMERIC(28, 10) NOT NULL CHECK (px > 0),
    sz                NUMERIC(28, 10) NOT NULL CHECK (sz > 0),
    fee_usdc          NUMERIC(28, 10) NOT NULL DEFAULT 0,
    builder_fee_usdc  NUMERIC(28, 10) NOT NULL DEFAULT 0,
    hl_tid            BIGINT NOT NULL,
    executed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (execution_network, account_addr, coin, hl_tid)
);

CREATE TABLE IF NOT EXISTS engine.position_allocations (
    execution_network      TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr           TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin                   TEXT NOT NULL,
    subscription_id        UUID NOT NULL REFERENCES engine.subscriptions(id),
    isolated_account_id    UUID,
    allocated_szi          NUMERIC(28, 10) NOT NULL DEFAULT 0,
    avg_entry_px           NUMERIC(28, 10) NOT NULL DEFAULT 0,
    realized_pnl_usdc      NUMERIC(28, 10) NOT NULL DEFAULT 0,
    active_stop_loss_cloid TEXT,
    stop_loss_trigger_px   NUMERIC(28, 10),
    last_order_id          UUID,
    last_reconciled_at     TIMESTAMPTZ,
    drift_reason           TEXT,
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (execution_network, account_addr, coin, subscription_id)
);

CREATE TABLE IF NOT EXISTS engine.stop_loss_repair_tasks (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    execution_network TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    subscription_id   UUID NOT NULL REFERENCES engine.subscriptions(id),
    account_addr      TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin              TEXT NOT NULL,
    source_order_id   UUID NOT NULL REFERENCES engine.orders(id),
    remaining_sz      NUMERIC(28, 10) NOT NULL CHECK (remaining_sz > 0),
    target_stop_px    NUMERIC(28, 10) NOT NULL CHECK (target_stop_px > 0),
    side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'resolved_restored', 'resolved_flat', 'escalated_emergency')),
    attempt_count     INTEGER NOT NULL DEFAULT 0,
    max_attempts      INTEGER NOT NULL DEFAULT 5,
    last_error        TEXT,
    restored_cloid    TEXT,
    next_retry_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (source_order_id)
);

CREATE TABLE IF NOT EXISTS engine.reclaim_tasks (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    execution_network      TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    user_id                UUID NOT NULL,
    source_account_id      UUID NOT NULL,
    source_account_address TEXT NOT NULL CHECK (source_account_address = LOWER(source_account_address)),
    target_funding_address TEXT NOT NULL CHECK (target_funding_address = LOWER(target_funding_address)),
    trigger_order_id       UUID REFERENCES engine.orders(id),
    idempotency_key        TEXT NOT NULL UNIQUE,
    status                 TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'skipped_empty', 'manual_required')),
    reclaimed_amount_usdc  NUMERIC(28, 10),
    transfer_tx_hash       TEXT,
    attempt_count          INTEGER NOT NULL DEFAULT 0,
    max_attempts           INTEGER NOT NULL DEFAULT 12,
    last_error             TEXT,
    next_retry_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- +goose Down
DROP TABLE IF EXISTS engine.reclaim_tasks;
DROP TABLE IF EXISTS engine.stop_loss_repair_tasks;
DROP TABLE IF EXISTS engine.position_allocations;
DROP TABLE IF EXISTS engine.executions;
DROP TABLE IF EXISTS engine.orders;
DROP TABLE IF EXISTS engine.signals;
DROP TABLE IF EXISTS engine.position_epochs;
DROP TABLE IF EXISTS engine.subscriptions;
