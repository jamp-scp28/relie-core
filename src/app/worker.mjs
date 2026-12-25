import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRoutineCommand } from '../domain/command-policy.mjs';
import {
  buildCoordinatorPrompt,
  FAILURE_STOP_KEY,
  matchedHardStops,
  matchesOutcomeStop,
  normalizeStopKeys,
  parseLoopDecision,
  parseLoopOutcomes,
} from '../domain/coordinator.mjs';
import { parseGoalSignal, waitSatisfied } from '../domain/goal-jobs.mjs';
import { visiblePrs } from '../domain/goal-prs.mjs';
import { isClosed } from '../domain/goals.mjs';
import { normalizeTemplateSteps } from '../domain/loop-ledger.mjs';
import { parseLoopQuestions } from '../domain/loop-questions.mjs';
import { clearActivity } from '../infra/activity.mjs';
import { createApi } from '../infra/api.mjs';
import { listPendingApprovals } from '../infra/approvals-store.mjs';
import { listGoalFacts } from '../infra/db/goal-facts.mjs';
import { listGoalPrs } from '../infra/db/goal-prs.mjs';
import { addEvent, getGoal, recentUserNotes, setGoalStatus } from '../infra/db/goals.mjs';
import { claimJob, dueRunnableJobs, finishJob, listGoalJobs, upsertGoalJob } from '../infra/db/jobs.mjs';
import { ensureLoopProgressSchema } from '../infra/db/loop-progress.mjs';
import { getGoalLoop, getLoopTemplate, patchGoalLoopState, updateGoalLoopState } from '../infra/db/loops.mjs';
import { getSessionOrigins } from '../infra/db/provenance.mjs';
import { getSession, getTurns, listGoalSessions, setStatus as setSessionStatus } from '../infra/db/sessions.mjs';
import { readMaxParallelGoals, readRetroSettings, readReviewCardMode, readWorkspaceSettings } from '../infra/settings.mjs';
import { runPluginTool } from '../infra/plugin-tools.mjs';
import { createStandaloneApi } from '../infra/standalone-api.mjs';
import { planGoals, templateStopsBatches } from './autopilot.mjs';
import { REVIEW_REQUIRED_PROMPT } from './turn-review.mjs';
import { listBatchPlans, openBatchDraft } from './batch-draft.mjs';
import { applyJobSignal, reconcileGoalJobs } from './goal-jobs.mjs';
import { cycleStatus, onStepTransition } from './loop-cycles.mjs';
import { runRetroAutomation } from './retro-auto.mjs';
import {
  applyProgressUpdates,
  getLoopLedger,
  reconcileLoopLedger,
  recordBatchLaunched,
  recordStepFinished,
  recordStepStarted,
  settleLoopLedger,
} from './loop-ledger.mjs';
import { batchLaunchRequest } from './batch-launch.mjs';
import { recoverWaitingTasks } from './adaptive-scheduler.mjs';
import { createLaneScheduler, goalLaneKeys } from './worker-lanes.mjs';
import { touchWorkerWake, workerWakePath } from '../infra/worker-wake.mjs';

const DEFAULT_TICK_MS = 30_000;
const DEFAULT_RETRO_AUTO_MS = 5 * 60_000;
// After a tick that did work (a loop step, batch launch, job or auto-resume), the next one follows
// almost at once: waiting a full tick between loop steps looked like a hang.
const BUSY_TICK_MS = 1_000;
// How often an idle worker checks the wake file (`touchWorkerWake`) while it sleeps.
const WAKE_POLL_MS = 1_000;
// While a reply that should auto-resume its loop is still running, check back this often.
const RESUME_AFTER_POLL_MS = 2_000;
const DEFAULT_STALE_LOCK_MS = 90_000;
const DEFAULT_MAX_STEPS_PER_GOAL = 10;

function writeLog(stdout, message) {
  if (!stdout || typeof stdout.write !== 'function') return;
  stdout.write(`${message}\n`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isLockStale(lockPath, nowMs, staleLockMs, currentPid) {
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (err) {
    return err?.code === 'ENOENT';
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      const st = statSync(lockPath);
      return nowMs - st.mtimeMs > staleLockMs;
    } catch {
      return true;
    }
  }

  if (!parsed || typeof parsed !== 'object') return true;

  if (Number.isInteger(parsed.pid) && parsed.pid !== currentPid && !isPidAlive(parsed.pid)) {
    return true;
  }

  const heartbeatMs =
    typeof parsed.heartbeatMs === 'number'
      ? parsed.heartbeatMs
      : typeof parsed.updatedAt === 'string'
        ? Date.parse(parsed.updatedAt)
        : NaN;

  if (!Number.isFinite(heartbeatMs)) return true;
  return nowMs - heartbeatMs > staleLockMs;
}

function acquireWorkerLock(workspace, { now, staleLockMs, pid }) {
  if (!workspace) {
    return {
      acquired: true,
      refresh: () => {},
      release: () => {},
    };
  }

  const lockPath = join(workspace, '.relie-core', 'worker.lock');
  mkdirSync(dirname(lockPath), { recursive: true });

  const token = randomUUID();
  const startedAt = new Date(now()).toISOString();
  const makePayload = () => {
    const t = now();
    return JSON.stringify({
      pid,
      token,
      startedAt,
      updatedAt: new Date(t).toISOString(),
      heartbeatMs: t,
    });
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, makePayload(), { flag: 'wx' });
      return {
        acquired: true,
        refresh: () => {
          try {
            const current = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (current?.token !== token) return;
            writeFileSync(lockPath, makePayload(), 'utf8');
          } catch {
            // Lock may have been removed on shutdown.
          }
        },
        release: () => {
          try {
            const current = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (current?.token !== token) return;
            rmSync(lockPath, { force: true });
          } catch {
            // Ignore missing or unreadable lock on cleanup.
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (!isLockStale(lockPath, now(), staleLockMs, pid)) {
        return { acquired: false, refresh: () => {}, release: () => {} };
      }
      rmSync(lockPath, { force: true });
    }
  }

  return { acquired: false, refresh: () => {}, release: () => {} };
}

function wakeStamp(path) {
  if (!path) return null;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** Sleeps `ms`, ending early on abort or when the wake file changes (checked every WAKE_POLL_MS). */
async function sleepUntilWake(ms, signal, wakePath) {
  if (!wakePath || ms <= WAKE_POLL_MS) return sleepAbortable(ms, signal);
  const start = wakeStamp(wakePath);
  const deadline = Date.now() + ms;
  while (!signal?.aborted && Date.now() < deadline) {
    await sleepAbortable(Math.min(WAKE_POLL_MS, deadline - Date.now()), signal);
    if (wakeStamp(wakePath) !== start) return;
  }
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * Waits for `ids` via `api.waitForSessions(ids, { ...whenIdleOpts, signal })` when available,
 * falling back to `api.whenIdle(whenIdleOpts)` for mock/older API surfaces.
 */
export async function waitFor(api, ids, opts = {}) {
  const { whenIdleOpts, signal, runner, ...rest } = opts ?? {};
  const idleOpts =
    whenIdleOpts !== undefined ? whenIdleOpts : Object.keys(rest).length > 0 ? rest : undefined;
  if (typeof api?.waitForSessions === 'function') {
    await api.waitForSessions(ids, {
      ...idleOpts,
      ...(signal !== undefined ? { signal } : {}),
    });
    // Test doubles (e.g. makeFakeRunner) sometimes track activity only via busy() without sessionIds().
    if (runner && typeof runner.sessionIds !== 'function' && typeof runner.busy === 'function') {
      const pollMs = Math.max(1, Number(idleOpts?.pollMs) || 50);
      while (!signal?.aborted && runner.busy()) {
        await sleepAbortable(pollMs, signal);
      }
    }
    return;
  }
  return api.whenIdle(idleOpts);
}

function loadLoopForGoal(db, goalId) {
  try {
    const loop = getGoalLoop(db, goalId);
    if (!loop) return { loop: null, template: null };
    const template = getLoopTemplate(db, loop.templateId);
    return { loop, template };
  } catch {
    return { loop: null, template: null };
  }
}

const VALID_PAUSE_KINDS = new Set([
  'step',
  'coordinator',
  'batch',
  'job_approval',
  'wait',
  'round_cap',
  'plan_deviation',
]);

export function pauseGoalLoop(
  db,
  goal,
  _loop,
  reason,
  {
    consecutiveFailures,
    currentStep,
    lastDecision,
    kind,
    sessionId = null,
    batchId = null,
    at = null,
    set = {},
    remove = [],
    now = () => Date.now(),
  } = {},
) {
  const pauseKind = VALID_PAUSE_KINDS.has(kind)
    ? kind
    : batchId != null
      ? 'batch'
      : 'coordinator';
  const pauseAt = typeof at === 'string' && at ? at : new Date(now()).toISOString();
  const nextSet = {
    ...(set && typeof set === 'object' ? set : {}),
    paused: true,
    pauseReason: reason,
    pause: {
      kind: pauseKind,
      sessionId: sessionId ?? null,
      batchId: batchId ?? null,
      at: pauseAt,
      reason,
    },
  };
  if (lastDecision !== undefined) {
    nextSet.lastDecision = lastDecision;
  }
  const patch = { set: nextSet, remove };
  if (consecutiveFailures !== undefined) patch.consecutiveFailures = consecutiveFailures;
  if (currentStep !== undefined) patch.currentStep = currentStep;
  patchGoalLoopState(db, goal.id, patch);
  // A coordinator that says the goal is met waits for you to confirm (closing a goal is a hard stop);
  // every other pause is a block.
  const latestGoal = getGoal(db, goal.id) ?? goal;
  const to = lastDecision === 'done' ? 'waiting' : 'blocked';
  if (!isClosed(latestGoal.status) && latestGoal.status !== to) {
    setGoalStatus(db, goal.id, to, { reason });
  }
}

function recordLoopFailure(
  db,
  goal,
  loop,
  reason,
  stdout,
  {
    currentStep,
    forcePause = false,
    kind,
    sessionId = null,
    batchId = null,
    at = null,
    set = {},
    remove = [],
    now = () => Date.now(),
  } = {},
) {
  const latestLoop = getGoalLoop(db, goal.id) ?? loop;
  const nextFailures = (latestLoop?.consecutiveFailures ?? 0) + 1;
  if (forcePause || nextFailures >= 2) {
    const pauseReason =
      nextFailures >= 2 ? `loop paused after ${nextFailures} consecutive failures` : reason;
    pauseGoalLoop(db, goal, latestLoop, pauseReason, {
      consecutiveFailures: nextFailures,
      currentStep,
      kind,
      sessionId,
      batchId,
      at,
      set,
      remove,
      now,
    });
    writeLog(stdout, `worker: goal #${goal.id} paused (${pauseReason})`);
    return nextFailures;
  }
  const patch = { consecutiveFailures: nextFailures, set, remove };
  if (currentStep !== undefined) patch.currentStep = currentStep;
  patchGoalLoopState(db, goal.id, patch);
  return nextFailures;
}

function isTurnAfter(turn, sinceIso) {
  if (!sinceIso || !turn?.createdAt) return false;
  const turnMs = Date.parse(turn.createdAt);
  const sinceMs = Date.parse(sinceIso);
  if (Number.isFinite(turnMs) && Number.isFinite(sinceMs)) {
    return turnMs > sinceMs;
  }
  return String(turn.createdAt) > String(sinceIso);
}

function buildFollowUpSincePause(db, loop) {
  const pause = loop?.state?.pause;
  if (!pause || typeof pause !== 'object' || !pause.at) return null;
  const sessionId =
    typeof pause.sessionId === 'string' && pause.sessionId.trim() ? pause.sessionId.trim() : null;
  if (!sessionId) return null;

  let turns = [];
  try {
    turns = getTurns(db, sessionId);
  } catch {
    return null;
  }

  const after = turns.filter(
    (t) => t && typeof t.text === 'string' && t.text.trim() && isTurnAfter(t, pause.at),
  );
  if (after.length === 0) return null;
  return after.map((t) => `[${t.role || 'unknown'}] ${t.text.trim()}`).join('\n\n');
}

function listGoalLoopsWithResumeAfter(db) {
  try {
    const rows = db
      .prepare(
        `SELECT gl.goal_id AS goalId
         FROM goal_loops gl
         JOIN goals g ON g.id = gl.goal_id
         WHERE g.kind = 'goal' AND g.status NOT IN ('done', 'dropped')
         ORDER BY gl.goal_id`,
      )
      .all();
    const out = [];
    for (const row of rows) {
      const loop = getGoalLoop(db, row.goalId);
      const ra = loop?.state?.resumeAfter;
      if (ra && typeof ra === 'object' && typeof ra.sessionId === 'string' && ra.sessionId.trim()) {
        out.push({ goalId: Number(row.goalId), loop, resumeAfter: ra });
      }
    }
    return out;
  } catch {
    return [];
  }
}

// The ledger is bookkeeping: a failed read or write must never change how a turn pauses or fails.
function tryLedger(stdout, goalId, fn, fallback = null) {
  try {
    return fn();
  } catch (err) {
    writeLog(stdout, `worker: goal #${goalId} ledger update failed: ${err?.message ?? err}`);
    return fallback;
  }
}

function listOpenGoalsWithLoop(db) {
  try {
    return db
      .prepare(
        `SELECT gl.goal_id AS goalId
         FROM goal_loops gl
         JOIN goals g ON g.id = gl.goal_id
         WHERE g.kind = 'goal' AND g.status NOT IN ('done', 'dropped')
         ORDER BY gl.goal_id`,
      )
      .all()
      .map((r) => Number(r.goalId));
  } catch {
    return [];
  }
}

function hasRunningStepSession(db, goalId, runner = null) {
  try {
    const liveIds = new Set(runner?.sessionIds?.() ?? []);
    const rows = db
      .prepare("SELECT id, status FROM sessions WHERE goal_id = ?1 AND status != 'closed'")
      .all(goalId);
    if (rows.length === 0) return false;
    let origins = new Map();
    try {
      origins = getSessionOrigins(db, rows.map((r) => r.id));
    } catch {
      origins = new Map();
    }
    return rows.some((s) => {
      const origin = origins.get(s.id)?.origin ?? null;
      return (
        origin !== 'coordinator' &&
        origin !== 'job' &&
        (s.status === 'running' || liveIds.has(s.id))
      );
    });
  } catch {
    return false;
  }
}

function collectGoalMetLabels(db, goalId, loop = null) {
  const met = new Set();
  const stateMet = loop?.state?.met;
  if (Array.isArray(stateMet)) {
    for (const label of stateMet) {
      const clean = typeof label === 'string' ? label.trim() : '';
      if (clean) met.add(clean);
    }
  }
  try {
    for (const job of listGoalJobs(db, goalId)) {
      const jobMet = job?.lastSignal?.met;
      if (Array.isArray(jobMet)) {
        for (const label of jobMet) {
          const clean = typeof label === 'string' ? label.trim() : '';
          if (clean) met.add(clean);
        }
      }
    }
  } catch {
    // Ignore if jobs schema is not initialized.
  }
  return [...met];
}

function formatGoalFactsForPrompt(factsMap) {
  const out = [];
  if (!factsMap || typeof factsMap !== 'object' || Array.isArray(factsMap)) return out;
  for (const [source, obj] of Object.entries(factsMap)) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    for (const [key, val] of Object.entries(obj)) {
      if (val === undefined || val === null) continue;
      const value = typeof val === 'string' ? val : JSON.stringify(val);
      out.push({ key, value, source });
    }
  }
  return out;
}

function flattenGoalFacts(factsMap, loop = null) {
  const flat = {};
  if (loop?.createdAt) flat.startedAt = loop.createdAt;
  if (!factsMap || typeof factsMap !== 'object' || Array.isArray(factsMap)) return flat;
  for (const obj of Object.values(factsMap)) {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      Object.assign(flat, obj);
    }
  }
  return flat;
}

function pickActiveCycleForPrompt(statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0) return null;
  const active =
    statuses.find((c) => c.state === 'running') ??
    statuses.find((c) => c.round > 0) ??
    statuses[0];
  if (!active) return null;
  return { round: active.round, total: active.maxRounds };
}

function pauseForPendingJobs(db, goal, loop, pending, { stdout, now, set = {}, remove = [] }) {
  const pendingJobs = pending.map((j) => ({
    id: j.id,
    name: j.name,
    prompt: j.prompt ?? null,
    everyMin: j.everyMin,
    kind: j.kind,
  }));
  const latestLoop = getGoalLoop(db, goal.id) ?? loop;
  const alreadyPaused =
    latestLoop.state?.paused === true &&
    latestLoop.state?.pause?.kind === 'job_approval' &&
    JSON.stringify(latestLoop.state?.pendingJobs ?? []) === JSON.stringify(pendingJobs);
  if (alreadyPaused) return;
  const reason = `pending approval for coordinator job(s): ${pending.map((j) => j.name).join(', ')}`;
  pauseGoalLoop(db, goal, latestLoop, reason, {
    kind: 'job_approval',
    sessionId: latestLoop.coordinatorSessionId ?? null,
    set: { ...set, pendingJobs },
    remove,
    now,
  });
  writeLog(stdout, `worker: goal #${goal.id} paused (${reason})`);
}

function checkAndPausePlanDeviation(db, goal, loop, { stdout, now }) {
  let ev = null;
  try {
    ev = db
      .prepare(
        `SELECT id, at, session_id, data FROM goal_events
         WHERE goal_id = ?1 AND kind = 'plan_deviation'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(goal.id);
  } catch {
    return false;
  }
  if (!ev) return false;
  const latestLoop = getGoalLoop(db, goal.id) ?? loop;
  const handledId = Number(latestLoop.state?.handledPlanDeviationId) || 0;
  if (ev.id <= handledId) return false;

  const reason = (typeof ev.data === 'string' && ev.data.trim()) || 'plan deviation detected';
  pauseGoalLoop(db, goal, latestLoop, reason, {
    kind: 'plan_deviation',
    sessionId: ev.session_id ?? latestLoop.coordinatorSessionId ?? null,
    at: ev.at ?? null,
    set: { handledPlanDeviationId: ev.id },
    now,
  });
  writeLog(stdout, `worker: goal #${goal.id} paused (${reason})`);
  return true;
}

function maybeResumeWaitPause(db, goal, loop, met, { stdout }) {
  if (loop?.state?.paused !== true || loop?.state?.pause?.kind !== 'wait') return false;
  const waitFor = loop.state?.waitFor ?? loop.state?.pause?.waitFor ?? null;
  const hasLabels = Array.isArray(waitFor)
    ? waitFor.length > 0
    : typeof waitFor === 'string' && waitFor.trim() !== '';
  if (!hasLabels || !waitSatisfied(waitFor, met)) return false;

  patchGoalLoopState(db, goal.id, {
    set: { paused: false, pauseReason: null },
    remove: ['pause', 'waitFor'],
  });
  if (goal.status === 'blocked' || goal.status === 'waiting') {
    setGoalStatus(db, goal.id, 'working', { reason: 'wait condition satisfied' });
  }
  writeLog(stdout, `worker: goal #${goal.id} resumed (wait satisfied)`);
  return true;
}

function applyGoalJobSignalAndSideEffects(
  db,
  goalId,
  jobName,
  parsedSignal,
  { template = null, loop = null, sessionId = null, stdout, now },
) {
  const normalizedSteps = normalizeTemplateSteps(template?.steps ?? []);
  const stepIndexByKey = new Map(normalizedSteps.map((s) => [s.key, s.index]));
  const nowSec = Math.floor(now() / 1000);
  const isoNow = new Date(nowSec * 1000).toISOString();

  const applied = applyJobSignal(db, goalId, parsedSignal, {
    jobName,
    currentStepIndex: loop?.currentStep ?? null,
    stepIndexByKey,
    now: nowSec,
  });

  if (Array.isArray(parsedSignal.events) && parsedSignal.events.length > 0) {
    for (const ev of parsedSignal.events) {
      if (!ev?.kind) continue;
      try {
        addEvent(db, {
          goal: goalId,
          kind: ev.kind,
          session: sessionId ?? null,
          data: ev.text ?? '',
          now: isoNow,
        });
      } catch {
        // goal_events is optional in minimal schemas.
      }
    }
  }

  let currentLoop = loop ?? loadLoopForGoal(db, goalId).loop;
  if (currentLoop && Array.isArray(parsedSignal.met) && parsedSignal.met.length > 0) {
    const mergedMet = [...new Set([...collectGoalMetLabels(db, goalId, currentLoop), ...parsedSignal.met])];
    currentLoop = patchGoalLoopState(db, goalId, { set: { met: mergedMet } }) ?? currentLoop;
  }

  const goal = getGoal(db, goalId);
  if (goal && currentLoop) {
    checkAndPausePlanDeviation(db, goal, currentLoop, { stdout, now });
    const latestLoop = loadLoopForGoal(db, goalId).loop ?? currentLoop;
    const met = collectGoalMetLabels(db, goalId, latestLoop);
    maybeResumeWaitPause(db, goal, latestLoop, met, { stdout });
  }

  return applied;
}

function reconcileGoalLoops(db, { runner, stdout, now, lanes = null }) {
  const goalIds = listOpenGoalsWithLoop(db);
  const nowSec = Math.floor(now() / 1000);

  for (const goalId of goalIds) {
    if (lanes?.has?.(goalId)) continue;
    const goal = getGoal(db, goalId);
    const { loop, template } = loadLoopForGoal(db, goalId);
    if (!goal || !loop) continue;

    // Apply any deferred job signals once no step session is running for this goal.
    if (!hasRunningStepSession(db, goalId, runner)) {
      let goalJobs = [];
      try {
        goalJobs = listGoalJobs(db, goalId);
      } catch {
        goalJobs = [];
      }
      for (const gj of goalJobs) {
        if (gj.signalApplied || !gj.lastOutput) continue;
        const parsedSignal = parseGoalSignal(gj.lastOutput);
        if (!parsedSignal) continue;
        applyGoalJobSignalAndSideEffects(db, goalId, gj.name, parsedSignal, {
          template,
          loop: loadLoopForGoal(db, goalId).loop ?? loop,
          sessionId: gj.lastSession ?? null,
          stdout,
          now,
        });
      }
    }

    const latestLoop = loadLoopForGoal(db, goalId).loop ?? loop;
    const met = collectGoalMetLabels(db, goalId, latestLoop);
    const { pending } = reconcileGoalJobs(db, goalId, {
      steps: template?.steps ?? [],
      met,
      currentStepIndex: latestLoop.currentStep ?? 0,
      now: nowSec,
    });

    if (pending.length > 0) {
      pauseForPendingJobs(db, goal, latestLoop, pending, { stdout, now });
      continue;
    }

    if (latestLoop.state?.pendingJobs) {
      patchGoalLoopState(db, goalId, { remove: ['pendingJobs'] });
    }

    const refreshedLoop = loadLoopForGoal(db, goalId).loop ?? latestLoop;
    if (checkAndPausePlanDeviation(db, goal, refreshedLoop, { stdout, now })) {
      continue;
    }

    maybeResumeWaitPause(db, goal, refreshedLoop, met, { stdout });
  }
}

/** The ledger key a batch belongs to: the plan's own, else the loop's current step. */
function batchStepKey(db, goalId, plan) {
  const { loop, template } = loadLoopForGoal(db, goalId);
  const currentStep = loop?.currentStep ?? 0;
  return (
    plan.stepKey ||
    loop?.state?.stepKey ||
    normalizeTemplateSteps(template?.steps ?? [])[currentStep]?.key ||
    `step-${currentStep}`
  );
}

/**
 * Launches the batch plan a loop step wrote (`/batch-plan`, or `/batch-plan --auto` for a batch that
 * resolves and merges itself). The batch runs on its own; autopilot waits while it is running.
 */
async function launchLoopBatch({ db, api, goalId, planSessionId, stdout }) {
  const plan = listBatchPlans(db, { goalId }).find((p) => p.sessionId === planSessionId);
  if (!plan) throw new Error(`batch plan from ${planSessionId} is gone`);
  const goal = getGoal(db, goalId);
  const draft = openBatchDraft(db, { id: goalId, title: goal?.title ?? '' }, plan.steps);
  const request = batchLaunchRequest(draft);
  if (request.tasks.length === 0) throw new Error('batch plan has no tasks');
  const res = await api.startBatch(request);
  const batchId = res?.batch?.id ?? res?.id ?? null;
  writeLog(stdout, `worker: goal #${goalId} launched batch #${batchId ?? '?'} (${request.tasks.length} tasks, ${request.autonomy})`);
  if (batchId != null) {
    // The batch is already running: a ledger error must not count as a failed launch.
    tryLedger(stdout, goalId, () => {
      const stepKey = batchStepKey(db, goalId, plan);
      // The step session that wrote the plan already counted this attempt.
      const counted = getLoopLedger(db, goalId).some((item) => item.key === stepKey && item.attempts > 0);
      recordBatchLaunched(db, goalId, stepKey, { batchId, ...(counted ? { bumpAttempt: false } : {}) });
    });
  }
  return res;
}

export function coordinatorStepPrompt(prompt,template) {
  const command = /^\s*\/batch-plan(?:\s+(?:--)?auto)?(?=\s|$)/i;
  if (!command.test(prompt)) return prompt;
  const execute = /^\s*\/batch-plan\s+(?:--)?auto\b/i.test(prompt) && !templateStopsBatches(template);
  return [
    'Investigate and coordinate this step in the current session. Preserve requirements and loop reporting. Do not emit wave plans.',
    execute ? 'Use isolated delegated writers for independent edits and review the integration before reporting completion. Never auto-land.'
      : 'Planning only. Return an inline proposal for approval. Do not launch writers, edit or land changes.',
    prompt.replace(command,'').trim(),
  ].join('\n');
}

async function runCoordinatorTurn({ db, api, goalId, engine = 'claude', reviewCards = 'auto', whenIdleOpts, runner = null, stdout, signal, now = () => Date.now(), onError = () => {}, onPhase = () => {} }) {
  const goal = getGoal(db, goalId);
  const { loop, template } = loadLoopForGoal(db, goalId);
  if (!goal || !loop) return;

  const runningSessionIds = () =>
    db
      .prepare("SELECT id FROM sessions WHERE status = 'running'")
      .all()
      .map((s) => s.id);
  tryLedger(stdout, goal.id, () => reconcileLoopLedger(db, goal.id, { liveSessionIds: runningSessionIds() }));

  if (loop.consecutiveFailures >= 2) {
    pauseGoalLoop(
      db,
      goal,
      loop,
      `loop paused after ${loop.consecutiveFailures} consecutive failures`,
      { kind: 'coordinator', sessionId: loop.coordinatorSessionId ?? null, now },
    );
    return;
  }

  let notes = [];
  try {
    notes = recentUserNotes(db, goal.id, 10);
  } catch {
    notes = [];
  }
  const recentSessions = listGoalSessions(db, goal.id, { includeClosed: false }).slice(0, 5);
  const trigger = loop.state?.resumedByUser ? 'resumed' : 'autopilot';
  const followUp = buildFollowUpSincePause(db, loop);
  let prs = [];
  try {
    prs = visiblePrs(listGoalPrs(db, goal.id));
  } catch {
    prs = [];
  }
  let factsMap = {};
  try {
    factsMap = listGoalFacts(db, goal.id);
  } catch {
    factsMap = {};
  }
  let goalJobs = [];
  try {
    goalJobs = listGoalJobs(db, goal.id).filter((j) => !j.archivedAt);
  } catch {
    goalJobs = [];
  }
  let cycle = null;
  try {
    const statuses = cycleStatus(db, goal.id, {
      cycles: template?.cycles ?? [],
      steps: template?.steps ?? [],
    });
    cycle = pickActiveCycleForPrompt(statuses);
  } catch {
    cycle = null;
  }
  const coordinatorPrompt = buildCoordinatorPrompt({
    goal,
    loop,
    template,
    trigger,
    notes,
    recentSessions,
    ledger: tryLedger(stdout, goal.id, () => getLoopLedger(db, goal.id)),
    followUp,
    prs,
    facts: formatGoalFactsForPrompt(factsMap),
    goalJobs,
    cycle,
    reviewCards,
  });

  let coordSessionId = loop.coordinatorSessionId;
  onPhase('coordinator', coordSessionId ?? null);
  try {
    const existingCoord = coordSessionId ? getSession(db, coordSessionId) : null;
    if (existingCoord && existingCoord.status !== 'closed') {
      await api.sendMessage(coordSessionId, coordinatorPrompt, {
        author: 'system',
        brainGoalId: goal.id,
      });
    } else {
      const created = await api.createSession({
        prompt: coordinatorPrompt,
        project: goal.project ?? null,
        engine,
        origin: 'coordinator',
        author: 'system',
        brainGoalId: goal.id,
      });
      coordSessionId = created?.id ?? null;
      if (coordSessionId) {
        updateGoalLoopState(db, goal.id, { coordinatorSessionId: coordSessionId });
      }
    }
  } catch (err) {
    const msg = err?.message ?? String(err);
    writeLog(stdout, `worker: coordinator turn for goal #${goal.id} failed: ${msg}`);
    onError(msg);
    recordLoopFailure(db, goal, loop, msg, stdout, {
      kind: 'coordinator',
      sessionId: coordSessionId ?? null,
      now,
    });
    await waitFor(api, [coordSessionId], { whenIdleOpts, signal, runner });
    return;
  }

  await waitFor(api, [coordSessionId], { whenIdleOpts, signal, runner });
  // A turn cut short by shutdown has no verdict: it must not pause the loop or count as a failure.
  if (signal?.aborted) return;

  const coordSession = coordSessionId ? getSession(db, coordSessionId) : null;
  if (!coordSession || coordSession.status === 'error') {
    onError('coordinator session errored');
    recordLoopFailure(db, goal, loop, 'coordinator session errored', stdout, {
      kind: 'coordinator',
      sessionId: coordSessionId ?? null,
      now,
    });
    return;
  }

  const decision = parseLoopDecision(coordSession.last);
  if (!decision.ok) {
    recordLoopFailure(db, goal, loop, decision.reason || 'invalid coordinator decision', stdout, {
      forcePause: true,
      kind: 'coordinator',
      sessionId: coordSessionId ?? null,
      now,
    });
    return;
  }

  const latestLoop = loadLoopForGoal(db, goal.id).loop ?? loop;
  const prevStep = latestLoop.currentStep ?? 0;
  const nextStep = decision.step ?? prevStep;
  const normalizedSteps = normalizeTemplateSteps(template?.steps ?? []);
  // Kept on the loop so a batch launched on a later tick is filed under this step.
  // Resume instructions have now reached the coordinator, so they are not repeated next turn.
  const hadResumeInstructions = Boolean(loop.state && Object.hasOwn(loop.state, 'resumeInstructions'));
  const prevStepKey = latestLoop.state?.stepKey ?? loop.state?.stepKey ?? normalizedSteps[prevStep]?.key ?? null;
  const nextStepKey = decision.stepKey ?? normalizedSteps[nextStep]?.key ?? null;
  const resolvedStepKey = decision.stepKey ?? nextStepKey;
  const goingBack = typeof prevStep === 'number' && typeof nextStep === 'number' && nextStep < prevStep;
  const nextFailures =
    decision.action === 'retry' && !goingBack ? (latestLoop.consecutiveFailures ?? 0) + 1 : 0;
  const baseSet = { stepKey: resolvedStepKey };
  const baseRemove = hadResumeInstructions ? ['resumeInstructions'] : [];

  // Raw entries, so an omitted summary keeps the one already saved.
  tryLedger(stdout, goal.id, () => applyProgressUpdates(db, goal.id, decision.data?.progress));
  // Then catch up anything the coordinator left open: steps the loop has moved past (or all of
  // them once it says done). `stop`/`escalate` abandon or hand off, so they settle nothing.
  if (decision.action !== 'stop' && decision.action !== 'escalate') {
    tryLedger(stdout, goal.id, () => {
      const settled = settleLoopLedger(db, goal.id, {
        finished: decision.action === 'done',
        throughKey: decision.stepKey ?? null,
        throughIndex: decision.step ?? latestLoop.currentStep ?? null,
        liveSessionIds: runningSessionIds(),
      });
      if (settled.length) writeLog(stdout, `worker: goal #${goal.id} ledger caught up: ${settled.join(', ')} done`);
    });
  }

  const decisionAction = {
    action: decision.action,
    effects: decision.effects ?? undefined,
    nextPrompt: decision.nextPrompt,
    reason: decision.reason,
    consecutiveFailures: nextFailures,
  };
  // Stops the human cleared on resume let the step that does that action run once; the approval
  // text the coordinator echoes into nextPrompt ("Jorge approved the commit") must not re-fire it.
  const approvedStops = normalizeStopKeys(latestLoop.state?.approvedStops);
  const stopHits = matchedHardStops(decisionAction, template?.hardStops ?? [], { approved: approvedStops });
  const hitHardStop = stopHits.length > 0;

  const met = collectGoalMetLabels(db, goal.id, latestLoop);
  const hasUnmetWaitFor =
    Array.isArray(decision.waitFor) && decision.waitFor.length > 0 && !waitSatisfied(decision.waitFor, met);

  if (
    hasUnmetWaitFor &&
    !hitHardStop &&
    decision.action !== 'stop' &&
    decision.action !== 'escalate' &&
    decision.action !== 'done' &&
    nextFailures < 2
  ) {
    const pauseReason = decision.reason || `waiting for: ${decision.waitFor.join(', ')}`;
    pauseGoalLoop(db, goal, latestLoop, pauseReason, {
      consecutiveFailures: nextFailures,
      currentStep: nextStep,
      lastDecision: decision.action,
      kind: 'wait',
      sessionId: coordSessionId ?? null,
      set: { ...baseSet, waitFor: decision.waitFor },
      remove: baseRemove,
      now,
    });
    writeLog(stdout, `worker: goal #${goal.id} paused (${pauseReason})`);
    return;
  }

  if (
    hitHardStop ||
    decision.requiresApproval ||
    decision.action === 'pause' ||
    decision.action === 'stop' ||
    decision.action === 'escalate' ||
    decision.action === 'done' ||
    nextFailures >= 2
  ) {
    const pauseReason =
      nextFailures >= 2
        ? `loop paused after ${nextFailures} consecutive failures`
        : hitHardStop
          ? `hard stop matched: ${decision.nextPrompt || decision.reason || decision.action}`
          : decision.reason || `coordinator requested ${decision.action}`;
    // The stops this pause asks the human about; resuming approves exactly these for one step.
    // A coordinator that pauses on its own ("ready to commit Task 1") names them in its decision too.
    const pendingStops = hitHardStop
      ? stopHits
      : matchedHardStops(decisionAction, template?.hardStops ?? [], { approved: approvedStops });
    pauseGoalLoop(db, goal, latestLoop, pauseReason, {
      consecutiveFailures: nextFailures,
      currentStep: nextStep,
      lastDecision: decision.action,
      kind: 'coordinator',
      sessionId: coordSessionId ?? null,
      set: {
        ...baseSet,
        pendingStops: pendingStops.filter((k) => k !== FAILURE_STOP_KEY),
      },
      remove: baseRemove,
      now,
    });
    writeLog(stdout, `worker: goal #${goal.id} paused (${pauseReason})`);
    return;
  }

  if ((nextStepKey && prevStepKey && nextStepKey !== prevStepKey) || nextStep !== prevStep) {
    let recentOrigins = new Map();
    try {
      recentOrigins = getSessionOrigins(db, recentSessions.map((s) => s.id));
    } catch {
      recentOrigins = new Map();
    }
    const stepSession =
      recentSessions.find((s) => {
        if (s.id === coordSessionId || s.id === loop.coordinatorSessionId) return false;
        const origin = recentOrigins.get(s.id)?.origin ?? null;
        return origin !== 'coordinator' && origin !== 'job';
      }) ?? null;
    const transition = onStepTransition(db, goal.id, {
      cycles: template?.cycles ?? [],
      steps: template?.steps ?? [],
      fromKey: prevStepKey,
      toKey: nextStepKey,
      outcomeText: stepSession?.last ?? null,
      facts: flattenGoalFacts(factsMap, latestLoop),
      now: new Date(now()).toISOString(),
    });
    if (transition.action === 'pause') {
      pauseGoalLoop(db, goal, latestLoop, transition.reason || 'round cap reached', {
        consecutiveFailures: nextFailures,
        currentStep: nextStep,
        lastDecision: decision.action,
        kind: transition.kind || 'round_cap',
        sessionId: coordSessionId ?? null,
        set: baseSet,
        remove: baseRemove,
        now,
      });
      writeLog(stdout, `worker: goal #${goal.id} paused (${transition.reason || 'round cap reached'})`);
      return;
    }
  }

  if (Array.isArray(decision.jobs) && decision.jobs.length > 0) {
    const nowSec = Math.floor(now() / 1000);
    const isoNow = new Date(nowSec * 1000).toISOString();
    const stepSlug = nextStepKey || `step-${nextStep}`;
    for (const rawJob of decision.jobs) {
      if (!rawJob || typeof rawJob !== 'object') continue;
      const rawName =
        (typeof rawJob.name === 'string' && rawJob.name.trim()) ||
        (typeof rawJob.id === 'string' && rawJob.id.trim()) ||
        'job';
      const fullName = rawName.startsWith(`goal-${goal.id}-`)
        ? rawName
        : `goal-${goal.id}-${stepSlug}-${rawName}`;
      upsertGoalJob(db, {
        name: fullName,
        goalId: goal.id,
        stepKeys: nextStepKey ? [nextStepKey] : [],
        source: 'coordinator',
        prompt: typeof rawJob.prompt === 'string' ? rawJob.prompt.trim() : null,
        kind: typeof rawJob.kind === 'string' && rawJob.kind.trim() ? rawJob.kind.trim() : 'agent',
        everyMin: Number.isFinite(Number(rawJob.everyMin)) ? Number(rawJob.everyMin) : 60,
        approved: false,
        enabled: false,
        expiresAt: nowSec + 7 * 24 * 60 * 60,
        now: isoNow,
      });
    }
    const pendingCoordJobs = listGoalJobs(db, goal.id).filter(
      (j) => j.source === 'coordinator' && !j.archivedAt && !j.approved,
    );
    if (pendingCoordJobs.length > 0) {
      pauseForPendingJobs(db, goal, { ...latestLoop, currentStep: nextStep }, pendingCoordJobs, {
        stdout,
        now,
        set: baseSet,
        remove: baseRemove,
      });
      return;
    }
  }

  // A launched step uses up the approvals; a turn that launches nothing keeps them for the next one.
  patchGoalLoopState(db, goal.id, {
    currentStep: nextStep,
    consecutiveFailures: nextFailures,
    set: {
      ...baseSet,
      paused: false,
      pauseReason: null,
      resumedByUser: false,
      lastDecision: decision.action,
    },
    remove: [
      ...baseRemove,
      'pause',
      'pendingStops',
      'waitFor',
      ...(decision.nextPrompt ? ['approvedStops'] : []),
    ],
  });

  if (decision.nextPrompt) {
    const stepKey = decision.stepKey ?? normalizedSteps[nextStep]?.key;
    const targetStep =
      (stepKey ? normalizedSteps.find((s) => s.key === stepKey) : null) ??
      normalizedSteps[nextStep] ??
      null;
    const stepEffects = Array.isArray(decision.effects)
      ? decision.effects
      : Array.isArray(targetStep?.effects)
        ? targetStep.effects
        : null;
    // Set while a started step still needs its finish recorded.
    let openStepKey = null;
    let stepSessionId = null;
    const finishStep = (ok) => {
      if (!openStepKey) return;
      const key = openStepKey;
      openStepKey = null;
      tryLedger(stdout, goal.id, () => recordStepFinished(db, goal.id, key, { ok }));
    };
    try {
      const started = await api.startForGoal(goal.id, {
        prompt: coordinatorStepPrompt(decision.nextPrompt,template),
        engine,
        ...(Array.isArray(stepEffects) ? { stepEffects } : {}),
        origin: 'loop_step',
        ...(stepKey ? { stepKey } : {}),
        author: 'system',
      });
      stepSessionId = started?.id ?? null;
      onPhase('step', stepSessionId);
      if (stepKey && stepSessionId) {
        openStepKey = stepKey;
        tryLedger(stdout, goal.id, () =>
          recordStepStarted(db, goal.id, stepKey, { sessionId: stepSessionId }),
        );
      }
      await waitFor(api, [stepSessionId], { whenIdleOpts, signal, runner });
      // An aborted step stays open; the next reconcile marks it interrupted.
      if (signal?.aborted) return;
      const stepSession = stepSessionId ? getSession(db, stepSessionId) : null;
      if (stepSession?.status === 'error') {
        finishStep(false);
        const postStepLoop = loadLoopForGoal(db, goal.id).loop ?? latestLoop;
        recordLoopFailure(db, goal, postStepLoop, 'step session errored', stdout, {
          currentStep: nextStep,
          kind: 'step',
          sessionId: stepSessionId,
          now,
        });
      } else {
        const outcomes = parseLoopOutcomes(stepSession?.last);
        const matchedOutcome = matchesOutcomeStop(outcomes, template?.hardStops ?? []);
        finishStep(Boolean(stepSession) && !matchedOutcome);
        if (matchedOutcome) {
          const postStepLoop = loadLoopForGoal(db, goal.id).loop ?? latestLoop;
          const pauseReason = `step reported outcome: ${matchedOutcome}`;
          pauseGoalLoop(db, goal, postStepLoop, pauseReason, {
            currentStep: nextStep,
            lastDecision: 'pause',
            kind: 'step',
            sessionId: stepSessionId,
            now,
          });
          writeLog(stdout, `worker: goal #${goal.id} paused (${pauseReason})`);
        }
      }
    } catch (err) {
      await waitFor(api, [stepSessionId], { whenIdleOpts, signal, runner });
      finishStep(false);
      const postStepLoop = loadLoopForGoal(db, goal.id).loop ?? latestLoop;
      const msg = err?.message ?? String(err);
      writeLog(stdout, `worker: goal #${goal.id} step failed: ${msg}`);
      onError(msg);
      recordLoopFailure(db, goal, postStepLoop, msg, stdout, {
        currentStep: nextStep,
        kind: 'step',
        sessionId: stepSessionId,
        now,
      });
    }
  }
}

/**
 * Runs the unattended background worker loop (or a single tick when `once: true`).
 * When `maxParallelGoals === 1`, processes one session at a time across `planGoals` and
 * `dueRunnableJobs`. When `maxParallelGoals > 1`, runs non-conflicting goal plans concurrently
 * in bounded lanes alongside a separate `'jobs'` lane. Always skips ticks whenever Relie
 * Desktop is `reachable()`.
 */
export async function runWorker({
  db,
  workspace = null,
  once = false,
  signal = null,
  stdout = process.stdout,
  tickMs = DEFAULT_TICK_MS,
  retroAutoMs = DEFAULT_RETRO_AUTO_MS,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  maxStepsPerGoal = DEFAULT_MAX_STEPS_PER_GOAL,
  maxParallelGoals = readMaxParallelGoals(workspace),
  whenIdleOpts = {},
  runner = null,
  env = process.env,
  now = () => Date.now(),
  pid = process.pid,
  createApiImpl = createApi,
  createStandaloneApiImpl = createStandaloneApi,
  runPluginToolImpl = runPluginTool,
} = {}) {
  if (signal?.aborted) {
    return { acquired: false, stepsByGoal: new Map(), jobsRun: 0 };
  }

  const lock = acquireWorkerLock(workspace, { now, staleLockMs, pid });
  if (!lock.acquired) {
    writeLog(stdout, 'worker: another worker holds .relie-core/worker.lock; exiting');
    return { acquired: false, stepsByGoal: new Map(), jobsRun: 0 };
  }

  const settings = readWorkspaceSettings(workspace);
  const allowAgy = settings.agyUnattended === true;
  const allowCodex = settings.codexUnattended === true;
  const configuredEngine = String(settings.engine || '').trim().toLowerCase();
  const workerEngine =
    allowAgy && configuredEngine === 'agy'
      ? 'agy'
      : allowCodex && (configuredEngine === 'codex' || configuredEngine === 'chatgpt')
        ? 'codex'
        : 'claude';
  writeLog(stdout, `worker: started (pid=${pid}, engine=${workerEngine})`);
  const desktopApi = createApiImpl({ workspace });
  const api = createStandaloneApiImpl({
    db,
    workspace,
    runner,
    env,
    unattended: {
      allowCommand: isRoutineCommand,
      ...(allowAgy ? { allowAgy } : {}),
      ...(allowCodex ? { allowCodex } : {}),
    },
  });

  const parsedMaxParallel = Number(maxParallelGoals);
  const parallelCap =
    Number.isFinite(parsedMaxParallel) && parsedMaxParallel >= 1
      ? Math.floor(parsedMaxParallel)
      : 1;
  const laneMode = parallelCap > 1;
  const goalLanes = createLaneScheduler({ max: parallelCap });
  const jobLanes = createLaneScheduler({ max: 1 });
  const settleAllLanes = async (ms) => {
    const [goalsOk, jobsOk] = await Promise.all([
      goalLanes.settleAll(ms),
      jobLanes.settleAll(ms),
    ]);
    return goalsOk && jobsOk;
  };
  let wakeSeq = 0;

  const stepsByGoal = new Map();
  const cappedGoals = new Set();
  let jobsRun = 0;
  let lastTurnKind = null;
  let recoveredInterrupted = false;
  let tickRunning = false;
  let lastRetroAutoAt = null;
  const resumeSeen = new Map();
  const errors = {};
  const activeGoals = new Map();
  const status = {
    pid,
    desktop: false,
    current: null,
    phase: null,
    phaseSessionId: null,
    phaseSince: null,
    active: [],
  };

  // Read by the UI (loop-status.mjs) to explain what the worker is doing.
  const publish = (patch = {}) => {
    Object.assign(status, patch);
    const active = [...activeGoals.values()].map((entry) => ({ ...entry }));
    const head = active[0] ?? null;
    status.active = active;
    status.current = head ? head.goalId : null;
    status.phase = head ? head.phase : null;
    status.phaseSessionId = head ? head.sessionId : null;
    status.phaseSince = head ? head.since : null;
    if (!workspace) return;
    try {
      writeFileSync(
        join(workspace, '.relie-core', 'worker-state.json'),
        JSON.stringify({ ...status, capped: [...cappedGoals], errors }),
      );
    } catch {
      // Status is informational; never stop the worker over it.
    }
  };

  const setGoalPhase = (goalId, phase, sessionId = null) => {
    activeGoals.set(goalId, {
      goalId,
      phase,
      sessionId: sessionId ?? null,
      since: new Date(now()).toISOString(),
    });
    publish();
  };

  const clearGoalPhase = (goalId) => {
    if (activeGoals.delete(goalId)) {
      publish();
    }
  };

  // Resuming a loop gives it a fresh step budget and clears its last error.
  const noteResume = (goalId) => {
    const at = loadLoopForGoal(db, goalId).loop?.state?.resumedAt ?? null;
    if (at && resumeSeen.get(goalId) !== at) {
      stepsByGoal.delete(goalId);
      cappedGoals.delete(goalId);
      delete errors[goalId];
    }
    resumeSeen.set(goalId, at);
  };

  const recoverInterruptedSessions = () => {
    if (recoveredInterrupted) return;
    recoveredInterrupted = true;
    const liveIds = new Set(runner?.sessionIds?.() ?? []);
    const resumeAfterIds = new Set(
      listGoalLoopsWithResumeAfter(db).map((item) => item.resumeAfter.sessionId.trim()),
    );
    const running = db.prepare("SELECT id FROM sessions WHERE status = 'running'").all();
    const toRecover = running.filter((s) => !liveIds.has(s.id) && !resumeAfterIds.has(s.id));
    if (toRecover.length > 0) {
      for (const s of toRecover) {
        setSessionStatus(db, s.id, 'idle');
        if (workspace) clearActivity(workspace, s.id);
      }
      writeLog(stdout, `worker: recovered ${toRecover.length} interrupted session(s) to idle`);
    }
    try {
      // Nothing is live yet in this worker, so ledger steps still running were interrupted.
      ensureLoopProgressSchema(db);
      for (const row of db.prepare('SELECT DISTINCT goal_id AS goalId FROM loop_progress').all()) {
        reconcileLoopLedger(db, row.goalId);
      }
    } catch (err) {
      writeLog(stdout, `worker: could not reconcile loop progress: ${err?.message ?? err}`);
    }
    const runningJobs = db.prepare("SELECT id FROM jobs WHERE last_status = 'running'").all();
    if (runningJobs.length > 0) {
      for (const j of runningJobs) {
        finishJob(db, j.id, 'error', 'Interrupted by worker restart', null);
      }
      writeLog(stdout, `worker: recovered ${runningJobs.length} interrupted job(s) to error`);
    }
  };

  const heartbeatMs = Math.max(50, Math.min(tickMs, Math.floor(staleLockMs / 3)));
  const heartbeatTimer = setInterval(() => lock.refresh(), heartbeatMs);
  heartbeatTimer.unref?.();
  const stopAgents = () => api.stopAll?.();
  signal?.addEventListener?.('abort', stopAgents, { once: true });

  let resumeAfterPending = false;
  const processResumeAfter = async () => {
    const items = listGoalLoopsWithResumeAfter(db);
    resumeAfterPending = false;
    if (items.length === 0) return 0;
    let resumed = 0;

    const waitingSessions = new Set(
      workspace ? listPendingApprovals(workspace).map((a) => a.sessionId) : [],
    );
    const liveIds = new Set(runner?.sessionIds?.() ?? []);

    for (const { goalId, loop, resumeAfter } of items) {
      if (signal?.aborted) break;
      if (laneMode && goalLanes.has(goalId)) continue;
      const sid = resumeAfter.sessionId.trim();
      const session = getSession(db, sid);

      if (session?.status === 'running' || liveIds.has(sid) || waitingSessions.has(sid)) {
        resumeAfterPending = true;
        continue;
      }

      if (!session || session.status === 'error') {
        const pauseReason = `follow-up in ${sid} errored`;
        patchGoalLoopState(db, goalId, {
          set: { paused: true, pauseReason },
          remove: ['resumeAfter'],
        });
        writeLog(stdout, `worker: goal #${goalId} paused (${pauseReason})`);
        continue;
      }

      if (parseLoopQuestions(session.last)) {
        patchGoalLoopState(db, goalId, {
          set: { paused: true },
          remove: ['resumeAfter'],
        });
        writeLog(stdout, `worker: goal #${goalId} staying paused (follow-up in ${sid} has <loop-questions>)`);
        continue;
      }

      patchGoalLoopState(db, goalId, { remove: ['resumeAfter'] });
      try {
        await api.resumeGoal?.(goalId);
        resumed += 1;
        writeLog(stdout, `worker: goal #${goalId} resumed after follow-up in ${sid}`);
      } catch (err) {
        const msg = err?.message ?? String(err);
        errors[goalId] = msg;
        writeLog(stdout, `worker: goal #${goalId} auto-resume failed: ${msg}`);
      }
    }
    return resumed;
  };

  // A proposal held by a hard stop names the stops a resume will approve for it.
  const notePlannerStops = (goalId, stops) => {
    const pending = stops.filter((k) => k !== FAILURE_STOP_KEY);
    if (pending.length === 0) return;
    try {
      const { loop } = loadLoopForGoal(db, goalId);
      if (!loop) return;
      const current = Array.isArray(loop.state?.pendingStops) ? loop.state.pendingStops : [];
      if (current.length === pending.length && pending.every((k) => current.includes(k))) return;
      patchGoalLoopState(db, goalId, { set: { pendingStops: pending } });
    } catch {
      // Best effort: without it the human just approves on the coordinator's next pause.
    }
  };

  const runGoalPlan = async (plan) => {
    const count = stepsByGoal.get(plan.goalId) ?? 0;
    stepsByGoal.set(plan.goalId, count + 1);
    delete errors[plan.goalId];
    const initialPhase =
      plan.type === 'batch' ? 'batch' : plan.type === 'review' ? 'review' : plan.proposalId != null ? 'step' : 'coordinator';
    setGoalPhase(plan.goalId, initialPhase, null);
    try {
      if (plan.type === 'batch') {
        try {
          await launchLoopBatch({ db, api, goalId: plan.goalId, planSessionId: plan.planSessionId, stdout });
        } catch (err) {
          const msg = err?.message ?? String(err);
          writeLog(stdout, `worker: goal #${plan.goalId} batch launch failed: ${msg}`);
          errors[plan.goalId] = msg;
          const goal = getGoal(db, plan.goalId);
          const { loop } = loadLoopForGoal(db, plan.goalId);
          if (goal && loop) {
            recordLoopFailure(db, goal, loop, `batch launch failed: ${msg}`, stdout, {
              kind: 'batch',
              sessionId: plan.planSessionId ?? null,
              batchId: err?.batchId ?? null,
              now,
            });
          }
        }
        return;
      }
      if (plan.type === 'review') {
        // One nudge per unreviewed edit turn; the session delegates the review itself.
        writeLog(stdout, `worker: goal #${plan.goalId} requires review of session ${plan.sessionId}`);
        setGoalPhase(plan.goalId, 'review', plan.sessionId);
        try {
          await api.sendMessage(plan.sessionId, REVIEW_REQUIRED_PROMPT, { author: 'agent' });
        } catch (err) {
          errors[plan.goalId] = err?.message ?? String(err);
          writeLog(stdout, `worker: review request for ${plan.sessionId} failed: ${errors[plan.goalId]}`);
          return;
        }
        await waitFor(api, [plan.sessionId], { whenIdleOpts, signal, runner });
        return;
      }
      if (plan.proposalId != null) {
        writeLog(stdout, `worker: running goal #${plan.goalId} proposal #${plan.proposalId} (step ${count + 1}/${maxStepsPerGoal})`);
        let failed = false;
        let failReason = '';
        let stepSessionId = null;
        try {
          const approved = await api.approveProposal(plan.proposalId);
          stepSessionId = approved?.id ?? approved?.session ?? null;
          if (stepSessionId) {
            setGoalPhase(plan.goalId, 'step', stepSessionId);
          }
        } catch (err) {
          failed = true;
          failReason = err?.message ?? String(err);
          writeLog(stdout, `worker: proposal #${plan.proposalId} failed: ${failReason}`);
        }
        await waitFor(api, [stepSessionId], { whenIdleOpts, signal, runner });
        if (signal?.aborted) return;
        const { loop } = loadLoopForGoal(db, plan.goalId);
        if (loop) {
          const latest = listGoalSessions(db, plan.goalId, { includeClosed: false })[0];
          if (failed || latest?.status === 'error') {
            const goal = getGoal(db, plan.goalId);
            if (goal) {
              recordLoopFailure(db, goal, loop, failReason || 'step session errored', stdout, {
                kind: 'step',
                sessionId: latest?.id ?? null,
                now,
              });
            }
          } else {
            // The resume that let this proposal past a hard stop is used up now that it ran.
            patchGoalLoopState(db, plan.goalId, {
              consecutiveFailures: 0,
              set: { resumedByUser: false },
              remove: ['approvedStops'],
            });
          }
        }
        return;
      }

      writeLog(stdout, `worker: running coordinator for goal #${plan.goalId} (step ${count + 1}/${maxStepsPerGoal})`);
      await runCoordinatorTurn({
        db, api, goalId: plan.goalId, engine: workerEngine,
        // Read per tick so the Review cards setting applies without restarting the worker.
        reviewCards: readReviewCardMode(workspace),
        whenIdleOpts, runner, stdout, signal, now,
        onError: (msg) => { errors[plan.goalId] = msg; },
        onPhase: (phase, sessionId) => setGoalPhase(plan.goalId, phase, sessionId ?? null),
      });
    } finally {
      clearGoalPhase(plan.goalId);
    }
  };

  const runNextGoalStep = async () => {
    const waitingSessions = new Set(
      workspace ? listPendingApprovals(workspace).map((a) => a.sessionId) : [],
    );
    const plans = planGoals(db, { waiting: (sid) => waitingSessions.has(sid), allowAgy, allowCodex });
    let startedAny = false;

    for (const plan of plans) {
      if (signal?.aborted) return startedAny;
      if (laneMode && goalLanes.has(plan.goalId)) continue;
      if (plan.type === 'pause' && Array.isArray(plan.stops)) {
        notePlannerStops(plan.goalId, plan.stops);
      }
      if (plan.type !== 'run' && plan.type !== 'batch' && plan.type !== 'review') continue;
      noteResume(plan.goalId);
      const count = stepsByGoal.get(plan.goalId) ?? 0;
      if (count >= maxStepsPerGoal) {
        if (!cappedGoals.has(plan.goalId)) {
          cappedGoals.add(plan.goalId);
          writeLog(stdout, `worker: goal #${plan.goalId} reached max ${maxStepsPerGoal} steps for this run`);
          publish();
        }
        continue;
      }

      if (!laneMode) {
        await runGoalPlan(plan);
        return true;
      }

      const keys = goalLaneKeys(db, plan.goalId);
      if (!goalLanes.canStart(plan.goalId, keys)) continue;
      const started = goalLanes.start(plan.goalId, keys, async () => {
        try {
          await runGoalPlan(plan);
        } catch (err) {
          const msg = err?.message ?? String(err);
          errors[plan.goalId] = msg;
          writeLog(stdout, `worker: goal #${plan.goalId} lane failed: ${msg}`);
        } finally {
          wakeSeq += 1;
          touchWorkerWake(workspace);
        }
      });
      if (started) {
        startedAny = true;
      }
    }

    return startedAny;
  };

  const maybeApplyGoalJobSignal = (jobId, jobName, output, sessionId = null) => {
    let goalId = null;
    try {
      goalId = db.prepare('SELECT goal_id AS goalId FROM jobs WHERE id = ?1').get(jobId)?.goalId ?? null;
    } catch {
      goalId = null;
    }
    if (goalId == null) return;
    if ((laneMode && goalLanes.has(goalId)) || hasRunningStepSession(db, goalId, runner)) return;
    const parsedSignal = parseGoalSignal(output);
    if (!parsedSignal) return;
    const { loop, template } = loadLoopForGoal(db, goalId);
    applyGoalJobSignalAndSideEffects(db, goalId, jobName, parsedSignal, {
      template,
      loop,
      sessionId,
      stdout,
      now,
    });
  };

  const runDueJobs = async () => {
    const dueJobs = dueRunnableJobs(db, Math.floor(now() / 1000));
    let ran = 0;

    for (const job of dueJobs) {
      if (signal?.aborted) break;
      const jobNowMs = now();
      const jobNowSec = Math.floor(jobNowMs / 1000);
      const nextRunAt = jobNowSec + Math.max(1, Number(job.everyMin) || 1) * 60;
      const claimed = claimJob(db, job.id, job.nextRunAt, nextRunAt, new Date(jobNowMs).toISOString());
      if (!claimed) continue;

      ran += 1;
      jobsRun += 1;
      if (job.kind === 'tool') {
        writeLog(stdout, `worker: running tool job #${job.id} (${job.name})`);
        try {
          const result = await runPluginToolImpl({
            workspace,
            ref: job.tool,
            args: job.args,
          });
          const jobStatus = result?.ok ? 'ok' : 'error';
          const output = result?.output ?? '';
          finishJob(db, job.id, jobStatus, output, null);
          if (jobStatus === 'ok') {
            maybeApplyGoalJobSignal(job.id, job.name, output, null);
          }
        } catch (err) {
          const msg = err?.message ?? String(err);
          writeLog(stdout, `worker: tool job #${job.id} (${job.name}) failed: ${msg}`);
          finishJob(db, job.id, 'error', msg, null);
        }
        continue;
      }

      writeLog(stdout, `worker: running agent job #${job.id} (${job.name})`);
      if (typeof job.prompt !== 'string' || job.prompt.trim() === '') {
        finishJob(db, job.id, 'error', 'Job prompt is empty', null);
        continue;
      }

      let sessionId = null;
      try {
        // Due jobs are user-approved, so their prompt may ask for the browser.
        const chrome = /claude-in-chrome/i.test(job.prompt);
        const created = await api.createSession({
          prompt: job.prompt,
          project: job.project ?? null,
          chrome,
          origin: 'job',
          author: 'system',
        });
        sessionId = created?.id ?? null;
        await waitFor(api, [sessionId], { whenIdleOpts, signal, runner });
        const session = sessionId ? getSession(db, sessionId) : null;
        const jobStatus = session?.status === 'error' || signal?.aborted ? 'error' : 'ok';
        const output = session?.last ?? '';
        finishJob(db, job.id, jobStatus, output, sessionId);
        if (jobStatus === 'ok') {
          maybeApplyGoalJobSignal(job.id, job.name, output, sessionId);
        }
      } catch (err) {
        const msg = err?.message ?? String(err);
        writeLog(stdout, `worker: agent job #${job.id} (${job.name}) failed: ${msg}`);
        try {
          await waitFor(api, [sessionId], { whenIdleOpts, signal, runner });
        } catch {
          // Ensure one failed job never aborts the rest of the tick.
        }
        finishJob(db, job.id, 'error', msg, sessionId);
      }
    }

    return ran > 0;
  };

  const startDueJobsLane = () => {
    if (jobLanes.has('jobs')) return false;
    const due = dueRunnableJobs(db, Math.floor(now() / 1000));
    if (due.length === 0) return false;
    if (!jobLanes.canStart('jobs', ['jobs'])) return false;
    return jobLanes.start('jobs', ['jobs'], async () => {
      try {
        await runDueJobs();
      } catch (err) {
        writeLog(stdout, `worker: jobs lane failed: ${err?.message ?? err}`);
      } finally {
        wakeSeq += 1;
        touchWorkerWake(workspace);
      }
    });
  };

  // Rate-limited: retros are slow to start, so the next check can wait.
  const maybeRunRetroAutomation = async () => {
    const t = now();
    if (lastRetroAutoAt !== null && t - lastRetroAutoAt < retroAutoMs) return;
    lastRetroAutoAt = t;
    try {
      const out = await runRetroAutomation(db, api, readRetroSettings(workspace), new Date(t).toISOString());
      for (const r of out.started) writeLog(stdout, `worker: started retro #${r.retroId} for loop #${r.loopId} (${r.reason})`);
      for (const id of out.applied) writeLog(stdout, `worker: auto-applied retro #${id}`);
    } catch (err) {
      writeLog(stdout, `worker: retro automation failed: ${err?.message ?? err}`);
    }
  };

  const runTick = async () => {
    if (tickRunning) {
      writeLog(stdout, 'worker: previous tick still running; skipping tick');
      return false;
    }
    tickRunning = true;
    try {
      lock.refresh();

      const desktop = await desktopApi.reachable();
      publish({ desktop });
      if (desktop) {
        writeLog(stdout, 'worker: Desktop is reachable; skipping tick');
        return false;
      }

      if (!laneMode && runner?.busy?.()) {
        writeLog(stdout, 'worker: runner is busy; skipping tick');
        return false;
      }

      recoverInterruptedSessions();
      const resumed = (await processResumeAfter()) > 0;
      if (signal?.aborted) return false;
      let resetResumed = false;
      try {
        const due = recoverWaitingTasks(db, {
          nowMs: now(),
          now: new Date(now()).toISOString(),
          workerId: `worker:${pid}`,
          onClaim: (claim) => {
            const taskId = claim.checkpoint?.taskId;
            const batchId = claim.checkpoint?.batchId;
            if (!taskId || !batchId) return;
            const row = db.prepare('SELECT status FROM batch_tasks WHERE id = ?1').get(taskId);
            if (!row || row.status !== 'waiting_reset') return;
            const ts = new Date(now()).toISOString();
            db.prepare("UPDATE batch_tasks SET status = 'queued', error = NULL, updated_at = ?1 WHERE id = ?2").run(ts, taskId);
            db.prepare("UPDATE batches SET status = 'running', updated_at = ?1 WHERE id = ?2 AND status = 'waiting_reset'").run(ts, batchId);
            writeLog(stdout, `worker: resumed task #${taskId} in batch #${batchId} after reset`);
          },
        });
        resetResumed = due.claimed.length > 0;
      } catch (err) {
        writeLog(stdout, `worker: reset recovery check failed: ${err?.message ?? err}`);
      }
      reconcileGoalLoops(db, { runner, stdout, now, lanes: laneMode ? goalLanes : null });
      await maybeRunRetroAutomation();

      if (laneMode) {
        const startedGoals = await runNextGoalStep();
        const startedJobs = startDueJobsLane();
        if (startedGoals) lastTurnKind = 'goal';
        else if (startedJobs) lastTurnKind = 'job';
        return startedGoals || startedJobs || resumed || resetResumed;
      }

      // Reserve a slot for due jobs after a goal step so neither goals nor jobs can starve the other.
      if (lastTurnKind === 'goal') {
        if (await runDueJobs()) {
          lastTurnKind = 'job';
          return true;
        }
        if (await runNextGoalStep()) {
          lastTurnKind = 'goal';
          return true;
        }
        return resumed || resetResumed;
      }

      if (await runNextGoalStep()) {
        lastTurnKind = 'goal';
        return true;
      }
      if (await runDueJobs()) {
        lastTurnKind = 'job';
        return true;
      }
      return resumed || resetResumed;
    } finally {
      tickRunning = false;
    }
  };

  const settleBeforeExit = () => {
    if (!laneMode) return Promise.resolve(true);
    if (!signal) return settleAllLanes();
    if (signal.aborted) return settleAllLanes(5000);
    return new Promise((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        settleAllLanes(5000).then(resolve);
      };
      signal.addEventListener?.('abort', onAbort, { once: true });
      settleAllLanes().then((res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.('abort', onAbort);
        resolve(res);
      });
    });
  };

  try {
    if (once) {
      await runTick();
      await settleBeforeExit();
      await api.whenIdle(whenIdleOpts);
      // Warm pooled ACP clients (agy) are child processes: close them, or `worker --once` never exits.
      api.shutdown?.();
      return { acquired: true, stepsByGoal, jobsRun };
    }

    const wakePath = workspace ? workerWakePath(workspace) : null;
    while (!signal?.aborted) {
      let didWork = false;
      const seqBeforeTick = wakeSeq;
      try {
        didWork = (await runTick()) === true;
      } catch (err) {
        // One bad tick must not end the worker for the rest of the session.
        const msg = err?.message ?? String(err);
        if (status.current != null) errors[status.current] = msg;
        writeLog(stdout, `worker: tick failed: ${msg}`);
      }
      if (signal?.aborted) break;
      // Work usually leads to more work (the next loop step), so check again almost at once.
      const waitMs =
        didWork || (laneMode && wakeSeq !== seqBeforeTick)
          ? Math.min(BUSY_TICK_MS, tickMs)
          : resumeAfterPending
            ? Math.min(RESUME_AFTER_POLL_MS, tickMs)
            : tickMs;
      publish({ nextTickAt: new Date(now() + waitMs).toISOString() });
      await sleepUntilWake(waitMs, signal, wakePath);
    }
    return { acquired: true, stepsByGoal, jobsRun };
  } finally {
    if (laneMode) {
      await settleAllLanes(5000);
    }
    clearInterval(heartbeatTimer);
    signal?.removeEventListener?.('abort', stopAgents);
    lock.release();
  }
}
