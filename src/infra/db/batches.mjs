/**
 * Read-only SQLite queries for batches, batch_tasks, and batch_reviews.
 * Ported from relie/server/src/infra/db/batches.rs (batch_to_json / task_to_json)
 * and relie/server/src/infra/db/reviews.rs (list_batch_reviews).
 */

const BATCH_COLS = `id, goal_id, source_session_id, title, project, repo_root,
  base_branch, integration_branch, integration_worktree, status,
  max_concurrency, expected_result, preflight_json, risk_tier`;

const TASK_COLS = `id, batch_id, ord, wave, title, prompt, extra_context,
  engine, model, status, session_id, worktree_path, branch_name,
  error, owned_files, expected_outcome`;

const REVIEW_COLS = `id, batch_id, round, profile, session_id, status,
  verdict, summary, result_json, created_at, updated_at`;

function parseJsonOrNull(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseJsonArray(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function taskToJson(row) {
  return {
    id: row.id,
    batchId: row.batch_id,
    ord: row.ord,
    wave: row.wave,
    title: row.title,
    prompt: row.prompt,
    extraContext: row.extra_context,
    engine: row.engine ?? null,
    model: row.model ?? null,
    status: row.status,
    sessionId: row.session_id ?? null,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    error: row.error ?? null,
    ownedFiles: parseJsonArray(row.owned_files),
    expectedOutcome: row.expected_outcome,
  };
}

function reviewToJson(row) {
  return {
    id: row.id,
    batchId: row.batch_id,
    round: row.round,
    profile: row.profile,
    sessionId: row.session_id ?? null,
    status: row.status,
    verdict: row.verdict ?? null,
    summary: row.summary,
    resultJson: row.result_json ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function listBatchTasks(db, batchId) {
  return db
    .prepare(
      `SELECT ${TASK_COLS}
       FROM batch_tasks
       WHERE batch_id = ?
       ORDER BY wave ASC, ord ASC, id ASC`,
    )
    .all(batchId)
    .map(taskToJson);
}

function listBatchReviews(db, batchId) {
  return db
    .prepare(
      `SELECT ${REVIEW_COLS}
       FROM batch_reviews
       WHERE batch_id = ?
       ORDER BY round ASC, id ASC`,
    )
    .all(batchId)
    .map(reviewToJson);
}

function batchToJson(db, row) {
  const tasks = listBatchTasks(db, row.id);
  const reviews = listBatchReviews(db, row.id);
  return {
    id: row.id,
    goalId: row.goal_id ?? null,
    sourceSessionId: row.source_session_id,
    title: row.title,
    project: row.project ?? null,
    repoRoot: row.repo_root,
    baseBranch: row.base_branch,
    integrationBranch: row.integration_branch,
    integrationWorktree: row.integration_worktree ?? '',
    status: row.status,
    maxConcurrency: Math.max(1, Number(row.max_concurrency ?? 1)),
    expectedResult: row.expected_result ?? null,
    riskTier: row.risk_tier ?? null,
    preflight: parseJsonOrNull(row.preflight_json),
    reviews,
    tasks,
  };
}

/**
 * Lists up to 30 most recent batches (optionally filtered by `goalId`),
 * each hydrated with its ordered `tasks` and `reviews`.
 */
export function listBatches(db, goalId = null) {
  const rows =
    goalId == null
      ? db
          .prepare(`SELECT ${BATCH_COLS} FROM batches ORDER BY id DESC LIMIT 30`)
          .all()
      : db
          .prepare(
            `SELECT ${BATCH_COLS} FROM batches WHERE goal_id = ? ORDER BY id DESC LIMIT 30`,
          )
          .all(goalId);
  return rows.map((row) => batchToJson(db, row));
}

/**
 * Fetches a single batch by `id`, hydrated with `tasks` and `reviews`,
 * or `null` if not found.
 */
export function getBatch(db, id) {
  const row = db
    .prepare(`SELECT ${BATCH_COLS} FROM batches WHERE id = ?`)
    .get(id);
  return row ? batchToJson(db, row) : null;
}
