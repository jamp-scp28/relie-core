/**
 * Pure command palette: builds searchable items from goals, sessions, and actions,
 * filters/ranks them with `fuzzyScore`, handles keypresses, and renders an ANSI frame.
 */

import { fuzzyScore, isEscapeKey } from './input.mjs';
import { fitRow, highlightRow } from './views/style.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
};

const DEFAULT_WIDTH = 80;
const DEFAULT_HEIGHT = 24;
const HEADER_LINES = 2;
const FOOTER_LINES = 2;

export const PALETTE_FOOTER_HINT = '↑↓ select · Enter open · Esc close';

function oneLine(s) {
  return String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
}

function normalizeItem(raw, defaultKind) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = oneLine(raw.kind || defaultKind || 'action').toLowerCase();
  const label = oneLine(raw.label ?? raw.title ?? raw.name ?? raw.id ?? '');
  if (!label) return null;
  const hint = oneLine(raw.hint ?? raw.subtitle ?? raw.shortcut ?? raw.project ?? raw.status ?? '');
  const id = raw.id ?? raw.name ?? label;
  return {
    kind,
    id,
    label,
    hint,
    item: raw.item ?? raw,
  };
}

/**
 * Build a flat list of palette items from `{ goals, sessions, actions }`.
 *
 * @param {{ goals?: Array<object>, sessions?: Array<object>, actions?: Array<object> }} [sources]
 * @returns {Array<{ kind: string, id: string | number, label: string, hint: string, item: object }>}
 */
export function buildPaletteItems({ goals = [], sessions = [], actions = [] } = {}) {
  const out = [];
  const pushAll = (list, kind) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const normalized = normalizeItem(raw, kind);
      if (normalized) out.push(normalized);
    }
  };
  pushAll(goals, 'goal');
  pushAll(sessions, 'session');
  pushAll(actions, 'action');
  return out;
}

/**
 * Create initial palette state for the given items.
 *
 * @param {Array<object>} [items]
 * @returns {{ items: Array<object>, query: string, cursor: number }}
 */
export function paletteState(items = []) {
  return {
    items: Array.isArray(items) ? items.filter(Boolean) : [],
    query: '',
    cursor: 0,
  };
}

/**
 * Filter and score palette items against `query` using `fuzzyScore`.
 *
 * @param {Array<object>} items
 * @param {string} [query]
 * @returns {Array<object>}
 */
export function filterPaletteItems(items = [], query = '') {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? '').trim();
  if (!q) return list;

  const scored = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const label = String(it?.label ?? it?.title ?? it?.name ?? '');
    const labelScore = fuzzyScore(q, label);
    if (labelScore >= 0) {
      scored.push({ item: it, labelMatch: 1, score: labelScore, idx: i });
      continue;
    }
    const rawId = it?.id ?? it?.name;
    const idTag = rawId != null && String(rawId) !== '' ? `#${rawId}` : '';
    const hint = String(it?.hint ?? it?.subtitle ?? it?.shortcut ?? it?.project ?? it?.status ?? '');
    const kind = String(it?.kind ?? '');
    const bestOther = Math.max(
      idTag ? fuzzyScore(q, idTag) : -1,
      hint ? fuzzyScore(q, hint) : -1,
      kind ? fuzzyScore(q, kind) : -1,
    );
    if (bestOther >= 0) {
      scored.push({ item: it, labelMatch: 0, score: bestOther, idx: i });
    }
  }
  scored.sort((a, b) => b.labelMatch - a.labelMatch || b.score - a.score || a.idx - b.idx);
  return scored.map((entry) => entry.item);
}

function clampCursor(cursor, length) {
  if (length <= 0) return 0;
  const n = Number.isFinite(cursor) ? Math.floor(cursor) : 0;
  return Math.max(0, Math.min(length - 1, n));
}

function isPrintable(str, key) {
  if (key?.ctrl || key?.meta) return false;
  if (typeof str !== 'string' || str.length === 0) return false;
  return !/^[\x00-\x1f\x7f]$/.test(str);
}

/**
 * Pure keypress handler for the command palette.
 * Returns `{ state, pick, cancel }`.
 *
 * @param {{ items?: Array<object>, query?: string, cursor?: number }} [state]
 * @param {string} [str]
 * @param {object} [key]
 * @returns {{ state: object, pick: object | null, cancel: boolean }}
 */
export function paletteKey(state = paletteState(), str = '', key = {}) {
  const st = state && typeof state === 'object' ? state : paletteState();
  const items = Array.isArray(st.items) ? st.items : [];
  const query = typeof st.query === 'string' ? st.query : '';
  const filtered = filterPaletteItems(items, query);
  const cursor = clampCursor(st.cursor ?? 0, filtered.length);

  if (isEscapeKey(str, key)) {
    return { state: st, pick: null, cancel: true };
  }

  const name = typeof key === 'object' && key ? key.name : undefined;

  if (key?.ctrl && name === 'c') {
    return { state: st, pick: null, cancel: true };
  }

  if (name === 'return' || name === 'enter' || str === '\r' || str === '\n') {
    const pick = filtered[cursor] ?? null;
    return { state: st, pick, cancel: false };
  }

  if (
    name === 'up' ||
    str === '\x1b[A' ||
    str === '\x1bOA' ||
    (key?.ctrl && name === 'p')
  ) {
    if (filtered.length === 0) return { state: st, pick: null, cancel: false };
    const nextCursor = (cursor - 1 + filtered.length) % filtered.length;
    return {
      state: { ...st, items, query, cursor: nextCursor },
      pick: null,
      cancel: false,
    };
  }

  if (
    name === 'down' ||
    str === '\x1b[B' ||
    str === '\x1bOB' ||
    (key?.ctrl && name === 'n')
  ) {
    if (filtered.length === 0) return { state: st, pick: null, cancel: false };
    const nextCursor = (cursor + 1) % filtered.length;
    return {
      state: { ...st, items, query, cursor: nextCursor },
      pick: null,
      cancel: false,
    };
  }

  if (name === 'backspace' || str === '\x7f' || str === '\b') {
    if (query.length === 0) return { state: st, pick: null, cancel: false };
    const chars = Array.from(query);
    const nextQuery = chars.slice(0, -1).join('');
    return {
      state: { ...st, items, query: nextQuery, cursor: 0 },
      pick: null,
      cancel: false,
    };
  }

  if (key?.ctrl && name === 'u') {
    if (query.length === 0 && cursor === 0) return { state: st, pick: null, cancel: false };
    return {
      state: { ...st, items, query: '', cursor: 0 },
      pick: null,
      cancel: false,
    };
  }

  if (key?.ctrl && (name === 'w' || name === 'backspace')) {
    const nextQuery = query.replace(/\s*\S+\s*$/, '');
    return {
      state: { ...st, items, query: nextQuery, cursor: 0 },
      pick: null,
      cancel: false,
    };
  }

  if (isPrintable(str, key)) {
    const clean = str.replace(/[\r\n]+/g, ' ');
    return {
      state: { ...st, items, query: query + clean, cursor: 0 },
      pick: null,
      cancel: false,
    };
  }

  return { state: st, pick: null, cancel: false };
}

function kindBadge(kind) {
  const k = String(kind ?? 'action').toLowerCase();
  const color = k === 'goal' ? ANSI.green : k === 'session' ? ANSI.yellow : ANSI.cyan;
  return `${color}[${k}]${ANSI.reset}`;
}

/**
 * Render the command palette as an ANSI frame string.
 *
 * @param {{ items?: Array<object>, query?: string, cursor?: number }} [state]
 * @param {{ width?: number, height?: number }} [dimensions]
 * @returns {string}
 */
export function renderPalette(state = paletteState(), { width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT } = {}) {
  const w = Math.max(10, Math.floor(width || DEFAULT_WIDTH));
  const h = Math.max(HEADER_LINES + FOOTER_LINES + 1, Math.floor(height || DEFAULT_HEIGHT));
  const bodyHeight = h - HEADER_LINES - FOOTER_LINES;

  const items = Array.isArray(state?.items) ? state.items : [];
  const query = typeof state?.query === 'string' ? state.query : '';
  const filtered = filterPaletteItems(items, query);
  const cursor = clampCursor(state?.cursor ?? 0, filtered.length);

  const countText = `${ANSI.dim}(${filtered.length}/${items.length})${ANSI.reset}`;
  const promptRow = `${ANSI.bold}› ${ANSI.reset}${query}${ANSI.reverse} ${ANSI.reset} ${countText}`;
  const rule = `${ANSI.dim}${'─'.repeat(Math.max(1, w - 1))}${ANSI.reset}`;

  const header = [fitRow(promptRow, w), rule];

  const body = [];
  if (filtered.length === 0) {
    const emptyMsg = items.length === 0 ? '(no items)' : '(no matches)';
    body.push(fitRow(`  ${ANSI.dim}${emptyMsg}${ANSI.reset}`, w));
  } else {
    const start = Math.max(0, Math.min(cursor - Math.floor(bodyHeight / 2), filtered.length - bodyHeight));
    const visible = filtered.slice(start, start + bodyHeight);
    visible.forEach((entry, idx) => {
      const actualIdx = start + idx;
      const selected = actualIdx === cursor;
      const marker = selected ? '>' : ' ';
      const badge = kindBadge(entry?.kind);
      const label = String(entry?.label ?? '');
      const hint = entry?.hint ? ` ${ANSI.dim}${entry.hint}${ANSI.reset}` : '';
      const row = `  ${marker} ${badge} ${label}${hint}`;
      body.push(selected ? highlightRow(row, w) : fitRow(row, w));
    });
  }

  while (body.length < bodyHeight) {
    body.push('');
  }

  const footer = [
    rule,
    fitRow(`${ANSI.dim}${PALETTE_FOOTER_HINT}${ANSI.reset}`, w),
  ];

  return [...header, ...body, ...footer].join('\n');
}
