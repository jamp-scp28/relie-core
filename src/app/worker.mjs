import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRoutineCommand } from '../domain/command-policy.mjs';
import { createApi } from '../infra/api.mjs';
import { listPendingApprovals } from '../infra/approvals-store.mjs';
import { claimJob, dueAgentJobs, finishJob } from '../infra/db/jobs.mjs';
import { getSession } from '../infra/db/sessions.mjs';
import { createStandaloneApi } from '../infra/standalone-api.mjs';
import { planGoals } from './autopilot.mjs';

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

/**
 * Runs the unattended background worker loop (or a single tick when `once: true`).
 * Processes one session at a time across `planGoals` and `dueAgentJobs`,
 * skipping ticks whenever Relie Desktop is `reachable()`.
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

  const desktopApi = createApiImpl({ workspace });
  const api = createStandaloneApiImpl({
    db,
    workspace,
    runner,
    env,
    unattended: { allowCommand: isRoutineCommand },
  });

  const stepsByGoal = new Map();
  const cappedGoals = new Set();
  let jobsRun = 0;

  const heartbeatMs = Math.max(50, Math.min(tickMs, Math.floor(staleLockMs / 3)));
  const heartbeatTimer = setInterval(() => lock.refresh(), heartbeatMs);
  heartbeatTimer.unref?.();

  const runTick = async () => {
    lock.refresh();

    if (await desktopApi.reachable()) {
      writeLog(stdout, 'worker: Desktop is reachable; skipping tick');
      return;
    }

    const waitingSessions = new Set(
      workspace ? listPendingApprovals(workspace).map((a) => a.sessionId) : [],
    );
    const plans = planGoals(db, { waiting: (sid) => waitingSessions.has(sid) });

    for (const plan of plans) {
      if (plan.type !== 'run' || plan.proposalId == null) continue;
      const count = stepsByGoal.get(plan.goalId) ?? 0;
      if (count >= maxStepsPerGoal) {
        if (!cappedGoals.has(plan.goalId)) {
          cappedGoals.add(plan.goalId);
          writeLog(stdout, `worker: goal #${plan.goalId} reached max ${maxStepsPerGoal} steps for this run`);
        }
        continue;
      }

      stepsByGoal.set(plan.goalId, count + 1);
      writeLog(stdout, `worker: running goal #${plan.goalId} proposal #${plan.proposalId} (step ${count + 1}/${maxStepsPerGoal})`);
      try {
        await api.approveProposal(plan.proposalId);
      } catch (err) {
        writeLog(stdout, `worker: proposal #${plan.proposalId} failed: ${err?.message ?? err}`);
      }
      await api.whenIdle(whenIdleOpts);
      return;
    }

    const nowSec = Math.floor(now() / 1000);
    const dueJobs = dueAgentJobs(db, nowSec);
    for (const job of dueJobs) {
      const nextRunAt = nowSec + Math.max(1, Number(job.everyMin) || 1) * 60;
      const claimed = claimJob(db, job.id, job.nextRunAt, nextRunAt, new Date(now()).toISOString());
      if (!claimed) continue;

      jobsRun += 1;
      writeLog(stdout, `worker: running agent job #${job.id} (${job.name})`);
      if (typeof job.prompt !== 'string' || job.prompt.trim() === '') {
        finishJob(db, job.id, 'error', 'Job prompt is empty', null);
        return;
      }

      let sessionId = null;
      try {
        const created = await api.createSession({ prompt: job.prompt, project: job.project ?? null });
        sessionId = created?.id ?? null;
        await api.whenIdle(whenIdleOpts);
        const session = sessionId ? getSession(db, sessionId) : null;
        const status = session?.status === 'error' ? 'error' : 'ok';
        finishJob(db, job.id, status, session?.last ?? '', sessionId);
      } catch (err) {
        await api.whenIdle(whenIdleOpts);
        finishJob(db, job.id, 'error', err?.message ?? String(err), sessionId);
      }
      return;
    }
  };

  try {
    if (once) {
      await runTick();
      await api.whenIdle(whenIdleOpts);
      return { acquired: true, stepsByGoal, jobsRun };
    }

    while (!signal?.aborted) {
      await runTick();
      if (signal?.aborted) break;
      await sleepAbortable(tickMs, signal);
    }
    return { acquired: true, stepsByGoal, jobsRun };
  } finally {
    clearInterval(heartbeatTimer);
    lock.release();
  }
}
