-- +goose Up
-- +goose NO TRANSACTION
-- Round 1 Expand 迁移：为 ops.alert_events 创建活跃去重部分唯一索引（单独文件遵守 CONCURRENTLY 规范）
SET lock_timeout = '2s';

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_ops_alert_events_active_dedup
    ON ops.alert_events (dedup_key)
    WHERE status IN ('firing', 'acknowledged');

RESET lock_timeout;

-- +goose Down
-- +goose NO TRANSACTION
SET lock_timeout = '2s';

DROP INDEX CONCURRENTLY IF EXISTS ops.uq_ops_alert_events_active_dedup;

RESET lock_timeout;
