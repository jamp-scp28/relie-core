import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createLaneScheduler, goalLaneKeys } from '../src/app/worker-lanes.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setSessionDirs(db, sessionId, dirs) {
  db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(
    typeof dirs === 'string' ? dirs : JSON.stringify(dirs),
    sessionId,
  );
}

describe('createLaneScheduler', () => {
  it('starts fn without awaiting and frees the lane in .finally on resolution', async () => {
    const scheduler = createLaneScheduler({ max: 2 });
    assert.equal(scheduler.size(), 0);
    assert.deepEqual(scheduler.active(), []);
    assert.equal(scheduler.has('g1'), false);
    assert.equal(scheduler.canStart('g1', ['repo-a']), true);

    const d = deferred();
    let invoked = false;
    let activeInside = false;

    const started = scheduler.start('g1', ['repo-a'], () => {
      invoked = true;
      activeInside = scheduler.has('g1');
      return d.promise;
    });

    assert.equal(started, true);
    assert.equal(invoked, true);
    assert.equal(activeInside, true);
    assert.equal(scheduler.has('g1'), true);
    assert.equal(scheduler.size(), 1);
    assert.deepEqual(scheduler.active(), ['g1']);

    // Mutating the returned active() array does not affect internal scheduler state.
    const snapshot = scheduler.active();
    snapshot.push('fake');
    assert.deepEqual(scheduler.active(), ['g1']);

    d.resolve('ok');
    const settled = await scheduler.settleAll(200);
    assert.equal(settled, true);
    assert.equal(scheduler.has('g1'), false);
    assert.equal(scheduler.size(), 0);
    assert.deepEqual(scheduler.active(), []);
    assert.equal(scheduler.canStart('g1', ['repo-a']), true);
  });

  it('frees the lane in .finally when fn rejects asynchronously or throws synchronously', async () => {
    const scheduler = createLaneScheduler({ max: 1 });
    const d = deferred();

    assert.equal(scheduler.start('async-fail', ['k1'], () => d.promise), true);
    assert.equal(scheduler.has('async-fail'), true);
    assert.equal(scheduler.canStart('next', ['k1']), false);

    d.reject(new Error('async boom'));
    assert.equal(await scheduler.settleAll(200), true);
    assert.equal(scheduler.has('async-fail'), false);
    assert.equal(scheduler.size(), 0);
    assert.equal(scheduler.canStart('next', ['k1']), true);

    assert.equal(
      scheduler.start('sync-throw', ['k1'], () => {
        throw new Error('sync boom');
      }),
      true,
    );
    assert.equal(scheduler.has('sync-throw'), true);
    assert.equal(await scheduler.settleAll(200), true);
    assert.equal(scheduler.has('sync-throw'), false);
    assert.equal(scheduler.size(), 0);
    assert.equal(scheduler.canStart('after-sync', ['k1']), true);
  });

  it('frees the lane when fn returns a synchronous non-promise value', async () => {
    const scheduler = createLaneScheduler({ max: 1 });
    let ran = false;

    assert.equal(
      scheduler.start('sync-ok', ['k'], () => {
        ran = true;
        return 42;
      }),
      true,
    );
    assert.equal(ran, true);
    assert.equal(scheduler.has('sync-ok'), true);

    assert.equal(await scheduler.settleAll(0), true);
    assert.equal(scheduler.has('sync-ok'), false);
    assert.equal(scheduler.size(), 0);
  });

  it('refuses when at max capacity and allows starting once a lane finishes', async () => {
    const scheduler = createLaneScheduler({ max: 2 });
    const d1 = deferred();
    const d2 = deferred();
    let thirdCalled = false;

    assert.equal(scheduler.start(1, ['a'], () => d1.promise), true);
    assert.equal(scheduler.start(2, ['b'], () => d2.promise), true);
    assert.equal(scheduler.size(), 2);
    assert.deepEqual(scheduler.active(), [1, 2]);

    assert.equal(scheduler.canStart(3, ['c']), false);
    assert.equal(
      scheduler.start(3, ['c'], () => {
        thirdCalled = true;
      }),
      false,
    );
    assert.equal(thirdCalled, false);
    assert.equal(scheduler.size(), 2);

    d1.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(scheduler.has(1), false);
    assert.equal(scheduler.has(2), true);
    assert.equal(scheduler.size(), 1);
    assert.equal(scheduler.canStart(3, ['c']), true);

    const d3 = deferred();
    assert.equal(
      scheduler.start(3, ['c'], () => {
        thirdCalled = true;
        return d3.promise;
      }),
      true,
    );
    assert.equal(thirdCalled, true);
    assert.deepEqual(scheduler.active(), [2, 3]);

    d2.resolve();
    d3.resolve();
    assert.equal(await scheduler.settleAll(200), true);
    assert.equal(scheduler.size(), 0);
  });

  it('refuses when keys overlap a running lane and allows disjoint keys concurrently', async () => {
    const scheduler = createLaneScheduler({ max: 4 });
    const d1 = deferred();
    const d2 = deferred();
    let overlapCalled = false;

    assert.equal(scheduler.start('g1', ['c:/repo-a', 'c:/repo-b'], () => d1.promise), true);

    assert.equal(scheduler.canStart('g2', ['c:/repo-b', 'c:/repo-c']), false);
    assert.equal(
      scheduler.start('g2', ['c:/repo-b', 'c:/repo-c'], () => {
        overlapCalled = true;
      }),
      false,
    );
    assert.equal(overlapCalled, false);

    // Same id is also refused even with completely disjoint or empty keys.
    assert.equal(scheduler.canStart('g1', ['c:/repo-z']), false);
    assert.equal(scheduler.canStart('g1', []), false);
    assert.equal(scheduler.start('g1', ['c:/repo-z'], () => {}), false);

    // Disjoint keys start concurrently.
    assert.equal(scheduler.canStart('g3', ['c:/repo-c']), true);
    assert.equal(scheduler.start('g3', new Set(['c:/repo-c']), () => d2.promise), true);
    assert.equal(scheduler.size(), 2);
    assert.deepEqual(scheduler.active(), ['g1', 'g3']);

    // Empty keys on distinct ids do not conflict with each other.
    const d4 = deferred();
    assert.equal(scheduler.canStart('g4', []), true);
    assert.equal(scheduler.start('g4', null, () => d4.promise), true);
    assert.equal(scheduler.size(), 3);

    d1.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Now g2 can acquire 'c:/repo-b' because g1 freed it, while g3 still holds 'c:/repo-c' so check disjoint first.
    assert.equal(scheduler.canStart('g2', ['c:/repo-b', 'c:/repo-c']), false);
    assert.equal(scheduler.canStart('g2', ['c:/repo-b']), true);

    d2.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(scheduler.canStart('g2', ['c:/repo-b', 'c:/repo-c']), true);
    d4.resolve();
    assert.equal(await scheduler.settleAll(200), true);
  });

  it('respects max: 0 and invalid inputs', async () => {
    const zero = createLaneScheduler({ max: 0 });
    assert.equal(zero.canStart(1, ['a']), false);
    assert.equal(zero.start(1, ['a'], () => {}), false);
    assert.equal(zero.size(), 0);

    const def = createLaneScheduler();
    assert.equal(def.canStart(null, ['a']), false);
    assert.equal(def.canStart(undefined, ['a']), false);
    assert.equal(def.start(1, ['a'], null), false);
    assert.equal(def.canStart(0, ['a']), true);
    assert.equal(def.start(0, ['a'], () => {}), true);
    assert.equal(def.has(0), true);
    assert.equal(await def.settleAll(100), true);
  });

  it('settleAll returns true immediately when idle, settles early, and returns false on timeout', async () => {
    const scheduler = createLaneScheduler({ max: 2 });

    const tIdle = Date.now();
    assert.equal(await scheduler.settleAll(500), true);
    assert.ok(Date.now() - tIdle < 100, 'idle settleAll should not wait for timeout');

    // Resolves early once active lane finishes.
    const dFast = deferred();
    scheduler.start('fast', ['k1'], () => dFast.promise);
    setTimeout(() => dFast.resolve(), 15);
    const tFast = Date.now();
    assert.equal(await scheduler.settleAll(2000), true);
    assert.ok(Date.now() - tFast < 500, 'settleAll should resolve early once lanes finish');
    assert.equal(scheduler.size(), 0);

    // Times out with false if a lane stays pending past ms.
    const dSlow = deferred();
    scheduler.start('slow', ['k2'], () => dSlow.promise);
    assert.equal(await scheduler.settleAll(25), false);
    assert.equal(scheduler.has('slow'), true);
    assert.equal(scheduler.size(), 1);

    // A later settleAll waits for the remaining lane and returns true once it resolves.
    setTimeout(() => dSlow.resolve(), 15);
    assert.equal(await scheduler.settleAll(500), true);
    assert.equal(scheduler.size(), 0);
  });

  it('settleAll waits for lanes chained from a finishing lane within timeout', async () => {
    const scheduler = createLaneScheduler({ max: 2 });
    const d1 = deferred();
    const d2 = deferred();

    scheduler.start('first', ['a'], async () => {
      await d1.promise;
      scheduler.start('second', ['b'], () => d2.promise);
    });

    setTimeout(() => d1.resolve(), 10);
    setTimeout(() => d2.resolve(), 30);

    assert.equal(await scheduler.settleAll(500), true);
    assert.equal(scheduler.size(), 0);
    assert.equal(scheduler.has('first'), false);
    assert.equal(scheduler.has('second'), false);
  });
});

describe('goalLaneKeys', () => {
  it('falls back to ["goal:<id>"] when the goal has no sessions or no sessions with dirs', () => {
    const db = createFixture();
    try {
      const g1 = Number(addGoal(db, { title: 'No sessions' }));
      assert.deepEqual(goalLaneKeys(db, g1), [`goal:${g1}`]);

      const g2 = Number(addGoal(db, { title: 'Empty dirs' }));
      createSession(db, { id: 's-empty', title: 'Empty', engine: 'claude', goalId: g2 });
      createSession(db, { id: 's-blank', title: 'Blank', engine: 'claude', goalId: g2 });
      setSessionDirs(db, 's-blank', ['', '   ']);
      assert.deepEqual(goalLaneKeys(db, g2), [`goal:${g2}`]);
    } finally {
      db.close();
    }
  });

  it('returns lowercased, slash-normalized, deduplicated dirs from the newest session with dirs', () => {
    const db = createFixture();
    try {
      const g1 = Number(addGoal(db, { title: 'Normalized dirs' }));
      createSession(db, {
        id: 's-old',
        title: 'Old',
        engine: 'claude',
        goalId: g1,
        now: '2026-01-01T10:00:00Z',
      });
      setSessionDirs(db, 's-old', ['C:\\Repos\\Old']);

      createSession(db, {
        id: 's-new-with-dirs',
        title: 'New with dirs',
        engine: 'claude',
        goalId: g1,
        now: '2026-01-02T10:00:00Z',
      });
      setSessionDirs(db, 's-new-with-dirs', [
        'C:\\Users\\Jorge\\Repos\\Relie\\',
        'c:/users/jorge/repos/relie',
        'D:\\Work\\WebUI/',
        '\\\\Server\\Share\\Docs\\',
        '/',
      ]);
      // Closed sessions still count when they are the newest session with dirs.
      setStatus(db, 's-new-with-dirs', 'closed', '2026-01-02T10:05:00Z');

      // A newer session with empty dirs must not erase the goal's dirs lane keys.
      createSession(db, {
        id: 's-newest-empty',
        title: 'Newest empty',
        engine: 'claude',
        goalId: g1,
        now: '2026-01-03T10:00:00Z',
      });

      assert.deepEqual(goalLaneKeys(db, g1), [
        'c:/users/jorge/repos/relie',
        'd:/work/webui',
        '//server/share/docs',
        '/',
      ]);
    } finally {
      db.close();
    }
  });

  it('picks the session with the most recent updated_at when turns bump an earlier session', () => {
    const db = createFixture();
    try {
      const g1 = Number(addGoal(db, { title: 'Updated order' }));
      createSession(db, {
        id: 's-first',
        title: 'First',
        engine: 'claude',
        goalId: g1,
        now: '2026-01-01T10:00:00Z',
      });
      setSessionDirs(db, 's-first', ['C:\\Repos\\First']);

      createSession(db, {
        id: 's-second',
        title: 'Second',
        engine: 'claude',
        goalId: g1,
        now: '2026-01-01T11:00:00Z',
      });
      setSessionDirs(db, 's-second', ['C:\\Repos\\Second']);
      assert.deepEqual(goalLaneKeys(db, g1), ['c:/repos/second']);

      // Bumping updated_at on s-first makes it the newest session with dirs.
      addTurn(db, {
        session: 's-first',
        role: 'assistant',
        text: 'Resumed here',
        now: '2026-01-01T12:00:00Z',
      });
      assert.deepEqual(goalLaneKeys(db, g1), ['c:/repos/first']);
    } finally {
      db.close();
    }
  });

  it('prevents concurrent runs on goals sharing a directory across path casing and slashes', async () => {
    const db = createFixture();
    try {
      const g1 = Number(addGoal(db, { title: 'Goal 1' }));
      const g2 = Number(addGoal(db, { title: 'Goal 2' }));
      const g3 = Number(addGoal(db, { title: 'Goal 3' }));

      createSession(db, { id: 's1', title: 'S1', engine: 'claude', goalId: g1 });
      setSessionDirs(db, 's1', ['C:\\Repos\\Relie-Core\\']);

      createSession(db, { id: 's2', title: 'S2', engine: 'claude', goalId: g2 });
      setSessionDirs(db, 's2', ['c:/repos/relie-core']);

      const scheduler = createLaneScheduler({ max: 3 });
      const d1 = deferred();
      const d3 = deferred();

      assert.equal(scheduler.start(g1, goalLaneKeys(db, g1), () => d1.promise), true);
      assert.equal(scheduler.canStart(g2, goalLaneKeys(db, g2)), false);
      assert.equal(scheduler.canStart(g3, goalLaneKeys(db, g3)), true);
      assert.equal(scheduler.start(g3, goalLaneKeys(db, g3), () => d3.promise), true);

      d1.resolve();
      d3.resolve();
      assert.equal(await scheduler.settleAll(200), true);
      assert.equal(scheduler.canStart(g2, goalLaneKeys(db, g2)), true);
    } finally {
      db.close();
    }
  });
});
