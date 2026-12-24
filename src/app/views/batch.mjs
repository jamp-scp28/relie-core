import { listEngineIds } from '../../domain/engines.mjs';
import { ENGINES } from '../compose.mjs';
import { applyRunOptions } from '../../domain/batches.mjs';
import { isEscapeKey } from '../input.mjs';
import { spinnerChar } from './sessions.mjs';
import { fitRow, highlightRow } from './style.mjs';
import { renderInline } from '../markdown.mjs';
import { wrap } from '../term/width.mjs';

const DEFAULT_MODEL = Object.freeze({ id: '', label: 'Default (CLI)' });

/** Model choices for an engine: "Default (CLI)" first, then the API's list (`models` = { claude: [{id,label}], ... }). */
export function batchModelChoices(models, engine) {
  const list = Array.isArray(models?.[engine]) ? models[engine] : [];
  return [DEFAULT_MODEL, ...list.filter((m) => m && m.id)];
}

/** The draft's agent (engine): its own pick, else the first task's engine, else claude. */
export function draftEngine(draft) {
  const own = draft?.engine;
  const valid = listEngineIds(draft?.models);
  if (valid.includes(own)) return own;
  const fromTask = (draft?.tasks ?? []).find((t) => valid.includes(t?.engine))?.engine;
  return fromTask ?? ENGINES[0];
}

/** What happens when the batch finishes, in words. */
export function autonomyLabel(autonomy, finish = 'merge') {
  const land = finish === 'pr' ? 'push + open a PR' : 'merge';
  return autonomy === 'auto'
    ? `auto: resolve conflicts and ${land} without stopping`
    : `manual: stop for review before ${land}`;
}

function draftModelLabel(draft) {
  const id = draft?.model ?? '';
  if (!id) return DEFAULT_MODEL.label;
  return batchModelChoices(draft?.models, draftEngine(draft)).find((m) => m.id === id)?.label ?? id;
}

/** The POST /batches body for a draft: active tasks only, each run with the draft's agent and model. */
export function batchLaunchRequest(draft) {
  const activeTasks = (draft?.tasks ?? []).filter((t) => !isTaskSkipped(t));
  const tasks = applyRunOptions(activeTasks, { engine: draftEngine(draft), model: draft?.model ?? '' });
  const proposalIdsToConsume = activeTasks
    .map((t) => t.proposalId)
    .filter((id) => id != null);
  return {
    goalId: draft?.goalId ?? null,
    sourceSessionId: draft?.sourceSessionId ?? null,
    title: draft?.title ?? '',
    ...(String(draft?.repoRoot ?? '').trim() ? { repoRoot: String(draft.repoRoot).trim() } : {}),
    ...(String(draft?.repo ?? '').trim() ? { repo: String(draft.repo).trim() } : {}),
    maxConcurrency: Math.max(1, Number(draft?.concurrency ?? draft?.maxConcurrency) || 3),
    autonomy: draft?.autonomy === 'auto' ? 'auto' : 'manual',
    ...(draft?.finish === 'pr' || draft?.finish === 'stack' ? { finish: draft.finish } : {}),
    ...(Array.isArray(draft?.layers) && draft.layers.length > 0 ? { layers: draft.layers } : {}),
    ...(draft?.budget ? { budget: draft.budget } : {}),
    ...(String(draft?.expectedResult ?? '').trim() ? { expectedResult: String(draft.expectedResult).trim() } : {}),
    ...(proposalIdsToConsume.length > 0 ? { proposalIdsToConsume } : {}),
    tasks: tasks.map((t) => ({
      ...(t.proposalId != null ? { proposalId: t.proposalId } : {}),
      ...(t.verification ? { verification: t.verification } : {}),
      title: t.title,
      prompt: t.prompt,
      wave: Math.max(1, Number(t.wave) || 1),
      ...(t.engine ? { engine: t.engine } : {}),
      ...(t.model ? { model: t.model } : {}),
      ...(Array.isArray(t.ownedFiles) && t.ownedFiles.length > 0 ? { ownedFiles: t.ownedFiles } : {}),
      ...(String(t.expectedOutcome ?? '').trim() ? { expectedOutcome: String(t.expectedOutcome).trim() } : {}),
    })),
  };
}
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
  '\x1b[5~': 'pageup',
  '\x1b[6~': 'pagedown',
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

/** Wraps Markdown-ish text to `width`, bullets as `•` with hanging indent, every line prefixed by `indent`. */
export function wrapText(text, width, indent = '  ') {
  const w = Math.max(20, (width || 100) - indent.length - 3);
  const out = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const bullet = /^([-*•]|\d+[.)])\s+/.exec(line);
    const body = renderInline(bullet ? line.slice(bullet[0].length) : line);
    const lead = bullet ? '• ' : '';
    const pad = ' '.repeat(lead.length);
    wrap(body, w - lead.length).forEach((part, i) => out.push(`${indent}${i === 0 ? lead : pad}${part}${ANSI.reset}`));
  }
  return out;
}

/** Keeps the first `max` lines of a block, replacing the rest with a dim "… N more" line. */
export function capLines(lines, max, hint = '') {
  if (!Number.isFinite(max) || lines.length <= max) return lines;
  if (max <= 0) return [];
  if (max === 1) return [lines[0]];
  const keep = max - 1;
  return [...lines.slice(0, keep), `${ANSI.dim}    … ${lines.length - keep} more line(s)${hint}${ANSI.reset}`];
}

/**
 * Distributes `available` rows among `tasks`, `expected`, `review`, and `detail` so every
 * non-empty section gets a readable share by default without starving expected result or task details.
 */
export function allocateDetailBudget({
  available,
  taskCount = 0,
  expectedCount = 0,
  reviewCount = 0,
  detailCount = 0,
  expandedTask = false,
}) {
  const room = Math.max(1, Number(available) || 1);
  const desired = {
    tasks: Math.max(1, taskCount),
    expected: Math.max(0, expectedCount),
    review: Math.max(0, reviewCount),
    detail: Math.max(0, detailCount),
  };

  const totalDesired = desired.tasks + desired.expected + desired.review + desired.detail;
  if (totalDesired <= room) {
    return { ...desired, spacer: totalDesired + 1 <= room ? 1 : 0 };
  }

  const alloc = { tasks: 0, expected: 0, review: 0, detail: 0 };
  let left = room;
  const give = (key, target) => {
    const add = Math.max(0, Math.min(left, target - alloc[key], desired[key] - alloc[key]));
    alloc[key] += add;
    left -= add;
  };

  give('tasks', 1);
  give('expected', 1);
  give('review', 1);
  give('detail', 1);

  give('tasks', 2);
  give('review', 2);
  give('expected', 2);
  give('detail', 2);

  const order = expandedTask
    ? ['detail', 'tasks', 'review', 'expected']
    : ['detail', 'expected', 'review', 'tasks'];
  if (expandedTask) {
    give('detail', desired.detail);
  }
  while (left > 0) {
    let progressed = false;
    for (const key of order) {
      if (left <= 0) break;
      if (alloc[key] < desired[key]) {
        alloc[key] += 1;
        left -= 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return { ...alloc, spacer: 0 };
}

function expectedResultOf(obj) {
  return String(obj?.expectedResult ?? obj?.expected_result ?? '').trim();
}

/** The "Expected result" block: what the batch is for, as planned in the source session. */
function expectedBlock(obj, width) {
  const text = expectedResultOf(obj);
  if (!text) return [];
  return [`${ANSI.bold}${ANSI.cyan}Expected result${ANSI.reset}`, ...wrapText(text, width)];
}

function taskFiles(task) {
  const files = task?.ownedFiles ?? task?.owned_files;
  return Array.isArray(files) ? files.filter(Boolean) : [];
}

/** Detail lines for the selected task: planned outcome, owned files, verification, then its prompt. */
export function taskDetailBlock(task, width, { withPrompt = true } = {}) {
  if (!task) return [];
  const lines = [];
  const label = (name, text) => {
    const body = wrapText(text, width, '            ');
    if (body.length === 0) return;
    body[0] = `  ${ANSI.cyan}${name.padEnd(9)}${ANSI.reset} ${body[0].trimStart()}`;
    lines.push(...body);
  };
  const outcome = String(task.expectedOutcome ?? task.expected_outcome ?? '').trim();
  if (outcome) label('Outcome:', outcome);
  const files = taskFiles(task);
  if (files.length > 0) label('Files:', files.map((f) => `\`${f}\``).join(', '));
  const verify = String(task.verification ?? '').trim();
  if (verify) label('Verify:', verify);
  if (withPrompt) {
    const prompt = String(task.prompt ?? task.instruction ?? '').trim();
    if (prompt && oneLine(prompt, 10_000) !== oneLine(taskTitle(task), 10_000)) label('Prompt:', prompt);
  }
  return lines;
}

/** Fits the context blocks into `room` lines, trimming the task detail first, then the expected result. */
function fitContext(expected, detail, room) {
  let e = expected;
  let d = detail;
  if (e.length + d.length <= room) return { expected: e, detail: d };
  const dRoom = Math.max(d.length > 0 ? 2 : 0, room - e.length);
  d = capLines(d, dRoom);
  if (e.length + d.length > room) e = capLines(e, Math.max(e.length > 0 ? 2 : 0, room - d.length));
  return { expected: e, detail: d };
}

/**
 * The Expected result block (shown under the header) and the selected task's detail block (shown
 * under the task list), sized so the task list keeps at least a few rows. `expanded` (the `i` key)
 * lifts the per-block caps; the height budget still applies.
 */
function contextBlocks({ expected, task, width, height, fixed, expanded, taskHeading = '' }) {
  const detailBody = taskDetailBlock(task, width);
  // The detail view always names the selected task and its session; the draft only when there's a plan.
  const detail = detailBody.length > 0 || (task && taskHeading)
    ? ['', taskHeading || `${ANSI.bold}${ANSI.cyan}Selected task${ANSI.reset}`, ...detailBody]
    : [];
  let e = expected.length > 0 ? ['', ...expected] : [];
  let d = detail;
  if (!expanded) {
    e = capLines(e, 8, ' · i expands');
    d = capLines(d, 7, ' · i expands');
  }
  if (!height) return { expected: e, detail: d };
  const room = Math.max(0, height - fixed - 4);
  return fitContext(e, d, room);
}

export function draftInspectLines({ draft, cursor = 0, width = null } = {}) {
  if (!draft) return [];
  const tasks = Array.isArray(draft.tasks) ? draft.tasks : [];
  const lines = [...expectedBlock(draft, width)];
  if (lines.length === 0) {
    lines.push(`${ANSI.dim}No expected result recorded for this draft.${ANSI.reset}`);
  }
  const safeCursor = tasks.length === 0 ? -1 : Math.max(0, Math.min(tasks.length - 1, cursor));
  for (let i = 0; i < tasks.length; i += 1) {
    const t = tasks[i];
    const skipped = isTaskSkipped(t);
    const stateTag = skipped ? `${ANSI.dim}[skip]${ANSI.reset}` : `${ANSI.green}[run]${ANSI.reset}`;
    const wave = Math.max(1, Number(t?.wave) || 1);
    const marker = i === safeCursor ? '>' : ' ';
    const repoTag = t?.repo ? ` ${ANSI.dim}(${t.repo})${ANSI.reset}` : '';
    const maxTitle = width ? Math.max(20, width - 20) : 80;
    const title = `${marker} ${stateTag} ${ANSI.cyan}W${wave}${ANSI.reset} ${ANSI.bold}${oneLine(taskTitle(t), maxTitle)}${ANSI.reset}${repoTag}`;
    lines.push('', fitRow(title, width));
    const detail = taskDetailBlock(t, width, { withPrompt: true });
    if (detail.length > 0) lines.push(...detail);
    else lines.push(`  ${ANSI.dim}(no additional task details)${ANSI.reset}`);
  }
  return lines;
}

/**
 * Pure renderer for the Batch Draft sub-view:
 * shows planned waves, task skip state, concurrency setting, and keybinding hints.
 * `chrome: false` leaves out the app title and the key hints (the caller draws its own).
 */
export function renderBatchDraft({
  draft = null,
  cursor = 0,
  height = null,
  width = null,
  statusMessage = '',
  expanded = false,
  scroll = 0,
  chrome = true,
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

  const header = chrome
    ? [`${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.magenta}Batch Draft${ANSI.reset}${goalTag}`]
    : [];
  if (title) header.push(`  ${ANSI.bold}${oneLine(title, 100)}${ANSI.reset}`);
  header.push(
    `  ${ANSI.cyan}concurrency:${ANSI.reset} ${concurrency} ${ANSI.dim}· ${activeCount} active · ${skippedCount} skipped · ${maxWave} wave(s)${ANSI.reset}`,
    `  ${ANSI.cyan}agent:${ANSI.reset} ${draftEngine(draft)} ${ANSI.dim}·${ANSI.reset} ${ANSI.cyan}model:${ANSI.reset} ${draftModelLabel(draft)}`,
    `  ${ANSI.cyan}finish:${ANSI.reset} ${autonomyLabel(draft?.autonomy, draft?.finish)}`,
  );

  const footerLines = statusMessage ? 3 : 2;
  const draftCursor = tasks.length === 0 ? -1 : Math.max(0, Math.min(tasks.length - 1, cursor));

  if (expanded) {
    const allInspect = draftInspectLines({ draft, cursor: draftCursor, width });
    const maxBody = height ? Math.max(3, height - header.length - footerLines) : allInspect.length;
    const maxScroll = Math.max(0, allInspect.length - maxBody);
    const clampedScroll = Math.max(0, Math.min(Number(scroll) || 0, maxScroll));
    const visible = height ? allInspect.slice(clampedScroll, clampedScroll + maxBody) : allInspect;
    const startLine = allInspect.length === 0 ? 0 : clampedScroll + 1;
    const endLine = allInspect.length === 0 ? 0 : Math.min(allInspect.length, clampedScroll + visible.length);
    const lines = [...header, '', ...visible];
    if (!chrome) return lines.join('\n');
    lines.push('');
    if (statusMessage) lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
    lines.push(
      `${ANSI.dim}j/k PgUp/PgDn: scroll · i/Esc: back · lines ${startLine}-${endLine}/${allInspect.length}${ANSI.reset}`,
    );
    return lines.join('\n');
  }

  const tasksHeader = ['', `${ANSI.bold}${ANSI.cyan}Planned tasks (${tasks.length})${ANSI.reset}`];
  const ctx = contextBlocks({
    expected: expectedBlock(draft, width),
    task: tasks[draftCursor] ?? null,
    width,
    height,
    fixed: header.length + tasksHeader.length + footerLines,
    expanded: false,
  });
  header.push(...ctx.expected);
  const overhead = header.length + tasksHeader.length + footerLines + ctx.detail.length;

  let body;
  if (tasks.length === 0) {
    body = [`  ${ANSI.dim}(no tasks in draft)${ANSI.reset}`];
  } else {
    const safeCursor = draftCursor;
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
      return selected ? highlightRow(text, width) : fitRow(text, width);
    });
    const maxBody = height ? Math.max(3, height - overhead) : null;
    body = windowLines(allLines, safeCursor, maxBody);
  }

  const lines = [...header, ...tasksHeader, ...body, ...ctx.detail, ''];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  if (!chrome) return lines.join('\n');
  lines.push(
    `${ANSI.dim}↑/↓ move · Space skip · +/- wave · [/] concurrency · e agent · m/M model · a auto/manual · p merge/PR · i details · Enter launch · Esc cancel${ANSI.reset}`,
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
    if (state?.expanded) {
      return { state: { ...state, expanded: false, scroll: 0 }, intent: null };
    }
    return { state, intent: { type: 'cancel' } };
  }
  if (name === 'return' || name === 'enter') {
    if (!draft) return { state, intent: null };
    return { state, intent: { type: 'launchBatch', draft } };
  }
  if (!draft) return { state, intent: null };

  if (raw === 'i') {
    return { state: { ...state, expanded: !state?.expanded, scroll: 0 }, intent: null };
  }

  if (state?.expanded) {
    const curScroll = Math.max(0, Number(state?.scroll) || 0);
    const page = Math.max(1, Number(state?.pageSize) || 10);
    const maxScroll = Number.isFinite(state?.maxScroll) ? Math.max(0, state.maxScroll) : Infinity;
    if (name === 'down' || name === 'j') {
      return { state: { ...state, scroll: Math.min(maxScroll, curScroll + 1) }, intent: null };
    }
    if (name === 'up' || name === 'k') {
      return { state: { ...state, scroll: Math.max(0, curScroll - 1) }, intent: null };
    }
    if (name === 'pagedown') {
      return { state: { ...state, scroll: Math.min(maxScroll, curScroll + page) }, intent: null };
    }
    if (name === 'pageup') {
      return { state: { ...state, scroll: Math.max(0, curScroll - page) }, intent: null };
    }
    return { state, intent: null };
  }

  if (raw === '[' || raw === ']') {
    const curConc = Math.max(1, Number(draft.concurrency) || 1);
    const nextConc = raw === ']' ? curConc + 1 : Math.max(1, curConc - 1);
    return {
      state: { ...state, draft: { ...draft, concurrency: nextConc } },
      intent: null,
    };
  }

  if (raw === 'a') {
    const autonomy = draft.autonomy === 'auto' ? 'manual' : 'auto';
    return { state: { ...state, draft: { ...draft, autonomy } }, intent: null };
  }

  if (raw === 'p') {
    const finish = draft.finish === 'pr' ? 'merge' : 'pr';
    return { state: { ...state, draft: { ...draft, finish } }, intent: null };
  }

  if (raw === 'e') {
    const engines = listEngineIds(draft?.models);
    const engine = engines[(engines.indexOf(draftEngine(draft)) + 1) % engines.length];
    return { state: { ...state, draft: { ...draft, engine, model: '' } }, intent: null };
  }
  if (raw === 'm' || raw === 'M') {
    const choices = batchModelChoices(draft.models, draftEngine(draft));
    const at = Math.max(0, choices.findIndex((m) => m.id === (draft.model ?? '')));
    const next = choices[(at + (raw === 'M' ? -1 : 1) + choices.length) % choices.length];
    return { state: { ...state, draft: { ...draft, model: next.id } }, intent: null };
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
  if (s === 'done' || s === 'completed' || s === 'merged' || s === 'pr_open') return ANSI.green;
  if (s === 'failed' || s === 'error' || s === 'conflict') return ANSI.red;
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

function shortRepo(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** `relie-core · relie/batch-49 → main · 3 at a time` — where the batch's work lands. */
function branchLine(batch) {
  const parts = [];
  const repo = shortRepo(batch?.repoRoot ?? batch?.repo_root);
  if (repo) parts.push(repo);
  const integ = String(batch?.integrationBranch ?? batch?.integration_branch ?? '').trim();
  const base = String(batch?.baseBranch ?? batch?.base_branch ?? '').trim();
  if (integ || base) parts.push(`${integ || '(no worktree)'} → ${base || 'main'}`);
  const conc = Number(batch?.maxConcurrency ?? batch?.max_concurrency);
  if (conc > 0) parts.push(`${conc} at a time`);
  const pr = batch?.finish === 'pr';
  if (pr) parts.push(batch?.prUrl ? `PR: ${batch.prUrl}` : 'lands as a PR');
  if (batch?.autonomy === 'auto') parts.push(pr ? 'auto: resolves & opens the PR itself' : 'auto: resolves & merges itself');
  return parts.join(' · ');
}

/** One-line preflight summary: changed files, +/- lines, verify result. */
export function preflightLine(pf) {
  if (!pf || typeof pf !== 'object') return '';
  const files = Array.isArray(pf.changedFiles ?? pf.changed_files) ? (pf.changedFiles ?? pf.changed_files).length : null;
  const parts = [];
  if (files != null) parts.push(`${files} file(s)`);
  const ins = pf.insertions;
  const del = pf.deletions;
  if (ins != null || del != null) parts.push(`${ANSI.green}+${ins ?? 0}${ANSI.reset} ${ANSI.red}-${del ?? 0}${ANSI.reset}`);
  const passed = pf.verifyPassed ?? pf.verify_passed;
  if (passed === true) parts.push(`${ANSI.green}verify ✓${ANSI.reset}`);
  else if (passed === false) parts.push(`${ANSI.red}verify ✗${ANSI.reset}`);
  if (parts.length === 0) return '';
  return `${ANSI.dim}Preflight:${ANSI.reset} ${parts.join(` ${ANSI.dim}·${ANSI.reset} `)}`;
}

function taskBullet(status, frame) {
  const s = String(status ?? '').toLowerCase();
  if (s === 'running' || s === 'working') return `${ANSI.green}${spinnerChar(frame)}${ANSI.reset}`;
  if (s === 'done' || s === 'completed' || s === 'merged' || s === 'pr_open') return `${ANSI.green}✓${ANSI.reset}`;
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
  expanded = false,
  relaunchEngine = '',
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
  const where = branchLine(batch);
  if (where) header.push(fitRow(`  ${ANSI.dim}${where}${ANSI.reset}`, width));
  const pf = preflightLine(batch.preflight ?? summary?.preflight);
  if (pf) header.push(fitRow(`  ${pf}`, width));

  const tasksHeader = ['', `${ANSI.bold}${ANSI.cyan}Tasks (${tasks.length})${ANSI.reset}`];
  const footerLines = statusMessage ? 3 : 2;
  const detailCursor = tasks.length === 0 ? -1 : Math.max(0, Math.min(tasks.length - 1, cursor));
  const selectedTask = tasks[detailCursor] ?? null;
  const sessionId = selectedTask?.sessionId ?? selectedTask?.session_id ?? '';
  const ctx = contextBlocks({
    expected: expectedBlock(batch, width),
    task: selectedTask,
    width,
    height,
    fixed: header.length + tasksHeader.length + footerLines,
    expanded: Boolean(expanded),
    taskHeading: selectedTask
      ? `${ANSI.bold}${ANSI.cyan}Task${selectedTask.id != null ? ` #${selectedTask.id}` : ''}${ANSI.reset}${sessionId ? ` ${ANSI.dim}· ${sessionId}${ANSI.reset}` : ''}`
      : '',
  });
  header.push(...ctx.expected);
  const overhead = header.length + tasksHeader.length + footerLines + ctx.detail.length;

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
      allLines.push(selected ? highlightRow(text, width) : fitRow(text, width));

      const err = t?.error ?? t?.errorMessage ?? t?.lastError;
      if (err) {
        allLines.push(`    ${ANSI.red}↳ ${oneLine(err, maxErr)}${ANSI.reset}`);
      }
    }

    const maxBody = height ? Math.max(3, height - overhead) : null;
    body = windowLines(allLines, taskLineIndex[safeCursor] ?? 0, maxBody);
  }

  const lines = [...header, ...tasksHeader, ...body, ...ctx.detail, ''];
  if (statusMessage) {
    lines.push(`${ANSI.yellow}${statusMessage}${ANSI.reset}`);
  }
  const relaunchOn = relaunchEngine ? ` on ${relaunchEngine}` : '';
  lines.push(
    `${ANSI.dim}↑/↓ move · M merge · P push + PR · x cancel · T retry failed${relaunchOn} · R resolve${relaunchOn} · E engine: ${relaunchEngine || 'same'} · r review · F fix · v transcript · i details · Esc back${ANSI.reset}`,
  );
  return lines.join('\n');
}

/**
 * Pure key handler for the Batch Detail sub-view.
 * Returns `{ state, intent }` where `intent` describes batch or task actions.
 */
/** Engines `E` cycles through in the Batch Detail view ('' = each task's own engine). */
export const RELAUNCH_ENGINES = Object.freeze(['', 'claude', 'agy', 'codex', 'deepseek']);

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

  if (raw === 'i') {
    return { state: { ...state, expanded: !state?.expanded }, intent: null };
  }

  if (batch) {
    if (raw === 'M') return { state, intent: { type: 'mergeBatch', batch } };
    if (raw === 'P') return { state, intent: { type: 'prBatch', batch } };
    if (raw === 'x') return { state, intent: { type: 'cancelBatch', batch } };
    const engine = typeof state?.relaunchEngine === 'string' ? state.relaunchEngine : '';
    if (raw === 'E') {
      // Cycles the engine that T (retry), R (resolve) and F (fix) relaunch on; '' keeps each task's own.
      const at = RELAUNCH_ENGINES.indexOf(engine);
      return { state: { ...state, relaunchEngine: RELAUNCH_ENGINES[(at + 1) % RELAUNCH_ENGINES.length] }, intent: null };
    }
    if (raw === 'T') return { state, intent: { type: 'retryBatch', batch, engine } };
    if (raw === 'R') return { state, intent: { type: 'resolveBatch', batch, engine } };
    if (raw === 'r') return { state, intent: { type: 'reviewBatch', batch } };
    if (raw === 'F') return { state, intent: { type: 'fixBatch', batch, engine } };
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
