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
import { addGoal } from '../src/infra/db/goals.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';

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
    await app.press('\x1b[B', '\x1b[A', '\r');
    assert.match(app.frame(), /> \/batch-plan ?█/);
    assert.equal(sent.length, 0, 'Enter picks the suggestion instead of sending');

    await app.press('@', 'l', 'u');
    assert.match(app.frame(), /@lumigna +repo · C:\/repos\/Lumigna/);
    await app.press('\t', '\r');
    assert.deepEqual(sent, [{ id: 'sess-plan', text: '/batch-plan @lumigna' }]);
  } finally {
    await app.press('\x1b', '\x1b');
    await app.quit();
    db.close();
  }
});
