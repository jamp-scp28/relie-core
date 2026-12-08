/**
 * relie-web routes that have no Relie Desktop equivalent: MAIN pins and "seen" state (shared with
 * the Ink cockpit through ~/.relie-core/cockpit-*.json), goal drill-down detail, and goal notes.
 */
import { createPinsStore, defaultPinsPath } from '../../src/app/pins.mjs';
import { createSeenStore, defaultSeenPath } from '../../src/app/seen.mjs';
import { listBatchPlans } from '../../src/app/batch-draft.mjs';
import { listBatches } from '../../src/infra/db/batches.mjs';
import { addNote, getGoal, goalNotes, listGoalGates } from '../../src/infra/db/goals.mjs';
import { getGoalLoop, getLoopTemplate, listLoopTemplates } from '../../src/infra/db/loops.mjs';
import { getSession, listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';

const safe = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** Everything the goal drill-down shows, mirroring `loadGoalDetails` in ui/views/goals.mjs. */
export function loadGoalDetail(db, goalId) {
  const goal = safe(() => getGoal(db, goalId), null);
  if (!goal) return null;
  const notes = safe(() => goalNotes(db, goalId, 30), { notes: [], total: 0 });
  const goalLoop = safe(() => getGoalLoop(db, goalId), null);
  const loopTemplate = goalLoop ? safe(() => getLoopTemplate(db, goalLoop.templateId), null) : null;
  const pending = safe(
    () => db.prepare("SELECT id, kind, text FROM proposals WHERE goal_id = ?1 AND kind != 'gate' ORDER BY id LIMIT 1").get(goalId) ?? null,
    null,
  );
  let blockedReason = null;
  if (goalLoop?.state?.paused) blockedReason = goalLoop.state.pauseReason || 'loop is paused';
  else if (goal.status === 'blocked') {
    blockedReason = safe(
      () => db.prepare("SELECT text FROM goal_events WHERE goal_id = ?1 AND kind = 'status' ORDER BY id DESC LIMIT 1").get(goalId)?.text,
      null,
    ) || 'marked blocked (no reason recorded)';
  }
  return {
    goal,
    notes: notes.notes,
    totalNotes: notes.total,
    gates: safe(() => listGoalGates(db, goalId), []),
    sessions: safe(() => listGoalSessions(db, goalId, { includeClosed: true }), []),
    tasks: safe(() => listTasks(db, { includeArchived: false, includeDone: true }).filter((t) => t.goal === goalId), []),
    batches: safe(() => listBatches(db, goalId), []),
    batchPlans: safe(() => listBatchPlans(db, { goalId }), []).length,
    loop: goalLoop ? { name: loopTemplate?.name ?? null, state: goalLoop.state ?? null } : null,
    pending,
    blockedReason,
  };
}

/** Unseen = finished after you last opened it (same rule as the Ink cockpit). */
export function unseenSessionIds(sessions, seenFile = defaultSeenPath()) {
  const store = createSeenStore({ file: seenFile });
  return (sessions ?? []).filter((s) => store.isUnseen(s)).map((s) => s.id);
}

const json = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
  return true;
};

/**
 * Returns a handler `({method, pathname, body, res}) => result | true | false`.
 * Stores are re-read on every call so pins toggled in the Ink cockpit show up here too.
 */
export function createGoalRoutes({ db, pinsFile = defaultPinsPath(), seenFile = defaultSeenPath() } = {}) {
  const pins = () => createPinsStore({ file: pinsFile });
  return async ({ method, pathname, body, res }) => {
    if (method === 'GET' && pathname === '/api/pins') return { pins: pins().ids() };
    if (method === 'GET' && pathname === '/api/loops') {
      // Read-only: a DB without the loops tables simply has no templates.
      const loops = safe(() => listLoopTemplates(db), []);
      return { loops: loops.map((t) => ({ id: t.id, name: t.name, steps: Array.isArray(t.steps) ? t.steps.length : 0 })) };
    }

    let m = /^\/api\/pins\/(\d+)$/.exec(pathname);
    if (m && method === 'POST') {
      const store = pins();
      const result = store.toggle(Number(m[1]));
      return { ...result, pins: store.ids() };
    }

    m = /^\/api\/goals\/(\d+)\/detail$/.exec(pathname);
    if (m && method === 'GET') {
      const detail = loadGoalDetail(db, Number(m[1]));
      return detail ?? json(res, 404, { error: `Goal #${m[1]} not found` });
    }

    m = /^\/api\/goals\/(\d+)\/notes$/.exec(pathname);
    if (m && method === 'POST') {
      const text = String(body?.text ?? '').trim();
      if (!text) return json(res, 400, { error: 'Note text is required' });
      if (!safe(() => getGoal(db, Number(m[1])), null)) return json(res, 404, { error: `Goal #${m[1]} not found` });
      addNote(db, Number(m[1]), text);
      return { ok: true };
    }

    m = /^\/api\/sessions\/([^/]+)\/seen$/.exec(pathname);
    if (m && method === 'POST') {
      const session = safe(() => getSession(db, decodeURIComponent(m[1])), null);
      if (session) createSeenStore({ file: seenFile }).markSeen(session);
      return { ok: Boolean(session) };
    }

    return false;
  };
}
