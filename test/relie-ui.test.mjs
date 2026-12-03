import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, getGoal, setGoalStatus } from '../src/infra/db/goals.mjs';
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
  assert.match(output, /2:board \(0\)/);
  assert.match(output, /3:config/);
  assert.match(output, /4:files/);
  assert.doesNotMatch(output, /2:sessions/);
  assert.match(output, /A:approvals \(0\)/);
  assert.match(output, /B:batches/);
});

test('ui/index.mjs switches across all 4 tabs (1-4) and opens A (approvals) and B (batches) overlays', async (t) => {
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

  // Cycle tabs 2 (board), 3 (config), 4 (files), then A (approvals) -> Esc, B (batch) -> Esc, q (quit)
  sendKeys(stdin, ['2', '3', '4', 'A', '\x1B', 'B', '\x1B', 'q']);

  await runPromise;
  db.close();

  const output = getOutput();
  assert.match(output, /Tab Switch Goal/);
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

test('GoalsView defaults to active status, groups by project in all view, toggles sessions (m), collapses (z), and focuses right (l)', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { groupGoalsByProject } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'goals.mjs')).href);
  const db = createFixture();
  addGoal(db, { title: 'Active Alpha Goal', project: 'alpha' });
  const doneGoalId = addGoal(db, { title: 'Done Alpha Goal', project: 'alpha' });
  setGoalStatus(db, doneGoalId, 'done');
  addGoal(db, { title: 'Unassigned Goal' });
  createSession(db, { id: 'sess-toggle-1', title: 'Inline Session Chat', engine: 'claude', project: 'alpha' });

  const grouped = groupGoalsByProject([
    { id: 1, title: 'A', project: 'alpha' },
    { id: 2, title: 'B', project: null },
  ]);
  assert.deepEqual(
    grouped.rows.map((r) => (r.type === 'header' ? `H:${r.project}` : `G:${r.goal.id}`)),
    ['H:alpha', 'G:1', 'H:(no project)', 'G:2'],
  );

  const { stdout, stdin, getOutput } = makeInkStreams(110, 26);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', mode: 'standalone', stdout, stdin });
  // Verify active default + project grouping, then press l (focus right), h (back), m (show sessions), z (collapse), q (quit)
  sendKeys(stdin, ['l', 'h', 'm', 'z', 'q']);
  await p;
  db.close();

  const out = getOutput();
  assert.match(out, /Status\(s\):active/);
  assert.match(out, /@alpha \(1\)/);
  assert.match(out, /\(no project\) \(1\)/);
  assert.match(out, /Active Alpha Goal/);
  assert.doesNotMatch(out, /Done Alpha Goal/);
  assert.match(out, /Inline Session Chat/);
  assert.match(out, /z:hidden/);
});

test('new session redirects to home (goals) and buildTranscriptLines renders markdown and partial activity', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { buildTranscriptLines } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'sessions.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);

  const lines = buildTranscriptLines(
    [{ id: 1, role: 'assistant', text: '# Heading\n\n- **Bold** item with `code`' }],
    60,
    {
      activeStep: 'Editing index.mjs',
      bullets: ['Reading goals.mjs', 'Editing index.mjs'],
      partialText: 'Streaming **partial** reply',
    },
  );
  const joined = lines.map((l) => `${l.roleLabel}${stripAnsi(l.text)}`).join('\n');
  assert.match(joined, /Heading/);
  assert.match(joined, /Bold item with code/);
  assert.match(joined, /working:/);
  assert.match(joined, /Editing index\.mjs/);
  assert.match(joined, /assistant \(streaming\):/);
  assert.match(joined, /Streaming partial reply/);

  const db = createFixture();
  addGoal(db, { title: 'Goal For Session', project: 'relie-core' });
  const fakeApi = {
    isStandalone: true,
    startForGoal: async (goalId) => {
      createSession(db, { id: 'sess-home-1', title: 'New Home Session', engine: 'claude', goalId });
      return { id: 'sess-home-1' };
    },
  };

  const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: fakeApi, stdout, stdin });
  // Press S to start a new session for the goal -> stays on goals (home) and shows Right:chat
  sendKeys(stdin, ['S', 'q']);
  await p;
  db.close();

  const out = getOutput();
  assert.match(out, /New Home Session/);
  assert.match(out, /Right:chat/);
});

test('GoalDrillDown supports 1-6 section jumps, embedded batches (2:batches) with j/k + Enter, and sessions j/k -> v chat -> Esc back', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { DRILLDOWN_SECTIONS } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'goals.mjs')).href);
  assert.deepEqual(DRILLDOWN_SECTIONS, ['overview', 'batches', 'notes', 'gates', 'sessions', 'tasks']);

  const db = createFixture();
  const goalId = addGoal(db, { title: 'Drilldown Goal', project: 'relie-core' });
  createSession(db, { id: 'sess-g-1', title: 'First Goal Session', engine: 'claude', project: 'relie-core', goalId });
  createSession(db, { id: 'sess-g-2', title: 'Second Goal Session', engine: 'codex', project: 'relie-core', goalId });

  const now = new Date().toISOString();
  const b1 = db
    .prepare(
      `INSERT INTO batches (goal_id, source_session_id, title, project, base_branch, integration_branch, status, created_at, updated_at)
       VALUES (?, 'sess-g-1', ?, 'relie-core', 'main', 'relie/batch-1', 'running', ?, ?)`,
    )
    .run(goalId, 'Batch Alpha', now, now).lastInsertRowid;
  const b2 = db
    .prepare(
      `INSERT INTO batches (goal_id, source_session_id, title, project, base_branch, integration_branch, status, created_at, updated_at)
       VALUES (?, 'sess-g-1', ?, 'relie-core', 'main', 'relie/batch-2', 'done', ?, ?)`,
    )
    .run(goalId, 'Batch Beta', now, now).lastInsertRowid;
  db.prepare(
    `INSERT INTO batch_tasks (batch_id, ord, wave, title, prompt, status, created_at, updated_at)
     VALUES (?, 1, 1, 'Alpha Task One', 'Do alpha', 'running', ?, ?)`,
  ).run(b1, now, now);
  db.prepare(
    `INSERT INTO batch_tasks (batch_id, ord, wave, title, prompt, status, created_at, updated_at)
     VALUES (?, 1, 1, 'Beta Task One', 'Do beta', 'done', ?, ?)`,
  ).run(b2, now, now);

  const sent = [];
  const fakeApi = {
    isStandalone: true,
    sendMessage: async (sessionId, text) => {
      sent.push({ sessionId, text });
    },
  };

  const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: fakeApi, stdout, stdin });

  // l: focus right -> 2: batches -> j: move to second batch -> Enter: inspect tasks -> Esc: back to batches
  // -> 5: sessions -> j: move to second session -> v: enter chat -> i: compose -> 'hi' + Enter -> Esc: back to goal drilldown -> q: quit
  sendKeys(stdin, ['l', '2', 'j', '\r', '\x1B', '5', 'j', 'v', 'i', 'hi', '\r', '\x1B', 'q']);

  await p;
  db.close();

  const out = getOutput();
  assert.match(out, /1:overview/);
  assert.match(out, /2:batches\(2\)/);
  assert.match(out, /Batch Alpha/);
  assert.match(out, /Batch Beta/);
  assert.match(out, /Beta Task One|Alpha Task One/);
  assert.match(out, /First Goal Session/);
  assert.match(out, /Second Goal Session/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'hi');
  assert.ok(['sess-g-1', 'sess-g-2'].includes(sent[0].sessionId));
});
