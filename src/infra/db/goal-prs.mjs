/**
 * SQLite persistence for goal PRs (single and stacked layers).
 */

const GOAL_PR_COLS =
  'goal_id, repo, ticket, branch, base, number, url, stack_key, layer_index, layer_count, layer_name, state, superseded_by, head_sha, merge_commit, updated_at';

function requireGoalId(goalId) {
  const num = typeof goalId === 'number' ? goalId : Number(goalId);
  if (!Number.isInteger(num)) {
    throw new Error('Goal PR goalId must be an integer');
  }
  return num;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function int(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function prFromRow(row) {
  if (!row) return null;
  return {
    goalId: Number(row.goal_id),
    repo: row.repo ?? '',
    ticket: row.ticket ?? '',
    branch: row.branch ?? '',
    base: row.base ?? '',
    number: row.number != null ? Number(row.number) : null,
    url: row.url ?? '',
    stackKey: row.stack_key ?? '',
    layerIndex: int(row.layer_index, 0),
    layerCount: int(row.layer_count, 1),
    layerName: row.layer_name ?? '',
    state: row.state ?? 'open',
    supersededBy: row.superseded_by ?? '',
    headSha: row.head_sha ?? '',
    mergeCommit: row.merge_commit ?? '',
    updatedAt: row.updated_at ?? '',
  };
}

/**
 * Ensure the `goal_prs` table exists without touching `PRAGMA user_version`.
 * Idempotent.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureGoalPrsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS goal_prs (
      goal_id INTEGER NOT NULL,
      repo TEXT NOT NULL DEFAULT '',
      ticket TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT '',
      base TEXT NOT NULL DEFAULT '',
      number INTEGER,
      url TEXT NOT NULL DEFAULT '',
      stack_key TEXT NOT NULL DEFAULT '',
      layer_index INTEGER NOT NULL DEFAULT 0,
      layer_count INTEGER NOT NULL DEFAULT 1,
      layer_name TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'merged', 'superseded')),
      superseded_by TEXT NOT NULL DEFAULT '',
      head_sha TEXT NOT NULL DEFAULT '',
      merge_commit TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (goal_id, repo, branch)
    );
  `);
}

/**
 * List a goal's PRs ordered by ticket, then stack layer order.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 */
export function listGoalPrs(db, goalId) {
  ensureGoalPrsSchema(db);
  return db
    .prepare(
      `SELECT ${GOAL_PR_COLS}
       FROM goal_prs
       WHERE goal_id = ?1
       ORDER BY ticket, layer_index ASC, number ASC, rowid ASC`,
    )
    .all(requireGoalId(goalId))
    .map(prFromRow);
}

/**
 * Insert or update a goal PR keyed by `(goal_id, repo, branch)`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{
 *   repo?: unknown, ticket?: unknown, branch?: unknown, base?: unknown,
 *   number?: number | null, url?: unknown, stackKey?: unknown,
 *   layerIndex?: number, layerCount?: number, layerName?: unknown,
 *   state?: string, supersededBy?: unknown, headSha?: unknown, mergeCommit?: unknown,
 * }} pr
 * @param {string} [now]
 */
export function upsertGoalPr(db, goalId, pr = {}, now = new Date().toISOString()) {
  ensureGoalPrsSchema(db);
  const cleanGoalId = requireGoalId(goalId);

  const repo = text(pr.repo);
  const branch = text(pr.branch);
  const number = pr.number == null || pr.number === '' ? null : Number(pr.number);
  const state = text(pr.state).toLowerCase();
  const cleanState = state === 'merged' || state === 'superseded' || state === 'open' ? state : 'open';

  const row = db
    .prepare(
      `INSERT INTO goal_prs (
         goal_id, repo, ticket, branch, base, number, url, stack_key,
         layer_index, layer_count, layer_name, state, superseded_by, head_sha, merge_commit, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
       ON CONFLICT(goal_id, repo, branch) DO UPDATE SET
         ticket = excluded.ticket,
         base = excluded.base,
         number = excluded.number,
         url = excluded.url,
         stack_key = excluded.stack_key,
         layer_index = excluded.layer_index,
         layer_count = excluded.layer_count,
         layer_name = excluded.layer_name,
         state = excluded.state,
         superseded_by = excluded.superseded_by,
         head_sha = excluded.head_sha,
         merge_commit = excluded.merge_commit,
         updated_at = excluded.updated_at
       RETURNING ${GOAL_PR_COLS}`,
    )
    .get(
      cleanGoalId,
      repo,
      text(pr.ticket),
      branch,
      text(pr.base),
      Number.isFinite(number) ? number : null,
      text(pr.url),
      text(pr.stackKey),
      int(pr.layerIndex, 0),
      int(pr.layerCount, 1),
      text(pr.layerName),
      cleanState,
      text(pr.supersededBy),
      text(pr.headSha),
      text(pr.mergeCommit),
      now,
    );

  return prFromRow(row);
}

/**
 * Mark a goal PR (identified by `repo` + `branch`) as superseded by `supersededBy`.
 * Returns the updated PR, or `null` when no such PR exists.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{ repo?: unknown, branch?: unknown }} pr
 * @param {string} [supersededBy]
 * @param {string} [now]
 */
export function supersedeGoalPr(db, goalId, pr = {}, supersededBy = '', now = new Date().toISOString()) {
  ensureGoalPrsSchema(db);
  const repo = text(pr.repo);
  const branch = text(pr.branch);
  const row = db
    .prepare(
      `UPDATE goal_prs
       SET state = 'superseded', superseded_by = ?3, updated_at = ?4
       WHERE goal_id = ?1 AND repo = ?2 AND branch = ?5
       RETURNING ${GOAL_PR_COLS}`,
    )
    .get(requireGoalId(goalId), repo, text(supersededBy), now, branch);
  return prFromRow(row);
}
