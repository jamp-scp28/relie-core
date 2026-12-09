/**
 * Says in one line why a goal's autopilot is or is not running. The worker skips paused and idle
 * goals without writing anything, so the UI has to work this out for itself.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listPendingApprovals } from '../infra/approvals-store.mjs';
import { getGoalLoop } from '../infra/db/loops.mjs';
import { readWorkspaceSettings } from '../infra/settings.mjs';
import { planGoal } from './autopilot.mjs';
import { listBatchPlans } from './batch-draft.mjs';

const LOCK_FRESH_MS = 90_000;

/** What the user has to do to clear each of the planner's pause reasons. */
function nextAction(reason) {
  if (reason.startsWith('gate waiting')) return ' → press l then 4 to answer it';
  if (reason.startsWith('an agent says the goal is met')) return ' → press d to mark done, or open the goal and dismiss it';
  if (reason.startsWith('latest session')) return ' → open that session, then reply or close it';
  if (reason.includes('waiting on your answer')) return ' → press A to answer';
  if (reason.startsWith('engine ')) return ' → approve the step yourself';
  if (/paused|hard stop|blocked|step budget/.test(reason)) return ' → press u to resume';
  return '';
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * What the worker is doing right now, for live UIs (relie-web's snapshot): which goal it is on, the
 * phase (`coordinator` choosing a step, `step` starting, `batch` launching) and when its next tick
 * is due. `alive: false` when no worker holds a fresh lock.
 */
export function readWorkerStatus(workspace, { now = Date.now(), isAlive = pidAlive } = {}) {
  if (!workspace) return null;
  const lock = readJson(join(workspace, '.relie-core', 'worker.lock'));
  if (!lock || now - Number(lock.heartbeatMs) > LOCK_FRESH_MS || !isAlive(lock.pid)) {
    return { alive: false, current: null, phase: null, phaseSessionId: null, phaseSince: null, nextTickAt: null };
  }
  const worker = readJson(join(workspace, '.relie-core', 'worker-state.json'));
  const state = worker?.pid === lock.pid ? worker : null;
  return {
    alive: true,
    current: state?.current ?? null,
    phase: state?.current != null ? (state?.phase ?? null) : null,
    phaseSessionId: state?.current != null ? (state?.phaseSessionId ?? null) : null,
    phaseSince: state?.current != null ? (state?.phaseSince ?? null) : null,
    nextTickAt: state?.current == null ? (state?.nextTickAt ?? null) : null,
  };
}

/** Returns `{ state: 'running'|'queued'|'stopped', text }`, or `null` when there is nothing to report. */
export function loopStatus({ db, workspace, goal, now = Date.now(), isAlive = pidAlive }) {
  if (!db || !goal || goal.status === 'done' || goal.status === 'dropped') return null;
  const stopped = (text) => ({ state: 'stopped', text: `Not running: ${text}` });
  try {
    const running = db
      .prepare("SELECT id FROM sessions WHERE goal_id = ?1 AND status = 'running' LIMIT 1")
      .get(goal.id);

    // A plan waits for the user whether or not autopilot or a worker is on.
    const [batchPlan] = running ? [] : listBatchPlans(db, { goalId: goal.id });
    if (batchPlan) {
      return {
        state: 'stopped',
        text: `Waiting for you: press w to review the batch plan (${batchPlan.tasks.length} tasks), then Enter to launch`,
      };
    }
    if (!workspace || !goal.autopilot) return null;

    const lock = readJson(join(workspace, '.relie-core', 'worker.lock'));
    if (!lock || now - Number(lock.heartbeatMs) > LOCK_FRESH_MS || !isAlive(lock.pid)) {
      if (running) return stopped('a session is marked running but no worker is alive');
      const off = readWorkspaceSettings(workspace).autoWorker !== true;
      return stopped(off ? 'no worker (autoWorker is off; run `relie worker`)' : 'no worker is alive; restart relie-ui');
    }

    const worker = readJson(join(workspace, '.relie-core', 'worker-state.json'));
    const state = worker?.pid === lock.pid ? worker : null;
    if (running) return { state: 'running', text: `Running: session ${running.id.slice(0, 13)}` };
    if (state?.current === goal.id) {
      const text =
        state.phase === 'step'
          ? 'Running: starting the next loop step'
          : state.phase === 'batch'
            ? 'Running: launching the batch'
            : 'Running: coordinator is choosing the next step';
      return { state: 'running', text };
    }
    if (state?.desktop) return stopped('Relie Desktop is open, so this worker is standing by');

    const waiting = new Set(listPendingApprovals(workspace).map((a) => a.sessionId));
    const plan = planGoal(db, goal.id, goal.status, {
      waiting: (sid) => waiting.has(sid),
      allowAgy: readWorkspaceSettings(workspace).agyUnattended === true,
    });
    if (plan.type === 'pause') return stopped(`${plan.reason}${nextAction(plan.reason)}`);
    if (plan.type === 'idle') {
      return getGoalLoop(db, goal.id)
        ? { state: 'running', text: 'Waiting on a running session or batch' }
        : stopped('no loop attached and no approved next step (L attaches a loop)');
    }
    if (state?.capped?.includes(goal.id)) return stopped('step limit reached for this worker; pause and resume');
    const lastError = state?.errors?.[goal.id];
    const behind = state?.current != null ? ` behind goal #${state.current}` : '';
    return { state: 'queued', text: `Queued${behind}: starts on a worker tick${lastError ? ` · last error: ${lastError}` : ''}` };
  } catch (err) {
    return stopped(`status unavailable (${err?.message ?? err})`);
  }
}
