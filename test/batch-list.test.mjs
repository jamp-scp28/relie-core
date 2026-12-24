import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import { listBatchPlans } from '../src/app/batch-draft.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';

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
