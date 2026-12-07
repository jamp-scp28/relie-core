import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  listLoopTemplates,
} from '../src/infra/db/loops.mjs';
import {
  createPostmortem,
  ensurePostmortemsSchema,
  getPostmortem,
  listPostmortems,
} from '../src/infra/db/postmortems.mjs';
import { ensureMemoriesSchema, upsertMemory } from '../src/infra/db/memories.mjs';
import { deleteItem, evaluateItem, fieldsFor, saveItem } from '../ui/config-actions.mjs';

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

  return {
    stdout,
    stdin,
    getOutput: () => output,
  };
}

function sendKeys(stdin, sequence, stepMs = 55) {
  let delay = 80;
  for (const ch of sequence) {
    setTimeout(() => {
      stdin.write(ch);
    }, delay);
    delay += stepMs;
  }
}

function seedWavePlan(db, { sessionId = 'sess-plan-1', goalId = 1, title = 'Ship v2' } = {}) {
  const now = '2026-12-03T10:00:00.000Z';
  db.prepare(
    `INSERT INTO goals (id, project, title, status, created_at)
     VALUES (?1, 'core', ?2, 'open', ?3)`,
  ).run(goalId, title, now);
  db.prepare(
    `INSERT INTO sessions (id, title, engine, status, created_at, updated_at, goal_id)
     VALUES (?1, ?2, 'claude', 'idle', ?3, ?3, ?4)`,
  ).run(sessionId, title, now, goalId);
  db.prepare(
    `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
     VALUES (?1, '[Wave 1] Build schema', ?2, ?3, 'step')`,
  ).run(sessionId, now, goalId);
  db.prepare(
    `INSERT INTO proposals (session_id, text, created_at, goal_id, kind)
     VALUES (?1, '[Wave 2] Wire UI', ?2, ?3, 'step')`,
  ).run(sessionId, now, goalId);
  // The /batch-plan reply's table is what makes the wave steps a batch plan.
  db.prepare(
    `INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, 'assistant', ?2, ?3)`,
  ).run(sessionId, '| Wave | Task |\n|---|---|\n| 1 | Build schema |\n| 2 | Wire UI |', now);
}

describe('ui/config-actions (loops, postmortems, memories, plans)', () => {
  let db;
  let workspace;

  beforeEach(() => {
    db = createFixture();
    workspace = mkdtempSync(join(tmpdir(), 'relie-config-loops-'));
  });

  afterEach(() => {
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('fieldsFor supports loops, postmortems, memories and rejects plans', () => {
    assert.deepStrictEqual(fieldsFor('loops', null), [
      { key: 'name', label: 'Name', value: '' },
      { key: 'description', label: 'Description', value: '' },
      { key: 'steps', label: 'Steps', value: '' },
      { key: 'doneWhen', label: 'Done when', value: '' },
      { key: 'hardStops', label: 'Hard stops', value: '' },
    ]);

    assert.deepStrictEqual(
      fieldsFor('loops', {
        name: 'tdd',
        description: 'Red green refactor',
        steps: ['test', 'code'],
        doneWhen: 'all pass',
        hardStops: ['dirty tree'],
      }),
      [
        { key: 'name', label: 'Name', value: 'tdd' },
        { key: 'description', label: 'Description', value: 'Red green refactor' },
        { key: 'steps', label: 'Steps', value: 'test, code' },
        { key: 'doneWhen', label: 'Done when', value: 'all pass' },
        { key: 'hardStops', label: 'Hard stops', value: 'dirty tree' },
      ],
    );

    assert.deepStrictEqual(fieldsFor('postmortems', null), [
      { key: 'title', label: 'Title', value: '' },
      { key: 'kind', label: 'Kind', value: 'postmortem' },
      { key: 'status', label: 'Status', value: 'active' },
      { key: 'summary', label: 'Summary', value: '' },
      { key: 'lesson', label: 'Lesson', value: '' },
      { key: 'project', label: 'Project', value: '' },
      { key: 'repo', label: 'Repo', value: '' },
      { key: 'goalId', label: 'Goal ID', value: '' },
      { key: 'loopId', label: 'Loop ID', value: '' },
    ]);

    assert.deepStrictEqual(fieldsFor('memories', null), [
      { key: 'key', label: 'Key', value: '' },
      { key: 'content', label: 'Content', value: '' },
      { key: 'kind', label: 'Kind', value: 'memory' },
      { key: 'project', label: 'Project', value: '' },
      { key: 'repo', label: 'Repo', value: '' },
    ]);

    assert.throws(() => fieldsFor('plans', null), /read-only/i);
  });

  it('loops CRUD: creates, edits, prevents attached delete, and deletes', () => {
    const created = saveItem({ db, workspace }, 'loops', null, {
      name: 'release',
      description: 'Release checklist',
      steps: 'build, test, tag',
      doneWhen: 'tag pushed',
      hardStops: 'failing tests',
    });
    assert.equal(created.name, 'release');
    assert.deepStrictEqual(created.steps, ['build', 'test', 'tag']);
    assert.deepStrictEqual(created.hardStops, ['failing tests']);

    assert.throws(
      () => saveItem({ db, workspace }, 'loops', null, { name: 'release' }),
      /already exists/i,
    );

    const updated = saveItem({ db, workspace }, 'loops', created, {
      name: 'release-v2',
      steps: '[{"id":"build","prompt":"Run build"}]',
    });
    assert.equal(updated.name, 'release-v2');
    assert.deepStrictEqual(updated.steps, [{ id: 'build', prompt: 'Run build' }]);

    // Attached loop cannot be deleted while referenced by goal_loops
    attachGoalLoop(db, { goalId: 42, templateId: updated.id });
    assert.throws(
      () => deleteItem({ db, workspace }, 'loops', updated),
      /attached to one or more goals/i,
    );

    db.prepare('DELETE FROM goal_loops WHERE goal_id = 42').run();
    deleteItem({ db, workspace }, 'loops', updated);
    assert.equal(listLoopTemplates(db).length, 0);
  });

  it('postmortems CRUD + evaluate: creates, edits, evaluates, and deletes', () => {
    const created = saveItem({ db, workspace }, 'postmortems', null, {
      title: 'Cache stampede',
      kind: 'gotcha',
      summary: 'Concurrent misses hit DB',
      project: 'core',
    });
    assert.equal(created.status, 'active');
    assert.equal(created.kind, 'gotcha');
    assert.equal(created.project, 'core');

    const edited = saveItem({ db, workspace }, 'postmortems', created, {
      lesson: 'Add singleflight lock',
    });
    assert.equal(edited.lesson, 'Add singleflight lock');
    assert.equal(edited.status, 'active');

    const evaluated = evaluateItem({ db, workspace }, 'postmortems', edited, {
      lesson: 'Use singleflight + jitter',
    });
    assert.equal(evaluated.status, 'evaluated');
    assert.equal(evaluated.lesson, 'Use singleflight + jitter');
    assert.equal(getPostmortem(db, created.id).status, 'evaluated');

    assert.throws(() => evaluateItem({ db, workspace }, 'loops', {}), /only supported for postmortems/i);

    deleteItem({ db, workspace }, 'postmortems', evaluated);
    assert.equal(listPostmortems(db).length, 0);
  });

  it('memories CRUD: creates, edits scope/key in place, and deletes', () => {
    const created = saveItem({ db, workspace }, 'memories', null, {
      key: 'test-cmd',
      content: 'node --test',
      kind: 'fact',
      project: 'relie',
      repo: 'relie-core',
    });
    assert.equal(created.key, 'test-cmd');
    assert.equal(created.project, 'relie');
    assert.equal(created.repo, 'relie-core');

    const edited = saveItem({ db, workspace }, 'memories', created, {
      key: 'verify-cmd',
      content: 'npm test',
      project: '',
      repo: '',
    });
    assert.equal(edited.id, created.id);
    assert.equal(edited.key, 'verify-cmd');
    assert.equal(edited.project, null);
    assert.equal(edited.repo, null);

    const rows = db.prepare('SELECT id FROM memories').all();
    assert.equal(rows.length, 1);

    deleteItem({ db, workspace }, 'memories', edited);
    assert.equal(db.prepare('SELECT id FROM memories').all().length, 0);
  });

  it('plans are read-only in saveItem and deleteItem', () => {
    assert.throws(() => saveItem({ db, workspace }, 'plans', null, { title: 'x' }), /read-only/i);
    assert.throws(() => deleteItem({ db, workspace }, 'plans', { id: 'plan:1' }), /read-only/i);
  });
});

describe('ui/views/config (CONFIG_SECTIONS, loadConfigData, ConfigView)', () => {
  it('exports extended CONFIG_SECTIONS and loads loops, postmortems, memories, and plans', async (t) => {
    if (!existsSync(INK_MARKER)) {
      t.skip('ui/node_modules/ink not installed');
      return;
    }

    const { CONFIG_SECTIONS, loadConfigData } = await import(
      pathToFileURL(join(ROOT, 'ui', 'views', 'config.mjs')).href
    );
    assert.deepStrictEqual(CONFIG_SECTIONS, [
      'links',
      'projects',
      'notes',
      'reminders',
      'settings',
      'loops',
      'postmortems',
      'memories',
      'plans',
    ]);

    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-config-load-'));
    try {
      ensureLoopsSchema(db);
      ensurePostmortemsSchema(db);
      ensureMemoriesSchema(db);
      createLoopTemplate(db, { name: 'verify-loop', steps: ['lint', 'test'] });
      createPostmortem(db, { title: 'Flaky timer', kind: 'lesson' });
      upsertMemory(db, { key: 'repo-mem', content: 'Use ESM', project: 'relie', repo: 'relie-core' });
      seedWavePlan(db);

      const loaded = loadConfigData(db, workspace);
      assert.equal(loaded.loops.length, 1);
      assert.equal(loaded.loops[0].name, 'verify-loop');
      assert.equal(loaded.postmortems.length, 1);
      assert.equal(loaded.postmortems[0].title, 'Flaky timer');
      assert.equal(loaded.memories.length, 1);
      assert.equal(loaded.memories[0].key, 'repo-mem');
      assert.equal(loaded.plans.length, 1);
      assert.equal(loaded.plans[0].tasks.length, 2);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('ConfigView supports adding a loop, evaluating a postmortem with v, and read-only plans', async (t) => {
    if (!existsSync(INK_MARKER)) {
      t.skip('ui/node_modules/ink not installed');
      return;
    }

    const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-config-view-loops-'));

    try {
      ensurePostmortemsSchema(db);
      const pm = createPostmortem(db, { title: 'Sandbox port bind', kind: 'gotcha' });
      seedWavePlan(db);

      const { stdout, stdin, getOutput } = makeInkStreams(110, 28);
      const runPromise = runInkCockpit({ db, workspace, tab: 'config', stdout, stdin });

      // Sections: links(0) -> h wraps to plans(8) -> h memories(7) -> h postmortems(6) -> h loops(5)
      sendKeys(stdin, [
        'h', // links -> plans (read-only)
        'a', // blocked: Plans are read-only
        'h', // plans -> memories
        'h', // memories -> postmortems
        'v', // evaluate postmortem
        'h', // postmortems -> loops
        'a', // open Add Loop form
        'c',
        'i',
        '\r', // save loop named 'ci'
        'q', // quit
      ]);

      await runPromise;

      const updatedPm = getPostmortem(db, pm.id);
      assert.equal(updatedPm.status, 'evaluated');

      const loops = listLoopTemplates(db);
      assert.equal(loops.length, 1);
      assert.equal(loops[0].name, 'ci');

      const out = getOutput();
      assert.match(out, /Ship v2/);
      assert.match(out, /Plans are read-only/);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('GoalsView pins and detaches a loop on a goal using L', async (t) => {
    if (!existsSync(INK_MARKER)) {
      t.skip('ui/node_modules/ink not installed');
      return;
    }

    const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-goals-loop-pin-'));

    try {
      const now = '2026-12-03T10:00:00.000Z';
      db.prepare(
        `INSERT INTO goals (id, project, title, status, autopilot, created_at)
         VALUES (42, 'Engineering', 'Test loop pin', 'working', 0, ?1)`,
      ).run(now);
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'smoke-loop',
        description: 'Smoke test loop',
        steps: ['plan', 'verify'],
        hardStops: ['merge'],
      });

      // Pin loop with L -> Enter
      const s1 = makeInkStreams(110, 28);
      const p1 = runInkCockpit({ db, workspace, tab: 'goals', stdout: s1.stdout, stdin: s1.stdin });
      sendKeys(s1.stdin, ['L', '\r', 'q']);
      await p1;

      const attached = getGoalLoop(db, 42);
      assert.ok(attached, 'expected loop to be pinned to goal #42');
      assert.equal(attached.templateId, tpl.id);
      assert.match(s1.getOutput(), /↻ loop:smoke-loop \(step 0\)/);
      assert.match(s1.getOutput(), /Pinned loop "smoke-loop"/);

      // Detach loop with L -> j (move to Detach) -> Enter
      const s2 = makeInkStreams(110, 28);
      const p2 = runInkCockpit({ db, workspace, tab: 'goals', stdout: s2.stdout, stdin: s2.stdin });
      sendKeys(s2.stdin, ['L', 'j', '\r', 'q']);
      await p2;

      assert.equal(getGoalLoop(db, 42), null, 'expected loop to be detached from goal #42');
      assert.match(s2.getOutput(), /Detached loop from goal/);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('NewChatGoalPane selects a loop with l and passes loopId on goal creation', async (t) => {
    if (!existsSync(INK_MARKER)) {
      t.skip('ui/node_modules/ink not installed');
      return;
    }

    const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-new-goal-loop-'));

    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'smoke-test',
        steps: ['inspect', 'verify'],
      });

      const createdCalls = [];
      const mockApi = {
        models: async () => ({ claude: [], agy: [] }),
        createSession: async (payload) => {
          createdCalls.push(payload);
          const now = '2026-12-03T11:00:00.000Z';
          db.prepare(
            `INSERT INTO goals (id, project, title, status, autopilot, created_at)
             VALUES (77, 'Engineering', 'New loop goal', 'working', 0, ?1)`,
          ).run(now);
          return { id: 'sess-77', project: 'Engineering', raw: { goalId: 77 } };
        },
      };

      const { stdout, stdin, getOutput } = makeInkStreams(110, 28);
      const runPromise = runInkCockpit({ db, workspace, tab: 'goals', api: mockApi, stdout, stdin });

      // n (new goal) -> l (select smoke-test loop) -> i (type prompt) -> 'hi' -> Enter (submit) -> Esc (exit chat) -> q (quit)
      sendKeys(stdin, ['n', 'l', 'i', 'h', 'i', '\r', '\x1b', '\x1b', 'q']);
      await runPromise;

      assert.equal(createdCalls.length, 1);
      assert.equal(createdCalls[0].loopId, tpl.id);
      assert.equal(getGoalLoop(db, 77)?.templateId, tpl.id);
      assert.match(getOutput(), /\[l\] Loop: ◀ smoke-test \(2 steps\) ▶/);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
