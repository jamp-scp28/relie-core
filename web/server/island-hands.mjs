/**
 * Relie Island hands: the tools the Island brain uses to drive Relie Core.
 *
 * Every tool declares a `surface` that says where it acts:
 *   - 'core': runs in this server process against the db and the Relie api.
 *   - 'ui':   is pushed to every open Relie Web cockpit as an `island` SSE event
 *             (focus a goal, open a session, type into a composer...).
 * New surfaces (e.g. 'host' for native window control executed by the Island
 * process) plug in by registering tools whose `run` uses their own channel in
 * `ctx`; the brain only sees the merged list from `islandTools()`.
 *
 * Tools marked `confirm` change or end work in a way that is hard to undo. They
 * only run when the same call (same name and arguments) was proposed in an
 * earlier Island turn and is repeated with `confirmed: true`, so the user has to
 * answer the question out loud in between.
 */
import { addGoal, getGoal, listGoals } from '../../src/infra/db/goals.mjs';
import { getSession, getTurns, listSessions } from '../../src/infra/db/sessions.mjs';
import { createPinsStore } from '../../src/app/pins.mjs';
import { selectRouteForTask } from '../../src/infra/quota-router.mjs';

export const ISLAND_ENGINE = 'groq';
const MAX_LIST_SESSIONS = 10;
const MAX_LIST_GOALS = 20;
const TURN_SNIPPET_CHARS = 400;
const TITLE_CHARS = 60;
const MAX_PROMPT_CHARS = 8_000;
const MAX_TYPED_CHARS = 4_000;
export const CONFIRM_TTL_MS = 5 * 60_000;
const MAX_PENDING = 20;
const GOAL_STATUSES = ['open', 'working', 'blocked', 'done', 'dropped'];

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function clampLimit(value, fallback, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

function text(value, max = MAX_PROMPT_CHARS) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function isIslandRecord(session) {
  return session?.engine === ISLAND_ENGINE;
}

function sessionSummary(s) {
  return {
    id: s.id,
    title: clip(s.shortTitle || s.title, TITLE_CHARS),
    engine: s.engine,
    status: s.status,
    goalId: s.goalId ?? null,
    updatedAt: s.updatedAt,
  };
}

function goalSummary(g, pinned) {
  return {
    id: g.id,
    title: clip(g.shortTitle || g.title, TITLE_CHARS),
    status: g.status,
    project: g.project ?? null,
    autopilot: Boolean(g.autopilot),
    liveSessions: g.liveSessions ?? 0,
    pinned: pinned.has(Number(g.id)),
  };
}

/** A real (non-Island) session, or an error result. */
function workSession(db, id) {
  const session = typeof id === 'string' && id ? getSession(db, id) : null;
  return !session || isIslandRecord(session) ? null : session;
}

function goalOf(db, id) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? getGoal(db, n) : null;
}

function pinnedIds(pinsFile) {
  try {
    return new Set(createPinsStore({ file: pinsFile ?? null }).ids().map(Number));
  } catch {
    return new Set();
  }
}

function needApi(api, method) {
  if (typeof api?.[method] !== 'function') throw new Error('Relie sessions are unavailable');
  return api;
}

/** Picks a launchable engine/model from the quota router. */
function launchRoute(db) {
  const route = selectRouteForTask({ db, task: { role: 'execute' } });
  if (!route?.launchWorker) throw new Error('no model available right now');
  return { engine: route.engine, model: route.model };
}

/**
 * Sends one UI action to every connected cockpit and asks the Island to bring
 * Relie Web to the front (a page cannot raise its own browser window). `hash`
 * is where a freshly opened tab should land when no cockpit is connected.
 */
function ui(ctx, action, { hash = '', opens = false } = {}) {
  const delivered = typeof ctx.ui?.send === 'function' ? ctx.ui.send(action) : 0;
  if (!delivered && !opens) return { error: 'Relie Web is not open; ask me to show a goal or session first' };
  showWeb(ctx, hash);
  return delivered ? { done: true, delivered } : { done: true, opening: true };
}

/** Queues one desktop action for the Island; the latest destination wins. */
function showWeb(ctx, hash) {
  if (!Array.isArray(ctx.host)) return;
  const at = ctx.host.findIndex((h) => h.type === 'show_web');
  const next = { type: 'show_web', hash: hash || (at >= 0 ? ctx.host[at].hash : '') };
  if (at >= 0) ctx.host.splice(at, 1);
  ctx.host.push(next);
}

const obj = (properties = {}, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const str = (description) => ({ type: 'string', ...(description ? { description } : {}) });
const int = (description) => ({ type: 'integer', ...(description ? { description } : {}) });

const CORE_TOOLS = [
  {
    name: 'list_sessions',
    surface: 'core',
    readOnly: true,
    description: 'List recent work sessions (id, short title, engine, status, goalId). Optionally only one goal.',
    parameters: obj({
      status: { type: 'string', enum: ['running', 'open', 'all'] },
      goalId: int(),
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_SESSIONS },
    }),
    run({ db }, a) {
      const status = ['running', 'open', 'all'].includes(a.status) ? a.status : 'open';
      const limit = clampLimit(a.limit, 5, MAX_LIST_SESSIONS);
      const goalId = a.goalId == null ? null : Number(a.goalId);
      const rows = [
        ...listSessions(db, { open: true, limit: 200 }),
        ...(status === 'all' ? listSessions(db, { open: false, limit: 200 }) : []),
      ]
        .filter((s) => !isIslandRecord(s) && (status !== 'running' || s.status === 'running'))
        .filter((s) => goalId == null || Number(s.goalId) === goalId)
        .sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt)))
        .slice(0, limit);
      return { sessions: rows.map(sessionSummary) };
    },
  },
  {
    name: 'get_session',
    surface: 'core',
    readOnly: true,
    description: 'Get a session status and its last 3 turns (truncated).',
    parameters: obj({ id: str() }, ['id']),
    run({ db }, a) {
      const session = workSession(db, a.id);
      if (!session) return { error: 'session not found' };
      const turns = getTurns(db, session.id).slice(-3).map((t) => ({ role: t.role, text: clip(t.text, TURN_SNIPPET_CHARS) }));
      return { ...sessionSummary(session), turns };
    },
  },
  {
    name: 'list_goals',
    surface: 'core',
    readOnly: true,
    description: 'List active goals (id, title, status, project, autopilot, live sessions, pinned). Pinned goals come first.',
    parameters: obj({ limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_GOALS }, all: { type: 'boolean', description: 'include done/dropped goals' } }),
    run({ db, pinsFile }, a) {
      const pinned = pinnedIds(pinsFile);
      const goals = listGoals(db, { all: a.all === true })
        .map((g) => goalSummary(g, pinned))
        .sort((x, y) => Number(y.pinned) - Number(x.pinned));
      return { goals: goals.slice(0, clampLimit(a.limit, 10, MAX_LIST_GOALS)) };
    },
  },
  {
    name: 'get_goal',
    surface: 'core',
    readOnly: true,
    description: 'Get one goal with its done-when, rules and its recent sessions.',
    parameters: obj({ id: int() }, ['id']),
    run({ db, pinsFile }, a) {
      const goal = goalOf(db, a.id);
      if (!goal) return { error: 'goal not found' };
      const sessions = listSessions(db, { open: true, limit: 200 })
        .filter((s) => Number(s.goalId) === goal.id && !isIslandRecord(s))
        .slice(0, 5)
        .map(sessionSummary);
      return {
        ...goalSummary(goal, pinnedIds(pinsFile)),
        doneWhen: clip(goal.doneWhen ?? goal.done_when, TURN_SNIPPET_CHARS),
        rules: clip(goal.rules, TURN_SNIPPET_CHARS),
        sessions,
      };
    },
  },
  {
    name: 'create_goal',
    surface: 'core',
    description:
      'Create a goal. With start=true (default) it also starts its first working session with the details as the prompt, exactly like the Relie Web composer.',
    parameters: obj(
      { title: str('short goal title'), details: str('what to do; becomes the first prompt'), project: str(), start: { type: 'boolean' } },
      ['title'],
    ),
    async run({ db, api }, a) {
      const title = text(a.title, 200);
      if (!title) return { error: 'title is required' };
      const project = text(a.project, 120) || null;
      const details = text(a.details);
      if (a.start === false) return { goalId: addGoal(db, { title, project, doneWhen: '' }), started: false };
      const prompt = `goal: ${title}${details ? `\n${details}` : ''}`;
      const res = await needApi(api, 'createSession').createSession({
        ...launchRoute(db), prompt, origin: 'user', author: 'human', ...(project ? { project } : {}),
      });
      const session = res?.id ? getSession(db, res.id) : null;
      return { goalId: session?.goalId ?? null, sessionId: res?.id ?? null, started: Boolean(res?.id) };
    },
  },
  {
    name: 'launch_session',
    surface: 'core',
    description: 'Start a new coding/research session for real work, inside a goal when goalId is given. Returns the new session id.',
    parameters: obj({ prompt: str(), goalId: int(), project: str() }, ['prompt']),
    async run({ db, api }, a) {
      const prompt = text(a.prompt);
      if (!prompt) return { error: 'prompt is required' };
      const route = launchRoute(db);
      if (a.goalId != null) {
        const goal = goalOf(db, a.goalId);
        if (!goal) return { error: 'goal not found' };
        const res = await needApi(api, 'startForGoal').startForGoal(goal.id, { ...route, prompt, origin: 'user', author: 'human' });
        return res?.id ? { id: res.id, goalId: goal.id, started: true } : { error: 'could not start session' };
      }
      const project = text(a.project, 120);
      const res = await needApi(api, 'createSession').createSession({
        ...route, origin: 'user', author: 'human', prompt, ...(project ? { project } : {}),
      });
      return res?.id ? { id: res.id, started: true } : { error: 'could not start session' };
    },
  },
  {
    name: 'send_to_session',
    surface: 'core',
    description: 'Send a follow-up message to an existing session (queued if it is busy).',
    parameters: obj({ id: str(), prompt: str() }, ['id', 'prompt']),
    async run({ db, api }, a) {
      const session = workSession(db, a.id);
      if (!session) return { error: 'session not found' };
      const prompt = text(a.prompt);
      if (!prompt) return { error: 'prompt is required' };
      await needApi(api, 'sendMessage').sendMessage(session.id, prompt, { author: 'human' });
      return { id: session.id, sent: true };
    },
  },
  {
    name: 'stop_session',
    surface: 'core',
    description: 'Interrupt the running turn of a session. The session stays open and can be messaged again.',
    parameters: obj({ id: str() }, ['id']),
    async run({ db, api }, a) {
      const session = workSession(db, a.id);
      if (!session) return { error: 'session not found' };
      await needApi(api, 'stopSession').stopSession(session.id);
      return { id: session.id, stopped: true };
    },
  },
  {
    name: 'close_session',
    surface: 'core',
    confirm: true,
    description: 'Close a session for good (stops it and archives it).',
    parameters: obj({ id: str() }, ['id']),
    describe: ({ db }, a) => `close the session "${clip(workSession(db, a.id)?.title, TITLE_CHARS)}"`,
    async run({ db, api }, a) {
      const session = workSession(db, a.id);
      if (!session) return { error: 'session not found' };
      await needApi(api, 'closeSession').closeSession(session.id);
      return { id: session.id, closed: true };
    },
  },
  {
    name: 'update_goal',
    surface: 'core',
    description: 'Rename a goal, toggle its autopilot or change its status. Status done or dropped asks for confirmation.',
    parameters: obj({ id: int(), title: str(), autopilot: { type: 'boolean' }, status: { type: 'string', enum: GOAL_STATUSES } }, ['id']),
    confirm: (a) => a.status === 'done' || a.status === 'dropped',
    describe: ({ db }, a) => `mark the goal "${clip(goalOf(db, a.id)?.title, TITLE_CHARS)}" as ${a.status}`,
    async run({ db, api }, a) {
      const goal = goalOf(db, a.id);
      if (!goal) return { error: 'goal not found' };
      const patch = {};
      if (text(a.title, 200)) patch.title = text(a.title, 200);
      if (typeof a.autopilot === 'boolean') patch.autopilot = a.autopilot;
      if (GOAL_STATUSES.includes(a.status)) patch.status = a.status;
      if (!Object.keys(patch).length) return { error: 'nothing to change' };
      const res = await needApi(api, 'updateGoal').updateGoal(goal.id, patch);
      return { id: goal.id, updated: true, status: res?.goal?.status ?? null };
    },
  },
  {
    name: 'pause_goal',
    surface: 'core',
    description: 'Pause a goal so its autopilot stops starting work.',
    parameters: obj({ id: int(), reason: str() }, ['id']),
    async run({ db, api }, a) {
      const goal = goalOf(db, a.id);
      if (!goal) return { error: 'goal not found' };
      await needApi(api, 'pauseGoal').pauseGoal(goal.id, { reason: text(a.reason, 300) || 'paused from Relie Island' });
      return { id: goal.id, paused: true };
    },
  },
  {
    name: 'resume_goal',
    surface: 'core',
    description: 'Resume a paused goal, optionally with instructions for the next step.',
    parameters: obj({ id: int(), instructions: str() }, ['id']),
    async run({ db, api }, a) {
      const goal = goalOf(db, a.id);
      if (!goal) return { error: 'goal not found' };
      await needApi(api, 'resumeGoal').resumeGoal(goal.id, { instructions: text(a.instructions) || null });
      return { id: goal.id, resumed: true };
    },
  },
  {
    name: 'pin_goal',
    surface: 'core',
    description: 'Pin a goal to the top of the cockpit (pinned=true) or unpin it.',
    parameters: obj({ id: int(), pinned: { type: 'boolean' } }, ['id', 'pinned']),
    run({ db, pinsFile }, a) {
      const goal = goalOf(db, a.id);
      if (!goal) return { error: 'goal not found' };
      if (!pinsFile) return { error: 'pins are unavailable' };
      const store = createPinsStore({ file: pinsFile });
      const want = a.pinned !== false;
      if (store.ids().map(Number).includes(goal.id) !== want) store.toggle(goal.id);
      return { id: goal.id, pinned: want };
    },
  },
  {
    name: 'list_approvals',
    surface: 'core',
    readOnly: true,
    description: 'List permission requests and questions waiting for the user.',
    parameters: obj(),
    async run({ api }) {
      const res = await needApi(api, 'listApprovals').listApprovals();
      const list = Array.isArray(res) ? res : (res?.approvals ?? []);
      return {
        approvals: list.slice(0, 10).map((p) => ({
          id: p.id, sessionId: p.sessionId ?? p.session ?? null, tool: p.tool ?? p.toolName ?? null,
          summary: clip(p.summary ?? p.description ?? p.command ?? JSON.stringify(p.input ?? ''), 200),
        })),
      };
    },
  },
  {
    name: 'answer_approval',
    surface: 'core',
    description: 'Allow or deny one pending permission request.',
    parameters: obj({ id: str(), allow: { type: 'boolean' } }, ['id', 'allow']),
    async run({ api }, a) {
      if (typeof a.id !== 'string' || !a.id) return { error: 'id is required' };
      await needApi(api, 'answerApproval').answerApproval(a.id, { allow: a.allow === true });
      return { id: a.id, allowed: a.allow === true };
    },
  },
];

const UI_TOOLS = [
  {
    name: 'ui_focus_goal',
    surface: 'ui',
    description: 'Show a goal in Relie Web (selects it and opens its panel).',
    parameters: obj({ id: int() }, ['id']),
    run(ctx, a) {
      const goal = goalOf(ctx.db, a.id);
      if (!goal) return { error: 'goal not found' };
      return ui(ctx, { type: 'focus_goal', goalId: goal.id }, { hash: `#g=${goal.id}`, opens: true });
    },
  },
  {
    name: 'ui_open_session',
    surface: 'ui',
    description: 'Open a session conversation in Relie Web.',
    parameters: obj({ id: str() }, ['id']),
    run(ctx, a) {
      const session = workSession(ctx.db, a.id);
      if (!session) return { error: 'session not found' };
      return ui(ctx, { type: 'open_session', sessionId: session.id }, { hash: `#s=${encodeURIComponent(session.id)}`, opens: true });
    },
  },
  {
    name: 'ui_open_composer',
    surface: 'ui',
    description: 'Open the Relie Web composer to start a new goal, a quick chat, or a session inside a goal.',
    parameters: obj({ kind: { type: 'string', enum: ['goal', 'chat', 'session'] }, goalId: int(), project: str() }, ['kind']),
    run(ctx, a) {
      const kind = ['goal', 'chat', 'session'].includes(a.kind) ? a.kind : 'goal';
      if (kind === 'session' && !goalOf(ctx.db, a.goalId)) return { error: 'goalId is required for a session' };
      return ui(ctx, {
        type: 'open_composer', kind,
        ...(kind === 'session' ? { goalId: Number(a.goalId) } : {}),
        ...(text(a.project, 120) ? { project: text(a.project, 120) } : {}),
      });
    },
  },
  {
    name: 'ui_type',
    surface: 'ui',
    description:
      'Type text visibly into Relie Web: into the open session chat if one is open, else into the composer. With submit=true it presses send.',
    parameters: obj({ text: str(), submit: { type: 'boolean' }, target: { type: 'string', enum: ['auto', 'chat', 'composer'] } }, ['text']),
    run(ctx, a) {
      const typed = typeof a.text === 'string' ? a.text.slice(0, MAX_TYPED_CHARS) : '';
      if (!typed.trim()) return { error: 'text is required' };
      const target = ['chat', 'composer'].includes(a.target) ? a.target : 'auto';
      return ui(ctx, { type: 'type', text: typed, submit: a.submit === true, target });
    },
  },
  {
    name: 'ui_back',
    surface: 'ui',
    description: 'Close the open dialog or step back one level in Relie Web.',
    parameters: obj(),
    run(ctx) {
      return ui(ctx, { type: 'back' });
    },
  },
];

const registry = new Map();

/** Adds tools to the Island's hands. Later registrations replace same-named tools. */
export function registerIslandTools(defs) {
  for (const def of defs) {
    if (!def?.name || typeof def.run !== 'function' || !def.surface) throw new Error('Island tool needs name, surface and run');
    registry.set(def.name, def);
  }
}

registerIslandTools(CORE_TOOLS);
registerIslandTools(UI_TOOLS);

function needsConfirm(def, args) {
  return typeof def.confirm === 'function' ? Boolean(def.confirm(args)) : def.confirm === true;
}

/** OpenAI-style function list for the brain. Gated tools get a `confirmed` flag. */
export function islandTools() {
  return [...registry.values()].map((def) => {
    const parameters = def.parameters ?? obj();
    const gated = def.confirm != null;
    return {
      type: 'function',
      function: {
        name: def.name,
        description: gated ? `${def.description} Needs the user's spoken yes: call once, ask, then repeat with confirmed=true.` : def.description,
        parameters: gated
          ? { ...parameters, properties: { ...parameters.properties, confirmed: { type: 'boolean' } } }
          : parameters,
      },
    };
  });
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().map((k) => [k, canonical(value[k])]);
  }
  return value;
}

function withoutConfirmed(args) {
  const { confirmed: _ignored, ...rest } = args;
  return rest;
}

function stableArgs(args) {
  return JSON.stringify(canonical(withoutConfirmed(args)));
}

/**
 * Pending confirmations for one server. A proposal made in turn N can only be
 * confirmed in turn N+1 (when callers use begin()), within CONFIRM_TTL_MS.
 */
export function createConfirmations({ now = () => Date.now() } = {}) {
  const pending = new Map();
  let previousTurn = null;
  const prune = () => {
    for (const [key, entry] of pending) if (now() - entry.at > CONFIRM_TTL_MS) pending.delete(key);
    while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
  };
  return {
    /** Starts a turn: only proposals from the turn right before it stay answerable. */
    begin(turn) {
      for (const [key, entry] of pending) if (entry.turn !== previousTurn) pending.delete(key);
      previousTurn = turn;
    },
    propose(name, args, turn, summary) {
      prune();
      pending.set(`${name}:${stableArgs(args)}`, { name, turn, summary, at: now() });
    },
    /** True (and consumed) when this call was proposed in an earlier turn. */
    take(name, args, turn) {
      prune();
      const key = `${name}:${stableArgs(args)}`;
      const entry = pending.get(key);
      if (!entry || entry.turn === turn) return false;
      pending.delete(key);
      return true;
    },
    list() {
      prune();
      return [...pending.values()].map(({ name, summary }) => ({ name, summary }));
    },
    clear() {
      pending.clear();
    },
  };
}

/**
 * Runs one tool call. `ctx` holds { db, api, pinsFile, ui, host, confirmations, turn, acted }.
 * Unknown tools and bad arguments come back as `{ error }` for the model.
 */
export async function runIslandTool(name, rawArgs, ctx) {
  const def = registry.get(name);
  if (!def) return { error: `unknown tool ${clip(name, 40)}` };
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  if (needsConfirm(def, args)) {
    const { confirmations, turn } = ctx;
    if (!confirmations) return { error: 'confirmation is unavailable' };
    if (args.confirmed !== true || !confirmations.take(name, args, turn)) {
      const summary = typeof def.describe === 'function' ? def.describe(ctx, args) : `run ${name}`;
      confirmations.propose(name, args, turn, summary);
      return { needsConfirmation: true, ask: `Ask the user to confirm: ${summary}?` };
    }
  }
  const result = await def.run(ctx, withoutConfirmed(args));
  // Callers use this to avoid replaying a request whose side effects already happened.
  if (!def.readOnly && Array.isArray(ctx.acted) && !result?.error) ctx.acted.push(name);
  return result;
}
