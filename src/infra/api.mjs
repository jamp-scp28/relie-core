import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Minimal client for the running Relie server (the desktop app's local API).
 * The server publishes its port and master token in `<workspace>/secrets/api.json`.
 */
export class RelieApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'RelieApiError';
    this.status = status;
  }
}

/** Reads `{ port, token }` from the workspace, or null when Relie hasn't published it. */
export function readApiAccess(workspace) {
  if (!workspace) return null;
  try {
    const raw = JSON.parse(readFileSync(join(workspace, 'secrets', 'api.json'), 'utf8'));
    if (!raw?.port || !raw?.token) return null;
    return { port: Number(raw.port), token: String(raw.token) };
  } catch {
    return null;
  }
}

/**
 * Creates an API client. `fetchImpl` is injectable for tests.
 * Every method throws RelieApiError with a short, user-facing message.
 */
export function createApi({ workspace, access = null, fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const resolved = () => {
    const a = access ?? readApiAccess(workspace);
    if (!a) throw new RelieApiError('Relie is not running (no secrets/api.json in the workspace)');
    return a;
  };

  const call = async (method, path, body) => {
    const { port, token } = resolved();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${port}/api${path}`, {
        method,
        headers: { 'x-relie-token': token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new RelieApiError(
        err?.name === 'AbortError' ? `Relie did not answer ${method} ${path}` : `Relie is not reachable on port ${port}`,
      );
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const msg = json?.error ?? json?.message ?? (text || res.statusText);
      throw new RelieApiError(`${method} ${path}: ${String(msg).slice(0, 200)}`, res.status);
    }
    return json;
  };

  return {
    available: () => Boolean(access ?? readApiAccess(workspace)),
    /** { claude: [{id,label}], agy: [{id,label}] } */
    models: () => call('GET', '/models'),
    /** [{ name, description }] */
    skills: async () => (await call('GET', '/skills'))?.skills ?? [],
    /** [{ name, path }] */
    links: async () => (await call('GET', '/links'))?.links ?? [],
    /** [{ name, mention, enabled }] */
    plugins: async () => (await call('GET', '/plugins'))?.plugins ?? [],
    patchSettings: (patch) => call('PATCH', '/settings', patch),
    /** Starts a new agent chat; `goal:` lines in the prompt create a goal. Returns { id, project }. */
    createSession: async ({ prompt, engine = null, project = null }) => {
      const v = await call('POST', '/sessions', { prompt, engine, project });
      const s = v?.session ?? v ?? {};
      return { id: s.id ?? null, project: s.project ?? null, raw: v };
    },
    /** Starts a new agent chat working toward an existing open goal. Returns { id, project }. */
    startForGoal: async (goalId, { prompt = '', engine = null, model = null } = {}) => {
      const v = await call('POST', `/goals/${encodeURIComponent(goalId)}/start`, {
        prompt,
        ...(engine ? { engine } : {}),
        ...(model ? { model } : {}),
      });
      const s = v?.session ?? v ?? {};
      return { id: s.id ?? null, project: s.project ?? null, raw: v };
    },
    /** Sends another message to an existing chat (queues if it's busy). */
    sendMessage: (id, prompt, { queue = null } = {}) =>
      call('POST', `/sessions/${encodeURIComponent(id)}/messages`, { prompt, ...(queue != null ? { queue } : {}) }),
    stopSession: (id) => call('POST', `/sessions/${encodeURIComponent(id)}/stop`, {}),
  };
}

/** The settings key Relie uses for each engine's default model. */
export function modelSettingKey(engine) {
  if (engine === 'claude') return 'claudeModel';
  if (engine === 'agy') return 'agyModel';
  return null;
}
