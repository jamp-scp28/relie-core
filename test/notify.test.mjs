import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createNotifier, diffEvents, notifyEnabled, readNotifyState, summarize } from '../src/app/notify.mjs';

const fakeStdout = () => {
  const out = [];
  return { isTTY: true, write: (s) => out.push(s), out };
};
describe('notify', () => {
  it('is on unless RELIE_NOTIFY turns it off', () => {
    assert.equal(notifyEnabled({}), true);
    assert.equal(notifyEnabled({ RELIE_NOTIFY: 'on' }), true);
    assert.equal(notifyEnabled({ RELIE_NOTIFY: 'OFF' }), false);
    assert.equal(notifyEnabled({ RELIE_NOTIFY: '0' }), false);
  });

  it('only fires on transitions, never on the first look', () => {
    const s = (status, title = 'fix login') => ({ status, title });
    const prev = {
      sessions: new Map([['a', s('running')], ['b', s('running', 'tests')], ['c', s('idle')], ['d', s('running')]]),
      batches: new Map([[1, s('running', 'batch one')], [2, s('running', 'batch two')]]),
      approvals: [{ id: 'x', sessionId: 'a' }],
    };
    const next = {
      sessions: new Map([['a', s('idle')], ['b', s('error', 'tests')], ['c', s('idle')], ['d', s('closed')]]),
      batches: new Map([[1, s('merged', 'batch one')], [2, s('cancelled', 'batch two')]]),
      approvals: [{ id: 'x', sessionId: 'a' }, { id: 'y', sessionId: 'b' }],
    };
    assert.deepEqual(diffEvents(null, next), []);
    assert.deepEqual(diffEvents(prev, next), [
      { kind: 'approval', title: 'tests' },
      { kind: 'finished', title: 'fix login' },
      { kind: 'failed', title: 'tests' },
      { kind: 'batch', status: 'merged', title: 'batch one' },
    ]);
  });

  it('summarizes one event plainly and several most-urgent first', () => {
    assert.equal(summarize([]), null);
    assert.deepEqual(summarize([{ kind: 'finished', title: 'fix login' }]), {
      title: 'relie · Session finished',
      body: 'fix login',
    });
    const many = summarize([
      { kind: 'finished', title: 'a' },
      { kind: 'finished', title: 'b' },
      { kind: 'approval', title: 'c' },
      { kind: 'batch', status: 'blocked', title: 'd' },
      { kind: 'failed', title: 'e' },
    ]);
    assert.equal(many.title, 'relie · 5 updates');
    assert.equal(many.body, 'Approval needed: c\nSession failed: e\nBatch blocked: d\n+2 more');
  });

  it('writes nothing when stdout is not a terminal', async () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'x', engine: 'claude' });
    setStatus(db, 's1', 'running');
    const stdout = { ...fakeStdout(), isTTY: false };
    const notifier = createNotifier({ db, stdout, env: {}, intervalMs: 0 });
    await notifier.tick();
    setStatus(db, 's1', 'idle');
    assert.ok(await notifier.tick());
    assert.deepEqual(stdout.out, []);
  });

  it('rings the terminal when a session in relie.db finishes', async () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'fix login', engine: 'claude' });
    setStatus(db, 's1', 'running');
    const stdout = fakeStdout();
    const notifier = createNotifier({ db, stdout, env: {}, intervalMs: 0 });

    assert.equal(await notifier.tick(), null);
    setStatus(db, 's1', 'idle');
    assert.deepEqual(await notifier.tick(), { title: 'relie · Session finished', body: 'fix login' });
    assert.equal(stdout.out.length, 1);
    assert.match(stdout.out[0], /^\x1b\]9;relie · Session finished: fix login\x1b\\\x07$/);

    assert.equal(await notifier.tick(), null, 'no repeat for the same transition');
  });

  it('announces new approvals, survives approval errors, and respects off', async () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'deploy', engine: 'claude' });
    let approvals = [];
    let fail = false;
    const listApprovals = async () => {
      if (fail) throw new Error('down');
      return approvals;
    };
    const stdout = fakeStdout();
    const notifier = createNotifier({ db, stdout, listApprovals, env: {}, intervalMs: 0 });
    await notifier.tick();
    approvals = [{ id: 'p1', sessionId: 's1' }];
    assert.equal((await notifier.tick()).title, 'relie · Approval needed');
    fail = true;
    assert.equal(await notifier.tick(), null);
    fail = false;
    assert.equal(await notifier.tick(), null, 'a transient error does not re-announce');
    assert.equal(stdout.out.length, 1);

    const off = createNotifier({ db, stdout, env: { RELIE_NOTIFY: 'off' } });
    assert.equal(off.enabled, false);
    assert.equal(await off.tick(), null);
  });

  it('prefers the short title when one exists', () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'a very long original title', engine: 'claude' });
    db.prepare("INSERT INTO titles (kind, ref_id, short, src_hash, updated_at) VALUES ('session', 's1', 'short one', 'h', 'now')").run();
    assert.equal(readNotifyState(db).sessions.get('s1').title, 'short one');
  });
});
