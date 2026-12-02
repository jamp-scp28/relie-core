import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOOTER_HINT,
  linkPickerKey,
  linkPickerState,
  renderLinkPicker,
} from '../src/app/views/link-picker.mjs';
import { HIGHLIGHT, visLen } from '../src/app/views/style.mjs';

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

const SAMPLE_LINKS = [
  { kind: 'file', target: 'src/app/cockpit.mjs' },
  { kind: 'url', target: 'https://example.com/docs' },
  { kind: 'file', target: 'test/link-picker.test.mjs' },
];

describe('linkPickerState', () => {
  it('initializes cursor at 0 with the provided links', () => {
    const state = linkPickerState(SAMPLE_LINKS);
    assert.equal(state.cursor, 0);
    assert.deepEqual(state.links, SAMPLE_LINKS);
  });

  it('handles empty or missing links', () => {
    assert.deepEqual(linkPickerState(), { links: [], cursor: 0 });
    assert.deepEqual(linkPickerState(null), { links: [], cursor: 0 });
    assert.deepEqual(linkPickerState([]), { links: [], cursor: 0 });
  });
});

describe('linkPickerKey', () => {
  it('closes on Esc as readline reports it (meta: true)', () => {
    const s0 = linkPickerState(SAMPLE_LINKS);
    const readlineEsc = { sequence: '\x1b', name: 'escape', ctrl: false, meta: true, shift: false };
    assert.deepEqual(linkPickerKey(s0, readlineEsc).action, { type: 'close' });
    assert.deepEqual(linkPickerKey(s0, { ...readlineEsc, sequence: '\x1b\x1b' }).action, { type: 'close' });
    // Other meta keys are still ignored.
    assert.equal(linkPickerKey(s0, { name: 'j', sequence: 'j', meta: true }).state.cursor, 0);
  });

  it('moves cursor with j/k and up/down arrows without mutating input state', () => {
    const s0 = linkPickerState(SAMPLE_LINKS);

    const r1 = linkPickerKey(s0, 'j');
    assert.equal(r1.action, undefined);
    assert.equal(r1.state.cursor, 1);
    assert.equal(s0.cursor, 0);

    const r2 = linkPickerKey(r1.state, { name: 'down' });
    assert.equal(r2.state.cursor, 2);

    // Clamps at end
    const r3 = linkPickerKey(r2.state, '\x1b[B');
    assert.equal(r3.state.cursor, 2);

    const r4 = linkPickerKey(r3.state, 'k');
    assert.equal(r4.state.cursor, 1);

    const r5 = linkPickerKey(r4.state, { name: 'up' });
    assert.equal(r5.state.cursor, 0);

    // Clamps at 0
    const r6 = linkPickerKey(r5.state, '\x1b[A');
    assert.equal(r6.state.cursor, 0);
  });

  it('dispatches preview for file and copy for url on Enter', () => {
    const s0 = linkPickerState(SAMPLE_LINKS);
    const enterFile = linkPickerKey(s0, { name: 'return' });
    assert.deepEqual(enterFile.action, {
      type: 'preview',
      link: SAMPLE_LINKS[0],
    });

    const s1 = linkPickerKey(s0, 'j').state;
    const enterUrl = linkPickerKey(s1, 'enter');
    assert.deepEqual(enterUrl.action, {
      type: 'copy',
      link: SAMPLE_LINKS[1],
    });
  });

  it('dispatches close on Esc', () => {
    const s0 = linkPickerState(SAMPLE_LINKS);
    assert.deepEqual(linkPickerKey(s0, { name: 'escape' }).action, { type: 'close' });
    assert.deepEqual(linkPickerKey(s0, '\x1b').action, { type: 'close' });
  });

  it('ignores unhandled keys, modified keys, and Enter on empty list', () => {
    const s0 = linkPickerState(SAMPLE_LINKS);
    assert.equal(linkPickerKey(s0, 'x').action, undefined);
    assert.equal(linkPickerKey(s0, { name: 'j', ctrl: true }).state.cursor, 0);

    const empty = linkPickerState([]);
    assert.equal(linkPickerKey(empty, 'enter').action, undefined);
    assert.equal(linkPickerKey(empty, 'j').state.cursor, 0);
  });
});

describe('renderLinkPicker', () => {
  it('renders kind badges, targets, highlighted selection, and footer hint within bounds', () => {
    const s1 = linkPickerKey(linkPickerState(SAMPLE_LINKS), 'j').state;
    const frame = renderLinkPicker(s1, { width: 60, height: 10 });
    const lines = frame.split('\n');
    const plainLines = lines.map(stripAnsi);

    assert.equal(lines.length, 10);
    assert.match(plainLines[0], /^Links \(3\)/);
    assert.ok(plainLines.some((l) => l.includes('[file]') && l.includes('src/app/cockpit.mjs')));
    assert.ok(plainLines.some((l) => l.includes('>') && l.includes('[url]') && l.includes('https://example.com/docs')));
    assert.equal(plainLines[9], FOOTER_HINT);
    assert.equal(FOOTER_HINT, 'Enter open · Ctrl+click link in terminal · Esc');

    assert.ok(lines.some((l) => l.includes(HIGHLIGHT)));
    assert.ok(!lines.some((l) => l.includes('\x1b[7m')));
    for (const l of lines) {
      assert.ok(visLen(l) <= 59, `line exceeded width 59: ${stripAnsi(l)}`);
    }
  });

  it('scrolls the viewport so the selected link remains visible when height is small', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      kind: i % 2 === 0 ? 'file' : 'url',
      target: `item-${i}`,
    }));
    let state = linkPickerState(many);
    for (let i = 0; i < 8; i += 1) {
      state = linkPickerKey(state, 'j').state;
    }

    const frame = renderLinkPicker(state, { width: 50, height: 7 }); // 3 body lines
    const plain = stripAnsi(frame);
    assert.match(plain, /> \[file\] item-8/);
    assert.equal(frame.split('\n').length, 7);
  });

  it('renders an empty-state message when there are no links', () => {
    const frame = renderLinkPicker(linkPickerState([]), { width: 60, height: 8 });
    const plain = stripAnsi(frame);
    assert.match(plain, /\(no links\)/);
    assert.match(plain, /Enter open · Ctrl\+click link in terminal · Esc/);
  });
});
