-- +goose Up
-- +goose NO TRANSACTION
-- 扩展锦鲤雷达发现源（接入 HL 官方 leaderboard 与 vaults）、支持双向跟单方向（forward/reverse）、解锁历史 excluded_pre_filter 候选
SET lock_timeout = '5s';

-- 1. 放宽 radar.trader_candidates.discovery_source CHECK 约束
ALTER TABLE radar.trader_candidates DROP CONSTRAINT IF EXISTS trader_candidates_discovery_source_check;
ALTER TABLE radar.trader_candidates ADD CONSTRAINT trader_candidates_discovery_source_check
    CHECK (discovery_source IN ('trades_slice_funnel', 'hl_leaderboard', 'hl_vaults', 'manual', 'seed_import'));

-- 2. 放宽 radar.trader_candidates.anti_cheat_status CHECK 约束，新增不上不下混子分类
ALTER TABLE radar.trader_candidates DROP CONSTRAINT IF EXISTS trader_candidates_anti_cheat_status_check;
ALTER TABLE radar.trader_candidates ADD CONSTRAINT trader_candidates_anti_cheat_status_check
    CHECK (anti_cheat_status IN (
        'pending', 'passed',
        'rejected_mm', 'rejected_arb_hedge',
        'rejected_floating_loss', 'rejected_lucky_sparse',
        'rejected_inactive', 'rejected_price_coverage',
        'rejected_mediocre_noise'
    ));

-- 3. 放宽 radar.whales.source CHECK 约束并新增 follow_direction 列
ALTER TABLE radar.whales DROP CONSTRAINT IF EXISTS whales_source_check;
ALTER TABLE radar.whales ADD CONSTRAINT whales_source_check
    CHECK (source IN ('leaderboard', 'hl_leaderboard', 'hl_vaults', 'realtime_stream', 'trades_slice_funnel', 'manual'));

ALTER TABLE radar.whales
    ADD COLUMN IF NOT EXISTS follow_direction TEXT NOT NULL DEFAULT 'forward';

ALTER TABLE radar.whales DROP CONSTRAINT IF EXISTS whales_follow_direction_check;
ALTER TABLE radar.whales ADD CONSTRAINT whales_follow_direction_check
    CHECK (follow_direction IN ('forward', 'reverse', 'none'));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_radar_whales_status_direction
    ON radar.whales (status, follow_direction);

-- 4. engine.subscriptions 新增 follow_direction 列
ALTER TABLE engine.subscriptions
    ADD COLUMN IF NOT EXISTS follow_direction TEXT NOT NULL DEFAULT 'forward';

ALTER TABLE engine.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_follow_direction_check;
ALTER TABLE engine.subscriptions ADD CONSTRAINT subscriptions_follow_direction_check
    CHECK (follow_direction IN ('forward', 'reverse'));

-- 5. 解锁历史上被旧 Bug 锁死在 excluded_pre_filter 但已有历史成交的候选，允许按新双边去噪规则重新评估
UPDATE radar.trader_candidates tc
SET backfill_status = 'backfilled',
    last_evaluated_at = NULL,
    updated_at = NOW()
WHERE tc.backfill_status = 'excluded_pre_filter'
  AND (tc.fills_count_90d > 0 OR EXISTS (SELECT 1 FROM radar.whales w WHERE w.address = tc.address));

-- 6. 提升采集与雷达轮巡吞吐（遵守 HL /info 1200 weight/min 限流）
UPDATE ops.runtime_configs
SET value_json = '{"enabled": true, "concurrency": 5, "backfill_days": 90, "discover_limit": 1000, "write_batch_rows": 100, "sync_interval_sec": 60, "traders_per_cycle": 20, "snapshot_interval_sec": 600, "discover_min_fills_24h": 5}'::jsonb
WHERE namespace = 'collector.traders.runtime' AND status = 'active';

UPDATE ops.runtime_configs
SET value_json = '{"lookback_days": 90, "rescore_interval_sec": 90, "max_candidates_per_run": 1000}'::jsonb
WHERE namespace = 'radar.runtime' AND status = 'active';

-- +goose Down
-- +goose NO TRANSACTION
ALTER TABLE engine.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_follow_direction_check;
-- 遵循 Expand-Contract 规范：删除 follow_direction 列留待独立 Contract 阶段（CONTRACT_APPROVED=true）处理。
DROP INDEX CONCURRENTLY IF EXISTS radar.idx_radar_whales_status_direction;
ALTER TABLE radar.whales DROP CONSTRAINT IF EXISTS whales_follow_direction_check;
