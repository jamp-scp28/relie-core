import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addGoal, closeGoal, getGoal, setGoalStatus } from '../src/infra/db/goals.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

test('resumeGoal unblocks a goal and rejects a closed one', async () => {
  const db = createFixture();
  const api = createStandaloneApi({ db, runner: {} });
  const added = addGoal(db, { title: 'launch', project: 'Relie' });
  const id = Number(added?.id ?? added);
  setGoalStatus(db, id, 'blocked', { reason: 'hard stop' });

  await api.resumeGoal(id);
  assert.equal(getGoal(db, id).status, 'working');

  closeGoal(db, id, 'dropped');
  await assert.rejects(async () => api.resumeGoal(id));
});
