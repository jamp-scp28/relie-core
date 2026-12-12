/**
 * Retrospective issues (`retro_issues`) extracted from `<loop-revision>` proposals.
 */

const ISSUE_COLUMNS =
  'id, retro_id, loop_id, goal_id, project, title, body, area, status, created_at, updated_at';

function normalizeOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Retro issue ${label} must be an integer`);
  }
  return num;
}

function normalizeRequiredInt(value, label) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Retro issue ${label} must be an integer`);
  }
  return num;
}

function normalizeText(value) {
  return value == null ? '' : String(value).trim();
}

function isMissingTableError(err) {
  return typeof err?.message === 'string' && err.message.includes('no such table');
}

function issueFromRow(row) {
  return {
    id: Number(row.id),
    retroId: Number(row.retro_id),
    loopId: row.loop_id == null ? null : Number(row.loop_id),
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    project: row.project ?? null,
    title: row.title ?? '',
    body: row.body ?? '',
    area: row.area ?? '',
    status: row.status ?? 'open',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Ensure the `retro_issues` table and indexes exist without modifying `PRAGMA user_version`.
 * Idempotent.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureRetroIssuesSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS retro_issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      retro_id INTEGER NOT NULL,
      loop_id INTEGER,
      goal_id INTEGER,
      project TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      area TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS retro_issues_retro
      ON retro_issues(retro_id, id);
    CREATE INDEX IF NOT EXISTS retro_issues_loop
      ON retro_issues(loop_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS retro_issues_status
      ON retro_issues(status, updated_at DESC);
  `);
}

/**
 * Replace and persist all issues for a retrospective.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} retroId
 * @param {Array<{ title?: string, body?: string, area?: string, status?: string }>} [issues]
 * @param {{ loopId?: number | string | null, goalId?: number | string | null, project?: string | null, now?: string }} [opts]
 */
export function saveRetroIssues(
  db,
  retroId,
  issues = [],
  { loopId = null, goalId = null, project = null, now = new Date().toISOString() } = {},
) {
  ensureRetroIssuesSchema(db);
  const numRetroId = normalizeRequiredInt(retroId, 'retroId');
  const numLoopId = normalizeOptionalInt(loopId, 'loopId');
  const numGoalId = normalizeOptionalInt(goalId, 'goalId');
  const cleanProject = normalizeOptional(project);

  db.prepare('DELETE FROM retro_issues WHERE retro_id = ?1').run(numRetroId);

  if (!Array.isArray(issues) || issues.length === 0) {
    return [];
  }

  const insert = db.prepare(
    `INSERT INTO retro_issues (
       retro_id, loop_id, goal_id, project, title, body, area, status, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
     RETURNING ${ISSUE_COLUMNS}`,
  );

  const saved = [];
  for (const item of issues) {
    if (!item || typeof item !== 'object') continue;
    const body = normalizeText(item.body ?? item.description ?? item.detail ?? '');
    const title = normalizeText(item.title ?? item.summary ?? item.name ?? '') || body.slice(0, 80);
    if (!title && !body) continue;
    const area = normalizeText(item.area ?? item.category ?? item.scope ?? '');
    const status = normalizeText(item.status) || 'open';
    const row = insert.get(
      numRetroId,
      numLoopId,
      numGoalId,
      cleanProject,
      title,
      body,
      area,
      status,
      now,
    );
    saved.push(issueFromRow(row));
  }
  return saved;
}

/**
 * Fetch a single retro issue by id, or `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 */
export function getRetroIssue(db, id) {
  const numId = typeof id === 'number' ? id : Number(id);
  if (!Number.isInteger(numId)) return null;
  try {
    const row = db.prepare(`SELECT ${ISSUE_COLUMNS} FROM retro_issues WHERE id = ?1`).get(numId);
    return row ? issueFromRow(row) : null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

/**
 * List retrospective issues matching optional filters.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   retroId?: number | string | null,
 *   loopId?: number | string | null,
 *   goalId?: number | string | null,
 *   project?: string | null,
 *   area?: string | null,
 *   status?: string | null,
 *   limit?: number,
 * }} [filters]
 */
export function listRetroIssues(
  db,
  { retroId = null, loopId = null, goalId = null, project = null, area = null, status = null, limit } = {},
) {
  const clauses = [];
  const params = [];
  const pushParam = (v) => {
    params.push(v);
    return `?${params.length}`;
  };

  if (retroId !== null && retroId !== undefined) {
    clauses.push(`retro_id = ${pushParam(normalizeRequiredInt(retroId, 'retroId'))}`);
  }
  if (loopId !== null && loopId !== undefined) {
    clauses.push(`loop_id = ${pushParam(normalizeRequiredInt(loopId, 'loopId'))}`);
  }
  if (goalId !== null && goalId !== undefined) {
    clauses.push(`goal_id = ${pushParam(normalizeRequiredInt(goalId, 'goalId'))}`);
  }
  const cleanProject = normalizeOptional(project);
  if (cleanProject !== null) {
    clauses.push(`project = ${pushParam(cleanProject)} COLLATE NOCASE`);
  }
  const cleanArea = normalizeOptional(area);
  if (cleanArea !== null) {
    clauses.push(`area = ${pushParam(cleanArea)} COLLATE NOCASE`);
  }
  const cleanStatus = normalizeOptional(status);
  if (cleanStatus !== null) {
    clauses.push(`status = ${pushParam(cleanStatus)}`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  let limitSql = '';
  if (limit !== undefined && limit !== null) {
    const numLimit = Number(limit);
    if (!Number.isInteger(numLimit) || numLimit < 0) {
      throw new Error('Retro issue limit must be a non-negative integer');
    }
    limitSql = ` LIMIT ${pushParam(numLimit)}`;
  }

  try {
    return db
      .prepare(
        `SELECT ${ISSUE_COLUMNS}
         FROM retro_issues
         ${whereSql}
         ORDER BY created_at DESC, id DESC${limitSql}`,
      )
      .all(...params)
      .map(issueFromRow);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Update a retro issue by id. Returns updated record or `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {{ title?: string, body?: string, area?: string, status?: string, now?: string }} [patch]
 * @param {string} [nowArg]
 */
export function updateRetroIssue(db, id, patch = {}, nowArg) {
  ensureRetroIssuesSchema(db);
  const existing = getRetroIssue(db, id);
  if (!existing) return null;

  const now = nowArg ?? patch?.now ?? new Date().toISOString();
  const setClauses = ['updated_at = ?2'];
  const params = [existing.id, now];
  const addSet = (col, value) => {
    params.push(value);
    setClauses.push(`${col} = ?${params.length}`);
  };

  if (patch.title !== undefined) addSet('title', normalizeText(patch.title));
  if (patch.body !== undefined) addSet('body', normalizeText(patch.body));
  if (patch.area !== undefined) addSet('area', normalizeText(patch.area));
  if (patch.status !== undefined) {
    const clean = normalizeOptional(patch.status);
    if (!clean) throw new Error('Retro issue status must be a non-empty string');
    addSet('status', clean);
  }

  const row = db
    .prepare(
      `UPDATE retro_issues
       SET ${setClauses.join(', ')}
       WHERE id = ?1
       RETURNING ${ISSUE_COLUMNS}`,
    )
    .get(...params);

  return row ? issueFromRow(row) : null;
}
