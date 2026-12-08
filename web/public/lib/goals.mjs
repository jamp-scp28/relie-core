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

/** `● running 12s`, `◆ done 2m ago`, `◦ idle`. */
export function statusText(status, timestamp, { now = Date.now(), unseen = false } = {}) {
  const key = unseen ? 'done' : String(status ?? '').toLowerCase();
  const glyph = unseen ? '✦' : statusGlyph(key);
  const label = unseen ? 'done' : statusLabel(key);
  const stamp = TIMELESS.has(key) ? '' : elapsedLabel(timestamp, { now, ago: !RUNNING.has(key) });
  return stamp ? `${glyph} ${label} ${stamp}` : `${glyph} ${label}`;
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

/**
 * Rows for the goal list: `★ MAIN` pinned goals first (in pin order), then one group per project
 * (most recently active project first, `(no project)` last). Flat mode keeps pins on top, no headers.
 * @returns {{rows: Array<{type:'header'|'goal', label?:string, count?:number, isMain?:boolean, goal?:any}>, order: any[]}}
 */
export function goalRows(goals, pinnedIds = [], { grouped = true } = {}) {
  const sorted = sortGoalsByLastActive(goals);
  const pinOrder = new Map((pinnedIds ?? []).map((id, i) => [Number(id), i]));
  const pinned = sorted.filter((g) => pinOrder.has(Number(g.id))).sort((a, b) => pinOrder.get(Number(a.id)) - pinOrder.get(Number(b.id)));
  const rest = sorted.filter((g) => !pinOrder.has(Number(g.id)));
  const rows = [];
  if (pinned.length) {
    rows.push({ type: 'header', label: '★ MAIN', count: pinned.length, isMain: true });
    for (const goal of pinned) rows.push({ type: 'goal', goal, pinned: true });
  }
  if (!grouped) {
    if (pinned.length && rest.length) rows.push({ type: 'header', label: 'All goals', count: rest.length });
    for (const goal of rest) rows.push({ type: 'goal', goal });
  } else {
    const byProject = new Map();
    for (const goal of rest) {
      const key = goal.project ? String(goal.project) : '(no project)';
      if (!byProject.has(key)) byProject.set(key, []);
      byProject.get(key).push(goal);
    }
    const names = [...byProject.keys()].sort((a, b) => {
      if (a === '(no project)') return 1;
      if (b === '(no project)') return -1;
      const d = activityKey(byProject.get(b)[0]).localeCompare(activityKey(byProject.get(a)[0]));
      return d || a.localeCompare(b);
    });
    for (const name of names) {
      const items = byProject.get(name);
      rows.push({ type: 'header', label: name === '(no project)' ? name : `@${name}`, count: items.length });
      for (const goal of items) rows.push({ type: 'goal', goal });
    }
  }
  return { rows, order: rows.filter((r) => r.type === 'goal').map((r) => r.goal) };
}

/** Sessions sorted live-first then newest, grouped by project (`General` when none). */
export function sessionRows(sessions, { query = '' } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const list = (sessions ?? [])
    .filter((s) => !q || `${s.title ?? ''} ${s.shortTitle ?? ''} ${s.project ?? ''} ${s.id}`.toLowerCase().includes(q))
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
