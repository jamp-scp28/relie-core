import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildCoordinatorPrompt,
  hardStopKey,
  matchedHardStops,
  matchesHardStop,
} from '../src/domain/coordinator.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { runWorker } from '../src/app/worker.mjs';
import { addGoal, getGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, getGoalLoop } from '../src/infra/db/loops.mjs';
import { ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { addTurn } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';

const TICKET_STOPS = [
  'plan approval',
  'plan deviation',
  'merge',
  'promote',
  'git push',
  'commit',
  'production write',
  'blocking finding',
  'ticket mismatch',
  'consecutive failures >= 3',
];

describe('approved hard stops', () => {
  it('keys stops by effect or snake_case label', () => {
    assert.equal(hardStopKey('commit'), 'commit');
    assert.equal(hardStopKey('git push'), 'push');
    assert.equal(hardStopKey('production write'), 'production_write');
    assert.equal(hardStopKey('consecutive failures >= 3'), 'consecutive_failures');
  });

  it('reports which stops matched and skips approved ones', () => {
    const approval = { nextPrompt: 'PRF-971. Jorge approved the Task 1 local commit; commit it now.' };
    assert.deepEqual(matchedHardStops(approval, TICKET_STOPS), ['commit']);
    assert.equal(matchesHardStop(approval, TICKET_STOPS, { approved: ['commit'] }), false);
    // Approving commit does not approve a merge in the same step.
    assert.deepEqual(
      matchedHardStops({ nextPrompt: 'commit and merge it' }, TICKET_STOPS, { approved: ['commit'] }),
      ['merge'],
    );
    // Declared effects are checked the same way.
    assert.deepEqual(matchedHardStops({ effects: ['write', 'commit'] }, TICKET_STOPS), ['commit']);
    assert.deepEqual(matchedHardStops({ effects: ['write', 'commit'] }, TICKET_STOPS, { approved: ['commit'] }), []);
    // The failure count is never approved away.
    assert.deepEqual(
      matchedHardStops({ text: 'x', consecutiveFailures: 2 }, [], { approved: ['consecutive_failures'] }),
      ['consecutive_failures'],
    );
  });

  it('tells the coordinator which stops were approved', () => {
    const prompt = buildCoordinatorPrompt({
      goal: { id: 1, title: 'g' },
      loop: { currentStep: 1, consecutiveFailures: 0, state: { approvedStops: ['commit'] } },
      template: { name: 't', steps: [], hardStops: TICKET_STOPS },
      trigger: 'resumed',
    });
    assert.match(prompt, /Hard Stops Approved on Resume/);
    assert.match(prompt, /approved: commit/);
  });

  it('a resumed commit stop lets the commit step run once, then stops the next commit', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-approved-stops-'));
    const quiet = { write: () => {} };
    const idle = { pollMs: 5, settleMs: 10 };
    try {
      ensureLoopsSchema(db);
      ensurePostmortemsSchema(db);
      const template = createLoopTemplate(db, {
        name: 'ticket-to-prod-test',
        steps: [{ id: 'implement', prompt: 'Implement' }, { id: 'handoff', prompt: 'Handoff' }],
        doneWhen: 'shipped',
        hardStops: TICKET_STOPS,
      });
      const goalId = Number(addGoal(db, { project: 'relie', title: 'PRF 971', doneWhen: 'shipped' }));
      updateGoal(db, goalId, { autopilot: true });
      attachGoalLoop(db, { goalId, templateId: template.id, currentStep: 0 });

      const commitDecision =
        '<loop-decision>{"action":"continue","step":0,"nextPrompt":"PRF-971. Jorge approved the Task 1 local commit; commit it now.","reason":"approved"}</loop-decision>';
      const stepPrompts = [];
      const makeRunner = () => {
        const runner = {
          busy: () => false,
          stop: () => true,
          getQueue: () => [],
          removeQueueItem: () => [],
          send: async (id, prompt) => {
            if (prompt.includes('You are the goal loop coordinator')) {
              addTurn(db, { session: id, role: 'assistant', text: commitDecision });
            } else {
              stepPrompts.push(prompt);
              addTurn(db, { session: id, role: 'assistant', text: 'Committed Task 1.' });
            }
            return { status: 'idle', code: 0 };
          },
        };
        return runner;
      };
      const tick = () =>
        runWorker({ db, workspace: ws, once: true, runner: makeRunner(), whenIdleOpts: idle, stdout: quiet });

      // 1. The commit step hits the stop and records it as pending.
      await tick();
      let loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, true);
      assert.match(loop.state.pauseReason, /^hard stop matched/);
      assert.deepEqual(loop.state.pendingStops, ['commit']);
      assert.equal(getGoal(db, goalId).status, 'blocked');
      assert.equal(stepPrompts.length, 0);

      // 2. Resume approves it; the same approval text no longer re-fires the stop.
      const api = createStandaloneApi({ db, workspace: ws, runner: makeRunner() });
      await api.resumeGoal(goalId, { instructions: 'approved' });
      loop = getGoalLoop(db, goalId);
      assert.deepEqual(loop.state.approvedStops, ['commit']);
      assert.equal(loop.state.pendingStops, undefined);

      await tick();
      loop = getGoalLoop(db, goalId);
      assert.equal(stepPrompts.length, 1, 'the approved commit step ran');
      assert.equal(loop.state.approvedStops, undefined, 'the approval is used up');

      // 3. The next commit stops again.
      await tick();
      loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, true);
      assert.deepEqual(loop.state.pendingStops, ['commit']);
      assert.equal(stepPrompts.length, 1);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
