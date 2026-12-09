/**
 * Says what a loop goal is doing between its visible sessions, so the gap while the coordinator
 * decides (or the worker waits for its next tick) does not look like a hang.
 *
 * Returns `null` when there is nothing to add: the goal is closed, has no loop, is paused (the pause
 * review UI covers that), or a goal session is already running (the flow graph shows it).
 */
import { isClosed, isRunning } from './goals.mjs';

/**
 * @param {{
 *   goal?: object | null,
 *   detail?: { loop?: object | null, sessions?: Array<object> } | null,
 *   worker?: { alive?: boolean, current?: number | null, phase?: string | null, nextTickAt?: string | null } | null,
 *   now?: number,
 * }} input
 * @returns {{ state: 'thinking' | 'starting' | 'waiting' | 'stopped', text: string, busy: boolean } | null}
 */
export function describeLoopActivity({ goal = null, detail = null, worker = null, now = Date.now() } = {}) {
  if (!goal || isClosed(goal.status)) return null;
  const loop = detail?.loop ?? null;
  if (!loop || !goal.autopilot) return null;
  if (loop.state?.paused || goal.status === 'blocked' || goal.status === 'waiting') return null;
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
