-- +goose Up
-- ops schema：异步任务台账、唯一消息 Outbox、CH 冷归档 Outbox、死信、动态配置、告警与归档账本
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ops.async_tasks (
    task_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope                TEXT NOT NULL CHECK (scope IN (
                           'backtest', 'radar_rescore', 'decision_eval',
                           'intel_scrape', 'copy_stop', 'ch_archive', 'ai_research'
                         )),
    user_id              UUID,
    idempotency_key      TEXT NOT NULL,
    payload_sha256       CHAR(64) NOT NULL,
    status               TEXT NOT NULL CHECK (status IN (
                           'accepted', 'running', 'paused', 'succeeded', 'failed', 'cancelled'
                         )) DEFAULT 'accepted',
    progress_pct         SMALLINT NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
    progress_message     TEXT NOT NULL DEFAULT '',
    request_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    result_summary_json  JSONB,
    error_code           TEXT,
    error_message        TEXT,
    config_digest        CHAR(64),
    contract_digest      CHAR(16) NOT NULL,
    owner_instance_id    TEXT,
    lease_expires_at     TIMESTAMPTZ,
    cancel_requested_at  TIMESTAMPTZ,
    trace_id             TEXT,
    attempts             INTEGER NOT NULL DEFAULT 0,
    started_at           TIMESTAMPTZ,
    completed_at         TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (scope, user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS ops.msg_outbox (
    event_id             UUID PRIMARY KEY,
    stream_name          TEXT NOT NULL CHECK (stream_name IN (
                           'CMD_WORK', 'EXEC_FAST', 'EVT_DOMAIN', 'AUDIT_LOG', 'DLQ_EVENTS'
                         )),
    subject              TEXT NOT NULL,
    contract_digest      CHAR(16) NOT NULL,
    schema_fingerprint   CHAR(16) NOT NULL,
    content_type         TEXT NOT NULL DEFAULT 'application/x-protobuf',
    headers_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_pb           BYTEA NOT NULL,
    status               TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'dead')) DEFAULT 'pending',
    attempts             INTEGER NOT NULL DEFAULT 0,
    next_retry_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_by            TEXT,
    locked_at            TIMESTAMPTZ,
    sent_at              TIMESTAMPTZ,
    last_error           TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ops.ch_archive_outbox (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ch_database        TEXT NOT NULL DEFAULT 'echelonfi',
    table_name         TEXT NOT NULL,
    partition_key      TEXT NOT NULL,
    target_uri         TEXT NOT NULL DEFAULT '',
    compression        TEXT NOT NULL DEFAULT 'zstd_9',
    status             TEXT NOT NULL CHECK (status IN (
                         'pending', 'exporting', 'verifying', 'verified', 'dropped', 'failed'
                       )) DEFAULT 'pending',
    expected_rows      BIGINT,
    archived_rows      BIGINT,
    file_bytes         BIGINT,
    checksum_sha256    CHAR(64),
    attempt_count      INTEGER NOT NULL DEFAULT 0,
    owner_instance_id  TEXT,
    lease_expires_at   TIMESTAMPTZ,
    next_retry_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (ch_database, table_name, partition_key)
);

CREATE TABLE IF NOT EXISTS ops.dead_letter_events (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id           UUID NOT NULL,
    original_stream    TEXT NOT NULL,
    original_subject   TEXT NOT NULL,
    consumer_name      TEXT NOT NULL,
    contract_digest    CHAR(16) NOT NULL,
    schema_fingerprint CHAR(16) NOT NULL,
    failure_reason     TEXT NOT NULL,
    deliver_count      INTEGER NOT NULL DEFAULT 0,
    headers_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_pb         BYTEA NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('open', 'replayed', 'ignored')) DEFAULT 'open',
    replayed_by        TEXT,
    replayed_at        TIMESTAMPTZ,
    resolution_note    TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (event_id, consumer_name)
);

CREATE TABLE IF NOT EXISTS ops.runtime_configs (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    namespace             TEXT NOT NULL,
    config_digest         CHAR(64) NOT NULL,
    apply_mode            TEXT NOT NULL CHECK (apply_mode IN ('config_hot_reload', 'code_release')),
    value_json            JSONB NOT NULL,
    is_active             BOOLEAN NOT NULL DEFAULT FALSE,
    status                TEXT NOT NULL CHECK (status IN ('staged', 'active', 'retired')) DEFAULT 'staged',
    description           TEXT NOT NULL DEFAULT '',
    approved_proposal_id  UUID,
    updated_by            TEXT NOT NULL,
    reason                TEXT NOT NULL DEFAULT '',
    activated_at          TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (namespace, config_digest)
);

CREATE TABLE IF NOT EXISTS ops.alert_events (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dedup_key        TEXT NOT NULL,
    severity         TEXT NOT NULL CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
    source_service   TEXT NOT NULL,
    category         TEXT NOT NULL,
    title            TEXT NOT NULL,
    summary          TEXT NOT NULL,
    labels_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    status           TEXT NOT NULL CHECK (status IN ('firing', 'acknowledged', 'resolved')) DEFAULT 'firing',
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    suppressed_count INTEGER NOT NULL DEFAULT 0,
    last_notified_at TIMESTAMPTZ,
    acknowledged_by  TEXT,
    acknowledged_at  TIMESTAMPTZ,
    resolved_at      TIMESTAMPTZ,
    first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ops.archive_manifests (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ch_database          TEXT NOT NULL DEFAULT 'echelonfi',
    table_name           TEXT NOT NULL,
    partition_key        TEXT NOT NULL,
    hive_path            TEXT NOT NULL,
    file_sha256          CHAR(64) NOT NULL,
    file_bytes           BIGINT NOT NULL CHECK (file_bytes > 0),
    row_count_source     BIGINT NOT NULL CHECK (row_count_source >= 0),
    row_count_parquet    BIGINT NOT NULL CHECK (row_count_parquet = row_count_source),
    min_event_time_ms    BIGINT,
    max_event_time_ms    BIGINT,
    compression_codec    TEXT NOT NULL DEFAULT 'ZSTD',
    compression_level    INTEGER NOT NULL DEFAULT 9,
    ch_partition_dropped BOOLEAN NOT NULL DEFAULT FALSE,
    dropped_at           TIMESTAMPTZ,
    verified_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (ch_database, table_name, partition_key)
);

-- +goose Down
DROP TABLE IF EXISTS ops.archive_manifests;
DROP TABLE IF EXISTS ops.alert_events;
DROP TABLE IF EXISTS ops.runtime_configs;
DROP TABLE IF EXISTS ops.dead_letter_events;
DROP TABLE IF EXISTS ops.ch_archive_outbox;
DROP TABLE IF EXISTS ops.msg_outbox;
DROP TABLE IF EXISTS ops.async_tasks;
