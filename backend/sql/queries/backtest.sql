-- name: InsertBacktestJobOrGet :one
INSERT INTO backtest.jobs (
    user_id, idempotency_key, name, network, dataset_split,
    window_start_ms, window_end_ms, config_snapshot
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (user_id, idempotency_key) DO NOTHING
RETURNING *;

-- name: GetBacktestJob :one
SELECT * FROM backtest.jobs WHERE id = $1;

-- name: GetBacktestJobByUserAndIdempotencyKey :one
SELECT * FROM backtest.jobs
WHERE user_id = $1 AND idempotency_key = $2;

-- name: ListBacktestJobsByUser :many
SELECT * FROM backtest.jobs
WHERE user_id = $1
ORDER BY created_at DESC
LIMIT $2 OFFSET $3;

-- name: ClaimBacktestJobs :many
UPDATE backtest.jobs
SET status = 'running',
    owner_instance_id = $1,
    lease_expires_at = NOW() + make_interval(secs => $2::int),
    state_epoch = state_epoch + 1,
    started_at = COALESCE(started_at, NOW()),
    updated_at = NOW()
WHERE id IN (
    SELECT id
    FROM backtest.jobs
    WHERE status = 'created'
       OR (status = 'running' AND (owner_instance_id IS NULL OR lease_expires_at < NOW()))
    ORDER BY created_at ASC
    LIMIT $3
    FOR UPDATE SKIP LOCKED
)
RETURNING *;

-- name: RenewBacktestJobLease :one
UPDATE backtest.jobs
SET lease_expires_at = NOW() + make_interval(secs => $4::int),
    updated_at = NOW()
WHERE id = $1 AND owner_instance_id = $2 AND state_epoch = $3
RETURNING *;

-- name: ReleaseBacktestJobOnDrain :exec
UPDATE backtest.jobs
SET owner_instance_id = NULL,
    lease_expires_at = NULL,
    updated_at = NOW()
WHERE id = $1 AND owner_instance_id = $2 AND state_epoch = $3;

-- name: UpdateBacktestJobProgress :one
UPDATE backtest.jobs
SET progress_pct = $3,
    processed_events = $4,
    total_events_est = COALESCE(sqlc.narg('total_events_est'), total_events_est),
    updated_at = NOW()
WHERE id = $1 AND state_epoch = $2 AND status = 'running'
RETURNING *;

-- name: UpdateBacktestJobTerminal :one
UPDATE backtest.jobs
SET status = $3,
    state_epoch = state_epoch + 1,
    owner_instance_id = NULL,
    lease_expires_at = NULL,
    artifact_path = COALESCE(sqlc.narg('artifact_path'), artifact_path),
    summary_metrics = COALESCE(sqlc.narg('summary_metrics'), summary_metrics),
    error_message = COALESCE(sqlc.narg('error_message'), error_message),
    completed_at = CASE WHEN $3 IN ('completed', 'cancelled', 'failed') THEN NOW() ELSE completed_at END,
    updated_at = NOW()
WHERE id = $1
  AND state_epoch = $2
  AND (
    $3 NOT IN ('completed', 'failed')
    OR status = 'running'
  )
RETURNING *;

-- name: UpsertBacktestCheckpoint :one
INSERT INTO backtest.job_checkpoints (
    job_id, state_epoch, cursor_time_ms, cursor_signal_id,
    processed_events, portfolio_state, metrics_acc, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
ON CONFLICT (job_id) DO UPDATE
SET state_epoch = EXCLUDED.state_epoch,
    cursor_time_ms = EXCLUDED.cursor_time_ms,
    cursor_signal_id = EXCLUDED.cursor_signal_id,
    processed_events = EXCLUDED.processed_events,
    portfolio_state = EXCLUDED.portfolio_state,
    metrics_acc = EXCLUDED.metrics_acc,
    updated_at = NOW()
WHERE backtest.job_checkpoints.state_epoch <= EXCLUDED.state_epoch
RETURNING *;

-- name: GetBacktestCheckpoint :one
SELECT * FROM backtest.job_checkpoints WHERE job_id = $1;

-- name: InsertBacktestJobEvent :one
INSERT INTO backtest.job_events (job_id, event_type, payload_json)
VALUES ($1, $2, $3)
RETURNING *;

-- name: ListBacktestJobEventsAfter :many
SELECT * FROM backtest.job_events
WHERE job_id = $1 AND seq > $2
ORDER BY seq ASC
LIMIT $3;

-- name: GetBacktestTradeEventBySignalID :one
SELECT * FROM backtest.job_events
WHERE job_id = $1
  AND event_type = 'trade_simulated'
  AND payload_json->>'signal_id' = sqlc.arg('signal_id')::text
ORDER BY seq DESC
LIMIT 1;
