/**
 * Playbook entries (rules and pitfalls) scoped by loop, project, goal, repo, or step,
 * plus one-time migration from legacy `postmortems`.
 */

export const PLAYBOOK_KINDS = Object.freeze(['rule', 'pitfall', 'decision', 'reference']);
export const PLAYBOOK_STATUSES = Object.freeze(['active', 'retired']);

const VALID_KINDS = new Set(PLAYBOOK_KINDS);
const VALID_STATUSES = new Set(PLAYBOOK_STATUSES);

const PLAYBOOK_COLUMNS =
  'id, goal_id, loop_id, project, repo, step_key, kind, title, body, status, source_retro_id, source_postmortem_id, retired_at, retired_reason, created_at, updated_at';

const POSTMORTEMS_MIGRATION_KEY = 'postmortems_migrated_at';

function entryFromRow(row) {
  return {
    id: Number(row.id),
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    loopId: row.loop_id == null ? null : Number(row.loop_id),
    project: row.project ?? null,
    repo: row.repo ?? null,
    stepKey: row.step_key ?? null,
    kind: row.kind,
    title: row.title,
    body: row.body ?? '',
    status: row.status,
    sourceRetroId: row.source_retro_id == null ? null : Number(row.source_retro_id),
    sourcePostmortemId: row.source_postmortem_id == null ? null : Number(row.source_postmortem_id),
    retiredAt: row.retired_at ?? null,
    retiredReason: row.retired_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Playbook ${label} must be an integer`);
  }
  return num;
}

function requireNonEmpty(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`Playbook ${label} is required`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Playbook ${label} is required`);
  }
  return trimmed;
}

function validateKind(value) {
  const normalized = normalizeOptional(value);
  if (!normalized || !VALID_KINDS.has(normalized)) {
    throw new Error(
      `Invalid playbook kind "${value}": expected one of ${PLAYBOOK_KINDS.join(', ')}`,
    );
  }
  return normalized;
}

function validateStatus(value) {
  const normalized = normalizeOptional(value);
  if (!normalized || !VALID_STATUSES.has(normalized)) {
    throw new Error(
      `Invalid playbook status "${value}": expected one of ${PLAYBOOK_STATUSES.join(', ')}`,
    );
  }
  return normalized;
}

function normalizeFilterList(value, validator) {
  if (value === null || value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  return Array.from(new Set(items.map((item) => validator(String(item)))));
}

function isMissingTableError(err) {
  return typeof err?.message === 'string' && err.message.includes('no such table');
}

function withSavepoint(db, name, fn) {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
    } catch {
      // Ignore rollback errors if savepoint is no longer active.
    }
    throw err;
  }
}

function resolveBody(input) {
  const raw =
    input.body !== undefined
      ? input.body
      : input.content !== undefined
        ? input.content
        : input.summary !== undefined
          ? input.summary
          : input.lesson;
  return raw == null ? '' : String(raw).trim();
}

function combinePostmortemBody(summary, lesson) {
  const s = typeof summary === 'string' ? summary.trim() : '';
  const l = typeof lesson === 'string' ? lesson.trim() : '';
  if (s && l && l !== s) return `${s}\n\nLesson: ${l}`;
  return l || s || '';
}

function mapLegacyKind(kind) {
  if (kind === 'lesson') return 'rule';
  return 'pitfall';
}

function mapLegacyStatus(status) {
  return status === 'archived' ? 'retired' : 'active';
}

const PLAYBOOK_ENTRIES_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS playbook_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id INTEGER,
      loop_id INTEGER,
      project TEXT,
      repo TEXT,
      step_key TEXT,
      kind TEXT NOT NULL DEFAULT 'rule' CHECK (kind IN ('rule', 'pitfall', 'decision', 'reference')),
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
      source_retro_id INTEGER,
      source_postmortem_id INTEGER,
      retired_at TEXT,
      retired_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
`;

const PLAYBOOK_ENTRY_COLUMNS =
  'id, goal_id, loop_id, project, repo, step_key, kind, title, body, status, source_retro_id, ' +
  'source_postmortem_id, retired_at, retired_reason, created_at, updated_at';

/**
 * Tables created before `decision`/`reference` existed only allow `rule`/`pitfall`, and SQLite
 * cannot alter a CHECK in place: rebuild the table once, keeping every row and id.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function widenLegacyKindCheck(db) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'playbook_entries'")
    .get();
  if (!row?.sql || !/CHECK\s*\(\s*kind\s+IN\s*\(\s*'rule'\s*,\s*'pitfall'\s*\)\s*\)/i.test(row.sql)) return;
  db.exec('SAVEPOINT playbook_widen_kinds');
  try {
    db.exec('ALTER TABLE playbook_entries RENAME TO playbook_entries_legacy');
    db.exec(PLAYBOOK_ENTRIES_TABLE_SQL);
    db.exec(
      `INSERT INTO playbook_entries (${PLAYBOOK_ENTRY_COLUMNS}) SELECT ${PLAYBOOK_ENTRY_COLUMNS} FROM playbook_entries_legacy`,
    );
    // Its indexes go with it; ensurePlaybookSchema recreates them on the new table.
    db.exec('DROP TABLE playbook_entries_legacy');
    db.exec('RELEASE playbook_widen_kinds');
  } catch (err) {
    db.exec('ROLLBACK TO playbook_widen_kinds');
    db.exec('RELEASE playbook_widen_kinds');
    throw err;
  }
}

/**
 * Ensure `playbook_entries` and `playbook_meta` tables and indexes exist without
 * modifying `PRAGMA user_version` (keeping `user_version = 1`).
 * Idempotent: safe to call repeatedly on fresh or existing databases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensurePlaybookSchema(db) {
  widenLegacyKindCheck(db);
  db.exec(`
${PLAYBOOK_ENTRIES_TABLE_SQL}

    CREATE INDEX IF NOT EXISTS playbook_entries_status_updated
      ON playbook_entries(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS playbook_entries_project_repo
      ON playbook_entries(project, repo, updated_at DESC);
    CREATE INDEX IF NOT EXISTS playbook_entries_loop_step
      ON playbook_entries(loop_id, step_key, status);
    CREATE INDEX IF NOT EXISTS playbook_entries_goal
      ON playbook_entries(goal_id);
    CREATE UNIQUE INDEX IF NOT EXISTS playbook_entries_source_postmortem
      ON playbook_entries(source_postmortem_id)
      WHERE source_postmortem_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS playbook_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

/**
 * Add a new playbook entry (`rule`, `pitfall`, `decision` or `reference`).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   stepKey?: string | null,
 *   kind?: 'rule' | 'pitfall' | 'decision' | 'reference',
 *   title: string,
 *   body?: string,
 *   content?: string,
 *   summary?: string,
 *   lesson?: string,
 *   status?: 'active' | 'retired',
 *   sourceRetroId?: number | null,
 *   sourcePostmortemId?: number | null,
 *   retiredReason?: string | null,
 *   now?: string,
 * }} input
 */
export function addEntry(db, input = {}) {
  ensurePlaybookSchema(db);
  const {
    goalId = null,
    loopId = null,
    project = null,
    repo = null,
    stepKey = null,
    kind = 'rule',
    title,
    status = 'active',
    sourceRetroId = null,
    sourcePostmortemId = null,
    retiredReason = null,
    now = new Date().toISOString(),
  } = input;

  const cleanGoalId = normalizeOptionalInt(goalId, 'goalId');
  const cleanLoopId = normalizeOptionalInt(loopId, 'loopId');
  const cleanProject = normalizeOptional(project);
  const cleanRepo = normalizeOptional(repo);
  const cleanStepKey = normalizeOptional(stepKey);
  const cleanKind = validateKind(kind);
  const cleanTitle = requireNonEmpty(title, 'title');
  const cleanBody = resolveBody(input);
  const cleanStatus = validateStatus(status);
  const cleanSourceRetroId = normalizeOptionalInt(sourceRetroId, 'sourceRetroId');
  const cleanSourcePostmortemId = normalizeOptionalInt(sourcePostmortemId, 'sourcePostmortemId');
  const cleanRetiredReason = normalizeOptional(retiredReason);
  const retiredAt = cleanStatus === 'retired' ? now : null;

  const row = db
    .prepare(
      `INSERT INTO playbook_entries (
         goal_id, loop_id, project, repo, step_key, kind, title, body,
         status, source_retro_id, source_postmortem_id, retired_at, retired_reason,
         created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)
       RETURNING ${PLAYBOOK_COLUMNS}`,
    )
    .get(
      cleanGoalId,
      cleanLoopId,
      cleanProject,
      cleanRepo,
      cleanStepKey,
      cleanKind,
      cleanTitle,
      cleanBody,
      cleanStatus,
      cleanSourceRetroId,
      cleanSourcePostmortemId,
      retiredAt,
      cleanRetiredReason,
      now,
    );

  return entryFromRow(row);
}

/**
 * Fetch a single playbook entry by numeric id. Returns `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 */
export function getEntry(db, id) {
  const numId = typeof id === 'number' ? id : Number(id);
  if (!Number.isInteger(numId)) return null;

  try {
    const row = db
      .prepare(`SELECT ${PLAYBOOK_COLUMNS} FROM playbook_entries WHERE id = ?1`)
      .get(numId);
    return row ? entryFromRow(row) : null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

/**
 * Partially update a playbook entry by id. Returns the updated entry or `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {{
 *   goalId?: number | null,
 *   loopId?: number | null,
 *   project?: string | null,
 *   repo?: string | null,
 *   stepKey?: string | null,
 *   kind?: 'rule' | 'pitfall' | 'decision' | 'reference',
 *   title?: string,
 *   body?: string,
 *   content?: string,
 *   status?: 'active' | 'retired',
 *   sourceRetroId?: number | null,
 *   retiredReason?: string | null,
 *   now?: string,
 * }} [patch]
 * @param {string} [nowArg]
 */
export function updateEntry(db, id, patch = {}, nowArg) {
  const existing = getEntry(db, id);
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
  if (patch.project !== undefined) {
    addSet('project', normalizeOptional(patch.project));
  }
  if (patch.repo !== undefined) {
    addSet('repo', normalizeOptional(patch.repo));
  }
  if (patch.stepKey !== undefined) {
    addSet('step_key', normalizeOptional(patch.stepKey));
  }
  if (patch.kind !== undefined) {
    addSet('kind', validateKind(patch.kind));
  }
  if (patch.title !== undefined) {
    addSet('title', requireNonEmpty(patch.title, 'title'));
  }
  if (patch.body !== undefined) {
    addSet('body', patch.body == null ? '' : String(patch.body).trim());
  } else if (patch.content !== undefined) {
    addSet('body', patch.content == null ? '' : String(patch.content).trim());
  }
  if (patch.sourceRetroId !== undefined) {
    addSet('source_retro_id', normalizeOptionalInt(patch.sourceRetroId, 'sourceRetroId'));
  }
  if (patch.retiredReason !== undefined) {
    addSet('retired_reason', normalizeOptional(patch.retiredReason));
  }
  if (patch.status !== undefined) {
    const nextStatus = validateStatus(patch.status);
    addSet('status', nextStatus);
    if (nextStatus === 'retired' && existing.status !== 'retired') {
      addSet('retired_at', now);
    } else if (nextStatus === 'active' && existing.status === 'retired') {
      addSet('retired_at', null);
      if (patch.retiredReason === undefined) {
        addSet('retired_reason', null);
      }
    }
  }

  const row = db
    .prepare(
      `UPDATE playbook_entries
       SET ${setClauses.join(', ')}
       WHERE id = ?1
       RETURNING ${PLAYBOOK_COLUMNS}`,
    )
    .get(...params);

  return row ? entryFromRow(row) : null;
}

/**
 * Mark a playbook entry as `retired`. Returns the updated entry or `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {string | { reason?: string | null, retiredReason?: string | null, now?: string }} [optsOrNow]
 */
export function retireEntry(db, id, optsOrNow) {
  const opts =
    typeof optsOrNow === 'string'
      ? { now: optsOrNow }
      : optsOrNow && typeof optsOrNow === 'object'
        ? optsOrNow
        : {};
  const now = opts.now ?? new Date().toISOString();
  const reason = opts.retiredReason !== undefined ? opts.retiredReason : opts.reason;
  const patch = { status: 'retired' };
  if (reason !== undefined) {
    patch.retiredReason = reason;
  }
  return updateEntry(db, id, patch, now);
}

/**
 * List playbook entries matching optional filters, ordered newest updated first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   loopId?: number | null,
 *   project?: string | null,
 *   goalId?: number | null,
 *   repo?: string | null,
 *   stepKey?: string | null,
 *   kind?: string | string[],
 *   status?: string | string[],
 *   limit?: number,
 * }} [filters]
 */
export function listEntries(
  db,
  { loopId = null, project = null, goalId = null, repo = null, stepKey = null, kind, status, limit } = {},
) {
  const clauses = [];
  const params = [];

  const pushParam = (value) => {
    params.push(value);
    return `?${params.length}`;
  };

  if (loopId !== null && loopId !== undefined) {
    clauses.push(`loop_id = ${pushParam(normalizeOptionalInt(loopId, 'loopId'))}`);
  }
  if (goalId !== null && goalId !== undefined) {
    clauses.push(`goal_id = ${pushParam(normalizeOptionalInt(goalId, 'goalId'))}`);
  }

  const cleanProject = normalizeOptional(project);
  if (cleanProject !== null) {
    clauses.push(`project = ${pushParam(cleanProject)} COLLATE NOCASE`);
  }

  const cleanRepo = normalizeOptional(repo);
  if (cleanRepo !== null) {
    clauses.push(`repo = ${pushParam(cleanRepo)}`);
  }

  const cleanStepKey = normalizeOptional(stepKey);
  if (cleanStepKey !== null) {
    clauses.push(`step_key = ${pushParam(cleanStepKey)}`);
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
      throw new Error('Playbook limit must be a non-negative integer');
    }
    limitSql = ` LIMIT ${pushParam(numLimit)}`;
  }

  const sql = `
    SELECT ${PLAYBOOK_COLUMNS}
    FROM playbook_entries
    ${whereSql}
    ORDER BY updated_at DESC, id DESC${limitSql}
  `;

  try {
    return db
      .prepare(sql)
      .all(...params)
      .map(entryFromRow);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * One-time migration from legacy `postmortems` into `playbook_entries`.
 * Maps `gotcha`/`postmortem` -> `pitfall`, `lesson` -> `rule`, and `archived` -> `retired`.
 * Never drops or modifies the `postmortems` table.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ now?: string }} [opts]
 * @returns {{ migrated: number, skipped: boolean }}
 */
export function migratePostmortemsToPlaybook(db, { now = new Date().toISOString() } = {}) {
  ensurePlaybookSchema(db);

  const hasPostmortems = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'postmortems'").get(),
  );
  if (!hasPostmortems) {
    return { migrated: 0, skipped: false };
  }

  const alreadyMigrated = Boolean(
    db.prepare('SELECT 1 FROM playbook_meta WHERE key = ?1').get(POSTMORTEMS_MIGRATION_KEY),
  );
  if (alreadyMigrated) {
    return { migrated: 0, skipped: true };
  }

  return withSavepoint(db, 'playbook_migrate_postmortems', () => {
    const rows = db
      .prepare(
        `SELECT id, goal_id, loop_id, project, repo, kind, title, summary, lesson, status, created_at, updated_at
         FROM postmortems
         ORDER BY id ASC`,
      )
      .all();

    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO playbook_entries (
         goal_id, loop_id, project, repo, step_key, kind, title, body,
         status, source_retro_id, source_postmortem_id, retired_at, retired_reason,
         created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, NULL, ?9, ?10, NULL, ?11, ?12)`,
    );

    let migrated = 0;
    for (const row of rows) {
      const nextKind = mapLegacyKind(row.kind);
      const nextStatus = mapLegacyStatus(row.status);
      const body = combinePostmortemBody(row.summary, row.lesson);
      const retiredAt = nextStatus === 'retired' ? row.updated_at : null;

      const info = insertStmt.run(
        row.goal_id ?? null,
        row.loop_id ?? null,
        row.project ?? null,
        row.repo ?? null,
        nextKind,
        row.title,
        body,
        nextStatus,
        row.id,
        retiredAt,
        row.created_at,
        row.updated_at,
      );
      if (info.changes === 1) {
        migrated += 1;
      }
    }

    db.prepare('INSERT INTO playbook_meta (key, value) VALUES (?1, ?2)').run(
      POSTMORTEMS_MIGRATION_KEY,
      now,
    );

    return { migrated, skipped: false };
  });
}
