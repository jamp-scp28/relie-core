import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const ORIGIN = 'sess-origin';
const ORIGIN_DIRS = ['Z:/relie-wake-test/does-not-exist'];

async function waitFor(fn, ms = 5000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Lets pending promise chains (task completion → scheduleNext → wake send) settle. */
const settle = () => new Promise((r) => setTimeout(r, 50));

function setup({ withOrigin = true } = {}) {
  const db = createFixture();
  if (withOrigin) {
    createSession(db, { id: ORIGIN, title: 'Origin', engine: 'claude' });
    db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(JSON.stringify(ORIGIN_DIRS), ORIGIN);
  }
  const calls = [];
  const runner = {
    send: async (sessionId, prompt, opts) => {
      calls.push({ sessionId, prompt, opts });
      if (sessionId === ORIGIN) return { status: 'idle', code: 0, stopped: false };
      if (prompt.includes('FAIL')) return { status: 'error', code: 1, stopped: false };
      return { status: 'idle', code: 0, stopped: false };
    },
    stop: () => true,
  };
  const br = createBatchRunner({ db, runner, workspace: null });
  const wakes = () => calls.filter((c) => c.sessionId === ORIGIN);
  return { db, br, calls, wakes };
}

describe('batch runner wakes the origin session', () => {
  it('sends one wake prompt when the batch completes', async () => {
    const { db, br, wakes } = setup();
    const { id } = await br.startBatch({
      title: 'Wake me',
      sourceSessionId: ORIGIN,
      tasks: [
        { title: 'A', prompt: 'do a', wave: 1 },
        { title: 'B', prompt: 'do b', wave: 2 },
      ],
    });
    await waitFor(() => getBatch(db, id).status === 'completed');
    await waitFor(() => wakes().length > 0);
    await settle();
    assert.equal(wakes().length, 1);
    const [wake] = wakes();
    assert.match(wake.prompt, new RegExp(`Batch #${id} \\(Wake me\\) is completed\\.`));
    assert.deepEqual(wake.opts, { dirs: ORIGIN_DIRS, author: 'system' });
  });

  it('sends a wake prompt when the batch becomes blocked', async () => {
    const { db, br, wakes } = setup();
    const { id } = await br.startBatch({
      title: 'Will block',
      sourceSessionId: ORIGIN,
      tasks: [{ title: 'Broken', prompt: 'FAIL please', wave: 1 }],
    });
    await waitFor(() => getBatch(db, id).status === 'blocked');
    await waitFor(() => wakes().length > 0);
    await settle();
    assert.equal(wakes().length, 1);
    assert.match(wakes()[0].prompt, /is blocked\./);
    assert.match(wakes()[0].prompt, /Failing tasks:/);
  });

  it('does not send anything for standalone batches', async () => {
    const { db, br, calls } = setup({ withOrigin: false });
    const { id } = await br.startBatch({ title: 'Solo', tasks: [{ title: 'A', prompt: 'do a', wave: 1 }] });
    assert.equal(getBatch(db, id).sourceSessionId, 'standalone');
    await waitFor(() => getBatch(db, id).status === 'completed');
    await settle();
    assert.equal(calls.length, 1, 'only the task session was sent a prompt');
    assert.notEqual(calls[0].sessionId, 'standalone');
  });

  it('wakes again when a fix wave re-completes the batch', async () => {
    const { db, br, wakes } = setup();
    const { id } = await br.startBatch({
      title: 'Fix me',
      sourceSessionId: ORIGIN,
      tasks: [{ title: 'A', prompt: 'do a', wave: 1 }],
    });
    await waitFor(() => getBatch(db, id).status === 'completed');
    await waitFor(() => wakes().length === 1);

    await br.fixWave(id);
    await waitFor(() => {
      const b = getBatch(db, id);
      return b.status === 'completed' && b.tasks.every((t) => t.status === 'done');
    });
    await waitFor(() => wakes().length >= 2);
    await settle();
    assert.equal(wakes().length, 2);
  });
});
