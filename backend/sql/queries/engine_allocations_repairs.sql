-- name: UpsertPositionAllocation :one
INSERT INTO engine.position_allocations (
    execution_network, account_addr, coin, subscription_id,
    isolated_account_id, allocated_szi, avg_entry_px, realized_pnl_usdc,
    active_stop_loss_cloid, stop_loss_trigger_px, last_order_id,
    last_reconciled_at, drift_reason, updated_at
)
VALUES (
    $1, LOWER($2), $3, $4,
    sqlc.narg('isolated_account_id'), $5, $6, $7,
    sqlc.narg('active_stop_loss_cloid'), sqlc.narg('stop_loss_trigger_px'), sqlc.narg('last_order_id'),
    NOW(), sqlc.narg('drift_reason'), NOW()
)
ON CONFLICT (execution_network, account_addr, coin, subscription_id) DO UPDATE
SET isolated_account_id = COALESCE(EXCLUDED.isolated_account_id, engine.position_allocations.isolated_account_id),
    allocated_szi = EXCLUDED.allocated_szi,
    avg_entry_px = EXCLUDED.avg_entry_px,
    realized_pnl_usdc = engine.position_allocations.realized_pnl_usdc + EXCLUDED.realized_pnl_usdc,
    active_stop_loss_cloid = EXCLUDED.active_stop_loss_cloid,
    stop_loss_trigger_px = EXCLUDED.stop_loss_trigger_px,
    last_order_id = COALESCE(EXCLUDED.last_order_id, engine.position_allocations.last_order_id),
    last_reconciled_at = NOW(),
    drift_reason = EXCLUDED.drift_reason,
    updated_at = NOW()
RETURNING *;

-- name: SumAllocationsByAccountCoin :one
SELECT COALESCE(SUM(allocated_szi), 0)::numeric(28, 10) AS total_allocated_szi
FROM engine.position_allocations
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3;

-- name: ListOpenAllocationsByAccount :many
SELECT * FROM engine.position_allocations
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND allocated_szi <> 0
ORDER BY coin ASC, subscription_id ASC;

-- name: ZeroAllocationsForExternalClose :exec
UPDATE engine.position_allocations
SET allocated_szi = 0,
    active_stop_loss_cloid = NULL,
    stop_loss_trigger_px = NULL,
    drift_reason = 'external_close_detected',
    last_reconciled_at = NOW(),
    updated_at = NOW()
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3
  AND allocated_szi <> 0;

-- name: InsertStopLossRepairTask :one
INSERT INTO engine.stop_loss_repair_tasks (
    execution_network, subscription_id, account_addr, coin, source_order_id,
    remaining_sz, target_stop_px, side, last_error, next_retry_at
)
VALUES ($1, $2, LOWER($3), $4, $5, $6, $7, $8, sqlc.narg('last_error'), NOW())
ON CONFLICT (source_order_id) DO NOTHING
RETURNING *;

-- name: ClaimStopLossRepairTasks :many
UPDATE engine.stop_loss_repair_tasks
SET status = 'processing',
    attempt_count = attempt_count + 1,
    updated_at = NOW()
WHERE id IN (
    SELECT id
    FROM engine.stop_loss_repair_tasks
    WHERE (status = 'pending' AND next_retry_at <= NOW())
       OR (status = 'processing' AND updated_at < NOW() - INTERVAL '60 seconds')
    ORDER BY next_retry_at ASC
    LIMIT $1
    FOR UPDATE SKIP LOCKED
)
RETURNING *;

-- name: ResolveStopLossRepairTask :one
UPDATE engine.stop_loss_repair_tasks
SET status = $2,
    restored_cloid = sqlc.narg('restored_cloid'),
    last_error = NULL,
    updated_at = NOW()
WHERE id = $1
RETURNING *;

-- name: RetryOrEscalateStopLossRepairTask :one
UPDATE engine.stop_loss_repair_tasks
SET status = CASE WHEN attempt_count >= max_attempts THEN 'escalated_emergency' ELSE 'pending' END,
    last_error = $2,
    next_retry_at = NOW() + make_interval(secs => $3::int),
    updated_at = NOW()
WHERE id = $1
RETURNING *;

-- name: ListPendingRepairTasks :many
SELECT * FROM engine.stop_loss_repair_tasks
WHERE status IN ('pending', 'processing')
ORDER BY next_retry_at ASC, created_at ASC
LIMIT $1;

-- name: InsertReclaimTask :one
INSERT INTO engine.reclaim_tasks (
    execution_network, user_id, source_account_id, source_account_address,
    target_funding_address, trigger_order_id, idempotency_key
)
VALUES ($1, $2, $3, LOWER($4), LOWER($5), sqlc.narg('trigger_order_id'), $6)
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING *;

-- name: ClaimReclaimTasks :many
UPDATE engine.reclaim_tasks
SET status = 'in_progress',
    attempt_count = attempt_count + 1,
    updated_at = NOW()
WHERE id IN (
    SELECT id
    FROM engine.reclaim_tasks
    WHERE (status = 'pending' AND next_retry_at <= NOW())
       OR (status = 'in_progress' AND updated_at < NOW() - INTERVAL '60 seconds')
    ORDER BY next_retry_at ASC
    LIMIT $1
    FOR UPDATE SKIP LOCKED
)
RETURNING *;

-- name: CompleteReclaimTask :one
UPDATE engine.reclaim_tasks
SET status = $2,
    reclaimed_amount_usdc = sqlc.narg('reclaimed_amount_usdc'),
    transfer_tx_hash = sqlc.narg('transfer_tx_hash'),
    last_error = NULL,
    updated_at = NOW()
WHERE id = $1
RETURNING *;

-- name: RetryOrEscalateReclaimTask :one
UPDATE engine.reclaim_tasks
SET status = CASE WHEN attempt_count >= max_attempts THEN 'manual_required' ELSE 'pending' END,
    last_error = $2,
    next_retry_at = NOW() + make_interval(secs => $3::int),
    updated_at = NOW()
WHERE id = $1
RETURNING *;
