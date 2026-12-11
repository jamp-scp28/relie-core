import { basename } from 'node:path';
import readline from 'node:readline';
import { getDataVersion } from '../infra/db/mod.mjs';
import { listGoals } from '../infra/db/goals.mjs';
import { listProjects } from '../infra/db/projects.mjs';
import { getSession, getTurns, getTurnsAfter, listSessions } from '../infra/db/sessions.mjs';
import { connectApi } from '../infra/standalone-api.mjs';
import { buildSources, decodeExtendedKey, emptyInput, inputKey, RESET_KEY_MODES, renderInputLines, renderSuggestions, suggestions } from './input.mjs';
import { buildPaletteItems, paletteKey, paletteState, renderPalette } from './palette.mjs';
import { activeGoals } from './views/goals.mjs';
import {
  createPasteCollector,
  DISABLE_BRACKETED_PASTE,
  ENABLE_BRACKETED_PASTE,
  handleClipboardPaste,
  handlePastedText,
  isPasteShortcut,
} from './paste.mjs';
import { approvalsKey, renderApprovalsView, triageBadge } from './views/approvals.mjs';
import { createPreviewCache, renderFilePreview } from './views/file-preview.mjs';
import { linkPickerKey, linkPickerState, renderLinkPicker } from './views/link-picker.mjs';
import { createHistoryStore, defaultHistoryPath, historyPicker, historyPickerKey, renderHistoryPicker } from './history.mjs';
import { buildTranscriptLines, createTranscriptCache, isReplyRole } from './views/transcript.mjs';
import { blockViewKey, blockViewState, renderBlockView } from './views/blocks.mjs';
import { extractLinks, osc52Copy, resolveFileLink } from './links.mjs';
import { createScreen } from './term/screen.mjs';
import { truncate } from './term/width.mjs';

/**
 * A chat window for one Relie session: the live transcript plus a prompt line that sends
 * messages, session controls (`/stop`, `/close`, `/queue`, `/goal <id>`), and pending
 * approval/question responses through the running Relie server.
 */

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

export const BUILTIN_COMMANDS = [
  { name: 'stop', description: 'Stop the current running turn.' },
  { name: 'close', description: 'Close and archive this session.' },
  { name: 'queue', description: 'Queue a prompt, list, or remove queued prompts (/queue [<prompt> | rm <index>]).' },
  { name: 'goal', description: 'Link or unlink a goal (/goal <id> | none).' },
  { name: 'approvals', description: 'Review pending approvals or questions.' },
  { name: 'remember', description: 'Save a memory (/remember [--project <p>] [--repo <r>] [--kind <k>] <key>: <content> | <text>).' },
];

function clip(text, width) {
  const s = String(text ?? '');
  if (s.length <= width) return s;
  return `${s.slice(0, Math.max(0, width - 1))}\u2026`;
}

function queueItemLabel(item) {
  if (typeof item === 'string') return item;
  return item?.prompt ?? item?.text ?? item?.message ?? JSON.stringify(item);
}

function parseRememberArgs(rest) {
  if (!rest) return { type: 'remember-usage' };
  let s = rest;
  let project = null;
  let repo = null;
  let kind = null;
  let hasFlag = false;

  while (s.startsWith('--')) {
    const flagMatch =
      /^--(project|repo|kind)(?:=(?:"([^"]*)"|'([^']*)'|(\S+))|\s+(?:"([^"]*)"|'([^']*)'|(\S+)))?(?:\s+([\s\S]*))?$/i.exec(
        s,
      );
    if (!flagMatch) break;
    hasFlag = true;
    const flag = flagMatch[1].toLowerCase();
    const val = flagMatch[2] ?? flagMatch[3] ?? flagMatch[4] ?? flagMatch[5] ?? flagMatch[6] ?? flagMatch[7];
    if (val === undefined || val === '') return { type: 'remember-usage' };
    if (flag === 'project') project = val;
    else if (flag === 'repo') repo = val;
    else if (flag === 'kind') kind = val;
    s = (flagMatch[8] ?? '').trim();
  }

  const kvMatch = /^([^\s:]+):\s+([\s\S]+)$/.exec(s);
  if (kvMatch) {
    const content = kvMatch[2].trim();
    if (content) {
      return { type: 'remember', key: kvMatch[1], content, project, repo, kind };
    }
  }

  return hasFlag ? { type: 'remember-usage' } : null;
}

/**
 * Parses built-in chat control slash commands (`/stop`, `/close`, `/queue`, `/goal`, `/approvals`, `/remember`).
 * Returns `null` for normal prompts and skill invocations (e.g. `/brief`, or freeform `/remember <text>`).
 */
export function parseChatCommand(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const cmd = match[1].toLowerCase();
  const rest = (match[2] ?? '').trim();

  if (cmd === 'stop') return { type: 'stop' };
  if (cmd === 'close') return { type: 'close' };
  if (cmd === 'approvals' || cmd === 'approve') return { type: 'approvals' };
  if (cmd === 'remember') return parseRememberArgs(rest);

  if (cmd === 'queue') {
    if (!rest || rest.toLowerCase() === 'list') return { type: 'queue-list' };
    const rmMatch = /^(?:rm|remove|del|delete)\s+(\d+)$/i.exec(rest);
    if (rmMatch) return { type: 'queue-remove', index: Number.parseInt(rmMatch[1], 10) };
    return { type: 'queue-add', prompt: rest };
  }

  if (cmd === 'goal') {
    if (!rest) return { type: 'goal-show' };
    if (/^(?:none|clear|unlink|null)$/i.test(rest)) return { type: 'goal-set', goalId: null };
    const idMatch = /^#?(\d+)$/.exec(rest);
    if (idMatch) {
      const goalId = Number.parseInt(idMatch[1], 10);
      if (goalId > 0) return { type: 'goal-set', goalId };
    }
    return { type: 'goal-usage' };
  }

  return null;
}

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Reconciles optimistic user turns against persisted DB turns so a submitted
 * prompt appears immediately without duplicating once the DB catches up.
 */
export function reconcilePendingTurns(dbTurns, pendingTurns) {
  const base = Array.isArray(dbTurns) ? dbTurns : [];
  const pending = Array.isArray(pendingTurns) ? pendingTurns : [];
  const remaining = [];
  let cursor = 0;

  for (const item of pending) {
    const start = Math.max(cursor, item?.afterIndex ?? 0);
    let matchedIdx = -1;
    for (let i = start; i < base.length; i += 1) {
      if (base[i]?.role === 'user' && base[i]?.text === item?.text) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx >= 0) {
      cursor = matchedIdx + 1;
    } else {
      remaining.push(item);
    }
  }

  return {
    pending: remaining,
    // Hand back `base` itself when nothing is pending so the transcript memo sees a stable array.
    turns: remaining.length > 0 ? [...base, ...remaining] : base,
  };
}

function isEscapeKey(str, key) {
  return key?.name === 'escape' || str === '\x1b' || key?.sequence === '\x1b';
}

/** Background subagents / shell commands still running after the turn ended, from the activity sidecar. */
function backgroundSummary(activity) {
  const list = Array.isArray(activity?.backgroundAgents) ? activity.backgroundAgents : [];
  if (list.length === 0) return null;
  const commands = list.filter((a) => a && typeof a === 'object' && a.kind === 'command').length;
  const noun = commands > 0 ? 'background task' : 'agent';
  const first = list[0];
  const firstTitle = String((typeof first === 'string' ? first : first?.title) ?? '').replace(/s+/g, ' ').trim();
  const more = list.length > 1 ? ` +${list.length - 1}` : '';
  return `${list.length} ${noun}${list.length === 1 ? '' : 's'} running${firstTitle ? `: ${firstTitle}` : ''}${more}`;
}

function normalizeActivity(activity) {
  if (!activity || typeof activity !== 'object') return null;
  const step = String(activity.activeStep ?? activity.step ?? '').trim().replace(/\s+/g, ' ');
  const bullets = Array.isArray(activity.bullets)
    ? activity.bullets.map((b) => String(b ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean)
    : [];
  const rawFiles = Array.isArray(activity.filesChanged)
    ? activity.filesChanged
    : Array.isArray(activity.files)
      ? activity.files
      : [];
  const files = rawFiles.map((f) => String(f ?? '').trim()).filter(Boolean);
  if (!step && bullets.length === 0 && files.length === 0) return null;
  return { step, bullets, files };
}

function activitySignature(activity) {
  const norm = normalizeActivity(activity);
  const bg = backgroundSummary(activity);
  return norm || bg ? JSON.stringify([norm?.step, norm?.bullets, norm?.files, bg]) : '';
}

const PREVIEW_MODES = ['auto', 'raw', 'rendered'];

// xterm "alternate scroll": in the alternate screen the wheel sends Up/Down, which scroll the
// transcript, without mouse tracking (so selecting text with the mouse keeps working).
const ENABLE_ALT_SCROLL = '\x1b[?1007h';
const DISABLE_ALT_SCROLL = '\x1b[?1007l';

/** Combines `session.dirs` and `workspace` into a deduplicated list of base directories. */
export function buildBaseDirs(session = {}, workspace = null) {
  const dirs = [];
  const seen = new Set();
  const add = (dir) => {
    if (typeof dir === 'string' && dir.trim() && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  };
  if (Array.isArray(session?.dirs)) {
    for (const d of session.dirs) add(d);
  }
  add(workspace);
  return dirs;
}

/** Extracts unique links across the last `limit` assistant turns in order. */
export function collectRecentAssistantLinks(turns = [], limit = 5) {
  const list = Array.isArray(turns) ? turns : [];
  const assistantTurns = list.filter((t) => isReplyRole(t?.role));
  const recent = limit > 0 ? assistantTurns.slice(-limit) : [];
  const seen = new Set();
  const out = [];
  for (const turn of recent) {
    for (const item of extractLinks(turn?.text ?? '')) {
      const key = `${item.kind}\0${item.target}\0${item.line ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

const ANSI_SEQ_RE = /(\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

function stripAnsiText(text) {
  return String(text ?? '').replace(ANSI_SEQ_RE, '');
}

function highlightMatchLine(line, query) {
  const q = String(query ?? '').trim();
  if (!q) return line;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped, 'gi');
  const parts = String(line ?? '').split(ANSI_SEQ_RE);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(re, (m) => `\x1b[7m${m}\x1b[27m`);
  }
  return parts.join('');
}

/** Returns the text of the most recent non-empty assistant turn, or `null`. */
export function lastAssistantReply(turns = []) {
  const list = Array.isArray(turns) ? turns : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const turn = list[i];
    if (isReplyRole(turn?.role)) {
      const text = String(turn?.text ?? '');
      if (text.trim()) return text;
    }
  }
  return null;
}

/** Returns the 0-based starting line index in `buildTranscriptLines` for each turn. */
export function findTurnOffsets(turns = [], width = 80, { baseDirs } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  if (list.length === 0) return [];
  const offsets = [];
  let line = 0;
  for (let i = 0; i < list.length; i += 1) {
    offsets.push(line);
    const turnLines = buildTranscriptLines([list[i]], width, { baseDirs });
    line += turnLines.length + (i < list.length - 1 ? 1 : 0);
  }
  return offsets;
}

/** Returns 0-based line indices in `lines` matching `query` (case-insensitive, ANSI-stripped). */
export function findTranscriptMatches(lines = [], query = '') {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q || !Array.isArray(lines)) return [];
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (stripAnsiText(lines[i]).toLowerCase().includes(q)) {
      matches.push(i);
    }
  }
  return matches;
}

/** Pure key handler for the full-body file preview overlay. */
export function filePreviewKey(state = {}, key = {}, { height = 24, total = Number.POSITIVE_INFINITY } = {}) {
  const isObj = key && typeof key === 'object';
  const rawName = typeof key === 'string' ? key : String(key?.name ?? key?.sequence ?? '');
  const seq = typeof key === 'string' ? key : String(key?.sequence ?? '');
  const name = rawName.toLowerCase();

  // Node's readline reports a plain Esc as { name: 'escape', meta: true }: check it before the modifier guard.
  if (name === 'escape' || name === 'esc' || seq === '\x1b' || seq === '\x1b\x1b') {
    return { state, close: true };
  }
  if (isObj && (key.ctrl || key.meta)) return { state };

  if (name === 'm') {
    const curMode = state?.mode ?? 'auto';
    const idx = PREVIEW_MODES.indexOf(curMode);
    const nextMode = PREVIEW_MODES[(idx + 1) % PREVIEW_MODES.length];
    return { state: { ...state, mode: nextMode } };
  }

  const bodyHeight = Math.max(1, Math.floor(Number(height) || 24) - 4);
  const maxScroll = Number.isFinite(total) ? Math.max(0, total - bodyHeight) : Number.POSITIVE_INFINITY;
  const current = Math.max(0, Math.floor(Number(state?.scroll) || 0));

  let nextScroll = current;
  if (name === 'j' || name === 'down' || seq === '\x1b[B') {
    nextScroll = current + 1;
  } else if (name === 'k' || name === 'up' || seq === '\x1b[A') {
    nextScroll = current - 1;
  } else if (name === 'pageup') {
    nextScroll = current - bodyHeight;
  } else if (name === 'pagedown') {
    nextScroll = current + bodyHeight;
  } else if (name === 'home') {
    nextScroll = 0;
  } else if (name === 'end' && Number.isFinite(maxScroll)) {
    nextScroll = maxScroll;
  } else {
    return { state };
  }

  const clamped = Math.max(0, Math.min(nextScroll, maxScroll));
  return { state: { ...state, scroll: clamped } };
}

/**
 * Pure frame renderer. `scroll` = lines up from the bottom (0 = follow the newest turn).
 * Pass `transcriptCache` (from `createTranscriptCache`) to memoize the transcript across frames,
 * and a `layout` object to receive `{ total, maxScroll, bodyHeight }` for the transcript view.
 */
export function renderChat({
  session = {},
  turns = [],
  input = emptyInput(),
  sources = {},
  scroll = 0,
  status = '',
  queue = [],
  approvals = [],
  approvalState = null,
  approvalMode = false,
  linkPicker = null,
  filePreview = null,
  blockView = null,
  history = null,
  search = null,
  palette = null,
  previewCache = null,
  workspace = null,
  baseDirs = null,
  starting = false,
  spinnerIndex = 0,
  activity = null,
  transcriptCache = null,
  layout = null,
  width = 80,
  height = 24,
} = {}) {
  const w = Math.max(30, width || 80);
  const h = Math.max(10, height || 24);
  const title = session.shortTitle || session.title || session.id || 'Chat';
  const running = Boolean(starting || session.status === 'running');
  const head = truncate(
    `${ANSI.bold}${title}${ANSI.reset} ${ANSI.dim}[${session.engine ?? '?'}] ${session.project ?? 'General'}${session.goalId ? ` · goal #${session.goalId}` : ''}${ANSI.reset} ${running ? `${ANSI.green}● running${ANSI.reset}` : `${ANSI.dim}(${session.status ?? '?'})${ANSI.reset}`}`,
    w,
  );
  const act = running ? normalizeActivity(activity) : null;
  const filesBadge = act && act.files.length > 0 ? ` (+${act.files.length} ${act.files.length === 1 ? 'file' : 'files'})` : '';
  const activityLine = act?.step ? `${ANSI.dim}${clip(`↳ ${act.step}${filesBadge}`, w)}${ANSI.reset}` : null;
  const bgText = backgroundSummary(activity);
  const bgLine = bgText ? `${ANSI.dim}${clip(`◌ ${bgText}`, w)}${ANSI.reset}` : null;
  const rule = `${ANSI.dim}${'─'.repeat(w)}${ANSI.reset}`;
  const header = [head, ...(activityLine ? [activityLine] : []), ...(bgLine ? [bgLine] : []), rule];

  if (palette) {
    return renderPalette(palette, { width: w, height: h });
  }

  if (filePreview) {
    const mode = filePreview.mode ?? 'auto';
    const previewHeader = [
      `${ANSI.bold}${clip(filePreview.label || filePreview.path, Math.max(10, w - 16))}${ANSI.reset} ${ANSI.dim}[${mode}]${ANSI.reset}`,
      rule,
    ];
    const previewFooter = [
      rule,
      `${ANSI.dim}${clip(`j/k/PgUp/PgDn scroll · m mode (${mode}) · Esc back`, w)}${ANSI.reset}`,
    ];
    const bodyHeight = Math.max(1, h - previewHeader.length - previewFooter.length);
    const { lines } = renderFilePreview(filePreview.path, {
      width: w,
      height: bodyHeight,
      scroll: filePreview.scroll ?? 0,
      mode,
      cache: previewCache,
      ...(filePreview.fs ? { fs: filePreview.fs } : {}),
    });
    const body = [...lines];
    while (body.length < bodyHeight) body.push('');
    return [...previewHeader, ...body, ...previewFooter].join('\n');
  }

  if (blockView) {
    return renderBlockView(blockView, { width: w, height: h, status });
  }

  if (linkPicker) {
    return renderLinkPicker(linkPicker, { width: w, height: h });
  }

  if (approvalMode && approvals.length > 0) {
    const panelLines = renderApprovalsView({
      ...(approvalState ?? {}),
      approvals,
      statusMessage: status,
    }).split('\n');
    const footer = [
      rule,
      `${ANSI.dim}Ctrl+A / Esc back to chat · Ctrl+C exit${ANSI.reset}`,
    ];
    const bodyHeight = Math.max(1, h - header.length - footer.length);
    const body = panelLines.slice(0, bodyHeight);
    while (body.length < bodyHeight) body.push('');
    return [...header, ...body, ...footer].join('\n');
  }

  const queueLines = [];
  if (queue.length > 0) {
    queueLines.push(`${ANSI.cyan}  Queue (${queue.length} next — /queue rm <n> to cancel):${ANSI.reset}`);
    const shown = queue.slice(0, 3);
    shown.forEach((item, idx) => {
      queueLines.push(`${ANSI.yellow}  queued [${idx}]${ANSI.reset} ${clip(queueItemLabel(item), w - 16)}`);
    });
    if (queue.length > shown.length) {
      queueLines.push(`${ANSI.dim}  … +${queue.length - shown.length} more (/queue)${ANSI.reset}`);
    }
  }

  const approvalBanner = [];
  if (approvals.length > 0) {
    const first = approvals[0];
    const summary = clip(first.summary || first.prompt || first.questions?.[0]?.question || first.tool || first.id, Math.max(10, w - 36));
    approvalBanner.push(
      truncate(`${ANSI.yellow}  ${triageBadge(first)} ${approvals.length} pending: ${summary} ${ANSI.cyan}(Ctrl+A)${ANSI.reset}`, w),
    );
  }

  const popup = renderSuggestions(input, sources, { width: w });
  const historyLines = history ? renderHistoryPicker(history, { width: w }).split('\n') : [];
  const searchLines = [];
  if (search) {
    const countLabel = search.query
      ? (search.matches?.length > 0 ? `${(search.index ?? 0) + 1}/${search.matches.length}` : '0/0')
      : '';
    searchLines.push(
      truncate(`${ANSI.cyan}Search:${ANSI.reset} ${search.query ?? ''}${search.editing ? '▌' : ''} ${ANSI.dim}${countLabel ? `(${countLabel}) ` : ''}· n/N jump · Enter lock · Esc close${ANSI.reset}`, w),
    );
  }
  const footerHint = status
    ? `${ANSI.yellow}${String(status).replace(/\s+/g, ' ')}${ANSI.reset}`
    : `${ANSI.dim}Enter send · Ctrl+Y copy reply · Ctrl+B copy blocks · Ctrl+K palette · Ctrl+F search · Ctrl+R history · Ctrl+O links · Ctrl+A approvals · [/] turns · /stop /close /queue /goal /approvals /remember · PgUp/PgDn scroll · Esc close${ANSI.reset}`;
  const footer = [
    rule,
    ...queueLines,
    ...approvalBanner,
    ...historyLines,
    ...searchLines,
    ...renderInputLines(input, { width: w, placeholder: running ? 'Message (redirects agent; /queue to queue)…' : 'Message…  /skill  @repo' }),
    ...popup,
    truncate(footerHint, w),
  ];
  const bodyHeight = Math.max(1, h - header.length - footer.length);
  const effectiveBaseDirs = baseDirs ?? buildBaseDirs(session, workspace);
  // Memoized and shared with later frames when a cache is given: never mutate `base`.
  const base = buildTranscriptLines(turns, w, {
    baseDirs: effectiveBaseDirs,
    ...(transcriptCache ? { cache: transcriptCache } : {}),
  });
  const tail = [];
  if (running) {
    const frame = SPINNER_FRAMES[((spinnerIndex % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length];
    if (turns.length > 0) tail.push('');
    tail.push(`${ANSI.cyan}${frame} Running…${ANSI.reset}`);
    if (act) {
      const prevBullets = act.step && act.bullets.at(-1) === act.step
        ? act.bullets.slice(0, -1)
        : act.bullets;
      for (const b of prevBullets.slice(-4)) {
        tail.push(`  ${ANSI.dim}• ${clip(b, Math.max(10, w - 4))}${ANSI.reset}`);
      }
      if (act.step) {
        tail.push(`  ${ANSI.cyan}↳ ${clip(act.step, Math.max(10, w - 4))}${ANSI.reset}`);
      }
      if (act.files.length > 0) {
        const names = act.files.map((f) => String(f).split(/[\\/]/).filter(Boolean).pop() || f);
        tail.push(`  ${ANSI.dim}files: ${clip(names.join(', '), Math.max(10, w - 9))}${ANSI.reset}`);
      }
    }
  }
  const total = base.length + tail.length;
  const maxScroll = Math.max(0, total - bodyHeight);
  const s = Math.max(0, Math.min(Math.floor(Number(scroll) || 0), maxScroll));
  const end = total - s;
  const start = Math.max(0, end - bodyHeight);
  // Window over `base ++ tail` without copying the whole transcript on every spinner frame.
  const body = [
    ...base.slice(start, Math.min(end, base.length)),
    ...tail.slice(Math.max(0, start - base.length), Math.max(0, end - base.length)),
  ];
  if (search?.query && Array.isArray(search.matches) && search.matches.length > 0) {
    const matchSet = new Set(search.matches);
    for (let i = 0; i < body.length; i += 1) {
      if (matchSet.has(start + i)) {
        body[i] = highlightMatchLine(body[i], search.query);
      }
    }
  }
  while (body.length < bodyHeight) body.unshift('');
  if (layout && typeof layout === 'object') {
    layout.total = total;
    layout.maxScroll = maxScroll;
    layout.bodyHeight = bodyHeight;
  }
  return [...header, ...body, ...footer].join('\n');
}

function setRaw(stdin, on) {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(on);
}

function sessionMatchesApproval(item, sessionId) {
  if (!item || typeof item !== 'object') return false;
  return (item.sessionId ?? item.session) === sessionId;
}

/** Runs the interactive chat window until Esc / Ctrl+C. */
export async function runChat({
  db,
  id,
  api: injectedApi = null,
  workspace = null,
  stdin = process.stdin,
  stdout = process.stdout,
  refreshMs = 1500,
  activeRefreshMs = 250,
  spinnerMs = 80,
  startingTimeoutMs = 5000,
  readClipboard = null,
  historyStore: injectedHistoryStore = null,
} = {}) {
  let api = injectedApi;
  if (!api) {
    api = await connectApi({ db, workspace });
  }
  let session = getSession(db, id);
  if (!session) throw new Error(`Session not found: ${id}`);
  let dbTurns = getTurns(db, id);
  let pendingTurns = [];
  let displayedTurns = dbTurns;
  let input = emptyInput();
  let scroll = 0;
  let status = api?.available?.() ? '' : 'Relie is not running: you can read this chat but not send to it';
  let sources = buildSources({ skills: BUILTIN_COMMANDS, projects: safe(() => listProjects(db), []) });
  let sending = false;
  let starting = false;
  let startingTurnCount = dbTurns.length;
  let spinnerIndex = 0;
  let activity = null;
  let queue = [];
  let approvals = [];
  let approvalMode = false;
  let approvalState = {
    cursor: 0,
    optionCursor: 0,
    questionIndex: 0,
    replyMode: false,
    replyText: '',
    selectedOptions: {},
    answers: {},
  };
  let linkPicker = null;
  let filePreview = null;
  let blockView = null;
  let history = null;
  let search = null;
  let palette = null;
  const historyStore = injectedHistoryStore ?? createHistoryStore({ file: defaultHistoryPath() });
  const previewCache = createPreviewCache({ max: 16 });

  if (stdout.isTTY) stdout.write(`\x1b]0;${(session.shortTitle || session.title || id).replace(/[\x00-\x1f]/g, '')}\x07`);

  const isActive = () => Boolean(starting || session.status === 'running');
  const screen = createScreen({ stdout });

  const transcriptCache = createTranscriptCache();
  const layout = {};
  let lastTotal = null;
  let lastWidth = null;

  const render = () =>
    renderChat({
      session,
      turns: displayedTurns,
      input,
      sources,
      scroll,
      status,
      queue,
      approvals,
      approvalState,
      approvalMode,
      linkPicker,
      filePreview,
      blockView,
      history,
      search,
      palette,
      previewCache,
      workspace,
      baseDirs: buildBaseDirs(session, workspace),
      starting,
      spinnerIndex,
      activity,
      transcriptCache,
      layout,
      width: stdout.columns,
      height: stdout.rows,
    });

  const draw = () => {
    layout.total = undefined;
    let frame = render();
    if (layout.total !== undefined) {
      // Scrolled up and new output arrived: keep the lines being read in place instead of
      // letting the view drift as the transcript grows underneath it.
      const grew = lastTotal !== null && lastWidth === stdout.columns ? layout.total - lastTotal : 0;
      if (scroll > 0 && grew > 0) {
        scroll += grew;
        frame = render();
      }
      // Keep `scroll` within range so Up/PgDn react at once after Home or overscrolling.
      if (scroll > layout.maxScroll) scroll = layout.maxScroll;
      lastTotal = layout.total;
      lastWidth = stdout.columns;
    }
    screen.draw(frame);
  };

  /** Scrolls the transcript by `delta` lines (positive = older), clamped to what exists. */
  const scrollBy = (delta) => {
    const max = Number.isFinite(layout.maxScroll) ? layout.maxScroll : Number.POSITIVE_INFINITY;
    scroll = Math.max(0, Math.min(scroll + delta, max));
  };

  const scrollToLine = (lineIdx, { center = false } = {}) => {
    const bodyHeight = layout.bodyHeight || Math.max(1, (stdout.rows || 24) - 8);
    const total = layout.total ?? 0;
    const maxScroll = Math.max(0, total - bodyHeight);
    const targetStart = center ? Math.max(0, lineIdx - Math.floor(bodyHeight / 2)) : lineIdx;
    scroll = Math.max(0, Math.min(total - bodyHeight - targetStart, maxScroll));
  };

  const updateSearchMatches = (query) => {
    const w = Math.max(30, stdout.columns || 80);
    const lines = buildTranscriptLines(displayedTurns, w, {
      baseDirs: buildBaseDirs(session, workspace),
      cache: transcriptCache,
    });
    const matches = findTranscriptMatches(lines, query);
    search = { query, matches, index: 0, editing: true };
    if (matches.length > 0) scrollToLine(matches[0], { center: true });
  };

  const jumpSearchMatch = (step) => {
    if (!search || !Array.isArray(search.matches) || search.matches.length === 0) return;
    const len = search.matches.length;
    const nextIdx = (((search.index ?? 0) + step) % len + len) % len;
    search = { ...search, index: nextIdx };
    scrollToLine(search.matches[nextIdx], { center: true });
  };

  const jumpTurn = (step) => {
    const w = Math.max(30, stdout.columns || 80);
    const offsets = findTurnOffsets(displayedTurns, w, { baseDirs: buildBaseDirs(session, workspace) });
    if (offsets.length === 0) return;
    const bodyHeight = layout.bodyHeight || Math.max(1, (stdout.rows || 24) - 8);
    const total = layout.total ?? 0;
    const maxScroll = Math.max(0, total - bodyHeight);
    const s = Math.max(0, Math.min(scroll, maxScroll));
    const topLine = Math.max(0, total - s - bodyHeight);
    if (step < 0) {
      let target = null;
      for (let i = offsets.length - 1; i >= 0; i -= 1) {
        if (offsets[i] < topLine) {
          target = offsets[i];
          break;
        }
      }
      if (target !== null) scrollToLine(target);
      else scroll = maxScroll;
    } else {
      const target = offsets.find((o) => o > topLine);
      if (target !== undefined) scrollToLine(target);
      else scroll = 0;
    }
  };

  const syncApprovals = async () => {
    if (!api?.available?.() || typeof api.listApprovals !== 'function') return false;
    try {
      const all = await api.listApprovals();
      const next = (Array.isArray(all) ? all : []).filter((a) => sessionMatchesApproval(a, id));
      const prevIds = approvals.map((a) => a.id).join(',');
      const nextIds = next.map((a) => a.id).join(',');
      approvals = next;
      if (approvals.length === 0) {
        approvalMode = false;
        approvalState = { ...approvalState, cursor: 0, replyMode: false, replyText: '' };
      } else if (approvalState.cursor >= approvals.length || approvalState.cursor < 0) {
        approvalState = { ...approvalState, cursor: 0 };
      }
      return prevIds !== nextIds;
    } catch {
      return false;
    }
  };

  const syncActivity = async () => {
    if (!api?.available?.() || typeof api.getActivity !== 'function') {
      if (isActive()) return false;
      const had = activity !== null;
      activity = null;
      return had;
    }
    if (!isActive()) {
      // Idle: the only activity worth showing is background work that outlived the turn.
      try {
        const next = await api.getActivity(id);
        const keep = backgroundSummary(next) ? next : null;
        const changed = activitySignature(activity) !== activitySignature(keep);
        activity = keep;
        return changed;
      } catch {
        const had = activity !== null;
        activity = null;
        return had;
      }
    }
    try {
      const next = await api.getActivity(id);
      const prevSig = activitySignature(activity);
      const nextSig = activitySignature(next);
      activity = next ?? null;
      return prevSig !== nextSig;
    } catch {
      return false;
    }
  };

  const syncQueue = async () => {
    if (!api?.available?.() || typeof api.getQueue !== 'function') return false;
    try {
      const next = await api.getQueue(id);
      const nextList = Array.isArray(next) ? next : [];
      const prevSig = JSON.stringify(queue);
      const nextSig = JSON.stringify(nextList);
      queue = nextList;
      return prevSig !== nextSig;
    } catch {
      return false;
    }
  };

  // Completion lists and pending approvals come from the server; the window works without them.
  if (api?.available?.()) {
    Promise.all([
      api.skills?.().catch(() => []) ?? [],
      api.links?.().catch(() => []) ?? [],
      api.plugins?.().catch(() => []) ?? [],
      syncApprovals(),
      syncActivity(),
      syncQueue(),
    ]).then(([skills, links, plugins]) => {
      const builtinNames = new Set(BUILTIN_COMMANDS.map((c) => c.name));
      sources = buildSources({
        skills: [...BUILTIN_COMMANDS, ...(Array.isArray(skills) ? skills.filter((s) => !builtinNames.has(s?.name)) : [])],
        links,
        plugins,
        projects: safe(() => listProjects(db), []),
      });
      draw();
    });
  }

  readline.emitKeypressEvents(stdin, { escapeCodeTimeout: 50 });
  setRaw(stdin, true);
  screen.enter();
  const onResize = () => {
    screen.invalidate();
    draw();
  };
  stdout.on?.('resize', onResize);
  stdin.resume?.();
  if (stdout.isTTY) stdout.write(`${RESET_KEY_MODES}${ENABLE_BRACKETED_PASTE}${ENABLE_ALT_SCROLL}`);
  draw();

  return await new Promise((resolve) => {
    let stopped = false;
    let pollTimer = null;
    let spinnerTimer = null;
    let startingTimer = null;
    let lastDataVersion = api?.isStandalone ? safe(() => getDataVersion(db), null) : null;

    const stopSpinner = () => {
      if (spinnerTimer) {
        clearInterval(spinnerTimer);
        spinnerTimer = null;
      }
    };

    const ensureSpinner = () => {
      if (stopped || spinnerMs <= 0 || !isActive() || spinnerTimer) return;
      spinnerTimer = setInterval(() => {
        if (stopped || !isActive()) {
          stopSpinner();
          return;
        }
        spinnerIndex = (spinnerIndex + 1) % SPINNER_FRAMES.length;
        draw();
      }, spinnerMs);
    };

    const setStarting = (on) => {
      if (startingTimer) {
        clearTimeout(startingTimer);
        startingTimer = null;
      }
      starting = Boolean(on);
      if (starting && startingTimeoutMs > 0 && !stopped) {
        startingTimer = setTimeout(() => {
          startingTimer = null;
          if (starting) {
            starting = false;
            if (!isActive()) stopSpinner();
            draw();
          }
        }, startingTimeoutMs);
      }
      if (isActive()) ensureSpinner();
      else stopSpinner();
    };

    const syncFromDb = () => {
      const nextSession = getSession(db, id);
      // Turns are append-only: fetch only new rows rather than the whole history every poll,
      // and keep the same array when nothing arrived so the transcript memo stays warm.
      const lastId = dbTurns.at(-1)?.id;
      let nextDbTurns;
      if (Number.isFinite(lastId)) {
        const fresh = getTurnsAfter(db, id, lastId);
        nextDbTurns = fresh.length > 0 ? [...dbTurns, ...fresh] : dbTurns;
      } else {
        nextDbTurns = getTurns(db, id);
      }
      const { pending: nextPending, turns: nextDisplayed } = reconcilePendingTurns(nextDbTurns, pendingTurns);

      const prevStatus = session.status;
      const prevDbLen = dbTurns.length;
      const prevDisplayedLen = displayedTurns.length;
      const prevLastText = dbTurns.at(-1)?.text;
      const wasActive = isActive();

      if (nextSession?.status === 'running') {
        setStarting(false);
      } else if (starting) {
        const newNonUserTurn = nextDbTurns
          .slice(startingTurnCount)
          .some((t) => t?.role && t.role !== 'user');
        const ended = nextSession?.status === 'closed' || nextSession?.status === 'stopped';
        if (newNonUserTurn || ended || prevStatus === 'running') {
          setStarting(false);
        }
      }

      session = nextSession ?? session;
      dbTurns = nextDbTurns;
      pendingTurns = nextPending;
      displayedTurns = nextDisplayed;
      if (api?.isStandalone) {
        lastDataVersion = safe(() => getDataVersion(db), lastDataVersion);
      }

      const nowActive = isActive();
      const hadActivity = !nowActive && activity !== null && !backgroundSummary(activity);
      if (nowActive) ensureSpinner();
      else {
        stopSpinner();
        // Idle activity is only kept (by syncActivity) while background work is running.
        if (!backgroundSummary(activity)) activity = null;
      }

      return (
        nextDbTurns.length !== prevDbLen ||
        nextDisplayed.length !== prevDisplayedLen ||
        nextDbTurns.at(-1)?.text !== prevLastText ||
        session.status !== prevStatus ||
        nowActive !== wasActive ||
        hadActivity
      );
    };

    const currentPollMs = () => {
      if (refreshMs <= 0) return 0;
      return isActive() ? Math.min(refreshMs, activeRefreshMs) : refreshMs;
    };

    const schedulePoll = () => {
      if (stopped || refreshMs <= 0) return;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = setTimeout(async () => {
        pollTimer = null;
        if (stopped) return;
        let dbChanged = false;
        if (api?.isStandalone && !isActive()) {
          const nextVer = safe(() => getDataVersion(db), null);
          if (nextVer === null || nextVer !== lastDataVersion) {
            lastDataVersion = nextVer;
            dbChanged = syncFromDb();
          }
        } else {
          dbChanged = syncFromDb();
        }
        const approvalsChanged = await syncApprovals();
        const activityChanged = await syncActivity();
        const queueChanged = isActive() || queue.length > 0 ? await syncQueue() : false;
        if (!stopped && (dbChanged || approvalsChanged || activityChanged || queueChanged)) draw();
        schedulePoll();
      }, currentPollMs());
    };

    if (isActive()) ensureSpinner();
    schedulePoll();

    const stop = (result = null) => {
      if (stopped) return;
      stopped = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      stopSpinner();
      if (startingTimer) {
        clearTimeout(startingTimer);
        startingTimer = null;
      }
      stdout.off?.('resize', onResize);
      stdin.off('keypress', onKey);
      if (stdout.isTTY) stdout.write(`${DISABLE_BRACKETED_PASTE}${DISABLE_ALT_SCROLL}`);
      setRaw(stdin, false);
      screen.leave();
      if (stdin === process.stdin) stdin.pause?.();
      resolve(result);
    };

    const openPalette = () => {
      const goals = activeGoals(safe(() => listGoals(db), [])).map((g) => ({
        kind: 'goal',
        id: g.id,
        label: `#${g.id} ${g.shortTitle || g.title || ''}`.trim(),
        hint: [g.project, g.status].filter(Boolean).join(' · '),
        item: g,
      }));
      const sessions = safe(() => listSessions(db, { open: true, limit: 200 }), []).map((s) => ({
        kind: 'session',
        id: s.id,
        label: s.shortTitle || s.title || s.id,
        hint: [s.project, s.status].filter(Boolean).join(' · '),
        item: s,
      }));
      palette = paletteState(buildPaletteItems({ goals, sessions }));
      draw();
    };

    const runCommand = async (cmd, rawText = '') => {
      if (cmd.type === 'queue-usage') {
        status = 'Usage: /queue [<prompt> | rm <index>]';
        return draw();
      }
      if (cmd.type === 'goal-usage') {
        status = 'Usage: /goal <id> | none';
        return draw();
      }
      if (cmd.type === 'remember-usage') {
        status = 'Usage: /remember [--project <p>] [--repo <r>] [--kind <k>] <key>: <content>';
        return draw();
      }
      if (cmd.type === 'goal-show') {
        status = session.goalId
          ? `Current goal: #${session.goalId} (use /goal <id> or /goal none)`
          : 'Usage: /goal <id> | none';
        return draw();
      }
      if (!api?.available?.()) {
        if ((cmd.type === 'queue-add' || cmd.type === 'remember') && rawText) input = emptyInput(rawText);
        status = 'No agent engine connected: cannot control this session';
        return draw();
      }
      if (sending) return;
      sending = true;
      status = 'Working…';
      let optimisticTurn = null;
      const wasActive = isActive();
      if (cmd.type === 'queue-add' && !wasActive) {
        optimisticTurn = { role: 'user', text: cmd.prompt, afterIndex: dbTurns.length };
        pendingTurns = [...pendingTurns, optimisticTurn];
        displayedTurns = [...dbTurns, ...pendingTurns];
        startingTurnCount = dbTurns.length;
        setStarting(true);
        schedulePoll();
        scroll = 0;
      }
      draw();
      try {
        if (cmd.type === 'stop') {
          await api.stopSession(id);
          queue = [];
          status = 'Stopped current turn';
        } else if (cmd.type === 'close') {
          await api.closeSession(id);
          queue = [];
          status = 'Session closed';
        } else if (cmd.type === 'queue-add') {
          await api.sendMessage(id, cmd.prompt, { queue: true });
          await syncQueue();
          if (queue.length > 0) {
            if (optimisticTurn) {
              pendingTurns = pendingTurns.filter((p) => p !== optimisticTurn);
              displayedTurns = [...dbTurns, ...pendingTurns];
            }
            status = `Queued (#${queue.length - 1} next)`;
          } else {
            status = '';
          }
        } else if (cmd.type === 'queue-list') {
          queue = await api.getQueue(id);
          status = queue.length > 0 ? `Queue (${queue.length})` : 'Queue is empty';
        } else if (cmd.type === 'queue-remove') {
          queue = await api.removeQueueItem(id, cmd.index);
          status = queue.length > 0 ? `Removed #${cmd.index}; ${queue.length} queued` : 'Queue cleared';
        } else if (cmd.type === 'goal-set') {
          await api.setSessionGoal(id, cmd.goalId);
          status = cmd.goalId != null ? `Linked to goal #${cmd.goalId}` : 'Unlinked from goal';
        } else if (cmd.type === 'approvals') {
          await syncApprovals();
          if (approvals.length > 0) {
            approvalMode = true;
            status = '';
          } else {
            status = 'No pending approvals';
          }
        } else if (cmd.type === 'remember') {
          if (typeof api.saveMemory !== 'function') {
            throw new Error('Memory saving is not supported by this connection');
          }
          const project = cmd.project ?? session.project ?? null;
          const repo = cmd.repo ?? session.repo ?? (session.dirs?.[0] ? basename(session.dirs[0]) : null);
          const kind = cmd.kind ?? null;
          await api.saveMemory({
            key: cmd.key,
            content: cmd.content,
            ...(project ? { project } : {}),
            ...(repo ? { repo } : {}),
            ...(kind ? { kind } : {}),
          });
          status = `Saved memory: ${cmd.key}`;
        }
      } catch (err) {
        if (optimisticTurn) {
          pendingTurns = pendingTurns.filter((p) => p !== optimisticTurn);
          setStarting(false);
          schedulePoll();
        }
        if ((cmd.type === 'queue-add' || cmd.type === 'remember') && rawText) input = emptyInput(rawText);
        status = `Command failed: ${err?.message ?? err}`;
      } finally {
        sending = false;
        if ((cmd.type === 'stop' || cmd.type === 'close') && !status.startsWith('Command failed')) {
          setStarting(false);
        }
        syncFromDb();
        if (cmd.type === 'close' && status === 'Session closed') {
          session = { ...session, status: 'closed' };
        } else if (cmd.type === 'goal-set' && !status.startsWith('Command failed')) {
          session = { ...session, goalId: cmd.goalId };
        }
        draw();
      }
    };

    const pasteCollector = createPasteCollector();
    let pasting = false;

    const applyPastedText = async (text) => {
      if (pasting) return;
      pasting = true;
      try {
        const res = await handlePastedText({ text, currentText: input.text, api, workspace });
        input = { ...input, text: res.nextText, sel: 0 };
        status = res.status || (status.startsWith('Relie is not running') ? status : '');
      } catch (err) {
        status = `Paste failed: ${err?.message ?? err}`;
      } finally {
        pasting = false;
        draw();
      }
    };

    const applyClipboardPaste = async () => {
      if (pasting || sending) return;
      pasting = true;
      status = 'Pasting from clipboard…';
      draw();
      try {
        const res = await handleClipboardPaste({
          currentText: input.text,
          api,
          workspace,
          ...(readClipboard ? { readClipboard } : {}),
        });
        input = { ...input, text: res.nextText, sel: 0 };
        status = res.status || '';
      } catch (err) {
        status = `Paste failed: ${err?.message ?? err}`;
      } finally {
        pasting = false;
        draw();
      }
    };

    const onKey = async (rawStr, rawKey = {}) => {
      if (stopped) return;
      const collected = pasteCollector.feed(rawStr, rawKey);
      if (collected.type === 'buffering') return;
      if (collected.type === 'paste') {
        if (!approvalMode && !linkPicker && !filePreview && !blockView && !history) {
          await applyPastedText(collected.text);
        }
        return;
      }
      // A paste whose end marker never came: keep what was collected and handle this key normally.
      if (collected.flushed && !approvalMode && !linkPicker && !filePreview) {
        input = { ...input, text: `${input.text}${collected.flushed}`, sel: 0 };
      }

      const [str, decodedKey] = decodeExtendedKey(rawStr, rawKey);
      const key = decodedKey ?? {};
      const normKey = isEscapeKey(str, key) && key?.name !== 'escape' ? { ...key, name: 'escape' } : key;
      if (normKey.ctrl && normKey.name === 'c') return stop();

      if (blockView) {
        const { state: nextBlocks, action } = blockViewKey(blockView, str, normKey, {
          width: stdout.columns,
          height: stdout.rows,
        });
        blockView = nextBlocks;
        status = '';
        if (action?.type === 'close') {
          blockView = null;
        } else if (action?.type === 'copy') {
          stdout.write(osc52Copy(action.text));
          status = `Copied ${action.label} (${action.text.length} chars)`;
        }
        return draw();
      }

      if (palette) {
        const res = paletteKey(palette, str, normKey);
        palette = res.state;
        if (res.cancel) {
          palette = null;
          return draw();
        }
        if (res.pick) {
          const pick = res.pick;
          palette = null;
          return stop({ navigate: pick });
        }
        return draw();
      }

      if (((normKey.ctrl && normKey.name === 'k') || str === '\x0b') && !approvalMode && !linkPicker && !filePreview && !history) {
        openPalette();
        return;
      }

      if (normKey.ctrl && normKey.name === 'o' && !approvalMode) {
        if (filePreview || linkPicker) {
          filePreview = null;
          linkPicker = null;
        } else {
          linkPicker = linkPickerState(collectRecentAssistantLinks(displayedTurns, 5));
        }
        return draw();
      }

      if (filePreview) {
        const rows = Math.max(10, stdout.rows || 24);
        const cols = Math.max(30, stdout.columns || 80);
        const bodyHeight = Math.max(1, rows - 4);
        const { total } = renderFilePreview(filePreview.path, {
          width: cols,
          height: bodyHeight,
          scroll: filePreview.scroll ?? 0,
          mode: filePreview.mode ?? 'auto',
          cache: previewCache,
          ...(filePreview.fs ? { fs: filePreview.fs } : {}),
        });
        const { state: nextPreview, close } = filePreviewKey(filePreview, normKey, { height: rows, total });
        if (close) {
          filePreview = null;
        } else {
          filePreview = nextPreview;
        }
        return draw();
      }

      if (linkPicker) {
        const { state: nextPicker, action } = linkPickerKey(linkPicker, normKey);
        linkPicker = nextPicker;
        if (action?.type === 'close') {
          linkPicker = null;
        } else if (action?.type === 'preview') {
          const dirs = buildBaseDirs(session, workspace);
          const resolved = resolveFileLink(action.link?.target, dirs);
          filePreview = {
            path: resolved ?? action.link?.target,
            label: action.link?.target,
            scroll: Math.max(0, (action.link?.line ?? 1) - 1),
            mode: 'auto',
          };
        } else if (action?.type === 'copy') {
          const target = String(action.link?.target ?? '');
          stdout.write(osc52Copy(target));
          linkPicker = null;
          status = `Copied ${clip(target, 60)}`;
        }
        return draw();
      }

      if (normKey.ctrl && normKey.name === 'a' && approvals.length > 0) {
        approvalMode = !approvalMode;
        status = '';
        return draw();
      }

      if (approvalMode && approvals.length > 0) {
        if (!approvalState.replyMode && normKey.name === 'escape') {
          approvalMode = false;
          status = '';
          return draw();
        }
        const { state: nextApprovalState, intent } = approvalsKey({ ...approvalState, approvals }, normKey);
        approvalState = { ...nextApprovalState };
        if (intent) {
          if (!api?.available?.()) {
            status = 'No agent engine connected: cannot answer approvals';
            return draw();
          }
          if (sending) return;
          sending = true;
          status = 'Submitting…';
          draw();
          try {
            await api.answerApproval(intent.id, {
              allow: intent.allow,
              ...(intent.always ? { always: true } : {}),
              answers: intent.answers ?? null,
              message: intent.message ?? null,
            });
            status = intent.type === 'approve' ? 'Approved' : intent.type === 'deny' ? 'Denied' : 'Answer sent';
            await syncApprovals();
          } catch (err) {
            status = `Approval failed: ${err?.message ?? err}`;
          } finally {
            sending = false;
            syncFromDb();
            draw();
          }
          return;
        }
        return draw();
      }

      if (history) {
        const res = historyPickerKey(history, str, normKey);
        if (res.cancel) {
          history = null;
        } else if (res.pick !== undefined) {
          input = { ...input, text: res.pick, sel: 0 };
          history = null;
        } else {
          history = res.state;
        }
        return draw();
      }

      if (normKey.ctrl && normKey.name === 'r') {
        history = historyPicker(historyStore.list());
        return draw();
      }

      if (normKey.ctrl && normKey.name === 'y') {
        const reply = lastAssistantReply(dbTurns);
        if (reply) {
          stdout.write(osc52Copy(reply));
          status = `Copied last reply (${reply.length} chars)`;
        } else {
          status = 'No assistant reply to copy';
        }
        return draw();
      }

      if (normKey.ctrl && normKey.name === 'b') {
        const next = blockViewState(displayedTurns);
        if (next) blockView = next;
        status = next ? '' : 'Nothing to copy yet';
        return draw();
      }

      if (normKey.ctrl && normKey.name === 'f') {
        search = { query: '', matches: [], index: 0, editing: true };
        return draw();
      }

      if (search?.editing) {
        if (normKey.name === 'escape') {
          search = null;
        } else if (normKey.name === 'return' || normKey.name === 'enter' || str === '\r' || str === '\n') {
          search = search.query ? { ...search, editing: false } : null;
        } else if (normKey.name === 'backspace' || str === '\x7f' || str === '\b') {
          updateSearchMatches(search.query.slice(0, -1));
        } else if (str && !normKey.ctrl && !normKey.meta && str >= ' ') {
          updateSearchMatches(`${search.query}${str}`);
        }
        return draw();
      }

      if (search && !search.editing) {
        if (normKey.name === 'escape') {
          search = null;
          return draw();
        }
        if (!normKey.ctrl && !normKey.meta && str === 'n') {
          jumpSearchMatch(1);
          return draw();
        }
        if (!normKey.ctrl && !normKey.meta && str === 'N') {
          jumpSearchMatch(-1);
          return draw();
        }
        if (!normKey.ctrl && !normKey.meta && str === '/' && !input.text) {
          search = { ...search, editing: true };
          return draw();
        }
      }

      if (isPasteShortcut(str, normKey)) {
        await applyClipboardPaste();
        return;
      }

      const open = suggestions(input, sources).items.length > 0;
      if (!open) {
        if (normKey.name === 'escape' && !input.text) return stop();
        if (!input.text && !normKey.ctrl && !normKey.meta) {
          if (str === '/' && scroll > 0) {
            search = { query: '', matches: [], index: 0, editing: true };
            return draw();
          }
          if (str === '[') {
            jumpTurn(-1);
            return draw();
          }
          if (str === ']') {
            jumpTurn(1);
            return draw();
          }
        }
        const page = Math.max(1, (layout.bodyHeight || (stdout.rows || 24) - 8) - 2);
        const scrollKeys = { pageup: page, pagedown: -page, home: 1e9, end: -1e9 };
        // The prompt has no cursor movement, so Up/Down (and a mouse wheel, which terminals
        // send as Up/Down in the alternate screen) always scroll while no popup is open.
        if (normKey.name in scrollKeys || normKey.name === 'up' || normKey.name === 'down') {
          const delta = scrollKeys[normKey.name] ?? (normKey.name === 'up' ? 1 : -1);
          scrollBy(delta);
          return draw();
        }
      }
      const res = inputKey(input, str, normKey, sources);
      input = res.state;
      if (res.cancel) {
        input = emptyInput();
        return draw();
      }
      if (res.submit) {
        const text = res.submit;
        const cmd = parseChatCommand(text);
        if (cmd) {
          input = emptyInput();
          return runCommand(cmd, text);
        }
        historyStore.push(text);
        if (!api?.available?.()) {
          status = 'No agent engine connected: cannot send messages';
          return draw();
        }
        if (sending) return;
        sending = true;
        const wasActive = isActive();
        const canRedirect = wasActive && typeof api.stopSession === 'function';
        const optimisticTurn = { role: 'user', text, afterIndex: dbTurns.length };
        pendingTurns = [...pendingTurns, optimisticTurn];
        displayedTurns = [...dbTurns, ...pendingTurns];
        startingTurnCount = dbTurns.length;
        setStarting(true);
        schedulePoll();
        input = emptyInput();
        status = canRedirect ? 'Redirecting…' : '';
        scroll = 0;
        draw();
        try {
          if (canRedirect) {
            await api.stopSession(id);
          }
          await api.sendMessage(id, text);
          await syncQueue();
          status = '';
          scroll = 0;
        } catch (err) {
          if (optimisticTurn) {
            pendingTurns = pendingTurns.filter((p) => p !== optimisticTurn);
            setStarting(false);
            schedulePoll();
          }
          input = emptyInput(text);
          status = `Not sent: ${err?.message ?? err}`;
        } finally {
          sending = false;
          syncFromDb();
          draw();
        }
        return;
      }
      if (res.handled) {
        status = status.startsWith('Relie is not running') ? status : '';
        draw();
      }
    };
    stdin.on('keypress', onKey);
  });
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
