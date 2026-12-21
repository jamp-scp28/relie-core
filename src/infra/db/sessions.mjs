/**
 * Agent sessions and their turns. Ported from relie/server/src/infra/db/sessions.rs.
 */

export const SESSION_COLS = `
  s.*,
  (SELECT text FROM turns t WHERE t.session_id = s.id AND t.role != 'user' ORDER BY t.id DESC LIMIT 1) AS last,
  (SELECT substr(text, 1, 400) FROM turns t WHERE t.session_id = s.id AND t.role = 'user' ORDER BY t.id LIMIT 1) AS first_prompt,
  (SELECT short FROM titles tt WHERE tt.kind = 'session' AND tt.ref_id = s.id) AS short_title
`.trim();

function parseDirs(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Maps a raw SQLite session row to the camelCase shape matching Rust session_json. */
export function mapSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    engine: row.engine,
    status: row.status,
    model: row.model ?? null,
    ...(row.effort ? { effort: row.effort } : {}),
    cliId: row.cli_id ?? null,
    dirs: parseDirs(row.dirs),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    project: row.project ?? null,
    last: row.last ?? null,
    firstPrompt: row.first_prompt ?? null,
    permissionMode: row.permission_mode ?? null,
    goalId: row.goal_id ?? null,
    parentId: row.parent_id ?? null,
    shortTitle: row.short_title ?? null,
  };
}

/** Creates a new session in 'idle' status. */
export function createSession(
  db,
  {
    id,
    title,
    engine,
    project = null,
    goalId = null,
    parentId = null,
    permissionMode = null,
    effort = null,
    now = new Date().toISOString(),
  },
) {
  // Older shared databases lack this optional column. Only migrate on an explicit choice.
  if (effort && !db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'effort'").get()) {
    db.exec('ALTER TABLE sessions ADD COLUMN effort TEXT');
  }
  db.prepare(
    `INSERT INTO sessions (id, title, engine, status, created_at, updated_at, project, goal_id, parent_id, permission_mode${effort ? ", effort" : ""})
     VALUES (?1, ?2, ?3, 'idle', ?4, ?4, ?5, ?6, ?7, ?8${effort ? ", ?9" : ""})`,
  ).run(id, title, engine, now, project ?? null, goalId ?? null, parentId ?? null, permissionMode ?? null, ...(effort ? [effort] : []));
}

/** Returns a single session by id, or null if not found. */
export function getSession(db, id) {
  const row = db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE id = ?1`).get(id);
  return mapSession(row);
}

/** Lists open (status != 'closed') or closed sessions, newest first. */
export function listSessions(db, { open = true, q = '', limit = 50 } = {}) {
  const op = open ? '!=' : '=';
  const rows = db.prepare(
    `SELECT ${SESSION_COLS} FROM sessions s
     WHERE status ${op} 'closed' AND title LIKE ?1
     ORDER BY updated_at DESC, created_at DESC LIMIT ?2`
  ).all(`%${q ?? ''}%`, limit);
  return rows.map(mapSession);
}

/** Searchable sidebar history, without transcripts, CLI settings or per-session runner calls. */
export function listSessionIndex(db) {
  return db.prepare(`
    SELECT s.id, s.title, s.project, s.goal_id AS goalId, s.status, s.model, s.engine,
           s.created_at AS createdAt, s.updated_at AS updatedAt, tt.short AS shortTitle,
           (SELECT substr(t.text, 1, 400) FROM turns t
            WHERE t.session_id = s.id AND t.role = 'user' ORDER BY t.id LIMIT 1) AS firstPrompt
    FROM sessions s LEFT JOIN titles tt ON tt.kind = 'session' AND tt.ref_id = s.id
  `).all();
}

/** Lists all sessions linked to a goal, running first then newest updated. */
export function listGoalSessions(db, goalId, { includeClosed = true } = {}) {
  const clause = includeClosed ? '' : "AND status != 'closed'";
  const rows = db.prepare(
    `SELECT ${SESSION_COLS},
       CASE WHEN s.status = 'closed' THEN (
         SELECT t.created_at FROM turns t WHERE t.session_id = s.id ORDER BY t.id DESC LIMIT 1
       ) END AS last_turn_at
     FROM sessions s
     WHERE goal_id = ?1 ${clause}
     ORDER BY (status = 'running') DESC, updated_at DESC, created_at DESC`
  ).all(goalId);
  // Closing a goal stamps every session with the same updated_at. Preserve its last turn for the map.
  return rows.map((row) => row.status === 'closed' ? { ...mapSession(row), lastTurnAt: row.last_turn_at } : mapSession(row));
}

/** Returns all turns for a session in chronological order. */
export function getTurns(db, id) {
  return db
    .prepare('SELECT id, role, text, created_at FROM turns WHERE session_id = ?1 ORDER BY id')
    .all(id)
    .map((r) => ({
      id: r.id,
      role: r.role,
      text: r.text,
      createdAt: r.created_at,
    }));
}

/** Turns of a session with an id above `afterId` (turns are append-only), for cheap polling. */
export function getTurnsAfter(db, id, afterId) {
  return db
    .prepare('SELECT id, role, text, created_at FROM turns WHERE id > ?2 AND session_id = ?1 ORDER BY id')
    .all(id, Number(afterId) || 0)
    .map((r) => ({
      id: r.id,
      role: r.role,
      text: r.text,
      createdAt: r.created_at,
    }));
}

/** Appends a turn, indexes it in turns_fts, and bumps the session's updated_at. */
export function addTurn(db, { session, role, text, now = new Date().toISOString() }) {
  const res = db
    .prepare('INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, ?2, ?3, ?4)')
    .run(session, role, text, now);
  const turnId = Number(res.lastInsertRowid);

  db.prepare('DELETE FROM turns_fts WHERE rowid = ?1').run(turnId);
  if (text.trim() !== '') {
    db.prepare(
      'INSERT INTO turns_fts (rowid, turn_id, session_id, role, text) VALUES (?1, ?1, ?2, ?3, ?4)'
    ).run(turnId, session, role, text);
  }

  db.prepare('UPDATE sessions SET updated_at = ?2 WHERE id = ?1').run(session, now);
  return turnId;
}

/**
 * Updates session status. A finishing turn (idle/error) never overrides 'closed';
 * 'running' (reopen) and 'closed' always apply.
 */
export function setStatus(db, id, status, now = new Date().toISOString()) {
  db.prepare(
    `UPDATE sessions SET status = ?2, updated_at = ?3
     WHERE id = ?1 AND (status != 'closed' OR ?2 IN ('running', 'closed'))`
  ).run(id, status, now);
}

/** Sets the underlying CLI session id (e.g. Claude --resume id). */
export function setCliId(db, id, cliId) {
  db.prepare('UPDATE sessions SET cli_id = ?2 WHERE id = ?1').run(id, cliId ?? null);
}

/** Moves a session to another project (null = General). Returns true if the session existed. */
export function setSessionProject(db, id, project) {
  const res = db.prepare('UPDATE sessions SET project = ?2 WHERE id = ?1').run(id, project ?? null);
  return res.changes === 1;
}

/** Assigns a session to a goal (null = unassign). Returns true if the session existed. */
export function setSessionGoal(db, id, goalId) {
  const res = db.prepare('UPDATE sessions SET goal_id = ?2 WHERE id = ?1').run(id, goalId ?? null);
  return res.changes === 1;
}

/** Returns { open, closed, documents } counts. */
export function counts(db) {
  const open = db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE status != 'closed'").get().n;
  const closed = db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE status = 'closed'").get().n;
  const documents = db.prepare('SELECT COUNT(*) AS n FROM documents').get().n;
  return { open, closed, documents };
}
