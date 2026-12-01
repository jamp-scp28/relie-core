import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Locate the Relie workspace directory.
 * Order:
 *  1. `env.RELIE_WORKSPACE` (resolved to an absolute path)
 *  2. Walk up from `cwd` looking for `relie.db`
 *  3. `%USERPROFILE%\source\relie-workspace` (or `$HOME/source/relie-workspace`) if it exists
 * Returns the absolute path or `null`.
 */
export function findWorkspace({ env = process.env, cwd = process.cwd() } = {}) {
  const explicit = env.RELIE_WORKSPACE?.trim();
  if (explicit) {
    return resolve(cwd, explicit);
  }

  let dir = resolve(cwd);
  while (true) {
    if (existsSync(join(dir, 'relie.db'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const home = env.USERPROFILE || env.HOME;
  if (home) {
    const fallback = resolve(home, 'source', 'relie-workspace');
    if (existsSync(fallback)) {
      return fallback;
    }
  }

  return null;
}

/** Return the path to `relie.db` inside a workspace directory. */
export function dbPath(ws) {
  return join(ws, 'relie.db');
}
