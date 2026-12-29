import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { withSessionRouting } from '../src/app/session-routing.mjs';
import { getRoutingDecision } from '../src/infra/db/brain.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

function stubRunner(sent) {
  return {
    send: (id, prompt, opts) => { sent.push({ id, prompt, opts: opts.routeAtLaunch({ engine: 'claude' }, opts) }); return Promise.resolve({}); },
    stop: () => false,
    sessionIds: () => [],
    shutdown: () => {},
    getQueue: () => [],
  };
}

describe('session routing persistence', () => {
  it('persists an override decision with unique attempt ids and role, no fabricated model', () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's1', title: 't', engine: 'claude' });
      const session = { engine: 'claude', goalId: null, title: 't' };
      const a = withSessionRouting(db, { sessionId: 's1', session, prompt: 'p', opts: { routingRole: 'review' } });
      const b = withSessionRouting(db, { sessionId: 's1', session, prompt: 'p', opts: {} });
      assert.match(a.attemptId, /^att_/);
      assert.notEqual(a.attemptId, b.attemptId);
      assert.equal(a.role, 'review');
      assert.equal('routingRole' in a, false);
      const d = getRoutingDecision(db, a.decisionId);
      assert.equal(d.selected.engine, 'claude');
      assert.equal(d.overrideApplied, true);
      // No model was chosen, so none is passed on; the turn row keeps the session's real model.
      assert.equal(a.model, undefined);
    } finally {
      db.close();
    }
  });

  it('does not double record batch-routed turns', () => {
    const db = createFixture();
    try {
      const opts = { batchId: 3, taskId: 1, attemptId: 'att_batch', decisionId: 'dec_x' };
      assert.deepEqual(withSessionRouting(db, { sessionId: 's1', session: { engine: 'claude' }, opts }), opts);
    } finally {
      db.close();
    }
  });

  it('standalone fresh and resumed dispatch carry decision, attempt and role to the runner', async () => {
    const db = createFixture();
    const sent = [];
    try {
      const api = createStandaloneApi({ db, runner: stubRunner(sent) });
      const { id } = await api.createSession({ prompt: 'do it', engine: 'claude', routingRole: 'implement' });
      await api.sendMessage(id, 'again');
      assert.equal(sent.length, 2);
      assert.equal(sent[0].opts.role, 'implement');
      for (const s of sent) {
        assert.match(s.opts.attemptId, /^att_/);
        assert.ok(getRoutingDecision(db, s.opts.decisionId));
      }
      assert.notEqual(sent[0].opts.attemptId, sent[1].opts.attemptId);
      assert.notEqual(sent[0].opts.decisionId, sent[1].opts.decisionId);
    } finally {
      db.close();
    }
  });
});
