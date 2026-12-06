import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import { stripAnsi } from '../src/app/markdown.mjs';
import { listBatchPlans } from '../src/app/batch-draft.mjs';
import { batchDraftKey, renderBatchDraft } from '../src/app/views/batch.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skip = existsSync(join(ROOT, 'ui', 'node_modules', 'ink', 'package.json')) ? false : 'ui/node_modules/ink not installed';

const PLAN = `### Expected Result
- The widget works end to end.

| Wave | Task | Owned Files | Expected Outcome | Verification |
| :--- | :--- | :--- | :--- | :--- |
| Wave 1 | Build the widget store | \`src/store.mjs\` | Store saves widgets | \`node --test\` |
| Wave 2 | Render the widget panel | \`src/panel.mjs\` | Panel lists widgets | \`node --test\` |`;

function seed() {
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Ship widgets', project: 'relie-core' });
  createSession(db, { id: 'sess-plan', title: 'Plan widgets', engine: 'claude', project: 'relie-core', goalId, status: 'idle' });
  addTurn(db, { session: 'sess-plan', role: 'user', text: '/batch-plan widgets' });
  addTurn(db, { session: 'sess-plan', role: 'assistant', text: PLAN });
  saveTurnProposals(db, {
    sessionId: 'sess-plan',
    steps: ['[Wave 1] Build the widget store in src/store.mjs', '[Wave 2] Render the widget panel in src/panel.mjs'],
  });
  return { db, goalId };
}

/** Runs the real cockpit, returning helpers to press keys and read the last painted frame. */
async function startCockpit(db, api, { columns = 180, rows = 36 } = {}) {
  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const workspace = mkdtempSync(join(tmpdir(), 'relie-ui-plan-'));
  const stdout = new PassThrough();
  stdout.columns = columns;
  stdout.rows = rows;
  let frame = '';
  stdout.on('data', (chunk) => {
    const text = stripAnsi(chunk.toString('utf8'));
    if (text.includes('\n')) frame = text;
  });
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const done = runInkCockpit({ db, workspace, api, seenFile: null, stdout, stdin });
  const wait = () => new Promise((r) => setTimeout(r, 70));
  await wait();
  return {
    press: async (...keys) => {
      for (const key of keys) {
        stdin.write(key);
        await wait();
      }
    },
    frame: () => frame,
    quit: async () => {
      stdin.write('\x03'); // Ink exits on Ctrl+C whatever has focus
      await done;
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

test('listBatchPlans finds wave-tagged steps by goal and session, and ignores plain next steps', () => {
  const { db, goalId } = seed();
  createSession(db, { id: 'sess-plain', title: 'Plain', engine: 'claude', project: 'other', status: 'idle' });
  saveTurnProposals(db, { sessionId: 'sess-plain', steps: ['Write the release notes', 'Update the changelog file'] });

  const plans = listBatchPlans(db);
  assert.deepEqual(plans.map((p) => p.sessionId), ['sess-plan']);
  assert.deepEqual(plans[0].tasks.map((t) => t.wave), [1, 2]);
  assert.equal(listBatchPlans(db, { goalId }).length, 1);
  assert.equal(listBatchPlans(db, { goalId: goalId + 1 }).length, 0);
  assert.equal(listBatchPlans(db, { sessionId: 'sess-plain' }).length, 0);
  db.close();
});

test('a /batch-plan shows up in its session and can be configured and launched', { skip }, async () => {
  const { db, goalId } = seed();
  const launches = [];
  const api = {
    models: async () => ({ claude: [{ id: 'opus', label: 'Opus' }], agy: [{ id: 'gemini-3', label: 'Gemini 3' }] }),
    startBatch: async (req) => {
      launches.push(req);
      if (launches.length === 1) throw new Error('Engine busy');
      for (const id of req.proposalIdsToConsume) db.prepare('DELETE FROM proposals WHERE id = ?').run(id);
      return { id: 7 };
    },
  };
  const app = await startCockpit(db, api);
  try {
    await app.press('l', 'v');
    assert.match(app.frame(), /Batch plan ready \(2 tasks\) · b: review & launch/);
    assert.match(app.frame(), /Wave 1 +│ Build the widget/, 'the plan table renders as a table');

    await app.press('b');
    assert.match(app.frame(), /The widget works end to end/);
    assert.match(app.frame(), /concurrency: 3/);

    await app.press('e', 'm', ']', 'j', ' ');
    assert.match(app.frame(), /agent: agy · model: Gemini 3/);
    assert.match(app.frame(), /concurrency: 4 · 1 active · 1 skipped/);

    await app.press('\r');
    assert.match(app.frame(), /Engine busy/, 'a failed launch keeps the draft open');
    await app.press('\r');
    assert.equal(launches.length, 2);
    const req = launches[1];
    assert.equal(req.goalId, goalId);
    assert.equal(req.sourceSessionId, 'sess-plan');
    assert.equal(req.maxConcurrency, 4);
    assert.equal(req.tasks.length, 1);
    assert.equal(req.tasks[0].engine, 'agy');
    assert.equal(req.tasks[0].model, 'gemini-3');
    assert.deepEqual(req.tasks[0].ownedFiles, ['src/store.mjs']);
    assert.match(app.frame(), /Batch launched/);
  } finally {
    await app.press('\x1b');
    await app.quit();
    db.close();
  }
});

test('the batches overlay lists a waiting plan and Enter opens its draft', { skip }, async () => {
  const { db } = seed();
  const app = await startCockpit(db, {});
  try {
    await app.press('B');
    assert.match(app.frame(), /\[plan\] Goal #\d+: Ship widgets/);
    assert.match(app.frame(), /Not launched yet/);
    await app.press('\r');
    assert.match(app.frame(), /Enter: launch · Esc: back/);
    await app.press('\x1b');
    assert.match(app.frame(), /Not launched yet/);
  } finally {
    await app.press('\x1b');
    await app.quit();
    db.close();
  }
});

test('the chat input suggests skills for / and repos for @, even when one list never answers', { skip }, async () => {
  const { db } = seed();
  const sent = [];
  const api = {
    skills: async () => [
      { name: 'batch-plan', description: 'Plans a batch.' },
      { name: 'brief', description: 'Project brief.' },
    ],
    links: async () => [{ name: 'lumigna', path: 'C:/repos/Lumigna' }],
    plugins: () => new Promise(() => {}),
    sendMessage: async (id, text) => sent.push({ id, text }),
  };
  const app = await startCockpit(db, api);
  try {
    await app.press('l', 'v', '/');
    assert.match(app.frame(), /\/batch-plan +Plans a batch/);
    assert.match(app.frame(), /\/brief/);
    await app.press('b', 'a', '\r');
    assert.match(app.frame(), /> \/batch-plan ?█/);
    assert.equal(sent.length, 0, 'Enter picks the suggestion instead of sending');

    await app.press('@', 'l', 'u');
    assert.match(app.frame(), /@lumigna +repo · C:\/repos\/Lumigna/);
    await app.press('\t', '\r');
    assert.deepEqual(sent, [{ id: 'sess-plan', text: '/batch-plan @lumigna' }]);

    // The new-chat prompt has the same suggestions; Esc closes the popup, not the prompt.
    await app.press('\x1b', 'n', 'i', '/', 'b', 'r');
    assert.match(app.frame(), /> \/brief/);
    await app.press('\x1b');
    assert.doesNotMatch(app.frame(), /Project brief/);
    assert.match(app.frame(), /\/br█/);
  } finally {
    await app.press('\x1b', '\x1b');
    await app.quit();
    db.close();
  }
});

test('the chat and new-chat inputs can be edited anywhere, not just at the end', { skip }, async () => {
  const { db } = seed();
  const sent = [];
  const created = [];
  const api = {
    sendMessage: async (id, text) => sent.push(text),
    startForGoal: async (goalId, opts) => {
      created.push(opts.prompt);
      return { id: 'sess-plan' };
    },
  };
  const LEFT = '\x1b[D';
  const app = await startCockpit(db, api);
  try {
    await app.press('l', 'v', 'i', 'fix the tabel now');
    await app.press('\x1b[1;5D', LEFT + LEFT + LEFT, '\x7f', 'l', '\x1b[3~');
    await app.press('\x1b[H', 'Please ', '\x1b[F', '!');
    assert.match(app.frame(), /> Please fix the/);
    await app.press('\x0a', 'line two', '\x1b[A', '\x1b[H', '> ', '\r');
    assert.deepEqual(sent, ['> Please fix the tall now!\nline two']);

    await app.press('\x1b', 'n', 'i', 'world', '\x1b[H', 'hello ', '\r');
    assert.deepEqual(created, ['hello world']);
  } finally {
    await app.press('\x1b', '\x1b');
    await app.quit();
    db.close();
  }
});

test('a running chat shows what the agent says, its last tool calls only under the spinner, and stops when the turn ends', { skip }, async () => {
  const { db } = seed();
  db.prepare("UPDATE sessions SET status = 'running' WHERE id = 'sess-plan'").run();
  let logs = [];
  let bullets = ['The store drops widgets on save.', 'Changes (1 file): src/store.mjs'];
  const api = { isStandalone: false, getActivity: async () => ({ bullets, logs, filesChanged: ['src/store.mjs'], activeStep: 'Reading panel.mjs' }) };
  const app = await startCockpit(db, api);
  try {
    await app.press('l', 'v');
    assert.match(app.frame(), /● The store drops widgets on save\./);
    logs = ['⚡ Run Terminal'];
    bullets = ['Now: Running npm test'];
    await new Promise((r) => setTimeout(r, 500));
    logs = [...logs, '📄 Read panel.mjs', '! Held for your approval'];
    bullets = ['Now: Reading panel.mjs', 'Searched: files', 'Checks: 2 of 16 failed (last: Terminal)'];
    await new Promise((r) => setTimeout(r, 500));
    assert.match(app.frame(), /The store drops widgets on save\./, 'the last note stays while tools run');
    assert.match(app.frame(), /Working · changed store\.mjs/);
    assert.match(app.frame(), /Working · changed[^\n]*\n[^\n]*Running npm test[^\n]*\n[^\n]*Reading panel\.mjs/);
    assert.doesNotMatch(app.frame(), /● (Running|Reading)|Searched|Checks:|Held for/);

    logs = [...logs, '🔎 Search "widget"'];
    bullets = ['Searched: widget'];
    await new Promise((r) => setTimeout(r, 500));
    assert.match(app.frame(), /Reading panel\.mjs[^\n]*\n[^\n]*Search "widget"/, 'a call that ended between polls still shows');
    assert.doesNotMatch(app.frame(), /Running npm test/, 'only the last two calls stay');

    setStatus(db, 'sess-plan', 'idle');
    await new Promise((r) => setTimeout(r, 2500));
    assert.doesNotMatch(app.frame(), /Working|drops widgets|Search "widget"/);
  } finally {
    await app.press('\x1b');
    await app.quit();
    db.close();
  }
});

test("the goal's batches tab shows what a batch is expected to deliver", { skip }, async () => {
  const { db, goalId } = seed();
  db.prepare('DELETE FROM proposals').run();
  const now = new Date().toISOString();
  // Like most batches, this one doesn't store its expected result: it comes from the plan in its source session.
  const id = Number(
    db
      .prepare(
        `INSERT INTO batches (goal_id, source_session_id, title, base_branch, integration_branch, status, created_at, updated_at)
         VALUES (?, 'sess-plan', 'Widgets', 'main', 'relie/b1', 'completed', ?, ?)`,
      )
      .run(goalId, now, now).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO batch_tasks (batch_id, ord, wave, title, prompt, engine, status, created_at, updated_at)
     VALUES (?, 0, 1, 'Build the widget store', 'Build it', 'claude', 'done', ?, ?)`,
  ).run(id, now, now);
  const app = await startCockpit(db, {});
  try {
    await app.press('l', '2');
    assert.match(app.frame(), /Expected result/);
    assert.match(app.frame(), /• The widget works end to end\./);
    await app.press('l');
    assert.match(app.frame(), /Outcome: +Store saves widgets/);
    await app.press('i');
    assert.match(app.frame(), /Expected result[\s\S]*Build the widget store[\s\S]*Verify: +node --test/);
    await app.press('i');
    assert.match(app.frame(), /Items \(1\)/);
  } finally {
    await app.press('\x1b');
    await app.quit();
    db.close();
  }
});

test('a finished batch can be reviewed, fixed and merged from the batches window', { skip }, async () => {
  const db = createFixture();
  const now = new Date().toISOString();
  const id = Number(
    db
      .prepare(
        `INSERT INTO batches (source_session_id, title, base_branch, integration_branch, status, created_at, updated_at)
         VALUES ('s', 'Widgets', 'main', 'relie/b1', 'completed', ?, ?)`,
      )
      .run(now, now).lastInsertRowid,
  );
  const calls = [];
  const api = {
    startReview: async (b) => {
      calls.push(['review', b]);
      db.prepare(
        `INSERT INTO batch_reviews (batch_id, round, profile, status, verdict, summary, created_at, updated_at)
         VALUES (?, 1, 'two-stage', 'completed', 'CHANGES_REQUESTED', 'Missing check', ?, ?)`,
      ).run(b, now, now);
    },
    fixWave: async (b) => calls.push(['fix', b]),
    mergeBatch: async (b) => {
      calls.push(['merge', b]);
      if (calls.filter(([c]) => c === 'merge').length === 1) throw new Error('repo has uncommitted changes');
      db.prepare("UPDATE batches SET status = 'merged' WHERE id = ?").run(b);
    },
  };
  const app = await startCockpit(db, api);
  try {
    await app.press('B');
    assert.match(app.frame(), /r: review · M: merge/);
    await app.press('r');
    assert.match(app.frame(), /r: review · F: fix findings · M: merge/);
    db.prepare("UPDATE batch_reviews SET summary = 'Late finding' WHERE batch_id = ?").run(id);
    await new Promise((r) => setTimeout(r, 1300));
    assert.match(app.frame(), /Late finding/, 'changes made by this process show up without a refresh key');
    await app.press('F', 'M');
    assert.match(app.frame(), /Press M again to merge batch #\d+ into main/);
    assert.deepEqual(calls, [['review', id], ['fix', id]], 'merge waits for the second press');
    await app.press('M');
    assert.match(app.frame(), /repo has uncommitted changes/);
    await app.press('M', 'M');
    assert.equal(calls.length, 4);
    assert.match(app.frame(), /Merged \(batch #/);
    assert.doesNotMatch(app.frame(), /M: merge/, 'a merged batch has nothing left to run');
  } finally {
    await app.press('\x1b');
    await app.quit();
    db.close();
  }
});

test('batchDraftKey and renderBatchDraft support scrollable full-detail inspection', () => {
  const draft = {
    title: 'Long Draft',
    concurrency: 2,
    expectedResult: 'Line 1\nLine 2\nLine 3\nLine 4',
    tasks: [
      { title: 'Task A', wave: 1, prompt: 'Do task A thoroughly', ownedFiles: ['a.mjs'], expectedOutcome: 'A works' },
      { title: 'Task B', wave: 2, prompt: 'Do task B thoroughly', ownedFiles: ['b.mjs'], expectedOutcome: 'B works' },
    ],
  };
  let state = { draft, cursor: 0, expanded: false, scroll: 0, pageSize: 4, maxScroll: 10 };
  state = batchDraftKey(state, 'i').state;
  assert.equal(state.expanded, true);
  assert.equal(state.scroll, 0);

  state = batchDraftKey(state, 'j').state;
  assert.equal(state.scroll, 1);
  state = batchDraftKey(state, '\x1b[6~').state; // PgDn
  assert.equal(state.scroll, 5);
  state = batchDraftKey(state, '\x1b[5~').state; // PgUp
  assert.equal(state.scroll, 1);
  state = batchDraftKey(state, 'k').state;
  assert.equal(state.scroll, 0);

  const unclipped = stripAnsi(renderBatchDraft({ draft, cursor: 0, expanded: true, width: 80, height: null, chrome: false }));
  assert.match(unclipped, /Line 4/);
  assert.match(unclipped, /Do task A thoroughly/);
  assert.match(unclipped, /Do task B thoroughly/);

  // Esc exits inspection mode without cancelling the draft
  const afterEsc = batchDraftKey(state, 'escape');
  assert.equal(afterEsc.intent, null);
  assert.equal(afterEsc.state.expanded, false);
});

test('BatchDraftPane supports scrollable full-detail inspection via i + j/k/PgUp/PgDn', { skip }, async () => {
  const db = createFixture();
  const goalId = addGoal(db, { title: 'Long plan goal', project: 'relie-core' });
  createSession(db, { id: 'sess-long', title: 'Long plan', engine: 'claude', project: 'relie-core', goalId, status: 'idle' });
  const longPlan = `### Expected Result
- Point one of the expected result.
- Point two of the expected result.
- Point three of the expected result.

| Wave | Task | Owned Files | Expected Outcome | Verification |
| :--- | :--- | :--- | :--- | :--- |
| Wave 1 | First long task | \`src/one.mjs\` | One works cleanly | \`node --test test/one.test.mjs\` |
| Wave 2 | Second long task | \`src/two.mjs\` | Two works cleanly | \`node --test test/two.test.mjs\` |
| Wave 3 | Third long task | \`src/three.mjs\` | Three works cleanly | \`node --test test/three.test.mjs\` |`;
  addTurn(db, { session: 'sess-long', role: 'user', text: '/batch-plan long' });
  addTurn(db, { session: 'sess-long', role: 'assistant', text: longPlan });
  saveTurnProposals(db, {
    sessionId: 'sess-long',
    steps: [
      '[Wave 1] First long task in src/one.mjs',
      '[Wave 2] Second long task in src/two.mjs',
      '[Wave 3] Third long task in src/three.mjs',
    ],
  });

  const app = await startCockpit(db, {}, { columns: 120, rows: 16 });
  try {
    await app.press('B', '\r');
    assert.match(app.frame(), /i: details/);

    // Enter full-detail inspection
    await app.press('i');
    assert.match(app.frame(), /j\/k PgUp\/PgDn: scroll · i\/Esc: back · lines 1-/);
    const topRange = app.frame().match(/lines (\d+)-(\d+)\/(\d+)/);
    assert.ok(topRange, 'lines X-Y/Z indicator should be visible');

    // Scroll down with PgDn and verify start line increased and reaches the bottom task
    await app.press('\x1b[6~');
    const scrolledRange = app.frame().match(/lines (\d+)-(\d+)\/(\d+)/);
    assert.ok(scrolledRange && Number(scrolledRange[1]) > 1, 'PgDn should advance scroll offset');
    await app.press('\x1b[6~', '\x1b[6~');
    assert.match(app.frame(), /Three works cleanly/);

    // Scroll back up to top with PgUp
    await app.press('\x1b[5~', '\x1b[5~', '\x1b[5~');
    const backRange = app.frame().match(/lines (\d+)-(\d+)\/(\d+)/);
    assert.equal(Number(backRange?.[1]), 1);

    // Exit inspection back to draft
    await app.press('i');
    assert.match(app.frame(), /Enter: launch · Esc: back/);
  } finally {
    await app.press('\x1b', '\x1b');
    await app.quit();
    db.close();
  }
});
