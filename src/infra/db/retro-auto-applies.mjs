/**
 * Auto-apply audit records (`retro_auto_applies`) tracking loop template revisions
 * before/after auto-apply, baseline intervention counts, and automatic reversion.
 */

const AUTO_APPLY_COLUMNS =
  'id, retro_id, loop_id, revision_before, revision_after, baseline_json, status, reverted_at, created_at';

function normalizeRequiredInt(value, label) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Retro auto-apply ${label} must be an integer`);
  }
  return num;
}

function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Retro auto-apply ${label} must be an integer`);
  }
  return num;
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

function encodeJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return '{}';
}

function isMissingTableError(err) {
  return typeof err?.message === 'string' && err.message.includes('no such table');
}

function autoApplyFromRow(row) {
  return {
    id: Number(row.id),
    retroId: Number(row.retro_id),
    loopId: row.loop_id == null ? null : Number(row.loop_id),
    revisionBefore: row.revision_before == null ? null : Number(row.revision_before),
    revisionAfter: row.revision_after == null ? null : Number(row.revision_after),
    baseline: parseJsonObject(row.baseline_json),
    status: row.status ?? 'applied',
    revertedAt: row.reverted_at ?? null,
    createdAt: row.created_at,
  };
}

/**
 * Ensure the `retro_auto_applies` table and indexes exist without modifying `PRAGMA user_version`.
 * Idempotent.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureRetroAutoAppliesSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS retro_auto_applies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      retro_id INTEGER NOT NULL,
      loop_id INTEGER,
      revision_before INTEGER,
      revision_after INTEGER,
      baseline_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'applied',
      reverted_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS retro_auto_applies_loop
      ON retro_auto_applies(loop_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS retro_auto_applies_retro
      ON retro_auto_applies(retro_id, id DESC);
  `);
}

/**
 * Record an auto-apply event with `revisionBefore`, `revisionAfter`, and `baseline` counts.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   retroId: number | string,
 *   loopId?: number | string | null,
 *   revisionBefore?: number | string | null,
 *   revisionAfter?: number | string | null,
 *   baseline?: Record<string, unknown>,
 *   status?: string,
 *   now?: string,
 * }} input
 */
export function recordRetroAutoApply(
  db,
  {
    retroId,
    loopId = null,
    revisionBefore = null,
    revisionAfter = null,
    baseline = {},
    status = 'applied',
    now = new Date().toISOString(),
  },
) {
  ensureRetroAutoAppliesSchema(db);
  const cleanStatus = typeof status === 'string' && status.trim() ? status.trim() : 'applied';
  const row = db
    .prepare(
      `INSERT INTO retro_auto_applies (
         retro_id, loop_id, revision_before, revision_after, baseline_json, status, reverted_at, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7)
       RETURNING ${AUTO_APPLY_COLUMNS}`,
    )
    .get(
      normalizeRequiredInt(retroId, 'retroId'),
      normalizeOptionalInt(loopId, 'loopId'),
      normalizeOptionalInt(revisionBefore, 'revisionBefore'),
      normalizeOptionalInt(revisionAfter, 'revisionAfter'),
      encodeJsonObject(baseline),
      cleanStatus,
      now,
    );

  return autoApplyFromRow(row);
}

/**
 * Fetch the latest auto-apply record for a loop (optionally filtered by status).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} loopId
 * @param {{ status?: string | null }} [opts]
 */
export function getLatestRetroAutoApply(db, loopId, { status = 'applied' } = {}) {
  const numLoopId = normalizeOptionalInt(loopId, 'loopId');
  if (numLoopId === null) return null;

  try {
    const cleanStatus = typeof status === 'string' && status.trim() ? status.trim() : null;
    const row = cleanStatus
      ? db
          .prepare(
            `SELECT ${AUTO_APPLY_COLUMNS}
             FROM retro_auto_applies
             WHERE loop_id = ?1 AND status = ?2
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
          )
          .get(numLoopId, cleanStatus)
      : db
          .prepare(
            `SELECT ${AUTO_APPLY_COLUMNS}
             FROM retro_auto_applies
             WHERE loop_id = ?1
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
          )
          .get(numLoopId);
    return row ? autoApplyFromRow(row) : null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

/**
 * List auto-apply records matching optional filters.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ retroId?: number | string | null, loopId?: number | string | null, status?: string | null, limit?: number }} [filters]
 */
export function listRetroAutoApplies(db, { retroId = null, loopId = null, status = null, limit } = {}) {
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
  if (typeof status === 'string' && status.trim()) {
    clauses.push(`status = ${pushParam(status.trim())}`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  let limitSql = '';
  if (limit !== undefined && limit !== null) {
    const numLimit = Number(limit);
    if (!Number.isInteger(numLimit) || numLimit < 0) {
      throw new Error('Retro auto-apply limit must be a non-negative integer');
    }
    limitSql = ` LIMIT ${pushParam(numLimit)}`;
  }

  try {
    return db
      .prepare(
        `SELECT ${AUTO_APPLY_COLUMNS}
         FROM retro_auto_applies
         ${whereSql}
         ORDER BY created_at DESC, id DESC${limitSql}`,
      )
      .all(...params)
      .map(autoApplyFromRow);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Mark an auto-apply record as `reverted`. Returns the updated record or `null`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {{ now?: string }} [opts]
 */
export function markRetroAutoApplyReverted(db, id, { now = new Date().toISOString() } = {}) {
  ensureRetroAutoAppliesSchema(db);
  const numId = normalizeRequiredInt(id, 'id');
  const row = db
    .prepare(
      `UPDATE retro_auto_applies
       SET status = 'reverted', reverted_at = ?2
       WHERE id = ?1
       RETURNING ${AUTO_APPLY_COLUMNS}`,
    )
    .get(numId, now);
  return row ? autoApplyFromRow(row) : null;
}
