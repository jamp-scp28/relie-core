/**
 * Pure TUI view for picking a file or URL link from a message/turn.
 */

import { fitRow, highlightRow } from './style.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
};

const DEFAULT_WIDTH = 80;
const DEFAULT_HEIGHT = 24;
const HEADER_LINES = 2;
const FOOTER_LINES = 2;

export const FOOTER_HINT = 'Enter open · Ctrl+click link in terminal · Esc';

function clampCursor(cursor, length) {
  if (length <= 0) return 0;
  const n = Number.isFinite(cursor) ? Math.floor(cursor) : 0;
  return Math.max(0, Math.min(length - 1, n));
}

function normalizeKey(key) {
  if (typeof key === 'string') {
    if (key === '\x1b[A' || key === '\x1bOA') return 'up';
    if (key === '\x1b[B' || key === '\x1bOB') return 'down';
    if (key === '\x1b') return 'escape';
    if (key === '\r' || key === '\n') return 'enter';
    return key.length === 1 ? key : key.toLowerCase();
  }
  if (key && typeof key === 'object') {
    // Node's readline reports a plain Esc as { name: 'escape', meta: true }: check it before the modifier guard.
    if (key.name === 'escape' || key.sequence === '\x1b' || key.sequence === '\x1b\x1b') return 'escape';
    if (key.ctrl || key.meta) return '';
    if (key.sequence === '\x1b[A' || key.sequence === '\x1bOA') return 'up';
    if (key.sequence === '\x1b[B' || key.sequence === '\x1bOB') return 'down';
    if (key.sequence === '\x1b') return 'escape';
    if (key.sequence === '\r' || key.sequence === '\n') return 'enter';
    const base = String(key.name ?? key.sequence ?? '');
    if (key.shift && base.length === 1) return base.toUpperCase();
    return base.length === 1 ? base : base.toLowerCase();
  }
  return '';
}

function kindBadge(kind) {
  const normalized = String(kind ?? 'file').toLowerCase();
  const color = normalized === 'url' ? ANSI.cyan : ANSI.green;
  return `${color}[${normalized}]${ANSI.reset}`;
}

/**
 * Create initial state for the link picker view.
 * @param {Array<{ kind?: string, target?: string }>} [links]
 * @returns {{ links: Array<object>, cursor: number }}
 */
export function linkPickerState(links = []) {
  const items = Array.isArray(links) ? links.filter(Boolean) : [];
  return { links: items, cursor: 0 };
}

/**
 * Pure key handler for the link picker view.
 * @param {{ links?: Array<object>, cursor?: number }} [state]
 * @param {string | object} [key]
 * @returns {{ state: object, action?: { type: 'preview' | 'copy' | 'close', link?: object } }}
 */
export function linkPickerKey(state = {}, key = {}) {
  const links = Array.isArray(state?.links) ? state.links : [];
  const cursor = clampCursor(state?.cursor ?? 0, links.length);
  const name = normalizeKey(key);

  if (!name) return { state };

  if (name === 'escape' || name === 'esc') {
    return { state, action: { type: 'close' } };
  }

  if (name === 'j' || name === 'down' || name === 'arrowdown') {
    if (links.length === 0) return { state };
    const nextCursor = Math.min(links.length - 1, cursor + 1);
    const nextState = nextCursor === state?.cursor ? state : { ...state, links, cursor: nextCursor };
    return { state: nextState };
  }

  if (name === 'k' || name === 'up' || name === 'arrowup') {
    if (links.length === 0) return { state };
    const nextCursor = Math.max(0, cursor - 1);
    const nextState = nextCursor === state?.cursor ? state : { ...state, links, cursor: nextCursor };
    return { state: nextState };
  }

  if (name === 'enter' || name === 'return') {
    const link = links[cursor];
    if (!link) return { state };
    const type = String(link.kind ?? '').toLowerCase() === 'url' ? 'copy' : 'preview';
    return { state, action: { type, link } };
  }

  return { state };
}

/**
 * Render the link picker as an ANSI frame string.
 * @param {{ links?: Array<object>, cursor?: number }} [state]
 * @param {{ width?: number, height?: number }} [dimensions]
 * @returns {string}
 */
export function renderLinkPicker(state = {}, { width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT } = {}) {
  const w = Math.max(10, Math.floor(width || DEFAULT_WIDTH));
  const h = Math.max(HEADER_LINES + FOOTER_LINES + 1, Math.floor(height || DEFAULT_HEIGHT));
  const bodyHeight = h - HEADER_LINES - FOOTER_LINES;

  const links = Array.isArray(state?.links) ? state.links : [];
  const cursor = clampCursor(state?.cursor ?? 0, links.length);

  const rule = `${ANSI.dim}${'─'.repeat(Math.max(1, w - 1))}${ANSI.reset}`;
  const header = [
    fitRow(`${ANSI.bold}Links${ANSI.reset} ${ANSI.dim}(${links.length})${ANSI.reset}`, w),
    rule,
  ];

  const body = [];
  if (links.length === 0) {
    body.push(fitRow(`  ${ANSI.dim}(no links)${ANSI.reset}`, w));
  } else {
    const start = Math.max(0, Math.min(cursor - Math.floor(bodyHeight / 2), links.length - bodyHeight));
    const visible = links.slice(start, start + bodyHeight);
    visible.forEach((link, idx) => {
      const actualIdx = start + idx;
      const selected = actualIdx === cursor;
      const marker = selected ? '>' : ' ';
      const badge = kindBadge(link?.kind);
      const target = String(link?.target ?? '');
      const row = `  ${marker} ${badge} ${target}`;
      body.push(selected ? highlightRow(row, w) : fitRow(row, w));
    });
  }

  while (body.length < bodyHeight) {
    body.push('');
  }

  const footer = [
    rule,
    fitRow(`${ANSI.dim}${FOOTER_HINT}${ANSI.reset}`, w),
  ];

  return [...header, ...body, ...footer].join('\n');
}
