import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, getGoal, setGoalStatus } from '../src/infra/db/goals.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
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
  assert.match(out, /goals, sessions, config, or files/);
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

  assert.throws(
    () => execFileSync(process.execPath, [BIN_UI, '--tab', 'board'], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err.status === 2 && /Invalid --tab: board/.test(err.stderr),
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
  assert.match(output, /2:config/);
  assert.match(output, /3:files/);
  assert.doesNotMatch(output, /board/);
  assert.doesNotMatch(output, /2:sessions/);
  assert.match(output, /A:approvals \(0\)/);
  assert.match(output, /B:batches/);
});

test('ui/index.mjs switches across all 3 tabs (1-3) and opens A (approvals) and B (batches) overlays', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Tab Switch Goal', project: 'relie-core' });
  createSession(db, { id: 'sess-ui-1', title: 'Test Ink Session', engine: 'claude', project: 'relie-core', goalId });

  const { stdout, stdin, getOutput } = makeInkStreams(100, 26);
  const runPromise = runInkCockpit({ db, workspace: ROOT, tab: 'goals', stdout, stdin });

  // Cycle tabs 2 (config), 3 (files), then A (approvals) -> Esc, B (batch) -> Esc, q (quit)
  sendKeys(stdin, ['2', '3', 'A', '\x1B', 'B', '\x1B', 'q']);

  await runPromise;
  db.close();

  const output = getOutput();
  assert.match(output, /Tab Switch Goal/);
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

  // Start on goals tab without injected api/mode -> uses connectApi standalone and marks goal done on 'd' then 'y'
  {
    const { stdout, stdin } = makeInkStreams(100, 24);
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', stdout, stdin });
    sendKeys(stdin, ['d', 'y', 'q']);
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
    [
      { id: 1, role: 'user', text: 'First paragraph\n\nSecond paragraph' },
      { id: 2, role: 'assistant', text: '# Heading\n\n- **Bold** item with `code`' },
    ],
    60,
    {
      activeStep: 'Editing index.mjs',
      bullets: ['Reading goals.mjs', 'Editing index.mjs'],
      partialText: 'Streaming **partial** reply',
    },
  );
  const joined = lines.map((l) => `${l.roleLabel}${stripAnsi(l.text)}`).join('\n');
  assert.doesNotMatch(joined, /\byou:/);
  assert.doesNotMatch(joined, /\bassistant:/);
  assert.match(joined, /│ First paragraph/);
  assert.match(joined, /│ Second paragraph/);
  assert.match(joined, /● .*Heading/);
  assert.match(joined, /Bold item with code/);
  assert.match(joined, /Working · Editing index\.mjs\n  Reading goals\.mjs\n  Editing index\.mjs$/, 'active step shows immediately and tool calls show under the spinner');
  assert.match(joined, /Working/);
  assert.match(joined, /● Streaming partial reply/);

  const retryLines = buildTranscriptLines(
    [{ id: 1, role: 'user', text: 'Check goal' }],
    80,
    {
      activeStep: 'Retrying (HTTP 503: No capacity)…',
      waiting: 'Retrying (HTTP 503: No capacity)…',
      bullets: ['Reading goals.mjs'],
      updatedAt: new Date(Date.now() - 45_000).toISOString(),
    },
  );
  const retryJoined = retryLines.map((l) => `${l.roleLabel}${stripAnsi(l.text)}`).join('\n');
  assert.match(retryJoined, /Retrying \(HTTP 503: No capacity\)… \(45s\)/);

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
  // Press S to open goal session composer, Enter to launch -> stays on goals (home) and shows Right:chat
  sendKeys(stdin, ['S', '\r', 'q']);
  await p;
  db.close();

  const out = getOutput();
  assert.match(out, /New Home Session/);
  assert.match(out, /Right:chat/);
});

test('GoalDrillDown supports 1-5 section jumps, embedded batches (2:batches) with j/k + Enter, and overview sessions j/k -> v chat -> h back -> j/k', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { DRILLDOWN_SECTIONS } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'goals.mjs')).href);
  assert.deepEqual(DRILLDOWN_SECTIONS, ['overview', 'batches', 'notes', 'gates', 'tasks']);

  const db = createFixture();
  const goalId = addGoal(db, { title: 'Drilldown Goal', project: 'relie-core' });
  createSession(db, { id: 'sess-g-1', title: 'First Goal Session', engine: 'claude', project: 'relie-core', goalId });
  createSession(db, { id: 'sess-g-2', title: 'Second Goal Session', engine: 'codex', project: 'relie-core', goalId });
  createSession(db, { id: 'sess-g-3', title: 'Third Goal Session', engine: 'claude', project: 'relie-core', goalId });
  createSession(db, { id: 'sess-g-4', title: 'Fourth Goal Session', engine: 'claude', project: 'relie-core', goalId });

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
  // -> 1: overview -> j: move to second session -> v: enter chat -> i: compose -> 'hi' + Enter
  // -> h: back to overview -> j: move to third session -> Enter: enter third session chat -> i: compose -> 'yo' + Enter -> q: quit
  sendKeys(stdin, ['l', '2', 'j', '\r', '\x1B', '1', 'j', 'v', 'i', 'hi', '\r', 'h', 'j', '\r', 'i', 'yo', '\r', 'q']);

  await p;
  db.close();

  const out = getOutput();
  assert.match(out, /1:overview/);
  assert.match(out, /2:batches\(2\)/);
  assert.match(out, /Batch Alpha/);
  assert.match(out, /Batch Beta/);
  assert.match(out, /Beta Task One|Alpha Task One/);
  assert.match(out, /First Goal Session/);
  assert.match(out, /Fourth Goal Session/);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, 'hi');
  assert.equal(sent[1].text, 'yo');
  assert.notEqual(sent[0].sessionId, sent[1].sessionId, 'h back then j should move to the next session');
});

test('CockpitApp stays strictly below stdout.rows so Ink never emits clearTerminal flicker', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  addGoal(db, {
    title: 'Long goal title that should never overflow the lower viewport or trigger clearTerminal',
    project: 'relie-core',
    doneWhen: 'Renders without clearTerminal',
  });

  // Narrow & short terminal (80x18) to stress footer/body wrapping
  const { stdout, stdin, getOutput } = makeInkStreams(80, 18);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', mode: 'standalone', stdout, stdin });

  setTimeout(() => {
    stdout.columns = 90;
    stdout.rows = 20;
    stdout.emit('resize');
  }, 150);

  sendKeys(stdin, ['r', '2', '3', '4', '1', 'q']);

  await p;
  db.close();

  const out = getOutput();
  assert.equal(
    out.includes('\x1b[2J'),
    false,
    'CockpitApp should never emit clearTerminal (\\x1b[2J) during renders or tab switches',
  );
  assert.match(out, /relie-ui/);
});

test('GoalsView renders status indicators without repetitive text, supports overview j/k hop, sessions launch/dismiss, and n new goal/chat composer', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);

  const db = createFixture();
  const g2 = addGoal(db, { title: 'Waiting Goal', project: 'relie-core' });
  setGoalStatus(db, g2, 'waiting');
  const g1 = addGoal(db, { title: 'Working Goal', project: 'relie-core' });
  setGoalStatus(db, g1, 'working');
  createSession(db, { id: 'sess-ov-1', title: 'Overview Session', engine: 'claude', project: 'relie-core', goalId: g1 });
  db.prepare("UPDATE sessions SET model = 'sonnet' WHERE id = 'sess-ov-1'").run();
  saveTurnProposals(db, {
    sessionId: 'sess-ov-1',
    goalId: g1,
    steps: ['[Gate] Commit changes'],
  });

  const closedSessions = [];
  const launchedForGoal = [];
  const createdCalls = [];
  const fakeApi = {
    isStandalone: true,
    models: async () => ({ claude: [{ id: 'sonnet', label: 'Sonnet' }], agy: [] }),
    closeSession: async (id) => {
      closedSessions.push(id);
    },
    startForGoal: async (goalId) => {
      launchedForGoal.push(goalId);
      createSession(db, { id: 'sess-launched-1', title: 'Launched Session', engine: 'claude', goalId });
      return { id: 'sess-launched-1' };
    },
    createSession: async (req) => {
      createdCalls.push(req);
      const newGoalId = addGoal(db, { title: 'Build widget', project: req.project });
      createSession(db, { id: 'sess-created-1', title: 'Build widget', engine: req.engine || 'claude', project: req.project, goalId: newGoalId });
      return { id: 'sess-created-1', project: req.project, raw: { goalId: newGoalId } };
    },
  };

  // 1) l: focus right overview -> j: hop from gate to session -> Enter: open session chat -> Esc: back to overview
  // -> x: dismiss session -> n: open goal session composer -> Enter: launch session (opens chat) -> Esc: back to drilldown -> h: back to left
  // -> n: open new goal/chat composer -> i: focus prompt -> type 'Build widget' + Enter -> q: quit
  const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: fakeApi, stdout, stdin });

  sendKeys(stdin, [
    'l',
    'j',
    '\r',
    '\x1B',
    'x',
    'n',
    '\r',
    '\x1B',
    'h',
    'n',
    'i',
    'B', 'u', 'i', 'l', 'd', ' ', 'w', 'i', 'd', 'g', 'e', 't',
    '\r',
    'q',
  ]);

  await p;
  db.close();

  const plain = stripAnsi(getOutput());
  // Status indicators & legend rendered on left panel, with 2-line goal hierarchy
  assert.match(plain, /●work/);
  assert.match(plain, /◐wait/);
  assert.match(plain, /◐ #1/);
  assert.match(plain, /Waiting Goal/);
  assert.match(plain, /● #2/);
  assert.match(plain, /Working Goal/);
  // Sessions action buttons rendered in overview
  assert.match(plain, /n\/S:Launch/);
  assert.match(plain, /x:Dismiss/);
  // Dismiss & launch wired
  assert.deepEqual(closedSessions, ['sess-ov-1']);
  assert.deepEqual(launchedForGoal, [g1]);
  // New goal composer rendered, submitted, and focused
  assert.match(plain, /New Goal \+ Chat/);
  assert.equal(createdCalls.length, 1);
  assert.equal(createdCalls[0].prompt, 'goal: Build widget');
  assert.match(plain, /Right:chat/);

  // Compact right-edge status uses the shared glyph + label + elapsed vocabulary:
  // `working` is shown as `● running <age>`, waiting as `◐ waiting <age> ago`,
  // and engine/model collapses to a muted tag instead of a bright status pill.
  assert.match(plain, /● running \d+[smhd]/, 'working goal shows ● running with elapsed time');
  assert.match(plain, /◐ waiting \d+[smhd] ago/, 'waiting goal shows ◐ waiting with a completion age');
  assert.match(plain, /claude · sonnet/, 'engine/model renders as a single compact tag');
  assert.doesNotMatch(plain, /\bActive\b/, 'rows no longer render the redundant Active pill');
});

test('Gate dismissal refreshes GoalDrillDown immediately, goals sort by last active, and chat wraps multi-line input', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { wrapComposerText } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'sessions.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);
  const { takeProposal } = await import(pathToFileURL(join(ROOT, 'src', 'infra', 'db', 'board.mjs')).href);

  // Multi-line composer wrapping
  const wrapped = wrapComposerText('hello world this is a long paragraph that should wrap cleanly', 20);
  assert.ok(wrapped.length >= 3, 'long composer text should wrap into multiple lines');
  assert.ok(wrapped.every((l) => l.length <= 20));

  const db = createFixture();
  const olderId = addGoal(db, { title: 'Older Goal', project: 'relie-core', now: '2026-12-01T10:00:00Z' });
  const newerId = addGoal(db, { title: 'Newer Goal', project: 'relie-core', now: '2026-12-01T11:00:00Z' });
  // Make olderId more recently active via status event
  setGoalStatus(db, olderId, 'working', { now: '2026-12-02T12:00:00Z' });

  createSession(db, { id: 'sess-gate-1', title: 'Gate Session', engine: 'claude', project: 'relie-core', goalId: olderId });
  const [gatePropId] = saveTurnProposals(db, {
    sessionId: 'sess-gate-1',
    goalId: olderId,
    steps: ['[Gate] Commit changes'],
  });

  const fakeApi = {
    isStandalone: true,
    dismissProposal: async (id) => {
      takeProposal(db, id);
      return { ok: true };
    },
  };

  const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: fakeApi, stdout, stdin });

  // Older Goal (#1) is sorted first because its lastActiveAt is newest; l: focus right -> x: dismiss gate -> q: quit
  sendKeys(stdin, ['l', 'x', 'q']);

  await p;
  const remainingGates = db.prepare('SELECT COUNT(*) AS n FROM proposals WHERE id = ?').get(gatePropId).n;
  db.close();

  assert.equal(remainingGates, 0, 'gate should be dismissed in DB');
  const plain = stripAnsi(getOutput());
  // After dismissing the only gate, the drilldown should refresh to Gates:0
  assert.match(plain, /Gates:0/);
  assert.ok(plain.indexOf('#1') < plain.indexOf('#2'), 'most recently active goal (#1) should appear above #2');
});

test('Sessions in goals use compact status indicators, sort newest first, track unseen finished sessions, and createFlickerFreeStdout diffs without eraseLines', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { runInkCockpit, createFlickerFreeStdout } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);
  const { EventEmitter } = await import('node:events');

  // 1. Unit test createFlickerFreeStdout
  const writes = [];
  const rawTarget = new EventEmitter();
  rawTarget.columns = 80;
  rawTarget.rows = 24;
  rawTarget.isTTY = true;
  rawTarget.write = (data) => {
    writes.push(String(data));
    return true;
  };
  const buffered = createFlickerFreeStdout(rawTarget);
  buffered.write('line1\nline2\nline3\n');
  assert.equal(writes.length, 1);
  assert.ok(writes[0].startsWith('\x1b[?2026h'), 'wraps frame in DEC 2026 sync begin');
  assert.ok(writes[0].endsWith('\x1b[?2026l'), 'wraps frame in DEC 2026 sync end');
  assert.ok(!writes[0].includes('\x1b[2K'), 'never emits full-line erase \\x1b[2K');

  // Second frame with eraseLines prefix where only line2 changed
  buffered.write('\x1b[2K\x1b[1A\x1b[2K\x1b[1A\x1b[2K\x1b[Gline1\nline2-updated\nline3\n');
  assert.equal(writes.length, 2);
  assert.ok(!writes[1].includes('line1'), 'unchanged line1 should not be rewritten');
  assert.ok(writes[1].includes('\x1b[2;1Hline2-updated\x1b[K'), 'only changed line2 is updated in place');
  assert.ok(!writes[1].includes('line3'), 'unchanged line3 should not be rewritten');
  assert.ok(!writes[1].includes('\x1b[2K'), 'eraseLines prefix is stripped');
  buffered.__cleanupFlickerFree();

  // 2. Integration test: compact session indicators, newest-first sort, and seen-file tracking
  const tmpDir = mkdtempSync(join(tmpdir(), 'relie-seen-'));
  const seenFile = join(tmpDir, 'seen.json');
  const db = createFixture();
  try {
    const gId = addGoal(db, { title: 'Session Sorting Goal', project: 'relie-core', now: '2026-12-01T10:00:00Z' });
    createSession(db, {
      id: 'sess-old',
      title: 'Older Idle Session',
      engine: 'claude',
      project: 'relie-core',
      goalId: gId,
      now: '2026-12-01T10:00:00Z',
    });
    createSession(db, {
      id: 'sess-new',
      title: 'Newest Finished Session',
      engine: 'claude',
      project: 'relie-core',
      goalId: gId,
      now: '2026-12-03T12:00:00Z',
    });

    // Pre-populate seenFile with an earlier timestamp so sess-new is unseen and sess-old is already seen
    const { writeFileSync } = await import('node:fs');
    writeFileSync(seenFile, JSON.stringify({ since: '2026-12-02T00:00:00Z', seen: {} }));

    const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', seenFile, stdout, stdin });

    // l: focus right -> v: open first session (sess-new, sorted first!) which marks it seen -> q: quit
    sendKeys(stdin, ['l', 'v', 'q']);
    await p;

    const plain = stripAnsi(getOutput());
    assert.ok(!plain.includes('[idle]'), 'goal overview sessions should not render verbose [idle] text');
    assert.ok(!plain.includes('[running]'), 'goal overview sessions should not render verbose [running] text');
    assert.match(plain, /◆ 1 new/, 'unseen finished session count should appear in overview');
    assert.match(plain, /◆ done \d+[smhd]( ago)?/, 'unseen finished session shows ◆ done and its age');
    assert.match(plain, /◦ idle/, 'a previously seen idle session shows ◦ idle');
    assert.doesNotMatch(plain, /\bActive\b/, 'sessions no longer render the redundant Active pill');
    assert.ok(
      plain.indexOf('Newest Finished Session') < plain.indexOf('Older Idle Session'),
      'newest session should be sorted first in goal overview',
    );

    const { readFileSync } = await import('node:fs');
    const saved = JSON.parse(readFileSync(seenFile, 'utf8'));
    assert.ok(saved.seen['sess-new'], 'visiting the session should record it in seenFile');
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NewChatGoalPane supports t/e/m/d/i hotkeys and goal-scoped session launch; SessionChatPane spaces turns, receives live activity via api.getActivity, and offloads long pastes', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { buildTranscriptLines } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'sessions.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  // 1) Verify buildTranscriptLines inserts a visible blank spacer (' ') between user prompt and agent answer
  const tLines = buildTranscriptLines(
    [
      { id: 1, role: 'user', text: 'Hello agent' },
      { id: 2, role: 'assistant', text: 'Hi human' },
    ],
    60,
    { step: 'Reading files', bullets: ['Reading index.mjs'], partialText: 'Working...' },
  );
  const sepLine = tLines.find((l) => l.key.endsWith('-sep'));
  assert.ok(sepLine, 'separator line should exist between turns');
  assert.equal(sepLine.text, ' ', 'separator line must contain a space so Ink renders a visible blank row');
  assert.equal(tLines.at(-1).text, 'Reading index.mjs', 'tool calls only show under the spinner');
  assert.ok(tLines.some((l) => l.text.includes('Working...')), 'partialText should render');

  // 2) Verify NewChatGoalPane hotkeys (e/m/d/i/t), goal-scoped session launch, long prompt offload, and api.getActivity
  const tmpDir = mkdtempSync(join(tmpdir(), 'relie-ui-hotkeys-'));
  const db = createFixture();
  try {
    const gId = addGoal(db, { title: 'Goal For Session Launch', project: 'relie-core' });
    createSession(db, { id: 'sess-live-1', title: 'Live Activity Session', engine: 'claude', project: 'relie-core', goalId: gId, status: 'working' });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = 'sess-live-1'").run();
    addTurn(db, { session: 'sess-live-1', role: 'user', text: 'Check activity' });

    const createdCalls = [];
    const goalLaunchCalls = [];
    const attachedFiles = [];
    const fakeApi = {
      isStandalone: false,
      available: () => true,
      models: async () => ({
        claude: [{ id: 'sonnet', label: 'Sonnet' }],
        agy: [{ id: 'gemini-3', label: 'Gemini 3' }],
      }),
      getActivity: async (id) =>
        id === 'sess-live-1'
          ? { step: 'Inspecting workspace', bullets: ['Searching ui/views'], partialText: 'Almost done' }
          : null,
      attach: async (name, bytes) => {
        attachedFiles.push({ name, len: bytes.length });
        return { path: `downloads/attachments/${name}` };
      },
      startForGoal: async (goalId, opts) => {
        goalLaunchCalls.push({ goalId, ...opts });
        createSession(db, { id: 'sess-goal-new', title: 'Goal Child', engine: opts.engine || 'claude', goalId });
        return { id: 'sess-goal-new' };
      },
      createSession: async (req) => {
        createdCalls.push(req);
        const newGoalId = addGoal(db, { title: 'Custom Title', project: req.project });
        createSession(db, { id: 'sess-created-2', title: 'Custom Title', engine: req.engine || 'claude', project: req.project, goalId: newGoalId });
        return { id: 'sess-created-2', project: req.project, raw: { goalId: newGoalId } };
      },
    };

    const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
    const p = runInkCockpit({ db, workspace: tmpDir, tab: 'goals', api: fakeApi, stdout, stdin });

    // Open live session via l -> v to verify api.getActivity renders, then Esc back to drilldown
    // Then n inside goal -> e (focus engine) -> e (cycle to agy) -> m (focus model) -> m (cycle to gemini-3)
    // -> i (focus prompt) -> type 'Focus goal' -> Enter (launches startForGoal with engine/model/prompt)
    // -> Esc back to drilldown -> h back to left
    // -> n (new goal/chat) -> t (focus type) -> e -> e (agy) -> d (focus title) -> type 'My Title' -> Esc (hotkeys)
    // -> i (focus prompt) -> paste >30k chars -> Enter -> q
    const longPaste = 'x'.repeat(30_005);
    sendKeys(stdin, [
      'l',
      'v',
      '\x1B',
      'n',
      'e',
      'm',
      'i',
      'F', 'o', 'c', 'u', 's', ' ', 'g', 'o', 'a', 'l',
      '\r',
      '\x1B',
      'h',
      'n',
      't',
      'e',
      'd',
      'M', 'y', ' ', 'T', 'i', 't', 'l', 'e',
      '\x1B',
      'i',
      longPaste,
      '\r',
      'q',
    ]);

    await p;

    const plain = stripAnsi(getOutput());
    assert.match(plain, /Almost done/, 'partialText from api.getActivity should render in SessionChatPane');
    assert.equal(goalLaunchCalls.length, 1);
    assert.equal(goalLaunchCalls[0].goalId, gId);
    assert.equal(goalLaunchCalls[0].engine, 'agy');
    assert.equal(goalLaunchCalls[0].model, 'gemini-3');
    assert.equal(goalLaunchCalls[0].prompt, 'Focus goal');

    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].engine, 'agy');
    assert.ok(attachedFiles.length >= 1, 'long prompt >30k chars should offload via api.attach');
    assert.match(createdCalls[0].prompt, /^goal: My Title\n\[pasted text \(30005 chars, 1 lines\): downloads\/attachments\/pasted-/);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ui/theme.mjs BORDERS presets all render cleanly in Ink <Box>', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { createElement: h } = await import(pathToFileURL(join(ROOT, 'ui', 'node_modules', 'react', 'index.js')).href);
  const { Box, Text, render } = await import(pathToFileURL(join(ROOT, 'ui', 'node_modules', 'ink', 'build', 'index.js')).href);
  const { BORDERS } = await import(pathToFileURL(join(ROOT, 'ui', 'theme.mjs')).href);

  for (const [name, preset] of Object.entries(BORDERS)) {
    assert.ok(['single', 'round', 'double', 'bold', 'singleDouble', 'doubleSingle', 'classic'].includes(preset.borderStyle), `unexpected borderStyle for ${name}: ${preset.borderStyle}`);
    const { stdout, stdin, getOutput } = makeInkStreams(40, 6);
    const instance = render(
      h(Box, { ...preset, paddingX: 1 }, h(Text, null, `preset:${name}`)),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    await new Promise((r) => setTimeout(r, 20));
    instance.unmount();
    assert.match(getOutput(), new RegExp(`preset:${name}`));
  }
});

test('ui/index.mjs keeps the tabs, chat and composer readable at 80x24', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Narrow Goal', project: 'relie-core' });
  createSession(db, { id: 'sess-narrow', title: 'Narrow Session', engine: 'claude', project: 'relie-core', goalId });
  addTurn(db, { session: 'sess-narrow', role: 'user', text: 'hello' });

  const { stdout, stdin, getOutput } = makeInkStreams(80, 24);
  const runPromise = runInkCockpit({
    db,
    workspace: ROOT,
    tab: 'goals',
    api: { isStandalone: true },
    seenFile: null,
    stdout,
    stdin,
  });
  const pause = () => new Promise((r) => setTimeout(r, 250));
  for (const key of ['\r', '\x1B', 'n', '\x1B', 'q']) {
    await pause();
    stdin.write(key);
  }
  await runPromise;
  db.close();

  const output = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.match(output, / 1:goals \(1\) +2:config +3:files +│ +A:approvals \(0\) +B:batches/);
  assert.match(output, /Transcript \(1 turns\) +PgUp/);
  assert.match(output, /\[e\] Engine:/);
  assert.match(output, /\[m\] Model:/);
});

test('GoalsView overview renders attention, live sessions, and collapsed context zones in order', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);

  const db = createFixture();
  const now = '2026-12-03T12:00:00.000Z';
  const goalId = addGoal(db, {
    title: 'Zone Order Goal',
    project: 'relie-core',
    doneWhen: 'Ships green',
    rules: 'Stay focused',
  });
  createSession(db, { id: 'sess-zone-1', title: 'Zone Live Session', engine: 'claude', project: 'relie-core', goalId });
  db.prepare(
    `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
     VALUES ('sess-zone-1', '[Gate] Approve the deploy', ?, ?, 'gate')`,
  ).run(now, goalId);
  db.prepare(
    `INSERT INTO tasks (title, goal_id, priority, created_at)
     VALUES ('Zone open task', ?, 2, ?)`,
  ).run(goalId, now);

  const { stdout, stdin, getOutput } = makeInkStreams(160, 32);
  const p = runInkCockpit({
    db,
    workspace: ROOT,
    tab: 'goals',
    mode: 'standalone',
    api: { isStandalone: true },
    stdout,
    stdin,
  });
  sendKeys(stdin, ['q']);
  await p;
  db.close();

  const plain = stripAnsi(getOutput());
  // Zone 1 (attention): one Next strip folding metrics + blocker + pending, then gates.
  assert.match(plain, /Next  ⚑ 1 gate: \[Gate\] Approve the deploy/);
  assert.match(plain, /OPEN GATES \(1\)/);
  // Zone 2 (live sessions) and its tasks.
  assert.match(plain, /SESSIONS \(1\)/);
  assert.match(plain, /Zone Live Session/);
  assert.match(plain, /TASKS \(1\/1\)/);
  assert.match(plain, /Zone open task/);
  // Zone 3 (collapsed context): single-line DONE WHEN / RULES.
  assert.match(plain, /DONE WHEN  Ships green/);
  assert.match(plain, /RULES  Stay focused/);

  const zoneAnchors = [
    'Next  ⚑',
    'OPEN GATES (1)',
    'SESSIONS (1)',
    'TASKS (1/1)',
    'DONE WHEN  Ships green',
    'RULES  Stay focused',
  ];
  for (const anchor of zoneAnchors) assert.ok(plain.includes(anchor), `missing overview anchor: ${anchor}`);
  for (let i = 1; i < zoneAnchors.length; i += 1) {
    assert.ok(
      plain.indexOf(zoneAnchors[i - 1]) < plain.indexOf(zoneAnchors[i]),
      `${zoneAnchors[i - 1]} should render before ${zoneAnchors[i]}`,
    );
  }
  assert.doesNotMatch(plain, /PENDING/, 'the old metrics/pending block is folded into the Next strip');
});

test('GoalsView overview stays compact and unclipped at 80x24', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);

  const db = createFixture();
  const now = '2026-12-03T12:00:00.000Z';
  const goalId = addGoal(db, {
    title: 'Compact Zone Goal',
    project: 'relie-core',
    doneWhen: 'No clipping',
    rules: 'Keep it short',
  });
  createSession(db, { id: 'sess-compact-1', title: 'Compact Session', engine: 'claude', project: 'relie-core', goalId });
  db.prepare(
    `INSERT INTO tasks (title, goal_id, priority, created_at)
     VALUES ('Compact task', ?, 2, ?)`,
  ).run(goalId, now);

  const { stdout, stdin, getOutput } = makeInkStreams(80, 24);
  const p = runInkCockpit({
    db,
    workspace: ROOT,
    tab: 'goals',
    mode: 'standalone',
    api: { isStandalone: true },
    stdout,
    stdin,
  });
  sendKeys(stdin, ['q']);
  await p;
  db.close();

  const plain = stripAnsi(getOutput());
  const lines = plain.split('\n');
  for (const line of lines) {
    assert.ok([...line].length <= 80, `rendered line exceeds 80 columns: ${JSON.stringify(line)}`);
  }

  // Compact keeps every zone visible: attention, live sessions, tasks, and
  // the collapsed context lines, while dropping the separate notes block.
  assert.match(plain, /Next/);
  assert.match(plain, /SESSIONS \(1\)/);
  assert.match(plain, /Compact Session/);
  assert.match(plain, /TASKS \(1\/1\)/);
  assert.match(plain, /DONE WHEN  No clipping/);
  assert.match(plain, /RULES  Keep it short/);
  assert.doesNotMatch(plain, /NOTES \(/);
});

test('ui/index.mjs opens the ? help overlay with every key section and closes with Esc', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);

  const db = createFixture();
  addGoal(db, { title: 'Help Goal', project: 'relie-core' });

  const { stdout, stdin, getOutput } = makeInkStreams(120, 32);
  const p = runInkCockpit({
    db,
    workspace: ROOT,
    tab: 'goals',
    mode: 'standalone',
    api: { isStandalone: true },
    stdout,
    stdin,
  });
  // ?: open help -> Esc: close it -> 2: prove normal input resumed -> q: quit
  sendKeys(stdin, ['?', '\x1B', '2', 'q'], 120);
  await p;
  db.close();

  const plain = stripAnsi(getOutput());
  assert.match(plain, /Global/);
  assert.match(plain, /Goals list/);
  assert.match(plain, /Goal overview/);
  assert.match(plain, /goals · config · files/);
  assert.match(plain, /overview · batches · notes · gates · tasks/);
  assert.match(plain, /\? \/ Esc: close/);
  assert.match(plain, /\? help/, 'footer advertises the help overlay');
  // The footer is now the minimal focus indicator + three global entry points;
  // the old width-adaptive keybind dump is gone (its detail lives in this overlay).
  assert.match(plain, /focus list/, 'footer shows the focus indicator');
  assert.match(plain, /Ctrl\+K\s+palette/, 'footer advertises the command palette');
  assert.match(plain, /q quit/, 'footer advertises quit');
  assert.doesNotMatch(
    plain,
    /A:appr\b|B:batch\b|r:refresh|1-3:tabs|1-5:sect/,
    'footer no longer dumps the full keybind map',
  );
  assert.match(plain, /Settings/, 'Esc should close help and restore normal tab navigation');
});

test('Ctrl+K opens the command palette, filters actions, runs one, and closes with Esc', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);

  const db = createFixture();
  addGoal(db, { title: 'Palette Goal', project: 'relie-core' });

  const { stdout, stdin, getOutput } = makeInkStreams(120, 32);
  const p = runInkCockpit({
    db,
    workspace: ROOT,
    tab: 'goals',
    mode: 'standalone',
    api: { isStandalone: true },
    stdout,
    stdin,
  });
  // Ctrl+K -> type "config" -> Enter switches tab -> Ctrl+K -> Esc closes,
  // leaving normal input active so 3 still switches to Files -> quit.
  sendKeys(stdin, ['\x0B', 'c', 'o', 'n', 'f', 'i', 'g', '\r', '\x0B', '\x1B', '3', 'q'], 80);
  await p;
  db.close();

  const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.match(plain, /Switch to config tab/, 'Ctrl+K renders context-aware commands');
  assert.match(plain, /Settings/, 'picking a tab command switches the tab');
  assert.match(plain, /Ctrl\+K/, 'footer advertises the palette');
  assert.match(plain, /focus\s+list|focus\s+detail/, 'footer shows the focus indicator');
  assert.match(plain, /\? help/, 'footer keeps the help hint');
  assert.match(plain, /q quit/, 'footer keeps the quit hint');
  assert.match(plain, /DIR:/, 'Esc closes the palette and normal keys still work');
});

test('PaletteView syncs items without resetting query, closes on Ctrl+K, includes overlay actions, and avoids paddingX clipping', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { createRequire } = await import('node:module');
  const uiReq = createRequire(join(ROOT, 'ui', 'package.json'));
  const React = uiReq('react');
  const { render } = await import(pathToFileURL(uiReq.resolve('ink')).href);
  const { PaletteView, buildPaletteActionItems } = await import(
    pathToFileURL(join(ROOT, 'ui', 'views', 'palette.mjs')).href
  );

  const actions = buildPaletteActionItems({ tab: 'goals', hasGoal: true });
  assert.ok(actions.some((a) => a.id === 'overlay:batches'));
  assert.ok(actions.some((a) => a.id === 'overlay:approvals'));

  const { stdout, stdin, getOutput } = makeInkStreams(50, 12);
  let closed = 0;
  const initialItems = [
    { kind: 'action', id: 'overlay:batches', label: 'Open batches', hint: 'B' },
    { kind: 'goal', id: 'g1', label: 'Alpha goal', hint: 'infra' },
  ];
  const updatedItems = [
    ...initialItems,
    { kind: 'goal', id: 'g2', label: 'Alpha second goal', hint: 'infra' },
  ];

  const inst = render(
    React.createElement(PaletteView, {
      items: initialItems,
      onClose: () => {
        closed += 1;
      },
      width: 50,
      height: 12,
    }),
    { stdout, stdin },
  );

  await new Promise((r) => setTimeout(r, 40));
  stdin.write('A');
  stdin.write('l');
  stdin.write('p');
  await new Promise((r) => setTimeout(r, 40));

  inst.rerender(
    React.createElement(PaletteView, {
      items: updatedItems,
      onClose: () => {
        closed += 1;
      },
      width: 50,
      height: 12,
    }),
  );
  await new Promise((r) => setTimeout(r, 40));

  const midPlain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.match(midPlain, /› Alp█/, 'query is preserved across items updates');
  assert.match(midPlain, /Alpha second goal/, 'new matching items appear after rerender');
  assert.match(midPlain, /│ › \[goal\] Alpha goal\s+infra/, 'PaletteRow aligns at innerWidth without extra paddingX');

  stdin.write('\x0b');
  await new Promise((r) => setTimeout(r, 40));
  inst.unmount();

  assert.equal(closed, 1, 'Ctrl+K / \\x0b closes PaletteView');
});

test('status labels and elapsed timestamps share the compact ●/◆/▲/◦ vocabulary', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { statusLabel, elapsedLabel } = await import(
    pathToFileURL(join(ROOT, 'ui', 'views', 'goals.mjs')).href
  );
  const { STATUS_GLYPHS, THEME } = await import(pathToFileURL(join(ROOT, 'ui', 'theme.mjs')).href);

  // Raw enum text is never surfaced: every running-ish status collapses to `running`.
  assert.equal(statusLabel('working'), 'running');
  assert.equal(statusLabel('active'), 'running');
  assert.equal(statusLabel('done'), 'done');
  assert.equal(statusLabel('blocked'), 'blocked');
  assert.equal(statusLabel('idle'), 'idle');

  // The shared glyph map backs the compact vocabulary: ● running, ◆ done,
  // ▲ blocked, ◦ idle (distinct from the unseen-finished ◆ indicator).
  assert.deepEqual(
    {
      running: STATUS_GLYPHS.running,
      done: STATUS_GLYPHS.done,
      blocked: STATUS_GLYPHS.blocked,
      idle: STATUS_GLYPHS.idle,
    },
    { running: '●', done: '◆', blocked: '▲', idle: '◦' },
  );
  assert.equal(STATUS_GLYPHS.working, STATUS_GLYPHS.running, 'working and running share the ● glyph');

  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(elapsedLabel('2026-12-05T11:59:48Z', { now }), '12s');
  assert.equal(elapsedLabel('2026-12-05T11:58:00Z', { now, ago: true }), '2m ago');
  assert.equal(elapsedLabel('2026-12-05T11:00:00Z', { now }), '1h');
  assert.equal(elapsedLabel(null, { now }), '', 'missing timestamps render no suffix');

  // The muted model tag and the brighter focus border are first-class tokens.
  assert.equal(THEME.modelMuted, '#64748B');
  assert.equal(THEME.focusBorder, '#7DD3FC');
  assert.notEqual(THEME.focusBorder, THEME.border, 'active pane border is distinct from the inactive border');
});

test('closed goals are one filter press away and keep r:reopen visible while a session row is selected', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Finished Goal', project: 'alpha' });
  setGoalStatus(db, goalId, 'done');
  createSession(db, { id: 'sess-closed-1', title: 'Old Session', engine: 'claude', project: 'alpha', goalId });

  const reopened = [];
  const api = {
    isStandalone: true,
    reopenGoal: async (id) => {
      reopened.push(id);
    },
  };
  const { stdout, stdin, getOutput } = makeInkStreams(80, 24);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api, stdout, stdin });
  // s: active -> closed, l: focus the goal (its session row is selected), r: reopen
  sendKeys(stdin, ['s', 'l', 'r', 'q']);
  await p;
  db.close();

  const out = getOutput();
  assert.match(out, /Finished Goal/);
  const focusedHint = out.split('\n').find((line) => line.includes('1-5:tab'));
  assert.match(focusedHint ?? '', /r:reopen/);
  assert.deepEqual(reopened, [goalId]);
});

test('SessionChatPane redirects running agents on normal send, queues via /queue, and shows optimistic turn + queue', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Live Redirect Goal', project: 'alpha' });
  createSession(db, { id: 'sess-live-1', title: 'Live Session', engine: 'claude', project: 'alpha', goalId });
  db.prepare(`UPDATE sessions SET status = 'running' WHERE id = ?`).run('sess-live-1');

  const events = [];
  let queue = [];
  const api = {
    isStandalone: true,
    stopSession: async (id) => {
      events.push({ type: 'stop', id });
      queue = [];
    },
    sendMessage: async (id, prompt, opts = {}) => {
      events.push({ type: 'send', id, prompt, queue: opts.queue ?? null });
      if (opts.queue === true) {
        queue = [...queue, { prompt }];
      }
    },
    getQueue: async () => [...queue],
    removeQueueItem: async (id, idx) => {
      events.push({ type: 'queue-rm', id, idx });
      queue = queue.filter((_, i) => i !== idx);
      return [...queue];
    },
  };

  const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api, stdout, stdin });

  // l: focus goal drilldown -> v: open session chat
  // -> i: compose -> 'change course' + Enter (should stop then send, and render optimistically)
  // -> i: compose -> '/queue after this' + Enter (should queue without stop, and render queue bar)
  // -> i: compose -> '/queue rm 0' + Enter (should remove queued item)
  // -> /stop + single Enter (should stop the agent immediately on first Enter)
  // -> q: quit
  sendKeys(
    stdin,
    [
      'l',
      'v',
      'i',
      'change course',
      '\r',
      'i',
      '/queue after this',
      '\r',
      'i',
      '/queue rm 0',
      '\r',
      '/',
      'stop',
      '\r',
      'q',
    ],
    45,
  );

  await p;
  db.close();

  assert.deepEqual(events, [
    { type: 'stop', id: 'sess-live-1' },
    { type: 'send', id: 'sess-live-1', prompt: 'change course', queue: null },
    { type: 'send', id: 'sess-live-1', prompt: 'after this', queue: true },
    { type: 'queue-rm', id: 'sess-live-1', idx: 0 },
    { type: 'stop', id: 'sess-live-1' },
  ]);

  const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.match(plain, /change course/, 'submitted redirect message must appear immediately as an optimistic turn');
  assert.match(plain, /Queue \(1 next/, 'queued prompt must be visible in the chat pane');
  assert.match(plain, /queued \[0\] after this/, 'queued prompt text must render');
});

test('SessionChatPane copies the last assistant reply with Ctrl+Y through OSC 52', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Copy Goal', project: 'alpha' });
  createSession(db, { id: 'sess-copy', title: 'Copy Session', engine: 'claude', project: 'alpha', goalId });
  const reply = '**Done.**\nSecond line, unwrapped.';
  addTurn(db, { session: 'sess-copy', role: 'assistant', text: reply });
  addTurn(db, { session: 'sess-copy', role: 'user', text: 'thanks' });

  const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: { isStandalone: true }, stdout, stdin });
  sendKeys(stdin, ['l', 'v', '\x19', 'q']);
  await p;
  db.close();

  assert.ok(getOutput().includes(`\x1b]52;c;${Buffer.from(reply, 'utf8').toString('base64')}\x07`));
});

test('Goal overview keeps tight header/tab spacing and never truncates session StatusIndicator', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Relie-Core Imp', project: 'Engineering' });
  createSession(db, {
    id: 'sess-long-1',
    title: '`test/relie-ui.test.mjs` — update footer/status/glyph assertions (minimal footer and layout checks)',
    engine: 'deepseek',
    model: 'deepseek-v4-pro',
    project: 'Engineering',
    goalId,
  });
  db.prepare(`UPDATE sessions SET status = 'done', model = 'deepseek-v4-pro' WHERE id = ?`).run('sess-long-1');

  const { stdout, stdin, getOutput } = makeInkStreams(120, 30);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: { isStandalone: true }, stdout, stdin });
  sendKeys(stdin, ['q']);
  await p;
  db.close();

  const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const lines = plain.split('\n');
  const tabIdx = lines.findIndex((l) => l.includes('1:overview') && l.includes('2:batches'));
  const nextIdx = lines.findIndex((l, i) => i > tabIdx && l.includes('Next'));
  assert.ok(tabIdx >= 0 && nextIdx > tabIdx, 'expected 1:overview tabs and Next strip');
  assert.ok(nextIdx - tabIdx <= 2, `expected tight gap between tabs and Next strip, got ${nextIdx - tabIdx} lines`);

  const sessLine = lines.find((l) => l.includes('test/relie-ui.test.mjs'));
  assert.ok(sessLine, 'expected long session row to render');
  assert.match(sessLine, /ds·v4-pro/, 'shortened model badge must remain intact after truncated title');
  assert.match(sessLine, /\s◆ done \d+[smhd] ago/, 'status indicator must remain intact with leading space');
});

test('Ctrl+K (\\x0b) finds a closed goal by #id and focuses the detail pane on pick', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  addGoal(db, { title: 'Active Goal', project: 'Engineering' });
  const closedId = addGoal(db, { title: 'Archived Target', project: 'Engineering' });
  setGoalStatus(db, closedId, 'done');

  const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
  const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: { isStandalone: true }, stdout, stdin });
  // Open palette via raw Ctrl+K (\x0b), search by #<closedId>, pick it, then quit.
  sendKeys(stdin, ['\x0b', `#${closedId}`, '\r', 'q'], 55);
  await p;
  db.close();

  const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.match(plain, /Archived Target/, 'picked closed goal must appear after jumping from Ctrl+K');
  assert.match(plain, /focus detail/, 'jumping to a goal from Ctrl+K must focus the detail pane');
});

test('liveStatus displays activeStep immediately and SessionChatPane ticks elapsed wait time while live', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { createElement: h } = await import(pathToFileURL(join(ROOT, 'ui', 'node_modules', 'react', 'index.js')).href);
  const { render } = await import(pathToFileURL(join(ROOT, 'ui', 'node_modules', 'ink', 'build', 'index.js')).href);
  const { SessionChatPane, liveStatus } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'sessions.mjs')).href);

  const now = Date.now();
  assert.equal(liveStatus({ activeStep: 'Running tests', updatedAt: new Date(now).toISOString() }, now), 'Working · Running tests');
  assert.equal(
    liveStatus({ activeStep: 'Running tests', updatedAt: new Date(now - 20_000).toISOString() }, now),
    'Working · Running tests (20s)',
  );
  assert.equal(liveStatus({ activeStep: 'Thinking…', updatedAt: new Date(now).toISOString() }, now), 'Thinking…');
  assert.equal(liveStatus({ updatedAt: new Date(now).toISOString() }, now), 'Working…');
  assert.equal(liveStatus({ updatedAt: new Date(now - 16_000).toISOString() }, now), 'Working · waiting (16s)');

  const db = createFixture();
  let instance;
  try {
    const goalId = addGoal(db, { title: 'Live Tick Goal', project: 'relie-core' });
    const session = {
      id: 'sess-live-tick',
      title: 'Live Tick Session',
      engine: 'claude',
      project: 'relie-core',
      goalId,
      status: 'running',
    };
    createSession(db, session);
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(session.id);
    addTurn(db, { session: session.id, role: 'user', text: 'Run checks' });

    const fixedUpdatedAt = new Date(Date.now() - 15_200).toISOString();
    const fakeApi = {
      isStandalone: false,
      getActivity: async () => ({
        activeStep: 'Running tests',
        updatedAt: fixedUpdatedAt,
      }),
    };

    const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
    instance = render(
      h(SessionChatPane, {
        db,
        api: fakeApi,
        session: { ...session, status: 'running' },
        width: 100,
        height: 24,
      }),
      { stdout, stdin, exitOnCtrlC: false },
    );

    await new Promise((r) => setTimeout(r, 150));
    const initialPlain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.match(initialPlain, /Working · Running tests \(15s\)/, 'initial live status should include activeStep and 15s elapsed');

    await new Promise((r) => setTimeout(r, 1150));
    const tickedPlain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.match(tickedPlain, /Working · Running tests \(16s\)/, 'SessionChatPane should tick elapsed wait time while live');
  } finally {
    instance?.unmount();
    db.close();
  }
});

test('Secondary trigger (:) opens palette from views and overlays, while Ctrl+K toggles from overlays without k-key conflicts', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  try {
    addGoal(db, { title: 'Overlay Goal', project: 'relie-core' });

    const { stdout, stdin, getOutput } = makeInkStreams(120, 30);
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: { isStandalone: true }, stdout, stdin });
    // 1. ':' opens palette from goals tab -> Esc closes
    // 2. '?' opens help overlay -> ':' opens palette from help -> Ctrl+K closes palette
    // 3. 'A' opens approvals overlay -> Ctrl+K opens palette from approvals -> Esc closes
    // 4. 'B' opens batches overlay -> ':' opens palette from batches -> Esc closes -> 'q' quits
    sendKeys(
      stdin,
      [':', '\x1b', '?', ':', '\x0b', 'A', '\x0b', '\x1b', 'B', ':', '\x1b', 'q'],
      55,
    );
    await p;

    const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.match(plain, /Ctrl\+K \/ :/, 'help overlay documents Ctrl+K / :');
    assert.match(plain, /command palette/, 'help overlay documents command palette');
    assert.match(plain, /Switch to config tab/, 'palette opened via : and Ctrl+K from overlays');
  } finally {
    db.close();
  }
});

test('Ctrl+K (\\x0b) does not move cursor up or insert control chars in ApprovalsView, BatchView, FilesView, or SessionsView', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { createRequire } = await import('node:module');
  const uiReq = createRequire(join(ROOT, 'ui', 'package.json'));
  const React = uiReq('react');
  const { render } = await import(pathToFileURL(uiReq.resolve('ink')).href);
  const { ApprovalsView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'approvals.mjs')).href);
  const { FilesView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'files.mjs')).href);
  const { SessionsView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'sessions.mjs')).href);
  const { BatchView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'batch.mjs')).href);

  // ApprovalsView: move down to second item, press \x0b, verify selection stays on second item
  {
    const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
    const proposals = [
      { id: 'ap-1', tool: 'Bash', command: 'echo first' },
      { id: 'ap-2', tool: 'Edit', file_path: 'second.mjs' },
    ];
    let inst;
    try {
      inst = render(React.createElement(ApprovalsView, { proposals, width: 100, height: 24 }), { stdout, stdin });
      await new Promise((r) => setTimeout(r, 30));
      stdin.write('j');
      await new Promise((r) => setTimeout(r, 30));
      stdin.write('\x0b');
      await new Promise((r) => setTimeout(r, 30));
      const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      assert.match(plain, /\[APPROVE\] Edit/, 'ApprovalsView renders second item');
      // Last frame should still show Edit (ap-2) selected, not moved back to Bash (ap-1)
      const lastFrame = plain.split('Pending Approvals (2)').pop() ?? '';
      assert.match(lastFrame, /▎ \[APPROVE\] Edit/, 'Ctrl+K must not move ApprovalsView cursor up');
    } finally {
      inst?.unmount();
    }
  }

  // FilesView: in find mode, ':' types into query and '\x0b' is ignored (not inserted into query)
  {
    const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
    let inst;
    try {
      inst = render(React.createElement(FilesView, { workspace: ROOT, width: 100, height: 24 }), { stdout, stdin });
      await new Promise((r) => setTimeout(r, 30));
      stdin.write('/');
      await new Promise((r) => setTimeout(r, 30));
      stdin.write('a');
      await new Promise((r) => setTimeout(r, 20));
      stdin.write('\x0b');
      await new Promise((r) => setTimeout(r, 20));
      stdin.write(':');
      await new Promise((r) => setTimeout(r, 30));
      const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      assert.match(plain, /a:/, 'FilesView find mode accepts : and ignores \\x0b');
      assert.doesNotMatch(plain, /\x0b/, 'FilesView find mode must not insert raw \\x0b');
    } finally {
      inst?.unmount();
    }
  }

  // SessionsView: move down to second session, press \x0b, verify selection stays on second session
  {
    const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
    const sessions = [
      { id: 's-1', title: 'First Session', status: 'done', engine: 'agy', updatedAt: '2026-01-02T00:00:00Z' },
      { id: 's-2', title: 'Second Session', status: 'done', engine: 'agy', updatedAt: '2026-01-01T00:00:00Z' },
    ];
    let selectedId = null;
    let inst;
    try {
      inst = render(
        React.createElement(SessionsView, {
          sessions,
          selectedIndex: 0,
          onSelect: (_idx, sess) => {
            selectedId = sess?.id;
          },
          width: 100,
          height: 24,
        }),
        { stdout, stdin },
      );
      await new Promise((r) => setTimeout(r, 30));
      stdin.write('j');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(selectedId, 's-2');
      stdin.write('\x0b');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(selectedId, 's-2', 'Ctrl+K must not move SessionsView selection up');
      void getOutput();
    } finally {
      inst?.unmount();
    }
  }

  // BatchView: move down to second batch, press \x0b, verify it does not move back up
  {
    const { stdout, stdin, getOutput } = makeInkStreams(100, 24);
    const db = createFixture();
    let inst;
    try {
      db.prepare(`INSERT INTO batches (id, source_session_id, title, status, created_at, updated_at) VALUES (1, 'sess-1', 'Batch Alpha', 'done', '2026-01-02', '2026-01-02')`).run();
      db.prepare(`INSERT INTO batches (id, source_session_id, title, status, created_at, updated_at) VALUES (2, 'sess-1', 'Batch Beta', 'done', '2026-01-01', '2026-01-01')`).run();
      inst = render(React.createElement(BatchView, { db, width: 100, height: 24 }), { stdout, stdin });
      await new Promise((r) => setTimeout(r, 40));
      stdin.write('j');
      await new Promise((r) => setTimeout(r, 30));
      stdin.write('\x0b');
      await new Promise((r) => setTimeout(r, 30));
      const lastFrame = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('Batch View').pop() ?? '';
      assert.match(lastFrame, /▎ #1 \[done\] Batch Alpha/, 'BatchView keeps second item selected after Ctrl+K');
    } finally {
      inst?.unmount();
      db.close();
    }
  }
});

test('SessionChatPane surfaces live logs, stall diagnostics, sidecar fallback in connected mode, and L log expansion', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { buildTranscriptLines, evaluateLiveHealth, liveStatus } = await import(
    pathToFileURL(join(ROOT, 'ui', 'views', 'sessions.mjs')).href
  );
  const { writeActivity } = await import(pathToFileURL(join(ROOT, 'src', 'infra', 'activity.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);

  const nowMs = Date.parse('2026-12-06T00:05:00.000Z');

  // 1) Immediate activeStep, quiet (25s), stalled (75s), and no-activity diagnostics
  assert.equal(
    liveStatus({ activeStep: 'Running npm test', updatedAt: '2026-12-06T00:04:56.000Z' }, nowMs),
    'Working · Running npm test',
  );
  assert.equal(
    liveStatus({ activeStep: 'Running npm test', updatedAt: '2026-12-06T00:04:35.000Z' }, nowMs),
    'Working · Running npm test (25s)',
  );
  assert.equal(
    liveStatus({ activeStep: 'Running npm test', updatedAt: '2026-12-06T00:03:45.000Z' }, nowMs),
    '⚠ No updates for 1m 15s · last: Running npm test',
  );
  assert.equal(
    liveStatus({ _noActivity: true, startedAt: '2026-12-06T00:03:40.000Z' }, nowMs),
    '⚠ No live activity for 1m 20s — agent may be stuck or running externally',
  );
  assert.equal(
    evaluateLiveHealth({ activeStep: 'Running npm test', lastEventAt: '2026-12-06T00:03:45.000Z' }, { nowMs }).state,
    'stalled',
  );

  // 2) Timestamped logs compact vs expanded + thought preview
  const manyLogs = Array.from({ length: 8 }, (_, i) => `00:04:0${i} ▸ Step ${i + 1}`);
  const compactLines = buildTranscriptLines(
    [{ id: 1, role: 'user', text: 'Fix bug' }],
    80,
    {
      phase: 'thinking',
      activeStep: 'Thinking…',
      thoughtText: 'Checking why updates stall in chat',
      logs: manyLogs,
      updatedAt: '2026-12-06T00:04:58.000Z',
    },
    { nowMs, showAllLogs: false },
  );
  const compactPlain = compactLines.map((l) => stripAnsi(l.text)).join('\n');
  assert.match(compactPlain, /💭 Checking why updates stall in chat/);
  assert.match(compactPlain, /… 3 earlier log entries \(L: expand\)/);
  assert.match(compactPlain, /Step 8/);
  assert.doesNotMatch(compactPlain, /Step 1/);

  const expandedLines = buildTranscriptLines(
    [{ id: 1, role: 'user', text: 'Fix bug' }],
    80,
    {
      phase: 'tool',
      activeStep: 'Step 8',
      logs: manyLogs,
      updatedAt: '2026-12-06T00:04:58.000Z',
    },
    { nowMs, showAllLogs: true },
  );
  const expandedPlain = expandedLines.map((l) => stripAnsi(l.text)).join('\n');
  assert.match(expandedPlain, /Step 1/);
  assert.match(expandedPlain, /Step 8/);

  // 3) Connected mode (isStandalone: false) falls back to sidecar activity file when api.getActivity returns null,
  //    renders stalled header badge, and expands logs on 'L'.
  const tmpDir = mkdtempSync(join(tmpdir(), 'relie-ui-live-logs-'));
  const db = createFixture();
  try {
    const gId = addGoal(db, { title: 'Live Observability Goal', project: 'relie-core' });
    createSession(db, { id: 'sess-obs-1', title: 'Worker Session', engine: 'agy', project: 'relie-core', goalId: gId });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = 'sess-obs-1'").run();
    addTurn(db, { session: 'sess-obs-1', role: 'user', text: 'Investigate' });

    const staleTime = new Date(Date.now() - 95_000).toISOString();
    writeActivity(tmpDir, 'sess-obs-1', {
      phase: 'tool',
      activeStep: 'Running integration suite',
      bullets: ['Running integration suite'],
      logs: [
        '00:01:00 · Starting agy (ACP)…',
        '00:01:02 ▸ Read ui/views/sessions.mjs',
        '00:01:04 ✓ Read ui/views/sessions.mjs',
        '00:01:05 ▸ Edit ui/views/sessions.mjs',
        '00:01:07 ✓ Edit ui/views/sessions.mjs',
        '00:01:08 ▸ Running integration suite',
      ],
      filesChanged: ['ui/views/sessions.mjs'],
      startedAt: staleTime,
      lastEventAt: staleTime,
      updatedAt: staleTime,
    });

    const connectedApi = {
      isStandalone: false,
      available: () => true,
      getActivity: async () => null, // Desktop doesn't own this worker session -> must fall back to sidecar!
    };

    const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
    const p = runInkCockpit({ db, workspace: tmpDir, tab: 'goals', api: connectedApi, stdout, stdin });
    // l -> v opens chat; L expands all 6 logs; q quits
    sendKeys(stdin, ['l', 'v', 'L', 'q']);
    await p;

    const plain = stripAnsi(getOutput());
    assert.match(plain, /⚠ stalled/, 'header shows stalled warning when silent >= 60s');
    assert.match(plain, /⚠ No updates for .*Running integration suite/, 'transcript warns about stall with last step');
    assert.match(plain, /Starting agy \(ACP\)…/, 'pressing L expands earlier sidecar log entries');
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('80x24 GoalDrillDown renders all 5 section tabs including 5:tasks and embedded BatchView without clipping', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const db = createFixture();
  const now = '2026-12-05T19:30:00.000Z';
  const goalId = addGoal(db, { title: 'Narrow 80x24 Goal', project: 'relie-core', doneWhen: 'No clipping' });
  db.prepare(
    `INSERT INTO batches (goal_id, source_session_id, title, base_branch, integration_branch, status, expected_result, created_at, updated_at)
     VALUES (?1, 's1', 'Narrow Batch', 'main', 'feature/narrow', 'completed', 'Fits cleanly', ?2, ?2)`,
  ).run(goalId, now);

  const { stdout, stdin, getOutput } = makeInkStreams(80, 24);
  try {
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', mode: 'standalone', stdout, stdin });
    sendKeys(stdin, ['v', 'q']);
    await p;
    const plain = getOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.match(plain, /1:overview 2:batches\(1\) 3:notes 4:gates 5:tasks/);
    assert.match(plain, /╭──────────────────╮╭──────────────────────────╮/);
  } finally {
    db.close();
  }
});

test('jumpGoalRequest clears after palette pick so closing overlays does not re-hijack focus or block j/k/p/s hotkeys', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const { stripAnsi } = await import(pathToFileURL(join(ROOT, 'src', 'app', 'markdown.mjs')).href);
  const db = createFixture();
  try {
    addGoal(db, { title: 'Alpha Goal', project: 'alpha' });
    addGoal(db, { title: 'Beta Goal', project: 'beta' });

    const { stdout, stdin, getOutput } = makeInkStreams(120, 28);
    const p = runInkCockpit({ db, workspace: ROOT, tab: 'goals', api: { isStandalone: true }, stdout, stdin });
    // 1. Open palette via ':', filter for 'Alpha', pick it (focuses detail pane)
    // 2. Press 'h' back to list
    // 3. Open Approvals overlay ('A') and close with Esc -> GoalsView remounts
    // 4. Focus must stay on 'list' (not re-hijacked to 'detail') so 'p' filters by project
    sendKeys(stdin, [':', 'A', 'l', 'p', 'h', 'a', '\r', 'h', 'A', '\x1b', 'p', 'q'], 60);
    await p;

    const plain = stripAnsi(getOutput());
    assert.match(plain, /Project\(p\):alpha/, 'p must still filter by project after closing overlay post-palette-jump');
    const lastFrame = plain.split('relie-ui').pop() ?? '';
    assert.match(lastFrame, /focus list/, 'closing an overlay after a palette jump must not re-hijack focus to detail');
  } finally {
    db.close();
  }
});
