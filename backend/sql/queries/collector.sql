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
    is_truncated, reached_genesis, next_retry_at,
    last_run_finished_at, updated_at
)
VALUES (
    $1, $2, $3, $4, sqlc.narg('earliest_covered_time_ms'), 'ok', $5,
    $6::boolean, $7::boolean, NULL,
    NOW(), NOW()
)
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
    is_truncated = EXCLUDED.is_truncated,
    reached_genesis = collector.sync_watermarks.reached_genesis OR EXCLUDED.reached_genesis,
    next_retry_at = NULL,
    records_synced_total = collector.sync_watermarks.records_synced_total + EXCLUDED.records_synced_total,
    last_run_finished_at = NOW(),
    last_error = NULL,
    updated_at = NOW()
RETURNING *;

-- name: MarkSyncWatermarkFailed :exec
INSERT INTO collector.sync_watermarks (
    task_type, network, scope_key, status, consecutive_failures,
    last_error, next_retry_at, last_run_finished_at, updated_at
)
VALUES (
    $1, $2, $3, 'failed', 1,
    $4, NOW() + INTERVAL '30 seconds', NOW(), NOW()
)
ON CONFLICT (task_type, network, scope_key) DO UPDATE
SET status = 'failed',
    consecutive_failures = collector.sync_watermarks.consecutive_failures + 1,
    last_error = EXCLUDED.last_error,
    next_retry_at = NOW() + make_interval(secs => LEAST(3600, 30 * (1 << LEAST(collector.sync_watermarks.consecutive_failures, 7)))::int),
    last_run_finished_at = NOW(),
    updated_at = NOW();

-- name: ListSyncWatermarks :many
SELECT * FROM collector.sync_watermarks
WHERE ($1::text = '' OR task_type = $1)
  AND ($2::text = '' OR network = $2)
  AND ($3::text = '' OR status = $3)
ORDER BY updated_at DESC
LIMIT $4 OFFSET $5;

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

-- name: UpsertPipelineProgress :exec
INSERT INTO collector.pipeline_progress (
    pipeline_key, service_name, network, status, unit,
    completed, denominator, truncated_count, failed_count,
    rate_per_min, eta_seconds, rate_limit_reason, backoff_until,
    last_error, last_cycle_at, meta_json, updated_at
)
VALUES (
    $1, $2, $3, $4, $5,
    $6, sqlc.narg('denominator'), $7, $8,
    $9, sqlc.narg('eta_seconds'), sqlc.narg('rate_limit_reason'), sqlc.narg('backoff_until'),
    sqlc.narg('last_error'), sqlc.narg('last_cycle_at'), $10, NOW()
)
ON CONFLICT (pipeline_key) DO UPDATE
SET service_name = EXCLUDED.service_name,
    network = EXCLUDED.network,
    status = EXCLUDED.status,
    unit = EXCLUDED.unit,
    completed = EXCLUDED.completed,
    denominator = EXCLUDED.denominator,
    truncated_count = EXCLUDED.truncated_count,
    failed_count = EXCLUDED.failed_count,
    rate_per_min = EXCLUDED.rate_per_min,
    eta_seconds = EXCLUDED.eta_seconds,
    rate_limit_reason = EXCLUDED.rate_limit_reason,
    backoff_until = EXCLUDED.backoff_until,
    last_error = EXCLUDED.last_error,
    last_cycle_at = COALESCE(EXCLUDED.last_cycle_at, collector.pipeline_progress.last_cycle_at),
    meta_json = EXCLUDED.meta_json,
    updated_at = NOW();

-- name: ListPipelineProgress :many
SELECT * FROM collector.pipeline_progress
ORDER BY pipeline_key ASC;

-- name: CountActiveUniverseCoins :one
SELECT COUNT(*)::bigint FROM collector.slice_universe_coins
WHERE network = $1 AND is_active = TRUE AND is_delisted = FALSE;

-- name: GetSyncWatermarkAggregates :many
SELECT
    task_type,
    COUNT(*) FILTER (WHERE status = 'ok')::bigint AS ok_count,
    COUNT(*) FILTER (WHERE status = 'failed')::bigint AS failed_count,
    COUNT(*) FILTER (WHERE is_truncated = TRUE)::bigint AS truncated_count,
    COUNT(*) FILTER (WHERE next_retry_at IS NOT NULL AND next_retry_at > NOW())::bigint AS backoff_count,
    COALESCE(SUM(records_synced_total), 0)::bigint AS total_records,
    MAX(updated_at) AS last_updated_at,
    COALESCE(MAX(last_error) FILTER (WHERE status = 'failed'), '')::text AS sample_error
FROM collector.sync_watermarks
WHERE network = $1
GROUP BY task_type
ORDER BY task_type ASC;

-- name: GetIntelSourceAggregates :one
SELECT
    COUNT(*) FILTER (WHERE enabled = TRUE)::bigint AS enabled_count,
    COUNT(*) FILTER (WHERE enabled = TRUE AND consecutive_failures = 0 AND last_success_at IS NOT NULL)::bigint AS healthy_count,
    COUNT(*) FILTER (WHERE enabled = TRUE AND consecutive_failures > 0)::bigint AS failed_count,
    COALESCE(SUM(total_items_synced), 0)::bigint AS total_items,
    COALESCE(MAX(last_error) FILTER (WHERE enabled = TRUE AND consecutive_failures > 0), '')::text AS sample_error,
    MAX(last_success_at) AS last_success_at
FROM collector.intel_source_registry;
