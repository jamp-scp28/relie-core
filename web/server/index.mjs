import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listGoals } from '../../src/infra/db/goals.mjs';
import { listSessions } from '../../src/infra/db/sessions.mjs';
import { startWebServer } from './http.mjs';
import { createRoutes } from './routes.mjs';
import { loadTree } from './tree.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = resolve(HERE, '..', 'public');
const TREE_RE = /^\/api\/tree\/([^/]+)$/;

/**
 * Boots relie-web: the local HTTP/SSE server, the `/api` routes, the tree route, and a
 * broadcaster that pushes `{sessions, goals, approvals}` snapshots over SSE when they change.
 * @returns {Promise<{url: string, port: number, token: string, close: () => Promise<void>}>}
 */
export async function runWeb({ db, workspace, api, port = 0, host = '127.0.0.1', token, pollMs = 1500 } = {}) {
  const routes = createRoutes({ api, db, workspace });

  const handle = async ({ req, res, url, pathname, method, body, rawBody }) => {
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
      let approvals = [];
      try {
        const res = await api?.listApprovals?.();
        approvals = Array.isArray(res) ? res : (res?.approvals ?? []);
      } catch {
        approvals = [];
      }
      const snapshot = {
        sessions: listSessions(db, { open: true, limit: 100 }),
        goals: listGoals(db),
        approvals,
      };
      const json = JSON.stringify(snapshot);
      if (json !== last) {
        last = json;
        server.broadcast(null, snapshot);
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
