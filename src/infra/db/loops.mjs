/**
 * Loop templates and per-goal loop state persistence.
 */

const TEMPLATE_COLS =
  'id, name, description, steps_json, done_when, hard_stops_json, created_at, updated_at';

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

function templateFromRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description ?? '',
    steps: parseJsonArray(row.steps_json),
    doneWhen: row.done_when ?? '',
    hardStops: parseJsonArray(row.hard_stops_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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
 * Ensure `loop_templates` and `goal_loops` tables exist without modifying
 * `PRAGMA user_version` (keeping `user_version = 1`).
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
  `);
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
    now = new Date().toISOString(),
  },
) {
  const cleanName = requireNonEmpty(name, 'name');
  const encodedSteps = encodeJsonArray(steps, stepsJson);
  const encodedHardStops = encodeJsonArray(hardStops, hardStopsJson);

  const row = db
    .prepare(
      `INSERT INTO loop_templates (
         name, description, steps_json, done_when, hard_stops_json, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       RETURNING ${TEMPLATE_COLS}`,
    )
    .get(
      cleanName,
      String(description ?? ''),
      encodedSteps,
      String(doneWhen ?? ''),
      encodedHardStops,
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
  const isId =
    (typeof key === 'number' && Number.isInteger(key)) ||
    (typeof key === 'string' && /^-?\d+$/.test(key));
  const row = isId
    ? db.prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates WHERE id = ?1`).get(Number(key))
    : db
        .prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates WHERE name = ?1 COLLATE NOCASE`)
        .get(String(key));
  return row ? templateFromRow(row) : null;
}

/**
 * List all loop templates ordered by name (case-insensitive), then id.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function listLoopTemplates(db) {
  return db
    .prepare(`SELECT ${TEMPLATE_COLS} FROM loop_templates ORDER BY name COLLATE NOCASE ASC, id ASC`)
    .all()
    .map(templateFromRow);
}

/**
 * Partially update a loop template by id. Returns the updated template or `null` if not found.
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
 * }} [patch]
 * @param {string} [now]
 */
export function updateLoopTemplate(db, id, patch = {}, now = new Date().toISOString()) {
  const existing = getLoopTemplate(db, id);
  if (!existing) return null;

  const setClauses = ['updated_at = ?2'];
  const params = [Number(id), now];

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

  const row = db
    .prepare(
      `UPDATE loop_templates
       SET ${setClauses.join(', ')}
       WHERE id = ?1
       RETURNING ${TEMPLATE_COLS}`,
    )
    .get(...params);

  return row ? templateFromRow(row) : null;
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
 * Detach (delete) the loop from a goal. Returns `false` if no loop was attached.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} goalId
 * @returns {boolean}
 */
export function detachGoalLoop(db, goalId) {
  const info = db.prepare('DELETE FROM goal_loops WHERE goal_id = ?1').run(Number(goalId));
  return info.changes === 1;
}
