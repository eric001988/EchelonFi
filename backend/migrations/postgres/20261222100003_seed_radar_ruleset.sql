-- +goose Up
-- 初始化默认激活的锦鲤筛选规则集（消除 radar.whales/trader_candidates 外键约束缺失），
-- 并将 ops.runtime_configs 中 radar.runtime 调整为 180s 自动复算新 backfilled 候选。
SET LOCAL lock_timeout = '2s';

INSERT INTO radar.filter_rulesets (
    ruleset_hash, name, description, status,
    pre_filter_config, anti_cheat_thresholds, copyability_weights, style_classifier_config,
    activated_at, updated_at
) VALUES (
    'dc56f7ae12ae0dfcfc183166d155c4f665587d4b5cf2a4c6ae17298ed297d0f2',
    'default_radar_ruleset',
    '锦鲤雷达默认激活规则集（与 DefaultRuleset() 摘要严格对齐）',
    'active',
    '{"min_trades_7d":20,"min_closed_trades":10,"min_notional_usd_90d":50000,"min_account_value_usdc":1000}'::jsonb,
    '{"max_spot_perp_hedge_ratio":0.7,"min_abs_net_delta_for_hedge":0.15,"max_wash_flip_ratio":0.6,"max_funding_dominance":0.5,"max_maker_ratio_for_mm":0.85,"max_martingale_add_ratio":0.45,"max_unrealized_loss_ratio":-0.35,"min_win_rate_floor":0.35,"max_profit_factor_cap":10,"prior_loss_trades_smoothing":1,"max_open_to_close_ratio":4,"max_loss_asymmetry_ratio":5,"min_losses_for_reliable_edge":3,"require_positive_taker_edge":true}'::jsonb,
    '{"win_rate":0.25,"profit_factor":0.25,"drawdown":0.2,"retention":0.15,"expectancy":0.15}'::jsonb,
    '{"aggressive_leverage_threshold":10,"conservative_leverage_threshold":4,"aggressive_drawdown_threshold":0.25,"conservative_drawdown_threshold":0.1,"aggressive_taker_ratio_threshold":0.7}'::jsonb,
    NOW(),
    NOW()
)
ON CONFLICT (ruleset_hash) DO UPDATE
SET status = 'active',
    activated_at = COALESCE(radar.filter_rulesets.activated_at, NOW()),
    updated_at = NOW();

UPDATE ops.runtime_configs
SET value_json = '{"lookback_days":90,"max_candidates_per_run":500,"rescore_interval_sec":180}'::jsonb,
    config_digest = '7c99f45e1320b0fa5a9881d18a91e84cb8b58b67b14a796581ec54f621690d81',
    reason = '将锦鲤雷达自动复算周期调整为 180s 且回看窗口对齐 90 天',
    activated_at = NOW()
WHERE namespace = 'radar.runtime'
  AND apply_mode = 'config_hot_reload'
  AND is_active = TRUE;

-- +goose Down
DELETE FROM radar.filter_rulesets
WHERE ruleset_hash = 'dc56f7ae12ae0dfcfc183166d155c4f665587d4b5cf2a4c6ae17298ed297d0f2';
