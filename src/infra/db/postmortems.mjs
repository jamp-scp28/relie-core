/**
 * Postmortems, gotchas, and lessons learned, optionally linked to a goal, loop, project, or repo.
 */

export const POSTMORTEM_KINDS = Object.freeze(['postmortem', 'gotcha', 'lesson']);
export const POSTMORTEM_STATUSES = Object.freeze(['active', 'evaluated', 'archived']);

const VALID_KINDS = new Set(POSTMORTEM_KINDS);
const VALID_STATUSES = new Set(POSTMORTEM_STATUSES);

const POSTMORTEM_COLUMNS =
  'id, goal_id, loop_id, project, repo, kind, title, summary, lesson, status, created_at, updated_at';

/**
 * Map a raw SQLite postmortem row to the camelCase API object.
 * @param {Record<string, unknown>} row
 */
function postmortemFromRow(row) {
  return {
    id: Number(row.id),
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    loopId: row.loop_id == null ? null : Number(row.loop_id),
    project: row.project ?? null,
    repo: row.repo ?? null,
    kind: row.kind,
    title: row.title,
    summary: row.summary ?? '',
    lesson: row.lesson ?? '',
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Normalize an optional string field (trim; empty/nullish becomes null).
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
function normalizeOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Normalize an optional integer foreign key (null/undefined becomes null).
 * @param {number | string | null | undefined} value
 * @param {string} label
 * @returns {number | null}
 */
function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Postmortem ${label} must be an integer`);
  }
  return num;
}

/**
 * Validate and trim a required string field.
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function requireNonEmpty(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`Postmortem ${label} is required`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Postmortem ${label} is required`);
  }
  return trimmed;
}

/**
 * Validate `kind` against `postmortem|gotcha|lesson`.
 * @param {string} value
 * @returns {'postmortem' | 'gotcha' | 'lesson'}
 */
function validateKind(value) {
  const normalized = normalizeOptional(value);
  if (!normalized || !VALID_KINDS.has(normalized)) {
    throw new Error(
      `Invalid postmortem kind "${value}": expected one of ${POSTMORTEM_KINDS.join(', ')}`,
    );
  }
  return /** @type {'postmortem' | 'gotcha' | 'lesson'} */ (normalized);
}

/**
 * Validate `status` against `active|evaluated|archived`.
 * @param {string} value
 * @returns {'active' | 'evaluated' | 'archived'}
 */
function validateStatus(value) {
  const normalized = normalizeOptional(value);
  if (!normalized || !VALID_STATUSES.has(normalized)) {
    throw new Error(
      `Invalid postmortem status "${value}": expected one of ${POSTMORTEM_STATUSES.join(', ')}`,
    );
  }
  return /** @type {'active' | 'evaluated' | 'archived'} */ (normalized);
}

/**
 * Normalize a string-or-array filter against a validator.
 * @template {string} T
 * @param {T | T[] | null | undefined} value
 * @param {(v: string) => T} validator
 * @returns {T[]}
 */
function normalizeFilterList(value, validator) {
  if (value === null || value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  return Array.from(new Set(items.map((item) => validator(String(item)))));
}

/**
 * Ensure the `postmortems` table and indexes exist without modifying
 * `PRAGMA user_version` (keeping `user_version = 1`).
 * Idempotent: safe to call repeatedly on fresh or existing databases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensurePostmortemsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS postmortems (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id INTEGER,
      loop_id INTEGER,
      project TEXT,
      repo TEXT,
      kind TEXT NOT NULL DEFAULT 'postmortem' CHECK (kind IN ('postmortem', 'gotcha', 'lesson')),
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      lesson TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'evaluated', 'archived')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS postmortems_status_updated
      ON postmortems(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS postmortems_project_repo
      ON postmortems(project, repo, updated_at DESC);
    CREATE INDEX IF NOT EXISTS postmortems_goal
      ON postmortems(goal_id);
    CREATE INDEX IF NOT EXISTS postmortems_loop
      ON postmortems(loop_id);
  `);
}

/**
 * Create a new postmortem, gotcha, or lesson record.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   kind?: 'postmortem' | 'gotcha' | 'lesson',
 *   title: string,
 *   summary?: string,
 *   lesson?: string,
 *   status?: 'active' | 'evaluated' | 'archived',
 *   now?: string,
 * }} input
 */
export function createPostmortem(
  db,
  {
    goalId = null,
    loopId = null,
    project = null,
    repo = null,
    kind = 'postmortem',
    title,
    summary = '',
    lesson = '',
    status = 'active',
    now = new Date().toISOString(),
  },
) {
  const cleanGoalId = normalizeOptionalInt(goalId, 'goalId');
  const cleanLoopId = normalizeOptionalInt(loopId, 'loopId');
  const cleanProject = normalizeOptional(project);
  const cleanRepo = normalizeOptional(repo);
  const cleanKind = validateKind(kind);
  const cleanTitle = requireNonEmpty(title, 'title');
  const cleanSummary = summary == null ? '' : String(summary).trim();
  const cleanLesson = lesson == null ? '' : String(lesson).trim();
  const cleanStatus = validateStatus(status);

  const row = db
    .prepare(
      `INSERT INTO postmortems
         (goal_id, loop_id, project, repo, kind, title, summary, lesson, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
       RETURNING ${POSTMORTEM_COLUMNS}`,
    )
    .get(
      cleanGoalId,
      cleanLoopId,
      cleanProject,
      cleanRepo,
      cleanKind,
      cleanTitle,
      cleanSummary,
      cleanLesson,
      cleanStatus,
      now,
    );

  return postmortemFromRow(row);
}

/**
 * Fetch a single postmortem by numeric id. Returns `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 */
export function getPostmortem(db, id) {
  const numId = typeof id === 'number' ? id : Number(id);
  if (!Number.isInteger(numId)) return null;

  const row = db
    .prepare(`SELECT ${POSTMORTEM_COLUMNS} FROM postmortems WHERE id = ?1`)
    .get(numId);

  return row ? postmortemFromRow(row) : null;
}

/**
 * List postmortems matching optional filters, ordered newest updated first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   kind?: string | string[],
 *   status?: string | string[],
 *   limit?: number,
 * }} [filters]
 */
export function listPostmortems(
  db,
  { goalId = null, loopId = null, project = null, repo = null, kind, status, limit } = {},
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

  const cleanProject = normalizeOptional(project);
  if (cleanProject !== null) {
    clauses.push(`project = ${pushParam(cleanProject)} COLLATE NOCASE`);
  }

  const cleanRepo = normalizeOptional(repo);
  if (cleanRepo !== null) {
    clauses.push(`repo = ${pushParam(cleanRepo)}`);
  }

  const kinds = normalizeFilterList(kind, validateKind);
  if (kinds.length > 0) {
    const placeholders = kinds.map(pushParam).join(', ');
    clauses.push(`kind IN (${placeholders})`);
  }

  const statuses = normalizeFilterList(status, validateStatus);
  if (statuses.length > 0) {
    const placeholders = statuses.map(pushParam).join(', ');
    clauses.push(`status IN (${placeholders})`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  let limitSql = '';
  if (limit !== undefined && limit !== null) {
    const numLimit = Number(limit);
    if (!Number.isInteger(numLimit) || numLimit < 0) {
      throw new Error('Postmortem limit must be a non-negative integer');
    }
    limitSql = ` LIMIT ${pushParam(numLimit)}`;
  }

  const sql = `
    SELECT ${POSTMORTEM_COLUMNS}
    FROM postmortems
    ${whereSql}
    ORDER BY updated_at DESC, id DESC${limitSql}
  `;

  return db
    .prepare(sql)
    .all(...params)
    .map(postmortemFromRow);
}

/**
 * Partially update a postmortem by id. Returns the updated row or `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   kind?: 'postmortem' | 'gotcha' | 'lesson',
 *   title?: string,
 *   summary?: string,
 *   lesson?: string,
 *   status?: 'active' | 'evaluated' | 'archived',
 * }} [patch]
 * @param {string} [now]
 */
export function updatePostmortem(db, id, patch = {}, now = new Date().toISOString()) {
  const existing = getPostmortem(db, id);
  if (!existing) return null;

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
  if (patch.project !== undefined) {
    addSet('project', normalizeOptional(patch.project));
  }
  if (patch.repo !== undefined) {
    addSet('repo', normalizeOptional(patch.repo));
  }
  if (patch.kind !== undefined) {
    addSet('kind', validateKind(patch.kind));
  }
  if (patch.title !== undefined) {
    addSet('title', requireNonEmpty(patch.title, 'title'));
  }
  if (patch.summary !== undefined) {
    addSet('summary', patch.summary == null ? '' : String(patch.summary).trim());
  }
  if (patch.lesson !== undefined) {
    addSet('lesson', patch.lesson == null ? '' : String(patch.lesson).trim());
  }
  if (patch.status !== undefined) {
    addSet('status', validateStatus(patch.status));
  }

  const row = db
    .prepare(
      `UPDATE postmortems
       SET ${setClauses.join(', ')}
       WHERE id = ?1
       RETURNING ${POSTMORTEM_COLUMNS}`,
    )
    .get(...params);

  return row ? postmortemFromRow(row) : null;
}

/**
 * Delete a postmortem by id. Returns true if a row was deleted.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @returns {boolean}
 */
export function deletePostmortem(db, id) {
  const numId = typeof id === 'number' ? id : Number(id);
  if (!Number.isInteger(numId)) return false;

  const info = db.prepare('DELETE FROM postmortems WHERE id = ?1').run(numId);
  return info.changes === 1;
}

/**
 * Format postmortem rows into a prompt-ready markdown block bounded by `maxChars`.
 * @param {Array<Record<string, unknown>>} rows
 * @param {{
 *   maxChars?: number,
 *   heading?: string,
 *   includeLesson?: boolean,
 *   includeStatus?: boolean,
 *   emptyText?: string,
 * } | number} [opts]
 * @returns {string}
 */
export function formatPostmortemsBlock(rows, opts = {}) {
  const options = typeof opts === 'number' ? { maxChars: opts } : opts ?? {};
  const maxChars = options.maxChars ?? 2400;
  const heading = options.heading ?? '## Postmortems';
  const includeLesson = options.includeLesson ?? true;
  const includeStatus = options.includeStatus ?? false;
  const emptyText = options.emptyText ?? '';

  if (!Array.isArray(rows) || rows.length === 0 || maxChars <= 0) {
    return emptyText;
  }

  if (maxChars <= heading.length) {
    return '';
  }

  const lines = [heading];
  let totalLength = heading.length;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;

    const scope = row.repo
      ? `repo:${row.repo}`
      : row.project
        ? `project:${row.project}`
        : 'global';
    const kind = row.kind ? String(row.kind) : 'postmortem';
    const statusTag = includeStatus && row.status ? `/${row.status}` : '';
    const title = String(row.title ?? 'postmortem').trim();
    const summary = String(row.summary ?? '').trim();
    const lesson = includeLesson ? String(row.lesson ?? '').trim() : '';

    let detail = '';
    if (summary && lesson && lesson !== summary) {
      detail = `: ${summary} (Lesson: ${lesson})`;
    } else if (summary) {
      detail = `: ${summary}`;
    } else if (lesson) {
      detail = `: ${lesson}`;
    }

    const line = `- (${scope}) [${kind}${statusTag}] ${title}${detail}`;
    const additionLength = 1 + line.length;

    if (totalLength + additionLength <= maxChars) {
      lines.push(line);
      totalLength += additionLength;
    } else {
      if (lines.length === 1) {
        const available = maxChars - totalLength - 1;
        if (available > 3) {
          lines.push(`${line.slice(0, available - 3)}...`);
        } else {
          return '';
        }
      }
      break;
    }
  }

  return lines.length > 1 ? lines.join('\n') : emptyText;
}
