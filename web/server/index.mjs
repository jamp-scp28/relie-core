import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWorkerStatus } from '../../src/app/loop-status.mjs';
import { createPinsStore, defaultPinsPath } from '../../src/app/pins.mjs';
import { defaultSeenPath } from '../../src/app/seen.mjs';
import { listGoals } from '../../src/infra/db/goals.mjs';
import { listSessions } from '../../src/infra/db/sessions.mjs';
import { createConfigRoutes } from './config-routes.mjs';
import { createGoalRoutes, unseenSessionIds, withLoopSteps } from './goal-routes.mjs';
import { startWebServer } from './http.mjs';
import { createRoutes } from './routes.mjs';
import { loadTree } from './tree.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = resolve(HERE, '..', 'public');
const TREE_RE = /^\/api\/tree\/([^/]+)$/;

/**
 * Boots relie-web: the local HTTP/SSE server, the `/api` routes, goal/pin/tree/config routes, and a
 * broadcaster that pushes `{sessions, goals, approvals, pins, unseen}` snapshots over SSE on change.
 * @returns {Promise<{url: string, port: number, token: string, loginUrl: string, close: () => Promise<void>}>}
 */
export async function runWeb({
  db,
  workspace,
  api,
  port = 0,
  host = '127.0.0.1',
  token,
  pollMs = 1500,
  pinsFile = defaultPinsPath(),
  seenFile = defaultSeenPath(),
} = {}) {
  const routes = createRoutes({ api, db, workspace });
  const goalRoutes = createGoalRoutes({ db, api, pinsFile, seenFile });
  const configRoutes = createConfigRoutes({ db, workspace });

  const snapshot = async () => {
    let approvals = [];
    try {
      const res = await api?.listApprovals?.();
      approvals = Array.isArray(res) ? res : (res?.approvals ?? []);
    } catch {
      approvals = [];
    }
    const sessions = listSessions(db, { open: true, limit: 150 });
    return {
      sessions,
      goals: withLoopSteps(db, listGoals(db)),
      approvals,
      pins: createPinsStore({ file: pinsFile }).ids(),
      unseen: unseenSessionIds(sessions, seenFile),
      // Lets the UI show "coordinator is choosing the next step" between loop sessions.
      worker: readWorkerStatus(workspace),
    };
  };

  const handle = async (ctx) => {
    const { req, res, url, pathname, method, body, rawBody } = ctx;
    if (method === 'GET' && pathname === '/api/snapshot') return snapshot();
    const tree = method === 'GET' ? TREE_RE.exec(pathname) : null;
    if (tree) {
      const result = loadTree(db, decodeURIComponent(tree[1]));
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
  };

  const server = await startWebServer({ host, port, token, publicDir: PUBLIC_DIR, handle });

  let last = '';
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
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
  const timer = setInterval(tick, pollMs);
  timer.unref?.();

  return {
    url: server.url,
    port: server.port,
    token: server.token,
    loginUrl: `${server.url}/?t=${server.token}`,
    close: async () => {
      clearInterval(timer);
      await server.close();
    },
  };
}
