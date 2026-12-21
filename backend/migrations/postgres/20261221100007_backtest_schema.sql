-- +goose Up
-- backtest schema：组合回测状态机、租约、断点续跑快照与补帧事件流水
SET LOCAL lock_timeout = '2s';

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
    config_snapshot    JSONB NOT NULL,
    progress_pct       NUMERIC(5, 2) NOT NULL DEFAULT 0,
    processed_events   BIGINT NOT NULL DEFAULT 0,
    total_events_est   BIGINT,
    owner_instance_id  TEXT,
    lease_expires_at   TIMESTAMPTZ,
    state_epoch        BIGINT NOT NULL DEFAULT 0,
    artifact_path      TEXT,
    summary_metrics    JSONB,
    error_message      TEXT,
    started_at         TIMESTAMPTZ,
    completed_at       TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS backtest.job_checkpoints (
    job_id             UUID PRIMARY KEY REFERENCES backtest.jobs(id) ON DELETE CASCADE,
    state_epoch        BIGINT NOT NULL,
    cursor_time_ms     BIGINT NOT NULL,
    cursor_signal_id   TEXT NOT NULL DEFAULT '',
    processed_events   BIGINT NOT NULL,
    portfolio_state    JSONB NOT NULL,
    metrics_acc        JSONB NOT NULL,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS backtest.job_events (
    seq                BIGSERIAL PRIMARY KEY,
    job_id             UUID NOT NULL REFERENCES backtest.jobs(id) ON DELETE CASCADE,
    event_type         TEXT NOT NULL CHECK (event_type IN (
                         'state_changed', 'progress', 'trade_simulated', 'warning', 'completed', 'failed'
                       )),
    payload_json       JSONB NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- +goose Down
DROP TABLE IF EXISTS backtest.job_events;
DROP TABLE IF EXISTS backtest.job_checkpoints;
DROP TABLE IF EXISTS backtest.jobs;
