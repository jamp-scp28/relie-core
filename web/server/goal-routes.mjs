/**
 * relie-web routes that have no Relie Desktop equivalent: MAIN pins and "seen" state (shared with
 * previous versions through ~/.relie-core/cockpit-*.json), goal drill-down detail, and goal notes.
 */
import { createPinsStore, defaultPinsPath } from '../../src/app/pins.mjs';
import { createSeenStore, defaultSeenPath } from '../../src/app/seen.mjs';
import { listBatchPlans, openBatchDraft } from '../../src/app/batch-draft.mjs';
import { approvePendingJobs } from '../../src/app/goal-jobs.mjs';
import { cycleStatus } from '../../src/app/loop-cycles.mjs';
import { clearLoopLedger, getLoopLedger, seedLoopLedger } from '../../src/app/loop-ledger.mjs';
import { readGoalPause } from '../../src/app/loop-pause.mjs';
import { batchLaunchRequest } from '../../src/app/batch-launch.mjs';
import { groupGoalPrEntries } from '../../src/api/cli/format.mjs';
import { visiblePrs } from '../../src/domain/goal-prs.mjs';
import { isClosed } from '../../src/domain/goals.mjs';
import { listBatches } from '../../src/infra/db/batches.mjs';
import { addNote, deleteGoalNote, getGoal, goalNotes, listGoalGates, updateGoalNote } from '../../src/infra/db/goals.mjs';
import { listGoalFacts } from '../../src/infra/db/goal-facts.mjs';
import { listGoalPrs, supersedeGoalPr } from '../../src/infra/db/goal-prs.mjs';
import { listGoalJobs } from '../../src/infra/db/jobs.mjs';
import { listLoopRounds } from '../../src/infra/db/loop-rounds.mjs';
import {
  attachGoalLoop,
  detachGoalLoop,
  ensureLoopsSchema,
  getGoalLoop,
  getLoopTemplate,
  listLoopTemplates,
  setGoalLoopStep,
  updateGoalLoopState,
} from '../../src/infra/db/loops.mjs';
import { getSession, listGoalSessions } from '../../src/infra/db/sessions.mjs';
import { listTasks } from '../../src/infra/db/tasks.mjs';

const safe = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** The goal's attached loop plus its progress ledger, or `null` when none is attached. */
function loadLoop(db, goalId) {
  const goalLoop = safe(() => getGoalLoop(db, goalId), null);
  if (!goalLoop) return null;
  const template = safe(() => getLoopTemplate(db, goalLoop.templateId), null);
  return {
    templateId: goalLoop.templateId,
    name: template?.name ?? null,
    currentStep: goalLoop.currentStep,
    stepsCount: template?.steps.length ?? 0,
    consecutiveFailures: goalLoop.consecutiveFailures,
    state: goalLoop.state,
    ledger: safe(() => getLoopLedger(db, goalId), []),
  };
}

/**
 * Whether a goal needs a person, from the processes that can stop it: its loop (failed, asked
 * questions, paused for a decision, paused by the user) and its batches (a batch stops as `blocked`
 * when a task fails). `{ kind: 'failed'|'input'|'paused'|'resuming', reason, questions?, batches?, sessionId? }` or `null`.
 * The goal list needs this for every goal so a goal's state never depends on which one is selected.
 */
export function goalAttention(db, goal, goalLoop = safe(() => getGoalLoop(db, goal.id), null)) {
  if (!goal || isClosed(goal.status) || goal.kind === 'group') return null;
  // User already answered with auto-resume: the agent is processing the reply and the loop resumes next.
  const ra = goalLoop?.state?.resumeAfter;
  if (goalLoop?.state?.paused && ra && typeof ra === 'object' && String(ra.sessionId ?? '').trim()) {
    return { kind: 'resuming', reason: 'Agent is processing your answer…', sessionId: String(ra.sessionId).trim() };
  }
  const loopFailed = (goalLoop?.consecutiveFailures ?? 0) >= 2;
  const marked = goal.status === 'blocked';
  // `state.pause` outlives a resume (see readGoalPause), so only `paused` counts.
  if (goalLoop?.state?.paused || loopFailed || marked) {
    const pause = safe(() => readGoalPause(db, goal.id), null);
    const reason = pause?.reason ?? null;
    const questions = pause?.questions?.length ?? 0;
    if (questions) return { kind: 'input', reason, questions };
    if (loopFailed || marked) return { kind: 'failed', reason };
    // Paused on purpose: by a person, or waiting for an outside event (`relie loop wait`).
    const kind = pause?.kind ?? (/^paused by user/i.test(String(goalLoop?.state?.pauseReason ?? '')) ? 'user' : null);
    if (kind === 'user' || kind === 'wait') return { kind: 'paused', reason };
    // The loop stopped itself for a person (coordinator decision, batch gate, step review).
    return { kind: 'input', reason, questions: 0 };
  }
  const batches = safe(() => db.prepare("SELECT COUNT(*) AS n FROM batches WHERE goal_id = ?1 AND status = 'blocked'").get(goal.id)?.n ?? 0, 0);
  if (batches) return { kind: 'failed', reason: batches === 1 ? 'a batch is blocked' : `${batches} batches are blocked`, batches };
  return null;
}

/** Adds `loop: {currentStep, stepsCount}` and `attention` (see goalAttention) to each goal, for the goal list. */
export function withLoopSteps(db, goals) {
  return goals.map((goal) => {
    const goalLoop = safe(() => getGoalLoop(db, goal.id), null);
    const attention = goalAttention(db, goal, goalLoop);
    if (!goalLoop) return { ...goal, attention };
    const stepsCount = safe(() => getLoopTemplate(db, goalLoop.templateId)?.steps.length, 0) ?? 0;
    return { ...goal, attention, loop: { currentStep: goalLoop.currentStep, stepsCount } };
  });
}

/** Everything the goal drill-down shows. */
export function loadGoalDetail(db, goalId) {
  const goal = safe(() => getGoal(db, goalId), null);
  if (!goal) return null;
  const notes = safe(() => goalNotes(db, goalId, 30), { notes: [], total: 0 });
  const loop = safe(() => loadLoop(db, goalId), null);
  const pending = safe(
    () => db.prepare("SELECT id, kind, text FROM proposals WHERE goal_id = ?1 AND kind != 'gate' ORDER BY id LIMIT 1").get(goalId) ?? null,
    null,
  );
  const pause = safe(() => readGoalPause(db, goalId), null);
  let blockedReason = null;
  // A closed goal is not waiting on anyone, whatever its loop last said.
  if (isClosed(goal.status)) blockedReason = null;
  // `state.pause` alone is history: it stays after a resume, so it must not block the goal.
  else if (pause?.paused) {
    blockedReason = pause.reason || loop?.state?.pauseReason || 'loop is paused';
  } else if (goal.status === 'blocked') {
    blockedReason = safe(
      () => db.prepare("SELECT text FROM goal_events WHERE goal_id = ?1 AND kind = 'status' ORDER BY id DESC LIMIT 1").get(goalId)?.text,
      null,
    ) || 'marked blocked (no reason recorded)';
  }
  const plans = safe(() => listBatchPlans(db, { goalId }), []);
  const sessions = safe(() => listGoalSessions(db, goalId, { includeClosed: true }), []);
  const agents = new Map(safe(() => db.prepare(`SELECT s.id FROM sessions s
    JOIN session_origins o ON o.session_id=s.id WHERE s.goal_id=? AND o.origin='agent'`)
    .all(goalId), []).map(a => [a.id,a]));
  for (const row of safe(() => db.prepare(`SELECT s.id,d.request,d.state FROM sessions s
    JOIN delegate_returns d ON d.child=s.id WHERE s.goal_id=?`).all(goalId), [])) agents.set(row.id,row);
  const writers = new Map(safe(() => db.prepare(`SELECT w.child,w.state,w.branch,w.target,w.detail
    FROM delegate_writers w JOIN sessions s ON s.id=w.child WHERE s.goal_id=?`).all(goalId), []).map(w=>[w.child,w]));
  const reviews = new Map(safe(() => db.prepare(`SELECT r.child,r.writer,r.head,r.verdict
    FROM delegate_reviews r JOIN sessions s ON s.id=r.child WHERE s.goal_id=?`).all(goalId), []).map(r=>[r.child,r]));
  for (const s of sessions) {
    if (reviews.has(s.id)) s.delegateReview = reviews.get(s.id);
    if (writers.has(s.id)) s.writer = writers.get(s.id);
    const agent = agents.get(s.id);
    if (agent) Object.assign(s, { delegated: true, request: agent.request, returnState: agent.state });
  }
  return {
    goal,
    notes: notes.notes,
    totalNotes: notes.total,
    gates: safe(() => listGoalGates(db, goalId), []),
    sessions,
    tasks: safe(() => listTasks(db, { includeArchived: false, includeDone: true }).filter((t) => t.goal === goalId), []),
    batches: safe(() => listBatches(db, goalId), []),
    plans,
    batchPlans: plans.length,
    loop,
    pause,
    pending,
    blockedReason,
    attention: safe(() => goalAttention(db, goal), null),
  };
}

/** Unseen = finished after you last opened it (based on the last seen timestamp). */
export function unseenSessionIds(sessions, seenFile = defaultSeenPath()) {
  const store = createSeenStore({ file: seenFile });
  return (sessions ?? []).filter((s) => store.isUnseen(s)).map((s) => s.id);
}

const json = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
  return true;
};

function applyPlanLaunchOverrides(draft, body) {
  if (!body || typeof body !== 'object') return draft;
  const next = { ...draft };
  if (typeof body.engine === 'string' && body.engine.trim()) {
    const engine = body.engine.trim();
    next.engine = engine;
    next.models = { ...(next.models ?? {}), [engine]: next.models?.[engine] ?? [] };
  }
  if (typeof body.model === 'string' && body.model.trim()) {
    next.model = body.model.trim();
  }
  if (body.autonomy === 'auto' || body.autonomy === 'manual') {
    next.autonomy = body.autonomy;
  }
  if (typeof body.repoRoot === 'string' && body.repoRoot.trim()) {
    next.repoRoot = body.repoRoot.trim();
  }
  if (typeof body.repo === 'string' && body.repo.trim()) {
    next.repo = body.repo.trim();
  }
  if (body.finish === 'pr' || body.finish === 'merge') {
    next.finish = body.finish;
  }
  if (body.concurrency != null || body.maxConcurrency != null) {
    const raw = Number(body.concurrency ?? body.maxConcurrency);
    if (Number.isFinite(raw) && raw >= 1) {
      next.concurrency = Math.floor(raw);
    }
  }
  if (Array.isArray(body.skipProposalIds) && Array.isArray(next.tasks)) {
    const skipSet = new Set(body.skipProposalIds.map((id) => Number(id)));
    next.tasks = next.tasks.map((t) =>
      t.proposalId != null && skipSet.has(Number(t.proposalId)) ? { ...t, skip: true } : t,
    );
  }
  return next;
}

/**
 * Returns a handler `({method, pathname, body, res}) => result | true | false`.
 * Stores are re-read on every call so pins changed elsewhere show up here too.
 */
export function createGoalRoutes({ db, api = null, pinsFile = defaultPinsPath(), seenFile = defaultSeenPath() } = {}) {
  const pins = () => createPinsStore({ file: pinsFile });
  return async ({ method, pathname, body, res }) => {
    if (method === 'GET' && pathname === '/api/pins') return { pins: pins().ids() };
    if (method === 'GET' && pathname === '/api/loops') {
      // Read-only: a DB without the loops tables simply has no templates.
      const loops = safe(() => listLoopTemplates(db), []);
      return { loops: loops.map((t) => ({ id: t.id, name: t.name, description: t.description, steps: t.steps.length })) };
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

    m = /^\/api\/goals\/(\d+)\/facts$/.exec(pathname);
    if (m && method === 'GET') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      return { facts: safe(() => listGoalFacts(db, goalId), {}) };
    }

    m = /^\/api\/goals\/(\d+)\/jobs$/.exec(pathname);
    if (m && method === 'GET') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      return { jobs: safe(() => listGoalJobs(db, goalId), []) };
    }

    m = /^\/api\/goals\/(\d+)\/jobs\/approve$/.exec(pathname);
    if (m && method === 'POST') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      const approved = approvePendingJobs(db, goalId);
      return { ok: true, approved };
    }

    m = /^\/api\/goals\/(\d+)\/rounds$/.exec(pathname);
    if (m && method === 'GET') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      const rounds = safe(() => listLoopRounds(db, goalId), []);
      const goalLoop = safe(() => getGoalLoop(db, goalId), null);
      const tpl = goalLoop ? safe(() => getLoopTemplate(db, goalLoop.templateId), null) : null;
      const cycles = tpl ? safe(() => cycleStatus(db, goalId, { cycles: tpl.cycles, steps: tpl.steps }), []) : [];
      return { rounds, cycles };
    }

    m = /^\/api\/goals\/(\d+)\/prs$/.exec(pathname);
    if (m && method === 'GET') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      const all = safe(() => listGoalPrs(db, goalId), []);
      return { prs: visiblePrs(all), entries: groupGoalPrEntries(all) };
    }

    m = /^\/api\/goals\/(\d+)\/pr\/supersede$/.exec(pathname);
    if (m && method === 'POST') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      const branch = String(body?.branch ?? '').trim();
      if (!branch) return json(res, 400, { error: 'branch is required' });
      const pr = supersedeGoalPr(
        db,
        goalId,
        { repo: body?.repo ?? '', branch },
        body?.supersededBy ?? body?.by ?? '',
      );
      if (!pr) return json(res, 404, { error: `PR on branch "${branch}" not found on goal #${goalId}` });
      return { ok: true, pr };
    }

    m = /^\/api\/goals\/(\d+)\/step$/.exec(pathname);
    if (m && method === 'POST') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      const rawStep = body?.stepId ?? body?.stepKey ?? body?.step;
      if (rawStep === undefined || rawStep === null || String(rawStep).trim() === '') {
        return json(res, 400, { error: 'stepId is required' });
      }
      ensureLoopsSchema(db);
      let updated;
      try {
        updated = setGoalLoopStep(db, goalId, typeof rawStep === 'number' ? rawStep : String(rawStep).trim());
      } catch (err) {
        return json(res, 400, { error: err?.message ?? String(err) });
      }
      if (!updated) return json(res, 404, { error: `Goal #${goalId} has no loop attached` });
      return { ok: true, loop: loadLoop(db, goalId) };
    }

    m = /^\/api\/goals\/(\d+)\/wait$/.exec(pathname);
    if (m && method === 'POST') {
      const goalId = Number(m[1]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      const rawFor = body?.waitFor ?? body?.for ?? body?.label;
      const waitFor = Array.isArray(rawFor)
        ? rawFor.map((v) => String(v ?? '').trim()).filter(Boolean)
        : typeof rawFor === 'string' && rawFor.trim()
          ? [rawFor.trim()]
          : [];
      if (waitFor.length === 0) {
        return json(res, 400, { error: 'waitFor label is required' });
      }
      ensureLoopsSchema(db);
      const goalLoop = safe(() => getGoalLoop(db, goalId), null);
      if (!goalLoop) return json(res, 404, { error: `Goal #${goalId} has no loop attached` });
      const reason = String(body?.reason ?? '').trim() || `waiting for ${waitFor.join(', ')}`;
      const now = new Date().toISOString();
      updateGoalLoopState(db, goalId, {
        state: {
          ...(goalLoop.state ?? {}),
          paused: true,
          pauseReason: reason,
          waitFor,
          pause: {
            kind: 'wait',
            reason,
            waitFor,
            sessionId: goalLoop.coordinatorSessionId ?? null,
            batchId: null,
            at: now,
          },
        },
      });
      return { ok: true, loop: loadLoop(db, goalId) };
    }

    m = /^\/api\/goals\/(\d+)\/loop$/.exec(pathname);
    if (m && (method === 'GET' || method === 'POST' || method === 'DELETE')) {
      const goalId = Number(m[1]);
      const templateId = Number(body?.templateId);
      if (method === 'POST' && !(Number.isInteger(templateId) && templateId > 0)) {
        return json(res, 400, { error: 'templateId must be a positive integer' });
      }
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      if (method === 'POST') {
        ensureLoopsSchema(db);
        if (!getLoopTemplate(db, templateId)) return json(res, 404, { error: `Loop template #${templateId} not found` });
        // Re-attaching the same template keeps its progress; a different one starts a fresh checklist.
        const previous = safe(() => getGoalLoop(db, goalId), null);
        attachGoalLoop(db, { goalId, templateId });
        seedLoopLedger(db, goalId, { reset: previous?.templateId !== templateId });
      } else if (method === 'DELETE') {
        ensureLoopsSchema(db);
        detachGoalLoop(db, goalId);
        clearLoopLedger(db, goalId);
      }
      return { loop: loadLoop(db, goalId) };
    }

    m = /^\/api\/goals\/(\d+)\/notes$/.exec(pathname);
    if (m && method === 'POST') {
      const text = String(body?.text ?? '').trim();
      if (!text) return json(res, 400, { error: 'Note text is required' });
      if (!safe(() => getGoal(db, Number(m[1])), null)) return json(res, 404, { error: `Goal #${m[1]} not found` });
      const id = addNote(db, Number(m[1]), text);
      return { ok: true, id };
    }

    m = /^\/api\/goals\/(\d+)\/notes\/(\d+)$/.exec(pathname);
    if (m && (method === 'PATCH' || method === 'DELETE')) {
      const goalId = Number(m[1]);
      const noteId = Number(m[2]);
      if (!safe(() => getGoal(db, goalId), null)) return json(res, 404, { error: `Goal #${goalId} not found` });
      if (method === 'PATCH') {
        const text = String(body?.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'Note text is required' });
        if (!updateGoalNote(db, goalId, noteId, text)) return json(res, 404, { error: `Note #${noteId} not found on goal #${goalId}` });
        return { ok: true };
      }
      if (!deleteGoalNote(db, goalId, noteId)) return json(res, 404, { error: `Note #${noteId} not found on goal #${goalId}` });
      return { ok: true };
    }

    m = /^\/api\/goals\/(\d+)\/plans\/([^/]+)\/launch$/.exec(pathname);
    if (m && method === 'POST') {
      const goalId = Number(m[1]);
      let sessionId;
      try {
        sessionId = decodeURIComponent(m[2]);
      } catch {
        return json(res, 400, { error: 'Invalid session ID' });
      }
      const goal = safe(() => getGoal(db, goalId), null);
      if (!goal) return json(res, 404, { error: `Goal #${goalId} not found` });
      const plan = safe(() => listBatchPlans(db, { goalId, sessionId }), [])[0] ?? null;
      if (!plan) return json(res, 404, { error: `Batch plan for session ${sessionId} not found` });
      if (typeof api?.startBatch !== 'function') {
        return json(res, 503, { error: 'Batch API unavailable' });
      }

      const draft = applyPlanLaunchOverrides(openBatchDraft(db, goal, plan.steps), body);
      const request = batchLaunchRequest(draft);
      if (request.tasks.length === 0) {
        return json(res, 400, { error: 'Batch plan has no active tasks' });
      }
      try {
        return await api.startBatch(request);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        return json(res, status, { error: err?.message ?? String(err) });
      }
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
