-- EchelonFi 0.0.1 PostgreSQL 初始化脚本
-- 按微服务边界物理隔离 5 个独立 Schema，禁止跨服务直接读写表

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. account schema（账户体系服务）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS account;

CREATE TABLE IF NOT EXISTS account.users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    login_address   TEXT NOT NULL UNIQUE,
    privy_user_id   TEXT UNIQUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS account.siwe_nonces (
    nonce           TEXT PRIMARY KEY,
    address         TEXT NOT NULL,
    chain_id        INTEGER NOT NULL,
    expires_at      TIMESTAMPTZ NOT NULL,
    consumed_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_siwe_nonces_address ON account.siwe_nonces (address);

CREATE TABLE IF NOT EXISTS account.accounts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
    account_type     TEXT NOT NULL CHECK (account_type IN ('funding', 'copy')),
    address          TEXT NOT NULL,
    privy_wallet_id  TEXT,
    derivation_index INTEGER NOT NULL DEFAULT 0,
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (address, network),
    UNIQUE (user_id, account_type, derivation_index, network)
);
CREATE INDEX IF NOT EXISTS idx_accounts_user_id ON account.accounts (user_id);

CREATE TABLE IF NOT EXISTS account.api_agents (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id             UUID NOT NULL REFERENCES account.accounts(id) ON DELETE CASCADE,
    agent_address          TEXT NOT NULL UNIQUE,
    agent_name             TEXT NOT NULL,
    encrypted_private_key  TEXT NOT NULL,
    valid_until            TIMESTAMPTZ NOT NULL,
    status                 TEXT NOT NULL CHECK (status IN ('active', 'rotating', 'revoked', 'expired')),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_api_agents_account_id ON account.api_agents (account_id);

CREATE TABLE IF NOT EXISTS account.transfers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
    transfer_type   TEXT NOT NULL CHECK (transfer_type IN ('deposit', 'internal_transfer', 'withdraw')),
    from_address    TEXT NOT NULL,
    to_address      TEXT NOT NULL,
    amount_usdc     NUMERIC(24, 6) NOT NULL,
    network         TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    status          TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
    tx_hash         TEXT,
    error_message   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_transfers_user_id ON account.transfers (user_id, created_at DESC);

-- ============================================================================
-- 2. radar schema（鲸鱼雷达服务）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS radar;

CREATE TABLE IF NOT EXISTS radar.whale_model_versions (
    version         TEXT PRIMARY KEY,
    description     TEXT NOT NULL,
    rules_config    JSONB NOT NULL DEFAULT '{}'::jsonb,
    weights_config  JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          TEXT NOT NULL CHECK (status IN ('draft', 'shadow', 'active', 'rolled_back', 'archived')),
    approved_by     TEXT,
    activated_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS radar.whales (
    address             TEXT PRIMARY KEY,
    source              TEXT NOT NULL CHECK (source IN ('leaderboard', 'realtime_stream', 'manual')),
    status              TEXT NOT NULL CHECK (status IN ('candidate', 'whitelisted', 'demoted', 'eliminated')),
    tier                TEXT NOT NULL CHECK (tier IN ('S', 'A', 'B', 'eliminated')),
    style_tag           TEXT,
    score               DOUBLE PRECISION,
    pnl_90d_usdc        NUMERIC(24, 6),
    win_rate            DOUBLE PRECISION,
    retention_rate_60s  DOUBLE PRECISION,
    max_drawdown        DOUBLE PRECISION,
    avg_leverage        DOUBLE PRECISION,
    model_version       TEXT REFERENCES radar.whale_model_versions(version),
    demotion_reason     TEXT,
    metrics_snapshot    JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_whales_status_tier ON radar.whales (status, tier);

-- ============================================================================
-- 3. engine schema（跟单执行引擎服务）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS engine;

CREATE TABLE IF NOT EXISTS engine.subscriptions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 TEXT NOT NULL,
    copy_account_id         TEXT NOT NULL,
    copy_account_address    TEXT NOT NULL,
    whale_address           TEXT NOT NULL,
    network                 TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    status                  TEXT NOT NULL CHECK (status IN ('active', 'paused', 'stopped', 'circuit_broken')),
    copy_mode               TEXT NOT NULL CHECK (copy_mode IN ('fixed_amount', 'proportional')),
    fixed_margin_usdc       NUMERIC(24, 6) NOT NULL,
    proportional_ratio      DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    max_leverage            INTEGER NOT NULL DEFAULT 5,
    max_single_margin_ratio DOUBLE PRECISION NOT NULL DEFAULT 0.2,
    stop_loss_pct           DOUBLE PRECISION NOT NULL DEFAULT 0.08,
    take_profit_pct         DOUBLE PRECISION,
    daily_max_loss_pct      DOUBLE PRECISION NOT NULL DEFAULT 0.1,
    risk_preference         TEXT NOT NULL CHECK (risk_preference IN ('conservative', 'balanced', 'aggressive')) DEFAULT 'balanced',
    decision_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
    allow_early_reduce      BOOLEAN NOT NULL DEFAULT FALSE,
    decoupled_coins         JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (copy_account_address, whale_address, network)
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_whale ON engine.subscriptions (whale_address, status);

CREATE TABLE IF NOT EXISTS engine.signals (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    network         TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    whale_address   TEXT NOT NULL,
    coin            TEXT NOT NULL,
    signal_type     TEXT NOT NULL CHECK (signal_type IN ('open', 'add', 'reduce', 'close', 'flip')),
    side            TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    whale_px        NUMERIC(28, 10) NOT NULL,
    whale_sz        NUMERIC(28, 10) NOT NULL,
    source_tid      BIGINT NOT NULL,
    signal_time_ms  BIGINT NOT NULL,
    raw_payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (network, whale_address, coin, source_tid)
);
CREATE INDEX IF NOT EXISTS idx_signals_whale_time ON engine.signals (whale_address, signal_time_ms DESC);

CREATE TABLE IF NOT EXISTS engine.orders (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id      UUID NOT NULL REFERENCES engine.subscriptions(id) ON DELETE CASCADE,
    signal_id            UUID NOT NULL REFERENCES engine.signals(id) ON DELETE CASCADE,
    copy_account_address TEXT NOT NULL,
    cloid                TEXT NOT NULL UNIQUE,
    hl_oid               BIGINT,
    coin                 TEXT NOT NULL,
    side                 TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    order_type           TEXT NOT NULL CHECK (order_type IN ('ioc_limit', 'stop_loss')),
    reduce_only          BOOLEAN NOT NULL DEFAULT FALSE,
    limit_px             NUMERIC(28, 10) NOT NULL,
    sz                   NUMERIC(28, 10) NOT NULL,
    status               TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'resting', 'filled', 'partial', 'canceled', 'rejected')),
    error_message        TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_orders_sub_created ON engine.orders (subscription_id, created_at DESC);

CREATE TABLE IF NOT EXISTS engine.executions (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id             UUID NOT NULL REFERENCES engine.orders(id) ON DELETE CASCADE,
    subscription_id      UUID NOT NULL REFERENCES engine.subscriptions(id) ON DELETE CASCADE,
    copy_account_address TEXT NOT NULL,
    coin                 TEXT NOT NULL,
    side                 TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    px                   NUMERIC(28, 10) NOT NULL,
    sz                   NUMERIC(28, 10) NOT NULL,
    fee_usdc             NUMERIC(24, 8) NOT NULL DEFAULT 0,
    builder_fee_usdc     NUMERIC(24, 8) NOT NULL DEFAULT 0,
    hl_tid               BIGINT,
    executed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_executions_sub_time ON engine.executions (subscription_id, executed_at DESC);

-- ============================================================================
-- 4. decision schema（决策机器人服务）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS decision;

CREATE TABLE IF NOT EXISTS decision.decisions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    signal_id               TEXT NOT NULL,
    network                 TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    whale_address           TEXT NOT NULL,
    coin                    TEXT NOT NULL,
    action                  TEXT NOT NULL CHECK (action IN ('follow', 'reduce', 'skip')),
    size_multiplier         DOUBLE PRECISION NOT NULL,
    risk_level              INTEGER NOT NULL CHECK (risk_level BETWEEN 1 AND 5),
    shadow_mode             BOOLEAN NOT NULL DEFAULT TRUE,
    degraded_to_rule_layer  BOOLEAN NOT NULL DEFAULT FALSE,
    reason                  TEXT NOT NULL,
    model_version           TEXT NOT NULL,
    latency_ms              DOUBLE PRECISION NOT NULL,
    rule_layer_result       JSONB NOT NULL DEFAULT '{}'::jsonb,
    shadow_model_result     JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_decisions_signal_id ON decision.decisions (signal_id);
CREATE INDEX IF NOT EXISTS idx_decisions_created ON decision.decisions (created_at DESC);

-- ============================================================================
-- 5. research schema（AI 研究中心服务）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS research;

CREATE TABLE IF NOT EXISTS research.backtest_runs (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name                    TEXT NOT NULL,
    split                   TEXT NOT NULL CHECK (split IN ('train', 'validation', 'sealed_test')),
    status                  TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    start_time_ms           BIGINT NOT NULL,
    end_time_ms             BIGINT NOT NULL,
    delays_sec              JSONB NOT NULL DEFAULT '[30, 60, 180]'::jsonb,
    total_whales_evaluated  INTEGER NOT NULL DEFAULT 0,
    qualified_count         INTEGER NOT NULL DEFAULT 0,
    summary_metrics         JSONB,
    error_message           TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at            TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS research.whale_backtest_metrics (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id               UUID NOT NULL REFERENCES research.backtest_runs(id) ON DELETE CASCADE,
    whale_address        TEXT NOT NULL,
    delay_sec            INTEGER NOT NULL,
    raw_pnl_usdc         NUMERIC(24, 6) NOT NULL,
    follower_net_pnl_usdc NUMERIC(24, 6) NOT NULL,
    retention_rate       DOUBLE PRECISION NOT NULL,
    max_drawdown         DOUBLE PRECISION NOT NULL,
    sharpe_ratio         DOUBLE PRECISION,
    trade_count          INTEGER NOT NULL,
    recommended_tier     TEXT NOT NULL CHECK (recommended_tier IN ('S', 'A', 'B', 'eliminated')),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_whale_backtest_run_id ON research.whale_backtest_metrics (run_id);

CREATE TABLE IF NOT EXISTS research.research_proposals (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title                  TEXT NOT NULL,
    proposal_type          TEXT NOT NULL CHECK (proposal_type IN ('whale_scoring_model', 'decision_threshold_calibration', 'anomaly_postmortem')),
    status                 TEXT NOT NULL CHECK (status IN ('pending_review', 'approved', 'rejected', 'superseded')),
    target_model_version   TEXT NOT NULL,
    baseline_model_version TEXT,
    backtest_run_id        UUID REFERENCES research.backtest_runs(id) ON DELETE SET NULL,
    report_markdown        TEXT NOT NULL,
    proposed_config        JSONB NOT NULL DEFAULT '{}'::jsonb,
    metrics_comparison     JSONB NOT NULL DEFAULT '{}'::jsonb,
    reviewer_notes         TEXT,
    reviewed_by            TEXT,
    review_comment         TEXT,
    reviewed_at            TIMESTAMPTZ,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research.research_experiments (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hypothesis             TEXT NOT NULL,
    experiment_index       INTEGER NOT NULL,
    parameters             JSONB NOT NULL DEFAULT '{}'::jsonb,
    validation_metrics     JSONB NOT NULL DEFAULT '{}'::jsonb,
    overfit_check_passed   BOOLEAN NOT NULL DEFAULT FALSE,
    leakage_check_passed   BOOLEAN NOT NULL DEFAULT FALSE,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research.testnet_replay_runs (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name                    TEXT NOT NULL,
    network                 TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    whale_address           TEXT NOT NULL,
    status                  TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    total_signals           INTEGER NOT NULL DEFAULT 0,
    matched_actions         INTEGER NOT NULL DEFAULT 0,
    reconciliation_diff_usdc NUMERIC(24, 6),
    report_summary          JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at            TIMESTAMPTZ
);
