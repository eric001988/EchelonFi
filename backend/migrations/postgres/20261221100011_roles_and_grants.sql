-- +goose Up
-- 最小权限授权：严格隔离金库、实盘执行、核心采集与研究域
SET LOCAL lock_timeout = '2s';

REVOKE ALL ON SCHEMA vault FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA vault FROM echelon_copy_agent_ro;

-- copy-engine 仅可读取活跃未过期 Agent 密文视图
GRANT USAGE ON SCHEMA vault TO echelon_copy_agent_ro;
GRANT SELECT ON vault.v_active_agent_keys TO echelon_copy_agent_ro;

-- account-vault 独占 vault 读写
GRANT USAGE ON SCHEMA vault TO echelon_vault_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA vault TO echelon_vault_rw;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA vault TO echelon_vault_rw;

-- echelon_exec（whale-ingest / copy-engine）
GRANT USAGE ON SCHEMA vault TO echelon_exec;
GRANT SELECT ON vault.v_active_agent_keys TO echelon_exec;
GRANT USAGE ON SCHEMA engine, collector, ops TO echelon_exec;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA engine TO echelon_exec;
GRANT SELECT, INSERT, UPDATE ON collector.shard_leases, collector.sync_watermarks TO echelon_exec;
GRANT SELECT, INSERT, UPDATE ON ops.msg_outbox, ops.alert_events TO echelon_exec;
GRANT SELECT ON ops.runtime_configs TO echelon_exec;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA engine, ops TO echelon_exec;

-- echelon_core（collector / decision / radar / outbox-relay / audit-logger / gateway）
GRANT USAGE ON SCHEMA collector, decision, radar, ops TO echelon_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA collector, decision, radar, ops TO echelon_core;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA collector, decision, radar, ops TO echelon_core;

-- echelon_research（backtest-service / ai-research-service）
GRANT USAGE ON SCHEMA backtest, research, decision, radar, ops TO echelon_research;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA backtest, research TO echelon_research;
GRANT SELECT, INSERT, UPDATE ON decision.prompt_cache, decision.prompt_skills TO echelon_research;
GRANT SELECT ON radar.filter_rulesets, radar.whales, radar.trader_candidates, radar.candidate_pool_daily_snapshots TO echelon_research;
GRANT SELECT ON ops.runtime_configs TO echelon_research;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA backtest, research TO echelon_research;

-- +goose Down
REVOKE ALL ON ALL TABLES IN SCHEMA backtest, research, decision, radar, ops, collector, engine, vault FROM echelon_research, echelon_core, echelon_exec, echelon_vault_rw, echelon_copy_agent_ro;
REVOKE ALL ON SCHEMA backtest, research, decision, radar, ops, collector, engine, vault FROM echelon_research, echelon_core, echelon_exec, echelon_vault_rw, echelon_copy_agent_ro;
