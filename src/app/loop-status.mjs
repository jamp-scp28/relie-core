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

function sameGoalId(a, b) {
  if (a == null || b == null) return false;
  if (a === b) return true;
  const sa = String(a).trim();
  const sb = String(b).trim();
  if (!sa || !sb) return false;
  const na = Number(sa);
  const nb = Number(sb);
  return Number.isFinite(na) && Number.isFinite(nb) && na === nb;
}

/** Normalizes active worker goals, preferring `state.active` over legacy `state.current`. */
function normalizeActive(state) {
  if (!state) return [];
  const raw =
    state.active ??
    (state.current != null
      ? [
          {
            goalId: state.current,
            phase: state.phase ?? null,
            phaseSessionId: state.phaseSessionId ?? null,
            phaseSince: state.phaseSince ?? null,
          },
        ]
      : []);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry) => entry && entry.goalId != null)
    .map((entry) => ({
      goalId: entry.goalId,
      phase: entry.phase ?? null,
      phaseSessionId: entry.phaseSessionId ?? entry.sessionId ?? null,
      phaseSince: entry.phaseSince ?? entry.since ?? null,
    }));
}

function formatBehindGoals(active) {
  const ids = [];
  for (const entry of active) {
    if (!ids.some((id) => sameGoalId(id, entry.goalId))) ids.push(entry.goalId);
  }
  if (ids.length === 0) return '';
  if (ids.length === 1) return ` behind goal #${ids[0]}`;
  return ` behind goals ${ids.map((id) => `#${id}`).join(', ')}`;
}

function phaseText(phase) {
  if (phase === 'step') return 'Running: starting the next loop step';
  if (phase === 'batch') return 'Running: launching the batch';
  if (phase === 'review') return 'Running: requiring a review of the last edits';
  return 'Running: coordinator is choosing the next step';
}

/**
 * What the worker is doing right now, for live UIs (relie-web's snapshot): which goals are active,
 * each active goal's phase (`coordinator` choosing a step, `step` starting, `batch` launching),
 * and when its next tick is due. `alive: false` when no worker holds a fresh lock.
 */
export function readWorkerStatus(workspace, { now = Date.now(), isAlive = pidAlive } = {}) {
  if (!workspace) return null;
  const lock = readJson(join(workspace, '.relie-core', 'worker.lock'));
  if (!lock || now - Number(lock.heartbeatMs) > LOCK_FRESH_MS || !isAlive(lock.pid)) {
    return {
      alive: false,
      current: null,
      phase: null,
      phaseSessionId: null,
      phaseSince: null,
      active: [],
      nextTickAt: null,
    };
  }
  const worker = readJson(join(workspace, '.relie-core', 'worker-state.json'));
  const state = worker?.pid === lock.pid ? worker : null;
  const active = normalizeActive(state);
  const head = active[0] ?? null;
  return {
    alive: true,
    current: head?.goalId ?? null,
    phase: head?.phase ?? null,
    phaseSessionId: head?.phaseSessionId ?? null,
    phaseSince: head?.phaseSince ?? null,
    active,
    nextTickAt: state?.nextTickAt ?? null,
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
      return stopped(off ? 'no worker (autoWorker is off; run `relie worker`)' : 'no worker is alive; restart relie-web');
    }

    const worker = readJson(join(workspace, '.relie-core', 'worker-state.json'));
    const state = worker?.pid === lock.pid ? worker : null;
    if (running) return { state: 'running', text: `Running: session ${running.id.slice(0, 13)}` };
    const active = normalizeActive(state);
    const activeEntry = active.find((entry) => sameGoalId(entry.goalId, goal.id));
    if (activeEntry) {
      return { state: 'running', text: phaseText(activeEntry.phase) };
    }
    if (state?.desktop) return stopped('Relie Desktop is open, so this worker is standing by');

    const waiting = new Set(listPendingApprovals(workspace).map((a) => a.sessionId));
    const wsSettings = readWorkspaceSettings(workspace);
    const plan = planGoal(db, goal.id, goal.status, {
      waiting: (sid) => waiting.has(sid),
      allowAgy: wsSettings.agyUnattended === true,
      allowCodex: wsSettings.codexUnattended === true,
    });
    if (plan.type === 'pause') return stopped(`${plan.reason}${nextAction(plan.reason)}`);
    if (plan.type === 'idle') {
      return getGoalLoop(db, goal.id)
        ? { state: 'running', text: 'Waiting on a running session or batch' }
        : stopped('no loop attached and no approved next step (L attaches a loop)');
    }
    if (plan.type === 'review') return { state: 'queued', text: `Review required: ${plan.reason}` };
    if (state?.capped?.some((id) => sameGoalId(id, goal.id))) return stopped('step limit reached for this worker; pause and resume');
    const lastError = state?.errors?.[goal.id];
    const behind = formatBehindGoals(active);
    return { state: 'queued', text: `Queued${behind}: starts on a worker tick${lastError ? ` · last error: ${lastError}` : ''}` };
  } catch (err) {
    return stopped(`status unavailable (${err?.message ?? err})`);
  }
}
