import { GOAL_STATUSES } from '../../domain/goals.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
};

const DECIDE_KEYS = {
  a: 'accept',
  d: 'decline',
  p: 'park',
};

function oneLine(s, max = 90) {
  const collapsed = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(collapsed);
  return chars.length > max ? `${chars.slice(0, max).join('')}\u2026` : collapsed;
}

function groupGoalsByStatus(goals) {
  const groups = new Map();
  for (const status of GOAL_STATUSES) {
    groups.set(status, []);
  }
  for (const goal of goals) {
    const status = goal?.status ?? 'open';
    if (!groups.has(status)) {
      groups.set(status, []);
    }
    groups.get(status).push(goal);
  }
  return Array.from(groups.entries()).filter(([, items]) => items.length > 0);
}

function normalizeKey(key) {
  if (typeof key === 'string') {
    if (key === '\x1b[A') return 'up';
    if (key === '\x1b[B') return 'down';
    return key.toLowerCase();
  }
  if (key && typeof key === 'object') {
    if (key.ctrl || key.meta) return '';
    return String(key.name ?? key.sequence ?? '').toLowerCase();
  }
  return '';
}

function renderSelectableRow(selected, id, body) {
  const marker = selected ? '>' : ' ';
  const row = `  ${marker} #${id} ${body}`;
  return selected ? `${ANSI.reverse}${row}${ANSI.reset}` : row;
}

function resolveSelection(proposals, tasks, parked, cursor) {
  if (cursor < 0) return null;
  if (cursor < proposals.length) {
    return { section: 'proposals', item: proposals[cursor] };
  }
  const taskIdx = cursor - proposals.length;
  if (taskIdx < tasks.length) {
    return { section: 'tasks', item: tasks[taskIdx] };
  }
  const parkedIdx = taskIdx - tasks.length;
  if (parkedIdx < parked.length) {
    return { section: 'parked', item: parked[parkedIdx] };
  }
  return null;
}

/**
 * Pure renderer for the board view.
 * Takes `{ goals, proposals, tasks, parked, cursor }` using DB shapes.
 */
export function renderBoardView(state = {}) {
  const goals = state?.goals ?? [];
  const proposals = state?.proposals ?? [];
  const tasks = state?.tasks ?? [];
  const parked = state?.parked ?? [];
  const cursor = state?.cursor ?? 0;
  const lines = [];

  lines.push(`${ANSI.bold}Relie Board${ANSI.reset}`);
  lines.push('');

  lines.push(`${ANSI.bold}${ANSI.cyan}Goals${ANSI.reset}`);
  const grouped = groupGoalsByStatus(goals);
  if (grouped.length === 0) {
    lines.push(`  ${ANSI.dim}(no goals)${ANSI.reset}`);
  } else {
    for (const [status, items] of grouped) {
      lines.push(`  ${ANSI.bold}[${status}]${ANSI.reset}`);
      for (const g of items) {
        const kind = g.kind === 'group' ? 'group ' : '';
        const proj = g.project ? ` ${ANSI.dim}(${g.project})${ANSI.reset}` : '';
        const title = oneLine(g.shortTitle || g.title, 80);
        lines.push(`    ${kind}#${g.id} ${title}${proj}`);
      }
    }
  }

  lines.push('');
  lines.push(`${ANSI.bold}${ANSI.cyan}Proposals${ANSI.reset}`);
  if (proposals.length === 0) {
    lines.push(`  ${ANSI.dim}(no pending proposals)${ANSI.reset}`);
  } else {
    for (let i = 0; i < proposals.length; i += 1) {
      const p = proposals[i];
      const kind = p.kind ? `[${p.kind}] ` : '';
      const proj = p.project ? ` ${ANSI.dim}(${p.project})${ANSI.reset}` : '';
      const goal = p.goal != null ? ` ${ANSI.dim}goal:#${p.goal}${ANSI.reset}` : '';
      const label = oneLine(p.shortTitle || p.text, 80);
      lines.push(renderSelectableRow(i === cursor, p.id, `${kind}${label}${proj}${goal}`));
    }
  }

  lines.push('');
  lines.push(`${ANSI.bold}${ANSI.cyan}Priorities${ANSI.reset}`);
  if (tasks.length === 0) {
    lines.push(`  ${ANSI.dim}(no priorities)${ANSI.reset}`);
  } else {
    for (let i = 0; i < tasks.length; i += 1) {
      const t = tasks[i];
      const prio = t.priority != null ? `[P${t.priority}] ` : '';
      const title = oneLine(t.title ?? t.text, 80);
      const proj = t.project ? ` ${ANSI.dim}(${t.project})${ANSI.reset}` : '';
      const goalRef = t.goal ?? t.goal_id;
      const goal = goalRef != null ? ` ${ANSI.dim}goal:#${goalRef}${ANSI.reset}` : '';
      const dueTime = t.due_time ?? t.dueTime;
      const due = t.due ? ` ${ANSI.dim}due:${t.due}${dueTime ? ` ${dueTime}` : ''}${ANSI.reset}` : '';
      lines.push(
        renderSelectableRow(proposals.length + i === cursor, t.id, `${prio}${title}${proj}${goal}${due}`)
      );
    }
  }

  lines.push('');
  lines.push(`${ANSI.bold}${ANSI.cyan}Parked${ANSI.reset}`);
  if (parked.length === 0) {
    lines.push(`  ${ANSI.dim}(no parked ideas)${ANSI.reset}`);
  } else {
    const offset = proposals.length + tasks.length;
    for (let i = 0; i < parked.length; i += 1) {
      const k = parked[i];
      const proj = k.project ? ` ${ANSI.dim}(${k.project})${ANSI.reset}` : '';
      const goal = k.goal != null ? ` ${ANSI.dim}goal:#${k.goal}${ANSI.reset}` : '';
      const text = oneLine(k.text, 80);
      lines.push(renderSelectableRow(offset + i === cursor, k.id, `${text}${proj}${goal}`));
    }
  }

  lines.push('');
  lines.push(
    `${ANSI.dim}\u2191/\u2193 move \u00b7 a accept \u00b7 d decline/dismiss \u00b7 p park \u00b7 g goal \u00b7 x complete/dismiss${ANSI.reset}`
  );

  return lines.join('\n');
}

/**
 * Pure key handler for the board view.
 * Returns `{ state, intent }` where `intent` is:
 * - `{ type: 'decide', id, action }` (`'accept' | 'decline' | 'park'`) on proposals
 * - `{ type: 'promote', id }` on proposals (`g`)
 * - `{ type: 'complete', id }` on priorities/tasks (`x`)
 * - `{ type: 'dismiss', id }` on parked items (`d` or `x`)
 * - `null` otherwise
 */
export function boardKey(state = {}, key) {
  const proposals = state?.proposals ?? [];
  const tasks = state?.tasks ?? [];
  const parked = state?.parked ?? [];
  const total = proposals.length + tasks.length + parked.length;
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const name = normalizeKey(key);

  if (name === 'up' || name === 'k') {
    if (total === 0) {
      return { state: { ...state, cursor: -1 }, intent: null };
    }
    const next = cur <= 0 || cur >= total ? total - 1 : cur - 1;
    return { state: { ...state, cursor: next }, intent: null };
  }

  if (name === 'down' || name === 'j') {
    if (total === 0) {
      return { state: { ...state, cursor: -1 }, intent: null };
    }
    const next = cur < 0 || cur >= total - 1 ? 0 : cur + 1;
    return { state: { ...state, cursor: next }, intent: null };
  }

  const selection = resolveSelection(proposals, tasks, parked, cur);
  if (!selection) {
    return { state, intent: null };
  }

  if (selection.section === 'proposals') {
    const action = DECIDE_KEYS[name];
    if (action) {
      return { state, intent: { type: 'decide', id: selection.item.id, action } };
    }
    if (name === 'g') {
      return { state, intent: { type: 'promote', id: selection.item.id } };
    }
    return { state, intent: null };
  }

  if (selection.section === 'tasks') {
    if (name === 'x') {
      return { state, intent: { type: 'complete', id: selection.item.id } };
    }
    return { state, intent: null };
  }

  if (selection.section === 'parked') {
    if (name === 'd' || name === 'x') {
      return { state, intent: { type: 'dismiss', id: selection.item.id } };
    }
    return { state, intent: null };
  }

  return { state, intent: null };
}
