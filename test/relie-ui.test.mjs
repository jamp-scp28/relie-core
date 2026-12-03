import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, getGoal } from '../src/infra/db/goals.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BIN_UI = join(ROOT, 'bin', 'relie-ui.mjs');
const INK_MARKER = join(ROOT, 'ui', 'node_modules', 'ink', 'package.json');

function makeInkStreams(cols = 100, rows = 26) {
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

  return {
    stdout,
    stdin,
    getOutput: () => output,
  };
}

function sendKeys(stdin, sequence) {
  let delay = 60;
  for (const ch of sequence) {
    setTimeout(() => {
      stdin.write(ch);
    }, delay);
    delay += 60;
  }
}

test('relie-ui --help prints usage and exits 0 without requiring ui/node_modules', () => {
  const out = execFileSync(process.execPath, [BIN_UI, '--help'], { encoding: 'utf8' });
  assert.match(out, /Usage: relie-ui/);
  assert.match(out, /goals, sessions, board, config, or files/);
  assert.match(out, /--no-install/);
});

test('relie-ui accepts optional cockpit subcommand and rejects unknown positionals or invalid --tab', () => {
  const out = execFileSync(process.execPath, [BIN_UI, 'cockpit', '--help'], { encoding: 'utf8' });
  assert.match(out, /Usage: relie-ui \[cockpit\]/);

  assert.throws(
    () => execFileSync(process.execPath, [BIN_UI, 'unknown-cmd'], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err.status === 2 && /Unexpected argument\(s\): unknown-cmd/.test(err.stderr),
  );

  assert.throws(
    () => execFileSync(process.execPath, [BIN_UI, '--tab', 'bogus'], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err.status === 2 && /Invalid --tab: bogus/.test(err.stderr),
  );
});

test('ui/index.mjs renders CockpitApp with real SQLite goals and exits on q', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  assert.equal(typeof runInkCockpit, 'function');

  const db = createFixture();
  addGoal(db, { title: 'Test Ink Goal', project: 'relie-core', doneWhen: 'Renders cleanly' });

  const { stdout, stdin, getOutput } = makeInkStreams();
  const runPromise = runInkCockpit({ db, workspace: ROOT, tab: 'goals', mode: 'standalone', stdout, stdin });
  sendKeys(stdin, ['q']);

  await runPromise;
  db.close();

  const output = getOutput();
  assert.match(output, /relie-ui/);
  assert.match(output, /Test Ink Goal/);
  assert.match(output, /1:goals \(1\)/);
  assert.match(output, /4:config/);
  assert.match(output, /5:files/);
  assert.match(output, /A:approvals \(0\)/);
  assert.match(output, /B:batches/);
});

test('ui/index.mjs switches across all 5 tabs (1-5) and opens A (approvals) and B (batches) overlays', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Tab Switch Goal', project: 'relie-core' });
  createSession(db, { id: 'sess-ui-1', title: 'Test Ink Session', engine: 'claude', project: 'relie-core', goalId });
  saveTurnProposals(db, {
    sessionId: 'sess-ui-1',
    steps: ['[Next] Test Board Proposal'],
  });

  const { stdout, stdin, getOutput } = makeInkStreams(100, 26);
  const runPromise = runInkCockpit({ db, workspace: ROOT, tab: 'goals', stdout, stdin });

  // Cycle tabs 2 (sessions), 3 (board), 4 (config), 5 (files), then A (approvals) -> Esc, B (batch) -> Esc, q (quit)
  sendKeys(stdin, ['2', '3', '4', '5', 'A', '\x1B', 'B', '\x1B', 'q']);

  await runPromise;
  db.close();

  const output = getOutput();
  assert.match(output, /Tab Switch Goal/);
  assert.match(output, /Test Ink Session/);
  assert.match(output, /Test Board Proposal/);
  assert.match(output, /Settings/);
  assert.match(output, /DIR:/);
  assert.match(output, /Pending Approvals/);
  assert.match(output, /Batch View/);
});

test('ui/index.mjs supports initial --tab config and files, and wires connectApi actions', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Goal To Complete', project: 'relie-core' });

  // Start on config tab and quit
  {
    const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'config', stdout, stdin });
    sendKeys(stdin, ['q']);
    await p;
    assert.match(getOutput(), /Links/);
  }

  // Start on files tab and quit
  {
    const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'files', stdout, stdin });
    sendKeys(stdin, ['q']);
    await p;
    assert.match(getOutput(), /DIR:/);
  }

  // Start on goals tab without injected api/mode -> uses connectApi standalone and marks goal done on 'd'
  {
    const { stdout, stdin } = makeInkStreams(100, 24);
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', stdout, stdin });
    sendKeys(stdin, ['d', 'q']);
    await p;
    const updated = getGoal(db, goalId);
    assert.equal(updated.status, 'done');
  }

  db.close();
});
