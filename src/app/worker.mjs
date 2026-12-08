import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRoutineCommand } from '../domain/command-policy.mjs';
import {
  buildCoordinatorPrompt,
  matchesHardStop,
  matchesOutcomeStop,
  parseLoopDecision,
  parseLoopOutcomes,
} from '../domain/coordinator.mjs';
import { isClosed } from '../domain/goals.mjs';
import { normalizeTemplateSteps } from '../domain/loop-ledger.mjs';
import { clearActivity } from '../infra/activity.mjs';
import { createApi } from '../infra/api.mjs';
import { listPendingApprovals } from '../infra/approvals-store.mjs';
import { filterUserGoalNotes, getGoal, goalEvents, setGoalStatus } from '../infra/db/goals.mjs';
import { claimJob, dueAgentJobs, finishJob } from '../infra/db/jobs.mjs';
import { ensureLoopProgressSchema } from '../infra/db/loop-progress.mjs';
import { getGoalLoop, getLoopTemplate, updateGoalLoopState } from '../infra/db/loops.mjs';
import { ensureMemoriesSchema, listMemories } from '../infra/db/memories.mjs';
import { ensurePostmortemsSchema, listPostmortems } from '../infra/db/postmortems.mjs';
import { getSession, listGoalSessions, setStatus as setSessionStatus } from '../infra/db/sessions.mjs';
import { readWorkspaceSettings } from '../infra/settings.mjs';
import { createStandaloneApi } from '../infra/standalone-api.mjs';
import { planGoals } from './autopilot.mjs';
import { listBatchPlans, openBatchDraft } from './batch-draft.mjs';
import {
  applyProgressUpdates,
  getLoopLedger,
  reconcileLoopLedger,
  recordBatchLaunched,
  recordStepFinished,
  recordStepStarted,
  settleLoopLedger,
} from './loop-ledger.mjs';
import { batchLaunchRequest } from './views/batch.mjs';

const DEFAULT_TICK_MS = 30_000;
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

function pauseGoalLoop(db, goal, loop, reason, { consecutiveFailures, currentStep, lastDecision } = {}) {
  const nextState = {
    ...(loop.state && typeof loop.state === 'object' ? loop.state : {}),
    paused: true,
    pauseReason: reason,
  };
  if (lastDecision !== undefined) {
    nextState.lastDecision = lastDecision;
  }
  const patch = { state: nextState };
  if (consecutiveFailures !== undefined) patch.consecutiveFailures = consecutiveFailures;
  if (currentStep !== undefined) patch.currentStep = currentStep;
  updateGoalLoopState(db, goal.id, patch);
  // A coordinator that says the goal is met waits for you to confirm (closing a goal is a hard stop);
  // every other pause is a block.
  const to = lastDecision === 'done' ? 'waiting' : 'blocked';
  if (!isClosed(goal.status) && goal.status !== to) {
    setGoalStatus(db, goal.id, to, { reason });
  }
}

function recordLoopFailure(db, goal, loop, reason, stdout, { currentStep, forcePause = false } = {}) {
  const nextFailures = (loop.consecutiveFailures ?? 0) + 1;
  if (forcePause || nextFailures >= 2) {
    const pauseReason =
      nextFailures >= 2 ? `loop paused after ${nextFailures} consecutive failures` : reason;
    pauseGoalLoop(db, goal, loop, pauseReason, {
      consecutiveFailures: nextFailures,
      currentStep,
    });
    writeLog(stdout, `worker: goal #${goal.id} paused (${pauseReason})`);
    return nextFailures;
  }
  const patch = { consecutiveFailures: nextFailures };
  if (currentStep !== undefined) patch.currentStep = currentStep;
  updateGoalLoopState(db, goal.id, patch);
  return nextFailures;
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

function loadCoordinatorContext(db, goal) {
  let memories = [];
  try {
    ensureMemoriesSchema(db);
    memories = listMemories(db, { project: goal.project ?? null });
  } catch {
    memories = [];
  }

  let postmortems = [];
  try {
    ensurePostmortemsSchema(db);
    const seen = new Set();
    const add = (rows) => {
      for (const row of rows) {
        if (!seen.has(row.id)) {
          seen.add(row.id);
          postmortems.push(row);
        }
      }
    };
    add(listPostmortems(db, { goalId: goal.id, status: ['active', 'evaluated'], limit: 10 }));
    if (goal.project) {
      add(listPostmortems(db, { project: goal.project, status: ['active', 'evaluated'], limit: 5 }));
    }
  } catch {
    postmortems = [];
  }

  return { memories, postmortems };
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

async function runCoordinatorTurn({ db, api, goalId, engine = 'claude', whenIdleOpts, stdout, signal, onError = () => {} }) {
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
    );
    return;
  }

  const { memories, postmortems } = loadCoordinatorContext(db, goal);
  let notes = [];
  try {
    notes = filterUserGoalNotes(goalEvents(db, goal.id, { limit: 15 }));
  } catch {
    notes = [];
  }
  const recentSessions = listGoalSessions(db, goal.id, { includeClosed: false }).slice(0, 5);
  const trigger = loop.state?.resumedByUser ? 'resumed' : 'autopilot';
  const coordinatorPrompt = buildCoordinatorPrompt({
    goal,
    loop,
    template,
    trigger,
    memories,
    postmortems,
    notes,
    recentSessions,
    ledger: tryLedger(stdout, goal.id, () => getLoopLedger(db, goal.id)),
  });

  let coordSessionId = loop.coordinatorSessionId;
  try {
    const existingCoord = coordSessionId ? getSession(db, coordSessionId) : null;
    if (existingCoord && existingCoord.status !== 'closed') {
      await api.sendMessage(coordSessionId, coordinatorPrompt);
    } else {
      const created = await api.createSession({
        prompt: coordinatorPrompt,
        project: goal.project ?? null,
        engine,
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
    recordLoopFailure(db, goal, loop, msg, stdout);
    await api.whenIdle(whenIdleOpts);
    return;
  }

  await api.whenIdle(whenIdleOpts);
  // A turn cut short by shutdown has no verdict: it must not pause the loop or count as a failure.
  if (signal?.aborted) return;

  const coordSession = coordSessionId ? getSession(db, coordSessionId) : null;
  if (!coordSession || coordSession.status === 'error') {
    onError('coordinator session errored');
    recordLoopFailure(db, goal, loop, 'coordinator session errored', stdout);
    return;
  }

  const decision = parseLoopDecision(coordSession.last);
  if (!decision.ok) {
    recordLoopFailure(db, goal, loop, decision.reason || 'invalid coordinator decision', stdout, {
      forcePause: true,
    });
    return;
  }

  // Kept on the loop so a batch launched on a later tick is filed under this step.
  // Resume instructions have now reached the coordinator, so they are not repeated next turn.
  const { resumeInstructions: _consumed, ...keptState } = loop.state ?? {};
  loop.state = { ...keptState, stepKey: decision.stepKey };
  // Raw entries, so an omitted summary keeps the one already saved.
  tryLedger(stdout, goal.id, () => applyProgressUpdates(db, goal.id, decision.data?.progress));
  // Then catch up anything the coordinator left open: steps the loop has moved past (or all of
  // them once it says done). `stop`/`escalate` abandon or hand off, so they settle nothing.
  if (decision.action !== 'stop' && decision.action !== 'escalate') {
    tryLedger(stdout, goal.id, () => {
      const settled = settleLoopLedger(db, goal.id, {
        finished: decision.action === 'done',
        throughKey: decision.stepKey ?? null,
        throughIndex: decision.step ?? loop.currentStep ?? null,
        liveSessionIds: runningSessionIds(),
      });
      if (settled.length) writeLog(stdout, `worker: goal #${goal.id} ledger caught up: ${settled.join(', ')} done`);
    });
  }

  const nextFailures = decision.action === 'retry' ? (loop.consecutiveFailures ?? 0) + 1 : 0;
  const nextStep = decision.step ?? loop.currentStep;
  const hitHardStop = matchesHardStop(
    {
      action: decision.action,
      effects: decision.effects ?? undefined,
      nextPrompt: decision.nextPrompt,
      reason: decision.reason,
      consecutiveFailures: nextFailures,
    },
    template?.hardStops ?? [],
  );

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
    pauseGoalLoop(db, goal, loop, pauseReason, {
      consecutiveFailures: nextFailures,
      currentStep: nextStep,
      lastDecision: decision.action,
    });
    writeLog(stdout, `worker: goal #${goal.id} paused (${pauseReason})`);
    return;
  }

  updateGoalLoopState(db, goal.id, {
    currentStep: nextStep,
    consecutiveFailures: nextFailures,
    state: {
      ...(loop.state && typeof loop.state === 'object' ? loop.state : {}),
      paused: false,
      pauseReason: null,
      resumedByUser: false,
      lastDecision: decision.action,
    },
  });

  if (decision.nextPrompt) {
    const stepKey = decision.stepKey ?? normalizeTemplateSteps(template?.steps)[nextStep]?.key;
    // Set while a started step still needs its finish recorded.
    let openStepKey = null;
    const finishStep = (ok) => {
      if (!openStepKey) return;
      const key = openStepKey;
      openStepKey = null;
      tryLedger(stdout, goal.id, () => recordStepFinished(db, goal.id, key, { ok }));
    };
    try {
      const started = await api.startForGoal(goal.id, {
        prompt: decision.nextPrompt,
        engine,
        ...(Array.isArray(decision.effects) ? { stepEffects: decision.effects } : {}),
      });
      if (stepKey && started?.id) {
        openStepKey = stepKey;
        tryLedger(stdout, goal.id, () =>
          recordStepStarted(db, goal.id, stepKey, { sessionId: started.id }),
        );
      }
      await api.whenIdle(whenIdleOpts);
      // An aborted step stays open; the next reconcile marks it interrupted.
      if (signal?.aborted) return;
      const stepSession = started?.id ? getSession(db, started.id) : null;
      if (stepSession?.status === 'error') {
        finishStep(false);
        const latestLoop = loadLoopForGoal(db, goal.id).loop ?? loop;
        recordLoopFailure(db, goal, latestLoop, 'step session errored', stdout, {
          currentStep: nextStep,
        });
      } else {
        const outcomes = parseLoopOutcomes(stepSession?.last);
        const matchedOutcome = matchesOutcomeStop(outcomes, template?.hardStops ?? []);
        finishStep(Boolean(stepSession) && !matchedOutcome);
        if (matchedOutcome) {
          const latestLoop = loadLoopForGoal(db, goal.id).loop ?? loop;
          const pauseReason = `step reported outcome: ${matchedOutcome}`;
          pauseGoalLoop(db, goal, latestLoop, pauseReason, {
            currentStep: nextStep,
            lastDecision: 'pause',
          });
          writeLog(stdout, `worker: goal #${goal.id} paused (${pauseReason})`);
        }
      }
    } catch (err) {
      await api.whenIdle(whenIdleOpts);
      finishStep(false);
      const latestLoop = loadLoopForGoal(db, goal.id).loop ?? loop;
      const msg = err?.message ?? String(err);
      writeLog(stdout, `worker: goal #${goal.id} step failed: ${msg}`);
      onError(msg);
      recordLoopFailure(db, goal, latestLoop, msg, stdout, { currentStep: nextStep });
    }
  }
}

/**
 * Runs the unattended background worker loop (or a single tick when `once: true`).
 * Processes one session at a time across `planGoals` and `dueAgentJobs`,
 * reserving a slot for due jobs after each goal step so neither goals nor jobs
 * can starve the other, and skipping ticks whenever Relie Desktop is `reachable()`.
 */
export async function runWorker({
  db,
  workspace = null,
  once = false,
  signal = null,
  stdout = process.stdout,
  tickMs = DEFAULT_TICK_MS,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  maxStepsPerGoal = DEFAULT_MAX_STEPS_PER_GOAL,
  whenIdleOpts = {},
  runner = null,
  env = process.env,
  now = () => Date.now(),
  pid = process.pid,
  createApiImpl = createApi,
  createStandaloneApiImpl = createStandaloneApi,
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
  const workerEngine =
    allowAgy && String(settings.engine || '').toLowerCase() === 'agy' ? 'agy' : 'claude';
  writeLog(stdout, `worker: started (pid=${pid}, engine=${workerEngine})`);
  const desktopApi = createApiImpl({ workspace });
  const api = createStandaloneApiImpl({
    db,
    workspace,
    runner,
    env,
    unattended: { allowCommand: isRoutineCommand, ...(allowAgy ? { allowAgy } : {}) },
  });

  const stepsByGoal = new Map();
  const cappedGoals = new Set();
  let jobsRun = 0;
  let lastTurnKind = null;
  let recoveredInterrupted = false;
  let tickRunning = false;
  const resumeSeen = new Map();
  const errors = {};
  const status = { pid, desktop: false, current: null };

  // Read by the UI (loop-status.mjs) to explain what the worker is doing.
  const publish = (patch = {}) => {
    Object.assign(status, patch);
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
    const running = db.prepare("SELECT id FROM sessions WHERE status = 'running'").all();
    if (running.length > 0) {
      for (const s of running) {
        setSessionStatus(db, s.id, 'idle');
        if (workspace) clearActivity(workspace, s.id);
      }
      writeLog(stdout, `worker: recovered ${running.length} interrupted session(s) to idle`);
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

  const runNextGoalStep = async () => {
    const waitingSessions = new Set(
      workspace ? listPendingApprovals(workspace).map((a) => a.sessionId) : [],
    );
    const plans = planGoals(db, { waiting: (sid) => waitingSessions.has(sid), allowAgy });

    for (const plan of plans) {
      if (signal?.aborted) return false;
      if (plan.type !== 'run' && plan.type !== 'batch') continue;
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

      stepsByGoal.set(plan.goalId, count + 1);
      delete errors[plan.goalId];
      publish({ current: plan.goalId });
      if (plan.type === 'batch') {
        try {
          await launchLoopBatch({ db, api, goalId: plan.goalId, planSessionId: plan.planSessionId, stdout });
        } catch (err) {
          const msg = err?.message ?? String(err);
          writeLog(stdout, `worker: goal #${plan.goalId} batch launch failed: ${msg}`);
          errors[plan.goalId] = msg;
          const goal = getGoal(db, plan.goalId);
          const { loop } = loadLoopForGoal(db, plan.goalId);
          if (goal && loop) recordLoopFailure(db, goal, loop, `batch launch failed: ${msg}`, stdout);
        }
        return true;
      }
      if (plan.proposalId != null) {
        writeLog(stdout, `worker: running goal #${plan.goalId} proposal #${plan.proposalId} (step ${count + 1}/${maxStepsPerGoal})`);
        let failed = false;
        let failReason = '';
        try {
          await api.approveProposal(plan.proposalId);
        } catch (err) {
          failed = true;
          failReason = err?.message ?? String(err);
          writeLog(stdout, `worker: proposal #${plan.proposalId} failed: ${failReason}`);
        }
        await api.whenIdle(whenIdleOpts);
        if (signal?.aborted) return true;
        const { loop } = loadLoopForGoal(db, plan.goalId);
        if (loop) {
          const latest = listGoalSessions(db, plan.goalId, { includeClosed: false })[0];
          if (failed || latest?.status === 'error') {
            const goal = getGoal(db, plan.goalId);
            if (goal) {
              recordLoopFailure(db, goal, loop, failReason || 'step session errored', stdout);
            }
          } else {
            updateGoalLoopState(db, plan.goalId, { consecutiveFailures: 0 });
          }
        }
        return true;
      }

      writeLog(stdout, `worker: running coordinator for goal #${plan.goalId} (step ${count + 1}/${maxStepsPerGoal})`);
      await runCoordinatorTurn({
        db, api, goalId: plan.goalId, engine: workerEngine,
        whenIdleOpts, stdout, signal,
        onError: (msg) => { errors[plan.goalId] = msg; },
      });
      return true;
    }

    return false;
  };

  const runDueJobs = async () => {
    const dueJobs = dueAgentJobs(db, Math.floor(now() / 1000));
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
      writeLog(stdout, `worker: running agent job #${job.id} (${job.name})`);
      if (typeof job.prompt !== 'string' || job.prompt.trim() === '') {
        finishJob(db, job.id, 'error', 'Job prompt is empty', null);
        continue;
      }

      let sessionId = null;
      try {
        const created = await api.createSession({ prompt: job.prompt, project: job.project ?? null });
        sessionId = created?.id ?? null;
        await api.whenIdle(whenIdleOpts);
        const session = sessionId ? getSession(db, sessionId) : null;
        const jobStatus = session?.status === 'error' || signal?.aborted ? 'error' : 'ok';
        finishJob(db, job.id, jobStatus, session?.last ?? '', sessionId);
      } catch (err) {
        const msg = err?.message ?? String(err);
        writeLog(stdout, `worker: agent job #${job.id} (${job.name}) failed: ${msg}`);
        try {
          await api.whenIdle(whenIdleOpts);
        } catch {
          // Ensure one failed job never aborts the rest of the tick.
        }
        finishJob(db, job.id, 'error', msg, sessionId);
      }
    }

    return ran > 0;
  };

  const runTick = async () => {
    if (tickRunning) {
      writeLog(stdout, 'worker: previous tick still running; skipping tick');
      return;
    }
    tickRunning = true;
    try {
      lock.refresh();

      const desktop = await desktopApi.reachable();
      publish({ desktop, current: null });
      if (desktop) {
        writeLog(stdout, 'worker: Desktop is reachable; skipping tick');
        return;
      }

      if (runner?.busy?.()) {
        writeLog(stdout, 'worker: runner is busy; skipping tick');
        return;
      }

      recoverInterruptedSessions();

      // Reserve a slot for due jobs after a goal step so neither goals nor jobs can starve the other.
      if (lastTurnKind === 'goal') {
        if (await runDueJobs()) {
          lastTurnKind = 'job';
          return;
        }
        if (await runNextGoalStep()) {
          lastTurnKind = 'goal';
        }
        return;
      }

      if (await runNextGoalStep()) {
        lastTurnKind = 'goal';
        return;
      }
      if (await runDueJobs()) {
        lastTurnKind = 'job';
      }
    } finally {
      tickRunning = false;
    }
  };

  try {
    if (once) {
      await runTick();
      await api.whenIdle(whenIdleOpts);
      // Warm pooled ACP clients (agy) are child processes: close them, or `worker --once` never exits.
      api.shutdown?.();
      return { acquired: true, stepsByGoal, jobsRun };
    }

    while (!signal?.aborted) {
      try {
        await runTick();
      } catch (err) {
        // One bad tick must not end the worker for the rest of the session.
        const msg = err?.message ?? String(err);
        if (status.current != null) errors[status.current] = msg;
        writeLog(stdout, `worker: tick failed: ${msg}`);
      }
      publish({ current: null });
      if (signal?.aborted) break;
      await sleepAbortable(tickMs, signal);
    }
    return { acquired: true, stepsByGoal, jobsRun };
  } finally {
    clearInterval(heartbeatTimer);
    signal?.removeEventListener?.('abort', stopAgents);
    lock.release();
  }
}
