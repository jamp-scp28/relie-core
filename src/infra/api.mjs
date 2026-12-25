import { modelSettingKey } from '../domain/engines.mjs';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

/**
 * Minimal client for the running Relie server (the desktop app's local API).
 * The server publishes its port and master token in `<workspace>/secrets/api.json`.
 */
export class RelieApiError extends Error {
  /** `unreachable`: Relie Desktop never got the request (not published / connection refused), so it is safe to redo elsewhere. */
  constructor(message, status = 0, { unreachable = false } = {}) {
    super(message);
    this.name = 'RelieApiError';
    this.status = status;
    this.unreachable = unreachable;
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
 * Resolves true when something accepts TCP connections on 127.0.0.1:`port`.
 * `secrets/api.json` outlives the desktop app, so its presence alone doesn't mean Relie is up.
 */
export function isPortOpen(port, { timeoutMs = 400 } = {}) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const sock = createConnection({ host: '127.0.0.1', port: Number(port) });
    const done = (ok) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * Creates an API client. `fetchImpl` is injectable for tests.
 * Every method throws RelieApiError with a short, user-facing message.
 */
export function createApi({ workspace, access = null, fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const resolved = () => {
    const a = access ?? readApiAccess(workspace);
    if (!a) throw new RelieApiError('Relie is not running (no secrets/api.json in the workspace)', 0, { unreachable: true });
    return a;
  };

  const request = async (method, path, { body, contentType } = {}) => {
    const { port, token } = resolved();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${port}/api${path}`, {
        method,
        headers: { 'x-relie-token': token, ...(contentType ? { 'content-type': contentType } : {}) },
        body,
        signal: ctrl.signal,
      });
    } catch (err) {
      // A timeout may have reached Relie (the action could have run): only a refused connection is "unreachable".
      throw new RelieApiError(
        err?.name === 'AbortError' ? `Relie did not answer ${method} ${path}` : `Relie is not reachable on port ${port}`,
        0,
        { unreachable: err?.name !== 'AbortError' },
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

  const call = (method, path, body) =>
    request(method, path, {
      body: body !== undefined ? JSON.stringify(body) : undefined,
      contentType: body !== undefined ? 'application/json' : undefined,
    });

  const callRaw = (method, path, bytes) =>
    request(method, path, {
      body: bytes,
      contentType: 'application/octet-stream',
    });

  const batchAction = (id, action, body = {}) => call('POST', `/batches/${encodeURIComponent(id)}/${action}`, body ?? {});
  /** `{ engine, model }` request fields, leaving out empty ones. */
  const routeBody = ({ engine = null, model = null } = {}) => ({
    ...(engine ? { engine } : {}),
    ...(model ? { model } : {}),
  });

  return {
    available: () => Boolean(access ?? readApiAccess(workspace)),
    /** Like `available()`, but also checks that the published port is actually listening. */
    reachable: async () => {
      const a = access ?? readApiAccess(workspace);
      return Boolean(a) && isPortOpen(a.port);
    },
    /** { claude: [{id,label}], agy: [{id,label}] } */
    models: () => call('GET', '/models'),
    /** Refreshes agy models from `agy models` and returns the updated map. */
    refreshModels: () => call('POST', '/models/refresh'),
    /** [{ name, description }] */
    skills: async () => (await call('GET', '/skills'))?.skills ?? [],
    /** [{ name, path }] */
    links: async () => (await call('GET', '/links'))?.links ?? [],
    /** Registers a folder link (@name -> path). */
    addLink: (name, path, { project = null } = {}) =>
      call('POST', '/links', { name, path, ...(project != null ? { project } : {}) }),
    /** Updates a folder link's path, project, or name. */
    updateLink: (name, patch) => call('PATCH', `/links/${encodeURIComponent(name)}`, patch),
    /** Deletes a folder link. */
    deleteLink: (name) => call('DELETE', `/links/${encodeURIComponent(name)}`),
    /** Lists project metadata objects. */
    listProjects: async () => (await call('GET', '/projects'))?.projects ?? [],
    /** Upserts a project's category and/or archived flag. */
    setProject: (name, patch = {}) => call('PATCH', `/projects/${encodeURIComponent(name)}`, patch),
    /** Renames a project across all referencing tables. */
    renameProject: (oldName, newName) =>
      call('POST', `/projects/${encodeURIComponent(oldName)}/rename`, { newName }),
    /** Soft-deletes a project. */
    deleteProject: (name) => call('DELETE', `/projects/${encodeURIComponent(name)}`),
    /** Associates a link, library path, or project with a project. */
    tagProjectItem: ({ kind, ref, project }) => call('POST', '/projects/items', { kind, ref, project }),
    /** Removes an item association from a project. */
    untagProjectItem: ({ kind, ref, project }) =>
      call('DELETE', '/projects/items', { kind, ref, project }),
    /** Lists notes, newest edit first. */
    listNotes: async () => (await call('GET', '/notes'))?.notes ?? [],
    /** Adds a note. */
    addNote: (text) => call('POST', '/notes', { text }),
    /** Updates a note by id. */
    updateNote: (id, text) => call('PATCH', `/notes/${encodeURIComponent(id)}`, { text }),
    /** Deletes a note by id. */
    deleteNote: (id) => call('DELETE', `/notes/${encodeURIComponent(id)}`),
    /** [{ name, mention, enabled }] */
    plugins: async () => (await call('GET', '/plugins'))?.plugins ?? [],
    getSettings: () => call('GET', '/settings'),
    patchSettings: (patch) => call('PATCH', '/settings', patch),
    /** Starts a new agent chat; `goal:` lines in the prompt create a goal. Returns { id, project }. */
    createSession: async ({
      prompt,
      engine = null,
      project = null,
      model = null,
      effort = null,
      goalId = null,
      dirs = null,
      permissionMode = null,
      parentId = null,
      origin = null,
      author = null,
    }) => {
      const v = await call('POST', '/sessions', {
        prompt,
        engine,
        project,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(goalId != null ? { goalId } : {}),
        ...(dirs?.length ? { dirs } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(parentId ? { parentId } : {}),
        ...(origin ? { origin } : {}),
        ...(author ? { author } : {}),
      });
      const s = v?.session ?? v ?? {};
      return { id: s.id ?? null, project: s.project ?? null, raw: v };
    },
    /** Starts a new agent chat working toward an existing open goal. Returns { id, project }. */
    startForGoal: async (
      goalId,
      { prompt = '', engine = null, model = null, effort = null, parentId = null, origin = null, stepKey = null, author = null } = {},
    ) => {
      const v = await call('POST', `/goals/${encodeURIComponent(goalId)}/start`, {
        prompt,
        ...(engine ? { engine } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(parentId ? { parentId } : {}),
        ...(origin ? { origin } : {}),
        ...(stepKey ? { stepKey } : {}),
        ...(author ? { author } : {}),
      });
      const s = v?.session ?? v ?? {};
      return { id: s.id ?? null, project: s.project ?? null, raw: v };
    },
    /** Sends another message to an existing chat (queues if it's busy). */
    sendMessage: (id, prompt, { queue = null, author = null } = {}) =>
      call('POST', `/sessions/${encodeURIComponent(id)}/messages`, {
        prompt,
        ...(queue != null ? { queue } : {}),
        ...(author ? { author } : {}),
      }),
    /** Expands scoped review evidence or submits a validated review delta (`{action:'expand'|'submit',...}`). */
    reviewAction: (id, body = {}) => call('POST', `/sessions/${encodeURIComponent(id)}/review`, body ?? {}),
    stopSession: (id) => call('POST', `/sessions/${encodeURIComponent(id)}/stop`, {}),
    /** Cancels a session's tracked background subagents and clears the stale "N agents running" count. */
    stopBackgroundAgents: (id) => call('POST', `/sessions/${encodeURIComponent(id)}/agents/stop`, {}),
    /** Terminates any running turn and archives the session. */
    closeSession: (id) => call('POST', `/sessions/${encodeURIComponent(id)}/close`, {}),
    /** Lists queued prompts for a session. */
    getQueue: async (id) => (await call('GET', `/sessions/${encodeURIComponent(id)}/queue`))?.queue ?? [],
    /** Returns current turn activity for a session, or null when idle. */
    getActivity: async (id) => (await call('GET', `/sessions/${encodeURIComponent(id)}`))?.activity ?? null,
    /** Removes a queued prompt at `index` and returns the remaining queue. */
    removeQueueItem: async (id, index) =>
      (await call('DELETE', `/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(index)}`))?.queue ?? [],
    /** Links a session to an existing goal, or unlinks when `goalId` is null. */
    setSessionGoal: (id, goalId = null) =>
      call('POST', `/sessions/${encodeURIComponent(id)}/goal`, { goalId: goalId ?? null }),
    /** Lists open approval / AskUserQuestion cards, oldest first. */
    listApprovals: async () => (await call('GET', '/approvals')) ?? [],
    /** Answers a pending approval or AskUserQuestion card. */
    answerApproval: (id, { allow, always = false, answers = null, message = null } = {}) =>
      call('POST', `/approvals/${encodeURIComponent(id)}`, {
        allow: Boolean(allow),
        ...(always ? { always: true } : {}),
        ...(answers != null ? { answers } : {}),
        ...(message != null ? { message } : {}),
      }),
    /** Updates a goal's fields or status (`title`, `doneWhen`, `nonGoals`, `maxOpen`, `autopilot`, `status`, `reason`). */
    updateGoal: (id, patch) => call('PATCH', `/goals/${encodeURIComponent(id)}`, patch),
    /** Reopens a finished goal with an optional reason. */
    reopenGoal: (id, reason = '') => call('POST', `/goals/${encodeURIComponent(id)}/reopen`, { reason }),
    /** Fetches a goal's pause state, parsed questions, and follow-up turns. */
    getGoalPause: (id) => call('GET', `/goals/${encodeURIComponent(id)}/pause`),
    /** Sends human answers/message to a paused goal's session and optionally sets resumeAfter. */
    answerGoalPause: (id, body = {}) => call('POST', `/goals/${encodeURIComponent(id)}/pause/answer`, body ?? {}),
    /** Pauses a goal's loop and stops active sessions for the goal. */
    pauseGoal: (id, { reason = '' } = {}) => call('POST', `/goals/${encodeURIComponent(id)}/pause`, reason ? { reason } : {}),
    /** Resumes a paused or blocked goal so the worker picks it up. */
    resumeGoal: (id, body = {}) => call('POST', `/goals/${encodeURIComponent(id)}/resume`, body ?? {}),
    /** Approves a pending proposal and starts/reuses a session for it. */
    approveProposal: (id, { details = null, engine = null, fresh = false } = {}) =>
      call('POST', `/proposals/${encodeURIComponent(id)}/approve`, {
        ...(details != null ? { details } : {}),
        ...(engine != null ? { engine } : {}),
        ...(fresh ? { fresh: true } : {}),
      }),
    /** Dismisses a pending proposal. */
    dismissProposal: (id) => call('DELETE', `/proposals/${encodeURIComponent(id)}`),
    /** Promotes a Decision proposal into its own goal. */
    promoteProposal: (id, { doneWhen = '', nonGoals = '' } = {}) =>
      call('POST', `/proposals/${encodeURIComponent(id)}/goal`, { doneWhen, nonGoals }),
    /** Lists batches, optionally filtered by `goalId`. */
    listBatches: async (goalId = null) =>
      (await call('GET', `/batches${goalId != null ? `?goalId=${encodeURIComponent(goalId)}` : ''}`))?.batches ?? [],
    /** Fetches a single batch by id. */
    getBatch: async (id) => (await call('GET', `/batches/${encodeURIComponent(id)}`))?.batch ?? null,
    /** Starts a new parallel batch. */
    startBatch: (req) => call('POST', '/batches', req),
    previewBatchRepo: (req) => call('POST', '/batches/preview-repo', req),
    /** Merges a completed batch into its base branch. */
    mergeBatch: (id, opts = {}) => batchAction(id, 'merge', opts?.override ? { override: true } : {}),
    /** Pushes a completed batch's integration branch and opens a GitHub pull request into its base branch. */
    openBatchPr: (id, opts = {}) => batchAction(id, 'pr', opts?.override ? { override: true } : {}),
    /** Sets how a batch lands: `merge` (into base locally) or `pr` (push and open a pull request). */
    setBatchFinish: (id, finish) =>
      call('POST', `/batches/${encodeURIComponent(id)}/finish`, { finish }),
    /** Cancels a running or waiting batch. */
    cancelBatch: (id) => batchAction(id, 'cancel'),
    /** Launches a resolver agent session for a batch's failed/conflicted tasks. */
    resolveBatch: (id, { engine = null, model = null } = {}) =>
      call('POST', `/batches/${encodeURIComponent(id)}/resolve`, routeBody({ engine, model })),
    /** Relaunches a batch's failed tasks, optionally on another engine/model or only `taskIds`. */
    retryBatchTasks: (id, { engine = null, model = null, taskIds = null } = {}) =>
      call('POST', `/batches/${encodeURIComponent(id)}/retry`, {
        ...routeBody({ engine, model }),
        ...(Array.isArray(taskIds) && taskIds.length > 0 ? { taskIds } : {}),
      }),
    /** Queues the resolver with stacked layer restack instructions. */
    restackBatch: (id) => batchAction(id, 'restack'),
    /** Sets a batch's autonomy: `manual` (stops for you) or `auto` (resolves conflicts and merges itself). */
    setBatchAutonomy: (id, autonomy) =>
      call('POST', `/batches/${encodeURIComponent(id)}/autonomy`, { autonomy }),
    /** Lists reviews and preflight metadata for a batch. */
    listReviews: (id) => call('GET', `/batches/${encodeURIComponent(id)}/reviews`),
    /** Starts a review on a batch. */
    startReview: (id, { profile = null, engine = null, model = null } = {}) =>
      call('POST', `/batches/${encodeURIComponent(id)}/reviews`, {
        ...(profile != null ? { profile } : {}),
        ...(engine != null ? { engine } : {}),
        ...(model != null ? { model } : {}),
      }),
    /** Spawns a fix wave for a batch (optionally targeting a specific `reviewId`). */
    fixWave: (id, reviewIdOrOpts = null) => {
      const o = reviewIdOrOpts != null && typeof reviewIdOrOpts === 'object' ? reviewIdOrOpts : { reviewId: reviewIdOrOpts };
      return call('POST', `/batches/${encodeURIComponent(id)}/fix`, {
        ...(o.reviewId != null ? { reviewId: o.reviewId } : {}),
        ...routeBody({ engine: o.engine ?? null, model: o.model ?? null }),
      });
    },
    /** Lists available review profiles. */
    reviewProfiles: async () => (await call('GET', '/review/profiles'))?.profiles ?? [],
    /** Fetches the unified diff and file list for a commit gate proposal. */
    gateDiff: (id) => call('GET', `/gates/${encodeURIComponent(id)}/diff`),
    /** Commits a commit gate proposal's files and re-runs the gate pass. */
    gateCommit: (id, message = null) =>
      call('POST', `/gates/${encodeURIComponent(id)}/commit`, message != null ? { message } : {}),
    /** Dismisses a parked idea. */
    dismissParked: (id) => call('DELETE', `/parked/${encodeURIComponent(id)}`),
    /** Lists Priorities tasks; pass `{ all: true }` to include archived tasks. */
    listTasks: async ({ all = false } = {}) =>
      (await call('GET', `/tasks${all ? '?all=true' : ''}`))?.tasks ?? [],
    /** Adds a Priorities task or reminder. */
    addTask: (input) => call('POST', '/tasks', input),
    /** Updates a Priorities task or reminder. */
    updateTask: (id, patch) => call('PATCH', `/tasks/${encodeURIComponent(id)}`, patch),
    /** Deletes a Priorities task or reminder. */
    deleteTask: (id) => call('DELETE', `/tasks/${encodeURIComponent(id)}`),
    /** Marks a Priorities task done (or not done when `done` is false). */
    completeTask: (id, done = true) =>
      call('PATCH', `/tasks/${encodeURIComponent(id)}`, { done: Boolean(done) }),
    /** Returns usage pool status for every engine (`claude`, `agy`). */
    limits: () => call('GET', '/limits'),
    /** Uploads raw image or text bytes to `downloads/attachments/` and returns `{ path }`. */
    attach: (name, bytes) => callRaw('POST', `/attachments?name=${encodeURIComponent(name)}`, bytes),
    /** Asks the Relie server to capture an image from the OS clipboard into `downloads/attachments/`. */
    attachFromClipboard: () => call('POST', '/attachments/clipboard', {}),
  };
}

export { modelSettingKey };
