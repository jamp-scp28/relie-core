/**
 * Goal and session list logic for relie-web, ported from the Ink cockpit (`ui/views/goals.mjs`):
 * status labels/glyphs, last-active sorting, project/status filtering, MAIN pins and project grouping.
 * Pure: no DOM, no fetch.
 */

export const CLOSED_STATUSES = new Set(['done', 'dropped']);
export const GOAL_STATUS_FILTERS = Object.freeze(['active', 'all', 'closed', 'open', 'working', 'waiting', 'blocked', 'reopened', 'done', 'dropped']);

const STATUS_LABELS = {
  running: 'running', working: 'running', active: 'running', starting: 'running',
  done: 'done', completed: 'done', passed: 'done', approved: 'done', merged: 'done',
  blocked: 'blocked', idle: 'idle', open: 'open', reopened: 'reopened', waiting: 'waiting',
  paused: 'paused', reviewing: 'reviewing', review: 'review', pending: 'pending', queued: 'queued',
  closed: 'closed', failed: 'failed', error: 'error', dropped: 'dropped', cancelled: 'cancelled',
};

const STATUS_GLYPHS = {
  running: '●', working: '●', active: '●', starting: '●',
  open: '○', reopened: '○', idle: '◦', closed: '·',
  waiting: '◐', paused: '◐', review: '◐', reviewing: '◐', pending: '◐', queued: '◐',
  blocked: '▲', failed: '✗', error: '✗',
  done: '◆', completed: '◆', merged: '◆', dropped: '–', cancelled: '–',
};

const RUNNING = new Set(['running', 'working', 'active', 'starting']);
const TIMELESS = new Set(['idle', 'open', 'closed']);

const AUTO_GOAL_PROMPT_RE = /^work on goal #\d+:/i;

/**
 * Cleans up a session's initial user message for a compact one-line label:
 * strips attachment tags (keeping `[image]` only when no text follows), drops a leading `goal:`,
 * and collapses whitespace.
 */
export function promptPreview(text) {
  const raw = String(text ?? '');
  const withoutImages = raw
    .replace(/\[image:[^\]]*\]/gi, ' ')
    .replace(/^\s*goal:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutImages) return withoutImages;
  if (/\[image:[^\]]*\]/i.test(raw)) return '[image]';
  return '';
}

/**
 * Best human-readable label for a session.
 * Prefers an explicit `shortTitle`; when a session's `title` is empty or simply duplicates its
 * parent goal's title (as goal-spawned sessions historically did), falls back to the cleaned
 * `firstPrompt` so sibling sessions in the same goal remain distinguishable.
 */
export function sessionDisplayTitle(s, { goal = null } = {}) {
  if (!s) return '';
  if (s.shortTitle) return s.shortTitle;
  const title = String(s.title ?? '').trim();
  const prompt = promptPreview(s.firstPrompt);
  const usablePrompt = prompt && !AUTO_GOAL_PROMPT_RE.test(prompt) ? prompt : '';
  const goalTitles = goal
    ? new Set([goal.title, goal.shortTitle].map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean))
    : null;
  const echoesGoal = Boolean(title && goalTitles?.has(title.toLowerCase()));
  if (usablePrompt && (!title || echoesGoal)) return usablePrompt;
  return title || usablePrompt || String(s.id ?? '');
}

export const isClosed = (status) => CLOSED_STATUSES.has(String(status ?? '').toLowerCase());
export const isRunning = (status) => RUNNING.has(String(status ?? '').toLowerCase());
export const statusLabel = (status) => STATUS_LABELS[String(status ?? '').trim().toLowerCase()] ?? String(status ?? '');
export const statusGlyph = (status) => STATUS_GLYPHS[String(status ?? '').trim().toLowerCase()] ?? '·';

/** Status tone used for CSS classes: run | wait | block | done | idle | fail. */
export function statusTone(status) {
  const s = String(status ?? '').toLowerCase();
  if (RUNNING.has(s)) return 'run';
  if (['waiting', 'paused', 'review', 'reviewing', 'pending', 'queued'].includes(s)) return 'wait';
  if (s === 'blocked') return 'block';
  if (['failed', 'error'].includes(s)) return 'fail';
  if (['done', 'completed', 'merged', 'approved', 'passed'].includes(s)) return 'done';
  return 'idle';
}

/** Short relative age: `12s`, `2m`, `3h`, `2d`, optionally suffixed with ` ago`. */
export function elapsedLabel(value, { now = Date.now(), ago = false } = {}) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  if (!Number.isFinite(t)) return '';
  const sec = Math.max(0, Math.round((now - t) / 1000));
  let text;
  if (sec < 60) text = `${sec}s`;
  else if (sec < 3600) text = `${Math.round(sec / 60)}m`;
  else if (sec < 48 * 3600) text = `${Math.round(sec / 3600)}h`;
  else text = `${Math.round(sec / 86400)}d`;
  return ago ? `${text} ago` : text;
}

/** `2 agents`, or `1 background task` when any of them is a shell command (a command is not an agent). */
export function backgroundLabel(count, commands = 0) {
  const n = Math.max(0, Number(count) || 0);
  const noun = Number(commands) > 0 ? 'background task' : 'agent';
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** `● running 12s`, `◆ done 2m ago`, `◦ idle`, `◦ idle · 2 agents running`. */
export function statusText(
  status,
  timestamp,
  { now = Date.now(), unseen = false, backgroundAgents = 0, backgroundCommands = 0 } = {},
) {
  const key = unseen ? 'done' : String(status ?? '').toLowerCase();
  const glyph = unseen ? '✦' : statusGlyph(key);
  const label = unseen ? 'done' : statusLabel(key);
  const stamp = TIMELESS.has(key) ? '' : elapsedLabel(timestamp, { now, ago: !RUNNING.has(key) });
  const base = stamp ? `${glyph} ${label} ${stamp}` : `${glyph} ${label}`;
  const bgCount = Array.isArray(backgroundAgents) ? backgroundAgents.length : Math.max(0, Number(backgroundAgents) || 0);
  return bgCount > 0 ? `${base} · ${backgroundLabel(bgCount, backgroundCommands)} running` : base;
}

const activityKey = (g) => String(g?.lastActiveAt || g?.lastEventAt || g?.closedAt || g?.createdAt || '');

export function sortGoalsByLastActive(goals) {
  return [...(goals ?? [])].sort((a, b) => {
    const ac = isClosed(a?.status) ? 1 : 0;
    const bc = isClosed(b?.status) ? 1 : 0;
    if (ac !== bc) return ac - bc;
    const ta = activityKey(a);
    const tb = activityKey(b);
    if (tb !== ta) return tb.localeCompare(ta);
    return Number(b?.id ?? 0) - Number(a?.id ?? 0);
  });
}

/** Project names present in `goals`, sorted, with `(none)` last when some goals have no project. */
export function projectOptions(goals) {
  const names = new Set();
  let none = false;
  for (const g of goals ?? []) {
    if (g?.project) names.add(String(g.project));
    else none = true;
  }
  return ['all', ...[...names].sort((a, b) => a.localeCompare(b)), ...(none ? ['(none)'] : [])];
}

export function filterGoals(goals, { project = 'all', status = 'active', query = '' } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const matched = (goals ?? []).filter((g) => {
    if (!g || g.kind === 'group') return false;
    if (project !== 'all') {
      if (project === '(none)' ? Boolean(g.project) : g.project !== project) return false;
    }
    if (status === 'active' && isClosed(g.status)) return false;
    if (status === 'closed' && !isClosed(g.status)) return false;
    if (!['all', 'active', 'closed'].includes(status) && g.status !== status) return false;
    if (q) {
      const hay = `#${g.id} ${g.title ?? ''} ${g.shortTitle ?? ''} ${g.project ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return sortGoalsByLastActive(matched);
}

export const UNCATEGORIZED = 'Uncategorized';
export const NO_PROJECT = '(no project)';
/** Collapse keys for the grouped goal tree: `c:<category>` / `p:<project>` (project key lowercased). */
export const categoryKey = (name) => `c:${name}`;
export const projectKey = (name) => `p:${String(name ?? NO_PROJECT).toLowerCase()}`;

/**
 * Rows for the goal list: `★ MAIN` pinned goals first (in pin order), then a category → project → goal
 * tree. Categories come from project metadata (`projects: [{name, category, archived}]`), alphabetical with
 * `Uncategorized` last; category rows are omitted when no project has a category. Projects inside a category
 * are most-recently-active first, with `(no project)` last. With `includeEmpty`, non-archived known projects
 * with no visible goals still get a row (so a goal can be added to them). Keys in `collapsed` hide children.
 * Flat mode keeps pins on top, no headers.
 * @returns {{rows: Array<{type:'header'|'category'|'project'|'goal', label?:string, count?:number, isMain?:boolean,
 *   key?:string, collapsed?:boolean, project?:string|null, goal?:any}>, order: any[]}}
 */
export function goalRows(goals, pinnedIds = [], { grouped = true, projects = [], collapsed = [], includeEmpty = false } = {}) {
  const sorted = sortGoalsByLastActive(goals);
  const pinOrder = new Map((pinnedIds ?? []).map((id, i) => [Number(id), i]));
  const pinned = sorted.filter((g) => pinOrder.has(Number(g.id))).sort((a, b) => pinOrder.get(Number(a.id)) - pinOrder.get(Number(b.id)));
  const rest = sorted.filter((g) => !pinOrder.has(Number(g.id)));
  const closedKeys = new Set(collapsed ?? []);
  const rows = [];
  if (pinned.length) {
    rows.push({ type: 'header', label: '★ MAIN', count: pinned.length, isMain: true });
    for (const goal of pinned) rows.push({ type: 'goal', goal, pinned: true });
  }
  if (!grouped) {
    if (pinned.length && rest.length) rows.push({ type: 'header', label: 'All goals', count: rest.length });
    for (const goal of rest) rows.push({ type: 'goal', goal });
    return { rows, order: rows.filter((r) => r.type === 'goal').map((r) => r.goal) };
  }

  const meta = new Map();
  for (const p of projects ?? []) {
    if (p?.name) meta.set(String(p.name).toLowerCase(), p);
  }
  // Project groups keyed case-insensitively; display name prefers the registered casing.
  const byProject = new Map();
  const ensure = (name) => {
    const key = name == null ? null : String(name).toLowerCase();
    if (!byProject.has(key)) {
      const m = key == null ? null : meta.get(key);
      byProject.set(key, { name: name == null ? null : String(m?.name ?? name), category: m?.category?.trim() || UNCATEGORIZED, goals: [] });
    }
    return byProject.get(key);
  };
  for (const goal of rest) ensure(goal.project || null).goals.push(goal);
  if (includeEmpty) {
    for (const p of meta.values()) if (!p.archived) ensure(p.name);
  }

  const byCategory = new Map();
  for (const group of byProject.values()) {
    if (!byCategory.has(group.category)) byCategory.set(group.category, []);
    byCategory.get(group.category).push(group);
  }
  const categories = [...byCategory.keys()].sort((a, b) => (a === UNCATEGORIZED ? 1 : b === UNCATEGORIZED ? -1 : a.localeCompare(b)));
  const showCategories = categories.some((c) => c !== UNCATEGORIZED);
  const byActivity = (a, b) => {
    if (a.name == null) return 1;
    if (b.name == null) return -1;
    if (!a.goals.length || !b.goals.length) return (b.goals.length ? 1 : 0) - (a.goals.length ? 1 : 0) || a.name.localeCompare(b.name);
    return activityKey(b.goals[0]).localeCompare(activityKey(a.goals[0])) || a.name.localeCompare(b.name);
  };

  for (const category of categories) {
    const groups = byCategory.get(category).sort(byActivity);
    const cKey = categoryKey(category);
    const catCollapsed = showCategories && closedKeys.has(cKey);
    if (showCategories) rows.push({ type: 'category', label: category, key: cKey, count: groups.length, collapsed: catCollapsed });
    if (catCollapsed) continue;
    for (const group of groups) {
      const pKey = projectKey(group.name);
      const projCollapsed = closedKeys.has(pKey);
      rows.push({ type: 'project', label: group.name ?? NO_PROJECT, project: group.name, key: pKey, count: group.goals.length, collapsed: projCollapsed });
      if (projCollapsed) continue;
      for (const goal of group.goals) rows.push({ type: 'goal', goal, nested: true });
    }
  }
  return { rows, order: rows.filter((r) => r.type === 'goal').map((r) => r.goal) };
}

/** Sessions sorted live-first then newest, grouped by project (`General` when none). */
export function sessionRows(sessions, { query = '' } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const list = (sessions ?? [])
    .filter((s) => !q || `${s.title ?? ''} ${s.shortTitle ?? ''} ${s.firstPrompt ?? ''} ${s.project ?? ''} ${s.id}`.toLowerCase().includes(q))
    .sort((a, b) => {
      const al = isRunning(a.status) ? 0 : 1;
      const bl = isRunning(b.status) ? 0 : 1;
      if (al !== bl) return al - bl;
      return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
    });
  const byProject = new Map();
  for (const s of list) {
    const key = s.project ? String(s.project) : 'General';
    if (!byProject.has(key)) byProject.set(key, []);
    byProject.get(key).push(s);
  }
  const names = [...byProject.keys()].sort((a, b) => (a === 'General' ? 1 : b === 'General' ? -1 : a.localeCompare(b)));
  const rows = [];
  for (const name of names) {
    rows.push({ type: 'header', label: name === 'General' ? 'General' : `@${name}`, count: byProject.get(name).length });
    for (const session of byProject.get(name)) rows.push({ type: 'session', session });
  }
  return { rows, order: rows.filter((r) => r.type === 'session').map((r) => r.session) };
}
