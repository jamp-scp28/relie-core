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

/**
 * @param {{
 *   goal?: object | null,
 *   detail?: { loop?: object | null, sessions?: Array<object> } | null,
 *   worker?: { alive?: boolean, current?: number | null, phase?: string | null, nextTickAt?: string | null } | null,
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

  if (Number(worker.current) === Number(goal.id)) {
    // No elapsed timer: the UI only re-renders on snapshot changes, so it would freeze mid-phase.
    if (worker.phase === 'step') return { state: 'starting', text: 'Starting the next step…', busy: true };
    if (worker.phase === 'batch') return { state: 'starting', text: 'Launching the batch…', busy: true };
    return { state: 'thinking', text: 'Coordinator is choosing the next step…', busy: true };
  }

  const next = Date.parse(worker.nextTickAt ?? '');
  if (Number.isFinite(next)) {
    const secs = Math.round((next - now) / 1000);
    if (secs <= 2) return { state: 'starting', text: 'Next step starting…', busy: true };
    const behind = worker.current != null ? ` (busy with goal #${worker.current})` : '';
    return { state: 'waiting', text: `Waiting for the worker's next check in ~${secs}s${behind}`, busy: false };
  }
  if (worker.current != null) {
    return { state: 'waiting', text: `Queued behind goal #${worker.current}`, busy: false };
  }
  return { state: 'waiting', text: "Waiting for the worker's next check", busy: false };
}
