import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { listBatchPlans, openBatchDraft, planAutonomy, withPlan } from '../src/app/batch-draft.mjs';
import { batchLaunchRequest } from '../src/app/batch-launch.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';
import { createBatchRecord, ensureBatchAutonomyColumn, getBatch, setBatchAutonomy } from '../src/infra/db/batches.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const PLAN_TABLE = [
  '| Wave | Task | Owned Files | Expected Outcome | Verification |',
  '|---|---|---|---|---|',
  '| 1 | Task A | `a.mjs` | A works | node --test |',
  '| 2 | Task B | `b.mjs` | B works | node --test |',
].join('\n');

function seed(db, { id = 's1', ask = '/batch-plan ship it', plan = PLAN_TABLE } = {}) {
  if (!db.prepare('SELECT 1 FROM goals WHERE id = 5').get()) {
    db.prepare("INSERT INTO goals (id, project, title, status, created_at) VALUES (5, 'core', 'Ship', 'open', 'now')").run();
  }
  createSession(db, { id, title: 'Planner', engine: 'claude', project: 'core', goalId: 5 });
  if (ask) addTurn(db, { session: id, role: 'user', text: ask });
  if (plan) addTurn(db, { session: id, role: 'assistant', text: plan });
  // Step texts are deduplicated across a project's sessions, so each session plans its own files.
  const tag = id === 's1' ? '' : ` for ${id}`;
  saveTurnProposals(db, { sessionId: id, steps: [`[W1] Task A in a.mjs${tag}`, `[W2] Task B in b.mjs${tag}`] });
}

describe('saveTurnProposals keeps only wave plans and stop markers', () => {
  it('drops plain next-steps and keeps the session plan in place', () => {
    const db = createFixture();
    seed(db);
    assert.deepEqual(saveTurnProposals(db, { sessionId: 's1', steps: ['Write the release notes', 'Update the changelog'] }), []);
    const texts = db.prepare("SELECT text FROM proposals WHERE session_id = 's1' ORDER BY id").all().map((r) => r.text);
    assert.deepEqual(texts, ['[W1] Task A in a.mjs', '[W2] Task B in b.mjs']);
  });

  it('keeps [Gate] / [Done] / [Review] markers among plain lines', () => {
    const db = createFixture();
    seed(db, { plan: null });
    const saved = saveTurnProposals(db, { sessionId: 's1', steps: ['Polish docs', '[Gate] Push to origin'] });
    assert.deepEqual(saved, ['[Gate] Push to origin']);
  });
});

describe('batch drafts need a written plan', () => {
  it('lists a session only when it wrote a wave table (or <wave-plan>)', () => {
    const db = createFixture();
    seed(db, { id: 'with-plan' });
    seed(db, { id: 'tags-only', plan: 'Sure, here are the steps.' });
    assert.deepEqual(listBatchPlans(db).map((p) => p.sessionId), ['with-plan']);
  });

  it('defaults the draft to auto only for /batch-plan --auto (or auto)', () => {
    const db = createFixture();
    seed(db, { id: 'manual', ask: '/batch-plan ship it' });
    seed(db, { id: 'auto', ask: 'please /batch-plan --auto ship it' });
    seed(db, { id: 'auto2', ask: '/batch-plan auto ship it' });
    seed(db, { id: 'automation', ask: '/batch-plan automation tasks' });
    assert.equal(planAutonomy(db, 'manual'), 'manual');
    assert.equal(planAutonomy(db, 'auto'), 'auto');
    assert.equal(planAutonomy(db, 'auto2'), 'auto');
    assert.equal(planAutonomy(db, 'automation'), 'manual');
    assert.equal(planAutonomy(db, 'standalone'), 'manual');

    const plan = listBatchPlans(db).find((p) => p.sessionId === 'auto');
    assert.equal(plan.autonomy, 'auto');
    const draft = openBatchDraft(db, { id: 5, title: 'Ship' }, plan.steps);
    assert.equal(draft.autonomy, 'auto');
    assert.equal(batchLaunchRequest(draft).autonomy, 'auto');
    assert.equal(batchLaunchRequest({ ...draft, autonomy: 'nope' }).autonomy, 'manual');
  });
});

describe('batches.autonomy column', () => {
  it('is added to older databases and stores auto/manual', () => {
    const db = createFixture();
    assert.equal(db.prepare('PRAGMA table_info(batches)').all().some((c) => c.name === 'autonomy'), false);
    const id = createBatchRecord(db, { title: 'B', autonomy: 'auto' });
    assert.equal(getBatch(db, id).autonomy, 'auto');
    assert.equal(setBatchAutonomy(db, id, 'manual'), true);
    assert.equal(getBatch(db, id).autonomy, 'manual');
    assert.equal(setBatchAutonomy(db, id, 'manual'), false);
  });

  it('reads as manual on a read-only database that lacks the column', () => {
    const db = createFixture();
    db.prepare("INSERT INTO batches (source_session_id, title, created_at, updated_at) VALUES ('x', 'Old', 'n', 'n')").run();
    const ro = new DatabaseSync(':memory:');
    ro.exec("CREATE TABLE batches (id INTEGER PRIMARY KEY, source_session_id TEXT, title TEXT, project TEXT, repo_root TEXT, base_branch TEXT, integration_branch TEXT, integration_worktree TEXT, status TEXT, max_concurrency INTEGER, expected_result TEXT, preflight_json TEXT, risk_tier TEXT, goal_id INTEGER, created_at TEXT, updated_at TEXT); CREATE TABLE batch_tasks (id INTEGER, batch_id INTEGER, ord INTEGER, wave INTEGER, title TEXT, prompt TEXT, extra_context TEXT, engine TEXT, model TEXT, status TEXT, session_id TEXT, worktree_path TEXT, branch_name TEXT, error TEXT, owned_files TEXT, expected_outcome TEXT); CREATE TABLE batch_reviews (id INTEGER, batch_id INTEGER, round INTEGER, profile TEXT, session_id TEXT, status TEXT, verdict TEXT, summary TEXT, result_json TEXT, created_at TEXT, updated_at TEXT);");
    ro.exec("INSERT INTO batches (id, source_session_id, title, status, max_concurrency) VALUES (1, 'x', 'Old', 'merged', 1)");
    ro.exec('PRAGMA query_only = ON');
    assert.equal(ensureBatchAutonomyColumn(ro), false);
    assert.equal(getBatch(ro, 1).autonomy, 'manual');
  });
});

describe('withPlan finish from plan.landing', () => {
  it('sets finish: stack when plan.landing is stack and passes layers/budget', () => {
    const base = { title: 'B', tasks: [{ id: 1, wave: 1, title: 'A', prompt: 'a.mjs' }] };
    const layers = [{ index: 1, name: 'Core', waves: [1] }];
    const budget = { files: 5, lines: 200, generated: [] };

    const stacked = withPlan(base, { expectedResult: 'Done', rows: [], landing: 'stack', layers, budget });
    assert.equal(stacked.finish, 'stack');
    assert.deepEqual(stacked.layers, layers);
    assert.deepEqual(stacked.budget, budget);

    // Explicit target.finish is preserved
    const explicit = withPlan({ ...base, finish: 'pr' }, { expectedResult: 'Done', rows: [], landing: 'stack' });
    assert.equal(explicit.finish, 'pr');

    // Missing or non-stack landing does not set finish: 'stack'
    const missing = withPlan(base, { expectedResult: 'Done', rows: [] });
    assert.equal(missing.finish, undefined);

    const merge = withPlan(base, { expectedResult: 'Done', rows: [], landing: 'merge' });
    assert.equal(merge.finish, undefined);

    assert.equal(withPlan(base, null), base);
  });

  it('refuses to draft when the plan has layerErrors', () => {
    const db = createFixture();
    try {
      const badPlan = [
        '**Layers:** 1. Core (W1)',
        '',
        '| Wave | Task | Owned Files | Expected Outcome | Verification |',
        '|---|---|---|---|---|',
        '| 1 | Task A | `a.mjs` | A works | node --test |',
        '| 2 | Task B | `b.mjs` | B works | node --test |',
      ].join('\n');
      seed(db, { id: 'bad-layers', plan: badPlan });
      const plan = listBatchPlans(db).find((p) => p.sessionId === 'bad-layers');
      assert.throws(() => openBatchDraft(db, { id: 5, title: 'Ship' }, plan.steps), /layer/i);
    } finally {
      db.close();
    }
  });
});
