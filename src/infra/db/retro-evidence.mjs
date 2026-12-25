/**
 * Retrospective evidence gathering and digest persistence (`retro_digests`).
 *
 * Adds `retro_digests` via `ensureRetroEvidenceSchema(db)` without bumping
 * `PRAGMA user_version`, gathers goal execution evidence (events, progress,
 * batches/tasks/reviews, sessions with provenance, and possibly-related
 * goal-less sessions), and persists formatted/structured digests per retro.
 */

import { listBatches } from './batches.mjs';
import { getGoal } from './goals.mjs';
import { listLoopProgress } from './loop-progress.mjs';
import { getSessionOrigins, getTurnAuthors } from './provenance.mjs';
import { SESSION_COLS, getTurns, mapSession } from './sessions.mjs';
import { listSuggestionOutcomes } from './suggestions.mjs';

function tableExists(db, name) {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?1")
    .get(name);
  return Boolean(row?.ok);
}

function isMissingTableError(err) {
  return typeof err?.message === 'string' && err.message.includes('no such table');
}

function cleanOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeDir(dir) {
  if (typeof dir !== 'string') return '';
  return dir.trim().replace(/[\\/]+$/, '').toLowerCase();
}

function parseTimeMs(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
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

function digestFromRow(row) {
  return {
    id: Number(row.id),
    retroId: Number(row.retro_id),
    goalId: row.goal_id == null ? null : Number(row.goal_id),
    alreadyReviewed: Boolean(row.already_reviewed),
    digest: parseJsonObject(row.digest_json),
    digestText: row.digest_text ?? '',
    createdAt: row.created_at,
  };
}

/**
 * Ensure the `retro_digests` table and indexes exist without modifying `PRAGMA user_version`.
 * Idempotent.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureRetroEvidenceSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS retro_digests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      retro_id INTEGER NOT NULL,
      goal_id INTEGER,
      already_reviewed INTEGER NOT NULL DEFAULT 0,
      digest_json TEXT NOT NULL,
      digest_text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS retro_digests_retro
      ON retro_digests(retro_id, id);

    CREATE INDEX IF NOT EXISTS retro_digests_goal
      ON retro_digests(goal_id);
  `);
}

/**
 * Persist a single goal digest for a retro.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   retroId: number | string,
 *   goalId?: number | string | null,
 *   alreadyReviewed?: boolean,
 *   digest: Record<string, unknown>,
 *   digestText: string,
 *   now?: string,
 * }} input
 */
export function saveRetroDigest(
  db,
  {
    retroId,
    goalId = null,
    alreadyReviewed = false,
    digest,
    digestText,
    now = new Date().toISOString(),
  },
) {
  ensureRetroEvidenceSchema(db);
  const numRetroId = Number(retroId);
  if (!Number.isInteger(numRetroId)) {
    throw new Error('saveRetroDigest requires an integer retroId');
  }
  const numGoalId =
    goalId === null || goalId === undefined || goalId === '' ? null : Number(goalId);
  if (numGoalId !== null && !Number.isInteger(numGoalId)) {
    throw new Error('saveRetroDigest goalId must be an integer');
  }

  const row = db
    .prepare(
      `INSERT INTO retro_digests (
         retro_id, goal_id, already_reviewed, digest_json, digest_text, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       RETURNING id, retro_id, goal_id, already_reviewed, digest_json, digest_text, created_at`,
    )
    .get(
      numRetroId,
      numGoalId,
      alreadyReviewed ? 1 : 0,
      JSON.stringify(digest ?? {}),
      String(digestText ?? ''),
      now,
    );

  return digestFromRow(row);
}

/**
 * Persist an array of digests for a retro.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} retroId
 * @param {Array<{
 *   goalId?: number | null,
 *   alreadyReviewed?: boolean,
 *   digest: Record<string, unknown>,
 *   digestText: string,
 * }>} items
 * @param {{ now?: string }} [options]
 */
export function saveRetroDigests(db, retroId, items = [], { now = new Date().toISOString() } = {}) {
  const saved = [];
  for (const item of items) {
    if (!item) continue;
    saved.push(
      saveRetroDigest(db, {
        retroId,
        goalId: item.goalId ?? item.digest?.goal?.id ?? null,
        alreadyReviewed: Boolean(item.alreadyReviewed),
        digest: item.digest,
        digestText: item.digestText,
        now,
      }),
    );
  }
  return saved;
}

/**
 * List all stored digests for a retro, in insertion order.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} retroId
 */
export function listRetroDigests(db, retroId) {
  const numRetroId = Number(retroId);
  if (!Number.isInteger(numRetroId)) return [];
  try {
    const rows = db
      .prepare(
        `SELECT id, retro_id, goal_id, already_reviewed, digest_json, digest_text, created_at
         FROM retro_digests
         WHERE retro_id = ?1
         ORDER BY id ASC`,
      )
      .all(numRetroId);
    return rows.map(digestFromRow);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Find goal-less sessions (`goal_id IS NULL`) that share the goal's project or
 * session directories and overlap the goal's active time window, tagged as
 * `"possibly related"`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   goal: Record<string, unknown> | null,
 *   goalSessions?: Array<Record<string, unknown>>,
 *   events?: Array<Record<string, unknown>>,
 *   until?: string | null,
 *   limit?: number,
 * }} params
 */
export function findRelatedSessions(
  db,
  { goal, goalSessions = [], events = [], until = null, limit = 25 } = {},
) {
  if (!db || !goal) return [];

  const goalProject = cleanOptional(goal.project);
  const goalDirs = new Set();
  const excludedIds = new Set();

  for (const s of goalSessions) {
    if (s?.id) excludedIds.add(s.id);
    if (Array.isArray(s?.dirs)) {
      for (const d of s.dirs) {
        const norm = normalizeDir(d);
        if (norm) goalDirs.add(norm);
      }
    }
  }

  if (!goalProject && goalDirs.size === 0) {
    return [];
  }

  const startTimes = [];
  const endTimes = [];
  const pushStart = (ts) => {
    const ms = parseTimeMs(ts);
    if (ms !== null) startTimes.push(ms);
  };
  const pushEnd = (ts) => {
    const ms = parseTimeMs(ts);
    if (ms !== null) endTimes.push(ms);
  };

  pushStart(goal.createdAt);
  pushEnd(goal.closedAt);
  for (const s of goalSessions) {
    pushStart(s?.createdAt);
    pushEnd(s?.updatedAt ?? s?.createdAt);
  }
  for (const e of events) {
    pushStart(e?.at);
    pushEnd(e?.at);
  }

  const windowStartMs = startTimes.length > 0 ? Math.min(...startTimes) : null;
  const windowEndMs = goal.closedAt
    ? parseTimeMs(goal.closedAt)
    : until
      ? parseTimeMs(until)
      : endTimes.length > 0
        ? Math.max(...endTimes)
        : null;

  const candidateRows = db
    .prepare(
      `SELECT ${SESSION_COLS}
       FROM sessions s
       WHERE s.goal_id IS NULL
       ORDER BY s.updated_at DESC, s.created_at DESC`,
    )
    .all();

  const candidates = candidateRows.map(mapSession).filter((s) => s && !excludedIds.has(s.id));
  if (candidates.length === 0) return [];

  const origins = getSessionOrigins(
    db,
    candidates.map((s) => s.id),
  );

  const matched = [];
  for (const s of candidates) {
    if (origins.get(s.id)?.origin === 'retro') continue;

    const sameProject =
      Boolean(goalProject) &&
      Boolean(s.project) &&
      s.project.trim().toLowerCase() === goalProject.toLowerCase();

    let sameDirs = false;
    if (goalDirs.size > 0 && Array.isArray(s.dirs)) {
      sameDirs = s.dirs.some((d) => {
        const norm = normalizeDir(d);
        return norm && goalDirs.has(norm);
      });
    }

    if (!sameProject && !sameDirs) continue;

    const sessStartMs = parseTimeMs(s.createdAt) ?? parseTimeMs(s.updatedAt);
    const sessEndMs = parseTimeMs(s.updatedAt) ?? parseTimeMs(s.createdAt);

    if (windowStartMs !== null && sessEndMs !== null && sessEndMs < windowStartMs) {
      continue;
    }
    if (windowEndMs !== null && sessStartMs !== null && sessStartMs > windowEndMs) {
      continue;
    }

    const reasons = [];
    if (sameProject) reasons.push('same project');
    if (sameDirs) reasons.push('same dirs');
    reasons.push('same time');

    matched.push({
      id: s.id,
      kind: 'session',
      title: s.title,
      status: s.status,
      relation: `possibly related (${reasons.join(', ')})`,
    });

    if (matched.length >= limit) break;
  }

  return matched;
}

function loadGoalEvents(db, goalId) {
  return db
    .prepare(
      `SELECT id, at, kind, session_id, data
       FROM goal_events
       WHERE goal_id = ?1
       ORDER BY id ASC`,
    )
    .all(goalId)
    .map((r) => ({
      id: r.id,
      at: r.at,
      kind: r.kind,
      sessionId: r.session_id ?? null,
      data: r.data ?? '',
    }));
}

function loadGoalStandaloneTasks(db, goalId) {
  if (!tableExists(db, 'tasks')) return [];
  return db
    .prepare(
      `SELECT id, title, done_at, session_id
       FROM tasks
       WHERE goal_id = ?1 AND archived = 0
       ORDER BY id ASC`,
    )
    .all(goalId)
    .map((r) => ({
      id: `task-${r.id}`,
      title: r.title,
      status: r.done_at ? 'done' : 'open',
      sessionId: r.session_id ?? null,
      doneAt: r.done_at ?? null,
    }));
}

function loadGoalSessionsWithProvenance(db, goalId, coordinatorSessionId = null) {
  const rows = db
    .prepare(
      `SELECT ${SESSION_COLS}
       FROM sessions s
       WHERE s.goal_id = ?1
       ORDER BY s.updated_at DESC, s.created_at DESC, s.id DESC`,
    )
    .all(goalId);

  const sessions = rows.map(mapSession).filter(Boolean);
  const seen = new Set(sessions.map((s) => s.id));
  const coordId = cleanOptional(coordinatorSessionId);
  if (coordId && !seen.has(coordId)) {
    const coordRow = db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE id = ?1`).get(coordId);
    const coord = mapSession(coordRow);
    if (coord) sessions.push(coord);
  }

  if (sessions.length === 0) return [];

  const origins = getSessionOrigins(
    db,
    sessions.map((s) => s.id),
  );

  const turnsBySession = new Map();
  const allTurnIds = [];
  for (const s of sessions) {
    const turns = getTurns(db, s.id);
    turnsBySession.set(s.id, turns);
    for (const t of turns) {
      if (t.id != null) allTurnIds.push(t.id);
    }
  }

  const turnAuthors = getTurnAuthors(db, allTurnIds);

  return sessions.map((s) => {
    const originInfo = origins.get(s.id);
    const turns = (turnsBySession.get(s.id) ?? []).map((t) => ({
      id: t.id,
      role: t.role,
      author: turnAuthors.get(Number(t.id)) ?? null,
      text: t.text,
      createdAt: t.createdAt,
    }));
    return {
      ...s,
      origin: originInfo?.origin ?? 'unknown',
      turns,
    };
  });
}

function formatSuggestionRedirectEvent(row) {
  const parts = [`suggestion redirect (${row.artifactId} r${row.rev})`];
  if (row.option) parts.push(`option: ${row.option}`);
  if (Array.isArray(row.reasons) && row.reasons.length > 0) {
    parts.push(`reasons: ${row.reasons.join(', ')}`);
  }
  return parts.join(' — ');
}

function loadSuggestionRedirectEvents(db, goalId, until = null) {
  const untilMs = parseTimeMs(until);
  return listSuggestionOutcomes(db, { goalId, outcome: 'redirect' })
    .filter((row) => {
      if (untilMs === null) return true;
      const rowMs = parseTimeMs(row.createdAt);
      return rowMs === null || rowMs <= untilMs;
    })
    .reverse()
    .map((row) => ({
      id: `suggestion_redirect:${row.id}`,
      at: row.createdAt,
      kind: 'suggestion_redirect',
      sessionId: row.sessionId ?? null,
      data: formatSuggestionRedirectEvent(row),
    }));
}

/**
 * Load all execution evidence for a goal to feed `buildGoalDigest`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{
 *   includeRelated?: boolean,
 *   coordinatorSessionId?: string | null,
 *   until?: string | null,
 *   countSuggestionRedirects?: boolean,
 * }} [options]
 */
export function loadGoalEvidence(
  db,
  goalId,
  {
    includeRelated = true,
    coordinatorSessionId = null,
    until = null,
    countSuggestionRedirects = true,
  } = {},
) {
  if (!db) throw new Error('loadGoalEvidence requires a database handle');
  const goal = getGoal(db, goalId);
  if (!goal) return null;

  let resolvedCoordId = cleanOptional(coordinatorSessionId);
  if (!resolvedCoordId && tableExists(db, 'goal_loops')) {
    const row = db
      .prepare('SELECT coordinator_session_id FROM goal_loops WHERE goal_id = ?1')
      .get(goal.id);
    resolvedCoordId = cleanOptional(row?.coordinator_session_id);
  }

  const baseEvents = loadGoalEvents(db, goal.id);
  const redirectEvents = countSuggestionRedirects
    ? loadSuggestionRedirectEvents(db, goal.id, until)
    : [];
  const events = redirectEvents.length > 0 ? [...baseEvents, ...redirectEvents] : baseEvents;
  const progress = tableExists(db, 'loop_progress') ? listLoopProgress(db, goal.id) : [];
  const batches = tableExists(db, 'batches') ? listBatches(db, goal.id) : [];
  const tasks = loadGoalStandaloneTasks(db, goal.id);
  const sessions = loadGoalSessionsWithProvenance(db, goal.id, resolvedCoordId);
  const related = includeRelated
    ? {
        sessions: findRelatedSessions(db, {
          goal,
          goalSessions: sessions,
          events,
          until,
        }),
      }
    : { sessions: [] };

  return {
    goal,
    events,
    progress,
    batches,
    tasks,
    reviews: [],
    sessions,
    related,
  };
}
