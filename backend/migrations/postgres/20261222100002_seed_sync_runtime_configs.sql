-- +goose Up
-- 初始化资金费率与交易者全维度常驻同步的动态热调参数。
SET LOCAL lock_timeout = '2s';

INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, updated_by, reason, activated_at
) VALUES (
    'collector.funding.runtime',
    '81c9dc2b8b64462b843761d219f71b817c3244b7e02d24bfcd4891b83bbb0e4a',
    'config_hot_reload',
    '{"backfill_days":90,"coins_per_cycle":40,"concurrency":4,"enabled":true,"sync_interval_sec":300,"write_batch_rows":200}'::jsonb,
    TRUE,
    'active',
    '全网合约资金费率常驻同步热调参数（开关、周期、每轮币种数、并发度、回补天数与批大小）',
    'migration_seed',
    '补齐资金费率与交易者四表常驻同步动态热调参数',
    NOW()
)
ON CONFLICT (namespace) WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE DO NOTHING;

INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, updated_by, reason, activated_at
) VALUES (
    'collector.traders.runtime',
    'da3b2abfc2dfcb4a79b0c330ee4695fa8bc5dd21e5a1e65338bc0b1c7dd85867',
    'config_hot_reload',
    '{"backfill_days":90,"concurrency":3,"discover_limit":200,"discover_min_fills_24h":5,"enabled":true,"snapshot_interval_sec":300,"sync_interval_sec":120,"traders_per_cycle":12,"write_batch_rows":200}'::jsonb,
    TRUE,
    'active',
    '交易者成交/资金费/账本/持仓快照常驻同步热调参数（自动发现门槛、轮转配额、快照周期、并发度与回补天数）',
    'migration_seed',
    '补齐资金费率与交易者四表常驻同步动态热调参数',
    NOW()
)
ON CONFLICT (namespace) WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE DO NOTHING;

-- +goose Down
DELETE FROM ops.runtime_configs
WHERE updated_by = 'migration_seed'
  AND namespace IN ('collector.funding.runtime', 'collector.traders.runtime');
