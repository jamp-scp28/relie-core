import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { reconcilePendingTurns, renderChat, runChat } from '../src/app/chat.mjs';
import { createPasteCollector } from '../src/app/paste.mjs';
import { buildTranscriptLines, createTranscriptCache } from '../src/app/views/transcript.mjs';
import { addTurn, createSession, getTurnsAfter } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeTurns(n) {
  const turns = [];
  for (let i = 0; i < n; i += 1) {
    turns.push({ role: 'user', text: `question ${i}` });
    turns.push({ role: 'assistant', text: `## answer ${i}\n\n- **point** ${i}\n\n\`\`\`js\nconst x = ${i};\n\`\`\`` });
  }
  return turns;
}

describe('paste collector never traps the keyboard', () => {
  it('Ctrl+C during a paste ends it and is handled as a key', () => {
    const c = createPasteCollector();
    c.feed(undefined, { name: 'paste-start', sequence: '\x1b[200~' });
    c.feed('abc', { name: 'a' });
    assert.deepEqual(c.feed('\x03', { name: 'c', ctrl: true, sequence: '\x03' }), { type: 'key', flushed: 'abc' });
    assert.equal(c.isBuffering(), false);
  });

  it('a key after a pause ends a paste whose end marker was lost', () => {
    let t = 0;
    const c = createPasteCollector({ staleMs: 500, now: () => t });
    c.feed(undefined, { name: 'paste-start', sequence: '\x1b[200~' });
    t = 10;
    assert.deepEqual(c.feed('x', { name: 'x' }), { type: 'buffering' });
    t = 2000;
    assert.deepEqual(c.feed('\x1b', { name: 'escape', sequence: '\x1b' }), { type: 'key', flushed: 'x' });
    assert.deepEqual(c.feed('y', { name: 'y' }), { type: 'key' });
  });
});

describe('transcript memo', () => {
  it('matches the uncached output and reuses work across frames', () => {
    const turns = makeTurns(150); // 300 turns: more than the shared markdown LRU holds
    const cache = createTranscriptCache();
    const plain = buildTranscriptLines(turns, 80, { baseDirs: [] });
    const first = buildTranscriptLines(turns, 80, { baseDirs: [], cache });
    assert.deepEqual(first, plain);
    assert.equal(buildTranscriptLines(turns, 80, { baseDirs: [], cache }), first, 'same array => memo hit');

    const grown = [...turns, { role: 'assistant', text: 'new' }];
    const next = buildTranscriptLines(grown, 80, { baseDirs: [], cache });
    assert.deepEqual(next, buildTranscriptLines(grown, 80, { baseDirs: [] }));
    assert.equal(cache.turns.size <= grown.length, true);

    const narrow = buildTranscriptLines(grown, 50, { baseDirs: [], cache });
    assert.deepEqual(narrow, buildTranscriptLines(grown, 50, { baseDirs: [] }), 'width change re-renders');
  });

  it('renderChat with a cache draws the same frames (incl. the running tail) and reports layout', () => {
    const turns = makeTurns(40);
    const session = { id: 's', title: 'T', engine: 'claude', status: 'running' };
    const cache = createTranscriptCache();
    for (const scroll of [0, 3, 50, 1e9]) {
      const layout = {};
      const a = renderChat({ session, turns, scroll, spinnerIndex: 2, width: 90, height: 30, activity: { step: 'Editing', bullets: ['one'] } });
      const b = renderChat({ session, turns, scroll, spinnerIndex: 2, width: 90, height: 30, activity: { step: 'Editing', bullets: ['one'] }, transcriptCache: cache, layout });
      assert.equal(b, a, `scroll=${scroll}`);
      assert.ok(layout.maxScroll > 0 && layout.total > layout.bodyHeight);
    }
  });

  it('reconcilePendingTurns keeps the DB array when nothing is pending', () => {
    const base = [{ role: 'user', text: 'a' }];
    assert.equal(reconcilePendingTurns(base, []).turns, base);
  });
});

describe('incremental turn polling', () => {
  it('getTurnsAfter returns only newer turns of that session', () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'A', engine: 'claude', now: '2026-01-01T00:00:00Z' });
    createSession(db, { id: 's2', title: 'B', engine: 'claude', now: '2026-01-01T00:00:00Z' });
    const first = addTurn(db, { session: 's1', role: 'user', text: 'one' });
    addTurn(db, { session: 's2', role: 'user', text: 'other' });
    addTurn(db, { session: 's1', role: 'assistant', text: 'two' });
    assert.deepEqual(getTurnsAfter(db, 's1', first).map((t) => t.text), ['two']);
    assert.deepEqual(getTurnsAfter(db, 's1', 0).map((t) => t.text), ['one', 'two']);
  });
});

describe('chat scrolling', () => {
  function setup() {
    const db = createFixture();
    createSession(db, { id: 'sc', title: 'Scroll', engine: 'claude', now: '2026-01-01T00:00:00Z' });
    for (let i = 0; i < 60; i += 1) addTurn(db, { session: 'sc', role: 'assistant', text: `line-${i}` });
    const frames = [];
    const stdout = { columns: 80, rows: 20, isTTY: false, write: (c) => frames.push(String(c)), on() {}, off() {} };
    const stdin = new PassThrough();
    const api = { available: () => false };
    const done = runChat({ db, id: 'sc', api, stdin, stdout, refreshMs: 0 });
    return { db, stdin, done, last: () => stripAnsi(frames.at(-1) ?? '') };
  }

  it('Home then Down moves at once (scroll is clamped, not left at 1e9)', async () => {
    const { stdin, done, last } = setup();
    await delay(10);
    stdin.write('\x1b[H'); // Home -> oldest
    await delay(80);
    assert.match(last(), /line-0\b/);
    stdin.write('\x1b[B'); // Down one line
    await delay(80);
    assert.doesNotMatch(last(), /line-0\b/, 'one Down after Home must scroll');
    stdin.write('\x1b');
    await done;
  });

  it('Up/Down scroll even with text in the prompt; Esc twice exits', async () => {
    const { stdin, done, last } = setup();
    await delay(10);
    stdin.write('draft');
    await delay(10);
    assert.match(last(), /line-59/);
    for (let i = 0; i < 20; i += 1) stdin.write('\x1b[A');
    await delay(80);
    assert.doesNotMatch(last(), /line-59/);
    assert.match(last(), /draft/);
    stdin.write('\x1b'); // clears the draft
    await delay(80);
    stdin.write('\x1b'); // exits
    await done;
  });

  it('Ctrl+C exits even mid-paste', async () => {
    const { stdin, done } = setup();
    await delay(10);
    stdin.write('\x1b[200~half a paste');
    await delay(10);
    stdin.write('\x03');
    await done;
  });
});
