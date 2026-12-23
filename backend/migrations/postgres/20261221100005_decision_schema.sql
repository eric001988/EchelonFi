-- +goose Up
-- decision schema：单一精简 response_json 缓存与基于 skill_digest 的 Skill 注册表
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS decision.prompt_cache (
    prompt_hash    CHAR(64) NOT NULL,
    model_name     TEXT NOT NULL,
    questions_hash CHAR(64) NOT NULL,
    response_json  JSONB NOT NULL,
    latency_ms     DOUBLE PRECISION NOT NULL DEFAULT 0,
    hit_count      BIGINT NOT NULL DEFAULT 0,
    cached_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_hit_at    TIMESTAMPTZ,
    PRIMARY KEY (prompt_hash, model_name, questions_hash)
);

CREATE TABLE IF NOT EXISTS decision.prompt_skills (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    skill_id             TEXT NOT NULL,
    skill_digest         CHAR(16) NOT NULL,
    name                 TEXT NOT NULL,
    category             TEXT NOT NULL CHECK (category IN (
                           'trend', 'regime_filter', 'anti_martingale',
                           'crowding', 'macro_news', 'koi_state', 'portfolio_risk', 'sizing'
                         )),
    status               TEXT NOT NULL CHECK (status IN ('draft', 'validation', 'active', 'archived', 'deprecated')) DEFAULT 'draft',
    priority             INTEGER NOT NULL DEFAULT 100,
    trigger_dsl          JSONB NOT NULL,
    prompt_block_en      TEXT NOT NULL,
    counter_examples_en  TEXT NOT NULL DEFAULT '',
    incompatible_skills  TEXT[] NOT NULL DEFAULT '{}',
    max_tokens           INTEGER NOT NULL DEFAULT 180 CHECK (max_tokens BETWEEN 20 AND 500),
    parent_digest        CHAR(16),
    created_by_round_id  UUID,
    change_notes         TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (skill_id, skill_digest)
);

-- +goose Down
DROP TABLE IF EXISTS decision.prompt_skills;
DROP TABLE IF EXISTS decision.prompt_cache;
