/**
 * Retrospectives (`retros`) recording outcomes, findings, and action items
 * for goals, loops, batches, or sessions.
 */

import { RETRO_CAPS, trimSummary } from '../../domain/retro.mjs';

const RETRO_COLUMNS =
  'id, goal_id, loop_id, batch_id, session_id, project, repo, title, outcome, summary, went_well_json, went_wrong_json, action_items_json, metrics_json, errors_json, repair_attempts, status, created_at, updated_at';

function normalizeOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Retro ${label} must be an integer`);
  }
  return num;
}

function normalizeText(value) {
  return value == null ? '' : String(value).trim();
}

function normalizeSummary(value) {
  return trimSummary(normalizeText(value), RETRO_CAPS.maxSummaryChars);
}

function normalizeNonNegInt(value, label) {
  if (value === null || value === undefined || value === '') return 0;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Retro ${label} must be a non-negative integer`);
  }
  return num;
}

function normalizeStatus(value) {
  if (value === undefined || value === null) return 'open';
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Retro status must be a non-empty string');
  }
  return value.trim();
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

function parseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function encodeList(value) {
  if (value === undefined || value === null) return '[]';
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? JSON.stringify([trimmed]) : '[]';
  }
  return '[]';
}

function encodeMetrics(value) {
  if (value === undefined || value === null) return '{}';
  if (typeof value === 'object' && !Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return '{}';
}

function normalizeFilterList(value) {
  if (value === null || value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  return Array.from(
    new Set(
      items
        .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
        .filter(Boolean),
    ),
  );
}

function isMissingTableError(err) {
  return typeof err?.message === 'string' && err.message.includes('no such table');
}

function retroFromRow(row) {
  return {
    id: Number(row.id),
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    loopId: row.loop_id == null ? null : Number(row.loop_id),
    batchId: row.batch_id == null ? null : Number(row.batch_id),
    sessionId: row.session_id ?? null,
    project: row.project ?? null,
    repo: row.repo ?? null,
    title: row.title ?? '',
    outcome: row.outcome ?? '',
    summary: row.summary ?? '',
    wentWell: parseJsonArray(row.went_well_json),
    wentWrong: parseJsonArray(row.went_wrong_json),
    actionItems: parseJsonArray(row.action_items_json),
    metrics: parseJsonObject(row.metrics_json),
    errors: parseJsonArray(row.errors_json),
    repairAttempts: Number(row.repair_attempts ?? 0),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Ensure the `retros` table and indexes exist without modifying `PRAGMA user_version`.
 * Idempotent: safe to call repeatedly on fresh or existing databases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureRetrosSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS retros (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id INTEGER,
      loop_id INTEGER,
      batch_id INTEGER,
      session_id TEXT,
      project TEXT,
      repo TEXT,
      title TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      went_well_json TEXT NOT NULL DEFAULT '[]',
      went_wrong_json TEXT NOT NULL DEFAULT '[]',
      action_items_json TEXT NOT NULL DEFAULT '[]',
      metrics_json TEXT NOT NULL DEFAULT '{}',
      errors_json TEXT NOT NULL DEFAULT '[]',
      repair_attempts INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS retros_goal
      ON retros(goal_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS retros_loop
      ON retros(loop_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS retros_batch
      ON retros(batch_id);
    CREATE INDEX IF NOT EXISTS retros_project_repo
      ON retros(project, repo, updated_at DESC);
    CREATE INDEX IF NOT EXISTS retros_status_updated
      ON retros(status, updated_at DESC);
  `);

  const cols = new Set(db.prepare('PRAGMA table_info(retros)').all().map((c) => c.name));
  if (!cols.has('errors_json')) {
    db.exec("ALTER TABLE retros ADD COLUMN errors_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!cols.has('repair_attempts')) {
    db.exec('ALTER TABLE retros ADD COLUMN repair_attempts INTEGER NOT NULL DEFAULT 0');
  }
}

/**
 * Create a new retrospective record.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   batchId?: number | null,
 *   sessionId?: string | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   title?: string,
 *   outcome?: string,
 *   summary?: string,
 *   wentWell?: unknown[],
 *   wentWrong?: unknown[],
 *   actionItems?: unknown[],
 *   metrics?: Record<string, unknown>,
 *   status?: string,
 *   now?: string,
 * }} [input]
 */
export function createRetro(db, input = {}) {
  ensureRetrosSchema(db);
  const {
    goalId = null,
    loopId = null,
    batchId = null,
    sessionId = null,
    project = null,
    repo = null,
    title = '',
    outcome = '',
    summary = '',
    wentWell = [],
    wentWrong = [],
    actionItems = [],
    metrics = {},
    errors = [],
    repairAttempts = 0,
    status = 'open',
    now = new Date().toISOString(),
  } = input;

  const row = db
    .prepare(
      `INSERT INTO retros (
         goal_id, loop_id, batch_id, session_id, project, repo,
         title, outcome, summary, went_well_json, went_wrong_json,
         action_items_json, metrics_json, errors_json, repair_attempts,
         status, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?17)
       RETURNING ${RETRO_COLUMNS}`,
    )
    .get(
      normalizeOptionalInt(goalId, 'goalId'),
      normalizeOptionalInt(loopId, 'loopId'),
      normalizeOptionalInt(batchId, 'batchId'),
      normalizeOptional(sessionId),
      normalizeOptional(project),
      normalizeOptional(repo),
      normalizeText(title),
      normalizeText(outcome),
      normalizeSummary(summary),
      encodeList(wentWell),
      encodeList(wentWrong),
      encodeList(actionItems),
      encodeMetrics(metrics),
      encodeList(errors),
      normalizeNonNegInt(repairAttempts, 'repairAttempts'),
      normalizeStatus(status),
      now,
    );

  return retroFromRow(row);
}

/**
 * Fetch a single retrospective by numeric id. Returns `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 */
export function getRetro(db, id) {
  const numId = typeof id === 'number' ? id : Number(id);
  if (!Number.isInteger(numId)) return null;

  try {
    const row = db.prepare(`SELECT ${RETRO_COLUMNS} FROM retros WHERE id = ?1`).get(numId);
    return row ? retroFromRow(row) : null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

/**
 * Partially update a retrospective by id. Returns the updated record or `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   batchId?: number | null,
 *   sessionId?: string | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   title?: string,
 *   outcome?: string,
 *   summary?: string,
 *   wentWell?: unknown[],
 *   wentWrong?: unknown[],
 *   actionItems?: unknown[],
 *   metrics?: Record<string, unknown>,
 *   status?: string,
 *   now?: string,
 * }} [patch]
 * @param {string} [nowArg]
 */
export function updateRetro(db, id, patch = {}, nowArg) {
  ensureRetrosSchema(db);
  const existing = getRetro(db, id);
  if (!existing) return null;

  const now = nowArg ?? patch?.now ?? new Date().toISOString();
  const setClauses = ['updated_at = ?2'];
  const params = [existing.id, now];

  const addSet = (col, value) => {
    params.push(value);
    setClauses.push(`${col} = ?${params.length}`);
  };

  if (patch.goalId !== undefined) {
    addSet('goal_id', normalizeOptionalInt(patch.goalId, 'goalId'));
  }
  if (patch.loopId !== undefined) {
    addSet('loop_id', normalizeOptionalInt(patch.loopId, 'loopId'));
  }
  if (patch.batchId !== undefined) {
    addSet('batch_id', normalizeOptionalInt(patch.batchId, 'batchId'));
  }
  if (patch.sessionId !== undefined) {
    addSet('session_id', normalizeOptional(patch.sessionId));
  }
  if (patch.project !== undefined) {
    addSet('project', normalizeOptional(patch.project));
  }
  if (patch.repo !== undefined) {
    addSet('repo', normalizeOptional(patch.repo));
  }
  if (patch.title !== undefined) {
    addSet('title', normalizeText(patch.title));
  }
  if (patch.outcome !== undefined) {
    addSet('outcome', normalizeText(patch.outcome));
  }
  if (patch.summary !== undefined) {
    addSet('summary', normalizeSummary(patch.summary));
  }
  if (patch.wentWell !== undefined) {
    addSet('went_well_json', encodeList(patch.wentWell));
  }
  if (patch.wentWrong !== undefined) {
    addSet('went_wrong_json', encodeList(patch.wentWrong));
  }
  if (patch.actionItems !== undefined) {
    addSet('action_items_json', encodeList(patch.actionItems));
  }
  if (patch.metrics !== undefined) {
    addSet('metrics_json', encodeMetrics(patch.metrics));
  }
  if (patch.errors !== undefined) {
    addSet('errors_json', encodeList(patch.errors));
  }
  if (patch.repairAttempts !== undefined) {
    addSet('repair_attempts', normalizeNonNegInt(patch.repairAttempts, 'repairAttempts'));
  }
  if (patch.status !== undefined) {
    addSet('status', normalizeStatus(patch.status));
  }

  const row = db
    .prepare(
      `UPDATE retros
       SET ${setClauses.join(', ')}
       WHERE id = ?1
       RETURNING ${RETRO_COLUMNS}`,
    )
    .get(...params);

  return row ? retroFromRow(row) : null;
}

/**
 * List retrospectives matching optional filters, ordered newest updated first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   batchId?: number | null,
 *   sessionId?: string | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   status?: string | string[],
 *   outcome?: string | string[],
 *   limit?: number,
 * }} [filters]
 */
export function listRetros(
  db,
  {
    goalId = null,
    loopId = null,
    batchId = null,
    sessionId = null,
    project = null,
    repo = null,
    status,
    outcome,
    limit,
  } = {},
) {
  const clauses = [];
  const params = [];

  const pushParam = (value) => {
    params.push(value);
    return `?${params.length}`;
  };

  if (goalId !== null && goalId !== undefined) {
    clauses.push(`goal_id = ${pushParam(normalizeOptionalInt(goalId, 'goalId'))}`);
  }
  if (loopId !== null && loopId !== undefined) {
    clauses.push(`loop_id = ${pushParam(normalizeOptionalInt(loopId, 'loopId'))}`);
  }
  if (batchId !== null && batchId !== undefined) {
    clauses.push(`batch_id = ${pushParam(normalizeOptionalInt(batchId, 'batchId'))}`);
  }

  const cleanSessionId = normalizeOptional(sessionId);
  if (cleanSessionId !== null) {
    clauses.push(`session_id = ${pushParam(cleanSessionId)}`);
  }

  const cleanProject = normalizeOptional(project);
  if (cleanProject !== null) {
    clauses.push(`project = ${pushParam(cleanProject)} COLLATE NOCASE`);
  }

  const cleanRepo = normalizeOptional(repo);
  if (cleanRepo !== null) {
    clauses.push(`repo = ${pushParam(cleanRepo)}`);
  }

  const statuses = normalizeFilterList(status);
  if (statuses.length > 0) {
    const placeholders = statuses.map(pushParam).join(', ');
    clauses.push(`status IN (${placeholders})`);
  }

  const outcomes = normalizeFilterList(outcome);
  if (outcomes.length > 0) {
    const placeholders = outcomes.map(pushParam).join(', ');
    clauses.push(`outcome IN (${placeholders})`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  let limitSql = '';
  if (limit !== undefined && limit !== null) {
    const numLimit = Number(limit);
    if (!Number.isInteger(numLimit) || numLimit < 0) {
      throw new Error('Retro limit must be a non-negative integer');
    }
    limitSql = ` LIMIT ${pushParam(numLimit)}`;
  }

  const sql = `
    SELECT ${RETRO_COLUMNS}
    FROM retros
    ${whereSql}
    ORDER BY updated_at DESC, id DESC${limitSql}
  `;

  try {
    return db
      .prepare(sql)
      .all(...params)
      .map(retroFromRow);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}
