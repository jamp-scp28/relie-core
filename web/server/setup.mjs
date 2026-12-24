import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_ENGINES, normalizeEngineId } from '../../src/domain/engines.mjs';
import { dbPath, onboardingPath, resolveHomeDir } from '../../src/domain/paths.mjs';
import {
  DEFAULT_READINESS_AGENTS,
  checkAgentReadiness,
} from '../../src/infra/agent-readiness.mjs';
import {
  IncompatibleSchemaError,
  initializeWorkspace,
} from '../../src/infra/db/bootstrap.mjs';
import { SchemaTooNewError } from '../../src/infra/db/mod.mjs';
import { getSetupStatus, readOnboarding, saveOnboarding } from '../../src/infra/onboarding.mjs';
import { startWebServer } from './http.mjs';

const SETUP_PREFIX = '/api/setup';
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const CONTROL_CHAR_RE = /[\x00-\x1f]/;

class SetupHttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = 'SetupHttpError';
    this.status = status;
    Object.assign(this, extra);
  }
}

function sendJson(res, status, data) {
  if (res.writableEnded) return true;
  const payload = JSON.stringify(data === undefined ? null : data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
  return true;
}

function isTruthyQuery(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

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

function isValidWorkspaceDir(ws) {
  return Boolean(ws && isExistingDirectory(ws) && isExistingFile(dbPath(ws)));
}

function isWithinRoot(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Validates and normalizes a workspace folder path from an HTTP setup payload.
 * Rejects empty strings, control characters, relative paths, explicit `..` traversal
 * segments, filesystem roots, and paths outside `allowedRoots` (when configured).
 */
export function validateWorkspacePath(
  rawPath,
  { env = process.env, homeDir, allowedRoots } = {},
) {
  if (typeof rawPath !== 'string') {
    throw new SetupHttpError(400, 'Workspace path is required');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new SetupHttpError(400, 'Workspace path is required');
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new SetupHttpError(400, 'Invalid workspace path');
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    throw new SetupHttpError(400, 'Workspace path cannot contain ".." traversal segments');
  }

  let candidate = trimmed;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const home = resolveHomeDir({ env, homeDir });
    if (!home) {
      throw new SetupHttpError(400, 'Cannot expand "~" without a home directory');
    }
    const rest = trimmed.slice(1).replace(/^[\\/]+/, '');
    candidate = rest ? join(home, rest) : home;
  }

  if (!isAbsolute(candidate)) {
    throw new SetupHttpError(400, 'Workspace path must be an absolute path');
  }

  const resolved = resolve(candidate);
  if (dirname(resolved) === resolved) {
    throw new SetupHttpError(400, 'Workspace path cannot be a filesystem root');
  }

  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    const ok = allowedRoots.some((root) => isWithinRoot(resolve(root), resolved));
    if (!ok) {
      throw new SetupHttpError(403, 'Workspace path is outside allowed directories');
    }
  }

  return resolved;
}

const MAX_BROWSE_ENTRIES = 200;

function validateBrowsePath(rawPath, { env = process.env, homeDir, allowedRoots } = {}) {
  if (rawPath === undefined || rawPath === null || String(rawPath).trim() === '') {
    const fallback =
      (Array.isArray(allowedRoots) && allowedRoots.length > 0 ? resolve(allowedRoots[0]) : null) ??
      resolveHomeDir({ env, homeDir });
    if (!fallback) {
      throw new SetupHttpError(400, 'Browse path is required');
    }
    return fallback;
  }

  const trimmed = String(rawPath).trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new SetupHttpError(400, 'Invalid browse path');
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    throw new SetupHttpError(400, 'Browse path cannot contain ".." traversal segments');
  }

  let candidate = trimmed;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const home = resolveHomeDir({ env, homeDir });
    if (!home) {
      throw new SetupHttpError(400, 'Cannot expand "~" without a home directory');
    }
    const rest = trimmed.slice(1).replace(/^[\\/]+/, '');
    candidate = rest ? join(home, rest) : home;
  }

  if (!isAbsolute(candidate)) {
    throw new SetupHttpError(400, 'Browse path must be an absolute path');
  }

  const resolved = resolve(candidate);
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    const ok = allowedRoots.some((root) => isWithinRoot(resolve(root), resolved));
    if (!ok) {
      throw new SetupHttpError(403, 'Browse path is outside allowed directories');
    }
  }
  return resolved;
}

function listBrowseDirectories(rawPath, { env = process.env, homeDir, allowedRoots } = {}) {
  let target = validateBrowsePath(rawPath, { env, homeDir, allowedRoots });

  while (!isExistingDirectory(target)) {
    const parent = dirname(target);
    if (parent === target) break;
    if (
      Array.isArray(allowedRoots) &&
      allowedRoots.length > 0 &&
      !allowedRoots.some((root) => isWithinRoot(resolve(root), parent))
    ) {
      break;
    }
    target = parent;
  }

  if (!isExistingDirectory(target)) {
    throw new SetupHttpError(404, `Directory does not exist: ${target}`);
  }

  let rawEntries = [];
  try {
    rawEntries = readdirSync(target, { withFileTypes: true });
  } catch (err) {
    throw new SetupHttpError(403, `Cannot read directory "${target}": ${err?.message ?? err}`);
  }

  const dirs = [];
  for (const entry of rawEntries) {
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink?.()) {
      isDir = isExistingDirectory(join(target, entry.name));
    }
    if (!isDir) continue;
    const fullPath = join(target, entry.name);
    dirs.push({
      name: entry.name,
      path: fullPath,
      hasDb: isExistingFile(dbPath(fullPath)),
    });
  }

  dirs.sort((a, b) => {
    if (a.hasDb !== b.hasDb) return a.hasDb ? -1 : 1;
    const aDot = a.name.startsWith('.');
    const bDot = b.name.startsWith('.');
    if (aDot !== bDot) return aDot ? 1 : -1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const truncated = dirs.length > MAX_BROWSE_ENTRIES;
  const entries = truncated ? dirs.slice(0, MAX_BROWSE_ENTRIES) : dirs;
  const rawParent = dirname(target);
  const hasAllowedParent =
    rawParent !== target &&
    (!Array.isArray(allowedRoots) ||
      allowedRoots.length === 0 ||
      allowedRoots.some((root) => isWithinRoot(resolve(root), rawParent)));

  const rawHome = resolveHomeDir({ env, homeDir });
  const home =
    rawHome &&
    (!Array.isArray(allowedRoots) ||
      allowedRoots.length === 0 ||
      allowedRoots.some((root) => isWithinRoot(resolve(root), rawHome)))
      ? rawHome
      : null;

  return {
    ok: true,
    path: target,
    parent: hasAllowedParent ? rawParent : null,
    home,
    entries,
    truncated,
  };
}

function formatAgentForSetup(item) {
  const installed = item.status === 'ready' || item.status === 'login-required';
  const authenticated = item.status === 'ready';
  return {
    ...item,
    id: item.engine,
    name: item.label,
    installed: item.status === 'unknown' ? null : installed,
    authenticated,
    detail: item.summary,
    hint: item.action,
  };
}

function formatReadinessReport(report) {
  const list = (report?.list ?? []).map(formatAgentForSetup);
  const agents = {};
  for (const item of list) {
    agents[item.engine] = item;
  }
  return {
    ...report,
    agents,
    list,
    defaultAgent: report?.readyAgents?.[0] ?? null,
  };
}

function parseRequestedAgents(rawAgents, rawAgentId) {
  let list = null;
  if (rawAgentId !== undefined && rawAgentId !== null && String(rawAgentId).trim() !== '') {
    list = [String(rawAgentId)];
  } else if (Array.isArray(rawAgents)) {
    list = rawAgents;
  } else if (typeof rawAgents === 'string' && rawAgents.trim() !== '') {
    list = rawAgents.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (!list || list.length === 0) return DEFAULT_READINESS_AGENTS;

  const normalized = [];
  const seen = new Set();
  for (const entry of list) {
    const id = normalizeEngineId(String(entry ?? ''));
    if (!id || !DEFAULT_READINESS_AGENTS.includes(id)) {
      throw new SetupHttpError(
        400,
        `Unsupported agent "${String(entry ?? '')}". Expected one of: ${DEFAULT_READINESS_AGENTS.join(', ')}`,
      );
    }
    if (!seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }
  return normalized;
}

function buildRecentWorkspaces({ activeWorkspace, pendingWorkspace, status }) {
  const candidates = [
    activeWorkspace,
    pendingWorkspace,
    status?.onboarding?.workspace,
    status?.legacyWorkspace,
  ];
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    if (!item || typeof item !== 'string') continue;
    const norm = resolve(item);
    if (seen.has(norm) || !isValidWorkspaceDir(norm)) continue;
    seen.add(norm);
    out.push({
      path: norm,
      name: basename(norm) || norm,
    });
  }
  return out;
}

function assertPlainObject(body, { allowEmpty = false } = {}) {
  if (body === undefined && allowEmpty) return {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new SetupHttpError(400, 'Request body must be a JSON object');
  }
  return body;
}

function toHttpError(err) {
  if (err instanceof SetupHttpError) return err;
  if (err instanceof IncompatibleSchemaError || err instanceof SchemaTooNewError) {
    return new SetupHttpError(409, err.message, { code: err.name });
  }
  const msg = String(err?.message ?? err ?? 'Setup request failed');
  if (
    /Workspace path|not a directory|Database path exists|Invalid onboarding|Cannot resolve onboarding|Unsupported/i.test(
      msg,
    )
  ) {
    return new SetupHttpError(400, msg);
  }
  return new SetupHttpError(500, msg);
}

/**
 * Creates the authenticated `/api/setup/{status,workspace,agents,complete}` route handler.
 * Delegates persistence, database initialization, and agent probing to W1 services.
 */
export function createSetupRoutes(options = {}) {
  const {
    env = process.env,
    cwd = process.cwd(),
    homeDir,
    onboardingFile,
    cliWorkspace,
    cliDb,
    setup = false,
    allowedRoots,
    agentTimeoutMs,
    agentMaxOutputBytes,
    agentSpawn,
    codexOptions,
    getSetupStatusImpl = getSetupStatus,
    initializeWorkspaceImpl = initializeWorkspace,
    checkAgentReadinessImpl = checkAgentReadiness,
    saveOnboardingImpl = saveOnboarding,
    getWorkspace,
    isInitialized = () => false,
    isWorkerStarted = () => false,
    onComplete,
  } = options;

  let pendingWorkspace = null;
  let pendingWorkspaceName = null;
  let completedInSession = false;
  let completionInFlight = null;

  const effectiveEnv = () => {
    if (!completedInSession || !env || !Object.prototype.hasOwnProperty.call(env, 'RELIE_SETUP')) {
      return env;
    }
    const copy = { ...env };
    delete copy.RELIE_SETUP;
    return copy;
  };

  const buildStatusPayload = ({ reopen = false } = {}) => {
    const activeWorkspace = typeof getWorkspace === 'function' ? getWorkspace() : null;
    const baseWorkspace = completedInSession ? undefined : cliWorkspace;
    const baseDb = completedInSession ? undefined : cliDb;
    const baseSetup = completedInSession ? false : Boolean(setup);
    let status = getSetupStatusImpl({
      env: effectiveEnv(),
      cwd,
      homeDir,
      file: onboardingFile,
      workspace: baseWorkspace,
      db: baseDb,
      setup: baseSetup,
      reopen: Boolean(reopen),
    });

    // When runWeb({ db, workspace }) is called directly without onboarding.json or --workspace,
    // treat the already-initialized activeWorkspace as an explicit workspace rather than fresh setup.
    if (status.needsSetup && !reopen && !baseSetup && isInitialized() && activeWorkspace && !baseWorkspace && !baseDb) {
      status = getSetupStatusImpl({
        env: effectiveEnv(),
        cwd,
        homeDir,
        file: onboardingFile,
        workspace: activeWorkspace,
        db: undefined,
        setup: false,
        reopen: false,
      });
    }

    const home = resolveHomeDir({ env, homeDir });
    const suggestedPath =
      pendingWorkspace ??
      status.workspace ??
      status.legacyWorkspace ??
      status.staleWorkspace ??
      (home ? join(home, 'source', 'relie-workspace') : null);

    return {
      ...status,
      initialized: Boolean(isInitialized()),
      workerStarted: Boolean(isWorkerStarted()),
      pendingWorkspace,
      suggestedPath,
      ...(status.reason === 'interrupted' && status.workspaceValid ? { step: 'agents' } : {}),
      recentWorkspaces: buildRecentWorkspaces({
        activeWorkspace,
        pendingWorkspace,
        status,
      }),
      defaultAgent: status.onboarding?.defaultAgent ?? null,
    };
  };

  const handleWorkspace = async (ctx) => {
    const body = assertPlainObject(ctx.body);
    const mode = body.mode === undefined ? 'create' : body.mode;
    if (mode !== 'create' && mode !== 'open') {
      throw new SetupHttpError(400, 'Invalid workspace mode: expected "create" or "open"');
    }

    let cleanName = null;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== 'string') {
        throw new SetupHttpError(400, 'Workspace name must be a string');
      }
      cleanName = body.name.trim() || null;
    }

    const validatedPath = validateWorkspacePath(body.path ?? body.workspace, {
      env,
      homeDir,
      allowedRoots,
    });

    if (mode === 'open') {
      if (!existsSync(validatedPath)) {
        throw new SetupHttpError(404, `Workspace directory does not exist: ${validatedPath}`);
      }
      if (!statSync(validatedPath).isDirectory()) {
        throw new SetupHttpError(400, `Workspace path exists and is not a directory: ${validatedPath}`);
      }
      const targetDb = dbPath(validatedPath);
      if (!existsSync(targetDb)) {
        throw new SetupHttpError(
          404,
          `No relie.db found in "${validatedPath}". Choose Create new to initialize a workspace here.`,
        );
      }
      if (!statSync(targetDb).isFile()) {
        throw new SetupHttpError(400, `Database path exists and is not a file: ${targetDb}`);
      }
    } else if (existsSync(validatedPath) && !statSync(validatedPath).isDirectory()) {
      throw new SetupHttpError(400, `Workspace path exists and is not a directory: ${validatedPath}`);
    }

    const result = initializeWorkspaceImpl(validatedPath);
    // A newly created default relie.db would otherwise look like a legacy
    // installation after a restart between the workspace and agent screens.
    const stateOptions = { env, homeDir, file: onboardingFile, cwd };
    if (onboardingPath(stateOptions) && !isInitialized() && !readOnboarding(stateOptions)?.completedAt) {
      saveOnboardingImpl(
        {
          workspace: result.workspace,
          completedAt: null,
          ...(cleanName ? { workspaceName: cleanName } : {}),
        },
        stateOptions,
      );
    }
    pendingWorkspace = result.workspace;
    pendingWorkspaceName = cleanName;

    return {
      ok: true,
      mode,
      workspace: {
        path: result.workspace,
        name: cleanName,
        dbPath: result.dbPath,
        created: result.created,
        schemaVersion: result.schemaVersion,
      },
      initialized: Boolean(isInitialized()),
      workerStarted: Boolean(isWorkerStarted()),
    };
  };

  const handleAgents = async (ctx) => {
    let rawAgents = ctx.query?.get('agents') ?? undefined;
    let rawAgentId;
    if (ctx.method === 'POST') {
      const body = assertPlainObject(ctx.body, { allowEmpty: true });
      if (body.agents !== undefined) rawAgents = body.agents;
      if (body.agentId !== undefined) rawAgentId = body.agentId;
    }
    const agents = parseRequestedAgents(rawAgents, rawAgentId);
    const activeWorkspace =
      pendingWorkspace ??
      (typeof getWorkspace === 'function' ? getWorkspace() : null) ??
      cwd;

    const report = await checkAgentReadinessImpl({
      agents,
      env,
      cwd: isExistingDirectory(activeWorkspace) ? activeWorkspace : cwd,
      ...(agentTimeoutMs !== undefined ? { timeoutMs: agentTimeoutMs } : {}),
      ...(agentMaxOutputBytes !== undefined ? { maxOutputBytes: agentMaxOutputBytes } : {}),
      ...(agentSpawn !== undefined ? { spawn: agentSpawn } : {}),
      ...(codexOptions !== undefined ? { codexOptions } : {}),
      parallel: true,
    });

    return formatReadinessReport(report);
  };

  const handleComplete = async (ctx) => {
    const body = assertPlainObject(ctx.body, { allowEmpty: true });

    let cleanName = pendingWorkspaceName;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== 'string') {
        throw new SetupHttpError(400, 'Workspace name must be a string');
      }
      cleanName = body.name.trim() || null;
    }

    const activeWorkspace = typeof getWorkspace === 'function' ? getWorkspace() : null;
    const explicitRaw = body.workspace ?? body.path;
    const targetRaw = explicitRaw ?? pendingWorkspace ?? activeWorkspace;
    if (!targetRaw) {
      throw new SetupHttpError(400, 'Workspace path is required');
    }
    const validatedPath = validateWorkspacePath(targetRaw, { env, homeDir, allowedRoots });

    const rawAgent = body.defaultAgent ?? body.agent;
    const hasAgentValue =
      rawAgent !== undefined && rawAgent !== null && String(rawAgent).trim() !== '';
    let resolvedAgent = null;
    let skipped = Boolean(body.skipped === true || !hasAgentValue);

    if (body.skipped !== true && hasAgentValue) {
      if (typeof rawAgent !== 'string') {
        throw new SetupHttpError(400, 'Default agent must be a string');
      }
      const normalized = normalizeEngineId(rawAgent);
      if (!normalized || !DEFAULT_ENGINES.includes(normalized)) {
        throw new SetupHttpError(
          400,
          `Unsupported agent "${rawAgent}". Expected one of: ${DEFAULT_READINESS_AGENTS.join(', ')}`,
        );
      }
      resolvedAgent = normalized;
      skipped = false;
    }

    if (completionInFlight) {
      return completionInFlight;
    }

    completionInFlight = (async () => {
      const initResult = initializeWorkspaceImpl(validatedPath);
      const saved = saveOnboardingImpl(
        {
          workspace: initResult.workspace,
          ...(cleanName ? { workspaceName: cleanName } : {}),
          defaultAgent: resolvedAgent,
          skipped,
        },
        { env, homeDir, file: onboardingFile, cwd },
      );

      pendingWorkspace = null;
      pendingWorkspaceName = null;
      completedInSession = true;

      let runtimeResult = null;
      if (typeof onComplete === 'function') {
        runtimeResult = await onComplete({
          workspace: initResult.workspace,
          dbPath: initResult.dbPath,
          name: cleanName,
          defaultAgent: resolvedAgent,
          skipped,
          onboarding: saved,
        });
      }

      return {
        ok: true,
        completed: true,
        initialized: Boolean(runtimeResult?.initialized ?? isInitialized()),
        workerStarted: Boolean(runtimeResult?.workerStarted ?? isWorkerStarted()),
        workspace: initResult.workspace,
        dbPath: initResult.dbPath,
        defaultAgent: resolvedAgent,
        skipped,
        onboarding: saved,
        status: buildStatusPayload({ reopen: false }),
      };
    })();

    try {
      return await completionInFlight;
    } finally {
      completionInFlight = null;
    }
  };

  return async (ctx) => {
    const pathname = ctx?.pathname ?? '';
    if (pathname !== SETUP_PREFIX && !pathname.startsWith(`${SETUP_PREFIX}/`)) {
      return false;
    }
    const method = (ctx?.method ?? 'GET').toUpperCase();

    try {
      if (method === 'GET' && pathname === '/api/setup/status') {
        const reopen =
          isTruthyQuery(ctx.query?.get('reopen')) || isTruthyQuery(ctx.query?.get('setup'));
        return buildStatusPayload({ reopen });
      }
      if (method === 'GET' && pathname === '/api/setup/browse') {
        const targetPath = ctx.query?.get('path') ?? undefined;
        return listBrowseDirectories(targetPath, { env, homeDir, allowedRoots });
      }
      if (method === 'POST' && pathname === '/api/setup/workspace') {
        return await handleWorkspace(ctx);
      }
      if ((method === 'GET' || method === 'POST') && pathname === '/api/setup/agents') {
        return await handleAgents(ctx);
      }
      if (method === 'POST' && pathname === '/api/setup/complete') {
        return await handleComplete(ctx);
      }
      return sendJson(ctx.res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const httpErr = toHttpError(err);
      return sendJson(ctx.res, httpErr.status, {
        error: httpErr.message,
        ...(httpErr.code ? { code: httpErr.code } : {}),
      });
    }
  };
}

/**
 * Starts the authenticated HTTP server via `startWebServer` before database initialization.
 * Routes `/api/setup/*` immediately and delegates remaining `/api/*` requests to an
 * attachable runtime handler once Study initializes.
 */
export async function startSetupServer({
  host = '127.0.0.1',
  port = 0,
  token,
  publicDir,
  heartbeatMs,
  ...setupOptions
} = {}) {
  let runtimeHandle = null;
  let serverRef = null;

  const setupRoutes = createSetupRoutes({
    ...setupOptions,
    onComplete: async (info) => {
      if (typeof setupOptions.onComplete === 'function') {
        return setupOptions.onComplete({ ...info, server: serverRef });
      }
      return null;
    },
  });

  const handle = async (ctx) => {
    const setupResult = await setupRoutes(ctx);
    if (setupResult !== false) return setupResult;

    if (runtimeHandle) {
      return runtimeHandle(ctx);
    }

    if (ctx.pathname === '/api' || ctx.pathname.startsWith('/api/')) {
      return sendJson(ctx.res, 503, {
        error: 'Workspace setup is required before database access',
        needsSetup: true,
      });
    }

    return false;
  };

  serverRef = await startWebServer({
    host,
    port,
    token,
    publicDir,
    heartbeatMs,
    handle,
  });

  return {
    ...serverRef,
    loginUrl: `${serverRef.url}/?t=${serverRef.token}`,
    setRuntimeHandle(fn) {
      runtimeHandle = typeof fn === 'function' ? fn : null;
    },
    hasRuntimeHandle() {
      return Boolean(runtimeHandle);
    },
  };
}
