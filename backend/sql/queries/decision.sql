-- name: GetPromptCache :one
SELECT * FROM decision.prompt_cache
WHERE prompt_hash = $1
  AND model_name = $2
  AND questions_hash = $3;

-- name: RecordPromptCacheHit :exec
UPDATE decision.prompt_cache
SET hit_count = hit_count + 1,
    last_hit_at = NOW()
WHERE prompt_hash = $1
  AND model_name = $2
  AND questions_hash = $3;

-- name: InsertPromptCacheDoNothing :execrows
INSERT INTO decision.prompt_cache (
    prompt_hash, model_name, questions_hash, response_json, latency_ms, cached_at
)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (prompt_hash, model_name, questions_hash) DO NOTHING;

-- name: CountPromptCache :one
SELECT COUNT(*)::bigint FROM decision.prompt_cache;

-- name: ListPromptCacheEntries :many
SELECT * FROM decision.prompt_cache
WHERE ($1::text = '' OR model_name = $1)
ORDER BY last_hit_at DESC, cached_at DESC
LIMIT $2 OFFSET $3;

-- name: InsertPromptSkill :one
INSERT INTO decision.prompt_skills (
    skill_id, skill_digest, name, category, status, priority,
    trigger_dsl, prompt_block_en, counter_examples_en, incompatible_skills,
    max_tokens, parent_digest, created_by_round_id, change_notes
)
VALUES (
    $1, $2, $3, $4, $5, $6,
    $7, $8, $9, $10,
    $11, sqlc.narg('parent_digest'), sqlc.narg('created_by_round_id'), sqlc.narg('change_notes')
)
ON CONFLICT (skill_id, skill_digest) DO NOTHING
RETURNING *;

-- name: ListActivePromptSkills :many
SELECT * FROM decision.prompt_skills
WHERE status = 'active'
ORDER BY priority ASC, skill_id ASC;

-- name: ListAllPromptSkills :many
SELECT * FROM decision.prompt_skills
WHERE ($1::boolean = FALSE OR status = 'active')
ORDER BY priority ASC, skill_id ASC, created_at DESC
LIMIT $2 OFFSET $3;

-- name: ArchiveActivePromptSkill :exec
UPDATE decision.prompt_skills
SET status = 'archived',
    updated_at = NOW()
WHERE skill_id = $1 AND status = 'active';

-- name: ActivatePromptSkill :one
UPDATE decision.prompt_skills
SET status = 'active',
    updated_at = NOW()
WHERE skill_id = $1 AND skill_digest = $2
RETURNING *;
