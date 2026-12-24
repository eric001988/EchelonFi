-- name: CreateSubscription :one
INSERT INTO engine.subscriptions (
    user_id, copy_account_id, copy_account_address, whale_address,
    signal_network, execution_network, status, copy_mode, follow_direction,
    fixed_margin_usdc, proportional_ratio, max_leverage, max_single_margin_ratio,
    max_open_slippage_bps, anti_knife_floor_bps, stop_loss_pct, take_profit_pct,
    daily_max_loss_pct, risk_preference, decision_enabled, allow_early_reduce,
    coin_account_routes, decoupled_coins, config_digest
)
VALUES (
    $1, $2, LOWER($3), LOWER($4),
    $5, $6, 'active', $7, $22,
    $8, $9, $10, $11,
    $12, $13, $14, sqlc.narg('take_profit_pct'),
    $15, $16, $17, $18,
    $19, $20, $21
)
RETURNING *;

-- name: GetSubscriptionByID :one
SELECT * FROM engine.subscriptions WHERE id = $1;

-- name: ListActiveWhales :many
SELECT DISTINCT signal_network, whale_address
FROM engine.subscriptions
WHERE status = 'active'
ORDER BY signal_network ASC, whale_address ASC;

-- name: ListActiveSubscriptionsBySignalWhale :many
SELECT * FROM engine.subscriptions
WHERE signal_network = $1
  AND whale_address = LOWER($2)
  AND status = 'active'
ORDER BY created_at ASC;

-- name: ListRiskReducingSubscriptionsBySignalWhale :many
SELECT * FROM engine.subscriptions
WHERE signal_network = $1
  AND whale_address = LOWER($2)
  AND status IN ('active', 'paused', 'circuit_broken')
ORDER BY created_at ASC;

-- name: ListSubscriptionsByUser :many
SELECT * FROM engine.subscriptions
WHERE user_id = $1
ORDER BY updated_at DESC;

-- name: UpdateSubscriptionRisk :one
UPDATE engine.subscriptions
SET max_leverage = $3,
    max_single_margin_ratio = $4,
    max_open_slippage_bps = $5,
    anti_knife_floor_bps = $6,
    stop_loss_pct = $7,
    take_profit_pct = sqlc.narg('take_profit_pct'),
    daily_max_loss_pct = $8,
    risk_preference = $9,
    decision_enabled = $10,
    allow_early_reduce = $11,
    config_digest = $12,
    updated_at = NOW()
WHERE id = $1 AND user_id = $2
RETURNING *;

-- name: UpdateSubscriptionStatus :one
UPDATE engine.subscriptions
SET status = $3,
    updated_at = NOW()
WHERE id = $1 AND user_id = $2
RETURNING *;

-- name: UpdateSubscriptionCoinRoutes :one
UPDATE engine.subscriptions
SET coin_account_routes = $2,
    updated_at = NOW()
WHERE id = $1
RETURNING *;
