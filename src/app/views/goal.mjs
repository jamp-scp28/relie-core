import { isEscapeKey } from '../input.mjs';
import { parseWaveTag, shouldOfferBatchRun, stepSummary, summarizeBatch } from '../../domain/batches.mjs';
import { formatActivityLine, matchesFilter, promptPreview, sessionLabel, spinnerChar } from './sessions.mjs';
import { highlightRow } from './style.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  reverse: '\x1b[7m',
  red: '\x1b[31m',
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
    // A typed character is the truth (handles Shift and Caps Lock alike); names are for Enter, arrows...
    const seq = typeof key.sequence === 'string' ? key.sequence : '';
    if (seq.length === 1 && seq > ' ' && seq !== '') return seq;
    const base = String(key.name ?? seq);
    if (key.shift && base.length === 1) return base.toUpperCase();
    return base;
  }
  return '';
}

/**
 * The goal's sessions that pass the `/` filter (every word must appear in title, engine, status or id).
 * `cursor` in the goal view always indexes this list.
 */
export function visibleGoalSessions(state) {
  const sessions = state?.sessions ?? [];
  const filter = String(state?.filter ?? '').trim();
  return filter ? sessions.filter((s) => matchesFilter(filter, '', '', s)) : sessions;
}

/** Returns true when a gate proposal represents a push gate (handled via approveProposal). */
export function isPushGate(gate) {
  if (!gate) return false;
  if (typeof gate === 'object' && (gate.gateKind === 'push' || gate.kind === 'push')) return true;
  const raw = typeof gate === 'string' ? gate : (gate.text ?? gate.title ?? gate.summary ?? '');
  const clean = String(raw).replace(/^(\[Gate\])+\s*/i, '').trim();
  return /^push\b/i.test(clean);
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

function formatStepLine(step, selected) {
  const marker = selected ? '>' : ' ';
  const rawText = typeof step === 'string' ? step : (step?.text ?? step?.shortTitle ?? step?.title ?? '');
  const titleText = typeof step === 'object' && step !== null ? (step.title ?? '') : '';
  const wave = parseWaveTag(rawText).wave ?? (titleText ? parseWaveTag(titleText).wave : null) ?? step?.wave ?? null;
  const { headline } = stepSummary(rawText);
  const label = oneLine(headline || rawText, 85);
  const waveTag = wave != null ? `${ANSI.cyan}[W${wave}]${ANSI.reset} ` : '';
  const idTag = step?.id != null ? `${ANSI.dim}#${step.id}${ANSI.reset} ` : '';
  return `  ${marker} ${waveTag}${idTag}${label}`;
}

function formatBatchLine(batch, width = null) {
  const line = buildBatchLine(batch, 40);
  if (!(Number.isFinite(width) && width > 0) || !batch?.title) return line;
  const over = Array.from(line.replace(/\x1b\[[0-9;]*m/g, '')).length - (width - 1);
  return over > 0 ? buildBatchLine(batch, Math.max(10, 40 - over)) : line;
}

function buildBatchLine(batch, titleMax) {
  const sum = summarizeBatch(batch);
  const status = batch?.status ?? 'running';
  const idTag = batch?.id != null ? `#${batch.id} ` : '';
  const title = batch?.title ? `${oneLine(batch.title, titleMax)} · ` : '';
  const extras = [
    sum.running > 0 ? `${ANSI.green}${sum.running} running${ANSI.reset}` : '',
    sum.failed > 0 ? `${ANSI.yellow}${sum.failed} failed${ANSI.reset}` : '',
  ]
    .filter(Boolean)
    .join(` ${ANSI.dim}·${ANSI.reset} `);
  const extraStr = extras ? ` ${ANSI.dim}·${ANSI.reset} ${extras}` : '';
  const waveSummary =
    sum.waves.length > 0
      ? ` ${ANSI.dim}· ${sum.waves.map((w) => `W${w.wave}:${w.completed}/${w.total}`).join(' ')}${ANSI.reset}`
      : '';
  return `  ${ANSI.magenta}•${ANSI.reset} ${idTag}[${status}] ${title}${sum.completed}/${sum.total} (${sum.percent}%)${extraStr}${waveSummary}`;
}

/** Splits `text` into at most `maxLines` lines of `max` visible chars at word boundaries; overflow ends in "…". */
function wrapWords(text, max, maxLines = 4) {
  const words = oneLine(text, 100000).split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (let w of words) {
    while (Array.from(w).length > max) {
      // A word longer than a whole line (a URL, a path): break it.
      if (line) {
        lines.push(line);
        line = '';
      }
      const chars = Array.from(w);
      lines.push(chars.slice(0, max).join(''));
      w = chars.slice(max).join('');
    }
    if (!line) line = w;
    else if (Array.from(line).length + 1 + Array.from(w).length <= max) line += ` ${w}`;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = Array.from(kept[maxLines - 1]);
  kept[maxLines - 1] = `${last.slice(0, Math.max(0, max - 1)).join('')}…`;
  return kept;
}

/** The goal's notes, newest first: age, then the text wrapped under it to the screen width (4 lines max). */
function formatNotesLines(notes, total, { now, width }) {
  if (!Array.isArray(notes) || notes.length === 0) return [];
  const count = Math.max(total ?? 0, notes.length);
  const older = count - notes.length;
  const lines = ['', `${ANSI.bold}${ANSI.yellow}Notes (${count})${ANSI.reset}`];
  const ages = notes.map((n) => (now && n.at ? age(n.at, now) : ''));
  const ageW = Math.max(0, ...ages.map((a) => a.length));
  const lead = `  ${ANSI.yellow}•${ANSI.reset} `;
  const indent = 4 + (ageW ? ageW + 2 : 0);
  const room = Math.max(20, (Number.isFinite(width) && width > 0 ? width - 1 : 100) - indent);
  notes.forEach((n, i) => {
    const text = String(n.text ?? '').trim() || '(empty note)';
    const [first, ...rest] = wrapWords(text, room);
    const ageCol = ageW ? `${ANSI.dim}${ages[i].padStart(ageW)}${ANSI.reset}  ` : '';
    lines.push(`${lead}${ageCol}${first ?? ''}`);
    for (const more of rest) lines.push(`${' '.repeat(indent)}${more}`);
  });
  if (older > 0) lines.push(`  ${ANSI.dim}… ${older} older${ANSI.reset}`);
  return lines;
}

function formatClaim(c) {
  if (typeof c === 'string') return c;
  if (!c || typeof c !== 'object') return '';
  const path = c.path ?? c.file ?? '';
  const sess = c.sessionId ?? c.session_id ?? c.session ?? '';
  return sess ? `${path} (${sess})` : String(path);
}

/**
 * Pure renderer for the Goal Detail sub-view:
 * shows goal metadata (including autopilot), gates, steps, batches, claims, related/running sessions,
 * and keybinding hints.
 */
export function renderGoalView({
  goal,
  loop = null,
  loopTemplate = null,
  sessions = [],
  claims = [],
  gates = [],
  steps = [],
  batches = [],
  notes = [],
  notesTotal = 0,
  cursor = 0,
  stepCursor = 0,
  gateCursor = 0,
  height = null,
  width = null,
  now = null,
  statusMessage = '',
  activity = null,
  frame = 0,
  filter = '',
  filterTyping = false,
  isUnseen = null,
} = {}) {
  if (!goal) return `${ANSI.dim}(no goal selected)${ANSI.reset}`;

  const proj = goal.project ? ` ${ANSI.dim}(${goal.project})${ANSI.reset}` : '';
  const auto = goal.autopilot
    ? ` ${ANSI.cyan}autopilot:on${ANSI.reset}`
    : ` ${ANSI.dim}autopilot:off${ANSI.reset}`;
  const running = sessions.filter((s) => s.status === 'running').length;
  const fresh = isUnseen ? sessions.filter((s) => isUnseen(s)).length : 0;
  const header = [
    `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.magenta}Goal #${goal.id}${ANSI.reset} [${goal.status}]${proj}${auto}`,
    `  ${ANSI.bold}${oneLine(goal.shortTitle || goal.title, Number.isFinite(width) && width > 20 ? width - 3 : 100)}${ANSI.reset}`,
  ];
  if (goal.doneWhen) header.push(`  ${ANSI.dim}Done when:${ANSI.reset} ${oneLine(goal.doneWhen, 90)}`);
  if (goal.nonGoals) header.push(`  ${ANSI.dim}Out of scope:${ANSI.reset} ${oneLine(goal.nonGoals, 90)}`);
  if (goal.rules) header.push(`  ${ANSI.dim}Rules:${ANSI.reset} ${oneLine(goal.rules, 90)}`);
  if (loop) {
    const tplName = loopTemplate?.name ?? `#${loop.templateId}`;
    const totalSteps = Array.isArray(loopTemplate?.steps) ? loopTemplate.steps.length : null;
    const stepInfo = totalSteps != null ? `step ${Number(loop.currentStep ?? 0) + 1}/${totalSteps}` : `step ${loop.currentStep ?? 0}`;
    header.push(`  ${ANSI.dim}Loop:${ANSI.reset} ${tplName} (${stepInfo})`);
  }
  if (loop?.state?.paused) {
    const reason = loop.state.pauseReason ? `: ${oneLine(loop.state.pauseReason, 80)}` : '';
    header.push(`  ${ANSI.yellow}Paused${reason} (press p to resume)${ANSI.reset}`);
  }
  header.push(
    `  ${running ? `${ANSI.green}${running} running${ANSI.reset}` : `${ANSI.dim}0 running${ANSI.reset}`}${fresh ? ` ${ANSI.dim}·${ANSI.reset} ${ANSI.bold}${ANSI.yellow}${fresh} finished, not opened${ANSI.reset}` : ''} ${ANSI.dim}· ${sessions.length} session(s)${ANSI.reset}`,
  );

  const gatesLines = [];
  if (gates.length > 0) {
    const safeGateCur = Math.max(0, Math.min(gates.length - 1, Number.isInteger(gateCursor) ? gateCursor : 0));
    gatesLines.push('', `${ANSI.bold}${ANSI.yellow}Gates (${gates.length})${ANSI.reset}`);
    for (let i = 0; i < gates.length; i += 1) {
      const text = formatGate(gates[i]);
      if (text) {
        const marker = gates.length > 1 && i === safeGateCur ? `${ANSI.yellow}>${ANSI.reset}` : `${ANSI.yellow}•${ANSI.reset}`;
        gatesLines.push(`  ${marker} ${oneLine(text, 95)}`);
      }
    }
  }

  const stepsLines = [];
  if (steps.length > 0) {
    const safeStepCur = Math.max(0, Math.min(steps.length - 1, Number.isInteger(stepCursor) ? stepCursor : 0));
    const draftHint = shouldOfferBatchRun(steps) ? ` ${ANSI.dim}(B batch draft)${ANSI.reset}` : '';
    stepsLines.push('', `${ANSI.bold}${ANSI.green}Steps (${steps.length})${ANSI.reset}${draftHint}`);
    for (let i = 0; i < steps.length; i += 1) {
      stepsLines.push(formatStepLine(steps[i], i === safeStepCur));
    }
  }

  const batchesLines = [];
  if (batches.length > 0) {
    batchesLines.push('', `${ANSI.bold}${ANSI.magenta}Batches (${batches.length})${ANSI.reset} ${ANSI.dim}(b latest)${ANSI.reset}`);
    for (const b of batches) {
      batchesLines.push(formatBatchLine(b, width));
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

  const notesLines = formatNotesLines(notes, notesTotal, { now, width });

  const shown = visibleGoalSessions({ sessions, filter });
  const filterText = String(filter ?? '');
  const count = `${shown.length} of ${sessions.length}`;
  const sessionsHeader = ['', `${ANSI.bold}${ANSI.cyan}Related sessions${ANSI.reset}`];
  if (filterTyping) {
    sessionsHeader.push(
      `  ${ANSI.bold}/${ANSI.reset}${filterText}${ANSI.reverse} ${ANSI.reset}  ${ANSI.dim}${count} · Enter keep · Esc clear${ANSI.reset}`,
    );
  } else if (filterText.trim()) {
    sessionsHeader.push(
      `  ${ANSI.dim}filter:${ANSI.reset} ${ANSI.bold}${filterText}${ANSI.reset} ${ANSI.dim}(${count}) · / edit · Esc clear${ANSI.reset}`,
    );
  }
  // Column widths come from every session so they don't jump around while typing a filter.
  const cols = shown.length > 0 ? sessionColumns(sessions, now, isUnseen) : null;
  if (cols) sessionsHeader.push(`${ANSI.dim}${sessionHeaderRow(cols)}${ANSI.reset}`);

  const hints = footerHints({ goal, steps, gates, batches, width });
  const footerLines = hints.length + (statusMessage ? 2 : 1);
  const overhead =
    header.length +
    gatesLines.length +
    stepsLines.length +
    batchesLines.length +
    claimsLines.length +
    sessionsHeader.length +
    notesLines.length +
    footerLines;

  let body;
  if (sessions.length === 0) {
    body = [`  ${ANSI.dim}(no sessions linked to this goal yet — press n to start one)${ANSI.reset}`];
  } else if (shown.length === 0) {
    body = [`  ${ANSI.dim}(no sessions match "${filterText.trim()}" — Esc clears the filter)${ANSI.reset}`];
  } else {
    const safeCursor = Math.max(0, Math.min(shown.length - 1, cursor));
    const allLines = [];
    const sessionLineIndex = new Array(shown.length);
    for (let i = 0; i < shown.length; i += 1) {
      const s = shown[i];
      sessionLineIndex[i] = allLines.length;
      allLines.push(formatSessionRow(s, { selected: i === safeCursor, cols, goal, now, frame, width, unseen: Boolean(isUnseen?.(s)) }));
      if (s.status === 'running') {
        const sub = formatActivityLine(activity, s.id, { indent: '      ', width });
        if (sub) allLines.push(sub);
      }
    }

    const maxBody = height ? Math.max(3, height - overhead) : null;
    if (maxBody && allLines.length > maxBody) {
      const inner = Math.max(1, maxBody - 2);
      const cursorLine = sessionLineIndex[safeCursor] ?? 0;
      const start = Math.max(0, Math.min(cursorLine - Math.floor(inner / 2), allLines.length - inner));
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
    ...stepsLines,
    ...batchesLines,
    ...claimsLines,
    ...sessionsHeader,
    ...body,
    ...notesLines,
    '',
  ];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  lines.push(...hints);
  return lines.join('\n');
}

/** Visible character count (ANSI stripped). */
function visLen(s) {
  return Array.from(String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')).length;
}

function padEnd(s, n) {
  return s + ' '.repeat(Math.max(0, n - visLen(s)));
}

function padStart(s, n) {
  return ' '.repeat(Math.max(0, n - visLen(s))) + s;
}

function clip(s, max) {
  const chars = Array.from(String(s));
  if (max <= 0) return '';
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

// A session that finished after the user last opened it: shown instead of "idle" until they open it.
const FINISHED_LABEL = 'finished';

const STATUS_STYLE = {
  running: ANSI.green,
  idle: ANSI.dim,
  closed: ANSI.dim,
  done: ANSI.dim,
  error: `${ANSI.bold}${ANSI.red}`,
  failed: `${ANSI.bold}${ANSI.red}`,
};

/** Column widths shared by every session row and the header row. */
function sessionColumns(sessions, now, isUnseen = null) {
  const width = (vals, min, max) => Math.min(max, Math.max(min, ...vals.map((v) => Array.from(String(v)).length)));
  return {
    now,
    status: width(sessions.map((s) => (isUnseen?.(s) ? FINISHED_LABEL : s.status ?? '')), 6, 9),
    engine: width(sessions.map((s) => s.engine ?? ''), 6, 8),
    age: now ? width(sessions.map((s) => (s.updatedAt ? age(s.updatedAt, now) : '')), 3, 4) : 0,
  };
}

function sessionHeaderRow(cols) {
  const ageCol = cols.age ? `${padStart('AGE', cols.age)}  ` : '';
  return `      ${padEnd('STATUS', cols.status)}  ${padEnd('ENGINE', cols.engine)}  ${ageCol}TITLE`;
}

function normTitle(s) {
  return oneLine(s, 10000).replace(/(\.\.\.|…)$/, '').trim().toLowerCase();
}

/**
 * Sessions started from the goal's own prompt repeat the goal title verbatim. Detect that so the row
 * can say "goal prompt" (plus whatever was appended, e.g. "/batch-plan") instead of repeating it.
 */
export function goalPromptRemainder(label, goalTitle) {
  const a = normTitle(label);
  const b = normTitle(goalTitle);
  const shorter = Math.min(a.length, b.length);
  if (shorter < 24) return null;
  if (!(a.startsWith(b) || b.startsWith(a))) return null;
  if (a.length <= b.length) return '';
  return oneLine(label, 10000).slice(b.length).trim();
}

function formatSessionRow(s, { selected, cols, goal, now, frame, width, unseen = false }) {
  const marker = selected ? `${ANSI.bold}>${ANSI.reset}` : ' ';
  const running = s.status === 'running';
  const failed = /error|fail/.test(s.status ?? '');
  // Errors keep their red status even when unopened; everything else that finished unopened reads "finished".
  const fresh = unseen && !failed;
  const style = fresh ? `${ANSI.bold}${ANSI.yellow}` : (STATUS_STYLE[s.status] ?? ANSI.yellow);
  const bullet = running
    ? `${ANSI.green}${spinnerChar(frame)}${ANSI.reset}`
    : failed
      ? `${ANSI.red}✕${ANSI.reset}`
      : fresh
        ? `${ANSI.bold}${ANSI.yellow}●${ANSI.reset}`
        : `${ANSI.dim}○${ANSI.reset}`;
  const statusText = fresh ? FINISHED_LABEL : s.status ?? '';
  const status = `${style}${padEnd(clip(statusText, cols.status), cols.status)}${ANSI.reset}`;
  const engine = `${ANSI.dim}${padEnd(clip(s.engine ?? '', cols.engine), cols.engine)}${ANSI.reset}`;
  const ageCol = cols.age ? `${ANSI.dim}${padStart(now && s.updatedAt ? age(s.updatedAt, now) : '', cols.age)}${ANSI.reset}  ` : '';
  const prefix = `  ${marker} ${bullet} ${status}  ${engine}  ${ageCol}`;

  const room = Number.isFinite(width) && width > 0 ? Math.max(10, width - 1 - visLen(prefix)) : 90;
  const label = sessionLabel(s);
  const rest = goalPromptRemainder(label, promptPreview(goal?.title || goal?.shortTitle || ''));
  let title;
  if (rest != null) {
    // Started from the goal's own prompt: tag it, put anything appended (e.g. "/batch-plan") first so it
    // is never cut off, then as much of the message as fits, for context.
    const tag = 'goal prompt';
    const extra = rest ? ` + ${oneLine(rest, 10000)}` : '';
    const head = `${tag}${extra}`;
    const body = clip(oneLine(label, 10000), room - visLen(head) - 3);
    title = `${ANSI.dim}${ANSI.italic}${tag}${ANSI.reset}${extra}${body ? ` ${ANSI.dim}·${ANSI.reset} ${body}` : ''}`;
  } else {
    title = clip(oneLine(label, 10000), room);
  }
  const text = `${prefix}${title}`;
  return selected ? highlightRow(text, width) : text;
}

/** Key hints grouped by what they act on, only showing the ones that apply now, wrapped to the width. */
function footerHints({ goal, steps, gates, batches, width }) {
  const groups = [
    [
      'session',
      [
        ['↑/↓', 'move'],
        ['/', 'filter'],
        ['Enter', 'chat'],
        ['v/→', 'transcript'],
        ['w', 'window'],
        ['R', 'raw CLI'],
        ['n', 'new session'],
        ['X', 'close session'],
      ],
    ],
    [
      'goal',
      [
        ['s', 'status'],
        ['c', 'close'],
        ['r', 'reopen'],
        ['A', 'autopilot'],
        ['p', 'pause/resume'],
        ['u', 'rules'],
        ['L', 'loop'],
        ['N', 'note'],
        ['G', 'gate'],
        ...(steps.length > 0 ? [['a', 'approve'], ['D', 'dismiss']] : []),
        ...(shouldOfferBatchRun(steps) ? [['B', 'batch draft']] : []),
        ...(batches.length > 0 ? [['b', 'batch']] : []),
        ['Esc', 'back'],
      ],
    ],
  ];
  if (!goal) groups.pop();
  const max = Number.isFinite(width) && width > 0 ? width - 1 : Infinity;
  const sep = ` ${ANSI.dim}·${ANSI.reset} `;
  const out = [];
  for (const [label, items] of groups) {
    const lead = `${ANSI.dim}${label.padEnd(8)}${ANSI.reset}`;
    let line = lead;
    let first = true;
    for (const [key, desc] of items) {
      const chunk = `${key} ${ANSI.dim}${desc}${ANSI.reset}`;
      const add = first ? chunk : `${sep}${chunk}`;
      if (!first && visLen(line) + visLen(add) > max) {
        out.push(line);
        line = `${' '.repeat(8)}${chunk}`;
      } else {
        line += add;
      }
      first = false;
    }
    out.push(line);
  }
  return out;
}

/**
 * Keys while typing the `/` session filter: text edits it live, Enter keeps it, Esc clears it,
 * ↑/↓ keep it and move through the matches.
 */
function filterTypingKey(state, key) {
  const filter = String(state?.filter ?? '');
  const edit = (next) => ({ state: { ...state, filter: next, cursor: 0 }, intent: null });
  if (key && typeof key === 'object' && key.ctrl && key.name === 'u') return edit('');
  const raw = normalizeKey(key);
  const name = raw.toLowerCase();
  if (name === 'escape') return { state: { ...state, filter: '', filterTyping: false, cursor: 0 }, intent: null };
  if (name === 'return' || name === 'enter') return { state: { ...state, filterTyping: false }, intent: null };
  if (name === 'up' || name === 'down') return goalViewKey({ ...state, filterTyping: false }, key);
  const isBackspace =
    name === 'backspace' || raw === '\x7f' || raw === '\b' || (key && typeof key === 'object' && key.name === 'backspace');
  if (isBackspace) return edit(Array.from(filter).slice(0, -1).join(''));
  if (name === 'space' || raw === ' ') return edit(`${filter} `);
  if (Array.from(raw).length === 1 && raw >= ' ') return edit(filter + raw);
  return { state, intent: null };
}

/**
 * Pure key handler for the Goal Detail sub-view.
 * Returns `{ state, intent }` where `intent` describes navigation, goal actions, or session actions.
 */
export function goalViewKey(state = {}, key) {
  if (state?.filterTyping) return filterTypingKey(state, key);
  const sessions = visibleGoalSessions(state);
  const goal = state?.goal ?? null;
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const raw = normalizeKey(key);
  const name = raw.toLowerCase();

  if (raw === '/') {
    return { state: { ...state, filterTyping: true, filter: state?.filter ?? '' }, intent: null };
  }
  // Esc first drops an active filter (keeping the selected session selected), then goes back.
  if (name === 'escape' && String(state?.filter ?? '').trim()) {
    const selectedId = sessions[cur]?.id;
    const idx = (state?.sessions ?? []).findIndex((s) => s.id === selectedId);
    return { state: { ...state, filter: '', cursor: Math.max(0, idx) }, intent: null };
  }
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
    if (raw === 'r') {
      return { state, intent: { type: 'reopenGoal', goal } };
    }
    if (raw === 'A') {
      return { state, intent: { type: 'toggleAutopilot', goal, autopilot: !goal.autopilot } };
    }
    if (raw === 'p') {
      const paused = Boolean(state?.loop?.state?.paused) || goal.status === 'blocked' || !goal.autopilot;
      return { state, intent: { type: paused ? 'resumeGoal' : 'pauseGoal', goal } };
    }
    if (raw === 'u') {
      return { state, intent: { type: 'setRules', goal } };
    }
    if (raw === 'L') {
      return { state, intent: { type: 'manageLoop', goal, loop: state?.loop ?? null } };
    }
    if (raw === 'N') {
      return { state, intent: { type: 'addNote', goal } };
    }
    if (raw === 'G') {
      const gates = state?.gates ?? [];
      const gateCur = Number.isInteger(state?.gateCursor) ? state.gateCursor : 0;
      const safeGateCur = gates.length > 0 ? Math.max(0, Math.min(gates.length - 1, gateCur)) : -1;
      const gate = safeGateCur >= 0 ? gates[safeGateCur] : null;
      return { state, intent: { type: 'gateAction', goal, gates, gate } };
    }
    const steps = state?.steps ?? [];
    const stepCur = Number.isInteger(state?.stepCursor) ? state.stepCursor : 0;
    const safeStepCur = steps.length > 0 ? Math.max(0, Math.min(steps.length - 1, stepCur)) : -1;
    const selectedStep = safeStepCur >= 0 ? steps[safeStepCur] : null;
    if (raw === 'a') {
      if (!selectedStep) return { state, intent: null };
      return { state, intent: { type: 'approveStep', goal, step: selectedStep } };
    }
    if (raw === 'D') {
      if (!selectedStep) return { state, intent: null };
      return { state, intent: { type: 'dismissStep', goal, step: selectedStep } };
    }
    if (raw === 'B') {
      if (!shouldOfferBatchRun(steps)) return { state, intent: null };
      return { state, intent: { type: 'openBatchDraft', goal, steps } };
    }
    if (raw === 'b') {
      const batches = state?.batches ?? [];
      const latest = batches[0] ?? null;
      if (!latest) return { state, intent: null };
      return { state, intent: { type: 'openBatch', goal, batch: latest } };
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
  // Enter = Relie's own chat (send, queue, /stop, approvals); the raw CLI only on an explicit R.
  if (name === 'return' || name === 'enter') {
    return { state, intent: { type: 'chat', session: selected } };
  }
  if (raw === 'R') {
    return { state, intent: { type: 'resume', session: selected } };
  }
  return { state, intent: null };
}
