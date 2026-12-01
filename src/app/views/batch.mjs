import { isEscapeKey } from '../input.mjs';
import { spinnerChar } from './sessions.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  red: '\x1b[31m',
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
    if (key === '\r' || key === '\n') return 'return';
    if (key === ' ') return 'space';
    if (key.startsWith('\x1b')) return '';
    return key;
  }
  if (key && typeof key === 'object') {
    if (key.ctrl || key.meta) return '';
    const seq = typeof key.sequence === 'string' ? key.sequence : '';
    const name = String(key.name ?? '');
    if (name === 'return' || name === 'enter' || seq === '\r' || seq === '\n') return 'return';
    if (name === 'space' || seq === ' ') return 'space';
    if (seq.length === 1 && '+-[]'.includes(seq)) return seq;
    const base = name || seq;
    if (key.shift && base.length === 1) return base.toUpperCase();
    return base;
  }
  return '';
}

function windowLines(allLines, cursorLine, maxBody) {
  if (!maxBody || allLines.length <= maxBody) return allLines;
  const inner = Math.max(1, maxBody - 2);
  const start = Math.max(0, Math.min(cursorLine - Math.floor(inner / 2), allLines.length - inner));
  const end = Math.min(allLines.length, start + inner);
  return [
    start > 0 ? `${ANSI.dim}  ↑ ${start} more${ANSI.reset}` : '',
    ...allLines.slice(start, end),
    end < allLines.length ? `${ANSI.dim}  ↓ ${allLines.length - end} more${ANSI.reset}` : '',
  ].filter(Boolean);
}

function isTaskSkipped(task) {
  return Boolean(task?.skip ?? task?.skipped);
}

function taskTitle(task) {
  return task?.title || task?.shortTitle || task?.instruction || task?.prompt || (task?.id != null ? `Task #${task.id}` : 'Task');
}

/**
 * Pure renderer for the Batch Draft sub-view:
 * shows planned waves, task skip state, concurrency setting, and keybinding hints.
 */
export function renderBatchDraft({
  draft = null,
  cursor = 0,
  height = null,
  width = null,
  statusMessage = '',
} = {}) {
  if (!draft) return `${ANSI.dim}(no batch draft)${ANSI.reset}`;

  const tasks = Array.isArray(draft.tasks) ? draft.tasks : [];
  const concurrency = Math.max(1, Number(draft.concurrency) || 1);
  const goalId = draft.goalId ?? draft.goal_id ?? draft.goal?.id ?? null;
  const goalTag = goalId != null ? ` ${ANSI.dim}(Goal #${goalId})${ANSI.reset}` : '';
  const title = draft.title || draft.goal?.shortTitle || draft.goal?.title || '';

  const activeCount = tasks.filter((t) => !isTaskSkipped(t)).length;
  const skippedCount = tasks.length - activeCount;
  const maxWave = tasks.reduce((m, t) => Math.max(m, Number(t?.wave) || 1), 1);

  const header = [
    `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.magenta}Batch Draft${ANSI.reset}${goalTag}`,
  ];
  if (title) header.push(`  ${ANSI.bold}${oneLine(title, 100)}${ANSI.reset}`);
  header.push(
    `  ${ANSI.cyan}concurrency:${ANSI.reset} ${concurrency} ${ANSI.dim}· ${activeCount} active · ${skippedCount} skipped · ${maxWave} wave(s)${ANSI.reset}`,
  );

  const tasksHeader = ['', `${ANSI.bold}${ANSI.cyan}Planned tasks (${tasks.length})${ANSI.reset}`];
  const footerLines = statusMessage ? 3 : 2;
  const overhead = header.length + tasksHeader.length + footerLines;

  let body;
  if (tasks.length === 0) {
    body = [`  ${ANSI.dim}(no tasks in draft)${ANSI.reset}`];
  } else {
    const safeCursor = Math.max(0, Math.min(tasks.length - 1, cursor));
    const maxTitle = width ? Math.max(20, width - 26) : 80;
    const allLines = tasks.map((t, i) => {
      const selected = i === safeCursor;
      const marker = selected ? '>' : ' ';
      const skipped = isTaskSkipped(t);
      const stateTag = skipped ? `${ANSI.dim}[skip]${ANSI.reset}` : `${ANSI.green}[run] ${ANSI.reset}`;
      const wave = Math.max(1, Number(t?.wave) || 1);
      const waveTag = `${ANSI.cyan}W${wave}${ANSI.reset}`;
      const repoTag = t?.repo ? ` ${ANSI.dim}(${t.repo})${ANSI.reset}` : '';
      const label = oneLine(taskTitle(t), maxTitle);
      const text = `  ${marker} ${stateTag} ${waveTag} ${skipped ? `${ANSI.dim}${label}${ANSI.reset}` : label}${repoTag}`;
      return selected ? `${ANSI.reverse}${text}${ANSI.reset}` : text;
    });
    const maxBody = height ? Math.max(3, height - overhead) : null;
    body = windowLines(allLines, safeCursor, maxBody);
  }

  const lines = [...header, ...tasksHeader, ...body, ''];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  lines.push(
    `${ANSI.dim}↑/↓ move · Space skip · +/- wave · [/] concurrency · Enter launch · Esc cancel${ANSI.reset}`,
  );
  return lines.join('\n');
}

/**
 * Pure key handler for the Batch Draft sub-view.
 * Returns `{ state, intent }` where `intent` is `{ type: 'launchBatch', draft }`, `{ type: 'cancel' }`, or `null`.
 */
export function batchDraftKey(state = {}, key) {
  const draft = state?.draft ?? null;
  const tasks = Array.isArray(draft?.tasks) ? draft.tasks : [];
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const raw = normalizeKey(key);
  const name = raw.toLowerCase();

  if (name === 'escape') {
    return { state, intent: { type: 'cancel' } };
  }
  if (name === 'return' || name === 'enter') {
    if (!draft) return { state, intent: null };
    return { state, intent: { type: 'launchBatch', draft } };
  }
  if (!draft) return { state, intent: null };

  if (raw === '[' || raw === ']') {
    const curConc = Math.max(1, Number(draft.concurrency) || 1);
    const nextConc = raw === ']' ? curConc + 1 : Math.max(1, curConc - 1);
    return {
      state: { ...state, draft: { ...draft, concurrency: nextConc } },
      intent: null,
    };
  }

  if (name === 'up' || name === 'k') {
    if (tasks.length === 0) return { state, intent: null };
    const next = cur <= 0 || cur >= tasks.length ? tasks.length - 1 : cur - 1;
    return { state: { ...state, cursor: next }, intent: null };
  }
  if (name === 'down' || name === 'j') {
    if (tasks.length === 0) return { state, intent: null };
    const next = cur < 0 || cur >= tasks.length - 1 ? 0 : cur + 1;
    return { state: { ...state, cursor: next }, intent: null };
  }

  const safeCur = cur >= 0 && cur < tasks.length ? cur : -1;
  if (safeCur < 0) return { state, intent: null };
  const selected = tasks[safeCur];

  if (name === 'space') {
    const nextSkip = !isTaskSkipped(selected);
    const updated = { ...selected, skip: nextSkip };
    if ('skipped' in selected) updated.skipped = nextSkip;
    const nextTasks = tasks.map((t, i) => (i === safeCur ? updated : t));
    return {
      state: { ...state, draft: { ...draft, tasks: nextTasks } },
      intent: null,
    };
  }

  if (raw === '+' || raw === '-') {
    const curWave = Math.max(1, Number(selected?.wave) || 1);
    const nextWave = raw === '+' ? curWave + 1 : Math.max(1, curWave - 1);
    const nextTasks = tasks.map((t, i) => (i === safeCur ? { ...t, wave: nextWave } : t));
    return {
      state: { ...state, draft: { ...draft, tasks: nextTasks } },
      intent: null,
    };
  }

  return { state, intent: null };
}

function statusStyle(status) {
  const s = String(status ?? '').toLowerCase();
  if (s === 'running' || s === 'working') return ANSI.green;
  if (s === 'done' || s === 'completed' || s === 'merged') return ANSI.green;
  if (s === 'failed' || s === 'error') return ANSI.red;
  if (s === 'blocked' || s === 'paused' || s === 'waiting') return ANSI.yellow;
  return ANSI.dim;
}

function riskBadge(tier) {
  if (!tier) return `${ANSI.dim}none${ANSI.reset}`;
  const s = String(tier).toLowerCase();
  if (s === 'critical' || s === 'high') return `${ANSI.bold}${ANSI.red}${tier}${ANSI.reset}`;
  if (s === 'medium' || s === 'moderate') return `${ANSI.yellow}${tier}${ANSI.reset}`;
  if (s === 'low') return `${ANSI.green}${tier}${ANSI.reset}`;
  return `${ANSI.cyan}${tier}${ANSI.reset}`;
}

function formatReviewVerdict(batch, summary) {
  const review = summary?.latestReview ?? summary?.latest_review ?? summary?.review ?? batch?.latestReview ?? batch?.latest_review ?? batch?.review;
  const rawVerdict =
    (typeof review === 'string' ? review : review?.verdict ?? review?.status) ??
    summary?.reviewVerdict ??
    summary?.verdict ??
    batch?.reviewVerdict ??
    batch?.review_verdict ??
    null;
  if (!rawVerdict) return `${ANSI.dim}none${ANSI.reset}`;
  const v = String(rawVerdict).toLowerCase();
  let color = ANSI.cyan;
  if (v === 'approve' || v === 'approved' || v === 'pass' || v === 'passed' || v === 'clean') {
    color = ANSI.green;
  } else if (v === 'warn' || v === 'warnings' || v === 'concerns' || v === 'needs_fix') {
    color = ANSI.yellow;
  } else if (v === 'reject' || v === 'rejected' || v === 'fail' || v === 'failed' || v === 'changes_requested' || v === 'block') {
    color = ANSI.red;
  }
  const detail = typeof review === 'object' && review?.summary ? ` ${ANSI.dim}(${oneLine(review.summary, 40)})${ANSI.reset}` : '';
  return `${color}${rawVerdict}${ANSI.reset}${detail}`;
}

function formatWaveProgress(batch, summary, tasks) {
  const waveObj = summary?.waves ?? summary?.waveProgress ?? summary?.wave_progress;
  const currentWave =
    (waveObj && !Array.isArray(waveObj) ? waveObj.current : null) ??
    summary?.currentWave ??
    summary?.current_wave ??
    batch?.currentWave ??
    batch?.current_wave ??
    batch?.wave ??
    1;
  const computedMaxWave = tasks.reduce((m, t) => Math.max(m, Number(t?.wave) || 1), 1);
  const totalWaves =
    (waveObj && !Array.isArray(waveObj) ? waveObj.total : Array.isArray(waveObj) ? waveObj.length : null) ??
    summary?.totalWaves ??
    summary?.total_waves ??
    batch?.totalWaves ??
    batch?.total_waves ??
    computedMaxWave;

  const counts = summary?.counts ?? summary?.statusCounts ?? {};
  const total = counts.total ?? tasks.length;
  const done = counts.done ?? counts.completed ?? tasks.filter((t) => ['done', 'completed', 'merged'].includes(String(t?.status ?? '').toLowerCase())).length;
  const running = counts.running ?? counts.working ?? tasks.filter((t) => ['running', 'working'].includes(String(t?.status ?? '').toLowerCase())).length;
  const failed = counts.failed ?? counts.error ?? tasks.filter((t) => ['failed', 'error'].includes(String(t?.status ?? '').toLowerCase())).length;

  const parts = [`${ANSI.cyan}Wave ${currentWave}/${Math.max(1, totalWaves)}${ANSI.reset}`];
  parts.push(`${done}/${total} done`);
  if (running > 0) parts.push(`${ANSI.green}${running} running${ANSI.reset}`);
  if (failed > 0) parts.push(`${ANSI.red}${failed} failed${ANSI.reset}`);
  return parts.join(` ${ANSI.dim}·${ANSI.reset} `);
}

function taskBullet(status, frame) {
  const s = String(status ?? '').toLowerCase();
  if (s === 'running' || s === 'working') return `${ANSI.green}${spinnerChar(frame)}${ANSI.reset}`;
  if (s === 'done' || s === 'completed' || s === 'merged') return `${ANSI.green}✓${ANSI.reset}`;
  if (s === 'failed' || s === 'error') return `${ANSI.red}✗${ANSI.reset}`;
  if (s === 'cancelled' || s === 'skipped') return `${ANSI.dim}–${ANSI.reset}`;
  return `${ANSI.dim}○${ANSI.reset}`;
}

/**
 * Pure renderer for the Batch Detail sub-view:
 * shows wave progress, risk tier, latest review verdict, task status/errors, and keybinding hints.
 */
export function renderBatchView({
  batch = null,
  summary = null,
  cursor = 0,
  height = null,
  width = null,
  statusMessage = '',
  frame = 0,
} = {}) {
  if (!batch) return `${ANSI.dim}(no batch selected)${ANSI.reset}`;

  const tasks = Array.isArray(batch.tasks) ? batch.tasks : Array.isArray(summary?.tasks) ? summary.tasks : [];
  const goalId = batch.goalId ?? batch.goal_id ?? null;
  const goalTag = goalId != null ? ` ${ANSI.dim}(Goal #${goalId})${ANSI.reset}` : '';
  const status = batch.status ?? summary?.status ?? 'pending';
  const title = batch.title || batch.shortTitle || batch.goalTitle || '';

  const riskTier =
    summary?.riskTier ??
    summary?.risk_tier ??
    summary?.risk ??
    summary?.preflight?.riskTier ??
    summary?.preflight?.risk ??
    batch.riskTier ??
    batch.risk_tier ??
    batch.risk ??
    null;

  const header = [
    `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.magenta}Batch #${batch.id}${ANSI.reset} [${statusStyle(status)}${status}${ANSI.reset}]${goalTag}`,
  ];
  if (title) header.push(`  ${ANSI.bold}${oneLine(title, 100)}${ANSI.reset}`);
  header.push(`  ${formatWaveProgress(batch, summary, tasks)}`);
  header.push(`  ${ANSI.dim}Risk:${ANSI.reset} ${riskBadge(riskTier)} ${ANSI.dim}· Review:${ANSI.reset} ${formatReviewVerdict(batch, summary)}`);

  const tasksHeader = ['', `${ANSI.bold}${ANSI.cyan}Tasks (${tasks.length})${ANSI.reset}`];
  const footerLines = statusMessage ? 3 : 2;
  const overhead = header.length + tasksHeader.length + footerLines;

  let body;
  if (tasks.length === 0) {
    body = [`  ${ANSI.dim}(no tasks in this batch)${ANSI.reset}`];
  } else {
    const safeCursor = Math.max(0, Math.min(tasks.length - 1, cursor));
    const maxTitle = width ? Math.max(20, width - 26) : 76;
    const maxErr = width ? Math.max(20, width - 8) : 90;
    const allLines = [];
    const taskLineIndex = new Array(tasks.length);

    for (let i = 0; i < tasks.length; i += 1) {
      const t = tasks[i];
      taskLineIndex[i] = allLines.length;
      const selected = i === safeCursor;
      const marker = selected ? '>' : ' ';
      const tStatus = t?.status ?? 'pending';
      const bullet = taskBullet(tStatus, frame);
      const wave = Math.max(1, Number(t?.wave) || 1);
      const idTag = t?.id != null ? `${ANSI.dim}#${t.id}${ANSI.reset} ` : '';
      const label = oneLine(taskTitle(t), maxTitle);
      const meta = `${ANSI.dim}(${tStatus})${ANSI.reset}`;
      const text = `  ${marker} ${bullet} ${ANSI.cyan}W${wave}${ANSI.reset} ${idTag}${label} ${meta}`;
      allLines.push(selected ? `${ANSI.reverse}${text}${ANSI.reset}` : text);

      const err = t?.error ?? t?.errorMessage ?? t?.lastError;
      if (err) {
        allLines.push(`    ${ANSI.red}↳ ${oneLine(err, maxErr)}${ANSI.reset}`);
      }
    }

    const maxBody = height ? Math.max(3, height - overhead) : null;
    body = windowLines(allLines, taskLineIndex[safeCursor] ?? 0, maxBody);
  }

  const lines = [...header, ...tasksHeader, ...body, ''];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  lines.push(
    `${ANSI.dim}↑/↓ move · M merge · x cancel · R resolve · r review · F fix · v transcript · Esc back${ANSI.reset}`,
  );
  return lines.join('\n');
}

/**
 * Pure key handler for the Batch Detail sub-view.
 * Returns `{ state, intent }` where `intent` describes batch or task actions.
 */
export function batchViewKey(state = {}, key) {
  const batch = state?.batch ?? null;
  const tasks = Array.isArray(batch?.tasks)
    ? batch.tasks
    : Array.isArray(state?.summary?.tasks)
      ? state.summary.tasks
      : [];
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const raw = normalizeKey(key);
  const name = raw.toLowerCase();

  if (name === 'escape') {
    return { state, intent: { type: 'back' } };
  }

  if (batch) {
    if (raw === 'M') return { state, intent: { type: 'mergeBatch', batch } };
    if (raw === 'x') return { state, intent: { type: 'cancelBatch', batch } };
    if (raw === 'R') return { state, intent: { type: 'resolveBatch', batch } };
    if (raw === 'r') return { state, intent: { type: 'reviewBatch', batch } };
    if (raw === 'F') return { state, intent: { type: 'fixBatch', batch } };
  }

  if (name === 'up' || name === 'k') {
    if (tasks.length === 0) return { state, intent: null };
    const next = cur <= 0 || cur >= tasks.length ? tasks.length - 1 : cur - 1;
    return { state: { ...state, cursor: next }, intent: null };
  }
  if (name === 'down' || name === 'j') {
    if (tasks.length === 0) return { state, intent: null };
    const next = cur < 0 || cur >= tasks.length - 1 ? 0 : cur + 1;
    return { state: { ...state, cursor: next }, intent: null };
  }

  const selected = cur >= 0 && cur < tasks.length ? tasks[cur] : null;
  if (!selected) return { state, intent: null };

  if (raw === 'v') {
    return {
      state,
      intent: {
        type: 'viewTaskTranscript',
        batch,
        task: selected,
        sessionId: selected.sessionId ?? selected.session_id ?? null,
      },
    };
  }

  return { state, intent: null };
}
