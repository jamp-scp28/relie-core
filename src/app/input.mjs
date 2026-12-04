/**
 * A one-line prompt input with `/skill` and `@mention` completion, shared by the
 * cockpit's New-session composer and the chat window. Pure: keys in, state out.
 *
 * State: { text, sel, dismissed }
 *  - `sel`: highlighted suggestion index
 *  - `dismissed`: start index of a token whose popup the user closed with Esc
 * Sources: { slash: [{ name, hint }], at: [{ name, hint }] }
 */

import { stringWidth, wrap } from './term/width.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  cyan: '\x1b[36m',
};

export const MAX_SUGGESTIONS = 8;

/**
 * Options for `readline.emitKeypressEvents(stream, { ...KEYPRESS_OPTS })`.
 * Node waits 500ms by default to tell a bare Esc from the start of an escape
 * sequence, which makes Esc feel laggy; 50ms is plenty for terminal sequences.
 * Pass a copy: readline mutates the object it is given.
 */
export const KEYPRESS_OPTS = Object.freeze({ escapeCodeTimeout: 50 });

/**
 * True when a keypress is a bare Escape, however it arrived: readline's
 * `{ name: 'escape' }` (with or without `meta`, which Node sets on a doubled
 * `\x1b\x1b`), or the raw `\x1b` / `\x1b\x1b` string. Arrow keys and other
 * CSI/SS3 sequences (`\x1b[A`, `\x1bOA`) are not Escape.
 */
export function isEscapeKey(str, key) {
  if (key && typeof key === 'object') {
    if (key.name === 'escape') return true;
    const seq = typeof key.sequence === 'string' ? key.sequence : '';
    if (seq === '\x1b' || seq === '\x1b\x1b') return true;
    if (key.name || seq) return false;
  }
  if (typeof key === 'string' && (key === '\x1b' || key === '\x1b\x1b' || key === 'escape')) return true;
  return str === '\x1b' || str === '\x1b\x1b';
}

const CSI_U_SPECIAL = {
  9: ['tab', '\t'],
  13: ['return', '\r'],
  27: ['escape', '\x1b'],
  32: ['space', ' '],
  127: ['backspace', '\x7f'],
};

/**
 * Turns terminal "extended key" reports back into the plain (str, key) pair readline gives
 * for ordinary typing. A claude/agy CLI that ran in this terminal can leave it in the kitty
 * keyboard protocol (CSI-u), where Shift+X arrives as `ESC[120;2u`; readline cannot parse
 * that, so shifted shortcuts (X, W, R...) silently stopped working.
 * Anything that is not a CSI-u report is returned unchanged.
 */
export function decodeExtendedKey(str, key) {
  const seq = typeof key?.sequence === 'string' ? key.sequence : (typeof str === 'string' ? str : '');
  const m = /^\x1b\[(\d+)(?::\d*)*(?:;(\d+)(?::\d+)?)?(?:;[\d:]*)?u$/.exec(seq);
  if (!m) return [str, key];
  const code = Number.parseInt(m[1], 10);
  const mods = Math.max(0, (Number.parseInt(m[2] ?? '1', 10) || 1) - 1);
  const shift = Boolean(mods & 1);
  const meta = Boolean(mods & 2);
  const ctrl = Boolean(mods & 4);
  const special = CSI_U_SPECIAL[code];
  if (special) {
    return [special[1], { name: special[0], sequence: special[1], shift, ctrl, meta }];
  }
  if (!Number.isFinite(code) || code < 32 || code > 0x10ffff) return [str, key];
  let ch = String.fromCodePoint(code);
  if (shift && ch.toLowerCase() !== ch.toUpperCase()) ch = ch.toUpperCase();
  const lower = ch.toLowerCase();
  const name = /^[a-z0-9]$/.test(lower) ? lower : undefined;
  return [ctrl || meta ? undefined : ch, { name, sequence: ch, shift: shift || ch !== lower, ctrl, meta }];
}

/**
 * Written when a TUI takes (or takes back) the terminal: turns off the kitty keyboard
 * protocol (`CSI = 0 ; 1 u`, plus a few stack pops) and xterm modifyOtherKeys (`CSI > 4 m`)
 * in case a CLI that ran here left them on. Terminals that don't know them ignore them.
 */
export const RESET_KEY_MODES = '\x1b[=0;1u\x1b[<u\x1b[<u\x1b[<u\x1b[>4m';

export function emptyInput(text = '') {
  return { text, sel: 0, dismissed: -1 };
}

/** The `/` or `@` token being typed at the end of `text`, or null. */
export function currentToken(text) {
  const s = String(text ?? '');
  const m = /(^|\s)([/@])([^\s/@]*)$/.exec(s);
  if (!m) return null;
  const start = m.index + m[1].length;
  return { trigger: m[2], query: m[3], start };
}

/**
 * Scores `name` against `query`: prefix > word-start > substring > subsequence.
 * Returns -1 when it doesn't match at all.
 */
export function fuzzyScore(query, name) {
  const q = String(query ?? '').toLowerCase();
  const n = String(name ?? '').toLowerCase();
  if (!q) return 1;
  if (n.startsWith(q)) return 1000 - n.length;
  const wordIdx = n.search(new RegExp(`[-_ .]${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  if (wordIdx >= 0) return 700 - wordIdx;
  const sub = n.indexOf(q);
  if (sub >= 0) return 500 - sub;
  let i = 0;
  for (const ch of n) {
    if (ch === q[i]) i += 1;
    if (i === q.length) return 100 - n.length;
  }
  return -1;
}

/** The suggestions for the token at the end of `state.text` (empty when no popup should show). */
export function suggestions(state, sources = {}) {
  const tok = currentToken(state?.text);
  if (!tok || tok.start === state?.dismissed) return { token: null, items: [] };
  const pool = tok.trigger === '/' ? sources.slash ?? [] : sources.at ?? [];
  const seen = new Set();
  const items = pool
    .map((it) => ({ ...it, score: fuzzyScore(tok.query, it.name) }))
    .filter((it) => {
      if (it.score < 0) return false;
      const key = it.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, MAX_SUGGESTIONS);
  // An exact, complete match with nothing else to offer needs no popup.
  if (items.length === 1 && items[0].name.toLowerCase() === tok.query.toLowerCase()) {
    return { token: tok, items: [] };
  }
  return { token: tok, items };
}

function accept(state, token, item) {
  const text = `${state.text.slice(0, token.start)}${token.trigger}${item.name} `;
  return { ...state, text, sel: 0, dismissed: -1 };
}

function isPrintable(str, key) {
  if (key?.ctrl || key?.meta) return false;
  if (typeof str !== 'string' || str.length === 0) return false;
  // Pasted text arrives as one chunk; keep it but flatten newlines.
  return !/^[\x00-\x1f\x7f]$/.test(str);
}

/**
 * Handles one keypress. Returns { state, submit?, cancel?, handled }.
 * `handled: false` means the key is not an input key (the caller may use it).
 */
export function inputKey(state, str, key = {}, sources = {}) {
  const st = state ?? emptyInput();
  const { token, items } = suggestions(st, sources);
  const popup = items.length > 0;
  const name = isEscapeKey(str, key) ? 'escape' : key?.name;

  if (popup) {
    if (name === 'up') {
      return { state: { ...st, sel: (st.sel - 1 + items.length) % items.length }, handled: true };
    }
    if (name === 'down') {
      return { state: { ...st, sel: (st.sel + 1) % items.length }, handled: true };
    }
    if (name === 'tab' || name === 'return' || name === 'enter') {
      const item = items[Math.min(st.sel, items.length - 1)];
      return { state: accept(st, token, item), handled: true };
    }
    if (name === 'escape') {
      return { state: { ...st, dismissed: token.start, sel: 0 }, handled: true };
    }
  }

  if (name === 'return' || name === 'enter') {
    if (key?.shift || key?.meta) {
      return { state: { ...st, text: `${st.text}\n`, sel: 0 }, handled: true };
    }
    return { state: st, submit: st.text.trim(), handled: true };
  }
  if (key?.ctrl && name === 'j') {
    return { state: { ...st, text: `${st.text}\n`, sel: 0 }, handled: true };
  }
  if (name === 'escape') {
    return { state: st, cancel: true, handled: true };
  }
  if (name === 'backspace') {
    return { state: { ...st, text: st.text.slice(0, -1), sel: 0 }, handled: true };
  }
  if (key?.ctrl && name === 'u') {
    return { state: emptyInput(), handled: true };
  }
  if (key?.ctrl && (name === 'w' || name === 'backspace')) {
    const text = st.text.replace(/\s*\S+\s*$/, '');
    return { state: { ...st, text, sel: 0 }, handled: true };
  }
  if (isPrintable(str, key)) {
    const text = st.text + str.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // Typing past a dismissed token re-enables completion for the next one.
    return { state: { ...st, text, sel: 0 }, handled: true };
  }
  return { state: st, handled: false };
}

function clip(text, width) {
  const s = String(text ?? '');
  if (s.length <= width) return s;
  return `${s.slice(0, Math.max(0, width - 1))}…`;
}

function wrapInputParagraph(line, avail) {
  if (line.length <= avail) return [line];
  const rows = [];
  let rest = line;
  while (rest.length > avail) {
    const slice = rest.slice(0, avail);
    const spaceIdx = slice.lastIndexOf(' ');
    if (spaceIdx > 0) {
      rows.push(rest.slice(0, spaceIdx));
      rest = rest.slice(spaceIdx + 1);
    } else {
      rows.push(slice);
      rest = rest.slice(avail);
    }
  }
  rows.push(rest);
  return rows;
}

/**
 * Renders the input box wrapped across multiple rows (up to `maxRows`) with a block cursor
 * on the last row, keeping the bottom rows visible when the input exceeds `maxRows`.
 */
export function renderInputLines(state, { width = 80, prompt = '› ', placeholder = '', maxRows = 6 } = {}) {
  const text = state?.text ?? '';
  const promptStr = String(prompt ?? '› ');
  const avail = Math.max(10, Math.floor(width || 80) - promptStr.length - 1);
  if (!text && placeholder) {
    return [`${ANSI.bold}${promptStr}${ANSI.reset}${ANSI.reverse} ${ANSI.reset}${ANSI.dim}${clip(placeholder, avail - 1)}${ANSI.reset}`];
  }
  const paragraphs = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const allRows = paragraphs
    .flatMap((p) => wrapInputParagraph(p.replace(/\t/g, '    '), avail))
    .flatMap((row) => (stringWidth(row) <= avail ? [row] : wrap(row, avail)));
  const limit = Number.isFinite(maxRows) && maxRows > 0 ? Math.floor(maxRows) : allRows.length;
  const hidden = Math.max(0, allRows.length - limit);
  const visible = hidden > 0 ? allRows.slice(hidden) : allRows;
  const indent = ' '.repeat(promptStr.length);
  const scrollPrompt = `↑${' '.repeat(Math.max(0, promptStr.length - 1))}`;

  return visible.map((row, idx) => {
    const prefix =
      idx === 0
        ? hidden > 0
          ? `${ANSI.dim}${scrollPrompt}${ANSI.reset}`
          : `${ANSI.bold}${promptStr}${ANSI.reset}`
        : indent;
    const cursor = idx === visible.length - 1 ? `${ANSI.reverse} ${ANSI.reset}` : '';
    return `${prefix}${row}${cursor}`;
  });
}

/** Renders the input line(s) (with a block cursor) wrapped to `width`. */
export function renderInputLine(state, opts = {}) {
  return renderInputLines(state, opts).join('\n');
}

/** Renders the suggestion popup lines (empty array when closed). */
export function renderSuggestions(state, sources = {}, { width = 80 } = {}) {
  const { token, items } = suggestions(state, sources);
  if (!token || items.length === 0) return [];
  const sel = Math.min(state.sel ?? 0, items.length - 1);
  const label = token.trigger === '/' ? 'skills' : 'mentions';
  const lines = [`${ANSI.dim}  ${label} · ↑/↓ pick · Tab/Enter insert · Esc close${ANSI.reset}`];
  items.forEach((it, i) => {
    const head = `${token.trigger}${it.name}`;
    const hint = it.hint ? `  ${clip(it.hint, Math.max(0, width - head.length - 8))}` : '';
    const row = `  ${i === sel ? '>' : ' '} ${head}${ANSI.dim}${hint}${ANSI.reset}`;
    lines.push(i === sel ? `${ANSI.reverse}${ANSI.cyan}${row}${ANSI.reset}` : row);
  });
  return lines;
}

/** Builds completion sources from Relie API lists and the DB's project names. */
export function buildSources({ skills = [], links = [], plugins = [], projects = [] } = {}) {
  const slash = skills
    .filter((s) => s?.name && !s.userOnly)
    .map((s) => ({ name: s.name, hint: firstSentence(s.description) }));
  const at = [
    ...links.filter((l) => l?.name).map((l) => ({ name: l.name, hint: `repo · ${l.path ?? ''}` })),
    ...plugins
      .filter((p) => p?.mention && p.enabled !== false)
      .map((p) => ({ name: String(p.mention).replace(/^@/, ''), hint: `plugin · ${p.name}` })),
    ...projects.filter(Boolean).map((p) => ({ name: p, hint: 'project' })),
  ];
  return { slash, at };
}

function firstSentence(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  const cut = s.search(/[.!?](\s|$)/);
  return cut > 0 ? s.slice(0, cut + 1) : s;
}
