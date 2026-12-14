import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createRunner } from '../src/infra/runner.mjs';
import { createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeStubRunner({ liveIds = () => [], busy = () => false } = {}) {
  return {
    send: async () => ({ status: 'idle' }),
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
    sessionIds: liveIds,
    busy,
  };
}

function makeFakeSpawn() {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', null, 'SIGTERM');
      });
      return true;
    };
    children.push(child);
    return child;
  };
  return { spawn, children };
}

describe('standalone waitForSessions', () => {
  it('resolves immediately for empty, null, or all-null ids without waiting settleMs', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 'other', title: 'Other', engine: 'claude' });
      setStatus(db, 'other', 'running');
      const api = createStandaloneApi({
        db,
        workspace: null,
        runner: makeStubRunner({ liveIds: () => ['other'], busy: () => true }),
      });

      const t0 = Date.now();
      await api.waitForSessions([], { pollMs: 50, settleMs: 1500 });
      await api.waitForSessions([null, undefined], { pollMs: 50, settleMs: 1500 });
      await api.waitForSessions(null, { pollMs: 50, settleMs: 1500 });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 300, `expected immediate resolution, took ${elapsed}ms`);
    } finally {
      db.close();
    }
  });

  it('drops nulls and waits while any target id is in activeRunner.sessionIds()', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's1', title: 'One', engine: 'claude' });
      let live = ['s1'];
      const api = createStandaloneApi({
        db,
        workspace: null,
        runner: makeStubRunner({ liveIds: () => live }),
      });

      let done = false;
      const p = api.waitForSessions([null, 's1', undefined], { pollMs: 10, settleMs: 40 }).then(() => {
        done = true;
      });

      await sleep(70);
      assert.equal(done, false, 'should stay pending while s1 is in activeRunner.sessionIds()');

      live = [];
      const clearedAt = Date.now();
      await sleep(15);
      assert.equal(done, false, 'should wait for settleMs after s1 leaves activeRunner.sessionIds()');

      await p;
      assert.equal(done, true);
      assert.ok(Date.now() - clearedAt >= 30, 'should hold idle for settleMs');
    } finally {
      db.close();
    }
  });

  it('waits while any target id has DB status running, even if runner.sessionIds is empty or missing', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's-db', title: 'DB Running', engine: 'claude' });
      setStatus(db, 's-db', 'running');

      const runnerWithoutSessionIds = {
        send: async () => ({ status: 'idle' }),
        stop: () => false,
        getQueue: () => [],
        removeQueueItem: () => [],
      };
      const api = createStandaloneApi({ db, workspace: null, runner: runnerWithoutSessionIds });

      let done = false;
      const p = api.waitForSessions(['s-db'], { pollMs: 10, settleMs: 40 }).then(() => {
        done = true;
      });

      await sleep(70);
      assert.equal(done, false, 'should wait while DB status is running');

      setStatus(db, 's-db', 'idle');
      await p;
      assert.equal(done, true);
    } finally {
      db.close();
    }
  });

  it('waits until all target sessions finish and resets settleMs if one restarts mid-settle', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 's1', title: 'First', engine: 'claude' });
      createSession(db, { id: 's2', title: 'Second', engine: 'claude' });
      setStatus(db, 's2', 'running');

      let live = ['s1'];
      const api = createStandaloneApi({
        db,
        workspace: null,
        runner: makeStubRunner({ liveIds: () => live }),
      });

      let done = false;
      const p = api.waitForSessions(['s1', 's2'], { pollMs: 10, settleMs: 60 }).then(() => {
        done = true;
      });

      // s1 finishes first, s2 is still running in DB.
      live = [];
      await sleep(80);
      assert.equal(done, false, 'should stay pending while s2 is still running');

      // s2 becomes idle, then restarts before settleMs=60 elapses.
      setStatus(db, 's2', 'idle');
      await sleep(25);
      assert.equal(done, false);
      live = ['s1'];

      await sleep(60);
      assert.equal(done, false, 'restart should have reset the settleMs window');

      live = [];
      const stoppedAt = Date.now();
      await p;
      assert.equal(done, true);
      assert.ok(Date.now() - stoppedAt >= 45, 'should settle for full settleMs after final stop');
    } finally {
      db.close();
    }
  });

  it('ignores batchRunner.busy() and unrelated running sessions', async () => {
    const db = createFixture();
    let batchBusy = true;
    let runnerBusy = false;
    let idlePromise = null;
    try {
      createSession(db, { id: 'watched', title: 'Watched', engine: 'claude' });
      createSession(db, { id: 'unrelated-db', title: 'Unrelated DB', engine: 'claude' });
      setStatus(db, 'unrelated-db', 'running');

      const api = createStandaloneApi({
        db,
        workspace: null,
        runner: makeStubRunner({
          liveIds: () => ['unrelated-live'],
          busy: () => runnerBusy,
        }),
        createBatchRunnerImpl: () => ({
          busy: () => batchBusy,
          recoverBatches: () => [],
        }),
      });

      let idleDone = false;
      idlePromise = api.whenIdle({ pollMs: 10, settleMs: 30 }).then(() => {
        idleDone = true;
      });

      const t0 = Date.now();
      await api.waitForSessions(['watched'], { pollMs: 10, settleMs: 35 });
      const elapsed = Date.now() - t0;

      assert.ok(elapsed >= 25 && elapsed < 500, `expected waitForSessions to settle cleanly, took ${elapsed}ms`);
      assert.equal(idleDone, false, 'whenIdle must still be blocked by batchRunner.busy()');
    } finally {
      batchBusy = false;
      runnerBusy = false;
      await idlePromise?.catch(() => {});
      db.close();
    }
  });

  it('ignores real startBatch work on unrelated sessions', async () => {
    const db = createFixture();
    let releaseBatchTask;
    const batchTaskGate = new Promise((resolve) => {
      releaseBatchTask = resolve;
    });
    const activeBatchSessions = new Set();
    let api = null;
    try {
      createSession(db, { id: 'watched', title: 'Watched', engine: 'claude' });
      const runner = {
        send: async (sessionId) => {
          activeBatchSessions.add(sessionId);
          await batchTaskGate;
          activeBatchSessions.delete(sessionId);
          return { status: 'idle', code: 0 };
        },
        stop: () => true,
        getQueue: () => [],
        removeQueueItem: () => [],
        sessionIds: () => [...activeBatchSessions],
        busy: () => activeBatchSessions.size > 0,
      };
      api = createStandaloneApi({ db, workspace: null, runner });

      await api.startBatch({
        title: 'Background batch',
        tasks: [{ title: 'Wave 1 task', prompt: 'Work on unrelated thing' }],
      });
      await sleep(20);
      assert.ok(activeBatchSessions.size > 0, 'batch task session should be active');

      await api.waitForSessions(['watched'], { pollMs: 10, settleMs: 30 });
    } finally {
      releaseBatchTask?.();
      await api?.whenIdle({ pollMs: 5, settleMs: 10 }).catch(() => {});
      db.close();
    }
  });

  it('resolves early when signal is already aborted or aborts mid-wait', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 'stuck', title: 'Stuck', engine: 'claude' });
      setStatus(db, 'stuck', 'running');
      const api = createStandaloneApi({
        db,
        workspace: null,
        runner: makeStubRunner({ liveIds: () => ['stuck'] }),
      });

      const preAborted = new AbortController();
      preAborted.abort();
      const t0 = Date.now();
      await api.waitForSessions(['stuck'], { pollMs: 50, settleMs: 5000, signal: preAborted.signal });
      assert.ok(Date.now() - t0 < 100, 'pre-aborted signal should resolve immediately');

      const midController = new AbortController();
      let done = false;
      const p = api
        .waitForSessions(['stuck'], { pollMs: 10, settleMs: 5000, signal: midController.signal })
        .then(() => {
          done = true;
        });

      await sleep(45);
      assert.equal(done, false);

      const abortedAt = Date.now();
      midController.abort();
      await p;
      assert.equal(done, true);
      assert.ok(Date.now() - abortedAt < 100, 'aborting signal mid-wait should resolve immediately');

      // Also test abort during settleMs hold when session is idle.
      setStatus(db, 'stuck', 'idle');
      const settleApi = createStandaloneApi({
        db,
        workspace: null,
        runner: makeStubRunner({ liveIds: () => [] }),
      });
      const settleCtrl = new AbortController();
      let settleDone = false;
      const pSettle = settleApi
        .waitForSessions(['stuck'], { pollMs: 10, settleMs: 5000, signal: settleCtrl.signal })
        .then(() => {
          settleDone = true;
        });
      await sleep(30);
      assert.equal(settleDone, false);
      const settleAbortAt = Date.now();
      settleCtrl.abort();
      await pSettle;
      assert.equal(settleDone, true);
      assert.ok(Date.now() - settleAbortAt < 100, 'abort during settleMs should resolve early');
    } finally {
      db.close();
    }
  });

  it('tracks real createRunner turn lifecycle until child closes', async () => {
    const db = createFixture();
    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn });
    try {
      const api = createStandaloneApi({ db, workspace: null, runner });
      createSession(db, { id: 'real-1', title: 'Real', engine: 'claude' });

      await api.sendMessage('real-1', 'hello');
      assert.equal(children.length, 1);

      let done = false;
      const waitP = api.waitForSessions(['real-1'], { pollMs: 10, settleMs: 30 }).then(() => {
        done = true;
      });

      await sleep(60);
      assert.equal(done, false, 'should wait while real runner child is active');

      children[0].stdout.end();
      children[0].stderr.end();
      children[0].emit('close', 0, null);

      await waitP;
      assert.equal(done, true);
    } finally {
      runner.shutdown?.();
      db.close();
    }
  });
});
