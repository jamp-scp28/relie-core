/**
 * Persistent prompt history store and pure fuzzy-searchable history picker.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fuzzyScore, isEscapeKey } from './input.mjs';
import { fitRow, highlightRow } from './views/style.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
};

const DEFAULT_MAX = 200;
const DEFAULT_WIDTH = 80;
const DEFAULT_MAX_ROWS = 8;

export function defaultHistoryPath() {
  return path.join(os.homedir(), '.relie-core', 'prompt-history.json');
}

function normalizeEntries(raw, max) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

function loadHistory(file, max) {
  if (!file) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeEntries(data, max);
  } catch {
    return [];
  }
}

/**
 * Creates a prompt history store (newest first).
 * When `file` is null, operates in memory only.
 */
export function createHistoryStore({ file = null, max = DEFAULT_MAX } = {}) {
  const limit = Number.isFinite(max) && max >= 0 ? Math.floor(max) : DEFAULT_MAX;
  let entries = loadHistory(file, limit);

  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(entries));
    } catch {
      // Best effort: history persistence must never throw or block the UI.
    }
  };

  return {
    list() {
      return [...entries];
    },
    push(text) {
      const trimmed = typeof text === 'string' ? text.trim() : String(text ?? '').trim();
      if (!trimmed || limit === 0) return;
      entries = [trimmed, ...entries.filter((e) => e !== trimmed)].slice(0, limit);
      save();
    },
  };
}

function clampSel(sel, length) {
  if (length <= 0) return 0;
  const n = Number.isFinite(sel) ? Math.floor(sel) : 0;
  return Math.max(0, Math.min(length - 1, n));
}

function rankEntries(entries, query) {
  const q = String(query ?? '');
  if (!q) return entries;
  return entries
    .map((text) => ({ text, score: fuzzyScore(q, text) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.text);
}

/** Creates initial pure state for the history picker. */
export function historyPicker(entries = []) {
  const normalized = Array.isArray(entries)
    ? entries.filter((e) => typeof e === 'string' && e.trim().length > 0)
    : [];
  return {
    entries: normalized,
    query: '',
    sel: 0,
  };
}

function normalizeKeyName(str, key) {
  if (isEscapeKey(str, key)) return 'escape';
  if (key && typeof key === 'object') {
    if (key.sequence === '\x1b[A' || key.sequence === '\x1bOA') return 'up';
    if (key.sequence === '\x1b[B' || key.sequence === '\x1bOB') return 'down';
    if (key.name) return key.name;
    if (key.sequence === '\r' || key.sequence === '\n') return 'return';
    if (key.sequence === '\x7f' || key.sequence === '\b') return 'backspace';
  }
  if (str === '\x1b[A' || str === '\x1bOA') return 'up';
  if (str === '\x1b[B' || str === '\x1bOB') return 'down';
  if (str === '\r' || str === '\n') return 'return';
  if (str === '\x7f' || str === '\b') return 'backspace';
  return undefined;
}

function isPrintable(str, key) {
  if (key?.ctrl || key?.meta) return false;
  if (typeof str !== 'string' || str.length === 0) return false;
  return !/[\x00-\x1f\x7f]/.test(str);
}

/**
 * Pure key handler for the history picker.
 * Returns `{ state, pick?, cancel? }`.
 */
export function historyPickerKey(state, str, key = {}) {
  const st = state ?? historyPicker();
  const name = normalizeKeyName(str, key);

  if (name === 'escape') {
    return { state: st, cancel: true };
  }

  const items = rankEntries(st.entries ?? [], st.query ?? '');
  const sel = clampSel(st.sel, items.length);

  if (name === 'return' || name === 'enter') {
    if (items.length === 0) return { state: st };
    return { state: st, pick: items[sel] };
  }

  if (name === 'up') {
    if (items.length === 0) return { state: st };
    const nextSel = Math.max(0, sel - 1);
    return { state: nextSel === st.sel ? st : { ...st, sel: nextSel } };
  }

  if (name === 'down') {
    if (items.length === 0) return { state: st };
    const nextSel = Math.min(items.length - 1, sel + 1);
    return { state: nextSel === st.sel ? st : { ...st, sel: nextSel } };
  }

  if (name === 'backspace') {
    const query = String(st.query ?? '');
    if (query.length === 0) return { state: st };
    return { state: { ...st, query: query.slice(0, -1), sel: 0 } };
  }

  if (isPrintable(str, key)) {
    const query = `${st.query ?? ''}${str}`;
    return { state: { ...st, query, sel: 0 } };
  }

  return { state: st };
}

/** Renders the history picker as a multi-line string fitted to `width` and `maxRows`. */
export function renderHistoryPicker(state, { width = DEFAULT_WIDTH, maxRows = DEFAULT_MAX_ROWS } = {}) {
  const st = state ?? historyPicker();
  const w = Number.isFinite(width) && width > 0 ? Math.floor(width) : DEFAULT_WIDTH;
  const rowsLimit = Number.isFinite(maxRows) && maxRows > 0 ? Math.floor(maxRows) : DEFAULT_MAX_ROWS;
  const query = String(st.query ?? '');
  const items = rankEntries(st.entries ?? [], query);
  const sel = clampSel(st.sel, items.length);

  const queryPart = query
    ? `${ANSI.cyan}${query}${ANSI.reset}`
    : `${ANSI.dim}type to filter${ANSI.reset}`;
  const header = fitRow(
    `${ANSI.bold}History${ANSI.reset} (${items.length}) · ${queryPart} ${ANSI.dim}· ↑/↓ · Enter · Esc${ANSI.reset}`,
    w,
  );

  if (items.length === 0) {
    const msg = st.entries?.length ? '(no matches)' : '(no history)';
    return [header, fitRow(`  ${ANSI.dim}${msg}${ANSI.reset}`, w)].join('\n');
  }

  let start = 0;
  if (items.length > rowsLimit) {
    start = Math.max(0, Math.min(sel - Math.floor(rowsLimit / 2), items.length - rowsLimit));
  }
  const visible = items.slice(start, start + rowsLimit);

  const lines = [header];
  visible.forEach((entry, idx) => {
    const absoluteIdx = start + idx;
    const oneLine = entry.replace(/\s+/g, ' ');
    const prefix = absoluteIdx === sel ? '> ' : '  ';
    const raw = `${prefix}${oneLine}`;
    lines.push(absoluteIdx === sel ? highlightRow(raw, w) : fitRow(raw, w));
  });

  return lines.join('\n');
}
