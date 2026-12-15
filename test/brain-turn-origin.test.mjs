import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  addBrainItem,
  ensureBrainSchema,
  listBrainCases,
  listSessionInjectedIds,
} from '../src/infra/db/brain.mjs';
import { recordSessionOrigin } from '../src/infra/db/provenance.mjs';
import { addTurn, createSession as createSessionDb, getTurns } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeTurnInsertingRunner(db) {
  const sent = [];
  return {
    sent,
    send: async (id, prompt, opts = {}) => {
      addTurn(db, { session: id, role: 'user', text: prompt });
      sent.push({ id, prompt, opts });
      return { status: 'idle' };
    },
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
  };
}

function seedApprovedBrainItem(db) {
  ensureBrainSchema(db);
  return addBrainItem(db, {
    key: 'always-verify-tests',
    kind: 'rule',
    scope: 'global',
    status: 'approved',
    title: 'Always verify tests',
    body: 'Always run the targeted node --test suite before committing changes.',
    priority: 100,
    confidence: 0.95,
  });
}

describe('brain turn origin and correction turnN1Id', () => {
  it('prepareTurn skips assembleBrainForTurn for retro and job origins but runs it for user origin', async () => {
    const db = createFixture();
    try {
      seedApprovedBrainItem(db);
      const runner = makeTurnInsertingRunner(db);
      const turnNoteCalls = [];

      const api = createStandaloneApi({
        db,
        runner,
        buildTurnNoteImpl: (opts) => {
          turnNoteCalls.push(opts);
          return opts.brainBlock || '';
        },
      });

      const retroId = 's-retro';
      createSessionDb(db, { id: retroId, title: 'Retro session', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: retroId, origin: 'retro' });

      const jobId = 's-job';
      createSessionDb(db, { id: jobId, title: 'Job session', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: jobId, origin: 'job' });

      const userId = 's-user';
      createSessionDb(db, { id: userId, title: 'User session', engine: 'claude', project: 'relie-core' });
      recordSessionOrigin(db, { sessionId: userId, origin: 'user' });

      await api.sendMessage(retroId, 'Run retro analysis and verify tests');
      await api.sendMessage(jobId, 'Run scheduled job and verify tests');
      await api.sendMessage(userId, 'Fix bug and verify tests');

      assert.equal(turnNoteCalls.length, 3);
      assert.equal(turnNoteCalls[0].brainBlock, '');
      assert.equal(turnNoteCalls[1].brainBlock, '');
      assert.notEqual(turnNoteCalls[2].brainBlock, '');

      assert.deepEqual(listSessionInjectedIds(db, retroId), []);
      assert.deepEqual(listSessionInjectedIds(db, jobId), []);
      assert.ok(listSessionInjectedIds(db, userId).length > 0);
    } finally {
      db.close();
    }
  });

  it('sendMessage passes turnN1Id (the newly inserted user turn row) to captureCorrectionIfNeeded', async () => {
    const db = createFixture();
    try {
      ensureBrainSchema(db);
      const runner = makeTurnInsertingRunner(db);
      const api = createStandaloneApi({ db, runner });

      const sessionId = 's-corr';
      createSessionDb(db, { id: sessionId, title: 'Correction session', engine: 'claude', project: 'relie-core' });
      const turn1Id = addTurn(db, { session: sessionId, role: 'user', text: 'Update the config parser.' });
      const turn2Id = addTurn(db, { session: sessionId, role: 'assistant', text: 'I rewrote the config parser to delete unknown keys.' });

      const correctionPrompt = 'No, do not delete unknown keys! Keep them intact instead.';
      await api.sendMessage(sessionId, correctionPrompt);

      // Allow queueMicrotask(captureCorrectionIfNeeded) to run.
      await new Promise((resolve) => setImmediate(resolve));

      const turns = getTurns(db, sessionId);
      const insertedTurn = turns.find((t) => t.id > turn2Id && t.role === 'user' && t.text === correctionPrompt);
      assert.ok(insertedTurn, 'expected dispatchTurn to insert the new user turn');
      assert.notEqual(insertedTurn.id, turn1Id);

      const cases = listBrainCases(db, { sessionId });
      assert.equal(cases.length, 1);
      assert.equal(cases[0].turnNId, turn2Id);
      assert.equal(cases[0].turnN1Id, insertedTurn.id);
      assert.equal(cases[0].correctionText, correctionPrompt);
    } finally {
      db.close();
    }
  });
});
