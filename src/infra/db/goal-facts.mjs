/**
 * SQLite persistence for goal facts learned from `<goal-signal>` blocks.
 * Facts are stored per job: `facts[jobName]` maps a job name to its facts object.
 */

const GOAL_FACT_COLS = 'goal_id, job_name, facts_json, updated_at';

function requireGoalId(goalId) {
  const num = typeof goalId === 'number' ? goalId : Number(goalId);
  if (!Number.isInteger(num)) {
    throw new Error('Goal facts goalId must be an integer');
  }
  return num;
}

function requireJobName(jobName) {
  if (typeof jobName !== 'string' || !jobName.trim()) {
    throw new Error('Goal facts jobName is required');
  }
  return jobName.trim();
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

/**
 * Ensure the `goal_facts` table exists without touching `PRAGMA user_version`.
 * Idempotent.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureGoalFactsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS goal_facts (
      goal_id INTEGER NOT NULL,
      job_name TEXT NOT NULL,
      facts_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (goal_id, job_name)
    );
  `);
}

/**
 * Store (upsert) the facts object reported by one job. Returns the stored row shape.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string} jobName
 * @param {unknown} facts
 * @param {string} [now]
 * @returns {{ jobName: string, facts: Record<string, unknown>, updatedAt: string }}
 */
export function setGoalFacts(db, goalId, jobName, facts, now = new Date().toISOString()) {
  ensureGoalFactsSchema(db);
  const cleanGoalId = requireGoalId(goalId);
  const cleanJobName = requireJobName(jobName);
  const cleanFacts = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};

  db.prepare(
    `INSERT INTO goal_facts (goal_id, job_name, facts_json, updated_at)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(goal_id, job_name) DO UPDATE SET
       facts_json = excluded.facts_json,
       updated_at = excluded.updated_at`,
  ).run(cleanGoalId, cleanJobName, JSON.stringify(cleanFacts), now);

  return { jobName: cleanJobName, facts: cleanFacts, updatedAt: now };
}

/**
 * The facts object stored under one job name, or `{}` when none.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {string} jobName
 * @returns {Record<string, unknown>}
 */
export function getGoalFacts(db, goalId, jobName) {
  ensureGoalFactsSchema(db);
  const row = db
    .prepare(`SELECT ${GOAL_FACT_COLS} FROM goal_facts WHERE goal_id = ?1 AND job_name = ?2`)
    .get(requireGoalId(goalId), requireJobName(jobName));
  return row ? parseJsonObject(row.facts_json) : {};
}

/**
 * All facts for a goal, keyed by job name (`facts[jobName]`).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @returns {Record<string, Record<string, unknown>>}
 */
export function listGoalFacts(db, goalId) {
  ensureGoalFactsSchema(db);
  const rows = db
    .prepare(`SELECT ${GOAL_FACT_COLS} FROM goal_facts WHERE goal_id = ?1 ORDER BY job_name`)
    .all(requireGoalId(goalId));

  const facts = {};
  for (const row of rows) {
    facts[row.job_name] = parseJsonObject(row.facts_json);
  }
  return facts;
}
