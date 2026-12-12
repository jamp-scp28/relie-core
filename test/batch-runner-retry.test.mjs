import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBatchRunner, isProviderError } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { goalEvents } from '../src/infra/db/goals.mjs';
import { addTurn, createSession, getSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const ORIGIN = 'sess-origin';
const CREDIT_ERROR = '[error] Internal error: API Error: 402 Insufficient Balance (request_id: abc)';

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

/**
 * Tasks whose session runs on a "broke" engine fail with a provider credit error (written as the
 * session's last assistant turn, like the real runner); every other engine succeeds.
 */
function setup({ brokeEngines = ['deepseek'] } = {}) {
  const db = createFixture();
  db.prepare("INSERT INTO goals (id, project, title, status, created_at) VALUES (7, 'core', 'Ship', 'open', 'now')").run();
  createSession(db, { id: ORIGIN, title: 'Origin', engine: 'claude', goalId: 7 });
  const calls = [];
  const runner = {
    send: async (sessionId, prompt, opts = {}) => {
      const engine = getSession(db, sessionId)?.engine ?? null;
      calls.push({ sessionId, prompt, engine, model: opts.model ?? null });
      if (sessionId === ORIGIN) return { status: 'idle', code: 0, stopped: false };
      if (brokeEngines.includes(engine)) {
        addTurn(db, { session: sessionId, role: 'assistant', text: CREDIT_ERROR });
        return { status: 'error', code: 1, stopped: false };
      }
      return { status: 'idle', code: 0, stopped: false };
    },
    stop: () => true,
  };
  const br = createBatchRunner({ db, runner, workspace: null });
  const resolvers = (id) => (getBatch(db, id).tasks ?? []).filter((t) => t.title.startsWith('[Resolve & Unblock]'));
  const work = (id) => (getBatch(db, id).tasks ?? []).filter((t) => !t.title.startsWith('['));
  const notes = () => goalEvents(db, 7, { limit: 50 }).map((e) => e.data);
  const taskCalls = () => calls.filter((c) => c.sessionId !== ORIGIN);
  return { db, br, calls, taskCalls, resolvers, work, notes };
}

describe('isProviderError', () => {
  it('spots credit, usage and rate-limit failures, not ordinary task errors', () => {
    assert.equal(isProviderError(CREDIT_ERROR), true);
    assert.equal(isProviderError("You've hit your 5-hour limit · resets 2pm"), true);
    assert.equal(isProviderError('out of usage credits'), true);
    assert.equal(isProviderError('API Error: 429 rate_limit_error'), true);
    assert.equal(isProviderError('Your credit balance is too low to access the API'), true);
    assert.equal(isProviderError('Task exited with error'), false);
    assert.equal(isProviderError('npm test failed: 3 failing'), false);
    assert.equal(isProviderError(''), false);
  });
});

describe('relaunching failed batch tasks on another engine', () => {
  it('retries failed tasks on the picked engine, drops the old model, and finishes the batch', async () => {
    const { db, br, taskCalls, work, notes } = setup();
    const { id } = await br.startBatch({
      title: 'Broke',
      goalId: 7,
      sourceSessionId: ORIGIN,
      tasks: [
        { title: 'A', prompt: 'do a', wave: 1, engine: 'deepseek', model: 'deepseek-chat' },
        { title: 'B', prompt: 'do b', wave: 1, engine: 'claude' },
        { title: 'C', prompt: 'do c', wave: 2, engine: 'claude' },
      ],
    });
    await waitFor(() => getBatch(db, id).status === 'blocked');
    const failed = work(id).filter((t) => t.status === 'failed');
    assert.deepEqual(failed.map((t) => t.title), ['A']);
    assert.match(failed[0].error, /402 Insufficient Balance/);

    const res = await br.retryTasks(id, { engine: 'claude' });
    assert.deepEqual(res.retried, [failed[0].id]);
    const retriedRow = res.batch.tasks.find((t) => t.id === failed[0].id);
    assert.equal(retriedRow.engine, 'claude');
    assert.equal(retriedRow.model, null);

    await waitFor(() => getBatch(db, id).status === 'completed');
    // Wave 2 only starts once wave 1 is clean again.
    const aCalls = taskCalls().filter((c) => c.prompt.startsWith('do a'));
    assert.deepEqual(aCalls.map((c) => c.engine), ['deepseek', 'claude']);
    assert.ok(notes().some((n) => n === `retrying 1 failed task(s) in batch #${id} on claude`));
  });

  it('keeps the model when given one, and only retries the listed tasks', async () => {
    const { db, br } = setup();
    const { id } = await br.startBatch({
      title: 'Two broke',
      goalId: 7,
      sourceSessionId: ORIGIN,
      tasks: [
        { title: 'A', prompt: 'do a', wave: 1, engine: 'deepseek' },
        { title: 'B', prompt: 'do b', wave: 1, engine: 'deepseek' },
      ],
    });
    await waitFor(() => getBatch(db, id).status === 'blocked');
    const [a, b] = getBatch(db, id).tasks;
    const res = await br.retryTasks(id, { engine: 'claude', model: 'sonnet', taskIds: [a.id] });
    assert.deepEqual(res.retried, [a.id]);
    await waitFor(() => getBatch(db, id).status === 'blocked');
    const after = getBatch(db, id).tasks;
    assert.equal(after.find((t) => t.id === a.id).status, 'done');
    assert.equal(after.find((t) => t.id === a.id).model, 'sonnet');
    assert.equal(after.find((t) => t.id === b.id).status, 'failed');
  });

  it('rejects bad retries: nothing failed, unknown task, running batch', async () => {
    const { db, br } = setup();
    const { id } = await br.startBatch({
      title: 'Fine',
      goalId: 7,
      sourceSessionId: ORIGIN,
      tasks: [{ title: 'A', prompt: 'do a', engine: 'claude' }],
    });
    await waitFor(() => getBatch(db, id).status === 'completed');
    await assert.rejects(br.retryTasks(id, {}), /No failed tasks to retry/);
    await assert.rejects(br.retryTasks(id, { taskIds: [999] }), /not in batch/);
    const doneId = getBatch(db, id).tasks[0].id;
    await assert.rejects(br.retryTasks(id, { taskIds: [doneId] }), /only failed work tasks/);
  });

  it('an auto batch blocked only by provider errors hands back instead of burning resolver rounds', async () => {
    const { db, br, resolvers, notes } = setup();
    const { id } = await br.startBatch({
      title: 'Auto broke',
      goalId: 7,
      sourceSessionId: ORIGIN,
      autonomy: 'auto',
      tasks: [{ title: 'A', prompt: 'do a', engine: 'deepseek' }],
    });
    await waitFor(() => notes().some((n) => n.includes('needs you')));
    await settle();
    assert.equal(getBatch(db, id).status, 'blocked');
    assert.equal(resolvers(id).length, 0);
    assert.ok(notes().some((n) => n.includes(`relie batch retry ${id} --engine`)));

    // Retrying on a working engine lets the auto batch finish and land itself.
    await br.retryTasks(id, { engine: 'claude' });
    await waitFor(() => getBatch(db, id).status === 'merged');
  });

  it('resolve on another engine skips resolvers a provider error killed', async () => {
    const { db, br, resolvers, taskCalls } = setup();
    const { id } = await br.startBatch({
      title: 'Manual broke',
      goalId: 7,
      sourceSessionId: ORIGIN,
      tasks: [{ title: 'A', prompt: 'do a', engine: 'deepseek' }],
    });
    await waitFor(() => getBatch(db, id).status === 'blocked');
    // A resolver on the broke engine fails the same way.
    await br.resolveBatch(id);
    await waitFor(() => resolvers(id).some((t) => t.status === 'failed'));
    await waitFor(() => getBatch(db, id).status === 'blocked');

    await br.resolveBatch(id, { engine: 'claude', model: 'opus' });
    await waitFor(() => getBatch(db, id).status === 'completed');
    const rs = resolvers(id);
    assert.equal(rs.length, 2);
    assert.equal(rs[0].status, 'skipped');
    assert.equal(rs[1].status, 'done');
    assert.equal(rs[1].engine, 'claude');
    assert.equal(rs[1].model, 'opus');
    const last = taskCalls().pop();
    assert.equal(last.engine, 'claude');
    assert.equal(last.model, 'opus');
  });

  it('fixWave accepts an engine/model override', async () => {
    const { db, br } = setup();
    const { id } = await br.startBatch({
      title: 'Fixable',
      goalId: 7,
      sourceSessionId: ORIGIN,
      tasks: [{ title: 'A', prompt: 'do a', engine: 'deepseek', model: 'deepseek-chat' }],
    });
    await waitFor(() => getBatch(db, id).status === 'blocked');
    await br.fixWave(id, { engine: 'claude' });
    const fix = getBatch(db, id).tasks.find((t) => t.title === 'Fix review findings');
    assert.equal(fix.engine, 'claude');
    assert.equal(fix.model, null);
  });
});
