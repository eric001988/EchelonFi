-- name: InsertAsyncTask :one
INSERT INTO ops.async_tasks (
    task_id, scope, user_id, idempotency_key, payload_sha256,
    request_summary_json, config_digest, contract_digest, trace_id
)
VALUES (
    $1, $2, sqlc.narg('user_id'), $3, $4,
    $5, sqlc.narg('config_digest'), $6, sqlc.narg('trace_id')
)
ON CONFLICT DO NOTHING
RETURNING *;

-- name: GetAsyncTaskByID :one
SELECT * FROM ops.async_tasks WHERE task_id = $1;

-- name: GetUserAsyncTaskByIdempotency :one
SELECT * FROM ops.async_tasks
WHERE scope = $1 AND user_id = $2 AND idempotency_key = $3;

-- name: GetSystemAsyncTaskByIdempotency :one
SELECT * FROM ops.async_tasks
WHERE scope = $1 AND user_id IS NULL AND idempotency_key = $2;

-- name: ListAsyncTasks :many
SELECT * FROM ops.async_tasks
WHERE ($1::text = '' OR scope = $1)
  AND ($2::text = '' OR status = $2)
  AND ($3::text = '' OR user_id::text = $3)
ORDER BY created_at DESC
LIMIT $4 OFFSET $5;

-- name: CountAsyncTasks :one
SELECT COUNT(*)::bigint FROM ops.async_tasks
WHERE ($1::text = '' OR scope = $1)
  AND ($2::text = '' OR status = $2)
  AND ($3::text = '' OR user_id::text = $3);

-- name: UpdateAsyncTaskProgress :one
UPDATE ops.async_tasks
SET status = 'running',
    progress_pct = $2,
    progress_message = $3,
    started_at = COALESCE(started_at, NOW()),
    updated_at = NOW()
WHERE task_id = $1
RETURNING *;

-- name: UpdateAsyncTaskTerminal :one
UPDATE ops.async_tasks
SET status = $2,
    result_summary_json = COALESCE(sqlc.narg('result_summary_json'), result_summary_json),
    error_code = COALESCE(sqlc.narg('error_code'), error_code),
    error_message = COALESCE(sqlc.narg('error_message'), error_message),
    completed_at = NOW(),
    updated_at = NOW()
WHERE task_id = $1
RETURNING *;

-- name: InsertMsgOutbox :one
INSERT INTO ops.msg_outbox (
    event_id, stream_name, subject, contract_digest, schema_fingerprint,
    content_type, headers_json, payload_pb
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (event_id) DO NOTHING
RETURNING *;

-- name: ClaimMsgOutboxBatch :many
UPDATE ops.msg_outbox
SET status = 'sending',
    locked_by = $1,
    locked_at = NOW(),
    attempts = attempts + 1,
    updated_at = NOW()
WHERE event_id IN (
    SELECT event_id
    FROM ops.msg_outbox
    WHERE (
            (status = 'pending' AND next_retry_at <= NOW())
         OR (status = 'sending' AND locked_at < NOW() - INTERVAL '30 seconds')
          )
      AND ($2::char(16)[] IS NULL OR cardinality($2::char(16)[]) = 0 OR contract_digest = ANY($2::char(16)[]))
    ORDER BY created_at ASC
    LIMIT $3
    FOR UPDATE SKIP LOCKED
)
RETURNING *;

-- name: MarkMsgOutboxSent :exec
UPDATE ops.msg_outbox
SET status = 'sent',
    sent_at = NOW(),
    locked_by = NULL,
    locked_at = NULL,
    last_error = NULL,
    updated_at = NOW()
WHERE event_id = $1;

-- name: MarkMsgOutboxRetry :exec
UPDATE ops.msg_outbox
SET status = 'pending',
    locked_by = NULL,
    locked_at = NULL,
    next_retry_at = NOW() + make_interval(secs => $2::int),
    last_error = $3,
    updated_at = NOW()
WHERE event_id = $1;

-- name: MarkMsgOutboxDead :exec
UPDATE ops.msg_outbox
SET status = 'dead',
    locked_by = NULL,
    locked_at = NULL,
    last_error = $2,
    updated_at = NOW()
WHERE event_id = $1;

-- name: InsertChArchiveOutbox :one
INSERT INTO ops.ch_archive_outbox (
    ch_database, table_name, partition_key, target_uri, compression, expected_rows
)
VALUES ($1, $2, $3, $4, $5, sqlc.narg('expected_rows'))
ON CONFLICT (ch_database, table_name, partition_key) DO NOTHING
RETURNING *;

-- name: ClaimChArchiveOutbox :many
UPDATE ops.ch_archive_outbox
SET status = 'exporting',
    owner_instance_id = $1,
    lease_expires_at = NOW() + make_interval(secs => $2::int),
    attempt_count = attempt_count + 1,
    updated_at = NOW()
WHERE id IN (
    SELECT id
    FROM ops.ch_archive_outbox
    WHERE status IN ('pending', 'failed')
      AND next_retry_at <= NOW()
    ORDER BY next_retry_at ASC
    LIMIT $3
    FOR UPDATE SKIP LOCKED
)
RETURNING *;

-- name: UpdateChArchiveOutboxStatus :one
UPDATE ops.ch_archive_outbox
SET status = $2,
    archived_rows = COALESCE(sqlc.narg('archived_rows'), archived_rows),
    file_bytes = COALESCE(sqlc.narg('file_bytes'), file_bytes),
    checksum_sha256 = COALESCE(sqlc.narg('checksum_sha256'), checksum_sha256),
    owner_instance_id = NULL,
    lease_expires_at = NULL,
    last_error = sqlc.narg('last_error'),
    updated_at = NOW()
WHERE id = $1
RETURNING *;

-- name: InsertDeadLetterEvent :one
INSERT INTO ops.dead_letter_events (
    event_id, original_stream, original_subject, consumer_name,
    contract_digest, schema_fingerprint, failure_reason, deliver_count,
    headers_json, payload_pb
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
ON CONFLICT (event_id, consumer_name) DO NOTHING
RETURNING *;

-- name: ListDeadLetterEvents :many
SELECT * FROM ops.dead_letter_events
WHERE ($1::text = '' OR status = $1)
  AND ($2::text = '' OR original_stream = $2)
ORDER BY created_at DESC
LIMIT $3 OFFSET $4;

-- name: CountDeadLetterEvents :one
SELECT COUNT(*)::bigint FROM ops.dead_letter_events
WHERE ($1::text = '' OR status = $1)
  AND ($2::text = '' OR original_stream = $2);

-- name: MarkDeadLetterReplayed :one
UPDATE ops.dead_letter_events
SET status = 'replayed',
    replayed_by = $2,
    replayed_at = NOW(),
    resolution_note = sqlc.narg('resolution_note'),
    updated_at = NOW()
WHERE id = $1 AND status = 'open'
RETURNING *;

-- name: InsertRuntimeConfig :one
INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, approved_proposal_id, updated_by, reason
)
VALUES ($1, $2, $3, $4, $5, $6, $7, sqlc.narg('approved_proposal_id'), $8, $9)
ON CONFLICT (namespace, config_digest) DO NOTHING
RETURNING *;

-- name: GetActiveRuntimeConfig :one
SELECT * FROM ops.runtime_configs
WHERE namespace = $1 AND is_active = TRUE
ORDER BY activated_at DESC NULLS LAST
LIMIT 1;

-- name: GetRuntimeConfigByDigest :one
SELECT * FROM ops.runtime_configs
WHERE namespace = $1 AND config_digest = $2;

-- name: RetireActiveHotRuntimeConfig :exec
UPDATE ops.runtime_configs
SET is_active = FALSE,
    status = 'retired'
WHERE namespace = $1
  AND apply_mode = 'config_hot_reload'
  AND is_active = TRUE;

-- name: ActivateHotRuntimeConfig :one
UPDATE ops.runtime_configs
SET is_active = TRUE,
    status = 'active',
    activated_at = NOW()
WHERE namespace = $1
  AND config_digest = $2
  AND apply_mode = 'config_hot_reload'
RETURNING *;

-- name: ListRuntimeConfigs :many
SELECT * FROM ops.runtime_configs
WHERE ($1::text = '' OR namespace = $1)
  AND ($2::boolean = FALSE OR is_active = TRUE)
ORDER BY created_at DESC
LIMIT $3 OFFSET $4;

-- name: CountRuntimeConfigs :one
SELECT COUNT(*)::bigint FROM ops.runtime_configs
WHERE ($1::text = '' OR namespace = $1)
  AND ($2::boolean = FALSE OR is_active = TRUE);

-- name: UpsertAlertEvent :one
INSERT INTO ops.alert_events (
    dedup_key, severity, source_service, category, title, summary, labels_json
)
VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING *;

-- name: BumpAlertEvent :one
UPDATE ops.alert_events
SET occurrence_count = occurrence_count + 1,
    suppressed_count = suppressed_count + CASE WHEN $2::boolean THEN 1 ELSE 0 END,
    last_notified_at = CASE WHEN $2::boolean THEN last_notified_at ELSE NOW() END,
    last_seen_at = NOW()
WHERE dedup_key = $1 AND status IN ('firing', 'acknowledged')
RETURNING *;

-- name: ListAlertEvents :many
SELECT * FROM ops.alert_events
WHERE ($1::text = '' OR status = $1)
  AND ($2::text = '' OR severity = $2)
ORDER BY last_seen_at DESC
LIMIT $3 OFFSET $4;

-- name: CountAlertEvents :one
SELECT COUNT(*)::bigint FROM ops.alert_events
WHERE ($1::text = '' OR status = $1)
  AND ($2::text = '' OR severity = $2);

-- name: AckAlertEvent :one
UPDATE ops.alert_events
SET status = 'acknowledged',
    acknowledged_by = $2,
    acknowledged_at = NOW()
WHERE id = $1 AND status = 'firing'
RETURNING *;

-- name: ResolveAlertEvent :one
UPDATE ops.alert_events
SET status = 'resolved',
    resolved_at = NOW()
WHERE dedup_key = $1 AND status IN ('firing', 'acknowledged')
RETURNING *;

-- name: InsertArchiveManifest :one
INSERT INTO ops.archive_manifests (
    ch_database, table_name, partition_key, hive_path, file_sha256, file_bytes,
    row_count_source, row_count_parquet, min_event_time_ms, max_event_time_ms,
    compression_codec, compression_level
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, sqlc.narg('min_event_time_ms'), sqlc.narg('max_event_time_ms'), $9, $10)
ON CONFLICT (ch_database, table_name, partition_key) DO NOTHING
RETURNING *;

-- name: GetVerifiedArchiveManifest :one
SELECT * FROM ops.archive_manifests
WHERE ch_database = $1 AND table_name = $2 AND partition_key = $3;

-- name: MarkArchiveManifestDropped :one
UPDATE ops.archive_manifests
SET ch_partition_dropped = TRUE,
    dropped_at = NOW()
WHERE ch_database = $1 AND table_name = $2 AND partition_key = $3
RETURNING *;

-- name: GetOutboxStatusSummary :one
SELECT
    COUNT(*) FILTER (WHERE status = 'pending')::bigint AS pending_count,
    COUNT(*) FILTER (WHERE status = 'sending')::bigint AS sending_count,
    COUNT(*) FILTER (WHERE status = 'dead')::bigint AS dead_count,
    COALESCE(
        EXTRACT(EPOCH FROM (NOW() - MIN(created_at) FILTER (WHERE status IN ('pending', 'sending'))))::bigint,
        0
    )::bigint AS oldest_pending_sec
FROM ops.msg_outbox
WHERE status IN ('pending', 'sending', 'dead');

-- name: ListRecentBacktestJobsAdmin :many
SELECT
    id, user_id, name, network, status, progress_pct,
    processed_events, total_events_est, owner_instance_id,
    lease_expires_at, error_message, started_at, completed_at, updated_at
FROM backtest.jobs
ORDER BY
    CASE WHEN status = 'running' THEN 0 WHEN status = 'created' THEN 1 WHEN status = 'paused' THEN 2 ELSE 3 END ASC,
    updated_at DESC
LIMIT $1;
