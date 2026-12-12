/**
 * HTTP routes for loop/project retrospectives and loop template revisions:
 * - GET /api/retros (collects pending retros first)
 * - POST /api/retros
 * - GET /api/retros/:id (collects when the session is idle)
 * - POST /api/retros/:id/apply
 * - GET /api/loops/:id/revisions
 * - POST /api/loops/:id/restore
 */
import { applyRetro, collectPendingRetros, collectRetro, repairRetro, startRetro } from '../../src/app/retro.mjs';
import {
  ensureLoopsSchema,
  getLoopTemplate,
  listLoopRevisions,
  restoreLoopRevision,
} from '../../src/infra/db/loops.mjs';
import { ensurePlaybookSchema, listEntries } from '../../src/infra/db/playbook.mjs';
import { listRetroAutoApplies } from '../../src/infra/db/retro-auto-applies.mjs';
import { listRetroDigests } from '../../src/infra/db/retro-evidence.mjs';
import { listRetroIssues } from '../../src/infra/db/retro-issues.mjs';
import { ensureRetrosSchema, getRetro, listRetros } from '../../src/infra/db/retros.mjs';
import { getSession } from '../../src/infra/db/sessions.mjs';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function requireDb(db) {
  if (!db) {
    throw httpError(503, 'Database is required');
  }
}

function parsePositiveInt(raw, label) {
  const str = String(raw ?? '').trim();
  if (!/^\d+$/.test(str)) {
    throw httpError(400, `Invalid ${label} id: ${raw}`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw httpError(400, `Invalid ${label} id: ${raw}`);
  }
  return num;
}

function normalizeBodyObject(body) {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }
  return body;
}

function resolveLoopOrThrow(db, rawKey) {
  const key = String(rawKey ?? '').trim();
  if (!key) {
    throw httpError(400, 'Loop id is required');
  }
  if (/^-?\d+$/.test(key) && Number(key) <= 0) {
    throw httpError(400, `Invalid loop id: ${rawKey}`);
  }
  ensureLoopsSchema(db);
  const loop = getLoopTemplate(db, key);
  if (!loop) {
    throw httpError(404, `Loop "${key}" not found`);
  }
  return loop;
}

function loadContextPlaybook(db, retro) {
  ensurePlaybookSchema(db);
  const byId = new Map();
  const addAll = (rows) => {
    for (const row of rows) {
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
  };
  if (retro.loopId != null) {
    addAll(listEntries(db, { loopId: retro.loopId, status: 'active' }));
    if (retro.project) {
      addAll(
        listEntries(db, { project: retro.project, status: 'active' }).filter(
          (e) => e.loopId == null || e.loopId === Number(retro.loopId),
        ),
      );
    }
  } else if (retro.project) {
    addAll(listEntries(db, { project: retro.project, status: 'active' }));
  } else if (retro.repo) {
    addAll(listEntries(db, { repo: retro.repo, status: 'active' }));
  } else if (retro.goalId != null) {
    addAll(listEntries(db, { goalId: retro.goalId, status: 'active' }));
  } else {
    addAll(listEntries(db, { status: 'active' }));
  }
  return Array.from(byId.values());
}

async function handleListRetros({ db, url }) {
  requireDb(db);
  ensureRetrosSchema(db);
  collectPendingRetros(db);

  const filters = {};
  const params = url?.searchParams;
  if (params) {
    const rawLoopId = params.get('loopId');
    if (rawLoopId !== null && rawLoopId !== '') {
      filters.loopId = parsePositiveInt(rawLoopId, 'loop');
    }
    const rawGoalId = params.get('goalId');
    if (rawGoalId !== null && rawGoalId !== '') {
      filters.goalId = parsePositiveInt(rawGoalId, 'goal');
    }
    const rawProject = params.get('project');
    if (rawProject !== null && rawProject.trim() !== '') {
      filters.project = rawProject.trim();
    }
    const rawStatus = params.get('status');
    if (rawStatus !== null && rawStatus.trim() !== '') {
      filters.status = rawStatus.trim();
    }
    const rawLimit = params.get('limit');
    if (rawLimit !== null && rawLimit !== '') {
      const num = Number(rawLimit);
      if (!Number.isInteger(num) || num < 0) {
        throw httpError(400, 'Retro limit must be a non-negative integer');
      }
      filters.limit = num;
    }
  }

  const retros = listRetros(db, filters);
  return { retros };
}

async function handleStartRetro({ api, db, workspace, body }) {
  requireDb(db);
  if (!api || typeof api.createSession !== 'function') {
    throw httpError(503, 'Session API unavailable');
  }
  const payload = normalizeBodyObject(body);
  let limit;
  const rawLimit =
    payload.goals !== undefined && payload.goals !== null ? payload.goals : payload.limit;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw httpError(400, 'Retro limit must be a non-negative integer');
    }
    limit = parsed;
  }

  let maxSessions;
  if (
    payload.maxSessions !== undefined &&
    payload.maxSessions !== null &&
    payload.maxSessions !== ''
  ) {
    const parsed = Number(payload.maxSessions);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw httpError(400, 'Retro maxSessions must be a positive integer');
    }
    maxSessions = parsed;
  }

  const rawGoalId = payload.goalId ?? payload.goal_id;
  if (rawGoalId !== undefined && rawGoalId !== null && rawGoalId !== '') {
    parsePositiveInt(rawGoalId, 'goal');
  }

  let target = payload.target;
  if (target === undefined) {
    const next = { ...payload };
    delete next.limit;
    delete next.goals;
    delete next.maxSessions;
    if (next.loopId === undefined && next.loop_id === undefined && next.loop !== undefined) {
      next.loopId = next.loop;
    }
    target = next;
  }

  try {
    const retro = await startRetro({ db, api, target, limit, maxSessions, workspace });
    return { ok: true, retro };
  } catch (err) {
    if (/Loop template not found|Goal not found/i.test(err?.message)) {
      throw httpError(404, err.message);
    }
    if (
      /Invalid goalId|non-negative integer|positive integer|did not return a session id/i.test(
        err?.message,
      )
    ) {
      throw httpError(400, err.message);
    }
    throw err;
  }
}

async function handleGetRetro({ api, db }, [rawId]) {
  requireDb(db);
  const retroId = parsePositiveInt(rawId, 'retro');
  safe(() => ensureLoopsSchema(db));
  safe(() => ensurePlaybookSchema(db));
  ensureRetrosSchema(db);

  let retro = getRetro(db, retroId);
  if (!retro) {
    throw httpError(404, `Retro #${retroId} not found`);
  }

  let idle = true;
  if (retro.status === 'running' && retro.sessionId) {
    const session = safe(() => getSession(db, retro.sessionId), null);
    const activity =
      typeof api?.getActivity === 'function'
        ? await api.getActivity(retro.sessionId).catch(() => null)
        : null;
    const isRunning = session?.status === 'running' || Boolean(activity);
    if (isRunning) {
      idle = false;
    } else {
      retro = collectRetro(db, retro.id) ?? retro;
      idle = true;
    }
  }
  if (
    retro.status === 'needs_repair' &&
    retro.sessionId &&
    (retro.repairAttempts ?? 0) < 1 &&
    typeof api?.sendMessage === 'function'
  ) {
    retro = (await repairRetro(db, api, retro.id)) ?? retro;
    if (retro.status === 'running') {
      idle = false;
    }
  }

  const loop = retro.loopId != null ? safe(() => getLoopTemplate(db, retro.loopId), null) : null;
  const playbook = safe(() => loadContextPlaybook(db, retro), []);
  const digests = safe(() => listRetroDigests(db, retro.id), []);

  return {
    retro,
    idle,
    proposal: retro.metrics?.proposal ?? null,
    analysis: retro.metrics?.analysis ?? null,
    digests,
    loop,
    playbook,
  };
}

async function handleApplyRetro({ db, body }, [rawId]) {
  requireDb(db);
  const retroId = parsePositiveInt(rawId, 'retro');
  ensureLoopsSchema(db);
  ensurePlaybookSchema(db);
  ensureRetrosSchema(db);

  if (body !== undefined && body !== null && typeof body !== 'object' && body !== 'all') {
    throw httpError(400, 'Request body must be a JSON object');
  }
  if (Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object');
  }

  const existing = getRetro(db, retroId);
  if (!existing) {
    throw httpError(404, `Retro #${retroId} not found`);
  }
  if (existing.status !== 'ready') {
    throw httpError(409, `Retro #${retroId} is not ready to apply (status: ${existing.status})`);
  }

  let accept;
  if (body === 'all' || body?.all === true) {
    accept = 'all';
  } else if (body?.accept !== undefined) {
    accept = body.accept;
  } else {
    accept = body ?? {};
  }

  try {
    const applied = applyRetro(db, retroId, accept);
    const loop = applied?.loopId != null ? safe(() => getLoopTemplate(db, applied.loopId), null) : null;
    return {
      ok: true,
      retro: applied,
      ...(loop ? { loop } : {}),
    };
  } catch (err) {
    const msg = err?.message ?? String(err);
    if (/not found/i.test(msg)) throw httpError(404, msg);
    if (/not ready to apply/i.test(msg)) throw httpError(409, msg);
    if (/failed validation|no parsed proposal|must be|Invalid/i.test(msg)) {
      throw httpError(400, msg);
    }
    throw err;
  }
}

async function handleListLoopRevisions({ db, url }, [rawId]) {
  requireDb(db);
  const loop = resolveLoopOrThrow(db, rawId);
  const rawLimit = url?.searchParams?.get('limit');
  let limit;
  if (rawLimit !== null && rawLimit !== undefined && rawLimit !== '') {
    const num = Number(rawLimit);
    if (!Number.isInteger(num) || num < 0) {
      throw httpError(400, 'Loop revision limit must be a non-negative integer');
    }
    limit = num;
  }
  const revisions = listLoopRevisions(db, loop.id, limit !== undefined ? { limit } : {});
  return { loop, revisions };
}

async function handleRestoreLoopRevision({ db, body }, [rawId]) {
  requireDb(db);
  const loop = resolveLoopOrThrow(db, rawId);
  const payload = normalizeBodyObject(body);
  const rawRev = payload.revision ?? payload.rev;
  if (rawRev === undefined || rawRev === null || String(rawRev).trim() === '') {
    throw httpError(400, 'Revision is required');
  }
  const revToken = String(rawRev).trim().replace(/^r/i, '');
  const revNum = parsePositiveInt(revToken, 'revision');
  const summary = payload.summary ?? payload.reason;
  const restored = restoreLoopRevision(
    db,
    loop.id,
    revNum,
    summary !== undefined ? { summary: String(summary) } : undefined,
  );
  if (!restored) {
    throw httpError(404, `Revision r${revNum} not found for loop "${loop.name}"`);
  }
  return { ok: true, loop: restored, item: restored };
}

async function handleListRetroIssues({ db, url }) {
  requireDb(db);
  const filters = {};
  const params = url?.searchParams;
  if (params) {
    const rawRetroId = params.get('retroId');
    if (rawRetroId !== null && rawRetroId !== '') filters.retroId = parsePositiveInt(rawRetroId, 'retro');
    const rawLoopId = params.get('loopId');
    if (rawLoopId !== null && rawLoopId !== '') filters.loopId = parsePositiveInt(rawLoopId, 'loop');
    const rawGoalId = params.get('goalId');
    if (rawGoalId !== null && rawGoalId !== '') filters.goalId = parsePositiveInt(rawGoalId, 'goal');
    const rawProject = params.get('project');
    if (rawProject !== null && rawProject.trim() !== '') filters.project = rawProject.trim();
    const rawArea = params.get('area');
    if (rawArea !== null && rawArea.trim() !== '') filters.area = rawArea.trim();
    const rawStatus = params.get('status');
    if (rawStatus !== null && rawStatus.trim() !== '') filters.status = rawStatus.trim();
    const rawLimit = params.get('limit');
    if (rawLimit !== null && rawLimit !== '') {
      const num = Number(rawLimit);
      if (!Number.isInteger(num) || num < 0) {
        throw httpError(400, 'Retro issue limit must be a non-negative integer');
      }
      filters.limit = num;
    }
  }
  const issues = safe(() => listRetroIssues(db, filters), []);
  return { issues };
}

async function handleListRetroAutoApplies({ db, url }) {
  requireDb(db);
  const filters = {};
  const params = url?.searchParams;
  if (params) {
    const rawRetroId = params.get('retroId');
    if (rawRetroId !== null && rawRetroId !== '') filters.retroId = parsePositiveInt(rawRetroId, 'retro');
    const rawLoopId = params.get('loopId');
    if (rawLoopId !== null && rawLoopId !== '') filters.loopId = parsePositiveInt(rawLoopId, 'loop');
    const rawStatus = params.get('status');
    if (rawStatus !== null && rawStatus.trim() !== '') filters.status = rawStatus.trim();
    const rawLimit = params.get('limit');
    if (rawLimit !== null && rawLimit !== '') {
      const num = Number(rawLimit);
      if (!Number.isInteger(num) || num < 0) {
        throw httpError(400, 'Retro auto-apply limit must be a non-negative integer');
      }
      filters.limit = num;
    }
  }
  const autoApplies = safe(() => listRetroAutoApplies(db, filters), []);
  return { autoApplies };
}

export const RETRO_ROUTES = [
  ['GET', '/api/retros', handleListRetros],
  ['POST', '/api/retros', handleStartRetro],
  ['GET', '/api/retros/issues', handleListRetroIssues],
  ['GET', '/api/retros/auto-applies', handleListRetroAutoApplies],
  ['GET', /^\/api\/retros\/([^/]+)$/, handleGetRetro],
  ['POST', /^\/api\/retros\/([^/]+)\/apply$/, handleApplyRetro],
  ['GET', /^\/api\/loops\/([^/]+)\/revisions$/, handleListLoopRevisions],
  ['POST', /^\/api\/loops\/([^/]+)\/restore$/, handleRestoreLoopRevision],
];

function sendJson(res, status, data) {
  const payload = JSON.stringify(data === undefined ? null : data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Standalone route handler for `/api/retros*` and `/api/loops/:id/revisions|restore`.
 * Accepts either `(req, res, url, body)` or `({ method, pathname, url, body, res })`.
 */
export function createRetroRoutes({ api, db, workspace } = {}) {
  return async (reqOrCtx, resArg, urlArg, bodyArg) => {
    const isCtxObj =
      reqOrCtx &&
      typeof reqOrCtx === 'object' &&
      ('pathname' in reqOrCtx || 'url' in reqOrCtx) &&
      resArg === undefined;
    const method = String((isCtxObj ? reqOrCtx.method : reqOrCtx?.method) || 'GET').toUpperCase();
    const rawUrl = isCtxObj ? (reqOrCtx.url ?? reqOrCtx.pathname) : urlArg;
    const parsedUrl =
      typeof rawUrl === 'string' ? new URL(rawUrl, 'http://localhost') : rawUrl;
    const pathname = isCtxObj ? (reqOrCtx.pathname ?? parsedUrl?.pathname ?? '') : (parsedUrl?.pathname ?? '');
    const res = isCtxObj ? reqOrCtx.res : resArg;
    const body = isCtxObj ? reqOrCtx.body : bodyArg;

    for (const [routeMethod, pattern, handler] of RETRO_ROUTES) {
      if (routeMethod !== method) continue;
      let params = null;
      if (typeof pattern === 'string') {
        if (pathname === pattern) params = [];
      } else {
        const m = pathname.match(pattern);
        if (m) {
          try {
            params = m.slice(1).map((v) => decodeURIComponent(v));
          } catch {
            sendJson(res, 400, { error: 'Invalid URI encoding' });
            return true;
          }
        }
      }
      if (!params) continue;
      try {
        const result = await handler(
          { api, db, workspace, req: isCtxObj ? null : reqOrCtx, res, url: parsedUrl, body },
          params,
        );
        sendJson(res, 200, result);
        return true;
      } catch (err) {
        const status =
          err instanceof URIError
            ? 400
            : Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
              ? err.status
              : 500;
        sendJson(res, status, { error: err?.message ?? String(err) });
        return true;
      }
    }

    return false;
  };
}
