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

/** Goals in display order (grouped by status). */
export function orderedGoals(goals = []) {
  return groupGoalsByStatus(goals).flatMap(([, items]) => items);
}

function normalizeKey(key) {
  if (typeof key === 'string') {
    if (key === '\x1b[A') return 'up';
    if (key === '\x1b[B') return 'down';
    if (key === '\x1b[C') return 'right';
    return key.toLowerCase();
  }
  if (key && typeof key === 'object') {
    if (key.ctrl || key.meta) return '';
    return String(key.name ?? key.sequence ?? '').toLowerCase();
  }
  return '';
}

/**
 * Pure renderer for the board view.
 * Takes `{ goals, proposals, parked, cursor, focus, goalCursor }` using `listGoals`/`listProposals`/`listParked` shapes.
 */
export function renderBoardView(state = {}) {
  const goals = state?.goals ?? [];
  const proposals = state?.proposals ?? [];
  const parked = state?.parked ?? [];
  const cursor = state?.cursor ?? 0;
  const focus = state?.focus === 'goals' ? 'goals' : 'proposals';
  const goalCursor = state?.goalCursor ?? 0;
  const lines = [];

  lines.push(`${ANSI.bold}Relie Board${ANSI.reset}`);
  lines.push('');

  lines.push(`${ANSI.bold}${ANSI.cyan}Goals${ANSI.reset}`);
  const grouped = groupGoalsByStatus(goals);
  if (grouped.length === 0) {
    lines.push(`  ${ANSI.dim}(no goals)${ANSI.reset}`);
  } else {
    let flatIdx = 0;
    for (const [status, items] of grouped) {
      lines.push(`  ${ANSI.bold}[${status}]${ANSI.reset}`);
      for (const g of items) {
        const selected = focus === 'goals' && flatIdx === goalCursor;
        flatIdx += 1;
        const marker = selected ? '>' : ' ';
        const kind = g.kind === 'group' ? 'group ' : '';
        const proj = g.project ? ` ${ANSI.dim}(${g.project})${ANSI.reset}` : '';
        const live = g.liveSessions > 0 ? ` ${ANSI.green}${g.liveSessions} running${ANSI.reset}` : '';
        const title = oneLine(g.shortTitle || g.title, 80);
        const row = `  ${marker} ${kind}#${g.id} ${title}${proj}${live}`;
        lines.push(selected ? `${ANSI.reverse}${row}${ANSI.reset}` : row);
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
      const selected = focus === 'proposals' && i === cursor;
      const marker = selected ? '>' : ' ';
      const kind = p.kind ? `[${p.kind}] ` : '';
      const proj = p.project ? ` ${ANSI.dim}(${p.project})${ANSI.reset}` : '';
      const goal = p.goal != null ? ` ${ANSI.dim}goal:#${p.goal}${ANSI.reset}` : '';
      const label = oneLine(p.shortTitle || p.text, 80);
      const row = `  ${marker} #${p.id} ${kind}${label}${proj}${goal}`;
      lines.push(selected ? `${ANSI.reverse}${row}${ANSI.reset}` : row);
    }
  }

  lines.push('');
  lines.push(`${ANSI.bold}${ANSI.cyan}Parked${ANSI.reset}`);
  if (parked.length === 0) {
    lines.push(`  ${ANSI.dim}(no parked ideas)${ANSI.reset}`);
  } else {
    for (const k of parked) {
      const proj = k.project ? ` ${ANSI.dim}(${k.project})${ANSI.reset}` : '';
      const goal = k.goal != null ? ` ${ANSI.dim}goal:#${k.goal}${ANSI.reset}` : '';
      const text = oneLine(k.text, 80);
      lines.push(`    #${k.id} ${text}${proj}${goal}`);
    }
  }

  lines.push('');
  lines.push(
    focus === 'goals'
      ? `${ANSI.dim}\u2191/\u2193 move \u00b7 Enter open goal \u00b7 n new session \u00b7 g proposals${ANSI.reset}`
      : `${ANSI.dim}\u2191/\u2193 move \u00b7 g goals \u00b7 a accept \u00b7 d decline \u00b7 p park${ANSI.reset}`,
  );

  return lines.join('\n');
}

/**
 * Pure key handler for the board view.
 * Returns `{ state, intent }` where `intent` is `decide`, `openGoal`, `newForGoal`, or `null`.
 */
export function boardKey(state = {}, key) {
  const goals = orderedGoals(state?.goals ?? []);
  const proposals = state?.proposals ?? [];
  const focus = state?.focus === 'goals' ? 'goals' : 'proposals';
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const gCur = Number.isInteger(state?.goalCursor) ? state.goalCursor : 0;
  const name = normalizeKey(key);

  if (name === 'g') {
    if (focus === 'proposals' && goals.length > 0) {
      return { state: { ...state, focus: 'goals', goalCursor: Math.max(0, Math.min(goals.length - 1, gCur)) }, intent: null };
    }
    if (focus === 'goals') {
      return { state: { ...state, focus: 'proposals' }, intent: null };
    }
    return { state, intent: null };
  }

  if (focus === 'goals') {
    if (name === 'up' || name === 'k') {
      if (goals.length === 0) return { state: { ...state, goalCursor: -1 }, intent: null };
      const next = gCur <= 0 || gCur >= goals.length ? goals.length - 1 : gCur - 1;
      return { state: { ...state, goalCursor: next }, intent: null };
    }
    if (name === 'down' || name === 'j') {
      if (goals.length === 0) return { state: { ...state, goalCursor: -1 }, intent: null };
      const next = gCur < 0 || gCur >= goals.length - 1 ? 0 : gCur + 1;
      return { state: { ...state, goalCursor: next }, intent: null };
    }
    const selectedGoal = gCur >= 0 && gCur < goals.length ? goals[gCur] : null;
    if (selectedGoal && (name === 'return' || name === 'enter' || name === 'right' || name === 'l' || name === 'v')) {
      return { state, intent: { type: 'openGoal', goal: selectedGoal } };
    }
    if (selectedGoal && name === 'n') {
      return { state, intent: { type: 'newForGoal', goal: selectedGoal } };
    }
    return { state, intent: null };
  }

  if (name === 'up' || name === 'k') {
    if (proposals.length === 0) {
      return { state: { ...state, cursor: -1 }, intent: null };
    }
    const next = cur <= 0 || cur >= proposals.length ? proposals.length - 1 : cur - 1;
    return { state: { ...state, cursor: next }, intent: null };
  }

  if (name === 'down' || name === 'j') {
    if (proposals.length === 0) {
      return { state: { ...state, cursor: -1 }, intent: null };
    }
    const next = cur < 0 || cur >= proposals.length - 1 ? 0 : cur + 1;
    return { state: { ...state, cursor: next }, intent: null };
  }

  const action = DECIDE_KEYS[name];
  if (action) {
    const selected = cur >= 0 && cur < proposals.length ? proposals[cur] : null;
    if (!selected) {
      return { state, intent: null };
    }
    return {
      state,
      intent: { type: 'decide', id: selected.id, action },
    };
  }

  return { state, intent: null };
}
