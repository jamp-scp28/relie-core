import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  dbPath,
  findWorkspaceInCwd,
  onboardingPath,
  resolveHomeDir,
} from '../domain/paths.mjs';

export const ONBOARDING_VERSION = 1;

export { onboardingPath, resolveHomeDir };

function isExistingDirectory(dir) {
  try {
    return Boolean(dir) && existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(filePath) {
  try {
    return Boolean(filePath) && existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isValidWorkspace(ws) {
  return Boolean(ws && isExistingDirectory(ws) && isExistingFile(dbPath(ws)));
}

function isTruthyEnv(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

/**
 * Reads persisted onboarding state from `<home>/.relie-core/onboarding.json` (or override).
 * Returns `null` when the file is missing, unreadable, or not a JSON object.
 */
export function readOnboarding({ env = process.env, homeDir, file } = {}) {
  const filePath = onboardingPath({ env, homeDir, file });
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const version = Number.isInteger(raw.version)
      ? raw.version
      : Number.isInteger(raw.onboardingVersion)
        ? raw.onboardingVersion
        : null;
    const completedAt =
      typeof raw.completedAt === 'string' && raw.completedAt.trim()
        ? raw.completedAt.trim()
        : null;
    const workspace =
      typeof raw.workspace === 'string' && raw.workspace.trim()
        ? resolve(raw.workspace.trim())
        : null;
    return {
      ...raw,
      version,
      completedAt,
      workspace,
    };
  } catch {
    return null;
  }
}

/**
 * Atomically persists onboarding completion state (`version`, `completedAt`, `workspace`)
 * to `<home>/.relie-core/onboarding.json` via a same-directory temp file + `renameSync`.
 */
export function saveOnboarding(
  data = {},
  {
    env = process.env,
    homeDir,
    file,
    cwd = process.cwd(),
    now = () => new Date().toISOString(),
  } = {},
) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Onboarding payload must be a plain object');
  }
  const filePath = onboardingPath({ env, homeDir, file });
  if (!filePath) {
    throw new Error('Cannot resolve onboarding state path without a home directory or file override');
  }

  let version = ONBOARDING_VERSION;
  if (data.version !== undefined) {
    if (!Number.isInteger(data.version) || data.version < 1) {
      throw new Error(`Invalid onboarding version: ${String(data.version)}`);
    }
    version = data.version;
  }

  let completedAt;
  if (data.completedAt === undefined) {
    completedAt = now();
  } else if (data.completedAt === null) {
    completedAt = null;
  } else if (typeof data.completedAt === 'string' && data.completedAt.trim()) {
    completedAt = data.completedAt.trim();
  } else {
    throw new Error('Invalid completedAt timestamp');
  }

  let workspace = null;
  if (data.workspace !== undefined && data.workspace !== null && data.workspace !== '') {
    if (typeof data.workspace !== 'string' || !data.workspace.trim()) {
      throw new Error('Invalid workspace path');
    }
    workspace = resolve(cwd, data.workspace.trim());
  }

  const payload = {
    ...data,
    version,
    completedAt,
    workspace,
  };

  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.onboarding.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort on platforms where chmod is a no-op (e.g. Windows).
    }
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }

  return JSON.parse(serialized);
}

function resolveOverride({ env = process.env, cwd = process.cwd(), workspace, db } = {}) {
  const cliDb = typeof db === 'string' && db.trim() ? resolve(cwd, db.trim()) : null;
  if (cliDb) {
    return {
      source: 'cli',
      workspace: dirname(cliDb),
      dbPath: cliDb,
      valid: isExistingFile(cliDb),
    };
  }

  const cliWorkspace =
    typeof workspace === 'string' && workspace.trim() ? resolve(cwd, workspace.trim()) : null;
  if (cliWorkspace) {
    return {
      source: 'cli',
      workspace: cliWorkspace,
      dbPath: dbPath(cliWorkspace),
      valid: isValidWorkspace(cliWorkspace),
    };
  }

  const envWorkspace =
    typeof env?.RELIE_WORKSPACE === 'string' && env.RELIE_WORKSPACE.trim()
      ? resolve(cwd, env.RELIE_WORKSPACE.trim())
      : null;
  if (envWorkspace) {
    return {
      source: 'env',
      workspace: envWorkspace,
      dbPath: dbPath(envWorkspace),
      valid: isValidWorkspace(envWorkspace),
    };
  }

  const cwdWorkspace = findWorkspaceInCwd(cwd);
  if (cwdWorkspace) {
    return {
      source: 'cwd',
      workspace: cwdWorkspace,
      dbPath: dbPath(cwdWorkspace),
      valid: true,
    };
  }

  return null;
}

/**
 * Evaluates first-run onboarding status, honoring explicit overrides (`--db`, `--workspace`,
 * `RELIE_WORKSPACE`, `cwd` discovery, and `RELIE_SETUP` / `reopen` / `setup`), while detecting
 * legacy workspaces (`<home>/source/relie-workspace`) and stale saved/override paths.
 */
export function getSetupStatus({
  env = process.env,
  cwd = process.cwd(),
  homeDir,
  file,
  workspace,
  db,
  setup = false,
  reopen = false,
} = {}) {
  const statePath = onboardingPath({ env, homeDir, file });
  const saved = readOnboarding({ env, homeDir, file });

  const savedVersion = saved?.version ?? null;
  const versionMismatch = Boolean(saved && savedVersion !== ONBOARDING_VERSION);
  const completedAt = saved?.completedAt ?? null;
  const completed = Boolean(saved && !versionMismatch && completedAt && saved.workspace);
  const inProgress = Boolean(saved && !versionMismatch && !completedAt && saved.workspace);

  const savedWorkspace = saved?.workspace ?? null;
  const savedWorkspaceValid = isValidWorkspace(savedWorkspace);
  const savedStale = Boolean(savedWorkspace && !savedWorkspaceValid);

  const home = resolveHomeDir({ env, homeDir });
  const legacyCandidate = home ? resolve(home, 'source', 'relie-workspace') : null;
  const legacyWorkspace = isValidWorkspace(legacyCandidate) ? legacyCandidate : null;
  const legacy = (!completed || savedStale) && Boolean(legacyWorkspace);

  const override = resolveOverride({ env, cwd, workspace, db });
  const reopened = Boolean(reopen || setup || isTruthyEnv(env?.RELIE_SETUP));

  let activeWorkspace = null;
  let activeDbPath = null;
  let workspaceValid = false;
  let source = null;

  if (override) {
    activeWorkspace = override.workspace;
    activeDbPath = override.dbPath;
    workspaceValid = override.valid;
    source = override.source;
  } else if ((completed || inProgress) && savedWorkspaceValid) {
    activeWorkspace = savedWorkspace;
    activeDbPath = dbPath(savedWorkspace);
    workspaceValid = true;
    source = 'onboarding';
  } else if (!saved && legacyWorkspace) {
    activeWorkspace = legacyWorkspace;
    activeDbPath = dbPath(legacyWorkspace);
    workspaceValid = true;
    source = 'legacy';
  } else if (versionMismatch && savedWorkspaceValid) {
    activeWorkspace = savedWorkspace;
    activeDbPath = dbPath(savedWorkspace);
    workspaceValid = true;
    source = 'onboarding';
  }

  let stale = savedStale;
  let staleWorkspace = savedStale ? savedWorkspace : null;
  if (override && !override.valid) {
    stale = true;
    staleWorkspace = override.workspace;
  }

  let needsSetup;
  let reason;
  if (reopened) {
    needsSetup = true;
    reason = 'reopened';
  } else if (inProgress && savedWorkspaceValid && override?.source === 'cwd' && override.workspace === savedWorkspace) {
    needsSetup = true;
    reason = 'interrupted';
  } else if (override) {
    if (override.valid) {
      needsSetup = false;
      reason = 'override';
    } else {
      needsSetup = true;
      reason = 'missing_override';
    }
  } else if (versionMismatch) {
    needsSetup = true;
    reason = savedStale ? 'stale_workspace' : 'version_mismatch';
  } else if (savedStale) {
    needsSetup = true;
    reason = 'stale_workspace';
  } else if (inProgress) {
    needsSetup = true;
    reason = 'interrupted';
  } else if (completed && savedWorkspaceValid) {
    needsSetup = false;
    reason = 'completed';
  } else if (!saved && legacyWorkspace) {
    needsSetup = false;
    reason = 'legacy';
  } else {
    needsSetup = true;
    reason = 'fresh';
  }

  const ready = !needsSetup && Boolean(activeWorkspace) && workspaceValid;

  return {
    needsSetup,
    ready,
    reason,
    workspace: activeWorkspace,
    dbPath: activeDbPath,
    workspaceValid,
    source,
    version: ONBOARDING_VERSION,
    savedVersion,
    completed,
    completedAt,
    onboardingPath: statePath,
    onboarding: saved,
    reopened,
    overridden: Boolean(override),
    legacy,
    legacyWorkspace,
    stale,
    staleWorkspace,
    versionMismatch,
  };
}
