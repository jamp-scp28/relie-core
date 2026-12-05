import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import { createPinsStore } from '../src/app/pins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const INK_MARKER = join(ROOT, 'ui', 'node_modules', 'ink', 'package.json');

function makeInkStreams(cols = 110, rows = 28) {
  const stdout = new PassThrough();
  stdout.columns = cols;
  stdout.rows = rows;
  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  return { stdout, stdin, getOutput: () => output };
}

function sendKeys(stdin, keys, delayMs = 30) {
  keys.forEach((k, i) => {
    setTimeout(() => stdin.write(k), delayMs * (i + 1));
  });
}

describe('src/app/pins.mjs', () => {
  it('supports pin, unpin, toggle, unlimited pins, and JSON persistence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-pins-store-'));
    const file = join(dir, 'pins.json');
    try {
      let clock = 1_700_000_000_000;
      const store = createPinsStore({ file, now: () => (clock += 1000) });
      assert.deepStrictEqual(store.ids(), []);

      assert.equal(store.toggle(10).action, 'pinned');
      assert.equal(store.toggle(20).action, 'pinned');
      assert.equal(store.toggle(30).action, 'pinned');
      assert.equal(store.toggle(40).action, 'pinned');
      assert.deepStrictEqual(store.ids(), [10, 20, 30, 40]);

      const beforeVisit = store.get(20).lastVisitedAt;
      assert.equal(store.markVisited(20), true);
      assert.notEqual(store.get(20).lastVisitedAt, beforeVisit);

      // Reload from disk
      const reloaded = createPinsStore({ file });
      assert.deepStrictEqual(reloaded.ids(), [10, 20, 30, 40]);
      assert.equal(reloaded.toggle(20).action, 'unpinned');
      assert.deepStrictEqual(reloaded.ids(), [10, 30, 40]);

      // Prune closed goals
      const pruned = reloaded.pruneClosed([
        { id: 10, status: 'done' },
        { id: 30, status: 'working' },
      ]);
      assert.equal(pruned, true);
      assert.deepStrictEqual(reloaded.ids(), [30, 40]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GoalsView MAIN pinned goals group & one-key return', () => {
  it('pins with P, separates MAIN from other goals, returns with 0 from another tab, and unpins with P', async (t) => {
    if (!existsSync(INK_MARKER)) {
      t.skip('ui/node_modules/ink not installed');
      return;
    }

    const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-pins-ui-'));
    const pinsFile = join(workspace, 'pins.json');

    try {
      db.prepare(
        `INSERT INTO goals (id, project, title, status, autopilot, created_at)
         VALUES (10, 'Sprint', 'Sprint 4 core work', 'working', 0, '2026-12-03T10:00:00.000Z'),
                (11, 'Support', 'Prod support ticket', 'working', 0, '2026-12-03T11:00:00.000Z')`,
      ).run();

      const { stdout, stdin, getOutput } = makeInkStreams(110, 28);
      const runPromise = runInkCockpit({ db, workspace, tab: 'goals', pinsFile, stdout, stdin });

      // Goal #11 is first (newest); move down to #10, press P to pin to MAIN,
      // jump to 2:config, press 0 to return to MAIN #10, then quit.
      sendKeys(stdin, ['j', 'P', '2', '0', 'q'], 150);
      await runPromise;

      const store = createPinsStore({ file: pinsFile });
      assert.deepStrictEqual(store.ids(), [10]);

      const out = getOutput();
      assert.match(out, /★ MAIN is empty/);
      assert.match(out, /★ MAIN \(1\)/);
      assert.match(out, /Pinned goal #10 to MAIN/);
      assert.match(out, /MAIN #10:/);

      // Reopen and unpin with P
      const s2 = makeInkStreams(110, 28);
      const p2 = runInkCockpit({ db, workspace, tab: 'goals', pinsFile, stdout: s2.stdout, stdin: s2.stdin });
      sendKeys(s2.stdin, ['P', 'q'], 150);
      await p2;

      const afterUnpin = createPinsStore({ file: pinsFile });
      assert.deepStrictEqual(afterUnpin.ids(), []);
      assert.match(s2.getOutput(), /Unpinned goal #10 from MAIN/);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('shows expected result and next work, edits it with e, and keeps the selection on the pinned goal', async (t) => {
    if (!existsSync(INK_MARKER)) {
      t.skip('ui/node_modules/ink not installed');
      return;
    }

    const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-pins-ui-'));
    const pinsFile = join(workspace, 'pins.json');

    try {
      db.prepare(
        `INSERT INTO goals (id, project, title, status, autopilot, created_at)
         VALUES (10, 'Sprint', 'Sprint 4 core work', 'working', 0, '2026-12-03T10:00:00.000Z'),
                (11, 'Support', 'Prod support ticket', 'working', 0, '2026-12-03T11:00:00.000Z')`,
      ).run();

      const { stdout, stdin, getOutput } = makeInkStreams(110, 34);
      const runPromise = runInkCockpit({ db, workspace, tab: 'goals', pinsFile, stdout, stdin });
      // After P the goal moves to the top; e must still edit #10.
      sendKeys(stdin, ['j', 'P', 'e', 'Ship it', '\r', 'q'], 150);
      await runPromise;

      const doneWhen = (id) => db.prepare('SELECT done_when AS d FROM goals WHERE id = ?').get(id).d;
      assert.equal(doneWhen(10), 'Ship it');
      assert.ok(!doneWhen(11));
      const out = getOutput();
      assert.match(out, /Next  Sessions:0\(0 open\)/);
      assert.doesNotMatch(out, /PENDING/, 'the old PENDING block is folded into the Next strip');
      assert.match(out, /DONE WHEN/);
      assert.match(out, /──────────/);
      assert.match(out, /Ship it/);
      assert.ok(
        out.indexOf('Next') < out.indexOf('DONE WHEN'),
        'attention zone should render before collapsed context',
      );
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
