/**
 * Wake signal for the background worker. The worker may run in another process (relie worker or
 * relie-web), so the signal is a file: the API touches it when a person resumes a loop or answers a
 * pause, and a sleeping worker starts its next tick within a second instead of after a full tick.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function workerWakePath(workspace) {
  return join(workspace, '.relie-core', 'worker-wake');
}

/** Best effort: a failed write only means the worker picks the change up on its normal tick. */
export function touchWorkerWake(workspace) {
  if (!workspace) return;
  try {
    mkdirSync(join(workspace, '.relie-core'), { recursive: true });
    writeFileSync(workerWakePath(workspace), new Date().toISOString());
  } catch {
    // Ignore: waking early is an optimisation.
  }
}
