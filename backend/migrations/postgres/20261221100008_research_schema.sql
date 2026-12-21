-- +goose Up
-- research schema：实验台账（数据库级盲测锁见索引迁移）、Agent 编排记录与提案发布状态机
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS research.experiment_rounds (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_code                TEXT NOT NULL UNIQUE,
    experiment_type           TEXT NOT NULL CHECK (experiment_type IN (
                                'koi_ruleset_oos',
                                'decision_skills_tuning',
                                'decision_holdout_eval',
                                'end_to_end_replay'
                              )),
    dataset_split             TEXT NOT NULL CHECK (dataset_split IN ('train', 'validation', 'sealed_holdout')),
    holdout_consumed          BOOLEAN NOT NULL DEFAULT FALSE,
    window_start_ms           BIGINT NOT NULL,
    window_end_ms             BIGINT NOT NULL CHECK (window_end_ms > window_start_ms),
    koi_ruleset_hash          CHAR(64) REFERENCES radar.filter_rulesets(ruleset_hash) ON DELETE SET NULL,
    assembler_hash            CHAR(16),
    questions_hash            CHAR(64),
    skill_digests             JSONB NOT NULL DEFAULT '[]'::jsonb,
    git_commit_sha            CHAR(40),
    sizing_formula_params     JSONB NOT NULL DEFAULT '{}'::jsonb,
    hypothesis                TEXT NOT NULL,
    status                    TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'invalidated')) DEFAULT 'pending',
    blind_baseline_metrics    JSONB,
    candidate_metrics         JSONB,
    delta_vs_blind            JSONB,
    error_attribution_summary JSONB,
    leakage_audit_passed      BOOLEAN NOT NULL DEFAULT FALSE,
    leakage_audit_report      JSONB,
    overfit_check_passed      BOOLEAN NOT NULL DEFAULT FALSE,
    artifact_manifest_path    TEXT,
    wiki_page_path            TEXT,
    conclusion                TEXT,
    owner_instance_id         TEXT,
    lease_expires_at          TIMESTAMPTZ,
    state_epoch               BIGINT NOT NULL DEFAULT 0,
    started_at                TIMESTAMPTZ,
    completed_at              TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (dataset_split <> 'sealed_holdout' OR experiment_type IN ('decision_holdout_eval', 'koi_ruleset_oos'))
);

CREATE TABLE IF NOT EXISTS research.agent_runs (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_id           UUID NOT NULL REFERENCES research.experiment_rounds(id) ON DELETE CASCADE,
    agent_role         TEXT NOT NULL CHECK (agent_role IN ('researcher', 'reviewer')),
    model_name         TEXT NOT NULL,
    input_digest       CHAR(64) NOT NULL,
    output_summary     JSONB,
    verdict            TEXT CHECK (verdict IS NULL OR verdict IN ('pass', 'revise', 'reject')),
    token_usage_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    cost_usd           NUMERIC(28, 10) NOT NULL DEFAULT 0,
    latency_ms         DOUBLE PRECISION,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research.proposals (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_id                 UUID NOT NULL REFERENCES research.experiment_rounds(id) ON DELETE RESTRICT,
    target_service           TEXT NOT NULL CHECK (target_service IN ('radar-worker', 'decision-worker')),
    proposal_type            TEXT NOT NULL CHECK (proposal_type IN (
                               'koi_ruleset_change', 'decision_skills_change', 'copy_threshold_calibration'
                             )),
    title                    TEXT NOT NULL,
    status                   TEXT NOT NULL CHECK (status IN (
                               'pending_review', 'approved', 'rejected', 'releasing',
                               'deployed', 'rolled_back', 'superseded'
                             )) DEFAULT 'pending_review',
    target_artifact_digest   CHAR(64) NOT NULL,
    baseline_artifact_digest CHAR(64),
    git_branch               TEXT NOT NULL UNIQUE,
    pr_url                   TEXT,
    pr_number                INTEGER,
    git_commit_sha           CHAR(40),
    prev_commit_sha          CHAR(40),
    deployed_image_tag       TEXT,
    report_markdown          TEXT NOT NULL,
    diff_summary             JSONB NOT NULL DEFAULT '{}'::jsonb,
    metrics_comparison       JSONB NOT NULL DEFAULT '{}'::jsonb,
    reviewed_by              TEXT,
    review_comment           TEXT,
    reviewed_at              TIMESTAMPTZ,
    deployed_at              TIMESTAMPTZ,
    rolled_back_at           TIMESTAMPTZ,
    rollback_reason          TEXT,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research.proposal_events (
    seq          BIGSERIAL PRIMARY KEY,
    proposal_id  UUID NOT NULL REFERENCES research.proposals(id) ON DELETE CASCADE,
    from_status  TEXT,
    to_status    TEXT NOT NULL,
    actor        TEXT NOT NULL,
    detail_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- +goose Down
DROP TABLE IF EXISTS research.proposal_events;
DROP TABLE IF EXISTS research.proposals;
DROP TABLE IF EXISTS research.agent_runs;
DROP TABLE IF EXISTS research.experiment_rounds;
