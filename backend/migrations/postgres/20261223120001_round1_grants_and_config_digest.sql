-- +goose Up
-- Round 1 Expand 迁移：补齐 P1 新增 3 张可观测表的最小权限 GRANT、清理重复活跃告警行并校准 runtime_configs 摘要
SET LOCAL lock_timeout = '2s';

GRANT SELECT, INSERT, UPDATE, DELETE ON collector.pipeline_progress TO echelon_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON radar.pool_events TO echelon_core;
GRANT SELECT ON radar.pool_events TO echelon_research;
GRANT SELECT, INSERT, UPDATE, DELETE ON engine.user_builder_approvals TO echelon_exec;
GRANT SELECT, INSERT, UPDATE ON engine.user_builder_approvals TO echelon_core;

-- 清理可能存在的重复活跃告警行，为后续部分唯一索引做准备（仅保留最近更新的一条）
UPDATE ops.alert_events a
SET status = 'resolved',
    resolved_at = COALESCE(a.resolved_at, NOW())
WHERE a.status IN ('firing', 'acknowledged')
  AND EXISTS (
    SELECT 1 FROM ops.alert_events b
    WHERE b.dedup_key = a.dedup_key
      AND b.status IN ('firing', 'acknowledged')
      AND (b.last_seen_at > a.last_seen_at OR (b.last_seen_at = a.last_seen_at AND b.id > a.id))
  );

-- 校准因历史迁移直接 UPDATE value_json 而失步的 config_digest（CHAR(64)，且无 updated_at 列，跳过冲突行）
UPDATE ops.runtime_configs rc
SET config_digest = ENCODE(SHA256(CONVERT_TO(rc.value_json::text, 'UTF8')), 'hex')
WHERE rc.is_active = TRUE
  AND rc.config_digest <> ENCODE(SHA256(CONVERT_TO(rc.value_json::text, 'UTF8')), 'hex')
  AND NOT EXISTS (
    SELECT 1 FROM ops.runtime_configs r2
    WHERE r2.namespace = rc.namespace
      AND r2.config_digest = ENCODE(SHA256(CONVERT_TO(rc.value_json::text, 'UTF8')), 'hex')
  );

-- +goose Down
REVOKE SELECT, INSERT, UPDATE, DELETE ON collector.pipeline_progress FROM echelon_core;
REVOKE SELECT, INSERT, UPDATE, DELETE ON radar.pool_events FROM echelon_core;
REVOKE SELECT ON radar.pool_events FROM echelon_research;
REVOKE SELECT, INSERT, UPDATE, DELETE ON engine.user_builder_approvals FROM echelon_exec;
REVOKE SELECT, INSERT, UPDATE ON engine.user_builder_approvals FROM echelon_core;
