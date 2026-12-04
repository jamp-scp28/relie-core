/**
 * Keyboard "copy blocks" view for the chat window: each message, and each fenced code block inside
 * it, is a block that can be stepped through and copied without selecting text with the mouse.
 */
import { stringWidth, truncate, wrap } from '../term/width.mjs';
import { isReplyRole, stripRelieContext } from './transcript.mjs';

const ANSI = { reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', cyan: '\x1b[36m', yellow: '\x1b[33m' };
const CHROME_LINES = 4;

/** The contents of the fenced code blocks in `text`, without the fences or their indent. */
export function extractCodeBlocks(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)/.exec(lines[i]);
    if (!open) continue;
    const [, indent, fence, lang] = open;
    const close = new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`);
    const body = [];
    for (i += 1; i < lines.length && !close.test(lines[i]); i += 1) {
      body.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i]);
    }
    if (body.join('').trim()) out.push({ lang, text: body.join('\n') });
  }
  return out;
}

/** Blocks in chat order: every message, each followed by its code blocks. */
export function buildBlocks(turns = []) {
  const out = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    const role = String(turn?.role ?? '').toLowerCase();
    const reply = isReplyRole(role);
    const text = role === 'user' ? stripRelieContext(turn?.text) : String(turn?.text ?? '');
    if (!text.trim()) continue;
    const who = reply ? 'reply' : role === 'user' ? 'your message' : role || 'note';
    out.push({ reply, label: who, text });
    extractCodeBlocks(text).forEach((code, i) => {
      out.push({ reply: false, label: `code ${i + 1}${code.lang ? ` (${code.lang})` : ''} in ${who}`, text: code.text });
    });
  }
  return out;
}

/** Opens on the latest reply; returns `null` when there is nothing to copy. */
export function blockViewState(turns) {
  const blocks = buildBlocks(turns);
  if (blocks.length === 0) return null;
  let index = blocks.length - 1;
  for (let i = index; i >= 0; i -= 1) {
    if (blocks[i].reply) {
      index = i;
      break;
    }
  }
  return { blocks, index, scroll: 0 };
}

function bodyLines(block, width) {
  return block.text
    .replace(/\t/g, '    ')
    .split(/\r?\n/)
    .flatMap((line) => (stringWidth(line) <= width ? [line] : wrap(line, width)));
}

function size(width, height) {
  const w = Math.max(30, width || 80);
  const h = Math.max(10, height || 24);
  return { w, body: h - CHROME_LINES };
}

export function renderBlockView(state, { width = 80, height = 24, status = '' } = {}) {
  const { w, body } = size(width, height);
  const block = state.blocks[state.index];
  const all = bodyLines(block, w);
  const shown = all.slice(state.scroll, state.scroll + body);
  while (shown.length < body) shown.push('');
  const rule = `${ANSI.dim}${'─'.repeat(w)}${ANSI.reset}`;
  const more = all.length > body ? ` · lines ${state.scroll + 1}-${Math.min(all.length, state.scroll + body)}/${all.length}` : '';
  const hint = status
    ? `${ANSI.yellow}${status}${ANSI.reset}`
    : `${ANSI.dim}↑/↓ block · Enter/y copy · PgUp/PgDn scroll · Esc back${ANSI.reset}`;
  return [
    truncate(`${ANSI.bold}Block ${state.index + 1}/${state.blocks.length}${ANSI.reset} ${ANSI.cyan}${block.label}${ANSI.reset}${ANSI.dim}${more}${ANSI.reset}`, w),
    rule,
    ...shown,
    rule,
    truncate(hint, w),
  ].join('\n');
}

/** Returns `{ state, action? }`; `action` is `{ type: 'close' }` or `{ type: 'copy', text, label }`. */
export function blockViewKey(state, str, key = {}, { width = 80, height = 24 } = {}) {
  const name = key?.name;
  const block = state.blocks[state.index];
  if (name === 'escape' || str === 'q' || (key?.ctrl && name === 'b')) return { state, action: { type: 'close' } };
  if (name === 'return' || name === 'enter' || str === 'y' || (key?.ctrl && name === 'y')) {
    return { state, action: { type: 'copy', text: block.text, label: block.label } };
  }
  const step = name === 'up' || str === 'k' ? -1 : name === 'down' || str === 'j' ? 1 : 0;
  if (step) {
    const index = Math.max(0, Math.min(state.blocks.length - 1, state.index + step));
    return { state: index === state.index ? state : { ...state, index, scroll: 0 } };
  }
  if (name === 'pageup' || name === 'pagedown') {
    const { w, body } = size(width, height);
    const max = Math.max(0, bodyLines(block, w).length - body);
    const scroll = Math.max(0, Math.min(max, state.scroll + (name === 'pageup' ? -body : body)));
    return { state: { ...state, scroll } };
  }
  return { state };
}
