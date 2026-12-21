-- name: InsertFilterRuleset :one
INSERT INTO radar.filter_rulesets (
    ruleset_hash, name, description, status,
    pre_filter_config, anti_cheat_thresholds, copyability_weights,
    style_classifier_config, oos_validation_summary, parent_hash, created_by_round_id
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, sqlc.narg('oos_validation_summary'), sqlc.narg('parent_hash'), sqlc.narg('created_by_round_id'))
ON CONFLICT (ruleset_hash) DO NOTHING
RETURNING *;

-- name: GetActiveFilterRuleset :one
SELECT * FROM radar.filter_rulesets
WHERE status = 'active'
LIMIT 1;

-- name: ArchiveActiveFilterRuleset :exec
UPDATE radar.filter_rulesets
SET status = 'archived',
    updated_at = NOW()
WHERE status = 'active';

-- name: ActivateFilterRuleset :one
UPDATE radar.filter_rulesets
SET status = 'active',
    activated_at = NOW(),
    updated_at = NOW()
WHERE ruleset_hash = $1
RETURNING *;

-- name: UpsertWhale :one
INSERT INTO radar.whales (
    address, source, status, tier, style_tag, score, copyability_score,
    anti_cheat_status, pnl_90d_usdc, win_rate, retention_rate_60s,
    max_drawdown, avg_leverage, ruleset_hash, demotion_reason, metrics_snapshot, updated_at
)
VALUES (
    LOWER($1), $2, $3, $4, sqlc.narg('style_tag'), sqlc.narg('score'), sqlc.narg('copyability_score'),
    $5, sqlc.narg('pnl_90d_usdc'), sqlc.narg('win_rate'), sqlc.narg('retention_rate_60s'),
    sqlc.narg('max_drawdown'), sqlc.narg('avg_leverage'), sqlc.narg('ruleset_hash'), sqlc.narg('demotion_reason'), $6, NOW()
)
ON CONFLICT (address) DO UPDATE
SET source = EXCLUDED.source,
    status = EXCLUDED.status,
    tier = EXCLUDED.tier,
    style_tag = EXCLUDED.style_tag,
    score = EXCLUDED.score,
    copyability_score = EXCLUDED.copyability_score,
    anti_cheat_status = EXCLUDED.anti_cheat_status,
    pnl_90d_usdc = EXCLUDED.pnl_90d_usdc,
    win_rate = EXCLUDED.win_rate,
    retention_rate_60s = EXCLUDED.retention_rate_60s,
    max_drawdown = EXCLUDED.max_drawdown,
    avg_leverage = EXCLUDED.avg_leverage,
    ruleset_hash = EXCLUDED.ruleset_hash,
    demotion_reason = EXCLUDED.demotion_reason,
    metrics_snapshot = EXCLUDED.metrics_snapshot,
    updated_at = NOW()
RETURNING *;

-- name: GetWhale :one
SELECT * FROM radar.whales WHERE address = LOWER($1);

-- name: ListWhalesByStatusTier :many
SELECT * FROM radar.whales
WHERE ($1::text = '' OR status = $1)
  AND ($2::text = '' OR tier = $2)
ORDER BY copyability_score DESC NULLS LAST, score DESC NULLS LAST
LIMIT $3 OFFSET $4;

-- name: UpsertTraderCandidate :one
INSERT INTO radar.trader_candidates (
    network, address, discovery_source, first_seen_ms, last_seen_ms,
    stream_fill_count_24h, stream_active_minutes_24h, stream_distinct_coins_24h,
    stream_notional_usd_24h, stream_max_single_ntl_usd, stream_taker_ratio,
    priority_score, backfill_status, updated_at
)
VALUES (
    $1, LOWER($2), $3, $4, $5,
    $6, $7, $8,
    $9, $10, sqlc.narg('stream_taker_ratio'),
    $11, $12, NOW()
)
ON CONFLICT (network, address) DO UPDATE
SET last_seen_ms = GREATEST(radar.trader_candidates.last_seen_ms, EXCLUDED.last_seen_ms),
    stream_fill_count_24h = EXCLUDED.stream_fill_count_24h,
    stream_active_minutes_24h = EXCLUDED.stream_active_minutes_24h,
    stream_distinct_coins_24h = EXCLUDED.stream_distinct_coins_24h,
    stream_notional_usd_24h = EXCLUDED.stream_notional_usd_24h,
    stream_max_single_ntl_usd = EXCLUDED.stream_max_single_ntl_usd,
    stream_taker_ratio = EXCLUDED.stream_taker_ratio,
    priority_score = EXCLUDED.priority_score,
    updated_at = NOW()
RETURNING *;

-- name: ListTraderCandidatesByQueue :many
SELECT * FROM radar.trader_candidates
WHERE network = $1 AND backfill_status = $2
ORDER BY priority_score DESC
LIMIT $3;

-- name: InsertCandidatePoolDailySnapshot :exec
INSERT INTO radar.candidate_pool_daily_snapshots (
    snapshot_date, network, address, first_seen_ms, backfill_status, ruleset_hash
)
VALUES ($1, $2, LOWER($3), $4, $5, sqlc.narg('ruleset_hash'))
ON CONFLICT (snapshot_date, network, address) DO NOTHING;
