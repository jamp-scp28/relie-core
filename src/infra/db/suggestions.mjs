/**
 * SQLite persistence for suggestion card outcome tracking (`brain_suggestion_outcomes`).
 *
 * Tracks whether a recommended choice on a review/question card was followed,
 * replaced by another choice, bypassed via chat (`answered_in_chat`, `redirect`,
 * `changed_mind`, `unclear`), and supports manual relabels that override the
 * rule-assigned outcome in listings and follow-rate statistics.
 *
 * Idempotent schema creation; preserves `PRAGMA user_version`.
 */

export const SUGGESTION_OUTCOMES = Object.freeze([
  'accepted',
  'other_choice',
  'answered_in_chat',
  'redirect',
  'changed_mind',
  'unclear',
]);

export const FOLLOWED_SUGGESTION_OUTCOMES = new Set(['accepted', 'answered_in_chat']);
export const NEUTRAL_SUGGESTION_OUTCOMES = new Set(['changed_mind', 'unclear']);

const VALID_OUTCOMES = new Set(SUGGESTION_OUTCOMES);

const OUTCOME_COLUMNS =
  'id, session_id, goal_id, turn_id, artifact_id, rev, outcome, option, ' +
  'followed_recommended, reasons_json, relabel, created_at';

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Suggestion outcome ${label} is required`);
  }
  return value.trim();
}

function normalizeOptionalString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalInt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) {
    throw new Error(`Suggestion outcome ${label} must be an integer`);
  }
  return num;
}

function requirePositiveInt(value, label) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Suggestion outcome ${label} must be a positive integer`);
  }
  return num;
}

function normalizeTurnId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error('Suggestion outcome turnId must be a non-negative integer or string');
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isSafeInteger(num)) return num;
    }
    return trimmed;
  }
  throw new Error('Suggestion outcome turnId must be a non-negative integer or string');
}

function normalizeOutcome(raw, label = 'outcome') {
  const normalized = normalizeOptionalString(typeof raw === 'string' ? raw : String(raw ?? ''))?.toLowerCase();
  if (!normalized || !VALID_OUTCOMES.has(normalized)) {
    throw new Error(
      `Invalid suggestion ${label} "${raw}": expected one of ${SUGGESTION_OUTCOMES.join(', ')}`,
    );
  }
  return normalized;
}

function normalizeRelabel(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  return normalizeOutcome(raw, 'relabel');
}

function deriveFollowedRecommended(outcome, explicit) {
  if (explicit === null) return null;
  if (explicit !== undefined) {
    return explicit ? 1 : 0;
  }
  if (FOLLOWED_SUGGESTION_OUTCOMES.has(outcome)) return 1;
  if (NEUTRAL_SUGGESTION_OUTCOMES.has(outcome)) return null;
  return 0;
}

function serializeReasons(reasons) {
  if (reasons === null || reasons === undefined) return '[]';
  if (typeof reasons === 'string') {
    const trimmed = reasons.trim();
    if (!trimmed) return '[]';
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      return JSON.stringify([trimmed]);
    }
  }
  if (Array.isArray(reasons) || typeof reasons === 'object') {
    return JSON.stringify(reasons);
  }
  return '[]';
}

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isMissingTableError(err) {
  return typeof err?.message === 'string' && err.message.includes('no such table');
}

function outcomeFromRow(row) {
  if (!row) return null;
  const relabel = row.relabel ?? null;
  return {
    id: Number(row.id),
    sessionId: row.session_id,
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    turnId: row.turn_id == null ? null : row.turn_id,
    artifactId: row.artifact_id,
    rev: Number(row.rev),
    outcome: row.outcome,
    option: row.option ?? null,
    followedRecommended:
      row.followed_recommended === null || row.followed_recommended === undefined
        ? null
        : Boolean(row.followed_recommended),
    reasons: parseJson(row.reasons_json, []),
    reasonsJson: row.reasons_json ?? '[]',
    relabel,
    effectiveOutcome: relabel ?? row.outcome,
    createdAt: row.created_at,
  };
}

function buildFilterClauses({ sessionId = null, goalId = null, artifactId = null, rev = null, outcome = null, since = null, until = null } = {}) {
  const clauses = [];
  const params = [];
  const pushParam = (v) => {
    params.push(v);
    return `?${params.length}`;
  };

  if (sessionId !== null && sessionId !== undefined && String(sessionId).trim()) {
    clauses.push(`session_id = ${pushParam(String(sessionId).trim())}`);
  }
  if (goalId !== null && goalId !== undefined && goalId !== '') {
    clauses.push(`goal_id = ${pushParam(normalizeOptionalInt(goalId, 'goalId'))}`);
  }
  if (artifactId !== null && artifactId !== undefined && String(artifactId).trim()) {
    clauses.push(`artifact_id = ${pushParam(String(artifactId).trim())}`);
  }
  if (rev !== null && rev !== undefined && rev !== '') {
    clauses.push(`rev = ${pushParam(requirePositiveInt(rev, 'rev'))}`);
  }
  if (outcome !== null && outcome !== undefined && String(outcome).trim()) {
    clauses.push(`COALESCE(relabel, outcome) = ${pushParam(normalizeOutcome(outcome))}`);
  }
  if (typeof since === 'string' && since.trim()) {
    clauses.push(`created_at >= ${pushParam(since.trim())}`);
  }
  if (typeof until === 'string' && until.trim()) {
    clauses.push(`created_at <= ${pushParam(until.trim())}`);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

/**
 * Ensure `brain_suggestion_outcomes` and its indexes exist without modifying `PRAGMA user_version`.
 * Idempotent.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureSuggestionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brain_suggestion_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      goal_id INTEGER,
      turn_id INTEGER,
      artifact_id TEXT NOT NULL,
      rev INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      option TEXT,
      followed_recommended INTEGER,
      reasons_json TEXT NOT NULL DEFAULT '[]',
      relabel TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (session_id, artifact_id, rev)
    );

    CREATE INDEX IF NOT EXISTS brain_suggestion_outcomes_goal
      ON brain_suggestion_outcomes(goal_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS brain_suggestion_outcomes_session
      ON brain_suggestion_outcomes(session_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS brain_suggestion_outcomes_created
      ON brain_suggestion_outcomes(created_at DESC, id DESC);
  `);
}

/**
 * Record a suggestion outcome idempotently per `(session_id, artifact_id, rev)`.
 * If a row already exists for that key, it is preserved unchanged (including any manual relabel)
 * and returned.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   sessionId: string,
 *   goalId?: number | string | null,
 *   turnId?: number | string | null,
 *   artifactId: string,
 *   rev: number | string,
 *   outcome: string,
 *   option?: string | null,
 *   followedRecommended?: boolean | number | null,
 *   reasons?: unknown,
 *   relabel?: string | null,
 *   now?: string,
 * }} input
 */
export function recordSuggestionOutcome(
  db,
  {
    sessionId,
    goalId = null,
    turnId = null,
    artifactId,
    rev,
    outcome,
    option = null,
    followedRecommended = undefined,
    reasons = [],
    relabel = null,
    now = new Date().toISOString(),
  },
) {
  ensureSuggestionSchema(db);
  const cleanSessionId = requireNonEmptyString(sessionId, 'sessionId');
  const cleanGoalId = normalizeOptionalInt(goalId, 'goalId');
  const cleanTurnId = normalizeTurnId(turnId);
  const cleanArtifactId = requireNonEmptyString(artifactId, 'artifactId');
  const cleanRev = requirePositiveInt(rev, 'rev');
  const cleanOutcome = normalizeOutcome(outcome);
  const cleanOption = normalizeOptionalString(option);
  const cleanFollowed = deriveFollowedRecommended(cleanOutcome, followedRecommended);
  const cleanReasonsJson = serializeReasons(reasons);
  const cleanRelabel = normalizeRelabel(relabel);

  db.prepare(
    `INSERT INTO brain_suggestion_outcomes (
       session_id, goal_id, turn_id, artifact_id, rev,
       outcome, option, followed_recommended, reasons_json, relabel, created_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
     ON CONFLICT(session_id, artifact_id, rev) DO NOTHING`,
  ).run(
    cleanSessionId,
    cleanGoalId,
    cleanTurnId,
    cleanArtifactId,
    cleanRev,
    cleanOutcome,
    cleanOption,
    cleanFollowed,
    cleanReasonsJson,
    cleanRelabel,
    now,
  );

  const row = db
    .prepare(
      `SELECT ${OUTCOME_COLUMNS}
       FROM brain_suggestion_outcomes
       WHERE session_id = ?1 AND artifact_id = ?2 AND rev = ?3`,
    )
    .get(cleanSessionId, cleanArtifactId, cleanRev);

  return outcomeFromRow(row);
}

/**
 * List recorded suggestion outcomes with optional filters, newest first.
 * `outcome` filters against the effective outcome (`COALESCE(relabel, outcome)`).
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   sessionId?: string | null,
 *   goalId?: number | string | null,
 *   artifactId?: string | null,
 *   rev?: number | string | null,
 *   outcome?: string | null,
 *   since?: string | null,
 *   until?: string | null,
 *   limit?: number,
 * }} [filters]
 */
export function listSuggestionOutcomes(db, filters = {}) {
  const { whereSql, params } = buildFilterClauses(filters);
  let limitSql = '';
  if (filters.limit !== undefined && filters.limit !== null) {
    const numLimit = Number(filters.limit);
    if (!Number.isInteger(numLimit) || numLimit < 0) {
      throw new Error('Suggestion outcome limit must be a non-negative integer');
    }
    params.push(numLimit);
    limitSql = ` LIMIT ?${params.length}`;
  }

  try {
    return db
      .prepare(
        `SELECT ${OUTCOME_COLUMNS}
         FROM brain_suggestion_outcomes
         ${whereSql}
         ORDER BY created_at DESC, id DESC${limitSql}`,
      )
      .all(...params)
      .map(outcomeFromRow);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Save or clear (`null` / `''`) a manual relabel for a suggestion outcome row.
 * Returns the updated record, or `null` if no row with that `id` exists.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {string | null} relabel
 */
export function relabelSuggestionOutcome(db, id, relabel) {
  ensureSuggestionSchema(db);
  const numId = normalizeOptionalInt(id, 'id');
  if (numId === null) {
    throw new Error('Suggestion outcome id is required');
  }
  const cleanRelabel = normalizeRelabel(relabel);
  const row = db
    .prepare(
      `UPDATE brain_suggestion_outcomes
       SET relabel = ?2
       WHERE id = ?1
       RETURNING ${OUTCOME_COLUMNS}`,
    )
    .get(numId, cleanRelabel);
  return row ? outcomeFromRow(row) : null;
}

/**
 * Compute follow-rate statistics using effective outcomes (`relabel ?? outcome`, so relabel wins).
 * Formula: `followRate = (accepted + answered_in_chat) / (shown - neutral)`, where
 * `neutral = changed_mind + unclear`. Returns `followRate: null` when `eligible === 0`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   sessionId?: string | null,
 *   goalId?: number | string | null,
 *   since?: string | null,
 *   until?: string | null,
 *   limit?: number,
 * }} [filters]
 */
export function suggestionStats(db, filters = {}) {
  const empty = {
    shown: 0,
    eligible: 0,
    followed: 0,
    neutral: 0,
    accepted: 0,
    otherChoice: 0,
    answeredInChat: 0,
    redirect: 0,
    changedMind: 0,
    unclear: 0,
    relabeled: 0,
    followRate: null,
    byOutcome: {
      accepted: 0,
      other_choice: 0,
      answered_in_chat: 0,
      redirect: 0,
      changed_mind: 0,
      unclear: 0,
    },
  };

  const { whereSql, params } = buildFilterClauses({
    sessionId: filters.sessionId,
    goalId: filters.goalId,
    since: filters.since,
    until: filters.until,
  });

  let limitSql = '';
  if (filters.limit !== undefined && filters.limit !== null) {
    const numLimit = Number(filters.limit);
    if (!Number.isInteger(numLimit) || numLimit < 0) {
      throw new Error('Suggestion outcome limit must be a non-negative integer');
    }
    params.push(numLimit);
    limitSql = ` LIMIT ?${params.length}`;
  }

  let rows;
  try {
    rows = db
      .prepare(
        `SELECT outcome, relabel
         FROM brain_suggestion_outcomes
         ${whereSql}
         ORDER BY created_at DESC, id DESC${limitSql}`,
      )
      .all(...params);
  } catch (err) {
    if (isMissingTableError(err)) return empty;
    throw err;
  }

  const byOutcome = { ...empty.byOutcome };
  let relabeled = 0;

  for (const row of rows) {
    if (row.relabel !== null && row.relabel !== undefined) {
      relabeled += 1;
    }
    const effective = row.relabel ?? row.outcome;
    if (effective in byOutcome) {
      byOutcome[effective] += 1;
    }
  }

  const shown = rows.length;
  const accepted = byOutcome.accepted;
  const otherChoice = byOutcome.other_choice;
  const answeredInChat = byOutcome.answered_in_chat;
  const redirect = byOutcome.redirect;
  const changedMind = byOutcome.changed_mind;
  const unclear = byOutcome.unclear;
  const followed = accepted + answeredInChat;
  const neutral = changedMind + unclear;
  const eligible = shown - neutral;
  const followRate = eligible > 0 ? followed / eligible : null;

  return {
    shown,
    eligible,
    followed,
    neutral,
    accepted,
    otherChoice,
    answeredInChat,
    redirect,
    changedMind,
    unclear,
    relabeled,
    followRate,
    byOutcome,
  };
}
