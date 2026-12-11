import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildGoalDigest, formatDigest } from '../src/domain/retro-digest.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { startRetro } from '../src/app/retro.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { createSession, addTurn } from '../src/infra/db/sessions.mjs';
import { recordSessionOrigin } from '../src/infra/db/provenance.mjs';
import { createFixture } from './fixtures/schema.mjs';

const assistant = (id, text) => ({ id, role: 'assistant', author: 'agent', text });

describe('retro digest signals are structural, not keyword guesses', () => {
  it('does not flag ordinary assistant prose that mentions errors, conflicts, retries or resuming', () => {
    const digest = buildGoalDigest({
      goal: { id: 1, title: 'g', status: 'working' },
      sessions: [
        {
          id: 's-prose',
          origin: 'batch_task',
          status: 'idle',
          turns: [
            assistant(1, 'Fixed the error handling, resolved the merge conflicts and will retry the resume flow.'),
            assistant(2, 'Test failed earlier but the exception path now passes.'),
          ],
        },
      ],
    });
    assert.equal(digest.errors.length, 0);
    assert.equal(digest.conflicts.length, 0);
    assert.equal(digest.retries.total, 0);
    assert.equal(digest.resumeNotes.length, 0);
    assert.deepEqual(digest.sessions[0].signals, []);
  });

  it('flags real error turns and sessions tied to failed or conflicted tasks', () => {
    const digest = buildGoalDigest({
      goal: { id: 1, title: 'g', status: 'working' },
      batches: [
        {
          id: 3,
          status: 'merged',
          tasks: [
            { id: 10, status: 'conflict', error: 'Merge into integration branch merge conflicts in a.mjs', sessionId: 's-conf' },
            { id: 11, status: 'failed', error: 'tests failed', sessionId: 's-fail' },
          ],
        },
      ],
      sessions: [
        { id: 's-err', origin: 'batch_task', status: 'idle', turns: [assistant(1, '[error] spawn ENOENT')] },
        { id: 's-conf', origin: 'batch_task', status: 'idle', turns: [assistant(1, 'ok')] },
        { id: 's-fail', origin: 'batch_task', status: 'idle', turns: [assistant(1, 'ok')] },
        { id: 's-quiet', origin: 'batch_task', status: 'idle', turns: [assistant(1, 'ok')] },
      ],
    });
    const bySession = Object.fromEntries(digest.sessions.map((s) => [s.id, s.signals]));
    assert.ok(bySession['s-err'].includes('error'));
    assert.ok(bySession['s-conf'].includes('conflict'));
    assert.ok(bySession['s-fail'].includes('error'));
    assert.deepEqual(bySession['s-quiet'], []);
    assert.equal(digest.sessions.at(-1).id, 's-quiet');
  });

  it('treats batch bookkeeping notes as non-human and resume instructions as human', () => {
    const digest = buildGoalDigest({
      goal: { id: 1, title: 'g', status: 'working' },
      events: [
        { id: 1, kind: 'note', data: 'merged batch #76 into main' },
        { id: 2, kind: 'note', data: 'auto batch #76 merged into main' },
        { id: 3, kind: 'note', data: 'started resolver for batch #77' },
        { id: 4, kind: 'note', data: 'Resume instructions: use the other flag' },
        { id: 5, kind: 'status', data: 'from: blocked to: working reason: resumed by user' },
      ],
    });
    assert.equal(digest.humanInterventions.length, 2);
    assert.ok(digest.humanInterventions.every((h) => h.confirmed));
    assert.equal(digest.resumeNotes.length, 2);
  });

  it('counts your messages: confirmed when authored, probably-human when the author was not recorded', () => {
    const digest = buildGoalDigest({
      goal: { id: 1, title: 'g', status: 'working' },
      sessions: [
        {
          id: 's-old',
          origin: 'unknown',
          status: 'idle',
          turns: [
            { id: 1, role: 'user', author: null, text: 'hey inspect and fix this bug' },
            { id: 2, role: 'user', author: null, text: 'You are the goal loop coordinator. Evaluate the state.' },
          ],
        },
        { id: 's-new', origin: 'user', status: 'idle', turns: [{ id: 3, role: 'user', author: 'human', text: 'no, use plan mode' }] },
        { id: 's-batch', origin: 'batch_task', status: 'idle', turns: [{ id: 4, role: 'user', author: null, text: 'Create src/a.mjs' }] },
      ],
    });
    const texts = digest.humanInterventions.map((h) => [h.text, h.confirmed]);
    assert.deepEqual(
      texts.sort(),
      [
        ['hey inspect and fix this bug', false],
        ['no, use plan mode', true],
      ].sort(),
    );
    const text = formatDigest(digest);
    assert.match(text, /confirmed 1\)/);
    assert.match(text, /probably-human/);
  });
});

describe('retro prompt and CLI', () => {
  it('lists only the sessions the digest kept and omits the rest', async () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { project: 'p', title: 'many sessions', now: '2026-12-05T10:00:00Z' });
      for (let i = 0; i < 6; i += 1) {
        createSession(db, { id: `sess-m${i}`, title: `s${i}`, engine: 'claude', project: 'p', goalId, now: `2026-12-05T1${i}:00:00Z` });
        recordSessionOrigin(db, { sessionId: `sess-m${i}`, origin: 'batch_task' });
        addTurn(db, { session: `sess-m${i}`, role: 'assistant', text: i === 2 ? '[error] boom' : 'ok', now: `2026-12-05T1${i}:05:00Z` });
      }
      let prompt = '';
      const api = {
        createSession: async (p) => {
          prompt = p.prompt;
          createSession(db, { id: 'sess-r', title: 'r', engine: 'claude', now: '2026-12-06T00:00:00Z' });
          return { id: 'sess-r' };
        },
      };
      const retro = await startRetro({ db, api, target: { goalId }, maxSessions: 2, now: '2026-12-06T00:00:00Z' });
      const listed = prompt.match(/- sess-m\d/g) ?? [];
      assert.equal(listed.length, 2, prompt);
      assert.ok(prompt.includes('- sess-m2'), 'the session with the real error is kept');
      assert.match(prompt, /omittedSessions=4/);
      // The full window stays in the stored metrics.
      assert.equal(retro.metrics.window.sessionIds.length, 6);
    } finally {
      db.close();
    }
  });

  it('relie retro run --goal reviews just that goal and collects the result', async () => {
    const db = createFixture();
    try {
      const target = addGoal(db, { project: 'p', title: 'target', now: '2026-12-05T10:00:00Z' });
      const other = addGoal(db, { project: 'p', title: 'other', now: '2026-12-05T11:00:00Z' });
      createSession(db, { id: 'sess-t', title: 't', engine: 'claude', project: 'p', goalId: target, now: '2026-12-05T10:05:00Z' });
      createSession(db, { id: 'sess-o', title: 'o', engine: 'claude', project: 'p', goalId: other, now: '2026-12-05T11:05:00Z' });
      let prompt = '';
      const api = {
        isStandalone: true,
        whenIdle: async () => {},
        createSession: async (p) => {
          prompt = p.prompt;
          createSession(db, { id: 'sess-run', title: 'r', engine: 'claude', now: '2026-12-06T00:00:00Z' });
          addTurn(db, {
            session: 'sess-run',
            role: 'assistant',
            text: '<loop-analysis>{"gaps":[],"bugs":[],"interventions":[],"wentWell":[]}</loop-analysis><loop-revision>{"summary":"nothing to change","entries":{"add":[],"edit":[],"retire":[]},"changes":[]}</loop-revision>',
          });
          return { id: 'sess-run' };
        },
      };
      const stdout = { buf: '', write(c) { this.buf += c; } };
      const stderr = { buf: '', write(c) { this.buf += c; } };
      const code = await runCli(['retro', 'run', '--goal', String(target), '--json'], { db, api, stdout, stderr });
      assert.equal(code, 0, stderr.buf);
      const out = JSON.parse(stdout.buf);
      assert.equal(out.retro.status, 'ready');
      assert.deepEqual(out.retro.metrics.window.goalIds, [target]);
      assert.ok(prompt.includes('sess-t'));
      assert.equal(prompt.includes('sess-o'), false);
    } finally {
      db.close();
    }
  });
});
