-- +goose Up
-- 初始化可不停机热调整的运行时配置种子（静态环境参数保留在 .env / .env.secrets）。
SET LOCAL lock_timeout = '2s';

INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, updated_by, reason, activated_at
) VALUES (
    'collector.candles.runtime',
    '98a18cfd84db62de0bf8bd8ee1a7bfcf57373f728e0efd0e63d4a5c7af350d1e',
    'config_hot_reload',
    '{"candle_concurrency":6,"candle_write_batch_rows":200,"fallback_candle_sources":["binance_futures","bybit_linear","okx_swap"],"fallback_max_diff_pct":0.03,"history_backfill_coins_per_cycle":10,"history_backfill_days":90,"http_proxy_cooldown_sec":60,"http_proxy_pool":[]}'::jsonb,
    TRUE,
    'active',
    'K线采集与历史补拉热调参数（并发度、批大小、回补天数、多渠道回退优先级与可选代理池）',
    'migration_seed',
    '迁移初始动态热调参数至 PostgreSQL ops.runtime_configs',
    NOW()
)
ON CONFLICT (namespace) WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE DO NOTHING;

INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, updated_by, reason, activated_at
) VALUES (
    'collector.intel.runtime',
    'd6fae53ac58d0757d5ab758a1ebe7a8751d69c7bf71743062ba131b8f21761f3',
    'config_hot_reload',
    '{"concurrency":4,"http_proxy_cooldown_sec":60,"http_proxy_pool":[]}'::jsonb,
    TRUE,
    'active',
    '情报采集器热调参数（抓取并发度与可选出口代理池；单源开关与轮询周期见 collector.intel_source_registry）',
    'migration_seed',
    '迁移初始动态热调参数至 PostgreSQL ops.runtime_configs',
    NOW()
)
ON CONFLICT (namespace) WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE DO NOTHING;

INSERT INTO ops.runtime_configs (
    namespace, config_digest, apply_mode, value_json, is_active, status,
    description, updated_by, reason, activated_at
) VALUES (
    'radar.runtime',
    '0c3f00bacbaeaedf4ac8ef2e42085b2e8659f9d39fbedaec06bc928e96c2b28a',
    'config_hot_reload',
    '{"lookback_days":30,"max_candidates_per_run":500,"rescore_interval_sec":900}'::jsonb,
    TRUE,
    'active',
    '锦鲤雷达热调参数（回看天数、重算周期与单轮最大候选数）',
    'migration_seed',
    '迁移初始动态热调参数至 PostgreSQL ops.runtime_configs',
    NOW()
)
ON CONFLICT (namespace) WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE DO NOTHING;

-- +goose Down
DELETE FROM ops.runtime_configs
WHERE updated_by = 'migration_seed'
  AND namespace IN ('collector.candles.runtime', 'collector.intel.runtime', 'radar.runtime');
