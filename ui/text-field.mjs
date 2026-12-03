import { useEffect, useRef, useState } from 'react';
import { useStdin } from 'ink';
import { normalizeNewlines } from '../src/app/paste.mjs';

// Ink reports neither Home/End nor which of Backspace/Delete was pressed, and it garbles keys that repeat
// within one chunk (a held arrow), so editing keys are read from the raw terminal input.
const KEY_TOKEN = /\x1b\[[\d;]*[A-Za-z~]|\x1bO[A-Za-z]|[\x7f\b]/g;
const KEY_NAMES = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  '1~': 'home',
  '7~': 'home',
  '4~': 'end',
  '8~': 'end',
  '3~': 'delete',
};

function keyName(token) {
  if (token === '\x7f' || token === '\b') return 'backspace';
  const [, params, final] = /^\x1b[[O]([\d;]*)(.)$/.exec(token);
  if (final === '~') return KEY_NAMES[`${params}~`];
  const byWord = /;[3-8]$/.test(params) && (final === 'C' || final === 'D');
  return byWord ? `word-${KEY_NAMES[final]}` : KEY_NAMES[final];
}

function editKeys(raw, input, key) {
  if (key.ctrl && input === 'a') return ['home'];
  if (key.ctrl && input === 'e') return ['end'];
  if (raw && raw.replace(KEY_TOKEN, '') === '') return raw.match(KEY_TOKEN).map(keyName);
  return key.backspace || key.delete ? ['backspace'] : [];
}

/** Wraps `text` into rows of at most `width`, as `{ start, end }` offsets that cover every cursor position. */
export function layoutRows(text, width) {
  const rows = [];
  let start = 0;
  for (const line of text.split('\n')) {
    const lineEnd = start + line.length;
    while (lineEnd - start > width) {
      const space = text.lastIndexOf(' ', start + width);
      const end = space > start ? space : start + width;
      rows.push({ start, end });
      start = space > start ? space + 1 : end;
    }
    rows.push({ start, end: lineEnd });
    start = lineEnd + 1;
  }
  return rows;
}

const rowOf = (rows, cursor) => rows.findLastIndex((row) => row.start <= cursor);

const nextChar = (text, at) => Math.min(text.length, at + (text.codePointAt(at) > 0xffff ? 2 : 1));
const prevChar = (text, at) => Math.max(0, at - (at > 1 && text.codePointAt(at - 2) > 0xffff ? 2 : 1));

/** Applies one editing key to `{ text, cursor }`, or returns null when there is nowhere to go. */
export function applyKey({ text, cursor }, name, width) {
  const rows = layoutRows(text, width);
  const row = rowOf(rows, cursor);
  const moveTo = (at) => ({ text, cursor: at });
  const cut = (from, to) => ({ text: text.slice(0, from) + text.slice(to), cursor: from });
  switch (name) {
    case 'left':
      return moveTo(prevChar(text, cursor));
    case 'right':
      return moveTo(nextChar(text, cursor));
    case 'word-left':
      return moveTo(text.slice(0, cursor).replace(/\S+\s*$|\s+$/, '').length);
    case 'word-right':
      return moveTo(cursor + /^\s*\S*/.exec(text.slice(cursor))[0].length);
    case 'home':
      return moveTo(rows[row].start);
    case 'end':
      return moveTo(rows[row].end);
    case 'up':
    case 'down': {
      const target = rows[row + (name === 'up' ? -1 : 1)];
      return target ? moveTo(Math.min(target.end, target.start + cursor - rows[row].start)) : null;
    }
    case 'backspace':
      return cut(prevChar(text, cursor), cursor);
    case 'delete':
      return cut(cursor, nextChar(text, cursor));
    default:
      return null;
  }
}

function useRawInput() {
  const { internal_eventEmitter: emitter } = useStdin();
  const raw = useRef('');
  useEffect(() => {
    const remember = (chunk) => {
      raw.current = String(chunk);
    };
    // First in line, so it is set by the time useInput handlers run.
    emitter?.prependListener('input', remember);
    return () => emitter?.removeListener('input', remember);
  }, [emitter]);
  return raw;
}

/** An editable text with a cursor, wrapped to `width` columns (which include the prompt and the cursor). */
export function useTextField(width, { singleLine = false } = {}) {
  const [value, setValue] = useState({ text: '', cursor: 0 });
  const raw = useRawInput();
  const { text, cursor } = value;
  const rowWidth = Math.max(8, width - 3);

  const setText = (next) => setValue({ text: next, cursor: next.length });
  /** Replaces what is before the cursor and keeps the rest. */
  const setBefore = (next) =>
    setValue((prev) => ({ text: next + prev.text.slice(prev.cursor), cursor: next.length }));
  const insert = (input) => {
    const clean = singleLine ? normalizeNewlines(input).replace(/\n/g, ' ') : normalizeNewlines(input);
    setValue((prev) => ({
      text: prev.text.slice(0, prev.cursor) + clean + prev.text.slice(prev.cursor),
      cursor: prev.cursor + clean.length,
    }));
  };

  /** Handles cursor movement and deletion; false when the key did nothing here. */
  const handleKey = (input, key) => {
    const names = editKeys(raw.current, input, key);
    const apply = (from) => names.reduce((state, name) => (state && applyKey(state, name, rowWidth)) ?? state, from);
    if (!names.some((name) => applyKey(value, name, rowWidth))) return false;
    setValue(apply);
    return true;
  };

  /** Up to `maxRows` display lines, scrolled to keep the cursor in view. */
  const lines = (active, maxRows) => {
    const rows = layoutRows(text, rowWidth);
    const current = rowOf(rows, cursor);
    const first = Math.max(0, Math.min(current - Math.floor(maxRows / 2), rows.length - maxRows));
    return rows.slice(first, first + maxRows).map(({ start, end }, i) => {
      const prompt = first + i === 0 ? '> ' : '  ';
      if (!active || first + i !== current) return prompt + text.slice(start, end);
      if (cursor >= end) return `${prompt}${text.slice(start, end)}█`;
      const after = nextChar(text, cursor);
      return `${prompt}${text.slice(start, cursor)}\x1b[7m${text.slice(cursor, after)}\x1b[27m${text.slice(after, end)}`;
    });
  };

  return {
    text,
    before: text.slice(0, cursor),
    // Completing a word the cursor is inside of would leave its tail behind.
    atWordEnd: /^(\s|$)/.test(text.slice(cursor)),
    rowCount: layoutRows(text, rowWidth).length,
    setText,
    setBefore,
    insert,
    handleKey,
    lines,
  };
}
