/**
 * Session origin and turn author provenance tracking.
 *
 * Adds `session_origins` and `turn_authors` tables via `ensureProvenanceSchema(db)`
 * without bumping `PRAGMA user_version`, and infers origins for legacy sessions
 * from `batch_tasks`, `batch_reviews`, `goal_loops`, `retros`, and `sessions.parent_id`.
 */

export const SESSION_ORIGINS = Object.freeze([
  'user',
  'agent',
  'batch_task',
  'batch_review',
  'resolver',
  'loop_step',
  'coordinator',
  'retro',
  'job',
  'desk',
  'followup',
  'unknown',
]);

export const TURN_AUTHORS = Object.freeze(['human', 'system', 'agent']);

const VALID_ORIGINS = new Set(SESSION_ORIGINS);
const VALID_AUTHORS = new Set(TURN_AUTHORS);

const ORIGIN_CHECK_SQL = SESSION_ORIGINS.map((o) => `'${o}'`).join(', ');
const AUTHOR_CHECK_SQL = TURN_AUTHORS.map((a) => `'${a}'`).join(', ');

const IN_CLAUSE_CHUNK_SIZE = 500;

/**
 * Normalize an optional string field (trim; empty or nullish becomes null).
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
function normalizeOptionalString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Validate and trim a required string field.
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function requireNonEmptyString(value, label) {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    throw new Error(`${label} is required`);
  }
  return normalized;
}

/**
 * Normalize an optional integer field (null/undefined/empty becomes null).
 * @param {number | string | null | undefined} value
 * @param {string} label
 * @returns {number | null}
 */
function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`${label} must be an integer`);
  }
  return num;
}

/**
 * Validate a required integer id.
 * @param {number | string} value
 * @param {string} label
 * @returns {number}
 */
function requireInt(value, label) {
  if (value === null || value === undefined || value === '') {
    throw new Error(`${label} is required`);
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`${label} must be an integer`);
  }
  return num;
}

/**
 * Validate `origin` against `SESSION_ORIGINS`.
 * @param {string} value
 * @returns {typeof SESSION_ORIGINS[number]}
 */
function validateOrigin(value) {
  const normalized = normalizeOptionalString(value);
  if (!normalized || !VALID_ORIGINS.has(normalized)) {
    throw new Error(
      `Invalid session origin "${value}": expected one of ${SESSION_ORIGINS.join(', ')}`,
    );
  }
  return /** @type {typeof SESSION_ORIGINS[number]} */ (normalized);
}

/**
 * Validate `author` against `TURN_AUTHORS`.
 * @param {string} value
 * @returns {typeof TURN_AUTHORS[number]}
 */
function validateAuthor(value) {
  const normalized = normalizeOptionalString(value);
  if (!normalized || !VALID_AUTHORS.has(normalized)) {
    throw new Error(
      `Invalid turn author "${value}": expected one of ${TURN_AUTHORS.join(', ')}`,
    );
  }
  return /** @type {typeof TURN_AUTHORS[number]} */ (normalized);
}

/**
 * Check whether a table exists in the connected SQLite database.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} name
 * @returns {boolean}
 */
function tableExists(db, name) {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?1")
    .get(name);
  return Boolean(row?.ok);
}

/**
 * Run a parameterized `IN (...)` query in chunks to stay well under SQLite's bind limit.
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {T[]} items
 * @param {(placeholders: string, chunk: T[]) => void} runChunk
 */
function queryInChunks(db, items, runChunk) {
  for (let i = 0; i < items.length; i += IN_CLAUSE_CHUNK_SIZE) {
    const chunk = items.slice(i, i + IN_CLAUSE_CHUNK_SIZE);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(', ');
    runChunk(placeholders, chunk);
  }
}

/**
 * Ensure `session_origins` and `turn_authors` tables and indexes exist without
 * modifying `PRAGMA user_version`. Idempotent. Also migrates pre-existing
 * `session_origins` tables whose CHECK constraint predates new origins such as
 * `'desk'`.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureProvenanceSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_origins (
      session_id TEXT PRIMARY KEY,
      origin TEXT NOT NULL CHECK (origin IN (${ORIGIN_CHECK_SQL})),
      parent_session_id TEXT,
      batch_id INTEGER,
      step_key TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_origins'")
    .get();
  const tableSql = typeof row?.sql === 'string' ? row.sql : '';
  const needsMigration =
    tableSql.length > 0 && SESSION_ORIGINS.some((origin) => !tableSql.includes(`'${origin}'`));

  if (needsMigration) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE session_origins_new (
          session_id TEXT PRIMARY KEY,
          origin TEXT NOT NULL CHECK (origin IN (${ORIGIN_CHECK_SQL})),
          parent_session_id TEXT,
          batch_id INTEGER,
          step_key TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO session_origins_new (
          session_id, origin, parent_session_id, batch_id, step_key, created_at
        )
        SELECT session_id, origin, parent_session_id, batch_id, step_key, created_at
        FROM session_origins;
        DROP TABLE session_origins;
        ALTER TABLE session_origins_new RENAME TO session_origins;
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS session_origins_origin
      ON session_origins(origin);

    CREATE INDEX IF NOT EXISTS session_origins_parent
      ON session_origins(parent_session_id);

    CREATE INDEX IF NOT EXISTS session_origins_batch
      ON session_origins(batch_id);

    CREATE TABLE IF NOT EXISTS turn_authors (
      turn_id INTEGER PRIMARY KEY,
      author TEXT NOT NULL CHECK (author IN (${AUTHOR_CHECK_SQL})),
      created_at TEXT NOT NULL
    );
  `);
}

/**
 * Record (or update) the provenance origin for a session.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   sessionId: string,
 *   origin: typeof SESSION_ORIGINS[number],
 *   parentSessionId?: string | null,
 *   batchId?: number | string | null,
 *   stepKey?: string | null,
 *   now?: string,
 * }} input
 */
export function recordSessionOrigin(
  db,
  {
    sessionId,
    origin,
    parentSessionId = null,
    batchId = null,
    stepKey = null,
    now = new Date().toISOString(),
  },
) {
  ensureProvenanceSchema(db);
  const cleanSessionId = requireNonEmptyString(sessionId, 'sessionId');
  const cleanOrigin = validateOrigin(origin);
  const cleanParentId = normalizeOptionalString(parentSessionId);
  const cleanBatchId = normalizeOptionalInt(batchId, 'batchId');
  const cleanStepKey = normalizeOptionalString(stepKey);

  db.prepare(
    `INSERT INTO session_origins (
       session_id, origin, parent_session_id, batch_id, step_key, created_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(session_id) DO UPDATE SET
       origin = excluded.origin,
       parent_session_id = excluded.parent_session_id,
       batch_id = excluded.batch_id,
       step_key = excluded.step_key`,
  ).run(cleanSessionId, cleanOrigin, cleanParentId, cleanBatchId, cleanStepKey, now);
}

/**
 * Record (or update) the author (`human`, `system`, `agent`) for a turn.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   turnId: number | string,
 *   author: 'human' | 'system' | 'agent',
 *   now?: string,
 * }} input
 */
export function recordTurnAuthor(db, { turnId, author, now = new Date().toISOString() }) {
  ensureProvenanceSchema(db);
  const cleanTurnId = requireInt(turnId, 'turnId');
  const cleanAuthor = validateAuthor(author);

  db.prepare(
    `INSERT INTO turn_authors (turn_id, author, created_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(turn_id) DO UPDATE SET
       author = excluded.author`,
  ).run(cleanTurnId, cleanAuthor, now);
}

/**
 * Resolve provenance origins for a collection of session IDs.
 * Explicit rows in `session_origins` return `{ origin, inferred: false, ... }`.
 * Missing rows are inferred in priority order from `batch_tasks`, `batch_reviews`,
 * `goal_loops`, `retros`, and `sessions.parent_id`, or fall back to `'unknown'`,
 * all with `inferred: true`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Iterable<string>} ids
 * @returns {Map<string, {
 *   origin: typeof SESSION_ORIGINS[number],
 *   inferred: boolean,
 *   parentSessionId: string | null,
 *   batchId: number | null,
 *   stepKey: string | null,
 * }>}
 */
export function getSessionOrigins(db, ids) {
  const result = new Map();
  const uniqueIds = [];
  const seen = new Set();
  for (const raw of ids ?? []) {
    const id = normalizeOptionalString(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }
  if (uniqueIds.length === 0) return result;

  if (tableExists(db, 'session_origins')) {
    queryInChunks(db, uniqueIds, (placeholders, chunk) => {
      const rows = db
        .prepare(
          `SELECT session_id, origin, parent_session_id, batch_id, step_key
           FROM session_origins
           WHERE session_id IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of rows) {
        result.set(row.session_id, {
          origin: row.origin,
          inferred: false,
          parentSessionId: row.parent_session_id ?? null,
          batchId: row.batch_id == null ? null : Number(row.batch_id),
          stepKey: row.step_key ?? null,
        });
      }
    });
  }

  let remaining = uniqueIds.filter((id) => !result.has(id));
  if (remaining.length === 0) return result;

  const inferSources = [
    {
      table: 'batch_tasks',
      sql: (ph) =>
        `SELECT session_id AS sid, batch_id FROM batch_tasks WHERE session_id IN (${ph})`,
      toEntry: (row) => ({
        origin: 'batch_task',
        inferred: true,
        parentSessionId: null,
        batchId: row.batch_id == null ? null : Number(row.batch_id),
        stepKey: null,
      }),
    },
    {
      table: 'batch_reviews',
      sql: (ph) =>
        `SELECT session_id AS sid, batch_id FROM batch_reviews WHERE session_id IN (${ph})`,
      toEntry: (row) => ({
        origin: 'batch_review',
        inferred: true,
        parentSessionId: null,
        batchId: row.batch_id == null ? null : Number(row.batch_id),
        stepKey: null,
      }),
    },
    {
      table: 'goal_loops',
      sql: (ph) =>
        `SELECT coordinator_session_id AS sid FROM goal_loops WHERE coordinator_session_id IN (${ph})`,
      toEntry: () => ({
        origin: 'coordinator',
        inferred: true,
        parentSessionId: null,
        batchId: null,
        stepKey: null,
      }),
    },
    {
      table: 'retros',
      sql: (ph) =>
        `SELECT session_id AS sid, batch_id FROM retros WHERE session_id IN (${ph})`,
      toEntry: (row) => ({
        origin: 'retro',
        inferred: true,
        parentSessionId: null,
        batchId: row.batch_id == null ? null : Number(row.batch_id),
        stepKey: null,
      }),
    },
    {
      table: 'sessions',
      sql: (ph) =>
        `SELECT id AS sid, parent_id FROM sessions
         WHERE id IN (${ph}) AND parent_id IS NOT NULL AND trim(parent_id) != ''`,
      toEntry: (row) => ({
        origin: 'agent',
        inferred: true,
        parentSessionId: row.parent_id,
        batchId: null,
        stepKey: null,
      }),
    },
  ];

  for (const source of inferSources) {
    if (remaining.length === 0) break;
    if (!tableExists(db, source.table)) continue;

    queryInChunks(db, remaining, (placeholders, chunk) => {
      const rows = db.prepare(source.sql(placeholders)).all(...chunk);
      for (const row of rows) {
        if (row.sid && !result.has(row.sid)) {
          result.set(row.sid, source.toEntry(row));
        }
      }
    });
    remaining = remaining.filter((id) => !result.has(id));
  }

  for (const id of remaining) {
    result.set(id, {
      origin: 'unknown',
      inferred: true,
      parentSessionId: null,
      batchId: null,
      stepKey: null,
    });
  }

  return result;
}

/**
 * Fetch recorded turn authors for a collection of turn IDs.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Iterable<number | string>} turnIds
 * @returns {Map<number, 'human' | 'system' | 'agent'>}
 */
export function getTurnAuthors(db, turnIds) {
  const result = new Map();
  const uniqueIds = [];
  const seen = new Set();
  for (const raw of turnIds ?? []) {
    if (raw === null || raw === undefined || raw === '') continue;
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isInteger(num) && !seen.has(num)) {
      seen.add(num);
      uniqueIds.push(num);
    }
  }
  if (uniqueIds.length === 0 || !tableExists(db, 'turn_authors')) {
    return result;
  }

  queryInChunks(db, uniqueIds, (placeholders, chunk) => {
    const rows = db
      .prepare(`SELECT turn_id, author FROM turn_authors WHERE turn_id IN (${placeholders})`)
      .all(...chunk);
    for (const row of rows) {
      result.set(Number(row.turn_id), row.author);
    }
  });

  return result;
}
