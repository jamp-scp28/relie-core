/**
 * Says what a loop goal is doing between its visible sessions, so the gap while the coordinator
 * decides (or the worker waits for its next tick) does not look like a hang.
 *
 * Returns `null` when there is nothing to add: the goal is closed, has no loop, is paused (the pause
 * review UI covers that), or a goal session is already running (the flow graph shows it).
 */
import { isClosed, isRunning } from './goals.mjs';

/** The loop is paused only until a session's reply finishes (`state.resumeAfter`), then resumes itself. */
export function isResumeAfterPending(loop) {
  const ra = loop?.state?.resumeAfter;
  return Boolean(loop?.state?.paused && ra && typeof ra === 'object' && String(ra.sessionId ?? '').trim());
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

function normalizeActive(worker) {
  if (!worker) return [];
  const raw =
    worker.active ??
    (worker.current != null ? [{ goalId: worker.current, phase: worker.phase ?? null }] : []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry) => entry && entry.goalId != null);
}

function formatGoalList(active) {
  const ids = [];
  for (const entry of active) {
    if (!ids.some((id) => sameGoalId(id, entry.goalId))) ids.push(entry.goalId);
  }
  if (ids.length === 0) return '';
  if (ids.length === 1) return `goal #${ids[0]}`;
  return `goals ${ids.map((id) => `#${id}`).join(', ')}`;
}

/**
 * @param {{
 *   goal?: object | null,
 *   detail?: { loop?: object | null, sessions?: Array<object> } | null,
 *   worker?: {
 *     alive?: boolean,
 *     current?: number | null,
 *     phase?: string | null,
 *     active?: Array<{ goalId?: number | string, phase?: string | null }> | null,
 *     nextTickAt?: string | null,
 *   } | null,
 *   resuming?: boolean,
 *   now?: number,
 * }} input
 * @returns {{ state: 'thinking' | 'starting' | 'waiting' | 'stopped', text: string, busy: boolean } | null}
 */
export function describeLoopActivity({ goal = null, detail = null, worker = null, resuming = false, now = Date.now() } = {}) {
  if (!goal || isClosed(goal.status)) return null;
  const loop = detail?.loop ?? null;
  if (!loop) return null;
  const paused = Boolean(loop.state?.paused) || goal.status === 'blocked' || goal.status === 'waiting';
  // You answered with "resume when the reply finishes": the loop is still paused on paper, but it is
  // no longer waiting on you.
  if (paused && isResumeAfterPending(loop)) {
    return { state: 'waiting', text: 'Answer sent. The loop resumes when the session finishes its reply…', busy: true };
  }
  // Clicked Resume and the server has not reported the unpause yet.
  if (paused && resuming) {
    return { state: 'starting', text: 'Resuming…', busy: true };
  }
  if (!goal.autopilot) return null;
  if (paused) return null;
  if ((detail?.sessions ?? []).some((s) => isRunning(s.status))) return null;
  if (!worker) return null;

  if (!worker.alive) {
    return { state: 'stopped', text: 'No worker is running, so the loop will not continue', busy: false };
  }

  const active = normalizeActive(worker);
  const own = active.find((entry) => sameGoalId(entry.goalId, goal.id));
  if (own) {
    // No elapsed timer: the UI only re-renders on snapshot changes, so it would freeze mid-phase.
    if (own.phase === 'step') return { state: 'starting', text: 'Starting the next step…', busy: true };
    if (own.phase === 'batch') return { state: 'starting', text: 'Launching the batch…', busy: true };
    return { state: 'thinking', text: 'Coordinator is choosing the next step…', busy: true };
  }

  const busyWith = formatGoalList(active);
  const next = Date.parse(worker.nextTickAt ?? '');
  if (Number.isFinite(next)) {
    const secs = Math.round((next - now) / 1000);
    if (secs <= 2) return { state: 'starting', text: 'Next step starting…', busy: true };
    const behind = busyWith ? ` (busy with ${busyWith})` : '';
    return { state: 'waiting', text: `Waiting for the worker's next check in ~${secs}s${behind}`, busy: false };
  }
  if (busyWith) {
    return { state: 'waiting', text: `Queued behind ${busyWith}`, busy: false };
  }
  return { state: 'waiting', text: "Waiting for the worker's next check", busy: false };
}
