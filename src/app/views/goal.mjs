import { age } from './sessions.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
};

function oneLine(s, max = 100) {
  const collapsed = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(collapsed);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : collapsed;
}

function normalizeKey(key) {
  if (typeof key === 'string') {
    if (key === '\x1b[A') return 'up';
    if (key === '\x1b[B') return 'down';
    if (key === '\x1b[D') return 'left';
    if (key === '\x1b[C') return 'right';
    if (key === '\x1b') return 'escape';
    return key;
  }
  if (key && typeof key === 'object') {
    if (key.ctrl || key.meta) return '';
    return String(key.name ?? key.sequence ?? '');
  }
  return '';
}

/**
 * Pure renderer for the Goal Detail sub-view:
 * shows goal metadata, related/running sessions, and actions to inspect or launch new sessions for the goal.
 */
export function renderGoalView({ goal, sessions = [], cursor = 0, height = null, now = null, statusMessage = '' } = {}) {
  if (!goal) return `${ANSI.dim}(no goal selected)${ANSI.reset}`;

  const proj = goal.project ? ` ${ANSI.dim}(${goal.project})${ANSI.reset}` : '';
  const auto = goal.autopilot ? ` ${ANSI.cyan}autopilot:on${ANSI.reset}` : '';
  const running = sessions.filter((s) => s.status === 'running').length;
  const header = [
    `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.magenta}Goal #${goal.id}${ANSI.reset} [${goal.status}]${proj}${auto}`,
    `  ${ANSI.bold}${oneLine(goal.shortTitle || goal.title, 100)}${ANSI.reset}`,
  ];
  if (goal.doneWhen) header.push(`  ${ANSI.dim}Done when:${ANSI.reset} ${oneLine(goal.doneWhen, 90)}`);
  if (goal.nonGoals) header.push(`  ${ANSI.dim}Out of scope:${ANSI.reset} ${oneLine(goal.nonGoals, 90)}`);
  header.push(
    `  ${running ? `${ANSI.green}${running} running${ANSI.reset}` : `${ANSI.dim}0 running${ANSI.reset}`} ${ANSI.dim}· ${sessions.length} session(s)${ANSI.reset}`,
    '',
    `${ANSI.bold}${ANSI.cyan}Related sessions${ANSI.reset}`,
  );

  let body;
  if (sessions.length === 0) {
    body = [`  ${ANSI.dim}(no sessions linked to this goal yet — press n to start one)${ANSI.reset}`];
  } else {
    const safeCursor = Math.max(0, Math.min(sessions.length - 1, cursor));
    const allLines = sessions.map((s, i) => {
      const selected = i === safeCursor;
      const marker = selected ? '>' : ' ';
      const bullet = s.status === 'running' ? `${ANSI.green}●${ANSI.reset}` : `${ANSI.dim}○${ANSI.reset}`;
      const label = s.shortTitle || s.title || s.id;
      const when = now && s.updatedAt ? ` · ${age(s.updatedAt, now)}` : '';
      const meta = `${ANSI.dim}[${s.engine}] (${s.status})${when}${ANSI.reset}`;
      const text = `  ${marker} ${bullet} ${label} ${meta}`;
      return selected ? `${ANSI.reverse}${text}${ANSI.reset}` : text;
    });

    const footerLines = statusMessage ? 3 : 2;
    const maxBody = height ? Math.max(3, height - header.length - footerLines) : null;
    if (maxBody && allLines.length > maxBody) {
      const inner = Math.max(1, maxBody - 2);
      const start = Math.max(0, Math.min(safeCursor - Math.floor(inner / 2), allLines.length - inner));
      const end = Math.min(allLines.length, start + inner);
      body = [
        start > 0 ? `${ANSI.dim}  ↑ ${start} more${ANSI.reset}` : '',
        ...allLines.slice(start, end),
        end < allLines.length ? `${ANSI.dim}  ↓ ${allLines.length - end} more${ANSI.reset}` : '',
      ];
    } else {
      body = allLines;
    }
  }

  const lines = [...header, ...body, ''];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  lines.push(
    `${ANSI.dim}↑/↓ move · n new session for goal · v/→ transcript · w window · Enter resume · Esc back${ANSI.reset}`,
  );
  return lines.join('\n');
}

/**
 * Pure key handler for the Goal Detail sub-view.
 * Returns `{ state, intent }` where `intent` describes navigation or session actions.
 */
export function goalViewKey(state = {}, key) {
  const sessions = state?.sessions ?? [];
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const raw = normalizeKey(key);
  const name = raw.toLowerCase();

  if (name === 'escape' || name === 'left' || name === 'h' || name === 'backspace') {
    return { state, intent: { type: 'back' } };
  }
  if (name === 'n') {
    return { state, intent: { type: 'newSession' } };
  }
  if (name === 'up' || name === 'k') {
    if (sessions.length === 0) return { state, intent: null };
    const next = cur <= 0 || cur >= sessions.length ? sessions.length - 1 : cur - 1;
    return { state: { ...state, cursor: next }, intent: null };
  }
  if (name === 'down' || name === 'j') {
    if (sessions.length === 0) return { state, intent: null };
    const next = cur < 0 || cur >= sessions.length - 1 ? 0 : cur + 1;
    return { state: { ...state, cursor: next }, intent: null };
  }

  const selected = cur >= 0 && cur < sessions.length ? sessions[cur] : null;
  if (!selected) return { state, intent: null };

  if (name === 'v' || name === 'right' || name === 'l') {
    return { state, intent: { type: 'viewTranscript', session: selected } };
  }
  if (raw === 'w' || raw === 'W') {
    return { state, intent: { type: 'openWindow', session: selected, resume: raw === 'W' } };
  }
  if (name === 'return' || name === 'enter') {
    return { state, intent: { type: 'resume', session: selected } };
  }
  return { state, intent: null };
}
