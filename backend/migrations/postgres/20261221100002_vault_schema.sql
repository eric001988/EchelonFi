-- +goose Up
-- vault schema：承接并替代旧 account.*，实现金库主密钥材料隔离与 30d Agent 自动续签租约
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS vault.users (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    login_address  TEXT NOT NULL UNIQUE CHECK (login_address = lower(login_address)),
    privy_user_id  TEXT UNIQUE,
    role           TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vault.siwe_nonces (
    nonce        TEXT PRIMARY KEY,
    address      TEXT NOT NULL CHECK (address = lower(address)),
    chain_id     INTEGER NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    consumed_at  TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vault.accounts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES vault.users(id) ON DELETE RESTRICT,
    account_type     TEXT NOT NULL CHECK (account_type IN ('funding', 'copy_isolated')),
    address          TEXT NOT NULL CHECK (address = lower(address)),
    privy_wallet_id  TEXT,
    derivation_index INTEGER NOT NULL DEFAULT 0 CHECK (derivation_index >= 0),
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reclaiming', 'retired')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (address, network),
    UNIQUE (user_id, account_type, derivation_index, network)
);

CREATE TABLE IF NOT EXISTS vault.transfers (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES vault.users(id) ON DELETE RESTRICT,
    idempotency_key  TEXT NOT NULL,
    transfer_type    TEXT NOT NULL CHECK (transfer_type IN ('deposit', 'internal_transfer', 'withdraw')),
    from_address     TEXT NOT NULL CHECK (from_address = lower(from_address)),
    to_address       TEXT NOT NULL CHECK (to_address = lower(to_address)),
    amount_usdc      NUMERIC(28, 10) NOT NULL CHECK (amount_usdc > 0),
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    status           TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
    tx_hash          TEXT,
    error_message    TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS vault.agent_keys (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id             UUID NOT NULL REFERENCES vault.accounts(id) ON DELETE RESTRICT,
    account_address        TEXT NOT NULL CHECK (account_address = lower(account_address)),
    network                TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    agent_address          TEXT NOT NULL UNIQUE CHECK (agent_address = lower(agent_address)),
    agent_name             TEXT NOT NULL,
    key_id                 TEXT NOT NULL,
    encrypted_private_key  TEXT NOT NULL CHECK (encrypted_private_key LIKE 'aes256gcm:%'),
    valid_until            TIMESTAMPTZ NOT NULL,
    status                 TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'revoked', 'expired')),
    fence_token            BIGINT NOT NULL DEFAULT 1,
    rotated_from_id        UUID REFERENCES vault.agent_keys(id) ON DELETE SET NULL,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 仅供 copy-engine 读取的最小暴露只读视图（L3 与 L4 零直连）
CREATE OR REPLACE VIEW vault.v_active_agent_keys AS
SELECT
    ak.id              AS agent_key_id,
    ak.account_id,
    ak.account_address,
    ak.network,
    ak.agent_address,
    ak.key_id,
    ak.encrypted_private_key,
    ak.valid_until,
    ak.fence_token,
    ak.updated_at
FROM vault.agent_keys ak
WHERE ak.status = 'active'
  AND ak.valid_until > NOW();

CREATE TABLE IF NOT EXISTS vault.agent_renew_leases (
    account_id               UUID PRIMARY KEY REFERENCES vault.accounts(id) ON DELETE RESTRICT,
    network                  TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    phase                    TEXT NOT NULL CHECK (phase IN (
                               'idle', 'staged', 'approving', 'verifying', 'succeeded', 'failed'
                             )) DEFAULT 'idle',
    fence_token              BIGINT NOT NULL DEFAULT 0,
    lease_owner              TEXT,
    lease_expires_at         TIMESTAMPTZ,
    idempotency_key          TEXT,
    pending_agent_address    TEXT CHECK (pending_agent_address IS NULL OR pending_agent_address = lower(pending_agent_address)),
    pending_agent_name       TEXT,
    pending_key_id           TEXT,
    pending_ciphertext       TEXT CHECK (pending_ciphertext IS NULL OR pending_ciphertext LIKE 'aes256gcm:%'),
    pending_valid_until      TIMESTAMPTZ,
    attempts                 INTEGER NOT NULL DEFAULT 0,
    next_retry_at            TIMESTAMPTZ,
    last_error               TEXT,
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- +goose Down
DROP TABLE IF EXISTS vault.agent_renew_leases;
DROP VIEW IF EXISTS vault.v_active_agent_keys;
DROP TABLE IF EXISTS vault.agent_keys;
DROP TABLE IF EXISTS vault.transfers;
DROP TABLE IF EXISTS vault.accounts;
DROP TABLE IF EXISTS vault.siwe_nonces;
DROP TABLE IF EXISTS vault.users;
