/**
 * Read-only SQLite queries for batches, batch_tasks, and batch_reviews.
 * Ported from relie/server/src/infra/db/batches.rs (batch_to_json / task_to_json)
 * and relie/server/src/infra/db/reviews.rs (list_batch_reviews).
 */

import {
  hasNonDefaultExecutionPolicy,
  pickExecutionPolicy,
  validateExecutionPolicy,
} from '../../domain/execution-policy.mjs';

const BATCH_COLS = `id, goal_id, source_session_id, title, project, repo_root,
  base_branch, integration_branch, integration_worktree, status,
  max_concurrency, expected_result, preflight_json, risk_tier, created_at, updated_at`;

/** How a batch finishes: `manual` stops for you at merge/conflicts; `auto` resolves and merges itself. */
export const BATCH_AUTONOMY = Object.freeze(['manual', 'auto']);

/** `value` as a valid autonomy mode (anything unknown is `manual`, the safe default). */
export function normalizeAutonomy(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'auto' ? 'auto' : 'manual';
}

const autonomyColumn = new WeakMap();

/**
 * Ensures `batches.autonomy` exists (older/shared databases lack it) without touching `user_version`.
 * Returns whether the column is available; a read-only connection that can't add it reads every
 * batch as `manual`.
 */
export function ensureBatchAutonomyColumn(db) {
  if (!db) return false;
  if (autonomyColumn.has(db)) return autonomyColumn.get(db);
  let ok = false;
  try {
    const cols = db.prepare('PRAGMA table_info(batches)').all();
    ok = cols.some((c) => c.name === 'autonomy');
    if (!ok && cols.length > 0) {
      db.exec("ALTER TABLE batches ADD COLUMN autonomy TEXT NOT NULL DEFAULT 'manual'");
      ok = true;
    }
  } catch {
    ok = false;
  }
  autonomyColumn.set(db, ok);
  return ok;
}

/**
 * How a finished batch lands: `merge` merges the integration branch into the base branch locally;
 * `pr` pushes the integration branch and opens a GitHub pull request with `gh` instead;
 * `stack` pushes one branch per wave and opens a stacked pull request for each wave.
 */
export const BATCH_FINISH = Object.freeze(['merge', 'pr', 'stack']);

/** `value` as a valid finish mode (anything unknown is `merge`, the original behaviour). */
export function normalizeFinish(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'pr') return 'pr';
  if (v === 'stack' || v === 'stacked') return 'stack';
  return 'merge';
}

const finishColumns = new WeakMap();

/**
 * Ensures `batches.finish_mode` and `batches.pr_url` exist (older/shared databases lack them) without
 * touching `user_version`. A read-only connection that can't add them reads every batch as `merge`.
 */
export function ensureBatchFinishColumns(db) {
  if (!db) return false;
  if (finishColumns.has(db)) return finishColumns.get(db);
  let ok = false;
  try {
    const cols = db.prepare('PRAGMA table_info(batches)').all();
    if (cols.length > 0) {
      const names = new Set(cols.map((c) => c.name));
      if (!names.has('finish_mode')) db.exec("ALTER TABLE batches ADD COLUMN finish_mode TEXT NOT NULL DEFAULT 'merge'");
      if (!names.has('pr_url')) db.exec("ALTER TABLE batches ADD COLUMN pr_url TEXT NOT NULL DEFAULT ''");
      ok = true;
    }
  } catch {
    ok = false;
  }
  finishColumns.set(db, ok);
  return ok;
}

const layersColumn = new WeakMap();

/**
 * Ensures `batches.layers_json` exists (older/shared databases lack it) without touching
 * `user_version`. A read-only connection that can't add it reads every batch with `layers: []`.
 */
export function ensureBatchLayersColumn(db) {
  if (!db) return false;
  if (layersColumn.has(db)) return layersColumn.get(db);
  let ok = false;
  try {
    const cols = db.prepare('PRAGMA table_info(batches)').all();
    ok = cols.some((c) => c.name === 'layers_json');
    if (!ok && cols.length > 0) {
      db.exec("ALTER TABLE batches ADD COLUMN layers_json TEXT NOT NULL DEFAULT '[]'");
      ok = true;
    }
  } catch {
    ok = false;
  }
  layersColumn.set(db, ok);
  return ok;
}

const budgetColumn = new WeakMap();

/**
 * Ensures `batches.budget_json` exists (older/shared databases lack it) without touching
 * `user_version`. A read-only connection that can't add it reads every batch with `budget: null`.
 */
export function ensureBatchBudgetColumn(db) {
  if (!db) return false;
  if (budgetColumn.has(db)) return budgetColumn.get(db);
  let ok = false;
  try {
    const cols = db.prepare('PRAGMA table_info(batches)').all();
    ok = cols.some((c) => c.name === 'budget_json');
    if (!ok && cols.length > 0) {
      db.exec('ALTER TABLE batches ADD COLUMN budget_json TEXT DEFAULT NULL');
      ok = true;
    }
  } catch {
    ok = false;
  }
  budgetColumn.set(db, ok);
  return ok;
}

const taskPolicyColumns = new WeakMap();

/**
 * Ensures execution-policy columns exist on `batch_tasks` (older/shared databases lack them)
 * without touching `user_version`. A read-only connection that can't add them reads every task
 * with default policy values (`null` role/difficulty/effort/limits/budget, unpinned, fallback allowed).
 */
export function ensureTaskExecutionPolicyColumns(db) {
  if (!db) return false;
  if (taskPolicyColumns.has(db)) return taskPolicyColumns.get(db);
  let ok = false;
  try {
    const cols = db.prepare('PRAGMA table_info(batch_tasks)').all();
    if (cols.length > 0) {
      const names = new Set(cols.map((c) => c.name));
      if (!names.has('role')) db.exec('ALTER TABLE batch_tasks ADD COLUMN role TEXT DEFAULT NULL');
      if (!names.has('difficulty')) db.exec('ALTER TABLE batch_tasks ADD COLUMN difficulty TEXT DEFAULT NULL');
      if (!names.has('effort')) db.exec('ALTER TABLE batch_tasks ADD COLUMN effort TEXT DEFAULT NULL');
      if (!names.has('engine_pin')) db.exec('ALTER TABLE batch_tasks ADD COLUMN engine_pin INTEGER NOT NULL DEFAULT 0');
      if (!names.has('model_pin')) db.exec('ALTER TABLE batch_tasks ADD COLUMN model_pin INTEGER NOT NULL DEFAULT 0');
      if (!names.has('allow_fallback')) db.exec('ALTER TABLE batch_tasks ADD COLUMN allow_fallback INTEGER NOT NULL DEFAULT 1');
      if (!names.has('limits_json')) db.exec('ALTER TABLE batch_tasks ADD COLUMN limits_json TEXT DEFAULT NULL');
      if (!names.has('budget_json')) db.exec('ALTER TABLE batch_tasks ADD COLUMN budget_json TEXT DEFAULT NULL');
      ok = true;
    }
  } catch {
    ok = false;
  }
  taskPolicyColumns.set(db, ok);
  return ok;
}

function batchCols(db) {
  const autonomy = ensureBatchAutonomyColumn(db) ? 'autonomy' : "'manual' AS autonomy";
  const finish = ensureBatchFinishColumns(db) ? 'finish_mode, pr_url' : "'merge' AS finish_mode, '' AS pr_url";
  const layers = ensureBatchLayersColumn(db) ? 'layers_json' : "'[]' AS layers_json";
  const budget = ensureBatchBudgetColumn(db) ? 'budget_json' : 'NULL AS budget_json';
  return `${BATCH_COLS}, ${autonomy}, ${finish}, ${layers}, ${budget}`;
}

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

function normalizeLayer(layer) {
  if (!layer || typeof layer !== 'object') return null;
  const waves = Array.isArray(layer.waves)
    ? layer.waves.map((w) => Number(w)).filter((w) => Number.isFinite(w) && w > 0).map((w) => Math.trunc(w))
    : [];
  const rawWave = Number(layer.wave);
  const wave = Number.isFinite(rawWave) && rawWave > 0
    ? Math.trunc(rawWave)
    : (waves.length > 0 ? waves[0] : null);
  if (wave == null) return null;
  const rawIndex = Number(layer.index);
  const index = Number.isFinite(rawIndex) && rawIndex > 0 ? Math.trunc(rawIndex) : undefined;
  const name = typeof layer.name === 'string' ? layer.name.trim() : '';
  return {
    ...(index != null ? { index } : {}),
    ...(name ? { name } : {}),
    ...(waves.length > 0 ? { waves } : {}),
    wave,
    branch: String(layer.branch ?? ''),
    base: String(layer.base ?? ''),
    prUrl: String(layer.prUrl ?? ''),
    prState: String(layer.prState ?? ''),
  };
}

function normalizeLayers(layers) {
  if (!Array.isArray(layers)) return [];
  return layers.map(normalizeLayer).filter(Boolean);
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
    role: row.role ?? null,
    difficulty: row.difficulty ?? null,
    effort: row.effort ?? null,
    enginePin: Boolean(row.engine_pin),
    modelPin: Boolean(row.model_pin),
    allowFallback: row.allow_fallback == null ? true : Boolean(row.allow_fallback),
    limits: parseJsonOrNull(row.limits_json),
    budget: parseJsonOrNull(row.budget_json),
    status: row.status,
    sessionId: row.session_id ?? null,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    error: row.error ?? null,
    ownedFiles: parseJsonArray(row.owned_files),
    expectedOutcome: row.expected_outcome,
    updatedAt: row.updated_at,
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
      `SELECT *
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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
    autonomy: normalizeAutonomy(row.autonomy),
    finish: normalizeFinish(row.finish_mode),
    prUrl: row.pr_url ?? '',
    layers: normalizeLayers(parseJsonArray(row.layers_json)),
    budget: parseJsonOrNull(row.budget_json),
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
  const cols = batchCols(db);
  const rows =
    goalId == null
      ? db
          .prepare(`SELECT ${cols} FROM batches ORDER BY id DESC LIMIT 30`)
          .all()
      : db
          .prepare(
            `SELECT ${cols} FROM batches WHERE goal_id = ? ORDER BY id DESC LIMIT 30`,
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
    .prepare(`SELECT ${batchCols(db)} FROM batches WHERE id = ?`)
    .get(id);
  return row ? batchToJson(db, row) : null;
}

/** Inserts a new batch row and returns its numeric id. */
export function createBatchRecord(
  db,
  { goalId = null, sourceSessionId = 'standalone', title, project = null, repoRoot = '', baseBranch = '', maxConcurrency = 3, expectedResult = null, autonomy = 'manual', finish = 'merge', layers = [], budget = null, now = new Date().toISOString() },
) {
  const mode = normalizeAutonomy(autonomy);
  if (mode !== 'manual' && !ensureBatchAutonomyColumn(db)) {
    throw new Error('This database cannot store batch autonomy (batches.autonomy column is missing)');
  }
  const finishMode = normalizeFinish(finish);
  if (finishMode !== 'merge' && !ensureBatchFinishColumns(db)) {
    throw new Error('This database cannot store a batch finish mode (batches.finish_mode column is missing)');
  }
  const res = db
    .prepare(
      `INSERT INTO batches (
         goal_id, source_session_id, title, project, repo_root, base_branch,
         integration_branch, integration_worktree, status, max_concurrency, expected_result, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, '', '', 'running', ?7, ?9, ?8, ?8)`,
    )
    .run(goalId, sourceSessionId, title, project, repoRoot, baseBranch, maxConcurrency, now, expectedResult);
  const id = Number(res.lastInsertRowid);
  if (mode !== 'manual') setBatchAutonomy(db, id, mode, now);
  if (finishMode !== 'merge') setBatchFinish(db, id, finishMode, now);
  if (Array.isArray(layers) && layers.length > 0) setBatchLayers(db, id, layers, now);
  if (budget && typeof budget === 'object') setBatchBudget(db, id, budget, now);
  return id;
}

/** Switches how a batch lands (`merge`, `pr`, or `stack`). Returns true when the row changed. */
export function setBatchFinish(db, batchId, finish, now = new Date().toISOString()) {
  if (!ensureBatchFinishColumns(db)) return false;
  const res = db
    .prepare('UPDATE batches SET finish_mode = ?1, updated_at = ?2 WHERE id = ?3 AND finish_mode != ?1')
    .run(normalizeFinish(finish), now, batchId);
  return res.changes === 1;
}

/** Records the pull request a `pr` batch opened. */
export function setBatchPrUrl(db, batchId, url, now = new Date().toISOString()) {
  if (!ensureBatchFinishColumns(db)) return false;
  db.prepare('UPDATE batches SET pr_url = ?1, updated_at = ?2 WHERE id = ?3').run(String(url ?? ''), now, batchId);
  return true;
}

/** Records the stacked PR layers (`[{wave, branch, base, prUrl, prState, index?, name?, waves?}]`) for a batch. */
export function setBatchLayers(db, batchId, layers, now = new Date().toISOString()) {
  if (!ensureBatchLayersColumn(db)) return false;
  const res = db
    .prepare('UPDATE batches SET layers_json = ?1, updated_at = ?2 WHERE id = ?3')
    .run(JSON.stringify(normalizeLayers(layers)), now, batchId);
  return res.changes === 1;
}

/** Records the size budget (`{files, lines, generated}`) for a batch. */
export function setBatchBudget(db, batchId, budget, now = new Date().toISOString()) {
  if (!ensureBatchBudgetColumn(db)) return false;
  const val = budget && typeof budget === 'object' ? JSON.stringify(budget) : null;
  const res = db
    .prepare('UPDATE batches SET budget_json = ?1, updated_at = ?2 WHERE id = ?3')
    .run(val, now, batchId);
  return res.changes === 1;
}

/** Switches a batch between `manual` and `auto`. Returns true when the row changed. */
export function setBatchAutonomy(db, batchId, autonomy, now = new Date().toISOString()) {
  if (!ensureBatchAutonomyColumn(db)) return false;
  const res = db
    .prepare('UPDATE batches SET autonomy = ?1, updated_at = ?2 WHERE id = ?3 AND autonomy != ?1')
    .run(normalizeAutonomy(autonomy), now, batchId);
  return res.changes === 1;
}

/** Updates a batch's integration branch and worktree path. */
export function updateBatchWorktree(db, batchId, { integrationBranch = '', integrationWorktree = '' }) {
  db.prepare('UPDATE batches SET integration_branch = ?1, integration_worktree = ?2 WHERE id = ?3').run(
    integrationBranch,
    integrationWorktree,
    batchId,
  );
}

/** Inserts a batch task row. */
export function insertBatchTask(
  db,
  {
    batchId,
    ord = 0,
    wave = 1,
    title,
    prompt,
    engine = null,
    model = null,
    role = undefined,
    difficulty = undefined,
    complexity = undefined,
    effort = undefined,
    reasoningEffort = undefined,
    enginePin = undefined,
    modelPin = undefined,
    pins = undefined,
    allowFallback = undefined,
    fallback = undefined,
    limits = undefined,
    budget = undefined,
    worktreePath = '',
    branchName = '',
    ownedFiles = [],
    extraContext = '',
    expectedOutcome = '',
    now = new Date().toISOString(),
  },
) {
  const rawTaskPolicy = {
    title,
    engine,
    model,
    role,
    difficulty,
    complexity,
    effort,
    reasoningEffort,
    enginePin,
    modelPin,
    pins,
    allowFallback,
    fallback,
    limits,
    budget,
  };
  const policyCheck = validateExecutionPolicy(rawTaskPolicy);
  if (!policyCheck.ok) {
    throw new Error(`Invalid execution policy: ${policyCheck.errors.join('; ')}`);
  }
  const policy = pickExecutionPolicy(rawTaskPolicy);
  const hasPolicyCols = ensureTaskExecutionPolicyColumns(db);
  if (!hasPolicyCols && hasNonDefaultExecutionPolicy(policy)) {
    throw new Error('This database cannot store task execution policy (batch_tasks policy columns are missing)');
  }

  if (hasPolicyCols) {
    db.prepare(
      `INSERT INTO batch_tasks (
         batch_id, ord, wave, title, prompt, extra_context, engine, model,
         status, worktree_path, branch_name, owned_files, expected_outcome,
         role, difficulty, effort, engine_pin, model_pin, allow_fallback,
         limits_json, budget_json, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?13, ?6, ?7, 'queued', ?8, ?9, ?11, ?12,
                 ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?10, ?10)`,
    ).run(
      batchId,
      ord,
      wave,
      title,
      prompt,
      engine,
      model,
      worktreePath,
      branchName,
      now,
      JSON.stringify(ownedFiles),
      expectedOutcome,
      extraContext,
      policy.role ?? null,
      policy.difficulty ?? null,
      policy.effort ?? null,
      policy.enginePin === true ? 1 : 0,
      policy.modelPin === true ? 1 : 0,
      policy.allowFallback === false ? 0 : 1,
      policy.limits ? JSON.stringify(policy.limits) : null,
      policy.budget ? JSON.stringify(policy.budget) : null,
    );
    return;
  }

  db.prepare(
    `INSERT INTO batch_tasks (
       batch_id, ord, wave, title, prompt, extra_context, engine, model,
       status, worktree_path, branch_name, owned_files, expected_outcome, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?13, ?6, ?7, 'queued', ?8, ?9, ?11, ?12, ?10, ?10)`,
  ).run(
    batchId,
    ord,
    wave,
    title,
    prompt,
    engine,
    model,
    worktreePath,
    branchName,
    now,
    JSON.stringify(ownedFiles),
    expectedOutcome,
    extraContext,
  );
}

/** Updates a batch's status only when it differs from `status`. Returns true if changed. */
export function updateBatchStatus(db, batchId, status, now = new Date().toISOString()) {
  const res = db.prepare('UPDATE batches SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status != ?1').run(
    status,
    now,
    batchId,
  );
  return res.changes === 1;
}

/** Updates a task's status (and optional error). */
export function updateTaskStatus(db, taskId, status, { error = null, sessionId = undefined, now = new Date().toISOString() } = {}) {
  if (sessionId !== undefined) {
    db.prepare('UPDATE batch_tasks SET status = ?1, session_id = ?2, error = ?3, updated_at = ?4 WHERE id = ?5').run(
      status,
      sessionId,
      error,
      now,
      taskId,
    );
    return;
  }
  db.prepare('UPDATE batch_tasks SET status = ?1, error = ?2, updated_at = ?3 WHERE id = ?4').run(
    status,
    error,
    now,
    taskId,
  );
}

/**
 * Marks any `running` tasks belonging to active (`running`) batches as `failed`
 * when their session is no longer active in-process, returning affected batch IDs.
 */
export function reconcileOrphanedBatches(db, { activeSessionIds = [], now = new Date().toISOString() } = {}) {
  const activeSet = new Set(activeSessionIds);
  const rows = db
    .prepare(
      `SELECT bt.id AS task_id, bt.batch_id AS batch_id, bt.session_id AS session_id
       FROM batch_tasks bt
       JOIN batches b ON b.id = bt.batch_id
       WHERE b.status = 'running' AND bt.status = 'running'`,
    )
    .all();

  const touchedBatches = new Set();
  for (const row of rows) {
    if (row.session_id && activeSet.has(row.session_id)) continue;
    updateTaskStatus(db, row.task_id, 'failed', {
      error: 'Interrupted by process restart',
      now,
    });
    touchedBatches.add(row.batch_id);
  }
  const runningBatches = db.prepare("SELECT id FROM batches WHERE status = 'running'").all();
  for (const b of runningBatches) touchedBatches.add(b.id);
  return [...touchedBatches];
}
