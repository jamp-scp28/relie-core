import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  findTranscriptMatches,
  findTurnOffsets,
  lastAssistantReply,
  renderChat,
  runChat,
} from '../src/app/chat.mjs';
import { osc52Copy } from '../src/app/links.mjs';
import { buildTranscriptLines } from '../src/app/views/transcript.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const stripAnsi = (s) =>
  String(s)
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

function makeCaptureStream(columns = 90, rows = 14) {
  const frames = [];
  return {
    columns,
    rows,
    isTTY: false,
    write(chunk) {
      frames.push(String(chunk));
    },
    frames,
    lastPlain() {
      return stripAnsi(frames.at(-1) ?? '');
    },
    allRaw() {
      return frames.join('');
    },
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

describe('chat UX: search, turn-jump, Ctrl+Y copy, and footer hint', () => {
  it('lastAssistantReply returns the latest non-empty assistant turn text or null', () => {
    assert.equal(lastAssistantReply([]), null);
    assert.equal(lastAssistantReply([{ role: 'user', text: 'hi' }]), null);
    assert.equal(
      lastAssistantReply([
        { role: 'assistant', text: 'first reply' },
        { role: 'user', text: 'follow up' },
        { role: 'assistant', text: 'latest reply' },
        { role: 'assistant', text: '   ' },
        { role: 'system', text: 'system note' },
      ]),
      'latest reply',
    );
  });

  it('findTurnOffsets computes exact line offsets matching buildTranscriptLines', () => {
    assert.deepEqual(findTurnOffsets([], 60), []);

    const turns = [
      { role: 'user', text: 'First turn line' },
      { role: 'assistant', text: 'Second turn\nwith two lines' },
      { role: 'user', text: 'Third turn' },
    ];
    const lines = buildTranscriptLines(turns, 60).map(stripAnsi);
    const offsets = findTurnOffsets(turns, 60);

    assert.equal(offsets.length, 3);
    assert.equal(offsets[0], 0);
    assert.match(lines[offsets[0]], /First turn line/);
    assert.match(lines[offsets[1]], /Second turn/);
    assert.match(lines[offsets[2]], /Third turn/);
  });

  it('findTranscriptMatches searches case-insensitively across ANSI-stripped lines', () => {
    const lines = [
      '\x1b[36m▎ Alpha line\x1b[0m',
      '\x1b[2m● \x1b[0mBeta \x1b[36mmatch\x1b[0m',
      'Gamma ALPHA',
    ];
    assert.deepEqual(findTranscriptMatches(lines, 'alpha'), [0, 2]);
    assert.deepEqual(findTranscriptMatches(lines, '36m'), []);
    assert.deepEqual(findTranscriptMatches(lines, ''), []);
  });

  it('renderChat footer hint includes Ctrl+R, Ctrl+Y, Ctrl+A, /approvals, /remember', () => {
    const frame = stripAnsi(
      renderChat({
        session: { id: 's1', title: 'UX Chat', engine: 'claude', status: 'idle' },
        turns: [],
        width: 100,
        height: 16,
      }),
    );
    assert.match(frame, /Ctrl\+R/);
    assert.match(frame, /Ctrl\+Y/);
    assert.match(frame, /Ctrl\+A/);
    assert.match(frame, /\/approvals/);
    assert.match(frame, /\/remember/);
  });

  it('runChat Ctrl+Y copies lastAssistantReply(dbTurns) via OSC 52', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-copy', title: 'Copy Chat', engine: 'claude', now });
    addTurn(db, { session: 'sess-copy', role: 'user', text: 'Question 1', now });
    addTurn(db, { session: 'sess-copy', role: 'assistant', text: 'Older answer', now });
    addTurn(db, { session: 'sess-copy', role: 'user', text: 'Question 2', now });
    addTurn(db, { session: 'sess-copy', role: 'assistant', text: 'Final answer to copy', now });

    const stdin = new PassThrough();
    const stdout = makeCaptureStream(90, 14);
    const done = runChat({
      db,
      id: 'sess-copy',
      api: { available: () => false },
      stdin,
      stdout,
      refreshMs: 0,
    });

    await delay(20);
    stdin.emit('keypress', '\x19', { name: 'y', ctrl: true });
    await delay(20);

    assert.ok(stdout.allRaw().includes(osc52Copy('Final answer to copy')));
    assert.match(stdout.lastPlain(), /Copied last reply/);

    stdin.emit('keypress', '\x1b', { name: 'escape' });
    await done;
  });

  it('runChat [/] jumps between turns when input is empty and types normally when input is non-empty', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-turns', title: 'Turn Jump', engine: 'claude', now });
    for (let i = 1; i <= 8; i += 1) {
      addTurn(db, {
        session: 'sess-turns',
        role: i % 2 === 1 ? 'user' : 'assistant',
        text: `TURN_MARKER_${i}\nLine A of ${i}\nLine B of ${i}`,
        now,
      });
    }

    const stdin = new PassThrough();
    const stdout = makeCaptureStream(80, 14);
    const done = runChat({
      db,
      id: 'sess-turns',
      api: { available: () => false },
      stdin,
      stdout,
      refreshMs: 0,
    });

    await delay(20);
    assert.match(stdout.lastPlain(), /TURN_MARKER_8/);
    assert.doesNotMatch(stdout.lastPlain(), /TURN_MARKER_1/);

    // Jump backward with '[' multiple times until earlier turns appear.
    for (let i = 0; i < 7; i += 1) {
      stdin.emit('keypress', '[', { sequence: '[' });
      await delay(10);
    }
    assert.match(stdout.lastPlain(), /TURN_MARKER_1/);

    // Jump forward with ']' to advance to newer turns.
    for (let i = 0; i < 7; i += 1) {
      stdin.emit('keypress', ']', { sequence: ']' });
      await delay(10);
    }
    assert.match(stdout.lastPlain(), /TURN_MARKER_8/);

    // When input is non-empty, '[' and ']' type into the prompt instead of jumping.
    stdin.emit('keypress', 'a', { name: 'a' });
    stdin.emit('keypress', '[', { sequence: '[' });
    stdin.emit('keypress', ']', { sequence: ']' });
    await delay(20);
    assert.match(stdout.lastPlain(), /a\[\]/);

    // Clear input with Esc, then Esc exits.
    stdin.emit('keypress', '\x1b', { name: 'escape' });
    await delay(10);
    stdin.emit('keypress', '\x1b', { name: 'escape' });
    await done;
  });

  it('runChat Ctrl+F and / (when scrolled & empty) search transcript with n/N match jump', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-search', title: 'Search Chat', engine: 'claude', now });
    addTurn(db, { session: 'sess-search', role: 'user', text: 'First needle_one here', now });
    for (let i = 0; i < 15; i += 1) {
      addTurn(db, { session: 'sess-search', role: 'assistant', text: `Filler turn ${i}`, now });
    }
    addTurn(db, { session: 'sess-search', role: 'assistant', text: 'Last needle_two here', now });

    const stdin = new PassThrough();
    const stdout = makeCaptureStream(80, 14);
    const done = runChat({
      db,
      id: 'sess-search',
      api: { available: () => false },
      stdin,
      stdout,
      refreshMs: 0,
    });

    await delay(20);

    // Ctrl+F opens transcript search.
    stdin.emit('keypress', '\x06', { name: 'f', ctrl: true });
    await delay(20);
    assert.match(stdout.lastPlain(), /Search:/);

    for (const ch of 'needle') {
      stdin.emit('keypress', ch, { name: ch });
    }
    await delay(20);
    const firstMatchFrame = stdout.lastPlain();
    assert.match(firstMatchFrame, /\(1\/2\)/);
    assert.match(firstMatchFrame, /needle_one/);

    // Lock search with Enter and jump to next/prev match with n / N.
    stdin.emit('keypress', '\r', { name: 'return' });
    await delay(20);
    stdin.emit('keypress', 'n', { name: 'n' });
    await delay(20);
    const secondMatchFrame = stdout.lastPlain();
    assert.match(secondMatchFrame, /\(2\/2\)/);
    assert.match(secondMatchFrame, /needle_two/);

    stdin.emit('keypress', 'N', { name: 'n', shift: true });
    await delay(20);
    const backFrame = stdout.lastPlain();
    assert.match(backFrame, /\(1\/2\)/);
    assert.match(backFrame, /needle_one/);

    // Esc closes search while keeping scrolled position; '/' when scrolled & empty opens search again.
    stdin.emit('keypress', '\x1b', { name: 'escape' });
    await delay(20);
    assert.doesNotMatch(stdout.lastPlain(), /Search:/);

    stdin.emit('keypress', '/', { sequence: '/' });
    await delay(20);
    assert.match(stdout.lastPlain(), /Search:/);

    // Esc closes search, then Esc exits runChat.
    stdin.emit('keypress', '\x1b', { name: 'escape' });
    await delay(20);
    stdin.emit('keypress', '\x1b', { name: 'escape' });
    await done;
  });
});
