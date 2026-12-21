import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import { addGoal, getGoal, listGoals } from '../src/infra/db/goals.mjs';
import { createBatchRecord, updateBatchStatus } from '../src/infra/db/batches.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, updateGoalLoopState } from '../src/infra/db/loops.mjs';
import { goalAttention, loadGoalDetail, withLoopSteps } from '../web/server/goal-routes.mjs';

const setLoop = (db, goalId, state, extra = {}) => updateGoalLoopState(db, goalId, { state, ...extra });

describe('web/server/goal-routes goalAttention', () => {
  it('flags a goal only when its loop or a batch stopped it', () => {
    const db = createFixture();
    ensureLoopsSchema(db);
    const tpl = createLoopTemplate(db, { name: 'Ship', steps: ['Plan', 'Build'] });
    const id = addGoal(db, { title: 'Looped', project: 'relie-core' });
    attachGoalLoop(db, { goalId: id, templateId: tpl.id });
    const att = () => goalAttention(db, getGoal(db, id));

    assert.equal(att(), null);
    setLoop(db, id, { paused: true, pauseReason: 'paused by user', pause: { kind: 'user', reason: 'paused by user' } });
    assert.equal(att().kind, 'paused');
    setLoop(db, id, { paused: true, pauseReason: 'coordinator asked', pause: { kind: 'coordinator', reason: 'coordinator asked' } });
    assert.equal(att().kind, 'input');
    // Once the user answers with resumeAfter, the agent is operating — not waiting on a person.
    setLoop(db, id, {
      paused: true,
      pauseReason: 'coordinator asked',
      pause: { kind: 'coordinator', reason: 'coordinator asked', questions: [{ key: 'q1', question: 'Pick one' }] },
      resumeAfter: { sessionId: 'sess-42', at: '2026-12-21T15:00:00Z' },
    });
    assert.equal(att().kind, 'resuming');
    assert.equal(att().sessionId, 'sess-42');
    // A resumed loop keeps `state.pause` as history; that alone neither flags the goal nor blocks its detail.
    setLoop(db, id, { pause: { kind: 'coordinator', reason: 'old' } });
    assert.equal(att(), null);
    assert.equal(loadGoalDetail(db, id).blockedReason, null);
    setLoop(db, id, {}, { consecutiveFailures: 2 });
    assert.equal(att().kind, 'failed');
  });

  it('marks a goal failed while one of its batches is blocked, and sends it in the goal list', () => {
    const db = createFixture();
    const id = addGoal(db, { title: 'Batched', project: 'relie-core' });
    const batch = createBatchRecord(db, { goalId: id, title: 'b' });
    const row = () => withLoopSteps(db, listGoals(db)).find((g) => g.id === id);
    assert.equal(row().attention, null);
    updateBatchStatus(db, batch, 'blocked');
    assert.equal(row().attention.kind, 'failed');
    updateBatchStatus(db, batch, 'completed');
    assert.equal(row().attention, null);
  });
});
