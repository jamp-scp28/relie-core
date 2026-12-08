import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getLoopLedger, recordStepStarted } from '../src/app/loop-ledger.mjs';
import { runWorker } from '../src/app/worker.mjs';
import { createBatchRecord } from '../src/infra/db/batches.mjs';
import { addGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, updateGoalLoopState } from '../src/infra/db/loops.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

function seedLoopGoal(db, { autopilot = true, currentStep = 0 } = {}) {
  ensureLoopsSchema(db);
  const template = createLoopTemplate(db, {
    name: 'delivery',
    steps: [
      { id: 'plan', title: 'Plan', prompt: 'Plan work' },
      { id: 'implement', title: 'Implement', prompt: 'Implement work' },
    ],
  });
  const goalId = Number(addGoal(db, { title: 'Ship ledger', project: 'relie' }));
  if (autopilot) updateGoal(db, goalId, { autopilot: true });
  attachGoalLoop(db, { goalId, templateId: template.id, currentStep });
  return goalId;
}

function makeFakeApi(db, { decision = null } = {}) {
  const api = {
    batchRequests: [],
    createSession: async () => {
      createSession(db, { id: 'coord', title: 'Coordinator', engine: 'claude', project: 'relie' });
      addTurn(db, {
        session: 'coord',
        role: 'assistant',
        text: `<loop-decision>${JSON.stringify(decision)}</loop-decision>`,
      });
      setStatus(db, 'coord', 'idle');
      return { id: 'coord' };
    },
    startBatch: async (request) => {
      api.batchRequests.push(request);
      const id = createBatchRecord(db, { goalId: request.goalId, title: 'Wave batch' });
      return { batch: { id } };
    },
    whenIdle: async () => {},
    shutdown: () => {},
  };
  return api;
}

function tick(db, api) {
  return runWorker({
    db,
    once: true,
    stdout: { write: () => {} },
    createApiImpl: () => ({ reachable: async () => false }),
    createStandaloneApiImpl: () => api,
  });
}

function seedBatchPlan(db, goalId) {
  createSession(db, { id: 'planner', title: 'Planner', engine: 'claude', project: 'relie', goalId });
  addTurn(db, {
    session: 'planner',
    role: 'assistant',
    text: '| Wave | Task | Owned Files | Expected Outcome | Verification |\n|---|---|---|---|---|\n| 1 | Build a.mjs | `a.mjs` | a | node --test |',
  });
  setStatus(db, 'planner', 'idle');
  db.prepare(
    "INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('planner', '[Wave 1] Build a.mjs', 'now', ?1, 'step')",
  ).run(goalId);
}

const byKey = (db, goalId) => new Map(getLoopLedger(db, goalId).map((item) => [item.key, item]));

describe('worker loop ledger', () => {
  it('saves the progress reported by a coordinator turn', async () => {
    const db = createFixture();
    try {
      const goalId = seedLoopGoal(db);
      const api = makeFakeApi(db, {
        decision: {
          action: 'continue',
          step: 1,
          progress: [{ step: 'plan', status: 'done', summary: 'Scoped 2 files' }],
        },
      });

      await tick(db, api);

      const plan = byKey(db, goalId).get('plan');
      assert.equal(plan.status, 'done');
      assert.equal(plan.summary, 'Scoped 2 files');
    } finally {
      db.close();
    }
  });

  for (const { name, currentStep, stepKey, expected } of [
    { name: "the current template step's key", currentStep: 1, expected: 'implement' },
    { name: "the coordinator's step key", currentStep: 1, stepKey: 'audit', expected: 'audit' },
    { name: 'step-<currentStep> past the template', currentStep: 5, expected: 'step-5' },
  ]) {
    it(`records a launched batch under ${name}`, async () => {
      const db = createFixture();
      try {
        const goalId = seedLoopGoal(db, { currentStep });
        if (stepKey) updateGoalLoopState(db, goalId, { state: { stepKey } });
        seedBatchPlan(db, goalId);
        const api = makeFakeApi(db);

        await tick(db, api);

        assert.equal(api.batchRequests.length, 1);
        const { id } = db.prepare('SELECT id FROM batches WHERE goal_id = ?1').get(goalId);
        const item = byKey(db, goalId).get(expected);
        assert.equal(item.status, 'in_progress');
        assert.deepEqual(item.refs.batches, [Number(id)]);
      } finally {
        db.close();
      }
    });
  }

  it('keeps a saved summary and counts one attempt across a step and its batch', async () => {
    const db = createFixture();
    try {
      const goalId = seedLoopGoal(db);
      recordStepStarted(db, goalId, 'plan', { summary: 'Scoped 2 files' });
      const api = makeFakeApi(db, {
        decision: { action: 'continue', step: 0, progress: [{ step: 'plan', status: 'done' }] },
      });

      await tick(db, api);
      assert.equal(byKey(db, goalId).get('plan').summary, 'Scoped 2 files');

      seedBatchPlan(db, goalId);
      await tick(db, api);

      const plan = byKey(db, goalId).get('plan');
      assert.equal(plan.status, 'in_progress');
      assert.equal(plan.refs.batches.length, 1);
      assert.equal(plan.attempts, 1);
    } finally {
      db.close();
    }
  });

  it('marks a step whose session died as interrupted', async () => {
    const db = createFixture();
    try {
      const goalId = seedLoopGoal(db, { autopilot: false });
      createSession(db, { id: 'dead', title: 'Step', engine: 'claude', project: 'relie', goalId });
      setStatus(db, 'dead', 'running');
      recordStepStarted(db, goalId, 'implement', { sessionId: 'dead' });

      await tick(db, makeFakeApi(db));

      assert.equal(byKey(db, goalId).get('implement').status, 'interrupted');
    } finally {
      db.close();
    }
  });
});
