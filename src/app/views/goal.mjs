import { isEscapeKey } from '../input.mjs';
import { parseWaveTag, shouldOfferBatchRun, stepSummary, summarizeBatch } from '../../domain/batches.mjs';
import { formatActivityLine, spinnerChar } from './sessions.mjs';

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
    // A typed character is the truth (handles Shift and Caps Lock alike); names are for Enter, arrows...
    const seq = typeof key.sequence === 'string' ? key.sequence : '';
    if (seq.length === 1 && seq > ' ' && seq !== '') return seq;
    const base = String(key.name ?? seq);
    if (key.shift && base.length === 1) return base.toUpperCase();
    return base;
  }
  return '';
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

function formatBatchLine(batch) {
  const sum = summarizeBatch(batch);
  const status = batch?.status ?? 'running';
  const idTag = batch?.id != null ? `#${batch.id} ` : '';
  const title = batch?.title ? `${oneLine(batch.title, 40)} · ` : '';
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
  sessions = [],
  claims = [],
  gates = [],
  steps = [],
  batches = [],
  cursor = 0,
  stepCursor = 0,
  gateCursor = 0,
  height = null,
  width = null,
  now = null,
  statusMessage = '',
  activity = null,
  frame = 0,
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
      batchesLines.push(formatBatchLine(b));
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

  const footerLines = statusMessage ? 3 : 2;
  const overhead =
    header.length +
    gatesLines.length +
    stepsLines.length +
    batchesLines.length +
    claimsLines.length +
    sessionsHeader.length +
    footerLines;

  let body;
  if (sessions.length === 0) {
    body = [`  ${ANSI.dim}(no sessions linked to this goal yet — press n to start one)${ANSI.reset}`];
  } else {
    const safeCursor = Math.max(0, Math.min(sessions.length - 1, cursor));
    const allLines = [];
    const sessionLineIndex = new Array(sessions.length);
    for (let i = 0; i < sessions.length; i += 1) {
      const s = sessions[i];
      sessionLineIndex[i] = allLines.length;
      const selected = i === safeCursor;
      const marker = selected ? '>' : ' ';
      const bullet = s.status === 'running' ? `${ANSI.green}${spinnerChar(frame)}${ANSI.reset}` : `${ANSI.dim}○${ANSI.reset}`;
      const label = s.shortTitle || s.title || s.id;
      const when = now && s.updatedAt ? ` · ${age(s.updatedAt, now)}` : '';
      const meta = `${ANSI.dim}[${s.engine}] (${s.status})${when}${ANSI.reset}`;
      const text = `  ${marker} ${bullet} ${label} ${meta}`;
      allLines.push(selected ? `${ANSI.reverse}${text}${ANSI.reset}` : text);
      if (s.status === 'running') {
        const sub = formatActivityLine(activity, s.id, { indent: '    ', width });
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
    '',
  ];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  lines.push(
    `${ANSI.dim}↑/↓ move · n new session · s status · c close · r reopen · A autopilot · N note · G gate · a approve · D dismiss · B batch draft · b batch · v/→ transcript · w window · X close session · Enter chat · R raw CLI · Esc back${ANSI.reset}`,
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
    if (raw === 'r') {
      return { state, intent: { type: 'reopenGoal', goal } };
    }
    if (raw === 'A') {
      return { state, intent: { type: 'toggleAutopilot', goal, autopilot: !goal.autopilot } };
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
