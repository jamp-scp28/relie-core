import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createHistoryStore,
  defaultHistoryPath,
  historyPicker,
  historyPickerKey,
  renderHistoryPicker,
} from '../src/app/history.mjs';
import { HIGHLIGHT, visLen } from '../src/app/views/style.mjs';

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

describe('defaultHistoryPath', () => {
  it('points to ~/.relie-core/prompt-history.json', () => {
    assert.equal(
      defaultHistoryPath(),
      path.join(os.homedir(), '.relie-core', 'prompt-history.json'),
    );
  });
});

describe('createHistoryStore', () => {
  it('stores entries newest-first in memory, trims, skips empty, deduplicates, and caps at max', () => {
    const store = createHistoryStore({ file: null, max: 3 });
    assert.deepEqual(store.list(), []);

    store.push('   ');
    store.push('');
    store.push(null);
    assert.deepEqual(store.list(), []);

    store.push('  first prompt  ');
    store.push('second prompt');
    store.push('third prompt');
    assert.deepEqual(store.list(), ['third prompt', 'second prompt', 'first prompt']);

    // Duplicate moves to front rather than duplicating.
    store.push('first prompt');
    assert.deepEqual(store.list(), ['first prompt', 'third prompt', 'second prompt']);

    // Capped at max (3), oldest evicted.
    store.push('fourth prompt');
    assert.deepEqual(store.list(), ['fourth prompt', 'first prompt', 'third prompt']);

    // list() returns a copy.
    const snapshot = store.list();
    snapshot.push('mutated');
    assert.equal(store.list().length, 3);
  });

  it('persists to disk and reloads across restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relie-history-'));
    try {
      const file = path.join(dir, 'nested', 'prompt-history.json');
      const s1 = createHistoryStore({ file, max: 5 });
      s1.push('alpha');
      s1.push('beta');
      s1.push('alpha');

      const s2 = createHistoryStore({ file, max: 5 });
      assert.deepEqual(s2.list(), ['alpha', 'beta']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles corrupt JSON and unwritable paths without throwing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relie-history-err-'));
    try {
      const corruptFile = path.join(dir, 'bad.json');
      fs.writeFileSync(corruptFile, '{not valid json');
      const s1 = createHistoryStore({ file: corruptFile });
      assert.deepEqual(s1.list(), []);

      // Passing a directory path as `file` causes writeFileSync to fail; push must not throw.
      const s2 = createHistoryStore({ file: dir });
      assert.doesNotThrow(() => s2.push('still works in memory'));
      assert.deepEqual(s2.list(), ['still works in memory']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('historyPicker and historyPickerKey', () => {
  const ENTRIES = [
    'deploy staging server',
    'fix login bug',
    'login page styling',
    'refactor auth middleware',
  ];

  it('filters and ranks entries with fuzzyScore on printable chars and backspace', () => {
    let state = historyPicker(ENTRIES);
    assert.equal(state.query, '');
    assert.equal(state.sel, 0);

    // Move cursor down, then type: query change resets sel to 0 and ranks matches.
    state = historyPickerKey(state, '', { name: 'down' }).state;
    assert.equal(state.sel, 1);

    for (const ch of 'login') {
      state = historyPickerKey(state, ch, { name: ch }).state;
    }
    assert.equal(state.query, 'login');
    assert.equal(state.sel, 0);

    // "login page styling" is a prefix match, so it ranks above "fix login bug".
    const pickedPrefix = historyPickerKey(state, '', { name: 'return' });
    assert.equal(pickedPrefix.pick, 'login page styling');

    // Down arrow moves to second match ("fix login bug").
    const moved = historyPickerKey(state, '', { name: 'down' }).state;
    assert.equal(historyPickerKey(moved, '', { name: 'return' }).pick, 'fix login bug');

    // Backspace edits query.
    const back = historyPickerKey(state, '', { name: 'backspace' }).state;
    assert.equal(back.query, 'logi');
  });

  it('moves with up/down arrows (clamped) and raw arrow sequences without polluting query', () => {
    let state = historyPicker(ENTRIES);
    state = historyPickerKey(state, '', { name: 'up' }).state;
    assert.equal(state.sel, 0);

    state = historyPickerKey(state, '\x1b[B').state;
    assert.equal(state.sel, 1);
    assert.equal(state.query, '');

    state = historyPickerKey(state, '', { name: 'down' }).state;
    state = historyPickerKey(state, '', { name: 'down' }).state;
    state = historyPickerKey(state, '', { name: 'down' }).state;
    assert.equal(state.sel, ENTRIES.length - 1);

    state = historyPickerKey(state, '\x1b[A').state;
    assert.equal(state.sel, ENTRIES.length - 2);
  });

  it('cancels on Esc (including readline meta:true and doubled escape)', () => {
    const state = historyPicker(ENTRIES);
    assert.equal(historyPickerKey(state, '', { name: 'escape' }).cancel, true);
    assert.equal(
      historyPickerKey(state, '\x1b', { name: 'escape', sequence: '\x1b', meta: true }).cancel,
      true,
    );
    assert.equal(historyPickerKey(state, '\x1b\x1b').cancel, true);
  });

  it('ignores ctrl/meta keys and does not pick when filtered list is empty', () => {
    let state = historyPicker(ENTRIES);
    state = historyPickerKey(state, 'c', { name: 'c', ctrl: true }).state;
    state = historyPickerKey(state, 'x', { name: 'x', meta: true }).state;
    assert.equal(state.query, '');

    for (const ch of 'zzzzzz') {
      state = historyPickerKey(state, ch, { name: ch }).state;
    }
    const res = historyPickerKey(state, '', { name: 'return' });
    assert.equal(res.pick, undefined);
  });
});

describe('renderHistoryPicker', () => {
  it('renders header, highlighted selection, single-line rows within width, and scrolls to maxRows', () => {
    const entries = Array.from({ length: 12 }, (_, i) => `prompt-${i}\nsecond line ${i}`);
    let state = historyPicker(entries);
    for (let i = 0; i < 9; i += 1) {
      state = historyPickerKey(state, '', { name: 'down' }).state;
    }

    const out = renderHistoryPicker(state, { width: 50, maxRows: 5 });
    const lines = out.split('\n');
    assert.equal(lines.length, 6); // 1 header + 5 maxRows
    assert.ok(lines.some((l) => l.includes(HIGHLIGHT)));

    const plain = lines.map(stripAnsi);
    assert.match(plain[0], /^History \(12\)/);
    assert.ok(plain.some((l) => l.includes('> prompt-9 second line 9')));
    for (const l of lines) {
      assert.ok(visLen(l) <= 49, `line exceeded width 49: ${stripAnsi(l)}`);
    }
  });

  it('renders empty and no-match states', () => {
    const emptyOut = stripAnsi(renderHistoryPicker(historyPicker([]), { width: 60 }));
    assert.match(emptyOut, /\(no history\)/);

    let state = historyPicker(['hello world']);
    state = historyPickerKey(state, 'z', { name: 'z' }).state;
    const noMatchOut = stripAnsi(renderHistoryPicker(state, { width: 60 }));
    assert.match(noMatchOut, /\(no matches\)/);
  });
});
