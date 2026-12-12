/**
 * Background jobs: scheduled agent prompts and runnable `.mjs` tool scripts (plus Desktop-only
 * plugin-tool rows in shared relie.db).
 * Ported from relie/server/src/infra/db/jobs.rs.
 * Note: relie-core executes `kind = 'agent'` jobs and `kind = 'tool'` jobs whose `tool` ends
 * in `.mjs`; other `kind = 'tool'` jobs remain Desktop-only and are readable/manageable here
 * for shared-database compatibility.
 */

const JOB_COLS = `id, name, project, kind, tool, args, prompt, every_min, out_dir,
  enabled, approved, created_by, last_run_at, next_run_at, last_status,
  last_output, last_session, created_at`;

const GOAL_JOB_COLS = `${JOB_COLS}, goal_id, step_keys_json, source, expires_at,
  archived_at, archived_reason, last_signal_json, signal_applied`;

function parseJsonArray(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function jobFromRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    project: row.project ?? null,
    kind: row.kind,
    tool: row.tool ?? null,
    args: parseJsonArray(row.args),
    prompt: row.prompt ?? null,
    everyMin: Number(row.every_min),
    outDir: row.out_dir ?? null,
    enabled: Boolean(row.enabled),
    approved: Boolean(row.approved),
    createdBy: row.created_by,
    lastRunAt: row.last_run_at ?? null,
    nextRunAt: row.next_run_at != null ? Number(row.next_run_at) : null,
    lastStatus: row.last_status ?? null,
    lastOutput: row.last_output ?? null,
    lastSession: row.last_session ?? null,
    createdAt: row.created_at,
  };
}

/** Full job row including goal-job columns (requires `ensureJobsSchema`). */
function goalJobFromRow(row) {
  return {
    ...jobFromRow(row),
    goalId: row.goal_id != null ? Number(row.goal_id) : null,
    stepKeys: parseJsonArray(row.step_keys_json),
    source: row.source ?? 'template',
    expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
    archivedAt: row.archived_at ?? null,
    archivedReason: row.archived_reason ?? null,
    lastSignal: parseJsonObject(row.last_signal_json),
    signalApplied: Boolean(row.signal_applied),
  };
}

const ensuredJobsDbs = new WeakSet();

/**
 * Ensure the `jobs` table has the goal-job columns, without touching `PRAGMA user_version`.
 * On a fresh database the table is created with every column; on existing (desktop-layout)
 * databases the goal columns are added via `ALTER TABLE`. Idempotent.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureJobsSchema(db) {
  if (!db || ensuredJobsDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      project TEXT,
      kind TEXT NOT NULL,
      tool TEXT,
      args TEXT NOT NULL DEFAULT '[]',
      prompt TEXT,
      every_min INTEGER NOT NULL,
      out_dir TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      approved INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'user',
      last_run_at TEXT,
      next_run_at INTEGER,
      last_status TEXT,
      last_output TEXT,
      last_session TEXT,
      created_at TEXT NOT NULL,
      goal_id INTEGER,
      step_keys_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'template',
      expires_at INTEGER,
      archived_at TEXT,
      archived_reason TEXT,
      last_signal_json TEXT,
      signal_applied INTEGER NOT NULL DEFAULT 0
    );
  `);

  const cols = db.prepare('PRAGMA table_info(jobs)').all();
  const names = new Set(cols.map((c) => c.name));
  const addColumn = (name, ddl) => {
    if (!names.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${ddl}`);
  };
  addColumn('goal_id', 'goal_id INTEGER');
  addColumn('step_keys_json', "step_keys_json TEXT NOT NULL DEFAULT '[]'");
  addColumn('source', "source TEXT NOT NULL DEFAULT 'template'");
  addColumn('expires_at', 'expires_at INTEGER');
  addColumn('archived_at', 'archived_at TEXT');
  addColumn('archived_reason', 'archived_reason TEXT');
  addColumn('last_signal_json', 'last_signal_json TEXT');
  addColumn('signal_applied', 'signal_applied INTEGER NOT NULL DEFAULT 0');

  ensuredJobsDbs.add(db);
}

/**
 * List all jobs ordered by project (case-insensitive), then name (case-insensitive).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function listJobs(db) {
  return db
    .prepare(`SELECT ${JOB_COLS} FROM jobs ORDER BY project COLLATE NOCASE, name COLLATE NOCASE`)
    .all()
    .map(jobFromRow);
}

/**
 * Fetch a job by numeric id, or by name (case-insensitive) when `key` isn't an integer.
 * Returns `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} key
 */
export function getJob(db, key) {
  const isId =
    (typeof key === 'number' && Number.isInteger(key)) ||
    (typeof key === 'string' && /^-?\d+$/.test(key));
  const row = isId
    ? db.prepare(`SELECT ${JOB_COLS} FROM jobs WHERE id = ?1`).get(Number(key))
    : db.prepare(`SELECT ${JOB_COLS} FROM jobs WHERE name = ?1 COLLATE NOCASE`).get(String(key));
  return row ? jobFromRow(row) : null;
}

/**
 * Create a new job (always inserted with `approved = 0` and `enabled = 1`).
 * Returns the new row id.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   name: string,
 *   project?: string | null,
 *   kind?: string,
 *   tool?: string | null,
 *   args?: string[],
 *   prompt?: string | null,
 *   everyMin: number,
 *   outDir?: string | null,
 *   createdBy?: string,
 *   nextRunAt?: number | null,
 *   now?: string,
 * }} input
 * @returns {number}
 */
export function addJob(
  db,
  {
    name,
    project = null,
    kind,
    tool = null,
    args = [],
    prompt = null,
    everyMin,
    outDir = null,
    createdBy = 'user',
    nextRunAt = Math.floor(Date.now() / 1000),
    now = new Date().toISOString(),
  },
) {
  const resolvedKind = kind ?? (tool ? 'tool' : 'agent');
  const encodedArgs = JSON.stringify(Array.isArray(args) ? args : []);
  const info = db
    .prepare(
      `INSERT INTO jobs (
         name, project, kind, tool, args, prompt, every_min, out_dir,
         enabled, approved, created_by, next_run_at, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 0, ?9, ?10, ?11)`,
    )
    .run(
      name,
      project ?? null,
      resolvedKind,
      tool ?? null,
      encodedArgs,
      prompt ?? null,
      Number(everyMin),
      outDir ?? null,
      createdBy,
      nextRunAt ?? null,
      now,
    );
  return Number(info.lastInsertRowid);
}

/**
 * Partially update a job by id. Returns `false` when the job does not exist.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{
 *   enabled?: boolean,
 *   approved?: boolean,
 *   everyMin?: number,
 *   args?: string[],
 *   prompt?: string | null,
 *   outDir?: string | null,
 *   project?: string | null,
 *   tool?: string | null,
 *   nextRunAt?: number | null,
 * }} patch
 * @returns {boolean}
 */
export function updateJob(db, id, patch = {}) {
  const setCol = (col, value) => {
    db.prepare(`UPDATE jobs SET ${col} = ?2 WHERE id = ?1`).run(id, value);
  };

  if (typeof patch.enabled === 'boolean') {
    setCol('enabled', patch.enabled ? 1 : 0);
  }
  if (typeof patch.approved === 'boolean') {
    setCol('approved', patch.approved ? 1 : 0);
  }
  if (typeof patch.everyMin === 'number') {
    setCol('every_min', patch.everyMin);
  }
  if (Array.isArray(patch.args)) {
    setCol('args', JSON.stringify(patch.args));
  }
  if (patch.prompt !== undefined) {
    setCol('prompt', patch.prompt ?? null);
  }
  if (patch.outDir !== undefined) {
    setCol('out_dir', patch.outDir ?? null);
  }
  if (patch.project !== undefined) {
    setCol('project', patch.project ?? null);
  }
  if (patch.tool !== undefined) {
    setCol('tool', patch.tool ?? null);
  }
  if (patch.nextRunAt !== undefined) {
    setCol('next_run_at', patch.nextRunAt ?? null);
  }

  const row = db.prepare('SELECT COUNT(*) AS count FROM jobs WHERE id = ?1').get(id);
  return Number(row?.count) === 1;
}

/**
 * Delete a job by id. Returns `false` when no such job exists.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {boolean}
 */
export function deleteJob(db, id) {
  const info = db.prepare('DELETE FROM jobs WHERE id = ?1').run(id);
  return info.changes === 1;
}

function queryDueJobs(db, nowSec, kindClause) {
  ensureJobsSchema(db);
  return db
    .prepare(
      `SELECT ${JOB_COLS} FROM jobs
       WHERE ${kindClause}
         AND enabled = 1 AND approved = 1
         AND (next_run_at IS NULL OR next_run_at <= ?1)
         AND (last_status IS NULL OR last_status != 'running')
         AND (archived_at IS NULL)
         AND (expires_at IS NULL OR expires_at > ?1)
       ORDER BY next_run_at ASC, id ASC`,
    )
    .all(nowSec)
    .map(jobFromRow);
}

/**
 * Enabled, approved `agent` jobs whose `next_run_at` is null or `<= nowSec`.
 * Intentionally excludes `kind = 'tool'` jobs, which are Desktop-only.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} nowSec
 */
export function dueAgentJobs(db, nowSec) {
  return queryDueJobs(db, nowSec, "kind = 'agent'");
}

/**
 * Enabled, approved runnable jobs whose `next_run_at` is null or `<= nowSec`.
 * Includes `kind = 'agent'` jobs plus `kind = 'tool'` jobs whose `tool` ends in `.mjs`;
 * other `kind = 'tool'` jobs remain Desktop-only.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} nowSec
 */
export function dueRunnableJobs(db, nowSec) {
  return queryDueJobs(db, nowSec, "(kind = 'agent' OR (kind = 'tool' AND tool GLOB '*.mjs'))");
}

/**
 * Atomically claim a job run using a conditional UPDATE on `next_run_at`.
 * Returns `true` if this caller claimed the run, `false` if another worker already updated `next_run_at`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {number | null | undefined} expectedNextRunAt
 * @param {number} nextRunAt
 * @param {string} [now]
 * @returns {boolean}
 */
export function claimJob(
  db,
  id,
  expectedNextRunAt,
  nextRunAt,
  now = new Date().toISOString(),
) {
  const info = db
    .prepare(
      `UPDATE jobs
       SET next_run_at = ?2, last_run_at = ?3, last_status = 'running'
       WHERE id = ?1 AND next_run_at IS ?4
         AND (last_status IS NULL OR last_status != 'running')`,
    )
    .run(id, nextRunAt, now, expectedNextRunAt ?? null);
  return info.changes === 1;
}

/**
 * Record the completion status, output, and optional session id of a job run.
 * Preserves existing `last_session` when `session` is null/undefined.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {string} status
 * @param {string} [output]
 * @param {string | null} [session]
 * @returns {boolean}
 */
export function finishJob(db, id, status, output = '', session = null) {
  const info = db
    .prepare(
      `UPDATE jobs
       SET last_status = ?2, last_output = ?3, last_session = COALESCE(?4, last_session)
       WHERE id = ?1`,
    )
    .run(id, status, output ?? '', session ?? null);
  return info.changes === 1;
}

/**
 * List all jobs attached to a goal (full row shape including goal columns).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 */
export function listGoalJobs(db, goalId) {
  ensureJobsSchema(db);
  return db
    .prepare(`SELECT ${GOAL_JOB_COLS} FROM jobs WHERE goal_id = ?1 ORDER BY id ASC`)
    .all(goalId)
    .map(goalJobFromRow);
}

/**
 * Insert or update a goal job by name (names are unique case-insensitively). Re-creating
 * an existing job updates its definition and revives it (clears `archived_at`), while
 * preserving runtime state (`next_run_at`, `last_*`, `last_signal_json`, `signal_applied`).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   name: string,
 *   goalId: number | string,
 *   stepKeys?: string[],
 *   source?: 'template' | 'coordinator',
 *   prompt?: string | null,
 *   kind?: string,
 *   everyMin?: number,
 *   approved?: boolean,
 *   enabled?: boolean,
 *   expiresAt?: number | null,
 *   project?: string | null,
 *   now?: string,
 * }} input
 */
export function upsertGoalJob(
  db,
  {
    name,
    goalId,
    stepKeys = [],
    source = 'template',
    prompt = null,
    kind = 'agent',
    everyMin = 60,
    approved = false,
    enabled = true,
    expiresAt = null,
    project = null,
    now = new Date().toISOString(),
  },
) {
  ensureJobsSchema(db);
  const encodedStepKeys = JSON.stringify(Array.isArray(stepKeys) ? stepKeys : []);
  const row = db
    .prepare(
      `INSERT INTO jobs (
         name, project, kind, tool, args, prompt, every_min, out_dir,
         enabled, approved, created_by, next_run_at, created_at,
         goal_id, step_keys_json, source, expires_at
       ) VALUES (?1, ?2, ?3, NULL, '[]', ?4, ?5, NULL, ?6, ?7, 'goal', NULL, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(name) DO UPDATE SET
         project = excluded.project,
         kind = excluded.kind,
         prompt = excluded.prompt,
         every_min = excluded.every_min,
         out_dir = excluded.out_dir,
         enabled = excluded.enabled,
         approved = excluded.approved,
         goal_id = excluded.goal_id,
         step_keys_json = excluded.step_keys_json,
         source = excluded.source,
         expires_at = excluded.expires_at,
         archived_at = NULL,
         archived_reason = NULL
       RETURNING ${GOAL_JOB_COLS}`,
    )
    .get(
      name,
      project ?? null,
      kind ?? (prompt ? 'agent' : 'tool'),
      prompt ?? null,
      Number(everyMin),
      enabled ? 1 : 0,
      approved ? 1 : 0,
      now,
      goalId,
      encodedStepKeys,
      source ?? 'template',
      expiresAt ?? null,
    );
  return goalJobFromRow(row);
}

/**
 * Archive a job so `dueRunnableJobs` skips it. Returns `false` when the job is missing.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {string} [reason]
 * @param {string} [now]
 * @returns {boolean}
 */
export function archiveJob(db, id, reason = '', now = new Date().toISOString()) {
  ensureJobsSchema(db);
  const info = db
    .prepare(`UPDATE jobs SET archived_at = ?2, archived_reason = ?3 WHERE id = ?1`)
    .run(id, now, reason ?? '');
  return info.changes === 1;
}

/**
 * Record the last `<goal-signal>` applied to a job and mark it applied.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {unknown} signal
 * @returns {boolean}
 */
export function recordJobSignal(db, id, signal) {
  ensureJobsSchema(db);
  const json = JSON.stringify(signal && typeof signal === 'object' ? signal : {});
  const info = db
    .prepare(`UPDATE jobs SET last_signal_json = ?2, signal_applied = 1 WHERE id = ?1`)
    .run(id, json);
  return info.changes === 1;
}
