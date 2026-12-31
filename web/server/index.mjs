import { ensureWriters, launchWriters } from '../../src/infra/delegate-writers.mjs';
import { ensureReturns, deliverReturns } from '../../src/app/delegate-results.mjs';
import { refreshProviderUsage } from '../../src/infra/provider-usage.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWorkerStatus } from '../../src/app/loop-status.mjs';
import { createPinsStore, defaultPinsPath } from '../../src/app/pins.mjs';
import { defaultSeenPath } from '../../src/app/seen.mjs';
import { hostWorker as defaultHostWorker } from '../../src/app/worker-host.mjs';
import { listGoals } from '../../src/infra/db/goals.mjs';
import { openDb as defaultOpenDb } from '../../src/infra/db/mod.mjs';
import { listSessions } from '../../src/infra/db/sessions.mjs';
import { connectApi as defaultConnectApi } from '../../src/infra/standalone-api.mjs';
import { readAdaptiveSummary } from './adaptive-routes.mjs';
import { createConfigRoutes } from './config-routes.mjs';
import { createGoalRoutes, unseenSessionIds, withLoopSteps } from './goal-routes.mjs';
import { createRoutes } from './routes.mjs';
import { startSetupServer } from './setup.mjs';
import { loadTree } from './tree.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = resolve(HERE, '..', 'public');
const TREE_RE = /^\/api\/tree\/([^/]+)$/;

/**
 * Boots relie-web through `web/server/setup.mjs` (`startWebServer` before `openDb`):
 * - When `db` is provided, immediately mounts Study routes (`/api/snapshot`, `/api/tree/:id`,
 *   goal/config/core routes) and starts SSE snapshot polling alongside `/api/setup/*`.
 * - When `db` is omitted, serves authenticated `/api/setup/{status,workspace,agents,complete}`
 *   first and activates Study + workers only after setup completion initializes the workspace.
 * @returns {Promise<{url: string, port: number, token: string, loginUrl: string, close: () => Promise<void>}>}
 */
export async function runWeb({
  db = null,
  workspace = null,
  api = null,
  supervisor = null,
  port = 0,
  host = '127.0.0.1',
  token,
  pollMs = 1500,
  pinsFile = defaultPinsPath(),
  seenFile = defaultSeenPath(),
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
  getSetupStatusImpl,
  initializeWorkspaceImpl,
  checkAgentReadinessImpl,
  saveOnboardingImpl,
  onComplete,
  openDbImpl = defaultOpenDb,
  connectApiImpl = defaultConnectApi,
  hostWorkerImpl = defaultHostWorker,
} = {}) {
  let activeDb = db ?? null;
  let activeWorkspace = workspace ?? null;
  let activeApi = api ?? null;
  let activeSupervisor = supervisor ?? null;
  let workerStarted = false;

  let ownedDb = null;
  let ownedApi = null;
  let ownedStopWorker = async () => {};

  const stopOwnedRuntime = async () => {
    const prevStop = ownedStopWorker;
    ownedStopWorker = async () => {};
    await prevStop();
    try {
      ownedApi?.shutdown?.();
    } catch {
      // ignore
    }
    ownedApi = null;
    if (ownedDb) {
      try {
        ownedDb.close();
      } catch {
        // ignore
      }
      ownedDb = null;
    }
  };

  let last = '';
  let busy = false;
  let timer = null;
  let usageTimer;
  const syncUsage = () => {
    if (activeDb && activeWorkspace) void refreshProviderUsage(activeDb, activeWorkspace).catch(() => {});
  };
  let server = null;

  const snapshot = async () => {
    let approvals = [];
    try {
      const res = await activeApi?.listApprovals?.();
      approvals = Array.isArray(res) ? res : (res?.approvals ?? []);
    } catch {
      approvals = [];
    }
    const sessions = listSessions(activeDb, { open: true, limit: 150 });
    return {
      sessions,
      goals: withLoopSteps(activeDb, listGoals(activeDb)),
      approvals,
      pins: createPinsStore({ file: pinsFile }).ids(),
      unseen: unseenSessionIds(sessions, seenFile),
      // Lets the UI show "coordinator is choosing the next step" between loop sessions.
      worker: readWorkerStatus(activeWorkspace),
      adaptive: readAdaptiveSummary(activeDb, activeSupervisor),
    };
  };

  const tick = async () => {
    if (busy || !activeDb || !server) return;
    busy = true;
    try {
      await launchWriters(activeDb, activeApi);
      await deliverReturns(activeDb, activeApi);
      const snap = await snapshot();
      const json = JSON.stringify(snap);
      if (json !== last) {
        last = json;
        server.broadcast(null, snap);
      }
    } catch {
      // A transient DB lock must not kill the broadcaster.
    } finally {
      busy = false;
    }
  };

  const activateStudy = ({ db: nextDb, workspace: nextWorkspace, api: nextApi, supervisor: nextSupervisor = activeSupervisor }) => {
    activeDb = nextDb;
    ensureReturns(activeDb);
    ensureWriters(activeDb);
    activeWorkspace = nextWorkspace ?? null;
    activeApi = nextApi ?? null;
    activeSupervisor = nextSupervisor ?? null;
    syncUsage();
    usageTimer ??= setInterval(syncUsage, 5 * 60_000);
    usageTimer.unref?.();
    last = '';

    const routes = createRoutes({
      api: activeApi, db: activeDb, workspace: activeWorkspace, supervisor: activeSupervisor,
      pinsFile, broadcast: (event, data) => server?.broadcast(event, data),
    });
    const goalRoutes = createGoalRoutes({ db: activeDb, api: activeApi, pinsFile, seenFile });
    const configRoutes = createConfigRoutes({ db: activeDb, workspace: activeWorkspace });

    server.setRuntimeHandle(async (ctx) => {
      const { req, res, url, pathname, method, body, rawBody } = ctx;
      if (method === 'GET' && pathname === '/api/snapshot') return snapshot();
      const tree = method === 'GET' ? TREE_RE.exec(pathname) : null;
      if (tree) {
        const result = loadTree(activeDb, decodeURIComponent(tree[1]));
        if (!result) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Session not found' }));
          return true;
        }
        return result;
      }
      const extra = await goalRoutes(ctx);
      if (extra !== false) return extra;
      const configResult = await configRoutes(ctx);
      if (configResult !== false) return configResult;
      // Attachments are raw bytes, not JSON.
      const payload = pathname === '/api/attachments' ? rawBody : body;
      return routes(req, res, url, payload);
    });

    if (!timer) {
      timer = setInterval(tick, pollMs);
      timer.unref?.();
    }
  };

  const handleComplete = async (info) => {
    if (typeof onComplete === 'function') {
      const res = await onComplete(info);
      if (res?.db) {
        activateStudy({
          db: res.db,
          workspace: res.workspace ?? info.workspace,
          api: res.api ?? activeApi,
        });
        void tick();
      }
      if (typeof res?.workerStarted === 'boolean') {
        workerStarted = res.workerStarted;
      }
      return {
        initialized: Boolean(activeDb),
        workerStarted,
        ...res,
      };
    }

    if (activeDb && activeWorkspace === info.workspace) {
      return {
        initialized: true,
        workerStarted,
      };
    }

    await stopOwnedRuntime();
    const nextDb = openDbImpl(info.dbPath, { readonly: false });
    let nextApi = null;
    let nextStopWorker = async () => {};
    try {
      nextApi = await connectApiImpl({ db: nextDb, workspace: info.workspace });
      nextStopWorker = hostWorkerImpl({ db: nextDb, workspace: info.workspace });
    } catch (err) {
      try {
        nextApi?.shutdown?.();
      } catch {
        // ignore
      }
      try {
        nextDb.close();
      } catch {
        // ignore
      }
      throw err;
    }

    ownedDb = nextDb;
    ownedApi = nextApi;
    ownedStopWorker = typeof nextStopWorker === 'function' ? nextStopWorker : async () => {};
    workerStarted = true;
    activateStudy({ db: nextDb, workspace: info.workspace, api: nextApi });
    void tick();

    return {
      initialized: true,
      workerStarted,
    };
  };

  server = await startSetupServer({
    host,
    port,
    token,
    publicDir: PUBLIC_DIR,
    env,
    cwd,
    homeDir,
    onboardingFile,
    cliWorkspace,
    cliDb,
    setup,
    allowedRoots,
    agentTimeoutMs,
    agentMaxOutputBytes,
    agentSpawn,
    codexOptions,
    getSetupStatusImpl,
    initializeWorkspaceImpl,
    checkAgentReadinessImpl,
    saveOnboardingImpl,
    getWorkspace: () => activeWorkspace,
    isInitialized: () => Boolean(activeDb),
    isWorkerStarted: () => workerStarted,
    onComplete: handleComplete,
  });

  if (activeDb) {
    activateStudy({ db: activeDb, workspace: activeWorkspace, api: activeApi });
  }

  return {
    url: server.url,
    port: server.port,
    token: server.token,
    loginUrl: server.loginUrl,
    isInitialized: () => Boolean(activeDb),
    isWorkerStarted: () => workerStarted,
    close: async () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      clearInterval(usageTimer);
      await server.close();
      await stopOwnedRuntime();
    },
  };
}
