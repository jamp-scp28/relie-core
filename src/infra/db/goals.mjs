/**
 * SQLite persistence for goals and goal_events.
 * Ported from relie/server/src/infra/db/goals.rs.
 */
import { canAutoTransition, canReopen, canTransition, isClosed } from '../../domain/goals.mjs';

function oneLine(s) {
  const collapsed = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  return Array.from(collapsed).slice(0, 240).join('');
}

const ensuredRulesDbs = new WeakSet();

/** Longest goal note kept (notes keep their line breaks). */
export const MAX_GOAL_NOTE_CHARS = 2000;
/** Longest goal context ("References & Release") kept. */
export const MAX_GOAL_CONTEXT_CHARS = 8000;

/**
 * Ensures `goals.rules` and `goals.context` exist on older databases without touching
 * `user_version`. (Named for the first column it added; it now covers both.)
 */
export function ensureGoalRulesColumn(db) {
  if (!db || ensuredRulesDbs.has(db)) return { hasRules: true, hasContext: true };
  const cols = db.prepare('PRAGMA table_info(goals)').all();
  let hasRules = cols.some((c) => c.name === 'rules');
  let hasContext = cols.some((c) => c.name === 'context');
  if (!hasRules) {
    try {
      db.exec("ALTER TABLE goals ADD COLUMN rules TEXT NOT NULL DEFAULT ''");
      hasRules = true;
    } catch (err) {
      if (!/readonly/i.test(String(err?.message ?? ''))) throw err;
    }
  }
  if (!hasContext) {
    try {
      db.exec("ALTER TABLE goals ADD COLUMN context TEXT NOT NULL DEFAULT ''");
      hasContext = true;
    } catch (err) {
      if (!/readonly/i.test(String(err?.message ?? ''))) throw err;
    }
  }
  if (hasRules && hasContext) {
    ensuredRulesDbs.add(db);
  }
  return { hasRules, hasContext };
}

/** Filters goal_events to user-added context notes (excluding internal autopilot log notes). */
export function filterUserGoalNotes(events) {
  return (Array.isArray(events) ? events : []).filter(
    (e) => e?.kind === 'note' && typeof e.data === 'string' && e.data.trim() !== '' && !/^autopilot (started|paused):/i.test(e.data),
  );
}

function mapGoalRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    project: row.project,
    kind: row.kind,
    title: row.title,
    doneWhen: row.done_when,
    nonGoals: row.non_goals,
    rules: row.rules ?? '',
    context: row.context ?? '',
    status: row.status,
    maxOpen: row.max_open,
    maxDepth: row.max_depth,
    reopenCount: row.reopen_count,
    createdAt: row.created_at,
    closedAt: row.closed_at,
    autopilot: Boolean(row.autopilot),
  };
}

/** Creates an open goal and records a `created` event. Returns the new goal id. */
export function addGoal(
  db,
  { project = null, title, doneWhen = '', nonGoals = '', rules = '', now = new Date().toISOString() },
) {
  ensureGoalRulesColumn(db);
  const info = db
    .prepare(
      `INSERT INTO goals (project, kind, title, done_when, non_goals, rules, status, created_at)
       VALUES (?, 'goal', ?, ?, ?, ?, 'open', ?)`,
    )
    .run(
      project ?? null,
      String(title).trim(),
      String(doneWhen).trim(),
      String(nonGoals).trim(),
      String(rules).trim(),
      now,
    );
  const id = Number(info.lastInsertRowid);
  addEvent(db, { goal: id, kind: 'created', session: null, data: `title: ${oneLine(title)}`, now });
  return id;
}

/** Fetches a single goal by id, or `null` if not found. */
export function getGoal(db, id) {
  const { hasRules, hasContext } = ensureGoalRulesColumn(db);
  const rulesExpr = hasRules ? 'rules' : "'' AS rules";
  const contextExpr = hasContext ? 'context' : "'' AS context";
  const row = db
    .prepare(
      `SELECT id, project, kind, title, done_when, non_goals, ${rulesExpr}, ${contextExpr}, status, max_open, max_depth,
              reopen_count, created_at, closed_at, autopilot
       FROM goals WHERE id = ?`,
    )
    .get(id);
  return mapGoalRow(row);
}

/**
 * Active goals and groups with progress counts. Limit closed goals to the latest 20
 * for snapshots unless the caller explicitly requests the full history.
 */
export function listGoals(db, { all = false } = {}) {
  const { hasRules, hasContext } = ensureGoalRulesColumn(db);
  const rulesExpr = hasRules ? 'g.rules' : "'' AS rules";
  const contextExpr = hasContext ? 'g.context' : "'' AS context";
  const rows = db
    .prepare(
      `SELECT g.id, g.project, g.title, g.done_when, g.non_goals, ${rulesExpr}, ${contextExpr}, g.status, g.max_open, g.max_depth,
              g.created_at, g.closed_at,
              (SELECT COUNT(*) FROM sessions s WHERE s.goal_id = g.id) AS sessions,
              (SELECT COALESCE(MAX(s.depth), 0) FROM sessions s WHERE s.goal_id = g.id) AS depth,
              (SELECT COUNT(*) FROM proposals p WHERE p.goal_id = g.id) AS openProposals,
              (SELECT COUNT(*) FROM sessions s WHERE s.goal_id = g.id AND s.status = 'running') AS liveSessions,
              g.kind, g.autopilot, g.reopen_count,
              (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.done_at IS NULL) AS tasks,
              (SELECT COUNT(*) FROM parked k WHERE k.goal_id = g.id) AS parked,
              (SELECT MAX(e.at) FROM goal_events e WHERE e.goal_id = g.id) AS lastEventAt,
              MAX(
                COALESCE((SELECT MAX(e.at) FROM goal_events e WHERE e.goal_id = g.id), ''),
                COALESCE((SELECT MAX(s.updated_at) FROM sessions s WHERE s.goal_id = g.id), ''),
                COALESCE(g.created_at, '')
              ) AS lastActiveAt,
              (SELECT COUNT(*) FROM proposals p WHERE p.goal_id = g.id AND p.kind = 'gate') AS gates,
              t.short AS shortTitle
       FROM goals g
       LEFT JOIN titles t ON t.kind = 'goal' AND t.ref_id = CAST(g.id AS TEXT)
       WHERE g.status NOT IN ('done', 'dropped')
          OR (g.kind = 'goal' AND g.id IN (
              SELECT id FROM goals WHERE kind = 'goal' AND status IN ('done', 'dropped')
              ORDER BY closed_at DESC LIMIT ?
          ))
       ORDER BY g.status IN ('done', 'dropped'), g.kind = 'group', lastActiveAt DESC, g.id DESC`,
    )
    .all(all ? -1 : 20);

  return rows.map((r) => ({
    id: r.id,
    project: r.project,
    title: r.title,
    doneWhen: r.done_when,
    nonGoals: r.non_goals,
    rules: r.rules ?? '',
    context: r.context ?? '',
    status: r.status,
    maxOpen: r.max_open,
    maxDepth: r.max_depth,
    createdAt: r.created_at,
    closedAt: r.closed_at,
    sessions: r.sessions,
    depth: r.depth,
    openProposals: r.openProposals,
    liveSessions: r.liveSessions,
    kind: r.kind,
    autopilot: Boolean(r.autopilot),
    reopenCount: r.reopen_count,
    tasks: r.tasks,
    parked: r.parked,
    lastEventAt: r.lastEventAt,
    lastActiveAt: r.lastActiveAt,
    gates: r.gates,
    shortTitle: r.shortTitle,
  }));
}

/** Edits a goal's text, rules, cap, or autopilot; omitted/`undefined` fields are left unchanged. */
export function updateGoal(db, id, fields = {}) {
  ensureGoalRulesColumn(db);
  const {
    title = null,
    doneWhen = null,
    nonGoals = null,
    rules = null,
    context = null,
    maxOpen = null,
    autopilot = null,
  } = fields;
  const info = db
    .prepare(
      `UPDATE goals
       SET title = COALESCE(?, title),
           done_when = COALESCE(?, done_when),
           non_goals = COALESCE(?, non_goals),
           rules = COALESCE(?, rules),
           context = COALESCE(?, context),
           max_open = COALESCE(?, max_open),
           autopilot = COALESCE(?, autopilot)
       WHERE id = ?`,
    )
    .run(
      title ?? null,
      doneWhen ?? null,
      nonGoals ?? null,
      rules ?? null,
      context == null ? null : String(context).trim().slice(0, MAX_GOAL_CONTEXT_CHARS),
      maxOpen ?? null,
      autopilot == null ? null : (autopilot ? 1 : 0),
      id,
    );
  return info.changes === 1;
}

/** Appends one event to a goal's log. `data` is collapsed to one line (max 240 chars). */
export function addEvent(
  db,
  { goal, kind, session = null, data = '', now = new Date().toISOString() },
) {
  db.prepare(
    `INSERT INTO goal_events (goal_id, at, kind, session_id, data) VALUES (?, ?, ?, ?, ?)`,
  ).run(goal, now, kind, session ?? null, oneLine(data));
}

function cleanNoteText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, MAX_GOAL_NOTE_CHARS);
}

/**
 * Appends a `note` event to a goal's log. Unlike other events a note keeps its line breaks and
 * up to `MAX_GOAL_NOTE_CHARS` characters (release notes, link lists). Returns the event id.
 */
export function addNote(db, goal, text, now = new Date().toISOString()) {
  const info = db
    .prepare(`INSERT INTO goal_events (goal_id, at, kind, session_id, data) VALUES (?, ?, 'note', NULL, ?)`)
    .run(goal, now, cleanNoteText(text));
  return Number(info.lastInsertRowid);
}

/** Rewrites one of a goal's notes. Returns false when the goal has no such note. */
export function updateGoalNote(db, goal, noteId, text) {
  const clean = cleanNoteText(text);
  if (!clean) return false;
  const info = db
    .prepare(`UPDATE goal_events SET data = ? WHERE id = ? AND goal_id = ? AND kind = 'note'`)
    .run(clean, Number(noteId), Number(goal));
  return info.changes === 1;
}

/** Deletes one of a goal's notes. Returns false when the goal has no such note. */
export function deleteGoalNote(db, goal, noteId) {
  const info = db
    .prepare(`DELETE FROM goal_events WHERE id = ? AND goal_id = ? AND kind = 'note'`)
    .run(Number(noteId), Number(goal));
  return info.changes === 1;
}

/**
 * The goal's newest user notes (newest first), skipping autopilot log lines.
 * Reads notes directly, so busy goals with many status/session events never crowd them out.
 */
export function recentUserNotes(db, goal, limit = 10) {
  return db
    .prepare(`SELECT id, at, data FROM goal_events WHERE goal_id = ? AND kind = 'note' ORDER BY id DESC LIMIT ?`)
    .all(goal, Math.max(1, limit) * 2)
    .map((r) => ({ id: r.id, at: r.at, kind: 'note', data: r.data }))
    .filter((e) => filterUserGoalNotes([e]).length === 1)
    .slice(0, limit);
}

/** A goal's `note` events, newest first, at most `limit`, plus how many there are in all. */
export function goalNotes(db, goal, limit = 5) {
  const total = Number(
    db.prepare(`SELECT COUNT(*) AS n FROM goal_events WHERE goal_id = ? AND kind = 'note'`).get(goal)?.n ?? 0,
  );
  const notes = db
    .prepare(
      `SELECT id, at, session_id, data FROM goal_events
       WHERE goal_id = ? AND kind = 'note'
       ORDER BY id DESC LIMIT ?`,
    )
    .all(goal, limit)
    .map((r) => ({ id: r.id, at: r.at, session: r.session_id, text: r.data }));
  return { notes, total };
}

/** A goal's newest events (newest first), at most `limit`, optionally at or after `since`. */
export function goalEvents(db, goal, { since = null, limit = 50 } = {}) {
  const rows = db
    .prepare(
      `SELECT id, at, kind, session_id, data FROM goal_events
       WHERE goal_id = ? AND (? IS NULL OR at >= ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all(goal, since ?? null, since ?? null, limit);
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    kind: r.kind,
    session: r.session_id,
    data: r.data,
  }));
}

/** The `lesson` events of a project's goals, newest first. */
export function lessons(db, project = null, limit = 20) {
  const rows = db
    .prepare(
      `SELECT e.data FROM goal_events e
       JOIN goals g ON g.id = e.goal_id
       WHERE e.kind = 'lesson' AND (g.project IS ? OR g.project = ? COLLATE NOCASE)
       ORDER BY e.id DESC LIMIT ?`,
    )
    .all(project ?? null, project ?? null, limit);
  return rows.map((r) => r.data);
}

/**
 * Moves a goal to `to` and logs a `status` event (`from: <from> to: <to>`).
 * Returns whether the status changed.
 */
export function setGoalStatus(
  db,
  id,
  to,
  { session = null, reason = '', now = new Date().toISOString() } = {},
) {
  const g = getGoal(db, id);
  if (!g || !canTransition(g, to)) return false;

  const closedAt = isClosed(to) ? now : null;
  db.prepare(`UPDATE goals SET status = ?, closed_at = ? WHERE id = ?`).run(to, closedAt, id);

  const trimmed = String(reason ?? '').trim();
  const why = trimmed ? ` reason: ${trimmed}` : '';
  addEvent(db, {
    goal: id,
    kind: 'status',
    session,
    data: `from: ${g.status} to: ${to}${why}`,
    now,
  });
  return true;
}

/** Automatic status transition respecting `blocked` and closed guards. */
export function autoStatus(
  db,
  id,
  to,
  { session = null, now = new Date().toISOString() } = {},
) {
  const g = getGoal(db, id);
  if (!g || !canAutoTransition(g, to)) return false;
  return setGoalStatus(db, id, to, { session, now });
}

/**
 * Closes a goal (`done` | `dropped`): clears its open proposals, closes its open sessions,
 * and releases all file claims under it.
 */
export function closeGoal(db, id, status = 'done', now = new Date().toISOString()) {
  if (!isClosed(status)) return false;
  setGoalStatus(db, id, status, { now });
  db.prepare(`DELETE FROM proposals WHERE goal_id = ?`).run(id);

  const openSessions = db
    .prepare(`SELECT id FROM sessions WHERE goal_id = ? AND status != 'closed'`)
    .all(id);
  const closeSess = db.prepare(`UPDATE sessions SET status = 'closed', updated_at = ? WHERE id = ?`);
  const delClaims = db.prepare(`DELETE FROM claims WHERE session_id = ?`);
  for (const s of openSessions) {
    closeSess.run(now, s.id);
    delClaims.run(s.id);
  }

  const claimSessions = db
    .prepare(
      `SELECT DISTINCT cl.session_id FROM claims cl
       JOIN sessions s ON s.id = cl.session_id
       WHERE s.goal_id = ?`,
    )
    .all(id);
  for (const row of claimSessions) {
    delClaims.run(row.session_id);
  }

  const after = getGoal(db, id);
  return Boolean(after && after.status === status);
}

/**
 * Reopens a goal: increments `reopen_count`, logs a `reopen` event with the reason,
 * and sets status to `reopened`.
 */
export function reopenGoal(db, id, reasonOrOpts = {}, maybeOpts = {}) {
  const opts =
    typeof reasonOrOpts === 'string'
      ? { reason: reasonOrOpts, ...maybeOpts }
      : (reasonOrOpts ?? {});
  const {
    reason = '',
    session = null,
    now = new Date().toISOString(),
  } = opts;

  const g = getGoal(db, id);
  if (!g || !canReopen(g)) return false;

  db.prepare(`UPDATE goals SET reopen_count = reopen_count + 1 WHERE id = ?`).run(id);
  const trimmed = String(reason ?? '').trim();
  const displayReason = trimmed || '(no reason given)';
  addEvent(db, { goal: id, kind: 'reopen', session, data: `reason: ${displayReason}`, now });
  setGoalStatus(db, id, 'reopened', { session, now });
  return true;
}

/** Lists active file claims held by non-closed sessions under a goal, newest first. */
export function listGoalClaims(db, goalId) {
  const rows = db
    .prepare(
      `SELECT cl.session_id, cl.repo, cl.path, cl.at
       FROM claims cl
       JOIN sessions s ON s.id = cl.session_id
       WHERE s.goal_id = ? AND s.status != 'closed'
       ORDER BY cl.at DESC, cl.repo, cl.path`,
    )
    .all(goalId);
  return rows.map((r) => ({
    session: r.session_id,
    repo: r.repo,
    path: r.path,
    at: r.at,
  }));
}

/** Lists open gate proposals under a goal, in creation order. */
export function listGoalGates(db, goalId) {
  const rows = db
    .prepare(
      `SELECT id, session_id, text, created_at
       FROM proposals
       WHERE goal_id = ? AND kind = 'gate'
       ORDER BY id`,
    )
    .all(goalId);
  return rows.map((r) => ({
    id: r.id,
    session: r.session_id,
    text: r.text,
    createdAt: r.created_at,
  }));
}

/** Returns `{ engine, model, project }` from the latest goal (or `goalId` when given) and its latest session. */
export function lastGoalDefaults(db, goalId = null) {
  const goalRow =
    goalId != null
      ? db.prepare(`SELECT id, project FROM goals WHERE id = ?`).get(goalId)
      : db.prepare(`SELECT id, project FROM goals WHERE kind = 'goal' ORDER BY id DESC LIMIT 1`).get();
  const sessRow =
    goalId != null
      ? db
          .prepare(
            `SELECT engine, model, project
             FROM sessions
             WHERE goal_id = ?
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 1`,
          )
          .get(goalId)
      : db
          .prepare(
            `SELECT s.engine, s.model, s.project
             FROM sessions s
             JOIN goals g ON g.id = s.goal_id
             WHERE g.kind = 'goal'
             ORDER BY g.id DESC, s.updated_at DESC, s.created_at DESC
             LIMIT 1`,
          )
          .get();
  return {
    engine: sessRow?.engine ?? null,
    model: sessRow?.model ?? null,
    project: goalRow?.project ?? sessRow?.project ?? null,
  };
}
