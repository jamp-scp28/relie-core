import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBatchRunner, MAX_AUTO_RESOLVE_ROUNDS } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { goalEvents } from '../src/infra/db/goals.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const ORIGIN = 'sess-origin';

async function waitFor(fn, ms = 5000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 80));

/** No git repo here, so merge only flips the batch to `merged`: these tests cover the decisions, not git. */
function setup({ failResolvers = false } = {}) {
  const db = createFixture();
  db.prepare("INSERT INTO goals (id, project, title, status, created_at) VALUES (7, 'core', 'Ship', 'open', 'now')").run();
  createSession(db, { id: ORIGIN, title: 'Origin', engine: 'claude', goalId: 7 });
  const calls = [];
  const runner = {
    send: async (sessionId, prompt) => {
      calls.push({ sessionId, prompt });
      if (sessionId === ORIGIN) return { status: 'idle', code: 0, stopped: false };
      const resolver = prompt.startsWith('Audit and resolve');
      if ((resolver && failResolvers) || (!resolver && prompt.includes('FAIL'))) {
        return { status: 'error', code: 1, stopped: false };
      }
      return { status: 'idle', code: 0, stopped: false };
    },
    stop: () => true,
  };
  const br = createBatchRunner({ db, runner, workspace: null });
  const wakes = () => calls.filter((c) => c.sessionId === ORIGIN);
  const resolvers = (id) => (getBatch(db, id).tasks ?? []).filter((t) => t.title.startsWith('[Resolve & Unblock]'));
  const notes = () => goalEvents(db, 7, { limit: 50 }).map((e) => e.data);
  return { db, br, calls, wakes, resolvers, notes };
}

describe('auto batches resolve and merge themselves', () => {
  it('stores autonomy and defaults to manual', async () => {
    const { db, br } = setup();
    const manual = await br.startBatch({ title: 'M', goalId: 7, sourceSessionId: ORIGIN, tasks: [{ title: 'A', prompt: 'a' }] });
    const auto = await br.startBatch({ title: 'A', goalId: 7, sourceSessionId: ORIGIN, autonomy: 'auto', tasks: [{ title: 'A', prompt: 'a' }] });
    assert.equal(manual.autonomy, 'manual');
    assert.equal(auto.autonomy, 'auto');
    await waitFor(() => getBatch(db, auto.id).status === 'merged');
    await waitFor(() => getBatch(db, manual.id).status === 'completed');
  });

  it('merges a completed auto batch without waking the source session', async () => {
    const { db, br, wakes, notes } = setup();
    const { id } = await br.startBatch({
      title: 'Clean',
      goalId: 7,
      sourceSessionId: ORIGIN,
      autonomy: 'auto',
      tasks: [
        { title: 'A', prompt: 'do a', wave: 1 },
        { title: 'B', prompt: 'do b', wave: 2 },
      ],
    });
    await waitFor(() => getBatch(db, id).status === 'merged');
    await settle();
    assert.equal(wakes().length, 0);
    assert.ok(notes().some((n) => n === `auto batch #${id} merged into base`));
  });

  it('launches a resolver for a blocked auto batch, then merges once it is clean', async () => {
    const { db, br, wakes, resolvers } = setup();
    const { id } = await br.startBatch({
      title: 'Bumpy',
      goalId: 7,
      sourceSessionId: ORIGIN,
      autonomy: 'auto',
      tasks: [{ title: 'Broken', prompt: 'FAIL please', wave: 1 }],
    });
    await waitFor(() => getBatch(db, id).status === 'merged');
    await settle();
    assert.equal(resolvers(id).length, 1);
    assert.equal(wakes().length, 0);
  });

  it(`hands back to you after ${MAX_AUTO_RESOLVE_ROUNDS} resolver rounds`, async () => {
    const { db, br, wakes, resolvers, notes } = setup({ failResolvers: true });
    const { id } = await br.startBatch({
      title: 'Stuck',
      goalId: 7,
      sourceSessionId: ORIGIN,
      autonomy: 'auto',
      tasks: [{ title: 'Broken', prompt: 'FAIL please', wave: 1 }],
    });
    await waitFor(() => wakes().length > 0);
    await settle();
    const batch = getBatch(db, id);
    assert.equal(batch.status, 'blocked');
    assert.equal(resolvers(id).length, MAX_AUTO_RESOLVE_ROUNDS);
    assert.equal(wakes().length, 1);
    assert.match(wakes()[0].prompt, /is blocked\./);
    assert.ok(notes().some((n) => n.startsWith(`auto batch #${id} needs you: still blocked after ${MAX_AUTO_RESOLVE_ROUNDS}`)));
  });

  it('a manual batch still stops and wakes the source session', async () => {
    const { db, br, wakes, resolvers } = setup();
    const { id } = await br.startBatch({
      title: 'Careful',
      goalId: 7,
      sourceSessionId: ORIGIN,
      tasks: [{ title: 'Broken', prompt: 'FAIL please', wave: 1 }],
    });
    await waitFor(() => wakes().length > 0);
    await settle();
    assert.equal(getBatch(db, id).status, 'blocked');
    assert.equal(resolvers(id).length, 0);
  });

  it('switching a waiting batch to auto moves it on; unknown modes are rejected', async () => {
    const { db, br } = setup();
    const { id } = await br.startBatch({ title: 'Later', goalId: 7, sourceSessionId: ORIGIN, tasks: [{ title: 'A', prompt: 'a' }] });
    await waitFor(() => getBatch(db, id).status === 'completed');
    await assert.rejects(br.setAutonomy(id, 'yolo'), /Unknown autonomy/);
    const res = await br.setAutonomy(id, 'auto');
    assert.equal(res.batch.autonomy, 'auto');
    await waitFor(() => getBatch(db, id).status === 'merged');
    await assert.rejects(br.setAutonomy(id, 'manual'), /is merged/);
  });
});
