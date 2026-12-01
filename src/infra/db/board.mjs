/**
 * Board persistence: proposals, declined steps, and parked ideas.
 * Ported from relie/server/src/infra/db/proposals.rs and parked helpers in goals.rs.
 */

const CATEGORY_TAGS = new Set([
  'immediate',
  'next',
  'verify',
  'optional',
  'follow-up',
  'followup',
  'chore',
  'task',
  'priority',
  'high',
  'low',
  'medium',
  'critical',
  'finding',
  'findings',
  'fix',
  'bug',
  'test',
  'doc',
]);

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'into',
  'from',
  'each',
  'its',
  'via',
  'then',
]);

function normalizeStep(s) {
  let t = s.trim();
  t = t.replace(/^[-*\u2022\s]+/, '');
  t = t.replace(/^[0-9]+/, '').replace(/^[.)\s]+/, '');
  if (t.startsWith('[ ]') || t.startsWith('[x]') || t.startsWith('[X]')) {
    t = t.slice(3).trim();
  }
  if (t.startsWith('[')) {
    const closeIdx = t.indexOf(']');
    if (closeIdx !== -1) {
      const cat = t.slice(1, closeIdx).trim().toLowerCase();
      if (CATEGORY_TAGS.has(cat)) {
        t = t.slice(closeIdx + 1).trim().replace(/^[:\-\s]+/, '');
      }
    }
  }
  return t.trim().replace(/[.!;]+$/, '').toLowerCase();
}

function meaningfulWords(s) {
  const words = new Set();
  for (const raw of s.split(/[\s,;:"`()]+/)) {
    const w = raw.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');
    if (w.length >= 3 && !STOP_WORDS.has(w)) {
      words.add(w);
    }
  }
  return words;
}

function sameWords(a, b) {
  const wa = meaningfulWords(a);
  const wb = meaningfulWords(b);
  if (wa.size < 4 || wb.size < 4) return false;
  let shared = 0;
  for (const w of wa) {
    if (wb.has(w)) shared++;
  }
  return (shared * 2) / (wa.size + wb.size) >= 0.6;
}

function isDuplicateStep(candidate, existing) {
  const normCandidate = normalizeStep(candidate);
  if (!normCandidate) return true;
  return existing.some((ex) => {
    const normEx = normalizeStep(ex);
    if (normEx === normCandidate) return true;
    if (normCandidate.length >= 15 && normEx.length >= 15) {
      if (normCandidate.includes(normEx) || normEx.includes(normCandidate)) {
        return true;
      }
    }
    return sameWords(normCandidate, normEx);
  });
}

/**
 * Distinct titles/descriptions of pending tasks and open proposals currently active.
 */
export function listPendingItems(db, project = null) {
  const items = [];

  const taskRows =
    project != null
      ? db
          .prepare(
            'SELECT title FROM tasks WHERE done_at IS NULL AND (project = ? COLLATE NOCASE OR project IS NULL) ORDER BY id DESC LIMIT 20'
          )
          .all(project)
      : db.prepare('SELECT title FROM tasks WHERE done_at IS NULL ORDER BY id DESC LIMIT 20').all();

  for (const r of taskRows) {
    const t = r.title.trim();
    if (t) items.push(t);
  }

  const propRows =
    project != null
      ? db
          .prepare(
            "SELECT p.text FROM proposals p JOIN sessions s ON s.id = p.session_id WHERE s.status != 'closed' AND (s.project = ? COLLATE NOCASE OR s.project IS NULL) ORDER BY p.id DESC LIMIT 20"
          )
          .all(project)
      : db
          .prepare(
            "SELECT p.text FROM proposals p JOIN sessions s ON s.id = p.session_id WHERE s.status != 'closed' ORDER BY p.id DESC LIMIT 20"
          )
          .all();

  for (const r of propRows) {
    const t = r.text.trim();
    if (t && !isDuplicateStep(t, items)) {
      items.push(t);
    }
  }

  return items;
}

/**
 * Every open proposal, newest first, with its session's title/project/engine and its goal/group.
 */
export function listProposals(db) {
  return db
    .prepare(
      `SELECT p.id, p.session_id AS session, p.text, p.created_at AS createdAt,
              s.title, s.project, s.engine,
              CASE WHEN g.kind = 'goal' THEN p.goal_id END AS goal,
              CASE WHEN g.kind = 'goal' THEN g.title END AS goalTitle,
              p.kind, s.depth,
              CASE WHEN g.kind = 'group' THEN p.goal_id END AS "group",
              CASE WHEN g.kind = 'group' THEN g.title END AS groupTitle,
              t.short AS shortTitle
       FROM proposals p
       JOIN sessions s ON s.id = p.session_id
       LEFT JOIN goals g ON g.id = p.goal_id
       LEFT JOIN titles t ON t.kind = 'proposal' AND t.ref_id = CAST(p.id AS TEXT)
       WHERE s.status != 'closed' OR (g.kind = 'goal' AND p.kind IN ('gate', 'done', 'review'))
       ORDER BY p.created_at DESC, p.id`
    )
    .all()
    .map((r) => ({ ...r }));
}

/**
 * Removes one proposal, returning `{ session, text, goal, kind }` when it existed, or `null`.
 */
export function takeProposal(db, id) {
  const row = db
    .prepare(
      `SELECT p.session_id AS session, p.text,
              CASE WHEN g.kind = 'goal' THEN p.goal_id END AS goal,
              p.kind
       FROM proposals p
       LEFT JOIN goals g ON g.id = p.goal_id
       WHERE p.id = ?`
    )
    .get(id);
  db.prepare('DELETE FROM proposals WHERE id = ?').run(id);
  return row ? { ...row } : null;
}

/**
 * Puts a proposal under a goal (promoting a Decision to a goal).
 */
export function setProposalGoal(db, id, goal) {
  const res = db.prepare('UPDATE proposals SET goal_id = ? WHERE id = ?').run(goal, id);
  return res.changes === 1;
}

/**
 * Remembers a dismissed next step for its project.
 */
export function addDeclined(db, { project, text, now = new Date().toISOString() }) {
  db.prepare('INSERT INTO declined (project, text, created_at) VALUES (?, ?, ?)').run(project, text, now);
}

/**
 * A project's steps the user declined since `since` (RFC 3339), newest first, at most 10.
 */
export function declinedSince(db, project, since) {
  return db
    .prepare(
      'SELECT text FROM declined WHERE project = ? COLLATE NOCASE AND created_at >= ? ORDER BY id DESC LIMIT 10'
    )
    .all(project, since)
    .map((r) => r.text);
}

/**
 * Parks an idea for a project/goal, deduplicating case-insensitively per project.
 * Returns `true` if inserted, `false` if already parked.
 */
export function addParked(db, { project = null, goal = null, session, text, now = new Date().toISOString() }) {
  const proj = project ?? null;
  const exists = db
    .prepare('SELECT 1 FROM parked WHERE text = ? AND (project IS ? OR project = ? COLLATE NOCASE)')
    .get(text, proj, proj);
  if (exists) return false;
  db.prepare(
    'INSERT INTO parked (project, goal_id, session_id, text, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(proj, goal ?? null, session, text, now);
  return true;
}

/**
 * Lists up to 200 parked ideas, newest first.
 */
export function listParked(db) {
  return db
    .prepare(
      'SELECT id, project, goal_id AS goal, session_id AS session, text, created_at AS createdAt FROM parked ORDER BY id DESC LIMIT 200'
    )
    .all()
    .map((r) => ({ ...r }));
}

/**
 * Removes a parked idea, returning `{ project, text }` when it existed, or `null`.
 */
export function takeParked(db, id) {
  const row = db.prepare('SELECT project, text FROM parked WHERE id = ?').get(id);
  db.prepare('DELETE FROM parked WHERE id = ?').run(id);
  return row ? { ...row } : null;
}

/**
 * Acts on a proposal (`'accept' | 'decline' | 'park'`).
 * Returns the taken proposal `{ session, text, goal, kind }`, or `null` if not found.
 */
export function decide(db, id, action, now = new Date().toISOString()) {
  if (action !== 'accept' && action !== 'decline' && action !== 'park') {
    throw new Error(`Unknown decision: ${action}`);
  }
  const taken = takeProposal(db, id);
  if (!taken) return null;
  if (action === 'accept') return taken;

  const sessionRow = db.prepare('SELECT project FROM sessions WHERE id = ?').get(taken.session);
  const project = sessionRow?.project ?? null;

  if (action === 'decline') {
    if (taken.kind === 'step' && project != null) {
      addDeclined(db, { project, text: taken.text, now });
    }
    return taken;
  }

  addParked(db, { project, goal: taken.goal, session: taken.session, text: taken.text, now });
  return taken;
}

/**
 * Lists open (undone, unarchived) tasks, due-first then by priority and id.
 */
export function listTasks(db) {
  return db
    .prepare(
      `SELECT id, title, due, due_time AS dueTime, priority,
              session_id AS session, project, goal_id AS goal, created_at AS createdAt
       FROM tasks
       WHERE done_at IS NULL AND archived = 0
       ORDER BY due IS NULL, due, priority DESC, id`,
    )
    .all()
    .map((r) => ({ ...r }));
}

/**
 * Marks an open task as done. Returns `true` if updated, `false` if not found or already done.
 */
export function completeTask(db, id, now = new Date().toISOString()) {
  const res = db
    .prepare('UPDATE tasks SET done_at = ? WHERE id = ? AND done_at IS NULL')
    .run(now, id);
  return res.changes === 1;
}
