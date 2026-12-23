-- name: CreateUser :one
INSERT INTO vault.users (login_address, privy_user_id, role, status)
VALUES (LOWER($1), sqlc.narg('privy_user_id'), $2, 'active')
ON CONFLICT (login_address) DO UPDATE
SET privy_user_id = COALESCE(EXCLUDED.privy_user_id, vault.users.privy_user_id),
    updated_at = NOW()
RETURNING *;

-- name: GetUserByID :one
SELECT * FROM vault.users WHERE id = $1;

-- name: GetUserByLoginAddress :one
SELECT * FROM vault.users WHERE login_address = LOWER($1);

-- name: UpdateUserRole :one
UPDATE vault.users
SET role = $2,
    updated_at = NOW()
WHERE id = $1
RETURNING *;

-- name: SyncAdminWallets :exec
UPDATE vault.users
SET role = CASE
        WHEN LOWER(login_address) = ANY($1::text[]) THEN 'admin'
        ELSE 'user'
    END,
    updated_at = NOW()
WHERE role IN ('admin', 'user')
  AND role IS DISTINCT FROM CASE
        WHEN LOWER(login_address) = ANY($1::text[]) THEN 'admin'
        ELSE 'user'
    END;

-- name: InsertSiweNonce :one
INSERT INTO vault.siwe_nonces (nonce, address, chain_id, expires_at)
VALUES ($1, LOWER($2), $3, $4)
RETURNING *;

-- name: ConsumeSiweNonce :one
UPDATE vault.siwe_nonces
SET consumed_at = NOW()
WHERE nonce = $1
  AND address = LOWER($2)
  AND consumed_at IS NULL
  AND expires_at > NOW()
RETURNING *;

-- name: UpsertAccount :one
INSERT INTO vault.accounts (user_id, account_type, address, privy_wallet_id, derivation_index, network, status)
VALUES ($1, $2, LOWER($3), sqlc.narg('privy_wallet_id'), $4, $5, 'active')
ON CONFLICT (address, network) DO UPDATE
SET privy_wallet_id = COALESCE(EXCLUDED.privy_wallet_id, vault.accounts.privy_wallet_id),
    updated_at = NOW()
RETURNING *;

-- name: ListAccountsByUser :many
SELECT * FROM vault.accounts
WHERE user_id = $1 AND network = $2
ORDER BY account_type ASC, derivation_index ASC;

-- name: InsertTransferOrGet :one
INSERT INTO vault.transfers (
    user_id, idempotency_key, transfer_type, from_address, to_address,
    amount_usdc, network, status, tx_hash, error_message
)
VALUES ($1, $2, $3, LOWER($4), LOWER($5), $6, $7, $8, sqlc.narg('tx_hash'), sqlc.narg('error_message'))
ON CONFLICT (user_id, idempotency_key) DO NOTHING
RETURNING *;

-- name: ListTransfersByUser :many
SELECT * FROM vault.transfers
WHERE user_id = $1
ORDER BY created_at DESC
LIMIT $2 OFFSET $3;

-- name: ListActiveAgentKeysView :many
SELECT
    agent_key_id,
    account_id,
    account_address,
    network,
    agent_address,
    key_id,
    encrypted_private_key,
    valid_until,
    fence_token,
    updated_at
FROM vault.v_active_agent_keys
WHERE network = $1 AND account_address = LOWER($2);

-- name: ListExpiringActiveAgentKeys :many
SELECT * FROM vault.agent_keys
WHERE status = 'active'
  AND valid_until < $1
ORDER BY valid_until ASC
LIMIT $2;

-- name: SupersedeActiveAgentKey :exec
UPDATE vault.agent_keys
SET status = 'superseded',
    updated_at = NOW()
WHERE account_id = $1
  AND network = $2
  AND status = 'active';

-- name: InsertActiveAgentKey :one
INSERT INTO vault.agent_keys (
    account_id, account_address, network, agent_address, agent_name,
    key_id, encrypted_private_key, valid_until, status, fence_token, rotated_from_id
)
VALUES ($1, LOWER($2), $3, LOWER($4), $5, $6, $7, $8, 'active', $9, sqlc.narg('rotated_from_id'))
RETURNING *;

-- name: ClaimAgentRenewLease :one
INSERT INTO vault.agent_renew_leases (
    account_id, network, phase, fence_token, lease_owner, lease_expires_at, attempts, updated_at
)
VALUES ($1, $2, 'idle', 1, $3, NOW() + make_interval(secs => $4::int), 1, NOW())
ON CONFLICT (account_id) DO UPDATE
SET fence_token = vault.agent_renew_leases.fence_token + 1,
    lease_owner = EXCLUDED.lease_owner,
    lease_expires_at = NOW() + make_interval(secs => $4::int),
    attempts = vault.agent_renew_leases.attempts + 1,
    updated_at = NOW()
WHERE vault.agent_renew_leases.lease_expires_at IS NULL
   OR vault.agent_renew_leases.lease_expires_at < NOW()
   OR vault.agent_renew_leases.lease_owner = EXCLUDED.lease_owner
RETURNING *;

-- name: StageAgentRenewPending :one
UPDATE vault.agent_renew_leases
SET phase = 'staged',
    idempotency_key = $3,
    pending_agent_address = LOWER($4),
    pending_agent_name = $5,
    pending_key_id = $6,
    pending_ciphertext = $7,
    pending_valid_until = $8,
    lease_expires_at = NOW() + make_interval(secs => $9::int),
    updated_at = NOW()
WHERE account_id = $1 AND fence_token = $2
RETURNING *;

-- name: FinishAgentRenewLease :one
UPDATE vault.agent_renew_leases
SET phase = 'succeeded',
    lease_owner = NULL,
    lease_expires_at = NULL,
    idempotency_key = NULL,
    pending_agent_address = NULL,
    pending_agent_name = NULL,
    pending_key_id = NULL,
    pending_ciphertext = NULL,
    pending_valid_until = NULL,
    attempts = 0,
    next_retry_at = NULL,
    last_error = NULL,
    updated_at = NOW()
WHERE account_id = $1 AND fence_token = $2
RETURNING *;

-- name: ListDueAgentRenewLeases :many
SELECT * FROM vault.agent_renew_leases
WHERE phase IN ('staged', 'approving', 'verifying', 'failed')
  AND (next_retry_at IS NULL OR next_retry_at <= NOW())
  AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
ORDER BY next_retry_at ASC NULLS FIRST
LIMIT $1;

-- name: GetAccountByID :one
SELECT * FROM vault.accounts
WHERE id = $1;

-- name: UpdateTransferResult :one
UPDATE vault.transfers
SET status = $2,
    tx_hash = sqlc.narg('tx_hash'),
    error_message = sqlc.narg('error_message'),
    updated_at = $3
WHERE id = $1
RETURNING *;

-- name: GetRenewLease :one
SELECT * FROM vault.agent_renew_leases
WHERE account_id = $1;

-- name: RenewLeaseHeartbeat :one
UPDATE vault.agent_renew_leases
SET lease_expires_at = $4,
    updated_at = NOW()
WHERE account_id = $1
  AND lease_owner = $2
  AND fence_token = $3
RETURNING *;

-- name: UpdateRenewPhase :one
UPDATE vault.agent_renew_leases
SET phase = $4,
    updated_at = $5
WHERE account_id = $1
  AND lease_owner = $2
  AND fence_token = $3
RETURNING *;

-- name: MarkRenewFailed :one
UPDATE vault.agent_renew_leases
SET phase = 'failed',
    lease_owner = NULL,
    lease_expires_at = NULL,
    attempts = $4,
    next_retry_at = $5,
    last_error = $6,
    updated_at = $7
WHERE account_id = $1
  AND lease_owner = $2
  AND fence_token = $3
RETURNING *;
