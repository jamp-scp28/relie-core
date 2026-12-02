import { age } from './sessions.mjs';
import { fitRow, highlightRow } from './style.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  magenta: '\x1b[35m',
};

const CLOSED = new Set(['done', 'dropped']);

function oneLine(s, max = 60) {
  const collapsed = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(collapsed);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : collapsed;
}

function normalizeKey(key) {
  if (typeof key === 'string') {
    if (key === '\x1b[A') return 'up';
    if (key === '\x1b[B') return 'down';
    if (key === '\x1b[C') return 'right';
    return key.length === 1 ? key : key.toLowerCase();
  }
  if (key && typeof key === 'object') {
    if (key.ctrl || key.meta) return '';
    const base = String(key.name ?? key.sequence ?? '');
    if (key.shift && base.length === 1) return base.toUpperCase();
    return base.length === 1 ? base : base.toLowerCase();
  }
  return '';
}

/** Gates and other open decisions waiting on the user for this goal. */
function pending(goal) {
  const gates = Number(goal?.gates) || 0;
  const decisions = Math.max(0, (Number(goal?.openProposals) || 0) - gates);
  return { gates, decisions };
}

/** True when the goal is waiting on the user (blocked/waiting, or has gates/decisions). */
export function needsYou(goal) {
  const { gates, decisions } = pending(goal);
  return goal?.status === 'blocked' || goal?.status === 'waiting' || gates > 0 || decisions > 0;
}

function lastActive(goal) {
  return Date.parse(goal?.lastEventAt ?? goal?.createdAt ?? '') || 0;
}

export const NO_PROJECT_GOALS = '(no project)';
const UNCATEGORIZED = 'Uncategorized';
const GENERAL = 'General';

function categoryOf(goal) {
  if (!goal?.project) return GENERAL;
  const c = String(goal.category ?? '').trim();
  return c || UNCATEGORIZED;
}

function categoryRank(c) {
  return c === GENERAL ? 2 : c === UNCATEGORIZED ? 1 : 0;
}

/**
 * Active goals only (no groups, nothing done/dropped), in the order the Goals tab shows them:
 * by category → project (same order as the Sessions tab), and inside each project
 * goals that need you first, then goals with running sessions, then the rest; most recent first.
 */
export function activeGoals(goals = []) {
  const rank = (g) => (needsYou(g) ? 0 : g.liveSessions > 0 ? 1 : 2);
  const proj = (g) => String(g.project ?? '').toLowerCase();
  return goals
    .filter((g) => g && g.kind !== 'group' && !CLOSED.has(g.status))
    .sort((a, b) => {
      const ca = categoryOf(a);
      const cb = categoryOf(b);
      return (
        categoryRank(ca) - categoryRank(cb) ||
        ca.localeCompare(cb) ||
        proj(a).localeCompare(proj(b)) ||
        rank(a) - rank(b) ||
        lastActive(b) - lastActive(a) ||
        b.id - a.id
      );
    });
}

function goalRow(goal, selected, now, width = null) {
  const marker = selected ? '>' : ' ';
  const title = oneLine(goal.shortTitle || goal.title, 60);
  const { gates, decisions } = pending(goal);
  const flag = needsYou(goal) ? `${ANSI.bold}${ANSI.yellow}!${ANSI.reset}` : ' ';
  const tags = [];
  if (goal.liveSessions > 0) tags.push(`${ANSI.cyan}● ${goal.liveSessions} running${ANSI.reset}`);
  if (gates > 0) tags.push(`${ANSI.yellow}${gates} gate${gates === 1 ? '' : 's'}${ANSI.reset}`);
  if (decisions > 0) tags.push(`${ANSI.yellow}${decisions} to decide${ANSI.reset}`);
  if (goal.status === 'blocked') tags.push(`${ANSI.yellow}blocked${ANSI.reset}`);
  const when = now && (goal.lastEventAt || goal.createdAt) ? age(goal.lastEventAt || goal.createdAt, now) : '';
  if (when) tags.push(`${ANSI.dim}${when}${ANSI.reset}`);
  const status = `${ANSI.dim}[${goal.status}]${ANSI.reset}`;
  const row = `    ${marker} ${flag} ${ANSI.magenta}#${goal.id}${ANSI.reset} ${status} ${title}${tags.length ? `  ${tags.join(' · ')}` : ''}`;
  return selected ? highlightRow(row, width) : fitRow(row, width);
}

function projectHeader(name, list) {
  const waiting = list.filter(needsYou).length;
  const running = list.reduce((n, g) => n + (Number(g.liveSessions) || 0), 0);
  const parts = [`${list.length}`];
  if (waiting > 0) parts.push(`${ANSI.yellow}${waiting} need${waiting === 1 ? 's' : ''} you${ANSI.reset}${ANSI.dim}`);
  if (running > 0) parts.push(`${ANSI.cyan}${running} running${ANSI.reset}${ANSI.dim}`);
  return `  ${ANSI.bold}${name}${ANSI.reset} ${ANSI.dim}(${parts.join(' · ')})${ANSI.reset}`;
}

/**
 * Pure renderer for the Goals tab: active goals grouped by category → project, like the
 * Sessions tab; goals that need you are flagged with "!" and listed first in their project.
 * Takes `{ goals, cursor, height, now }` (goals in DB shape, optionally with `category`).
 */
export function renderGoalsView({ goals = [], cursor = 0, height = null, width = null, now = null } = {}) {
  const items = activeGoals(goals);
  if (items.length === 0) {
    return `  ${ANSI.dim}(no active goals — press n and toggle Ctrl+G to start one)${ANSI.reset}`;
  }
  const safeCursor = Math.max(0, Math.min(items.length - 1, cursor));
  const rows = [];
  let category = null;
  let project = null;
  items.forEach((g, i) => {
    const cat = categoryOf(g);
    const projName = g.project || NO_PROJECT_GOALS;
    if (cat !== category) {
      if (category) rows.push({ text: '' });
      rows.push({ text: `${ANSI.bold}${ANSI.cyan}${cat}${ANSI.reset}` });
      category = cat;
      project = null;
    }
    if (projName.toLowerCase() !== project) {
      const list = items.filter((x) => categoryOf(x) === cat && (x.project || NO_PROJECT_GOALS).toLowerCase() === projName.toLowerCase());
      rows.push({ text: projectHeader(projName, list) });
      project = projName.toLowerCase();
    }
    rows.push({ text: goalRow(g, i === safeCursor, now, width), item: i });
  });

  if (!height || rows.length <= height) return rows.map((r) => r.text).join('\n');
  const at = rows.findIndex((r) => r.item === safeCursor);
  const inner = Math.max(1, height - 2);
  const start = Math.max(0, Math.min(at - Math.floor(inner / 2), rows.length - inner));
  const end = Math.min(rows.length, start + inner);
  return [
    start > 0 ? `${ANSI.dim}  ↑ ${start} more${ANSI.reset}` : '',
    ...rows.slice(start, end).map((r) => r.text),
    end < rows.length ? `${ANSI.dim}  ↓ ${rows.length - end} more${ANSI.reset}` : '',
  ]
    .filter((line, idx, all) => line !== '' || (idx > 0 && idx < all.length - 1))
    .join('\n');
}

/**
 * Pure key handler for the Goals tab.
 * Returns `{ state, intent }`; intent is `{ type: 'openGoal', goal }`, `{ type: 'newForGoal', goal }` or null.
 */
export function goalsKey(state = {}, key) {
  const items = activeGoals(state?.goals ?? []);
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const raw = normalizeKey(key);
  const name = raw.toLowerCase();

  if (items.length === 0) return { state, intent: null };
  if (name === 'up' || name === 'k') {
    return { state: { ...state, cursor: cur <= 0 || cur >= items.length ? items.length - 1 : cur - 1 }, intent: null };
  }
  if (name === 'down' || name === 'j') {
    return { state: { ...state, cursor: cur < 0 || cur >= items.length - 1 ? 0 : cur + 1 }, intent: null };
  }
  if (name === 'home') return { state: { ...state, cursor: 0 }, intent: null };
  if (name === 'end') return { state: { ...state, cursor: items.length - 1 }, intent: null };
  if (raw === 'f' || raw === ']' || raw === 'd' || raw === '[') {
    const keyOf = (g) => `${categoryOf(g)}\u0000${String(g?.project ?? '').toLowerCase()}`;
    const at = Math.max(0, Math.min(items.length - 1, cur));
    let i = at;
    if (raw === 'f' || raw === ']') {
      while (i < items.length && keyOf(items[i]) === keyOf(items[at])) i += 1;
      if (i >= items.length) i = 0;
    } else {
      while (i > 0 && keyOf(items[i - 1]) === keyOf(items[at])) i -= 1;
      if (i === at) {
        const prev = i === 0 ? items.length - 1 : i - 1;
        i = prev;
        while (i > 0 && keyOf(items[i - 1]) === keyOf(items[prev])) i -= 1;
      }
    }
    return { state: { ...state, cursor: i }, intent: null };
  }

  const goal = items[Math.max(0, Math.min(items.length - 1, cur))];
  if (name === 'return' || name === 'enter' || name === 'right' || raw === 'l' || raw === 'v') {
    return { state, intent: { type: 'openGoal', goal } };
  }
  if (raw === 'n') return { state, intent: { type: 'newForGoal', goal } };
  return { state, intent: null };
}
