import { listGoals } from '../../src/infra/db/goals.mjs';
import { getSession, getTurns, listSessionIndex, listSessions } from '../../src/infra/db/sessions.mjs';
import { getSessionOrigins } from '../../src/infra/db/provenance.mjs';
import { sessionUsage } from '../../src/infra/provider-usage.mjs';
import { deskEngineStatus } from '../../src/domain/desk.mjs';
import { probeDesk } from '../../src/infra/desk-probe.mjs';
import { readDeskApprovedApps, writeDeskApprovedApps } from '../../src/infra/settings.mjs';
import { ADAPTIVE_ROUTES } from './adaptive-routes.mjs';
import { RETRO_ROUTES } from './retro-routes.mjs';

function sendJson(res, status, data) {
  const payload = JSON.stringify(data === undefined ? null : data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseSessionsQuery(url) {
  const openParam = url.searchParams.get('open');
  const open = openParam == null ? true : openParam !== 'false' && openParam !== '0';
  const q = url.searchParams.get('q') ?? '';
  const rawLimit = Number(url.searchParams.get('limit'));
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 50;
  return { open, q, limit };
}

async function readBackgroundAgents(api, id) {
  if (typeof api?.backgroundAgents !== 'function') return 0;
  try {
    return (await api.backgroundAgents(id)) ?? 0;
  } catch {
    return 0;
  }
}

async function readBackgroundCommands(api, id) {
  if (typeof api?.backgroundCommands !== 'function') return 0;
  try {
    return (await api.backgroundCommands(id)) ?? 0;
  } catch {
    return 0;
  }
}

const ROUTES = [
  ['GET', '/api/models', ({ api }) => api.models()],
  [
    'POST',
    '/api/models/refresh',
    ({ api }) => (typeof api.refreshModels === 'function' ? api.refreshModels() : api.models()),
  ],
  ['GET', '/api/skills', async ({ api }) => ({ skills: await api.skills() })],
  ['GET', '/api/links', async ({ api }) => ({ links: await api.links() })],
  ['POST', '/api/links', ({ api, body }) => api.addLink(body?.name, body?.path, body?.project != null ? { project: body.project } : {})],
  ['PATCH', /^\/api\/links\/([^/]+)$/, ({ api, body }, [name]) => api.updateLink(name, body ?? {})],
  ['DELETE', /^\/api\/links\/([^/]+)$/, ({ api }, [name]) => api.deleteLink(name)],

  ['GET', '/api/projects', async ({ api }) => ({ projects: await api.listProjects() })],
  ['POST', '/api/projects/items', ({ api, body }) => api.tagProjectItem(body ?? {})],
  ['DELETE', '/api/projects/items', ({ api, body }) => api.untagProjectItem(body ?? {})],
  ['PATCH', /^\/api\/projects\/([^/]+)$/, ({ api, body }, [name]) => api.setProject(name, body ?? {})],
  ['POST', /^\/api\/projects\/([^/]+)\/rename$/, ({ api, body }, [name]) => api.renameProject(name, body?.newName)],
  ['DELETE', /^\/api\/projects\/([^/]+)$/, ({ api }, [name]) => api.deleteProject(name)],

  ['GET', '/api/notes', async ({ api }) => ({ notes: await api.listNotes() })],
  ['POST', '/api/notes', ({ api, body }) => api.addNote(body?.text)],
  ['PATCH', /^\/api\/notes\/([^/]+)$/, ({ api, body }, [id]) => api.updateNote(id, body?.text)],
  ['DELETE', /^\/api\/notes\/([^/]+)$/, ({ api }, [id]) => api.deleteNote(id)],

  ['GET', '/api/plugins', async ({ api }) => ({ plugins: await api.plugins() })],
  ['GET', '/api/settings', ({ api }) => api.getSettings()],
  ['PATCH', '/api/settings', ({ api, body }) => api.patchSettings(body ?? {})],

  ['GET', '/api/session-index', ({ db }) => {
    const sessions = listSessionIndex(db);
    const origins = getSessionOrigins(db, sessions.map((s) => s.id));
    return { sessions: sessions.map((s) => ({ ...s, origin: origins.get(s.id)?.origin })) };
  }],
  [
    'GET',
    '/api/sessions',
    async ({ api, db, url }) => {
      const rows = listSessions(db, parseSessionsQuery(url));
      const sessions = await Promise.all(
        rows.map(async (session) => ({
          ...session,
          backgroundAgents: await readBackgroundAgents(api, session.id),
          backgroundCommands: await readBackgroundCommands(api, session.id),
        })),
      );
      return { sessions };
    },
  ],
  [
    'POST',
    '/api/sessions',
    ({ api, body }) =>
      api.createSession({
        ...(body ?? {}),
        origin: body?.origin ?? 'user',
        author: body?.author ?? 'human',
      }),
  ],
  [
    'GET',
    /^\/api\/sessions\/([^/]+)$/,
    async ({ api, db }, [id]) => {
      const session = getSession(db, id);
      if (!session) throw httpError(404, `Session ${id} not found`);
      const turns = getTurns(db, id);
      const activity = await api.getActivity(id);
      const queue = typeof api.getQueue === 'function' ? await api.getQueue(id).catch(() => []) : [];
      const backgroundAgents = await readBackgroundAgents(api, id);
      const backgroundCommands = await readBackgroundCommands(api, id);
      const usage = sessionUsage(db, id);
      return { session: { ...session, backgroundAgents, backgroundCommands }, turns, activity, queue, ...(usage && { usage }) };
    },
  ],
  [
    'POST',
    /^\/api\/sessions\/([^/]+)\/messages$/,
    ({ api, body }, [id]) =>
      api.sendMessage(id, body?.prompt, {
        ...(body?.queue != null ? { queue: body.queue } : {}),
        author: body?.author ?? 'human',
      }),
  ],
  [
    'POST',
    /^\/api\/sessions\/([^/]+)\/review$/,
    ({ api, body }, [id]) => {
      if (typeof api?.reviewAction !== 'function') throw httpError(501, 'Review actions are unavailable');
      return api.reviewAction(id, body ?? {});
    },
  ],
  ['POST', /^\/api\/sessions\/([^/]+)\/stop$/, ({ api }, [id]) => api.stopSession(id)],
  ['POST', /^\/api\/sessions\/([^/]+)\/agents\/stop$/, ({ api }, [id]) => api.stopBackgroundAgents(id)],
  ['POST', /^\/api\/sessions\/([^/]+)\/close$/, ({ api }, [id]) => api.closeSession(id)],
  ['GET', /^\/api\/sessions\/([^/]+)\/queue$/, async ({ api }, [id]) => ({ queue: await api.getQueue(id) })],
  [
    'DELETE',
    /^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/,
    async ({ api }, [id, index]) => ({ queue: await api.removeQueueItem(id, Number(index)) }),
  ],
  ['POST', /^\/api\/sessions\/([^/]+)\/goal$/, ({ api, body }, [id]) => api.setSessionGoal(id, body?.goalId ?? null)],

  ['GET', '/api/approvals', ({ api }) => api.listApprovals()],
  ['POST', /^\/api\/approvals\/([^/]+)$/, ({ api, body }, [id]) => api.answerApproval(id, body ?? {})],

  ['GET', '/api/goals', ({ db, url }) => ({ goals: listGoals(db, { all: url.searchParams.get('all') === 'true' }) })],
  [
    'POST',
    /^\/api\/goals\/([^/]+)\/start$/,
    ({ api, body }, [id]) =>
      api.startForGoal(id, {
        ...(body ?? {}),
        origin: body?.origin ?? 'user',
        author: body?.author ?? 'human',
      }),
  ],
  ['PATCH', /^\/api\/goals\/([^/]+)$/, ({ api, body }, [id]) => api.updateGoal(id, body ?? {})],
  ['POST', /^\/api\/goals\/([^/]+)\/reopen$/, ({ api, body }, [id]) => api.reopenGoal(id, body?.reason ?? '')],
  ['GET', /^\/api\/goals\/([^/]+)\/pause$/, ({ api }, [id]) => api.getGoalPause(id)],
  ['POST', /^\/api\/goals\/([^/]+)\/pause$/, ({ api, body }, [id]) => api.pauseGoal(id, body ?? {})],
  ['POST', /^\/api\/goals\/([^/]+)\/pause\/answer$/, ({ api, body }, [id]) => api.answerGoalPause(id, body ?? {})],
  ['POST', /^\/api\/goals\/([^/]+)\/resume$/, ({ api, body }, [id]) => api.resumeGoal(id, body ?? {})],

  ['POST', /^\/api\/proposals\/([^/]+)\/approve$/, ({ api, body }, [id]) => api.approveProposal(id, body ?? {})],
  ['DELETE', /^\/api\/proposals\/([^/]+)$/, ({ api }, [id]) => api.dismissProposal(id)],
  ['POST', /^\/api\/proposals\/([^/]+)\/goal$/, ({ api, body }, [id]) => api.promoteProposal(id, body ?? {})],

  ['GET', '/api/batches', async ({ api, url }) => ({ batches: await api.listBatches(url.searchParams.get('goalId')) })],
  ['POST', '/api/batches', ({ api, body }) => api.startBatch(body ?? {})],
  ['POST', '/api/batches/preview-repo', ({ api, body }) => api.previewBatchRepo(body ?? {})],
  ['GET', /^\/api\/batches\/([^/]+)$/, async ({ api }, [id]) => ({ batch: await api.getBatch(id) })],
  // `override: true` lands despite a failed/missing acceptance review (recorded on the goal).
  ['POST', /^\/api\/batches\/([^/]+)\/merge$/, ({ api, body }, [id]) => api.mergeBatch(id, { override: body?.override === true })],
  ['POST', /^\/api\/batches\/([^/]+)\/pr$/, ({ api, body }, [id]) => api.openBatchPr(id, { override: body?.override === true })],
  ['POST', /^\/api\/batches\/([^/]+)\/finish$/, ({ api, body }, [id]) => api.setBatchFinish(id, body?.finish)],
  ['POST', /^\/api\/batches\/([^/]+)\/cancel$/, ({ api }, [id]) => api.cancelBatch(id)],
  ['POST', /^\/api\/batches\/([^/]+)\/resolve$/, ({ api, body }, [id]) =>
    api.resolveBatch(id, { engine: body?.engine ?? null, model: body?.model ?? null })],
  ['POST', /^\/api\/batches\/([^/]+)\/retry$/, ({ api, body }, [id]) =>
    api.retryBatchTasks(id, {
      engine: body?.engine ?? null,
      model: body?.model ?? null,
      taskIds: Array.isArray(body?.taskIds) ? body.taskIds.map(Number).filter(Number.isInteger) : null,
    })],
  ['POST', /^\/api\/batches\/([^/]+)\/restack$/, ({ api }, [id]) => api.restackBatch(id)],
  ['POST', /^\/api\/batches\/([^/]+)\/autonomy$/, ({ api, body }, [id]) => api.setBatchAutonomy(id, body?.autonomy)],
  ['GET', /^\/api\/batches\/([^/]+)\/reviews$/, ({ api }, [id]) => api.listReviews(id)],
  ['POST', /^\/api\/batches\/([^/]+)\/reviews$/, ({ api, body }, [id]) => api.startReview(id, body ?? {})],
  ['POST', /^\/api\/batches\/([^/]+)\/fix$/, ({ api, body }, [id]) =>
    api.fixWave(id, { reviewId: body?.reviewId ?? null, engine: body?.engine ?? null, model: body?.model ?? null })],

  ['GET', '/api/review/profiles', async ({ api }) => ({ profiles: await api.reviewProfiles() })],

  ['GET', /^\/api\/gates\/([^/]+)\/diff$/, ({ api }, [id]) => api.gateDiff(id)],
  ['POST', /^\/api\/gates\/([^/]+)\/commit$/, ({ api, body }, [id]) => api.gateCommit(id, body?.message ?? null)],

  ['DELETE', /^\/api\/parked\/([^/]+)$/, ({ api }, [id]) => api.dismissParked(id)],

  ['GET', '/api/tasks', async ({ api, url }) => ({ tasks: await api.listTasks({ all: url.searchParams.get('all') === 'true' }) })],
  ['POST', '/api/tasks', ({ api, body }) => api.addTask(body ?? {})],
  ['PATCH', /^\/api\/tasks\/([^/]+)$/, ({ api, body }, [id]) => api.updateTask(id, body ?? {})],
  ['DELETE', /^\/api\/tasks\/([^/]+)$/, ({ api }, [id]) => api.deleteTask(id)],

  ['GET', '/api/limits', ({ api }) => api.limits()],
  [
    'GET',
    '/api/desk/status',
    async ({ probeDeskImpl }) => {
      const probe = await probeDeskImpl();
      const engines = {
        codex: deskEngineStatus('codex', probe?.engine?.codex),
        claude: deskEngineStatus('claude'),
        agy: deskEngineStatus('agy'),
      };
      const pipeMissing = !probe?.pipe?.reachable;
      return {
        ...probe,
        engines,
        pipeMissing,
        hint: pipeMissing ? 'Start Codex Desktop' : null,
      };
    },
  ],
  [
    'GET',
    '/api/desk/apps',
    ({ workspace }) => ({ apps: readDeskApprovedApps(workspace) }),
  ],
  [
    'PATCH',
    '/api/desk/apps',
    ({ workspace, body }) => {
      if (!workspace) throw httpError(503, 'Workspace is required');
      if (!Array.isArray(body?.apps)) throw httpError(400, 'apps must be an array');
      return { apps: writeDeskApprovedApps(workspace, body.apps) };
    },
  ],
  ['POST', '/api/attachments/clipboard', ({ api }) => api.attachFromClipboard()],
  ['POST', '/api/attachments', ({ api, url, body }) => api.attach(url.searchParams.get('name') ?? '', body)],

  ...ADAPTIVE_ROUTES,
  ...RETRO_ROUTES,
];

function matchRoute(method, pathname) {
  for (const [routeMethod, pattern, handler] of ROUTES) {
    if (routeMethod !== method) continue;
    if (typeof pattern === 'string') {
      if (pathname === pattern) return { handler, params: [] };
    } else {
      const m = pathname.match(pattern);
      if (m) return { handler, params: m.slice(1).map((v) => decodeURIComponent(v)) };
    }
  }
  return null;
}

/**
 * Creates an async HTTP request handler for `/api/*` routes.
 * Mirrors every `/api` path and verb in `src/infra/api.mjs` plus read endpoints for sessions and goals.
 */
export function createRoutes({ api, db, workspace, supervisor = null, probeDeskImpl = probeDesk } = {}) {
  return async (req, res, url, body) => {
    const parsedUrl = typeof url === 'string' ? new URL(url, 'http://localhost') : url;
    const pathname = parsedUrl?.pathname ?? '';
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      return false;
    }

    const method = String(req?.method || 'GET').toUpperCase();
    try {
      const matched = matchRoute(method, pathname);
      if (!matched) {
        sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
        return true;
      }
      const result = await matched.handler({ api, db, workspace, supervisor, probeDeskImpl, req, res, url: parsedUrl, body }, matched.params);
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
  };
}
