import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const ONBOARDING_DIR = '.relie-core';
export const ONBOARDING_FILE = 'onboarding.json';

function isExistingDirectory(dir) {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the user's home directory from explicit `homeDir`, `env.USERPROFILE`/`env.HOME`,
 * or `os.homedir()` (only when `env === process.env`, so isolated `env: {}` stays isolated).
 */
export function resolveHomeDir({ env = process.env, homeDir } = {}) {
  if (typeof homeDir === 'string' && homeDir.trim()) {
    return resolve(homeDir.trim());
  }
  const fromEnv = env?.USERPROFILE?.trim() || env?.HOME?.trim();
  if (fromEnv) {
    return resolve(fromEnv);
  }
  if (env === process.env) {
    const sysHome = homedir();
    return sysHome ? resolve(sysHome) : null;
  }
  return null;
}

/**
 * Resolve the path to the persisted onboarding state file (`~/.relie-core/onboarding.json`).
 * Honors `file` and `env.RELIE_ONBOARDING_PATH` overrides.
 */
export function onboardingPath({ env = process.env, homeDir, file } = {}) {
  if (typeof file === 'string' && file.trim()) {
    return resolve(file.trim());
  }
  const envFile = env?.RELIE_ONBOARDING_PATH?.trim();
  if (envFile) {
    return resolve(envFile);
  }
  const home = resolveHomeDir({ env, homeDir });
  return home ? join(home, ONBOARDING_DIR, ONBOARDING_FILE) : null;
}

/**
 * Walk up from `cwd` looking for `relie.db`. Returns the containing directory or `null`.
 */
export function findWorkspaceInCwd(cwd = process.cwd()) {
  let dir = resolve(cwd);
  while (true) {
    if (existsSync(join(dir, 'relie.db'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readSavedWorkspace({ env = process.env, homeDir, file } = {}) {
  const stateFile = onboardingPath({ env, homeDir, file });
  if (!stateFile || !existsSync(stateFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.version !== 1) return null;
    if (typeof raw.completedAt !== 'string' || !raw.completedAt.trim()) return null;
    if (typeof raw.workspace !== 'string' || !raw.workspace.trim()) return null;
    const candidate = resolve(raw.workspace.trim());
    if (!isExistingDirectory(candidate) || !existsSync(join(candidate, 'relie.db'))) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Locate the Relie workspace directory.
 * Order:
 *  1. `env.RELIE_WORKSPACE` (resolved to an absolute path)
 *  2. Walk up from `cwd` looking for `relie.db`
 *  3. Saved workspace from `~/.relie-core/onboarding.json` (if version 1, completed, and contains `relie.db`)
 *  4. `%USERPROFILE%\source\relie-workspace` (or `$HOME/source/relie-workspace`) if it exists
 * Returns the absolute path or `null`.
 */
export function findWorkspace({ env = process.env, cwd = process.cwd(), homeDir, onboardingFile } = {}) {
  const explicit = env?.RELIE_WORKSPACE?.trim();
  if (explicit) {
    return resolve(cwd, explicit);
  }

  const fromCwd = findWorkspaceInCwd(cwd);
  if (fromCwd) {
    return fromCwd;
  }

  const fromOnboarding = readSavedWorkspace({ env, homeDir, file: onboardingFile });
  if (fromOnboarding) {
    return fromOnboarding;
  }

  const home = resolveHomeDir({ env, homeDir });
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
