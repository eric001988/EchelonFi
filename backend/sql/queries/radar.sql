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
    address, source, status, tier, follow_direction, style_tag, score, copyability_score,
    anti_cheat_status, pnl_90d_usdc, win_rate, retention_rate_60s,
    max_drawdown, avg_leverage, ruleset_hash, demotion_reason, metrics_snapshot, updated_at
)
VALUES (
    LOWER($1), $2, $3, $4, $7, sqlc.narg('style_tag'), sqlc.narg('score'), sqlc.narg('copyability_score'),
    $5, sqlc.narg('pnl_90d_usdc'), sqlc.narg('win_rate'), sqlc.narg('retention_rate_60s'),
    sqlc.narg('max_drawdown'), sqlc.narg('avg_leverage'), sqlc.narg('ruleset_hash'), sqlc.narg('demotion_reason'), $6, NOW()
)
ON CONFLICT (address) DO UPDATE
SET source = EXCLUDED.source,
    status = EXCLUDED.status,
    tier = EXCLUDED.tier,
    follow_direction = EXCLUDED.follow_direction,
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

-- name: ListWhalesByStatusesTier :many
SELECT * FROM radar.whales
WHERE (cardinality($1::text[]) = 0 OR status = ANY($1::text[]))
  AND ($2::text = '' OR tier = $2)
ORDER BY ABS(COALESCE(pnl_90d_usdc, 0)) DESC, updated_at DESC
LIMIT $3 OFFSET $4;

-- name: ListWhalesByStatusesFilter :many
SELECT * FROM radar.whales
WHERE (cardinality($1::text[]) = 0 OR status = ANY($1::text[]))
  AND ($2::text = '' OR tier = $2)
  AND ($3::text = '' OR follow_direction = $3)
ORDER BY ABS(COALESCE(pnl_90d_usdc, 0)) DESC, updated_at DESC
LIMIT $4 OFFSET $5;

-- name: ListFilterRulesets :many
SELECT * FROM radar.filter_rulesets
WHERE ($1::text = '' OR status = $1)
ORDER BY created_at DESC
LIMIT $2 OFFSET $3;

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
    stream_fill_count_24h = GREATEST(radar.trader_candidates.stream_fill_count_24h, EXCLUDED.stream_fill_count_24h),
    stream_active_minutes_24h = GREATEST(radar.trader_candidates.stream_active_minutes_24h, EXCLUDED.stream_active_minutes_24h),
    stream_distinct_coins_24h = GREATEST(radar.trader_candidates.stream_distinct_coins_24h, EXCLUDED.stream_distinct_coins_24h),
    stream_notional_usd_24h = GREATEST(radar.trader_candidates.stream_notional_usd_24h, EXCLUDED.stream_notional_usd_24h),
    stream_max_single_ntl_usd = GREATEST(radar.trader_candidates.stream_max_single_ntl_usd, EXCLUDED.stream_max_single_ntl_usd),
    stream_taker_ratio = COALESCE(EXCLUDED.stream_taker_ratio, radar.trader_candidates.stream_taker_ratio),
    priority_score = GREATEST(radar.trader_candidates.priority_score, EXCLUDED.priority_score),
    updated_at = NOW()
RETURNING *;

-- name: ListTraderCandidatesByQueue :many
SELECT * FROM radar.trader_candidates
WHERE network = $1 AND backfill_status = $2
ORDER BY last_evaluated_at ASC NULLS FIRST, priority_score DESC
LIMIT $3;

-- name: UpdateTraderCandidateEvaluation :one
UPDATE radar.trader_candidates
SET backfill_status = CASE WHEN $3::text <> '' THEN $3::text ELSE backfill_status END,
    fills_earliest_ms = COALESCE(sqlc.narg('fills_earliest_ms'), fills_earliest_ms),
    fills_latest_ms = COALESCE(sqlc.narg('fills_latest_ms'), fills_latest_ms),
    fills_count_90d = GREATEST(fills_count_90d, $4::integer),
    anti_cheat_status = $5,
    anti_cheat_reasons = $6,
    copyability_score = sqlc.narg('copyability_score'),
    net_copy_expectancy_15s_raw_bps = sqlc.narg('net_copy_expectancy_15s_raw_bps'),
    net_copy_expectancy_15s_all_in_bps = sqlc.narg('net_copy_expectancy_15s_all_in_bps'),
    net_copy_expectancy_30s_raw_bps = sqlc.narg('net_copy_expectancy_30s_raw_bps'),
    net_copy_expectancy_30s_all_in_bps = sqlc.narg('net_copy_expectancy_30s_all_in_bps'),
    style_tag = sqlc.narg('style_tag'),
    ruleset_hash = sqlc.narg('ruleset_hash'),
    metrics_snapshot = $7,
    last_evaluated_at = NOW(),
    updated_at = NOW()
WHERE network = $1 AND address = LOWER($2)
RETURNING *;

-- name: MarkTraderCandidateBackfilled :exec
INSERT INTO radar.trader_candidates (
    network, address, discovery_source, first_seen_ms, last_seen_ms,
    backfill_status, fills_earliest_ms, fills_latest_ms, fills_count_90d, fills_truncated, updated_at
)
VALUES (
    $1, LOWER($2), 'manual',
    CASE WHEN $3::bigint > 0 THEN $3::bigint ELSE (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint END,
    CASE WHEN $4::bigint > 0 THEN $4::bigint ELSE (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint END,
    'backfilled',
    NULLIF($3::bigint, 0),
    NULLIF($4::bigint, 0),
    GREATEST($5::integer, 0),
    $6::boolean,
    NOW()
)
ON CONFLICT (network, address) DO UPDATE
SET backfill_status = CASE
        WHEN radar.trader_candidates.backfill_status IN ('discovered', 'queued', 'l2_passed', 'backfilling') THEN 'backfilled'
        ELSE radar.trader_candidates.backfill_status
    END,
    fills_earliest_ms = CASE
        WHEN $3::bigint <= 0 THEN radar.trader_candidates.fills_earliest_ms
        WHEN radar.trader_candidates.fills_earliest_ms IS NULL THEN $3::bigint
        ELSE LEAST(radar.trader_candidates.fills_earliest_ms, $3::bigint)
    END,
    fills_latest_ms = CASE
        WHEN $4::bigint <= 0 THEN radar.trader_candidates.fills_latest_ms
        WHEN radar.trader_candidates.fills_latest_ms IS NULL THEN $4::bigint
        ELSE GREATEST(radar.trader_candidates.fills_latest_ms, $4::bigint)
    END,
    fills_count_90d = GREATEST(radar.trader_candidates.fills_count_90d, $5::integer),
    fills_truncated = radar.trader_candidates.fills_truncated OR $6::boolean,
    updated_at = NOW();

-- name: ListCandidatesForL2Check :many
SELECT address::text AS address
FROM radar.trader_candidates
WHERE network = $1
  AND (
      backfill_status = 'discovered'
      OR (backfill_status = 'l2_pruned' AND updated_at < NOW() - INTERVAL '7 days')
  )
ORDER BY
  CASE WHEN backfill_status = 'discovered' THEN 0 ELSE 1 END ASC,
  priority_score DESC,
  first_seen_ms ASC
LIMIT $2;

-- name: MarkTraderCandidateL2Result :exec
UPDATE radar.trader_candidates
SET backfill_status = $3,
    stream_taker_ratio = COALESCE(sqlc.narg('stream_taker_ratio'), stream_taker_ratio),
    anti_cheat_status = CASE WHEN $4::text <> '' THEN $4::text ELSE anti_cheat_status END,
    anti_cheat_reasons = CASE WHEN $5::jsonb IS NOT NULL THEN $5::jsonb ELSE anti_cheat_reasons END,
    metrics_snapshot = COALESCE(metrics_snapshot, '{}'::jsonb) || COALESCE($6::jsonb, '{}'::jsonb),
    priority_score = CASE WHEN $7::double precision > 0 THEN $7::double precision ELSE priority_score END,
    updated_at = NOW()
WHERE network = $1
  AND address = LOWER($2)
  AND backfill_status IN ('discovered', 'queued', 'l2_checking', 'l2_pruned');

-- name: ListAllSyncTargetTraders :many
SELECT addr::text AS address FROM (
    SELECT c.address AS addr,
           0 AS prio,
           c.priority_score AS weight
    FROM radar.trader_candidates c
    WHERE c.network = $1
      AND c.backfill_status IN ('l2_passed', 'backfilling')
    UNION ALL
    SELECT w.address AS addr,
           CASE
               WHEN COALESCE(sw.updated_at, TO_TIMESTAMP(0)) < NOW() - INTERVAL '10 minutes' THEN 1
               ELSE 3
           END AS prio,
           -EXTRACT(EPOCH FROM COALESCE(sw.updated_at, TO_TIMESTAMP(0)))::double precision AS weight
    FROM radar.whales w
    LEFT JOIN collector.sync_watermarks sw
      ON sw.task_type = 'hl_trader_fills'
     AND sw.network = $1
     AND sw.scope_key = w.address
    WHERE w.status = 'whitelisted'
    UNION ALL
    SELECT c.address AS addr,
           2 AS prio,
           -EXTRACT(EPOCH FROM COALESCE(sw.updated_at, c.updated_at, TO_TIMESTAMP(0)))::double precision AS weight
    FROM radar.trader_candidates c
    LEFT JOIN collector.sync_watermarks sw
      ON sw.task_type = 'hl_trader_fills'
     AND sw.network = $1
     AND sw.scope_key = c.address
    WHERE c.network = $1
      AND c.backfill_status = 'backfilled'
) t
GROUP BY addr
ORDER BY min(prio) ASC, max(weight) DESC, addr ASC
LIMIT $2;

-- name: InsertCandidatePoolDailySnapshot :exec
INSERT INTO radar.candidate_pool_daily_snapshots (
    snapshot_date, network, address, first_seen_ms, backfill_status, ruleset_hash
)
VALUES ($1, $2, LOWER($3), $4, $5, sqlc.narg('ruleset_hash'))
ON CONFLICT (snapshot_date, network, address) DO NOTHING;
