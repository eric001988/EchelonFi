-- name: InsertSignalOnConflictDoNothing :one
INSERT INTO engine.signals (
    signal_network, whale_address, coin, source_tid, leg_seq,
    signal_kind, side, whale_px, whale_sz, closed_pnl_usdc,
    signal_time_ms, ingested_at_ms, ingest_source, dispatch_lane,
    dispatch_status, contract_digest, outbox_event_id, raw_payload
)
VALUES (
    $1, LOWER($2), $3, $4, $5,
    $6, $7, $8, $9, $10,
    $11, $12, $13, $14,
    $15, $16, sqlc.narg('outbox_event_id'), $17
)
ON CONFLICT (signal_network, whale_address, coin, source_tid, leg_seq) DO NOTHING
RETURNING *;

-- name: UpdateSignalDispatchStatus :exec
UPDATE engine.signals
SET dispatch_status = $2,
    updated_at = NOW()
WHERE id = $1;

-- name: ListRecentSignalsByWhale :many
SELECT * FROM engine.signals
WHERE signal_network = $1
  AND whale_address = LOWER($2)
ORDER BY signal_time_ms DESC
LIMIT $3;

-- name: InsertOrder :one
INSERT INTO engine.orders (
    subscription_id, signal_id, execution_network, account_addr, coin,
    leg, leg_seq, side, order_type, reduce_only, cloid,
    observed_open_epoch, effective_slippage_bps, slippage_source,
    limit_px, requested_sz, status, cross_network_mode, config_digest, decision_id
)
VALUES (
    $1, $2, $3, LOWER($4), $5,
    $6, $7, $8, $9, $10, LOWER($11),
    sqlc.narg('observed_open_epoch'), sqlc.narg('effective_slippage_bps'), sqlc.narg('slippage_source'),
    $12, $13, $14, $15, $16, sqlc.narg('decision_id')
)
RETURNING *;

-- name: InsertOrderOnConflictDoNothing :one
INSERT INTO engine.orders (
    subscription_id, signal_id, execution_network, account_addr, coin,
    leg, leg_seq, side, order_type, reduce_only, cloid,
    observed_open_epoch, effective_slippage_bps, slippage_source,
    limit_px, requested_sz, status, cross_network_mode, config_digest, decision_id
)
VALUES (
    $1, $2, $3, LOWER($4), $5,
    $6, $7, $8, $9, $10, LOWER($11),
    sqlc.narg('observed_open_epoch'), sqlc.narg('effective_slippage_bps'), sqlc.narg('slippage_source'),
    $12, $13, $14, $15, $16, sqlc.narg('decision_id')
)
ON CONFLICT (cloid) DO NOTHING
RETURNING *;

-- name: GetOrderByCloid :one
SELECT * FROM engine.orders WHERE cloid = LOWER($1);

-- name: AdvanceOrderStatusCAS :one
UPDATE engine.orders
SET status = $3,
    hl_oid = COALESCE(sqlc.narg('hl_oid'), hl_oid),
    filled_sz = COALESCE(sqlc.narg('filled_sz'), filled_sz),
    avg_fill_px = COALESCE(sqlc.narg('avg_fill_px'), avg_fill_px),
    error_code = COALESCE(sqlc.narg('error_code'), error_code),
    error_message = COALESCE(sqlc.narg('error_message'), error_message),
    updated_at = NOW()
WHERE id = $1 AND status = $2
RETURNING *;

-- name: RecordOrderSubmitting :one
UPDATE engine.orders
SET status = 'SUBMITTING',
    fence_token = $3,
    expires_after_ms = $4,
    updated_at = NOW()
WHERE id = $1 AND status = $2
RETURNING *;

-- name: ListPendingVerifyOrders :many
SELECT * FROM engine.orders
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3
  AND status IN ('SUBMITTING', 'SUBMITTED_PENDING_VERIFY')
ORDER BY updated_at ASC;

-- name: HasPendingSubmittingOrVerifyForAccount :one
SELECT EXISTS (
    SELECT 1 FROM engine.orders
    WHERE execution_network = $1
      AND account_addr = LOWER($2)
      AND status IN ('SUBMITTING', 'SUBMITTED_PENDING_VERIFY')
) AS has_pending;

-- name: ListOrdersBySubscription :many
SELECT * FROM engine.orders
WHERE subscription_id = $1
ORDER BY created_at DESC
LIMIT $2 OFFSET $3;

-- name: InsertExecutionOnConflictDoNothing :one
INSERT INTO engine.executions (
    order_id, subscription_id, execution_network, account_addr, coin,
    side, px, sz, fee_usdc, builder_fee_usdc, hl_tid, executed_at
)
VALUES (
    $1, $2, $3, LOWER($4), $5,
    $6, $7, $8, $9, $10, $11, $12
)
ON CONFLICT (execution_network, account_addr, coin, hl_tid) DO NOTHING
RETURNING *;

-- name: ListExecutionsBySubscription :many
SELECT * FROM engine.executions
WHERE subscription_id = $1
ORDER BY executed_at DESC
LIMIT $2 OFFSET $3;
