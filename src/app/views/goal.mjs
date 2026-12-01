import { isEscapeKey } from '../input.mjs';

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

/** Short relative age ("now", "5m", "3h", "2d") of an ISO timestamp. */
function age(iso, now = Date.now()) {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function oneLine(s, max = 100) {
  const collapsed = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(collapsed);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : collapsed;
}

const RAW_ARROWS = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
};

function normalizeKey(key) {
  if (isEscapeKey(typeof key === 'string' ? key : undefined, key)) return 'escape';
  if (typeof key === 'string') {
    if (RAW_ARROWS[key]) return RAW_ARROWS[key];
    // Any other escape sequence (F-keys, modified arrows, Alt+letter) is ignored.
    if (key.startsWith('\x1b')) return '';
    return key;
  }
  if (key && typeof key === 'object') {
    if (key.ctrl || key.meta) return '';
    const base = String(key.name ?? key.sequence ?? '');
    if (key.shift && base.length === 1) return base.toUpperCase();
    return base;
  }
  return '';
}

function formatGate(g) {
  if (typeof g === 'string') return g;
  if (!g || typeof g !== 'object') return '';
  const raw = String(g.text ?? g.title ?? g.summary ?? '')
    .replace(/^(\[Gate\])+\s*/i, '')
    .trim();
  const idPrefix = g.id != null ? `#${g.id} ` : '';
  return `${idPrefix}${raw}`.trim();
}

function formatClaim(c) {
  if (typeof c === 'string') return c;
  if (!c || typeof c !== 'object') return '';
  const path = c.path ?? c.file ?? '';
  const sess = c.sessionId ?? c.session_id ?? c.session ?? '';
  return sess ? `${path} (${sess})` : String(path);
}

function formatEvent(e, now) {
  if (typeof e === 'string') return e;
  if (!e || typeof e !== 'object') return '';
  const at = e.at ?? e.createdAt ?? '';
  const when = now && at ? age(at, now) : String(at).slice(0, 10);
  const kind = String(e.kind ?? 'event');
  const raw = String(e.data ?? e.text ?? '');
  let summary;
  if (kind === 'status') {
    const fromPart = raw.split('from: ')[1];
    const from = fromPart ? (fromPart.trimStart().split(/\s+/)[0] || '?') : '?';
    const toPart = raw.split('to: ')[1];
    const to = toPart ? (toPart.trimStart().split(/\s+/)[0] || '?') : '?';
    const reasonIdx = raw.indexOf('reason: ');
    const why = reasonIdx !== -1 ? ` (${oneLine(raw.slice(reasonIdx + 8), 50)})` : '';
    summary = `status ${from}→${to}${why}`;
  } else {
    summary = raw ? `${kind} ${oneLine(raw, 80)}` : kind;
  }
  return when ? `${when} ${summary}` : summary;
}

/**
 * Pure renderer for the Goal Detail sub-view:
 * shows goal metadata (including autopilot), gates, claims, related/running sessions,
 * recent events, and keybinding hints.
 */
export function renderGoalView({
  goal,
  sessions = [],
  events = [],
  claims = [],
  gates = [],
  cursor = 0,
  height = null,
  now = null,
  statusMessage = '',
} = {}) {
  if (!goal) return `${ANSI.dim}(no goal selected)${ANSI.reset}`;

  const proj = goal.project ? ` ${ANSI.dim}(${goal.project})${ANSI.reset}` : '';
  const auto = goal.autopilot
    ? ` ${ANSI.cyan}autopilot:on${ANSI.reset}`
    : ` ${ANSI.dim}autopilot:off${ANSI.reset}`;
  const running = sessions.filter((s) => s.status === 'running').length;
  const header = [
    `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.magenta}Goal #${goal.id}${ANSI.reset} [${goal.status}]${proj}${auto}`,
    `  ${ANSI.bold}${oneLine(goal.shortTitle || goal.title, 100)}${ANSI.reset}`,
  ];
  if (goal.doneWhen) header.push(`  ${ANSI.dim}Done when:${ANSI.reset} ${oneLine(goal.doneWhen, 90)}`);
  if (goal.nonGoals) header.push(`  ${ANSI.dim}Out of scope:${ANSI.reset} ${oneLine(goal.nonGoals, 90)}`);
  header.push(
    `  ${running ? `${ANSI.green}${running} running${ANSI.reset}` : `${ANSI.dim}0 running${ANSI.reset}`} ${ANSI.dim}· ${sessions.length} session(s)${ANSI.reset}`,
  );

  const gatesLines = [];
  if (gates.length > 0) {
    gatesLines.push('', `${ANSI.bold}${ANSI.yellow}Gates (${gates.length})${ANSI.reset}`);
    for (const g of gates) {
      const text = formatGate(g);
      if (text) gatesLines.push(`  ${ANSI.yellow}•${ANSI.reset} ${oneLine(text, 95)}`);
    }
  }

  const claimsLines = [];
  if (claims.length > 0) {
    claimsLines.push('', `${ANSI.bold}${ANSI.cyan}Claims (${claims.length})${ANSI.reset}`);
    for (const c of claims) {
      const text = formatClaim(c);
      if (text) claimsLines.push(`  ${ANSI.dim}${oneLine(text, 95)}${ANSI.reset}`);
    }
  }

  const sessionsHeader = ['', `${ANSI.bold}${ANSI.cyan}Related sessions${ANSI.reset}`];

  const eventsLines = [];
  if (events.length > 0) {
    eventsLines.push('', `${ANSI.bold}${ANSI.cyan}Events (${events.length})${ANSI.reset}`);
    for (const e of events) {
      const text = formatEvent(e, now);
      if (text) eventsLines.push(`  ${ANSI.dim}${oneLine(text, 95)}${ANSI.reset}`);
    }
  }

  const footerLines = statusMessage ? 3 : 2;
  const overhead =
    header.length +
    gatesLines.length +
    claimsLines.length +
    sessionsHeader.length +
    eventsLines.length +
    footerLines;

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

    const maxBody = height ? Math.max(3, height - overhead) : null;
    if (maxBody && allLines.length > maxBody) {
      const inner = Math.max(1, maxBody - 2);
      const start = Math.max(0, Math.min(safeCursor - Math.floor(inner / 2), allLines.length - inner));
      const end = Math.min(allLines.length, start + inner);
      body = [
        start > 0 ? `${ANSI.dim}  ↑ ${start} more${ANSI.reset}` : '',
        ...allLines.slice(start, end),
        end < allLines.length ? `${ANSI.dim}  ↓ ${allLines.length - end} more${ANSI.reset}` : '',
      ].filter(Boolean);
    } else {
      body = allLines;
    }
  }

  const lines = [
    ...header,
    ...gatesLines,
    ...claimsLines,
    ...sessionsHeader,
    ...body,
    ...eventsLines,
    '',
  ];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  lines.push(
    `${ANSI.dim}↑/↓ move · n new session · s status · c close · r reopen · A autopilot · N note · G gate · v/→ transcript · w window · X close session · Enter resume · Esc back${ANSI.reset}`,
  );
  return lines.join('\n');
}

/**
 * Pure key handler for the Goal Detail sub-view.
 * Returns `{ state, intent }` where `intent` describes navigation, goal actions, or session actions.
 */
export function goalViewKey(state = {}, key) {
  const sessions = state?.sessions ?? [];
  const goal = state?.goal ?? null;
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const raw = normalizeKey(key);
  const name = raw.toLowerCase();

  if (name === 'escape' || name === 'left' || name === 'h' || name === 'backspace') {
    return { state, intent: { type: 'back' } };
  }
  if (raw === 'n') {
    return { state, intent: { type: 'newSession' } };
  }
  if (goal) {
    if (name === 's') {
      return { state, intent: { type: 'setStatus', goal } };
    }
    if (name === 'c') {
      return { state, intent: { type: 'closeGoal', goal } };
    }
    if (name === 'r') {
      return { state, intent: { type: 'reopenGoal', goal } };
    }
    if (raw === 'A') {
      return { state, intent: { type: 'toggleAutopilot', goal, autopilot: !goal.autopilot } };
    }
    if (raw === 'N') {
      return { state, intent: { type: 'addNote', goal } };
    }
    if (raw === 'G') {
      return { state, intent: { type: 'gateAction', goal, gates: state?.gates ?? [] } };
    }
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
  if (raw === 'X') {
    return { state, intent: { type: 'closeSession', session: selected } };
  }
  if (raw === 'w' || raw === 'W') {
    return { state, intent: { type: 'openWindow', session: selected, resume: raw === 'W' } };
  }
  if (name === 'return' || name === 'enter') {
    return { state, intent: { type: 'resume', session: selected } };
  }
  return { state, intent: null };
}
