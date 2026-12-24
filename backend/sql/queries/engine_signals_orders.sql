-- name: InsertSignalOnConflictDoNothing :one
INSERT INTO engine.signals (
    id, signal_network, whale_address, coin, source_tid, leg_seq,
    signal_kind, side, whale_px, whale_sz, closed_pnl_usdc,
    signal_time_ms, ingested_at_ms, ingest_source, dispatch_lane,
    dispatch_status, contract_digest, outbox_event_id, raw_payload
)
VALUES (
    $1, $2, LOWER($3), $4, $5, $6,
    $7, $8, $9, $10, $11,
    $12, $13, $14, $15,
    $16, $17, sqlc.narg('outbox_event_id'), $18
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

-- name: GetBusinessRevenueByNetwork :one
SELECT
    COUNT(*)::bigint AS execution_count,
    COALESCE(SUM(px * sz), 0)::numeric(28, 10) AS total_volume_usdc,
    COALESCE(SUM(fee_usdc), 0)::numeric(28, 10) AS total_fee_usdc,
    COALESCE(SUM(builder_fee_usdc), 0)::numeric(28, 10) AS total_builder_fee_usdc
FROM engine.executions
WHERE execution_network = $1
  AND executed_at >= $2;

-- name: GetActiveSubscriptionSummaryByNetwork :one
SELECT
    COUNT(*)::bigint AS active_subscriptions,
    COUNT(DISTINCT copy_account_address)::bigint AS unique_active_accounts,
    COALESCE(SUM(fixed_margin_usdc), 0)::numeric(28, 10) AS configured_margin_usdc
FROM engine.subscriptions
WHERE execution_network = $1
  AND status = 'active';

-- name: ListActiveSubscriptionAccountsByNetwork :many
SELECT DISTINCT LOWER(copy_account_address)::text AS account_addr
FROM engine.subscriptions
WHERE execution_network = $1
  AND status = 'active'
ORDER BY account_addr ASC
LIMIT 500;

-- name: UpsertUserBuilderApproval :exec
INSERT INTO engine.user_builder_approvals (
    execution_network, account_addr, builder_address,
    approved_max_fee, required_fee, status, checked_at
)
VALUES ($1, LOWER($2), LOWER($3), $4, $5, $6, NOW())
ON CONFLICT (execution_network, account_addr, builder_address) DO UPDATE
SET approved_max_fee = EXCLUDED.approved_max_fee,
    required_fee = EXCLUDED.required_fee,
    status = EXCLUDED.status,
    checked_at = NOW();

-- name: GetBuilderApprovalCoverage :one
SELECT
    COUNT(*) FILTER (WHERE status = 'approved_current')::bigint AS approved_current,
    COUNT(*) FILTER (WHERE status = 'approved_legacy')::bigint AS approved_legacy,
    COUNT(*) FILTER (WHERE status IN ('missing', 'insufficient_rate'))::bigint AS unapproved
FROM engine.user_builder_approvals
WHERE execution_network = $1
  AND builder_address = LOWER($2);
