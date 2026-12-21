-- +goose Up
-- +goose NO TRANSACTION
-- 全部索引遵循 Expand 兼容性规范：统一使用 CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS

-- vault 索引
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vault_siwe_nonces_address_exp
    ON vault.siwe_nonces (address, expires_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vault_accounts_user_net
    ON vault.accounts (user_id, network, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vault_transfers_user_created
    ON vault.transfers (user_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vault_agent_keys_account_status
    ON vault.agent_keys (account_id, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vault_agent_keys_active_expiry
    ON vault.agent_keys (valid_until ASC)
    WHERE status = 'active';
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_vault_agent_keys_one_active
    ON vault.agent_keys (account_id, network)
    WHERE status = 'active';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vault_agent_renew_leases_due
    ON vault.agent_renew_leases (phase, next_retry_at ASC)
    WHERE phase IN ('staged', 'approving', 'verifying', 'failed');

-- engine 索引
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_subscriptions_signal_active
    ON engine.subscriptions (signal_network, whale_address)
    WHERE status = 'active';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_subscriptions_user_status
    ON engine.subscriptions (user_id, status, updated_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_position_epochs_active_lease
    ON engine.position_epochs (lease_expires_at)
    WHERE lease_owner IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_signals_whale_time
    ON engine.signals (signal_network, whale_address, signal_time_ms DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_signals_pending_dispatch
    ON engine.signals (dispatch_status, created_at ASC)
    WHERE dispatch_status = 'queued';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_orders_sub_created
    ON engine.orders (subscription_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_orders_pending_verify
    ON engine.orders (execution_network, account_addr, coin, updated_at ASC)
    WHERE status IN ('SUBMITTING', 'SUBMITTED_PENDING_VERIFY');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_executions_sub_time
    ON engine.executions (subscription_id, executed_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_position_alloc_open
    ON engine.position_allocations (execution_network, account_addr, coin)
    WHERE allocated_szi <> 0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_sl_repair_pending
    ON engine.stop_loss_repair_tasks (next_retry_at ASC)
    WHERE status = 'pending';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_engine_reclaim_tasks_pending
    ON engine.reclaim_tasks (next_retry_at ASC)
    WHERE status = 'pending';

-- collector 索引
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collector_shard_leases_network_exp
    ON collector.shard_leases (service_name, network, lease_expires_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collector_sync_watermarks_status
    ON collector.sync_watermarks (task_type, network, status, updated_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collector_universe_active
    ON collector.slice_universe_coins (network, is_delisted, is_active, market_type, dex);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collector_intel_sources_cat_enabled
    ON collector.intel_source_registry (source_category, enabled);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collector_intel_aliases_symbol
    ON collector.intel_asset_aliases (network, asset_symbol, is_active);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collector_intel_aliases_active_lookup
    ON collector.intel_asset_aliases (network, is_active, lang, priority ASC);

-- decision 索引
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prompt_cache_cached_at
    ON decision.prompt_cache (cached_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prompt_skills_status_priority
    ON decision.prompt_skills (status, priority ASC, skill_id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_prompt_skills_one_active
    ON decision.prompt_skills (skill_id)
    WHERE status = 'active';

-- radar 索引
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_filter_rulesets_one_active
    ON radar.filter_rulesets (status)
    WHERE status = 'active';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_radar_whales_status_tier
    ON radar.whales (status, tier);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trader_candidates_queue
    ON radar.trader_candidates (network, backfill_status, priority_score DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trader_candidates_eval
    ON radar.trader_candidates (network, anti_cheat_status, copyability_score DESC NULLS LAST);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_candidate_pool_daily_snapshots_network_date
    ON radar.candidate_pool_daily_snapshots (network, snapshot_date DESC);

-- backtest 索引
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_backtest_jobs_claimable
    ON backtest.jobs (status, lease_expires_at, created_at)
    WHERE status IN ('created', 'running');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_backtest_job_events_job_seq
    ON backtest.job_events (job_id, seq);

-- research 索引（含数据库级盲测防偷看唯一锁）
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_experiment_rounds_type_split
    ON research.experiment_rounds (experiment_type, dataset_split, created_at DESC);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_experiment_rounds_sealed_holdout_once
    ON research.experiment_rounds (experiment_type, window_start_ms, window_end_ms)
    WHERE dataset_split = 'sealed_holdout' AND holdout_consumed = TRUE;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_runs_round_role
    ON research.agent_runs (round_id, agent_role, created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_research_proposals_status
    ON research.proposals (status, target_service, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_research_proposal_events_pid
    ON research.proposal_events (proposal_id, seq);

-- ops 索引
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_ops_async_tasks_sys_idem
    ON ops.async_tasks (scope, idempotency_key)
    WHERE user_id IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_async_tasks_user_created
    ON ops.async_tasks (user_id, created_at DESC)
    WHERE user_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_async_tasks_status_updated
    ON ops.async_tasks (status, updated_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_msg_outbox_poll
    ON ops.msg_outbox (next_retry_at ASC, created_at ASC)
    WHERE status IN ('pending', 'sending');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_msg_outbox_digest_status
    ON ops.msg_outbox (contract_digest, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_ch_archive_outbox_pending
    ON ops.ch_archive_outbox (next_retry_at ASC)
    WHERE status IN ('pending', 'failed');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_dlq_status_created
    ON ops.dead_letter_events (status, created_at DESC);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_ops_runtime_configs_one_active_hot
    ON ops.runtime_configs (namespace)
    WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_runtime_configs_ns_status
    ON ops.runtime_configs (namespace, status, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ops_alert_events_active_dedup
    ON ops.alert_events (dedup_key, status)
    WHERE status IN ('firing', 'acknowledged');

-- +goose Down
-- +goose NO TRANSACTION
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_alert_events_active_dedup;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_runtime_configs_ns_status;
DROP INDEX CONCURRENTLY IF EXISTS ops.uq_ops_runtime_configs_one_active_hot;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_dlq_status_created;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_ch_archive_outbox_pending;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_msg_outbox_digest_status;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_msg_outbox_poll;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_async_tasks_status_updated;
DROP INDEX CONCURRENTLY IF EXISTS ops.idx_ops_async_tasks_user_created;
DROP INDEX CONCURRENTLY IF EXISTS ops.uq_ops_async_tasks_sys_idem;

DROP INDEX CONCURRENTLY IF EXISTS research.idx_research_proposal_events_pid;
DROP INDEX CONCURRENTLY IF EXISTS research.idx_research_proposals_status;
DROP INDEX CONCURRENTLY IF EXISTS research.idx_agent_runs_round_role;
DROP INDEX CONCURRENTLY IF EXISTS research.uq_experiment_rounds_sealed_holdout_once;
DROP INDEX CONCURRENTLY IF EXISTS research.idx_experiment_rounds_type_split;

DROP INDEX CONCURRENTLY IF EXISTS backtest.idx_backtest_job_events_job_seq;
DROP INDEX CONCURRENTLY IF EXISTS backtest.idx_backtest_jobs_claimable;

DROP INDEX CONCURRENTLY IF EXISTS radar.idx_candidate_pool_daily_snapshots_network_date;
DROP INDEX CONCURRENTLY IF EXISTS radar.idx_trader_candidates_eval;
DROP INDEX CONCURRENTLY IF EXISTS radar.idx_trader_candidates_queue;
DROP INDEX CONCURRENTLY IF EXISTS radar.idx_radar_whales_status_tier;
DROP INDEX CONCURRENTLY IF EXISTS radar.uq_filter_rulesets_one_active;

DROP INDEX CONCURRENTLY IF EXISTS decision.uq_prompt_skills_one_active;
DROP INDEX CONCURRENTLY IF EXISTS decision.idx_prompt_skills_status_priority;
DROP INDEX CONCURRENTLY IF EXISTS decision.idx_prompt_cache_cached_at;

DROP INDEX CONCURRENTLY IF EXISTS collector.idx_collector_intel_aliases_active_lookup;
DROP INDEX CONCURRENTLY IF EXISTS collector.idx_collector_intel_aliases_symbol;
DROP INDEX CONCURRENTLY IF EXISTS collector.idx_collector_intel_sources_cat_enabled;
DROP INDEX CONCURRENTLY IF EXISTS collector.idx_collector_universe_active;
DROP INDEX CONCURRENTLY IF EXISTS collector.idx_collector_sync_watermarks_status;
DROP INDEX CONCURRENTLY IF EXISTS collector.idx_collector_shard_leases_network_exp;

DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_reclaim_tasks_pending;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_sl_repair_pending;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_position_alloc_open;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_executions_sub_time;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_orders_pending_verify;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_orders_sub_created;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_signals_pending_dispatch;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_signals_whale_time;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_position_epochs_active_lease;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_subscriptions_user_status;
DROP INDEX CONCURRENTLY IF EXISTS engine.idx_engine_subscriptions_signal_active;

DROP INDEX CONCURRENTLY IF EXISTS vault.idx_vault_agent_renew_leases_due;
DROP INDEX CONCURRENTLY IF EXISTS vault.uq_vault_agent_keys_one_active;
DROP INDEX CONCURRENTLY IF EXISTS vault.idx_vault_agent_keys_active_expiry;
DROP INDEX CONCURRENTLY IF EXISTS vault.idx_vault_agent_keys_account_status;
DROP INDEX CONCURRENTLY IF EXISTS vault.idx_vault_transfers_user_created;
DROP INDEX CONCURRENTLY IF EXISTS vault.idx_vault_accounts_user_net;
DROP INDEX CONCURRENTLY IF EXISTS vault.idx_vault_siwe_nonces_address_exp;
