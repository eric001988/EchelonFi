-- +goose Up
-- +goose NO TRANSACTION
-- P0 Expand 迁移：
-- 1. 放宽 ops.async_tasks.scope CHECK 补入 'dlq_replay'；
-- 2. collector.sync_watermarks Expand 补齐截断、创世触达、退避与目标起点字段；
-- 3. 预置双网络 Builder Fee 热配置（主网初始关闭且留空，测试网启用默认 50=0.05%）；
-- 4. 补齐管理后台查询热点 CONCURRENTLY 索引。

SET lock_timeout = '2s';

-- 1. 放宽 ops.async_tasks.scope CHECK 约束以支持死信重放任务（NOT VALID -> VALIDATE 降低锁时长）
ALTER TABLE ops.async_tasks DROP CONSTRAINT IF EXISTS async_tasks_scope_check;
ALTER TABLE ops.async_tasks
    ADD CONSTRAINT async_tasks_scope_check CHECK (scope IN (
        'backtest', 'radar_rescore', 'decision_eval',
        'intel_scrape', 'copy_stop', 'ch_archive', 'ai_research', 'dlq_replay'
    )) NOT VALID;
ALTER TABLE ops.async_tasks VALIDATE CONSTRAINT async_tasks_scope_check;

-- 2. collector.sync_watermarks Expand 新列
ALTER TABLE collector.sync_watermarks
    ADD COLUMN IF NOT EXISTS is_truncated BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS reached_genesis BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS target_earliest_ms BIGINT;

-- 3. 预置双网络 Builder Fee 运行时热配置（主网初始关闭防误用测试地址，测试网用于全链路联调）
INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, updated_by, reason, activated_at
) VALUES (
    'engine.builder_fee.mainnet',
    encode(sha256('{"active_address":"","enabled":false,"fee_tenths_bps":50,"grace_days":60,"previous_addresses":[]}'::bytea), 'hex'),
    'config_hot_reload',
    '{"active_address":"","enabled":false,"fee_tenths_bps":50,"grace_days":60,"previous_addresses":[]}'::jsonb,
    TRUE,
    'active',
    '主网 Builder Fee 收款地址与费率热配置（fee_tenths_bps 单位 0.1 bps，50=0.05%；初始留空并关闭，待正式启用时通过后台高危向导配置）',
    'migration_seed',
    '初始化主网 Builder Fee 默认占位配置（禁用态）',
    NOW()
)
ON CONFLICT (namespace) WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE DO NOTHING;

INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, updated_by, reason, activated_at
) VALUES (
    'engine.builder_fee.testnet',
    encode(sha256('{"active_address":"0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f","enabled":true,"fee_tenths_bps":50,"grace_days":60,"previous_addresses":[]}'::bytea), 'hex'),
    'config_hot_reload',
    '{"active_address":"0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f","enabled":true,"fee_tenths_bps":50,"grace_days":60,"previous_addresses":[]}'::jsonb,
    TRUE,
    'active',
    '测试网 Builder Fee 收款地址与费率热配置（fee_tenths_bps 单位 0.1 bps，50=0.05%；与主网严格隔离）',
    'migration_seed',
    '初始化测试网 Builder Fee 联调默认配置',
    NOW()
)
ON CONFLICT (namespace) WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE DO NOTHING;

-- 4. 后台查询热点无锁并发索引
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_alert_events_status_sev_seen
    ON ops.alert_events (status, severity, last_seen_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_dlq_status_stream_created
    ON ops.dead_letter_events (status, original_stream, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_async_tasks_scope_status_user
    ON ops.async_tasks (scope, status, user_id, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_executions_net_time
    ON engine.executions (execution_network, executed_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_radar_candidates_net_funnel
    ON radar.trader_candidates (network, backfill_status, anti_cheat_status, last_evaluated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collector_sync_watermarks_retry
    ON collector.sync_watermarks (task_type, network, next_retry_at)
    WHERE next_retry_at IS NOT NULL;

-- +goose Down
-- +goose NO TRANSACTION
-- Expand 阶段保持向后兼容，不执行 DROP COLUMN。
DROP INDEX CONCURRENTLY IF EXISTS collector.idx_collector_sync_watermarks_retry;
DROP INDEX CONCURRENTLY IF EXISTS radar.idx_radar_candidates_net_funnel;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_executions_net_time;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_async_tasks_scope_status_user;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_dlq_status_stream_created;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_alert_events_status_sev_seen;
