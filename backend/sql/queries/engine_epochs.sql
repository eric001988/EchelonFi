-- name: ReadObservedOpenEpoch :one
SELECT open_epoch, pending_risk_cnt, fence_token, lease_owner, lease_expires_at
FROM engine.position_epochs
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3;

-- name: EnsurePositionEpochRow :one
INSERT INTO engine.position_epochs (execution_network, account_addr, coin)
VALUES ($1, LOWER($2), $3)
ON CONFLICT (execution_network, account_addr, coin) DO UPDATE
SET updated_at = engine.position_epochs.updated_at
RETURNING *;

-- name: AcquireRiskReducingFence :one
INSERT INTO engine.position_epochs (
    execution_network, account_addr, coin, open_epoch, pending_risk_cnt, fence_token,
    lease_owner, lease_expires_at, updated_at
)
VALUES (
    $1, LOWER($2), $3, 1, 1, 1,
    $4, NOW() + make_interval(secs => $5::int), NOW()
)
ON CONFLICT (execution_network, account_addr, coin) DO UPDATE
SET open_epoch = engine.position_epochs.open_epoch + 1,
    pending_risk_cnt = CASE
        WHEN engine.position_epochs.lease_expires_at IS NOT NULL
         AND engine.position_epochs.lease_expires_at < NOW()
        THEN 1
        WHEN engine.position_epochs.lease_expires_at IS NULL
          OR engine.position_epochs.lease_owner = EXCLUDED.lease_owner
        THEN engine.position_epochs.pending_risk_cnt + 1
        ELSE engine.position_epochs.pending_risk_cnt
    END,
    fence_token = CASE
        WHEN engine.position_epochs.lease_expires_at IS NULL
          OR engine.position_epochs.lease_expires_at < NOW()
          OR engine.position_epochs.lease_owner = EXCLUDED.lease_owner
        THEN engine.position_epochs.fence_token + 1
        ELSE engine.position_epochs.fence_token
    END,
    lease_owner = CASE
        WHEN engine.position_epochs.lease_expires_at IS NULL
          OR engine.position_epochs.lease_expires_at < NOW()
          OR engine.position_epochs.lease_owner = EXCLUDED.lease_owner
        THEN EXCLUDED.lease_owner
        ELSE engine.position_epochs.lease_owner
    END,
    lease_expires_at = CASE
        WHEN engine.position_epochs.lease_expires_at IS NULL
          OR engine.position_epochs.lease_expires_at < NOW()
          OR engine.position_epochs.lease_owner = EXCLUDED.lease_owner
        THEN NOW() + make_interval(secs => $5::int)
        ELSE engine.position_epochs.lease_expires_at
    END,
    updated_at = NOW()
RETURNING *;

-- name: AcquireOpenFenceIfFresh :one
UPDATE engine.position_epochs
SET fence_token = fence_token + 1,
    lease_owner = $4,
    lease_expires_at = NOW() + make_interval(secs => $6::int),
    updated_at = NOW()
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3
  AND open_epoch = $5
  AND pending_risk_cnt = 0
  AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
RETURNING open_epoch, pending_risk_cnt, fence_token, lease_owner, lease_expires_at;

-- name: RenewEpochLease :one
UPDATE engine.position_epochs
SET lease_expires_at = NOW() + make_interval(secs => $6::int),
    updated_at = NOW()
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3
  AND lease_owner = $4
  AND fence_token = $5
RETURNING open_epoch, pending_risk_cnt, fence_token, lease_owner, lease_expires_at;

-- name: ReleaseEpochLease :one
UPDATE engine.position_epochs
SET lease_owner = NULL,
    lease_expires_at = NULL,
    pending_risk_cnt = CASE
        WHEN $6::boolean THEN GREATEST(pending_risk_cnt - 1, 0)
        ELSE pending_risk_cnt
    END,
    updated_at = NOW()
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3
  AND lease_owner = $4
  AND fence_token = $5
RETURNING open_epoch, pending_risk_cnt, fence_token, updated_at;

-- name: DecrementPendingRiskCount :exec
UPDATE engine.position_epochs
SET pending_risk_cnt = GREATEST(pending_risk_cnt - 1, 0),
    updated_at = NOW()
WHERE execution_network = $1
  AND account_addr = LOWER($2)
  AND coin = $3;
