import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  buildBaseDirs,
  collectRecentAssistantLinks,
  filePreviewKey,
  renderChat,
  runChat,
} from '../src/app/chat.mjs';
import { osc52Copy } from '../src/app/links.mjs';
import { buildTranscriptLines } from '../src/app/views/transcript.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '');

function makeCaptureStream(columns = 90, rows = 24) {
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

describe('chat links, transcript baseDirs, and file preview overlay', () => {
  it('buildTranscriptLines passes baseDirs to renderMarkdownCached for OSC 8 file links', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-tr-links-'));
    try {
      writeFileSync(join(dir, 'guide.md'), '# Guide\n', 'utf8');
      const turns = [{ role: 'assistant', text: 'Read [the guide](guide.md) now.' }];

      const withBase = buildTranscriptLines(turns, 80, { baseDirs: [dir] }).join('\n');
      assert.match(withBase, /\x1b\]8;;file:\/\//);

      const withoutBase = buildTranscriptLines([{ role: 'assistant', text: 'Read [other](other.md) now.' }], 80).join('\n');
      assert.doesNotMatch(withoutBase, /\x1b\]8;;file:\/\//);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('buildBaseDirs combines session.dirs and workspace without duplicates', () => {
    assert.deepEqual(
      buildBaseDirs({ dirs: ['/a', '/b', '/a', ''] }, '/c'),
      ['/a', '/b', '/c'],
    );
    assert.deepEqual(
      buildBaseDirs({ dirs: ['/a'] }, '/a'),
      ['/a'],
    );
  });

  it('collectRecentAssistantLinks extracts unique links from only the last 5 assistant turns', () => {
    const turns = [
      { role: 'assistant', text: 'Old: https://old.example.com' },
      { role: 'user', text: 'User link: https://user.example.com' },
      { role: 'assistant', text: 'One: src/one.mjs' },
      { role: 'assistant', text: 'Two: src/two.mjs' },
      { role: 'assistant', text: 'Three: https://three.example.com' },
      { role: 'assistant', text: 'Four: src/four.mjs and src/one.mjs' },
      { role: 'assistant', text: 'Five: https://five.example.com' },
    ];
    const links = collectRecentAssistantLinks(turns, 5);
    assert.deepEqual(
      links.map((l) => l.target),
      [
        'src/one.mjs',
        'src/two.mjs',
        'https://three.example.com',
        'src/four.mjs',
        'https://five.example.com',
      ],
    );
  });

  it('filePreviewKey handles j/k/PgUp/PgDn scrolling, m mode cycling, and Esc close', () => {
    let state = { path: 'a.md', scroll: 0, mode: 'auto' };
    state = filePreviewKey(state, { name: 'j' }, { height: 14, total: 50 }).state;
    assert.equal(state.scroll, 1);
    state = filePreviewKey(state, { name: 'pagedown' }, { height: 14, total: 50 }).state;
    assert.equal(state.scroll, 11);
    state = filePreviewKey(state, { name: 'k' }, { height: 14, total: 50 }).state;
    assert.equal(state.scroll, 10);
    state = filePreviewKey(state, { name: 'pageup' }, { height: 14, total: 50 }).state;
    assert.equal(state.scroll, 0);

    state = filePreviewKey(state, { name: 'm' }, { height: 14, total: 50 }).state;
    assert.equal(state.mode, 'raw');
    state = filePreviewKey(state, { name: 'm' }, { height: 14, total: 50 }).state;
    assert.equal(state.mode, 'rendered');
    state = filePreviewKey(state, { name: 'm' }, { height: 14, total: 50 }).state;
    assert.equal(state.mode, 'auto');

    const esc = filePreviewKey(state, { name: 'escape' }, { height: 14, total: 50 });
    assert.equal(esc.close, true);
  });

  it('filePreviewKey closes on Esc as readline reports it (meta: true)', () => {
    const state = { path: 'a.md', scroll: 0, mode: 'auto' };
    const readlineEsc = { sequence: '\x1b', name: 'escape', ctrl: false, meta: true, shift: false };
    assert.equal(filePreviewKey(state, readlineEsc).close, true);
    assert.equal(filePreviewKey(state, { ...readlineEsc, sequence: '\x1b\x1b' }).close, true);
    // Other meta/ctrl keys are still ignored.
    assert.equal(filePreviewKey(state, { name: 'j', meta: true }).state, state);
  });

  it('renderChat renders filePreview overlay with mode badge and footer hint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-chat-preview-'));
    try {
      const mdPath = join(dir, 'readme.md');
      writeFileSync(mdPath, '# Hello\n\nBody line\n', 'utf8');
      const frame = stripAnsi(
        renderChat({
          session: { id: 's1', title: 'Chat' },
          filePreview: { path: mdPath, label: 'readme.md', scroll: 0, mode: 'raw' },
          width: 70,
          height: 12,
        }),
      );
      assert.match(frame, /readme\.md \[raw\]/);
      assert.match(frame, /1 │ # Hello/);
      assert.match(frame, /j\/k\/PgUp\/PgDn scroll · m mode \(raw\) · Esc back/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runChat Ctrl+O opens link-picker, previews file with j/k/m/Esc, and copies URL via OSC 52', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'relie-chat-dirA-'));
    const dirB = mkdtempSync(join(tmpdir(), 'relie-chat-dirB-'));
    try {
      const mdLines = ['# Notes', '', ...Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`)].join('\n');
      writeFileSync(join(dirA, 'notes.md'), mdLines, 'utf8');

      const db = createFixture();
      const now = '2026-12-01T10:00:00.000Z';
      createSession(db, {
        id: 'sess-links',
        title: 'Links Chat',
        engine: 'claude',
        project: 'Engineering',
        now,
      });
      db.prepare('UPDATE sessions SET dirs = ? WHERE id = ?').run(JSON.stringify([dirA]), 'sess-links');

      // 6 assistant turns; the oldest one should be excluded from the 5-turn window.
      addTurn(db, { session: 'sess-links', role: 'assistant', text: 'Too old: https://excluded.example.com', now });
      addTurn(db, { session: 'sess-links', role: 'assistant', text: 'See [notes](notes.md)', now });
      addTurn(db, { session: 'sess-links', role: 'assistant', text: 'Turn 2', now });
      addTurn(db, { session: 'sess-links', role: 'assistant', text: 'Turn 3', now });
      addTurn(db, { session: 'sess-links', role: 'assistant', text: 'Turn 4', now });
      addTurn(db, { session: 'sess-links', role: 'assistant', text: 'Docs: https://example.com/docs', now });

      const stdin = new PassThrough();
      const stdout = makeCaptureStream(80, 14);
      const api = { available: () => false };

      const done = runChat({
        db,
        id: 'sess-links',
        api,
        workspace: dirB,
        stdin,
        stdout,
        refreshMs: 0,
      });

      await delay(20);

      // Ctrl+O opens link-picker over last 5 assistant turns.
      stdin.emit('keypress', '\x0f', { name: 'o', ctrl: true });
      await delay(20);
      const pickerFrame = stdout.lastPlain();
      assert.match(pickerFrame, /Links \(2\)/);
      assert.match(pickerFrame, /\[file\] notes\.md/);
      assert.match(pickerFrame, /\[url\] https:\/\/example\.com\/docs/);
      assert.doesNotMatch(pickerFrame, /excluded\.example\.com/);

      // Enter on file link opens full-body filePreview overlay.
      stdin.emit('keypress', '\r', { name: 'return' });
      await delay(20);
      assert.match(stdout.lastPlain(), /notes\.md \[auto\]/);

      // m toggles mode to raw; j scrolls down; Esc returns to link-picker.
      stdin.emit('keypress', 'm', { name: 'm' });
      await delay(20);
      assert.match(stdout.lastPlain(), /notes\.md \[raw\]/);
      assert.match(stdout.lastPlain(), /1 │ # Notes/);

      stdin.emit('keypress', 'j', { name: 'j' });
      await delay(20);
      assert.doesNotMatch(stdout.lastPlain(), /1 │ # Notes/);

      stdin.emit('keypress', '\x1b', { name: 'escape' });
      await delay(20);
      assert.match(stdout.lastPlain(), /Links \(2\)/);

      // Move to URL link with j and press Enter -> writes osc52Copy and sets status.
      stdin.emit('keypress', 'j', { name: 'j' });
      await delay(20);
      stdin.emit('keypress', '\r', { name: 'return' });
      await delay(20);

      assert.ok(stdout.allRaw().includes(osc52Copy('https://example.com/docs')));
      assert.match(stdout.lastPlain(), /Copied https:\/\/example\.com\/docs/);

      // Esc exits runChat.
      stdin.emit('keypress', '\x1b', { name: 'escape' });
      await done;
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});
