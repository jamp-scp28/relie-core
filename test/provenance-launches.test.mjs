import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { dispatchCommand } from '../src/api/cli/commands.mjs';
import { startRetro } from '../src/app/retro.mjs';
import { runWorker } from '../src/app/worker.mjs';
import { createApi } from '../src/infra/api.mjs';
import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { addGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { addJob } from '../src/infra/db/jobs.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { getSessionOrigins, getTurnAuthors } from '../src/infra/db/provenance.mjs';
import { createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { createRunner } from '../src/infra/runner.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeFakeSpawn(onSpawn) {
  return (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      onSpawn?.({ cmd, args, opts, child });
      child.stdout.end(`${JSON.stringify({ type: 'result', result: 'done' })}\n`);
      child.emit('close', 0, null);
    });
    return child;
  };
}

function makeFakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body += String(chunk);
    },
  };
  return res;
}

describe('provenance launches and turn authors', () => {
  it('createSession DB helper persists permissionMode', () => {
    const db = createFixture();
    try {
      createSession(db, {
        id: 's-plan',
        title: 'Planned',
        engine: 'claude',
        permissionMode: 'plan',
      });
      const session = getSession(db, 's-plan');
      assert.equal(session.permissionMode, 'plan');
    } finally {
      db.close();
    }
  });

  it('runner sets RELIE_SESSION_ID in child env and records turn authors', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 'sess-run-1', title: 'Runner test', engine: 'claude' });
      let capturedEnv = null;
      const runner = createRunner({
        db,
        spawn: makeFakeSpawn(({ opts }) => {
          capturedEnv = opts.env;
        }),
      });

      await runner.send('sess-run-1', 'hello user', { author: 'human' });
      assert.equal(capturedEnv?.RELIE_SESSION_ID, 'sess-run-1');

      const turns = getTurns(db, 'sess-run-1');
      assert.equal(turns.length, 2);
      const authors = getTurnAuthors(db, turns.map((t) => t.id));
      assert.equal(authors.get(turns[0].id), 'human');
      assert.equal(authors.get(turns[1].id), 'agent');
    } finally {
      db.close();
    }
  });

  it('runner records system author on spawn errors', async () => {
    const db = createFixture();
    try {
      createSession(db, { id: 'sess-err-1', title: 'Error test', engine: 'claude' });
      const runner = createRunner({
        db,
        spawn: () => {
          throw new Error('boom');
        },
      });

      await assert.rejects(() => runner.send('sess-err-1', 'run', { author: 'system' }), /boom/);
      const turns = getTurns(db, 'sess-err-1');
      assert.equal(turns.length, 2);
      const authors = getTurnAuthors(db, turns.map((t) => t.id));
      assert.equal(authors.get(turns[0].id), 'system');
      assert.equal(authors.get(turns[1].id), 'system');
    } finally {
      db.close();
    }
  });

  it('standalone-api createSession links goalId, preserves permissionMode=plan in unattended mode, and tags origin/author', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-prov-sa-'));
    try {
      const goalId = addGoal(db, { title: 'Existing goal', project: 'core' });
      const sendCalls = [];
      const fakeRunner = {
        send: async (id, prompt, opts) => {
          sendCalls.push({ id, prompt, opts });
          return { status: 'idle', cliId: null };
        },
        stop: () => false,
        shutdown: () => {},
        sessionIds: () => [],
        busy: () => false,
      };
      const api = createStandaloneApi({
        db,
        workspace,
        runner: fakeRunner,
        isUnattended: true,
      });

      const created = await api.createSession({
        prompt: 'Investigate codebase',
        goalId,
        parentId: 'sess-parent',
        permissionMode: 'plan',
        origin: 'agent',
        author: 'agent',
      });

      const session = getSession(db, created.id);
      assert.equal(session.goalId, goalId);
      assert.equal(session.parentId, 'sess-parent');
      assert.equal(session.permissionMode, 'plan');

      const origins = getSessionOrigins(db, [created.id]);
      assert.deepEqual(origins.get(created.id), {
        origin: 'agent',
        inferred: false,
        parentSessionId: 'sess-parent',
        batchId: null,
        stepKey: null,
      });

      assert.equal(sendCalls.length, 1);
      assert.equal(sendCalls[0].opts.permissionMode, 'plan');
      assert.equal(sendCalls[0].opts.author, 'agent');

      const started = await api.startForGoal(goalId, {
        prompt: 'Execute step',
        origin: 'loop_step',
        stepKey: 'implement',
        author: 'system',
      });
      const stepOrigins = getSessionOrigins(db, [started.id]);
      assert.deepEqual(stepOrigins.get(started.id), {
        origin: 'loop_step',
        inferred: false,
        parentSessionId: null,
        batchId: null,
        stepKey: 'implement',
      });
      assert.equal(sendCalls[1].opts.author, 'system');
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('api.mjs forwards goalId, permissionMode, parentId, origin, stepKey, and author', async () => {
    const requests = [];
    const api = createApi({
      access: { port: 4321, token: 'tok' },
      fetchImpl: async (url, init) => {
        requests.push({
          method: init.method,
          path: new URL(url).pathname,
          body: init.body ? JSON.parse(init.body) : null,
        });
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({ session: { id: 's-1', project: 'core' } }),
        };
      },
    });

    await api.createSession({
      prompt: 'delegate q',
      engine: 'claude',
      goalId: 12,
      permissionMode: 'plan',
      parentId: 'sess-0',
      origin: 'agent',
      author: 'agent',
    });
    await api.startForGoal(12, {
      prompt: 'step',
      parentId: 'sess-0',
      origin: 'loop_step',
      stepKey: 'plan',
      author: 'system',
    });
    await api.sendMessage('s-1', 'hi', { author: 'human' });

    assert.equal(requests[0].path, '/api/sessions');
    assert.deepEqual(requests[0].body, {
      prompt: 'delegate q',
      engine: 'claude',
      project: null,
      goalId: 12,
      permissionMode: 'plan',
      parentId: 'sess-0',
      origin: 'agent',
      author: 'agent',
    });
    assert.equal(requests[1].path, '/api/goals/12/start');
    assert.deepEqual(requests[1].body, {
      prompt: 'step',
      parentId: 'sess-0',
      origin: 'loop_step',
      stepKey: 'plan',
      author: 'system',
    });
    assert.equal(requests[2].path, '/api/sessions/s-1/messages');
    assert.deepEqual(requests[2].body, {
      prompt: 'hi',
      author: 'human',
    });
  });

  it('web/server/routes.mjs tags web launches as origin=user and author=human', async () => {
    const db = createFixture();
    try {
      const calls = [];
      const stubApi = {
        createSession: async (args) => {
          calls.push(['createSession', args]);
          return { id: 's-web' };
        },
        sendMessage: async (id, prompt, opts) => {
          calls.push(['sendMessage', id, prompt, opts]);
          return { ok: true };
        },
        startForGoal: async (id, opts) => {
          calls.push(['startForGoal', id, opts]);
          return { id: 's-goal' };
        },
      };
      const handle = createRoutes({ api: stubApi, db, workspace: '/tmp/ws' });

      await handle({ method: 'POST' }, makeFakeRes(), 'http://localhost/api/sessions', { prompt: 'hi' });
      await handle({ method: 'POST' }, makeFakeRes(), 'http://localhost/api/sessions/s1/messages', { prompt: 'yo' });
      await handle({ method: 'POST' }, makeFakeRes(), 'http://localhost/api/goals/5/start', { prompt: 'go' });

      assert.deepEqual(calls[0], ['createSession', { prompt: 'hi', origin: 'user', author: 'human' }]);
      assert.deepEqual(calls[1], ['sendMessage', 's1', 'yo', { author: 'human' }]);
      assert.deepEqual(calls[2], ['startForGoal', '5', { prompt: 'go', origin: 'user', author: 'human' }]);
    } finally {
      db.close();
    }
  });

  it('delegate CLI command sends parentId from RELIE_SESSION_ID, origin=agent, goalId, and the inherited permission mode', async () => {
    const db = createFixture();
    try {
      const captured = [];
      const stubApi = {
        isStandalone: false,
        createSession: async (args) => {
          captured.push(args);
          return { id: 'sess-del', project: null };
        },
      };
      await dispatchCommand(
        db,
        { positionals: ['delegate', 'find', 'auth', 'handler'], values: { goal: '42', role: 'search' } },
        {
          api: stubApi,
          env: { RELIE_SESSION_ID: 'sess-parent-99' },
        },
      );

      assert.equal(captured.length, 1);
      assert.equal(captured[0].goalId, 42);
      assert.equal(captured[0].parentId, 'sess-parent-99');
      assert.equal(captured[0].origin, 'agent');
      assert.equal(captured[0].author, 'agent');
      assert.equal(captured[0].permissionMode, null); // inherited: no coordinator mode on record
    } finally {
      db.close();
    }
  });

  it('batch-runner tags batch_task, resolver, and batch_review origins and system turn author', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-prov-batch-'));
    try {
      const runnerCalls = [];
      const runner = {
        send: async (id, prompt, opts) => {
          runnerCalls.push({ id, prompt, opts });
          return { status: 'idle', stopped: false };
        },
      };
      const br = createBatchRunner({ db, runner, workspace });
      const { batch } = await br.startBatch({
        title: 'Prov batch',
        sourceSessionId: 'sess-src',
        tasks: [
          { title: 'Normal task', prompt: 'do work' },
          { title: '[Resolve & Unblock] Fix conflict', prompt: 'resolve' },
        ],
      });
      await new Promise((r) => setTimeout(r, 40));

      const refreshedBatch = getBatch(db, batch.id);
      const taskSessions = refreshedBatch.tasks.map((t) => t.sessionId);
      const origins = getSessionOrigins(db, taskSessions);
      assert.equal(origins.get(taskSessions[0]).origin, 'batch_task');
      assert.equal(origins.get(taskSessions[0]).batchId, batch.id);
      assert.equal(origins.get(taskSessions[1]).origin, 'resolver');
      assert.equal(origins.get(taskSessions[1]).batchId, batch.id);
      assert.ok(runnerCalls.every((c) => c.opts.author === 'system'));

      await br.startReview(batch.id, { profile: 'two-stage' });
      await new Promise((r) => setTimeout(r, 40));
      const reviews = getBatch(db, batch.id).reviews;
      const revSessionId = reviews[0].sessionId;
      const revOrigins = getSessionOrigins(db, [revSessionId]);
      assert.equal(revOrigins.get(revSessionId).origin, 'batch_review');
      assert.equal(revOrigins.get(revSessionId).batchId, batch.id);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('worker tags coordinator, loop_step, and job origins with system author', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-prov-worker-'));
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'prov-loop',
        steps: [{ key: 'step1', title: 'Step 1', prompt: 'Do step 1' }],
      });
      const goalId = addGoal(db, { title: 'Worker prov goal' });
      updateGoal(db, goalId, { autopilot: true });
      attachGoalLoop(db, { goalId, templateId: tpl.id });
      addJob(db, {
        name: 'prov-job',
        kind: 'agent',
        prompt: 'Check status',
        everyMin: 5,
        approved: true,
        enabled: true,
      });

      const apiCalls = [];
      let n = 0;
      const stubApi = {
        isStandalone: true,
        createSession: async (args) => {
          n += 1;
          const id = `sess-w-${n}`;
          createSession(db, { id, title: 'w', engine: 'claude' });
          apiCalls.push(['createSession', args]);
          return { id };
        },
        sendMessage: async (id, prompt, opts) => {
          apiCalls.push(['sendMessage', id, prompt, opts]);
          return { ok: true };
        },
        startForGoal: async (gId, opts) => {
          n += 1;
          const id = `sess-w-${n}`;
          createSession(db, { id, title: 'step', engine: 'claude', goalId: gId });
          apiCalls.push(['startForGoal', gId, opts]);
          return { id };
        },
        whenIdle: async () => {},
        shutdown: () => {},
      };

      await runWorker({
        db,
        workspace,
        once: true,
        createApiImpl: () => ({ reachable: async () => false }),
        createStandaloneApiImpl: () => stubApi,
        stdout: { write: () => {} },
      });

      const coordCreate = apiCalls.find((c) => c[0] === 'createSession' && c[1].origin === 'coordinator');
      assert.ok(coordCreate, 'expected coordinator createSession');
      assert.equal(coordCreate[1].author, 'system');

      updateGoal(db, goalId, { autopilot: false });
      db.prepare('UPDATE jobs SET approved = 1, enabled = 1, next_run_at = 0').run();
      await runWorker({
        db,
        workspace,
        once: true,
        createApiImpl: () => ({ reachable: async () => false }),
        createStandaloneApiImpl: () => stubApi,
        stdout: { write: () => {} },
      });

      const jobCreate = apiCalls.find((c) => c[0] === 'createSession' && c[1].origin === 'job');
      assert.ok(jobCreate, 'expected job createSession');
      assert.equal(jobCreate[1].author, 'system');
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('startRetro tags origin=retro and author=system', async () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'Retro goal' });
      const calls = [];
      const stubApi = {
        createSession: async (args) => {
          calls.push(args);
          return { id: 'sess-retro-1' };
        },
      };
      await startRetro({ db, target: { goalId }, api: stubApi });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].origin, 'retro');
      assert.equal(calls[0].author, 'system');
    } finally {
      db.close();
    }
  });
});
