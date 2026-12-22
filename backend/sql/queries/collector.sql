-- name: ClaimShardLease :one
INSERT INTO collector.shard_leases (
    shard_id, service_name, shard_index, shard_count, network,
    owner, fence_token, handover_at, lease_expires_at, updated_at
)
VALUES (
    $1, $2, $3, $4, $5,
    $6, 1, NOW(), NOW() + make_interval(secs => $7::int), NOW()
)
ON CONFLICT (shard_id) DO UPDATE
SET draining_owner = CASE
        WHEN collector.shard_leases.owner IS NOT NULL
         AND collector.shard_leases.owner <> EXCLUDED.owner
        THEN collector.shard_leases.owner
        ELSE collector.shard_leases.draining_owner
    END,
    owner = EXCLUDED.owner,
    shard_count = EXCLUDED.shard_count,
    standby_owner = NULL,
    fence_token = collector.shard_leases.fence_token + 1,
    handover_at = NOW(),
    lease_expires_at = NOW() + make_interval(secs => $7::int),
    updated_at = NOW()
WHERE collector.shard_leases.lease_expires_at IS NULL
   OR collector.shard_leases.lease_expires_at < NOW()
   OR collector.shard_leases.owner = EXCLUDED.owner
RETURNING *;

-- name: RenewShardLease :one
UPDATE collector.shard_leases
SET lease_expires_at = NOW() + make_interval(secs => $4::int),
    assigned_coins = $5,
    updated_at = NOW()
WHERE shard_id = $1
  AND owner = $2
  AND fence_token = $3
RETURNING *;

-- name: ClearShardDrainingOwner :exec
UPDATE collector.shard_leases
SET draining_owner = NULL,
    updated_at = NOW()
WHERE shard_id = $1
  AND draining_owner = $2;

-- name: CountActiveShardHandovers :one
SELECT COUNT(*)::bigint
FROM collector.shard_leases
WHERE service_name = $1
  AND draining_owner IS NOT NULL
  AND handover_at > NOW() - INTERVAL '15 seconds';

-- name: GetSyncWatermark :one
SELECT * FROM collector.sync_watermarks
WHERE task_type = $1 AND network = $2 AND scope_key = $3;

-- name: AdvanceSyncWatermarkMonotonic :one
INSERT INTO collector.sync_watermarks (
    task_type, network, scope_key, last_synced_time_ms,
    earliest_covered_time_ms, status, records_synced_total,
    last_run_finished_at, updated_at
)
VALUES ($1, $2, $3, $4, sqlc.narg('earliest_covered_time_ms'), 'ok', $5, NOW(), NOW())
ON CONFLICT (task_type, network, scope_key) DO UPDATE
SET last_synced_time_ms = GREATEST(
        COALESCE(collector.sync_watermarks.last_synced_time_ms, 0),
        COALESCE(EXCLUDED.last_synced_time_ms, 0)
    ),
    earliest_covered_time_ms = CASE
        WHEN collector.sync_watermarks.earliest_covered_time_ms IS NULL THEN EXCLUDED.earliest_covered_time_ms
        WHEN EXCLUDED.earliest_covered_time_ms IS NULL THEN collector.sync_watermarks.earliest_covered_time_ms
        ELSE LEAST(collector.sync_watermarks.earliest_covered_time_ms, EXCLUDED.earliest_covered_time_ms)
    END,
    status = 'ok',
    consecutive_failures = 0,
    records_synced_total = collector.sync_watermarks.records_synced_total + EXCLUDED.records_synced_total,
    last_run_finished_at = NOW(),
    last_error = NULL,
    updated_at = NOW()
RETURNING *;

-- name: MarkSyncWatermarkFailed :exec
UPDATE collector.sync_watermarks
SET status = 'failed',
    consecutive_failures = consecutive_failures + 1,
    last_error = $4,
    last_run_finished_at = NOW(),
    updated_at = NOW()
WHERE task_type = $1 AND network = $2 AND scope_key = $3;

-- name: UpsertUniverseCoin :one
INSERT INTO collector.slice_universe_coins (
    network, coin, tier, asset_class, dex, market_type,
    is_active, is_delisted, day_ntl_vlm_usd, open_interest_usd,
    max_leverage, sz_decimals, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, sqlc.narg('max_leverage'), sqlc.narg('sz_decimals'), NOW())
ON CONFLICT (network, coin) DO UPDATE
SET tier = EXCLUDED.tier,
    asset_class = EXCLUDED.asset_class,
    dex = EXCLUDED.dex,
    market_type = EXCLUDED.market_type,
    is_active = EXCLUDED.is_active,
    is_delisted = EXCLUDED.is_delisted,
    day_ntl_vlm_usd = EXCLUDED.day_ntl_vlm_usd,
    open_interest_usd = EXCLUDED.open_interest_usd,
    max_leverage = EXCLUDED.max_leverage,
    sz_decimals = EXCLUDED.sz_decimals,
    updated_at = NOW()
RETURNING *;

-- name: ListActiveUniverseCoins :many
SELECT * FROM collector.slice_universe_coins
WHERE network = $1 AND is_active = TRUE AND is_delisted = FALSE
ORDER BY day_ntl_vlm_usd DESC, coin ASC;

-- name: ListIntelSources :many
SELECT * FROM collector.intel_source_registry
ORDER BY source_category ASC, source_key ASC;

-- name: UpdateIntelSourceHealth :exec
UPDATE collector.intel_source_registry
SET last_success_at = CASE WHEN $2::boolean THEN NOW() ELSE last_success_at END,
    last_error_at = CASE WHEN $2::boolean THEN last_error_at ELSE NOW() END,
    last_error = CASE WHEN $2::boolean THEN NULL ELSE sqlc.narg('last_error') END,
    consecutive_failures = CASE WHEN $2::boolean THEN 0 ELSE consecutive_failures + 1 END,
    total_items_synced = total_items_synced + $3,
    updated_at = NOW()
WHERE source_key = $1;

-- name: ListActiveIntelCategories :many
SELECT * FROM collector.intel_category_taxonomy
WHERE is_active = TRUE
ORDER BY event_category ASC;

-- name: ListActiveIntelAssetAliases :many
SELECT * FROM collector.intel_asset_aliases
WHERE network = $1 AND is_active = TRUE
ORDER BY lang ASC, priority ASC, alias_normalized ASC;
