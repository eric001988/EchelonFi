-- name: InsertExperimentRound :one
INSERT INTO research.experiment_rounds (
    round_code, experiment_type, dataset_split, holdout_consumed,
    window_start_ms, window_end_ms, koi_ruleset_hash, assembler_hash,
    questions_hash, skill_digests, git_commit_sha, sizing_formula_params,
    hypothesis, status
)
VALUES (
    $1, $2, $3, $4,
    $5, $6, sqlc.narg('koi_ruleset_hash'), sqlc.narg('assembler_hash'),
    sqlc.narg('questions_hash'), $7, sqlc.narg('git_commit_sha'), $8,
    $9, 'pending'
)
RETURNING *;

-- name: GetExperimentRound :one
SELECT * FROM research.experiment_rounds WHERE id = $1;

-- name: ListExperimentRounds :many
SELECT * FROM research.experiment_rounds
WHERE ($1::text = '' OR status = $1)
  AND ($2::text = '' OR experiment_type = $2)
ORDER BY created_at DESC
LIMIT $3 OFFSET $4;

-- name: ListExperimentRoundWindows :many
SELECT experiment_type, dataset_split, window_start_ms, window_end_ms, holdout_consumed
FROM research.experiment_rounds
ORDER BY created_at ASC;

-- name: ClaimExperimentRounds :many
UPDATE research.experiment_rounds
SET status = 'running',
    owner_instance_id = $1,
    lease_expires_at = NOW() + make_interval(secs => $2::int),
    state_epoch = state_epoch + 1,
    started_at = COALESCE(started_at, NOW())
WHERE id IN (
    SELECT id
    FROM research.experiment_rounds
    WHERE status = 'pending'
       OR (status = 'running' AND (owner_instance_id IS NULL OR lease_expires_at < NOW()))
    ORDER BY created_at ASC
    LIMIT $3
    FOR UPDATE SKIP LOCKED
)
RETURNING *;

-- name: UpdateExperimentRoundResult :one
UPDATE research.experiment_rounds
SET status = $3,
    blind_baseline_metrics = COALESCE(sqlc.narg('blind_baseline_metrics'), blind_baseline_metrics),
    candidate_metrics = COALESCE(sqlc.narg('candidate_metrics'), candidate_metrics),
    delta_vs_blind = COALESCE(sqlc.narg('delta_vs_blind'), delta_vs_blind),
    error_attribution_summary = COALESCE(sqlc.narg('error_attribution_summary'), error_attribution_summary),
    leakage_audit_passed = $4,
    leakage_audit_report = COALESCE(sqlc.narg('leakage_audit_report'), leakage_audit_report),
    overfit_check_passed = $5,
    artifact_manifest_path = COALESCE(sqlc.narg('artifact_manifest_path'), artifact_manifest_path),
    wiki_page_path = COALESCE(sqlc.narg('wiki_page_path'), wiki_page_path),
    conclusion = COALESCE(sqlc.narg('conclusion'), conclusion),
    owner_instance_id = NULL,
    lease_expires_at = NULL,
    completed_at = CASE WHEN $3 IN ('completed', 'failed', 'invalidated') THEN NOW() ELSE completed_at END
WHERE id = $1 AND state_epoch = $2
RETURNING *;

-- name: InsertAgentRun :one
INSERT INTO research.agent_runs (
    round_id, agent_role, model_name, input_digest, output_summary,
    verdict, token_usage_json, cost_usd, latency_ms
)
VALUES (
    $1, $2, $3, $4, sqlc.narg('output_summary'),
    sqlc.narg('verdict'), $5, $6, sqlc.narg('latency_ms')
)
RETURNING *;

-- name: ListAgentRunsByRound :many
SELECT * FROM research.agent_runs
WHERE round_id = $1
ORDER BY created_at ASC;

-- name: InsertProposal :one
INSERT INTO research.proposals (
    round_id, target_service, proposal_type, title, status,
    target_artifact_digest, baseline_artifact_digest, git_branch,
    pr_url, pr_number, git_commit_sha, prev_commit_sha, deployed_image_tag,
    report_markdown, diff_summary, metrics_comparison
)
VALUES (
    $1, $2, $3, $4, 'pending_review',
    $5, sqlc.narg('baseline_artifact_digest'), $6,
    sqlc.narg('pr_url'), sqlc.narg('pr_number'),
    sqlc.narg('git_commit_sha'), sqlc.narg('prev_commit_sha'), sqlc.narg('deployed_image_tag'),
    $7, $8, $9
)
RETURNING *;

-- name: GetProposal :one
SELECT * FROM research.proposals WHERE id = $1;

-- name: ListProposalsByStatus :many
SELECT * FROM research.proposals
WHERE ($1::text = '' OR status = $1)
ORDER BY created_at DESC
LIMIT $2 OFFSET $3;

-- name: AdvanceProposalStatusCAS :one
UPDATE research.proposals
SET status = $3,
    reviewed_by = COALESCE(sqlc.narg('reviewed_by'), reviewed_by),
    review_comment = COALESCE(sqlc.narg('review_comment'), review_comment),
    reviewed_at = CASE WHEN $3 IN ('approved', 'rejected') THEN NOW() ELSE reviewed_at END,
    git_commit_sha = COALESCE(sqlc.narg('git_commit_sha'), git_commit_sha),
    prev_commit_sha = COALESCE(sqlc.narg('prev_commit_sha'), prev_commit_sha),
    deployed_image_tag = COALESCE(sqlc.narg('deployed_image_tag'), deployed_image_tag),
    deployed_at = CASE WHEN $3 = 'deployed' THEN NOW() ELSE deployed_at END,
    rolled_back_at = CASE WHEN $3 = 'rolled_back' THEN NOW() ELSE rolled_back_at END,
    rollback_reason = COALESCE(sqlc.narg('rollback_reason'), rollback_reason),
    updated_at = NOW()
WHERE id = $1 AND status = $2
RETURNING *;

-- name: InsertProposalEvent :one
INSERT INTO research.proposal_events (proposal_id, from_status, to_status, actor, detail_json)
VALUES ($1, sqlc.narg('from_status'), $2, $3, $4)
RETURNING *;

-- name: ListProposalEvents :many
SELECT * FROM research.proposal_events
WHERE proposal_id = $1
ORDER BY seq ASC;
