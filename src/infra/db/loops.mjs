/**
 * Loop templates and per-goal loop state persistence.
 */

import { normalizeTemplateSteps } from '../../domain/loop-ledger.mjs';

const TEMPLATE_COLS =
  'id, name, description, steps_json, done_when, hard_stops_json, cycles_json, revision, reviewed_until, created_at, updated_at';

const REVISION_COLS =
  'id, loop_id, revision, name, description, steps_json, done_when, hard_stops_json, cycles_json, summary, origin, retro_id, entries_json, created_at';

const GOAL_LOOP_COLS =
  'goal_id, template_id, coordinator_session_id, current_step, state_json, consecutive_failures, created_at, updated_at';

function requireNonEmpty(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`Loop template ${label} is required`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Loop template ${label} is required`);
  }
  return trimmed;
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

function encodeJsonArray(value, fallbackJson) {
  if (value !== undefined) {
    return JSON.stringify(Array.isArray(value) ? value : []);
  }
  if (typeof fallbackJson === 'string') {
    return fallbackJson;
  }
  return '[]';
}

function encodeJsonObject(value, fallbackJson) {
  if (value !== undefined) {
    const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return JSON.stringify(obj);
  }
  if (typeof fallbackJson === 'string') {
    return fallbackJson;
  }
  return '{}';
}

function normalizeOptionalTimestamp(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalRetroId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new Error('Loop revision retroId must be an integer');
    }
    return value;
  }
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function normalizeOrigin(value, fallback) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return fallback;
}

function isNumericId(key) {
  return (
    (typeof key === 'number' && Number.isInteger(key)) ||
    (typeof key === 'string' && /^-?\d+$/.test(key))
  );
}

function templateColsSql(db) {
  const cols = db.prepare('PRAGMA table_info(loop_templates)').all();
  if (cols.length === 0) return TEMPLATE_COLS;
  const names = new Set(cols.map((c) => c.name));
  const rev = names.has('revision') ? 'revision' : '1 AS revision';
  const revUntil = names.has('reviewed_until') ? 'reviewed_until' : 'NULL AS reviewed_until';
  const cycles = names.has('cycles_json') ? 'cycles_json' : "'[]' AS cycles_json";
  return `id, name, description, steps_json, done_when, hard_stops_json, ${cycles}, ${rev}, ${revUntil}, created_at, updated_at`;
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

function templateFromRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description ?? '',
    steps: parseJsonArray(row.steps_json),
    doneWhen: row.done_when ?? '',
    hardStops: parseJsonArray(row.hard_stops_json),
    cycles: parseJsonArray(row.cycles_json),
    revision: Number(row.revision ?? 1),
    reviewedUntil: row.reviewed_until ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function revisionFromRow(row) {
  let retroId = null;
  if (row.retro_id !== null && row.retro_id !== undefined) {
    if (typeof row.retro_id === 'number') {
      retroId = row.retro_id;
    } else if (/^-?\d+$/.test(String(row.retro_id))) {
      retroId = Number(row.retro_id);
    } else {
      retroId = String(row.retro_id);
    }
  }
  return {
    id: Number(row.id),
    loopId: Number(row.loop_id),
    revision: Number(row.revision),
    name: row.name,
    description: row.description ?? '',
    steps: parseJsonArray(row.steps_json),
    doneWhen: row.done_when ?? '',
    hardStops: parseJsonArray(row.hard_stops_json),
    cycles: parseJsonArray(row.cycles_json),
    summary: row.summary ?? '',
    origin: row.origin ?? 'edit',
    retroId,
    entries: parseJsonArray(row.entries_json),
    createdAt: row.created_at,
  };
}

function insertRevisionRow(
  db,
  {
    loopId,
    revision,
    name,
    description,
    stepsJson,
    doneWhen,
    hardStopsJson,
    cyclesJson,
    summary = '',
    origin = 'manual',
    retroId = null,
    entriesJson = '[]',
    createdAt,
  },
) {
  return db
    .prepare(
      `INSERT INTO loop_revisions (
         loop_id, revision, name, description, steps_json, done_when, hard_stops_json, cycles_json,
         summary, origin, retro_id, entries_json, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
       RETURNING ${REVISION_COLS}`,
    )
    .get(
      Number(loopId),
      Number(revision),
      name,
      String(description ?? ''),
      stepsJson,
      String(doneWhen ?? ''),
      hardStopsJson,
      cyclesJson,
      String(summary ?? ''),
      normalizeOrigin(origin, 'manual'),
      retroId,
      entriesJson,
      createdAt,
    );
}

function ensureBaselineRevision(db, templateRow, fallbackNow) {
  const rev = Number(templateRow.revision ?? 1);
  const exists = db
    .prepare('SELECT 1 FROM loop_revisions WHERE loop_id = ?1 AND revision = ?2')
    .get(Number(templateRow.id), rev);
  if (exists) return;

  insertRevisionRow(db, {
    loopId: templateRow.id,
    revision: rev,
    name: templateRow.name,
    description: templateRow.description,
    stepsJson: templateRow.steps_json,
    doneWhen: templateRow.done_when,
    hardStopsJson: templateRow.hard_stops_json,
    cyclesJson: templateRow.cycles_json ?? '[]',
    summary: '',
    origin: 'initial',
    retroId: null,
    entriesJson: '[]',
    createdAt: templateRow.updated_at || templateRow.created_at || fallbackNow,
  });
}

function goalLoopFromRow(row) {
  return {
    goalId: Number(row.goal_id),
    templateId: Number(row.template_id),
    coordinatorSessionId: row.coordinator_session_id ?? null,
    currentStep: row.current_step,
    state: parseJsonObject(row.state_json),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Ensure `loop_templates`, `goal_loops`, and `loop_revisions` tables exist without modifying
 * `PRAGMA user_version` (keeping `user_version = 1`).
 * Adds missing `revision` and `reviewed_until` columns to `loop_templates` via ALTER TABLE.
 * Idempotent: safe to call repeatedly on fresh or existing databases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureLoopsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      description TEXT NOT NULL DEFAULT '',
      steps_json TEXT NOT NULL DEFAULT '[]',
      done_when TEXT NOT NULL DEFAULT '',
      hard_stops_json TEXT NOT NULL DEFAULT '[]',
      cycles_json TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      reviewed_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS goal_loops (
      goal_id INTEGER PRIMARY KEY,
      template_id INTEGER NOT NULL REFERENCES loop_templates(id),
      coordinator_session_id TEXT,
      current_step INTEGER NOT NULL DEFAULT 0,
      state_json TEXT NOT NULL DEFAULT '{}',
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS goal_loops_template
      ON goal_loops(template_id);

    CREATE TABLE IF NOT EXISTS loop_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      loop_id INTEGER NOT NULL REFERENCES loop_templates(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      steps_json TEXT NOT NULL DEFAULT '[]',
      done_when TEXT NOT NULL DEFAULT '',
      hard_stops_json TEXT NOT NULL DEFAULT '[]',
      cycles_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      origin TEXT NOT NULL DEFAULT 'edit',
      retro_id INTEGER,
      entries_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      UNIQUE (loop_id, revision)
    );

    CREATE INDEX IF NOT EXISTS loop_revisions_loop
      ON loop_revisions(loop_id, revision DESC, id DESC);
  `);

  const cols = db.prepare('PRAGMA table_info(loop_templates)').all();
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('revision')) {
    db.exec('ALTER TABLE loop_templates ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  }
  if (!names.has('reviewed_until')) {
    db.exec('ALTER TABLE loop_templates ADD COLUMN reviewed_until TEXT');
  }
  if (!names.has('cycles_json')) {
    db.exec("ALTER TABLE loop_templates ADD COLUMN cycles_json TEXT NOT NULL DEFAULT '[]'");
  }

  const revCols = db.prepare('PRAGMA table_info(loop_revisions)').all();
  const revNames = new Set(revCols.map((c) => c.name));
  if (!revNames.has('cycles_json')) {
    db.exec("ALTER TABLE loop_revisions ADD COLUMN cycles_json TEXT NOT NULL DEFAULT '[]'");
  }
}

/**
 * Create a new loop template.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   name: string,
 *   description?: string,
 *   steps?: unknown[],
 *   stepsJson?: string,
 *   doneWhen?: string,
 *   hardStops?: unknown[],
 *   hardStopsJson?: string,
 *   cycles?: unknown[],
 *   cyclesJson?: string,
 *   reviewedUntil?: string | null,
 *   now?: string,
 * }} input
 */
export function createLoopTemplate(
  db,
  {
    name,
    description = '',
    steps,
    stepsJson,
    doneWhen = '',
    hardStops,
    hardStopsJson,
    cycles,
    cyclesJson,
    reviewedUntil = null,
    now = new Date().toISOString(),
  },
) {
  const cleanName = requireNonEmpty(name, 'name');
  const encodedSteps = encodeJsonArray(steps, stepsJson);
  const encodedHardStops = encodeJsonArray(hardStops, hardStopsJson);
  const encodedCycles = encodeJsonArray(cycles, cyclesJson);
  const cleanReviewedUntil = normalizeOptionalTimestamp(reviewedUntil);

  const row = db
    .prepare(
      `INSERT INTO loop_templates (
         name, description, steps_json, done_when, hard_stops_json, cycles_json, revision, reviewed_until, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?8)
       RETURNING ${TEMPLATE_COLS}`,
    )
    .get(
      cleanName,
      String(description ?? ''),
      encodedSteps,
      String(doneWhen ?? ''),
      encodedHardStops,
      encodedCycles,
      cleanReviewedUntil,
      now,
    );

  return templateFromRow(row);
}

/**
 * Fetch a loop template by numeric id or case-insensitive name.
 * Returns `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} key
 */
export function getLoopTemplate(db, key) {
  const cols = templateColsSql(db);
  const row = isNumericId(key)
    ? db.prepare(`SELECT ${cols} FROM loop_templates WHERE id = ?1`).get(Number(key))
    : db
        .prepare(`SELECT ${cols} FROM loop_templates WHERE name = ?1 COLLATE NOCASE`)
        .get(String(key));
  return row ? templateFromRow(row) : null;
}

/**
 * List all loop templates ordered by name (case-insensitive), then id.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function listLoopTemplates(db) {
  const cols = templateColsSql(db);
  return db
    .prepare(`SELECT ${cols} FROM loop_templates ORDER BY name COLLATE NOCASE ASC, id ASC`)
    .all()
    .map(templateFromRow);
}

/**
 * Partially update a loop template by id, bumping `revision` and saving a snapshot
 * in `loop_revisions`. Returns the updated template or `null` if not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {{
 *   name?: string,
 *   description?: string,
 *   steps?: unknown[],
 *   stepsJson?: string,
 *   doneWhen?: string,
 *   hardStops?: unknown[],
 *   hardStopsJson?: string,
 *   cycles?: unknown[],
 *   cyclesJson?: string,
 *   reviewedUntil?: string | null,
 *   summary?: string,
 *   origin?: string,
 *   retroId?: number | string | null,
 *   entries?: unknown[],
 * }} [patch]
 * @param {string} [now]
 */
export function updateLoopTemplate(db, id, patch = {}, now = new Date().toISOString()) {
  if (!isNumericId(id)) return null;

  return withSavepoint(db, 'loop_template_update', () => {
    const existingRow = db
      .prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates WHERE id = ?1`)
      .get(Number(id));
    if (!existingRow) return null;

    ensureBaselineRevision(db, existingRow, now);

    const nextRevision = Number(existingRow.revision ?? 1) + 1;
    const setClauses = ['updated_at = ?2', 'revision = ?3'];
    const params = [Number(id), now, nextRevision];

    const addSet = (col, value) => {
      params.push(value);
      setClauses.push(`${col} = ?${params.length}`);
    };

    if (patch.name !== undefined) {
      addSet('name', requireNonEmpty(patch.name, 'name'));
    }
    if (patch.description !== undefined) {
      addSet('description', String(patch.description ?? ''));
    }
    if (patch.steps !== undefined || patch.stepsJson !== undefined) {
      addSet('steps_json', encodeJsonArray(patch.steps, patch.stepsJson));
    }
    if (patch.doneWhen !== undefined) {
      addSet('done_when', String(patch.doneWhen ?? ''));
    }
    if (patch.hardStops !== undefined || patch.hardStopsJson !== undefined) {
      addSet('hard_stops_json', encodeJsonArray(patch.hardStops, patch.hardStopsJson));
    }
    if (patch.cycles !== undefined || patch.cyclesJson !== undefined) {
      addSet('cycles_json', encodeJsonArray(patch.cycles, patch.cyclesJson));
    }
    if (patch.reviewedUntil !== undefined) {
      addSet('reviewed_until', normalizeOptionalTimestamp(patch.reviewedUntil));
    }

    const updatedRow = db
      .prepare(
        `UPDATE loop_templates
         SET ${setClauses.join(', ')}
         WHERE id = ?1
         RETURNING ${TEMPLATE_COLS}`,
      )
      .get(...params);

    if (!updatedRow) return null;

    if (patch.steps !== undefined || patch.stepsJson !== undefined) {
      remapGoalLoopSteps(db, updatedRow.id, existingRow.steps_json, updatedRow.steps_json);
    }

    insertRevisionRow(db, {
      loopId: updatedRow.id,
      revision: updatedRow.revision,
      name: updatedRow.name,
      description: updatedRow.description,
      stepsJson: updatedRow.steps_json,
      doneWhen: updatedRow.done_when,
      hardStopsJson: updatedRow.hard_stops_json,
      cyclesJson: updatedRow.cycles_json,
      summary: patch.summary ?? '',
      origin: normalizeOrigin(patch.origin, 'edit'),
      retroId: normalizeOptionalRetroId(patch.retroId),
      entriesJson: encodeJsonArray(patch.entries),
      createdAt: now,
    });

    return templateFromRow(updatedRow);
  });
}

/**
 * Save a snapshot of the loop template in `loop_revisions`.
 * If the template's current `revision` does not yet have a snapshot, records it at that revision;
 * otherwise bumps `loop_templates.revision` and records the new revision.
 * Returns `null` if the loop template does not exist.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} loopId
 * @param {{
 *   summary?: string,
 *   origin?: string,
 *   retroId?: number | string | null,
 *   entries?: unknown[],
 *   now?: string,
 * }} [options]
 * @param {string} [nowArg]
 */
export function snapshotLoopRevision(db, loopId, options = {}, nowArg) {
  const opts = options ?? {};
  const {
    summary = '',
    origin = 'manual',
    retroId = null,
    entries = [],
    now = nowArg ?? new Date().toISOString(),
  } = opts;

  return withSavepoint(db, 'loop_snapshot_revision', () => {
    const existingRow = isNumericId(loopId)
      ? db.prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates WHERE id = ?1`).get(Number(loopId))
      : db
          .prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates WHERE name = ?1 COLLATE NOCASE`)
          .get(String(loopId));
    if (!existingRow) return null;

    const currentRev = Number(existingRow.revision ?? 1);
    const hasCurrent = db
      .prepare('SELECT 1 FROM loop_revisions WHERE loop_id = ?1 AND revision = ?2')
      .get(Number(existingRow.id), currentRev);

    let targetRev = currentRev;
    if (hasCurrent) {
      targetRev = currentRev + 1;
      db.prepare('UPDATE loop_templates SET revision = ?2, updated_at = ?3 WHERE id = ?1').run(
        Number(existingRow.id),
        targetRev,
        now,
      );
    }

    const row = insertRevisionRow(db, {
      loopId: existingRow.id,
      revision: targetRev,
      name: existingRow.name,
      description: existingRow.description,
      stepsJson: existingRow.steps_json,
      doneWhen: existingRow.done_when,
      hardStopsJson: existingRow.hard_stops_json,
      cyclesJson: existingRow.cycles_json ?? '[]',
      summary,
      origin: normalizeOrigin(origin, 'manual'),
      retroId: normalizeOptionalRetroId(retroId),
      entriesJson: encodeJsonArray(entries),
      createdAt: now,
    });

    return revisionFromRow(row);
  });
}

/**
 * List saved revisions for a loop template, ordered newest revision first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} loopId
 * @param {{ limit?: number }} [options]
 */
export function listLoopRevisions(db, loopId, options = {}) {
  let resolvedId = isNumericId(loopId) ? Number(loopId) : null;
  if (resolvedId === null) {
    const tpl = getLoopTemplate(db, loopId);
    if (!tpl) return [];
    resolvedId = tpl.id;
  }

  const { limit } = options ?? {};
  if (limit !== undefined && limit !== null) {
    const numLimit = Number(limit);
    if (!Number.isInteger(numLimit) || numLimit < 0) {
      throw new Error('Loop revision limit must be a non-negative integer');
    }
    return db
      .prepare(
        `SELECT ${REVISION_COLS}
         FROM loop_revisions
         WHERE loop_id = ?1
         ORDER BY revision DESC, id DESC
         LIMIT ?2`,
      )
      .all(resolvedId, numLimit)
      .map(revisionFromRow);
  }

  return db
    .prepare(
      `SELECT ${REVISION_COLS}
       FROM loop_revisions
       WHERE loop_id = ?1
       ORDER BY revision DESC, id DESC`,
    )
    .all(resolvedId)
    .map(revisionFromRow);
}

/**
 * Restore a loop template to an earlier saved `revision`, bumping `revision`
 * and saving a snapshot with `origin: 'restore'`.
 * Returns the updated loop template, or `null` if the loop or revision is not found.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} loopId
 * @param {number | string} revision
 * @param {string | { summary?: string, retroId?: number | string | null, entries?: unknown[], now?: string }} [optionsOrNow]
 */
export function restoreLoopRevision(db, loopId, revision, optionsOrNow) {
  if (!isNumericId(revision)) return null;
  const revNum = Number(revision);
  const opts =
    typeof optionsOrNow === 'string'
      ? { now: optionsOrNow }
      : optionsOrNow && typeof optionsOrNow === 'object'
        ? optionsOrNow
        : {};
  const now = opts.now ?? new Date().toISOString();

  return withSavepoint(db, 'loop_restore_revision', () => {
    const existingRow = isNumericId(loopId)
      ? db.prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates WHERE id = ?1`).get(Number(loopId))
      : db
          .prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates WHERE name = ?1 COLLATE NOCASE`)
          .get(String(loopId));
    if (!existingRow) return null;

    const targetRow = db
      .prepare(`SELECT ${REVISION_COLS} FROM loop_revisions WHERE loop_id = ?1 AND revision = ?2`)
      .get(Number(existingRow.id), revNum);
    if (!targetRow) return null;

    ensureBaselineRevision(db, existingRow, now);

    const nextRevision = Number(existingRow.revision ?? 1) + 1;
    const updatedRow = db
      .prepare(
        `UPDATE loop_templates
         SET name = ?2,
             description = ?3,
             steps_json = ?4,
             done_when = ?5,
             hard_stops_json = ?6,
             cycles_json = ?7,
             revision = ?8,
             updated_at = ?9
         WHERE id = ?1
         RETURNING ${TEMPLATE_COLS}`,
      )
      .get(
        Number(existingRow.id),
        targetRow.name,
        targetRow.description ?? '',
        targetRow.steps_json ?? '[]',
        targetRow.done_when ?? '',
        targetRow.hard_stops_json ?? '[]',
        targetRow.cycles_json ?? '[]',
        nextRevision,
        now,
      );

    if (!updatedRow) return null;

    remapGoalLoopSteps(db, updatedRow.id, existingRow.steps_json, updatedRow.steps_json);

    insertRevisionRow(db, {
      loopId: updatedRow.id,
      revision: updatedRow.revision,
      name: updatedRow.name,
      description: updatedRow.description,
      stepsJson: updatedRow.steps_json,
      doneWhen: updatedRow.done_when,
      hardStopsJson: updatedRow.hard_stops_json,
      cyclesJson: updatedRow.cycles_json,
      summary: opts.summary !== undefined ? String(opts.summary ?? '') : `Restored revision ${revNum}`,
      origin: 'restore',
      retroId: normalizeOptionalRetroId(opts.retroId),
      entriesJson: encodeJsonArray(opts.entries),
      createdAt: now,
    });

    return templateFromRow(updatedRow);
  });
}

/**
 * Delete a loop template by id. Returns `false` if no such template exists.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {boolean}
 */
export function deleteLoopTemplate(db, id) {
  const info = db.prepare('DELETE FROM loop_templates WHERE id = ?1').run(Number(id));
  return info.changes === 1;
}

/**
 * Attach (or replace) a loop template on a goal.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goalId: number,
 *   templateId: number,
 *   coordinatorSessionId?: string | null,
 *   currentStep?: number | string,
 *   state?: Record<string, unknown>,
 *   stateJson?: string,
 *   consecutiveFailures?: number,
 *   now?: string,
 * }} input
 */
export function attachGoalLoop(
  db,
  {
    goalId,
    templateId,
    coordinatorSessionId = null,
    currentStep = 0,
    state,
    stateJson,
    consecutiveFailures = 0,
    now = new Date().toISOString(),
  },
) {
  const encodedState = encodeJsonObject(state, stateJson);
  const row = db
    .prepare(
      `INSERT INTO goal_loops (
         goal_id, template_id, coordinator_session_id, current_step,
         state_json, consecutive_failures, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT(goal_id) DO UPDATE SET
         template_id = excluded.template_id,
         coordinator_session_id = excluded.coordinator_session_id,
         current_step = excluded.current_step,
         state_json = excluded.state_json,
         consecutive_failures = excluded.consecutive_failures,
         updated_at = excluded.updated_at
       RETURNING ${GOAL_LOOP_COLS}`,
    )
    .get(
      Number(goalId),
      Number(templateId),
      coordinatorSessionId ?? null,
      currentStep ?? 0,
      encodedState,
      Number(consecutiveFailures ?? 0),
      now,
    );

  return goalLoopFromRow(row);
}

/**
 * Fetch the loop attached to a goal, or `null` if none.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} goalId
 */
export function getGoalLoop(db, goalId) {
  const row = db
    .prepare(`SELECT ${GOAL_LOOP_COLS} FROM goal_loops WHERE goal_id = ?1`)
    .get(Number(goalId));
  return row ? goalLoopFromRow(row) : null;
}

/**
 * Partially update a goal loop's state/step/failure count/coordinator session.
 * Returns the updated goal loop or `null` if no loop is attached to `goalId`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} goalId
 * @param {{
 *   templateId?: number,
 *   coordinatorSessionId?: string | null,
 *   currentStep?: number | string,
 *   state?: Record<string, unknown>,
 *   stateJson?: string,
 *   consecutiveFailures?: number,
 * }} [patch]
 * @param {string} [now]
 */
export function updateGoalLoopState(db, goalId, patch = {}, now = new Date().toISOString()) {
  const existing = getGoalLoop(db, goalId);
  if (!existing) return null;

  const setClauses = ['updated_at = ?2'];
  const params = [Number(goalId), now];

  const addSet = (col, value) => {
    params.push(value);
    setClauses.push(`${col} = ?${params.length}`);
  };

  if (patch.templateId !== undefined) {
    addSet('template_id', Number(patch.templateId));
  }
  if (patch.coordinatorSessionId !== undefined) {
    addSet('coordinator_session_id', patch.coordinatorSessionId ?? null);
  }
  if (patch.currentStep !== undefined) {
    addSet('current_step', patch.currentStep ?? 0);
  }
  if (patch.state !== undefined || patch.stateJson !== undefined) {
    addSet('state_json', encodeJsonObject(patch.state, patch.stateJson));
  }
  if (patch.consecutiveFailures !== undefined) {
    addSet('consecutive_failures', Number(patch.consecutiveFailures));
  }

  const row = db
    .prepare(
      `UPDATE goal_loops
       SET ${setClauses.join(', ')}
       WHERE goal_id = ?1
       RETURNING ${GOAL_LOOP_COLS}`,
    )
    .get(...params);

  return row ? goalLoopFromRow(row) : null;
}

/**
 * Re-read a goal loop with `getGoalLoop`, build `{ ...fresh.state, ...set }` minus `remove`
 * keys, and write it (plus any given columns) through `updateGoalLoopState`.
 * Returns `null` if no loop is attached to `goalId`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} goalId
 * @param {{
 *   set?: Record<string, unknown>,
 *   remove?: string[],
 *   currentStep?: number | string,
 *   consecutiveFailures?: number,
 *   coordinatorSessionId?: string | null,
 * }} [options]
 * @param {string} [now]
 */
export function patchGoalLoopState(
  db,
  goalId,
  { set = {}, remove = [], currentStep, consecutiveFailures, coordinatorSessionId } = {},
  now,
) {
  return withSavepoint(db, 'goal_loop_patch', () => {
    const fresh = getGoalLoop(db, goalId);
    if (!fresh) return null;

    const nextState = { ...fresh.state, ...set };
    for (const key of remove ?? []) {
      delete nextState[key];
    }

    const patch = { state: nextState };
    if (currentStep !== undefined) patch.currentStep = currentStep;
    if (consecutiveFailures !== undefined) patch.consecutiveFailures = consecutiveFailures;
    if (coordinatorSessionId !== undefined) patch.coordinatorSessionId = coordinatorSessionId;

    return updateGoalLoopState(db, goalId, patch, now);
  });
}

/**
 * Detach (delete) the loop from a goal. Returns `false` if no loop was attached.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} goalId
 * @returns {boolean}
 */
export function detachGoalLoop(db, goalId) {
  const info = db.prepare('DELETE FROM goal_loops WHERE goal_id = ?1').run(Number(goalId));
  return info.changes === 1;
}

/** Resolve the step key a goal loop is currently on, from `state.stepKey` (or its pause) or `current_step`. */
function storedGoalLoopStepKey(loopRow, oldSteps) {
  const state = parseJsonObject(loopRow.state_json);
  const stepKey = typeof state.stepKey === 'string' ? state.stepKey.trim() : '';
  if (stepKey) return stepKey;
  const pauseKey = typeof state.pause?.stepKey === 'string' ? state.pause.stepKey.trim() : '';
  if (pauseKey) return pauseKey;
  const index = Number(loopRow.current_step ?? 0);
  const normalized = normalizeTemplateSteps(oldSteps);
  return normalized[index]?.key ?? null;
}

/**
 * When a template's steps change, remap every attached goal loop to the new step list:
 * keep its step when the key still exists, otherwise clamp to the last step, and always
 * update `state.stepKey` and `current_step`.
 */
function remapGoalLoopSteps(db, templateId, oldStepsJson, newStepsJson) {
  const oldSteps = parseJsonArray(oldStepsJson);
  const newNormalized = normalizeTemplateSteps(parseJsonArray(newStepsJson));
  const newIndexByKey = new Map(newNormalized.map((step, idx) => [step.key, idx]));
  const lastIndex = Math.max(0, newNormalized.length - 1);
  const lastKey = newNormalized.length > 0 ? newNormalized[lastIndex].key : null;

  const rows = db
    .prepare(`SELECT ${GOAL_LOOP_COLS} FROM goal_loops WHERE template_id = ?1`)
    .all(Number(templateId));

  // Remapping is template-edit bookkeeping, not goal activity, so `updated_at` is preserved
  // (retro windows key off `goal_loops.updated_at` and must not see a template edit as activity).
  const update = db.prepare(
    'UPDATE goal_loops SET current_step = ?2, state_json = ?3 WHERE goal_id = ?1',
  );

  for (const row of rows) {
    const currentKey = storedGoalLoopStepKey(row, oldSteps);
    const remappedIndex = currentKey != null ? newIndexByKey.get(currentKey) : undefined;
    const nextIndex = remappedIndex !== undefined ? remappedIndex : lastIndex;
    const nextKey = remappedIndex !== undefined ? currentKey : lastKey;
    const state = parseJsonObject(row.state_json);
    const nextState = { ...state, stepKey: nextKey };
    update.run(Number(row.goal_id), nextIndex, JSON.stringify(nextState));
  }
}

/**
 * Set the current step of a goal's attached loop by step key (string) or zero-based
 * index (number). A string key must exist in the loop's template steps, otherwise it
 * throws. A numeric index is clamped into the valid range. Returns the updated goal
 * loop, or `null` when the goal has no loop attached.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string | number} stepKeyOrIndex
 * @param {string} [now]
 */
export function setGoalLoopStep(db, goalId, stepKeyOrIndex, now = new Date().toISOString()) {
  const loop = getGoalLoop(db, goalId);
  if (!loop) return null;

  const template = getLoopTemplate(db, loop.templateId);
  const steps = normalizeTemplateSteps(template?.steps ?? []);

  let index;
  let key;
  if (typeof stepKeyOrIndex === 'string') {
    key = stepKeyOrIndex.trim();
    index = steps.findIndex((step) => step.key === key);
    if (index < 0) {
      throw new Error(`Unknown loop step key: "${key}"`);
    }
  } else {
    const rawIndex = Number(stepKeyOrIndex);
    if (!Number.isInteger(rawIndex)) {
      throw new Error('Loop step index must be an integer');
    }
    index = Math.max(0, Math.min(rawIndex, Math.max(0, steps.length - 1)));
    key = steps[index]?.key ?? null;
  }

  return updateGoalLoopState(
    db,
    goalId,
    {
      currentStep: index,
      state: { ...(loop.state ?? {}), stepKey: key },
    },
    now,
  );
}
