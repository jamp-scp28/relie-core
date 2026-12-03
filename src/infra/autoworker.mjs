import { spawn as nodeSpawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateGoal } from './db/goals.mjs';
import { readWorkspaceSettings } from './settings.mjs';

const CLI = fileURLToPath(new URL('../../bin/relie.mjs', import.meta.url));

/**
 * With `autoWorker: true` in settings.json, turns autopilot on for a new goal and launches a
 * detached `relie worker` (this Node binary, no shell). A second worker exits on the lock.
 * Output goes to `<workspace>/.relie-core/worker.log`.
 */
export function startAutoWorker(db, { workspace, goalId, spawn = nodeSpawn, env = process.env } = {}) {
  if (!workspace || readWorkspaceSettings(workspace).autoWorker !== true) return false;
  updateGoal(db, goalId, { autopilot: true });
  const dir = join(workspace, '.relie-core');
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, 'worker.log'), 'a');
  try {
    const child = spawn(process.execPath, [CLI, 'worker', '--workspace', workspace], {
      detached: true,
      stdio: ['ignore', log, log],
      env,
    });
    child.on?.('error', () => {});
    child.unref?.();
  } finally {
    closeSync(log);
  }
  return true;
}
