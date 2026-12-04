import { renderMarkdownCached, stripAnsi } from '../markdown.mjs';
import { stringWidth, wrap } from '../term/width.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
};

const HEADER_LINES = 2;
const FOOTER_LINES = 2;
const DEFAULT_WIDTH = 80;
const DEFAULT_HEIGHT = 24;

/**
 * Word-wraps plain text into lines no wider than `width`.
 * Preserves explicit newlines and hard-wraps words longer than `width`.
 */
export function wrapText(text, width) {
  const maxW = Math.max(1, Math.floor(width || DEFAULT_WIDTH));
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  const paragraphs = raw.split('\n');
  const out = [];

  for (const para of paragraphs) {
    if (para.length === 0) {
      out.push('');
      continue;
    }

    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push('');
      continue;
    }

    let line = '';
    for (const word of words) {
      if (word.length > maxW) {
        if (line.length > 0) {
          out.push(line);
          line = '';
        }
        for (let i = 0; i < word.length; i += maxW) {
          const chunk = word.slice(i, i + maxW);
          if (chunk.length === maxW) {
            out.push(chunk);
          } else {
            line = chunk;
          }
        }
        continue;
      }

      if (line.length === 0) {
        line = word;
      } else if (line.length + 1 + word.length <= maxW) {
        line += ` ${word}`;
      } else {
        out.push(line);
        line = word;
      }
    }

    if (line.length > 0) {
      out.push(line);
    }
  }

  return out;
}

// Each role gets a gutter instead of a label line: user turns carry a coloured bar on every line so
// they read as one block; other roles get a single quiet marker on their first line.
const ROLE_GUTTERS = {
  user: { first: '▎ ', rest: '▎ ', color: ANSI.cyan, every: true },
  assistant: { first: '● ', rest: '  ', color: ANSI.dim },
  agent: { first: '● ', rest: '  ', color: ANSI.dim },
  system: { first: '· ', rest: '  ', color: ANSI.yellow },
  tool: { first: '· ', rest: '  ', color: ANSI.magenta },
};

function gutterFor(role) {
  return ROLE_GUTTERS[String(role || '').toLowerCase()] ?? ROLE_GUTTERS.system;
}

// Context blocks Relie appends to a user prompt for the agent (goal recap, approved step, worker brief).
// They always run to the end of the message, so everything from the first one on is hidden.
const RELIE_CONTEXT_MARKERS = [
  '[A new chat the user started for the goal',
  '[This is a next step the user approved',
  '[An approved next step for this goal',
  '[Parallel batch worker',
];

/** Drops the Relie-injected context tail from a user prompt; text that is only context is kept as is. */
export function stripRelieContext(text) {
  const raw = String(text ?? '');
  let cut = -1;
  for (const marker of RELIE_CONTEXT_MARKERS) {
    const i = raw.indexOf(`\n\n${marker}`);
    if (i > 0 && (cut === -1 || i < cut)) cut = i;
  }
  if (cut === -1) return raw;
  const kept = raw.slice(0, cut).trimEnd();
  return kept || raw;
}

/** Replies are stored as `assistant` by this runner and as `agent` by the Relie server. */
export function isReplyRole(role) {
  const r = String(role ?? '').toLowerCase();
  return r === 'assistant' || r === 'agent';
}

/**
 * Re-wraps a rendered line that is wider than the terminal (emoji and CJK take two columns, tabs
 * expand): a line the terminal wraps by itself shifts the whole frame and hides other rows.
 */
export function fitLine(line, width) {
  const text = String(line ?? '').replace(/\t/g, '    ');
  return stringWidth(text) <= width ? [text] : wrap(text, width);
}

function renderTurnLines(turn, contentWidth, mdOpts) {
  const role = String(turn?.role ?? '').toLowerCase();
  const gutter = gutterFor(role);
  const body = role === 'user' ? stripRelieContext(turn?.text) : turn?.text ?? '';
  const wrapped = renderMarkdownCached(body, contentWidth, mdOpts)
    .split('\n')
    .flatMap((line) => fitLine(line, contentWidth));
  while (wrapped.length > 1 && wrapped[wrapped.length - 1] === '') wrapped.pop();
  return wrapped.map((w, j) => {
    if (j === 0) return `${gutter.color}${gutter.first}${ANSI.reset}${w}`;
    if (gutter.every) return `${gutter.color}${gutter.rest}${ANSI.reset}${w}`;
    return w === '' ? '' : `${gutter.rest}${w}`;
  });
}

/**
 * A per-window memo for `buildTranscriptLines`. Rendered lines are kept per turn (keyed by role
 * and text) for one width/baseDirs, so a redraw only renders turns it has not seen. The shared
 * markdown LRU cannot do this for long chats: a full in-order pass over more turns than it holds
 * evicts every entry before it is reused, so each frame re-rendered the whole history.
 */
export function createTranscriptCache() {
  return { layout: null, turns: new Map(), lastList: null, lastLength: -1, lastLines: null, lastOffsets: null };
}

function buildTranscriptLayout(turns, width = DEFAULT_WIDTH, { baseDirs, cache } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  if (list.length === 0) {
    return { lines: [`${ANSI.dim}(no turns)${ANSI.reset}`], offsets: [] };
  }

  const contentWidth = Math.max(1, Math.floor(width || DEFAULT_WIDTH) - 2);
  const mdOpts = baseDirs !== undefined ? { baseDirs } : undefined;

  if (cache) {
    const layout = `${contentWidth}\0${JSON.stringify(baseDirs ?? null)}`;
    if (cache.layout !== layout) {
      cache.layout = layout;
      cache.turns = new Map();
      cache.lastList = null;
      cache.lastOffsets = null;
    }
    // Same array, same length: nothing to re-render (the chat keeps turn arrays stable between polls).
    if (cache.lastList === list && cache.lastLength === list.length && cache.lastLines && cache.lastOffsets) {
      return { lines: cache.lastLines, offsets: cache.lastOffsets };
    }
  }

  const lines = [];
  const offsets = [];
  const used = cache ? new Map() : null;
  for (let i = 0; i < list.length; i += 1) {
    offsets.push(lines.length);
    const turn = list[i] ?? {};
    let turnLines;
    if (cache) {
      const key = `${turn.role ?? ''}\0${turn.text ?? ''}`;
      turnLines = used.get(key) ?? cache.turns.get(key);
      if (!turnLines) turnLines = renderTurnLines(turn, contentWidth, mdOpts);
      used.set(key, turnLines);
    } else {
      turnLines = renderTurnLines(turn, contentWidth, mdOpts);
    }
    for (const line of turnLines) lines.push(line);
    if (i < list.length - 1) {
      lines.push('');
    }
  }

  if (cache) {
    cache.turns = used; // keep only turns still on screen, so the memo never outgrows the chat
    cache.lastList = list;
    cache.lastLength = list.length;
    cache.lastLines = lines;
    cache.lastOffsets = offsets;
  }
  return { lines, offsets };
}

/**
 * Builds the wrapped body lines for a list of turns, each marked by its role gutter.
 * With `cache` (from `createTranscriptCache`) the result is memoized: treat it as read-only.
 */
export function buildTranscriptLines(turns, width = DEFAULT_WIDTH, opts = {}) {
  return buildTranscriptLayout(turns, width, opts ?? {}).lines;
}

/**
 * Returns the 0-based starting line index in `buildTranscriptLines` for each turn.
 */
export function findTurnOffsets(turns, width = DEFAULT_WIDTH, opts = {}) {
  return buildTranscriptLayout(turns, width, opts ?? {}).offsets;
}

/**
 * Returns 0-based indices of lines whose visible text matches `query` (case-insensitive).
 */
export function findTranscriptMatches(lines, query) {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const needle = String(query ?? '').toLowerCase();
  if (!needle) return [];
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const plain = stripAnsi(lines[i] ?? '').toLowerCase();
    if (plain.includes(needle)) {
      matches.push(i);
    }
  }
  return matches;
}

/**
 * Returns the text of the latest non-empty assistant turn, or `''` if none exists.
 */
export function lastAssistantReply(turns) {
  const list = Array.isArray(turns) ? turns : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const turn = list[i];
    if (!isReplyRole(turn?.role)) continue;
    const text = String(turn?.text ?? '');
    if (text.trim()) return text;
  }
  return '';
}

function truncatePlain(str, maxWidth) {
  const text = String(str ?? '');
  if (text.length <= maxWidth) return text;
  if (maxWidth <= 1) return text.slice(0, maxWidth);
  return `${text.slice(0, maxWidth - 1)}…`;
}

/**
 * Pure renderer for the session transcript view.
 * Returns an ANSI frame string with header (title/engine/status),
 * word-wrapped turns marked by role gutters, and footer.
 */
export function renderTranscript({
  session = {},
  turns = [],
  scroll = 0,
  height = DEFAULT_HEIGHT,
  width = DEFAULT_WIDTH,
  baseDirs,
} = {}) {
  const w = Math.max(10, Math.floor(width || DEFAULT_WIDTH));
  const h = Math.max(HEADER_LINES + FOOTER_LINES + 1, Math.floor(height || DEFAULT_HEIGHT));
  const bodyHeight = h - HEADER_LINES - FOOTER_LINES;

  const title = session?.shortTitle || session?.title || session?.id || 'Untitled';
  const engine = session?.engine ?? 'unknown';
  const status = session?.status ?? 'unknown';
  const meta = `[${engine}] (${status})`;
  const maxTitleWidth = Math.max(1, w - meta.length - 1);
  const clippedTitle = truncatePlain(title, maxTitleWidth);

  const rule = `${ANSI.dim}${'─'.repeat(w)}${ANSI.reset}`;
  const header = [
    `${ANSI.bold}${clippedTitle}${ANSI.reset} ${ANSI.dim}${meta}${ANSI.reset}`,
    rule,
  ];

  const allBody = buildTranscriptLines(turns, w, { baseDirs: baseDirs ?? session?.dirs });
  const maxScroll = Math.max(0, allBody.length - bodyHeight);
  const clampedScroll = Math.max(0, Math.min(Math.floor(scroll || 0), maxScroll));
  const visibleBody = allBody.slice(clampedScroll, clampedScroll + bodyHeight);
  while (visibleBody.length < bodyHeight) {
    visibleBody.push('');
  }

  const footerHint = truncatePlain('↑/↓ scroll · Enter chat · w window · X close · Esc', w);
  const footer = [
    rule,
    `${ANSI.dim}${footerHint}${ANSI.reset}`,
  ];

  return [...header, ...visibleBody, ...footer].join('\n');
}

/**
 * Pure key handler for the transcript view.
 * Returns the next state, `{ back: true }` on Escape, or `{ closeSession: true }` on `X`.
 */
export function transcriptKey(state = {}, key = {}) {
  const name = typeof key === 'string' ? key : key?.name;
  const sequence = typeof key === 'string' ? key : (typeof key === 'object' && key !== null ? key.sequence : undefined);
  const shift = typeof key === 'object' && key !== null ? Boolean(key.shift) : false;

  if (name === 'escape' || sequence === '\x1b') {
    return { back: true };
  }
  if (sequence === 'X' || name === 'X' || (name === 'x' && shift)) {
    return { closeSession: true };
  }

  const currentScroll = Math.max(0, Math.floor(state?.scroll ?? 0));
  const h = Math.max(HEADER_LINES + FOOTER_LINES + 1, Math.floor(state?.height ?? DEFAULT_HEIGHT));
  const bodyHeight = h - HEADER_LINES - FOOTER_LINES;
  const pageStep = Math.max(1, Math.floor(state?.pageSize ?? bodyHeight));

  let maxScroll = state?.maxScroll;
  if (typeof maxScroll !== 'number') {
    if (Array.isArray(state?.turns)) {
      const w = Math.max(10, Math.floor(state?.width ?? DEFAULT_WIDTH));
      maxScroll = Math.max(0, buildTranscriptLines(state.turns, w).length - bodyHeight);
    } else {
      maxScroll = Number.POSITIVE_INFINITY;
    }
  }

  let nextScroll = currentScroll;
  if (name === 'up') {
    nextScroll = currentScroll - 1;
  } else if (name === 'down') {
    nextScroll = currentScroll + 1;
  } else if (name === 'pageup') {
    nextScroll = currentScroll - pageStep;
  } else if (name === 'pagedown') {
    nextScroll = currentScroll + pageStep;
  } else if (name === 'home') {
    nextScroll = 0;
  } else if (name === 'end' && Number.isFinite(maxScroll)) {
    nextScroll = maxScroll;
  } else {
    return state;
  }

  const clamped = Math.max(0, Math.min(nextScroll, maxScroll));
  return { ...state, scroll: clamped };
}
