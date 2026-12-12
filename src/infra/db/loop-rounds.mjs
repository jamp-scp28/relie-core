/**
 * Per-goal loop review-cycle round persistence: one row per completed round.
 */

const LOOP_ROUNDS_COLS = 'id, goal_id, cycle_id, round, step_key, outcome_json, created_at';

function requireGoalId(goalId) {
  if (goalId === null || goalId === undefined || goalId === '') {
    throw new Error('Loop round goalId is required');
  }
  const num = typeof goalId === 'number' ? goalId : Number(goalId);
  if (!Number.isInteger(num)) {
    throw new Error('Loop round goalId must be an integer');
  }
  return num;
}

function requireCycleId(cycleId) {
  if (typeof cycleId !== 'string') {
    throw new Error('Loop round cycleId is required');
  }
  const trimmed = cycleId.trim();
  if (!trimmed) {
    throw new Error('Loop round cycleId is required');
  }
  return trimmed;
}

function requireRound(round) {
  const num = typeof round === 'number' ? round : Number(round);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error('Loop round must be a positive integer');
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

function roundFromRow(row) {
  const outcome = parseJsonObject(row.outcome_json);
  const hasOutcome = Object.keys(outcome).length > 0;
  return {
    id: Number(row.id),
    goalId: Number(row.goal_id),
    cycleId: row.cycle_id,
    round: Number(row.round),
    stepKey: row.step_key ?? '',
    outcome: hasOutcome
      ? {
          cycle: typeof outcome.cycle === 'string' ? outcome.cycle : null,
          findings: {
            important: Number(outcome.findings?.important ?? 0),
            new: Number(outcome.findings?.new ?? 0),
            nits: Number(outcome.findings?.nits ?? 0),
          },
          passed: outcome.passed === true,
          head: typeof outcome.head === 'string' ? outcome.head : null,
        }
      : null,
    createdAt: row.created_at,
  };
}

/**
 * Ensure the `loop_rounds` table exists without modifying `PRAGMA user_version`.
 * Idempotent: safe to call repeatedly on fresh or existing databases.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureLoopRoundsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_rounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id INTEGER NOT NULL,
      cycle_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      step_key TEXT NOT NULL DEFAULT '',
      outcome_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE (goal_id, cycle_id, round)
    );

    CREATE INDEX IF NOT EXISTS loop_rounds_goal
      ON loop_rounds(goal_id, cycle_id, round);
  `);
}

/**
 * Insert or replace one completed round row for `(goalId, cycleId, round)`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goalId: number | string,
 *   cycleId: string,
 *   round: number,
 *   stepKey?: string | null,
 *   outcome?: Record<string, unknown> | null,
 *   now?: string,
 * }} input
 */
export function recordLoopRound(db, { goalId, cycleId, round, stepKey = '', outcome = null, now = new Date().toISOString() }) {
  ensureLoopRoundsSchema(db);
  const cleanGoalId = requireGoalId(goalId);
  const cleanCycleId = requireCycleId(cycleId);
  const cleanRound = requireRound(round);
  const encodedOutcome = outcome && typeof outcome === 'object' && !Array.isArray(outcome)
    ? JSON.stringify(outcome)
    : '{}';

  const row = db
    .prepare(
      `INSERT INTO loop_rounds (
         goal_id, cycle_id, round, step_key, outcome_json, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(goal_id, cycle_id, round) DO UPDATE SET
         step_key = excluded.step_key,
         outcome_json = excluded.outcome_json,
         created_at = excluded.created_at
       RETURNING ${LOOP_ROUNDS_COLS}`,
    )
    .get(cleanGoalId, cleanCycleId, cleanRound, String(stepKey ?? ''), encodedOutcome, now);

  return roundFromRow(row);
}

/**
 * List all rounds for a goal (optionally one cycle), oldest round first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{ cycleId?: string }} [options]
 */
export function listLoopRounds(db, goalId, options = {}) {
  ensureLoopRoundsSchema(db);
  const cleanGoalId = requireGoalId(goalId);
  const { cycleId } = options ?? {};
  if (cycleId !== undefined && cycleId !== null) {
    const cleanCycleId = requireCycleId(cycleId);
    return db
      .prepare(
        `SELECT ${LOOP_ROUNDS_COLS}
         FROM loop_rounds
         WHERE goal_id = ?1 AND cycle_id = ?2
         ORDER BY round ASC, id ASC`,
      )
      .all(cleanGoalId, cleanCycleId)
      .map(roundFromRow);
  }
  return db
    .prepare(
      `SELECT ${LOOP_ROUNDS_COLS}
       FROM loop_rounds
       WHERE goal_id = ?1
       ORDER BY round ASC, id ASC`,
    )
    .all(cleanGoalId)
    .map(roundFromRow);
}

/**
 * The most recent round recorded for `(goalId, cycleId)`, or `null`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string} cycleId
 */
export function latestLoopRound(db, goalId, cycleId) {
  ensureLoopRoundsSchema(db);
  const cleanGoalId = requireGoalId(goalId);
  const cleanCycleId = requireCycleId(cycleId);
  const row = db
    .prepare(
      `SELECT ${LOOP_ROUNDS_COLS}
       FROM loop_rounds
       WHERE goal_id = ?1 AND cycle_id = ?2
       ORDER BY round DESC, id DESC
       LIMIT 1`,
    )
    .get(cleanGoalId, cleanCycleId);
  return row ? roundFromRow(row) : null;
}

/**
 * Number of completed rounds for a goal (optionally one cycle).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{ cycleId?: string }} [options]
 */
export function countLoopRounds(db, goalId, options = {}) {
  ensureLoopRoundsSchema(db);
  const cleanGoalId = requireGoalId(goalId);
  const { cycleId } = options ?? {};
  if (cycleId !== undefined && cycleId !== null) {
    const cleanCycleId = requireCycleId(cycleId);
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM loop_rounds WHERE goal_id = ?1 AND cycle_id = ?2')
      .get(cleanGoalId, cleanCycleId);
    return Number(row.n ?? 0);
  }
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM loop_rounds WHERE goal_id = ?1')
    .get(cleanGoalId);
  return Number(row.n ?? 0);
}

/**
 * Deletes every round row for a goal (used when its loop is detached or replaced).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 */
export function clearLoopRounds(db, goalId) {
  ensureLoopRoundsSchema(db);
  const cleanGoalId = requireGoalId(goalId);
  return Number(
    db.prepare('DELETE FROM loop_rounds WHERE goal_id = ?1').run(cleanGoalId).changes ?? 0,
  );
}
