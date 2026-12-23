-- +goose Up
-- Expand 迁移：放宽 research.proposals 的 target_service 与 proposal_type CHECK 约束，
-- 支持全部 L3 微服务与 L4 独立服务提交受控版本迭代申请。
SET LOCAL lock_timeout = '2s';

ALTER TABLE research.proposals
    DROP CONSTRAINT IF EXISTS proposals_target_service_check,
    ADD CONSTRAINT proposals_target_service_check CHECK (target_service IN (
        'audit-logger',
        'copy-engine',
        'decision-worker',
        'intel-scraper',
        'outbox-relay',
        'radar-worker',
        'trade-collector',
        'whale-ingest',
        'account-vault',
        'ai-research-service',
        'backtest-service'
    ));

ALTER TABLE research.proposals
    DROP CONSTRAINT IF EXISTS proposals_proposal_type_check,
    ADD CONSTRAINT proposals_proposal_type_check CHECK (proposal_type IN (
        'koi_ruleset_change',
        'decision_skills_change',
        'copy_threshold_calibration',
        'service_release'
    ));

-- +goose Down
ALTER TABLE research.proposals
    DROP CONSTRAINT IF EXISTS proposals_proposal_type_check,
    ADD CONSTRAINT proposals_proposal_type_check CHECK (proposal_type IN (
        'koi_ruleset_change',
        'decision_skills_change',
        'copy_threshold_calibration'
    ));

ALTER TABLE research.proposals
    DROP CONSTRAINT IF EXISTS proposals_target_service_check,
    ADD CONSTRAINT proposals_target_service_check CHECK (target_service IN (
        'radar-worker',
        'decision-worker'
    ));
