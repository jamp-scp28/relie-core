/**
 * Per-goal loop step progress persistence.
 */

export const LOOP_PROGRESS_SOURCES = Object.freeze(['template', 'orchestrator']);

const VALID_SOURCES = new Set(LOOP_PROGRESS_SOURCES);

const LOOP_PROGRESS_COLS =
  'goal_id, step_key, title, source, status, attempts, summary, refs_json, created_at, updated_at';

function requireGoalId(goalId) {
  if (goalId === null || goalId === undefined || goalId === '') {
    throw new Error('Loop progress goalId is required');
  }
  const num = typeof goalId === 'number' ? goalId : Number(goalId);
  if (!Number.isInteger(num)) {
    throw new Error('Loop progress goalId must be an integer');
  }
  return num;
}

function requireNonEmpty(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`Loop progress ${label} is required`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Loop progress ${label} is required`);
  }
  return trimmed;
}

function validateSource(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || !VALID_SOURCES.has(trimmed)) {
    throw new Error(
      `Invalid loop progress source "${value}": expected one of ${LOOP_PROGRESS_SOURCES.join(', ')}`,
    );
  }
  return trimmed;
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

function dedupeRefList(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  const seen = new Set();
  for (const item of values) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'number') {
      if (!Number.isFinite(item) || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      continue;
    }
    const str = String(item).trim();
    if (!str || seen.has(str)) continue;
    seen.add(str);
    out.push(str);
  }
  return out;
}

function normalizePrUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeRefs(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    sessions: dedupeRefList(obj.sessions),
    batches: dedupeRefList(obj.batches),
    prUrl: normalizePrUrl(obj.prUrl),
  };
}

function mergeRefs(existingRefs, incomingRefs) {
  const base = normalizeRefs(existingRefs);
  if (!incomingRefs || typeof incomingRefs !== 'object' || Array.isArray(incomingRefs)) {
    return base;
  }
  return {
    sessions: Array.isArray(incomingRefs.sessions)
      ? dedupeRefList([...base.sessions, ...incomingRefs.sessions])
      : base.sessions,
    batches: Array.isArray(incomingRefs.batches)
      ? dedupeRefList([...base.batches, ...incomingRefs.batches])
      : base.batches,
    prUrl: normalizePrUrl(incomingRefs.prUrl) ?? base.prUrl,
  };
}

function loopProgressFromRow(row) {
  return {
    goalId: Number(row.goal_id),
    stepKey: row.step_key,
    title: row.title ?? '',
    source: row.source,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    summary: row.summary ?? '',
    refs: normalizeRefs(parseJsonObject(row.refs_json)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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

/**
 * Ensure the `loop_progress` table exists without modifying
 * `PRAGMA user_version` (keeping `user_version = 1`).
 * Idempotent: safe to call repeatedly on fresh or existing databases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureLoopProgressSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_progress (
      goal_id INTEGER NOT NULL,
      step_key TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'template' CHECK (source IN ('template', 'orchestrator')),
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      refs_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (goal_id, step_key)
    );
  `);
}

/**
 * List all progress steps for a goal, ordered by creation time then step key.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 */
export function listLoopProgress(db, goalId) {
  const cleanGoalId = requireGoalId(goalId);
  return db
    .prepare(
      `SELECT ${LOOP_PROGRESS_COLS}
       FROM loop_progress
       WHERE goal_id = ?1
       ORDER BY created_at ASC, step_key ASC`,
    )
    .all(cleanGoalId)
    .map(loopProgressFromRow);
}

/**
 * Insert or update a loop progress step for `(goalId, stepKey)`.
 * Merges `refs` (`{ sessions, batches, prUrl }`), preserves omitted fields on
 * update, and increments `attempts` when `bumpAttempt` is truthy.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string} stepKey
 * @param {{
 *   status?: string,
 *   title?: string,
 *   source?: 'template' | 'orchestrator',
 *   summary?: string,
 *   refs?: { sessions?: unknown[], batches?: unknown[], prUrl?: string | null },
 *   bumpAttempt?: boolean,
 *   now?: string,
 * }} [options]
 * @param {string} [nowArg]
 */
export function upsertLoopProgress(db, goalId, stepKey, options = {}, nowArg) {
  const cleanGoalId = requireGoalId(goalId);
  const cleanStepKey = requireNonEmpty(stepKey, 'stepKey');
  const opts = options ?? {};
  const {
    status,
    title,
    source,
    summary,
    refs,
    bumpAttempt = false,
    now = nowArg ?? new Date().toISOString(),
  } = opts;

  return withSavepoint(db, 'loop_progress_upsert', () => {
    const existingRow = db
      .prepare(
        `SELECT ${LOOP_PROGRESS_COLS}
         FROM loop_progress
         WHERE goal_id = ?1 AND step_key = ?2`,
      )
      .get(cleanGoalId, cleanStepKey);
    const existing = existingRow ? loopProgressFromRow(existingRow) : null;

    const nextTitle =
      title !== undefined
        ? title == null
          ? ''
          : String(title).trim()
        : existing
          ? existing.title
          : '';
    const nextSource =
      source !== undefined
        ? validateSource(source)
        : existing
          ? existing.source
          : 'template';
    const nextStatus =
      status !== undefined
        ? requireNonEmpty(status, 'status')
        : existing
          ? existing.status
          : 'pending';
    const nextSummary =
      summary !== undefined
        ? summary == null
          ? ''
          : String(summary).trim()
        : existing
          ? existing.summary
          : '';
    const nextAttempts = (existing ? existing.attempts : 0) + (bumpAttempt ? 1 : 0);
    const nextRefs = mergeRefs(existing ? existing.refs : undefined, refs);
    const encodedRefs = JSON.stringify(nextRefs);

    const row = db
      .prepare(
        `INSERT INTO loop_progress (
           goal_id, step_key, title, source, status, attempts, summary, refs_json, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
         ON CONFLICT(goal_id, step_key) DO UPDATE SET
           title = excluded.title,
           source = excluded.source,
           status = excluded.status,
           attempts = excluded.attempts,
           summary = excluded.summary,
           refs_json = excluded.refs_json,
           updated_at = excluded.updated_at
         RETURNING ${LOOP_PROGRESS_COLS}`,
      )
      .get(
        cleanGoalId,
        cleanStepKey,
        nextTitle,
        nextSource,
        nextStatus,
        nextAttempts,
        nextSummary,
        encodedRefs,
        now,
      );

    return loopProgressFromRow(row);
  });
}
