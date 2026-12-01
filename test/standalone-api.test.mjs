import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { createApi, isPortOpen, RelieApiError } from '../src/infra/api.mjs';
import { clearActivity, writeActivity } from '../src/infra/activity.mjs';
import { addParked, listParked, listProposals } from '../src/infra/db/board.mjs';
import { addGoal, closeGoal, getGoal } from '../src/infra/db/goals.mjs';
import { createSession as createSessionDb, getSession } from '../src/infra/db/sessions.mjs';
import { createRunner } from '../src/infra/runner.mjs';
import { connectApi, createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeFakeRunner() {
  const sent = [];
  const stopped = [];
  const queues = new Map();
  return {
    sent,
    stopped,
    send: async (id, prompt, opts = {}) => {
      sent.push({ id, prompt, opts });
      return { status: 'idle' };
    },
    stop: (id) => {
      stopped.push(id);
      queues.delete(id);
      return true;
    },
    getQueue: (id) => [...(queues.get(id) ?? [])],
    removeQueueItem: (id, index) => {
      const q = queues.get(id) ?? [];
      if (Number.isInteger(index) && index >= 0 && index < q.length) {
        q.splice(index, 1);
      }
      return [...q];
    },
    seedQueue: (id, items) => {
      queues.set(id, [...items]);
    },
  };
}

function makeFakeSpawn() {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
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

describe('createStandaloneApi', () => {
  it('exposes isStandalone, available, and full createApi interface', () => {
    const db = createFixture();
    const httpApi = createApi({});
    const standalone = createStandaloneApi({ db, runner: makeFakeRunner() });

    assert.equal(standalone.isStandalone, true);
    assert.equal(standalone.available(), true);
    for (const key of Object.keys(httpApi)) {
      assert.equal(typeof standalone[key], typeof httpApi[key], `missing or mismatched member: ${key}`);
    }
    assert.throws(() => createStandaloneApi({}), RelieApiError);
  });

  it('createSession creates a session, dispatches runner, and supports goal: prefix', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    const api = createStandaloneApi({ db, runner });

    const res1 = await api.createSession({ prompt: 'Inspect logs', engine: 'claude', project: 'Engineering' });
    assert.ok(res1.id.startsWith('sess-'));
    assert.equal(res1.project, 'Engineering');
    const s1 = getSession(db, res1.id);
    assert.equal(s1.title, 'Inspect logs');
    assert.equal(s1.goalId, null);
    assert.equal(runner.sent.length, 1);
    assert.equal(runner.sent[0].id, res1.id);

    const res2 = await api.createSession({ prompt: 'goal: Ship standalone API\nAdd tests', project: 'Relie' });
    const s2 = getSession(db, res2.id);
    assert.ok(s2.goalId > 0);
    const goal = getGoal(db, s2.goalId);
    assert.equal(goal.title, 'Ship standalone API');
    assert.equal(goal.status, 'working');
    assert.equal(goal.project, 'Relie');

    await assert.rejects(() => api.createSession({ prompt: '   ' }), RelieApiError);
  });

  it('startForGoal creates a session for an open goal and rejects closed or missing goals', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    const api = createStandaloneApi({ db, runner });

    const openId = addGoal(db, { project: 'Relie', title: 'Build runner' });
    const started = await api.startForGoal(openId, { model: 'sonnet' });
    assert.equal(started.project, 'Relie');
    const session = getSession(db, started.id);
    assert.equal(session.goalId, openId);
    assert.equal(getGoal(db, openId).status, 'working');
    assert.match(runner.sent[0].prompt, /Build runner/);
    assert.deepEqual(runner.sent[0].opts, { model: 'sonnet' });

    const closedId = addGoal(db, { project: 'Relie', title: 'Already done' });
    closeGoal(db, closedId, 'done');
    await assert.rejects(() => api.startForGoal(closedId), RelieApiError);
    await assert.rejects(() => api.startForGoal(99999), RelieApiError);
  });

  it('sendMessage, getQueue, removeQueueItem, stopSession, and closeSession manage sessions and queue', async () => {
    const db = createFixture();
    const { spawn, children } = makeFakeSpawn();
    const runner = createRunner({ db, spawn });
    const api = createStandaloneApi({ db, runner });

    createSessionDb(db, { id: 's1', title: 'Test', engine: 'claude' });
    db.prepare("INSERT INTO claims (session_id, repo, path, at) VALUES ('s1', 'relie', 'a.mjs', '2026-01-01T00:00:00Z')").run();

    await api.sendMessage('s1', 'first');
    await api.sendMessage('s1', 'second');
    await api.sendMessage('s1', 'third');
    assert.equal(children.length, 1);
    assert.deepEqual(await api.getQueue('s1'), ['second', 'third']);

    assert.deepEqual(await api.removeQueueItem('s1', 0), ['third']);
    assert.deepEqual(await api.getQueue('s1'), ['third']);

    const stopRes = await api.stopSession('s1');
    assert.equal(stopRes.stopped, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await api.getQueue('s1'), []);

    await api.closeSession('s1');
    assert.equal(getSession(db, 's1').status, 'closed');
    const claimCount = db.prepare("SELECT COUNT(*) AS n FROM claims WHERE session_id = 's1'").get().n;
    assert.equal(claimCount, 0);

    await assert.rejects(() => api.sendMessage('missing', 'hi'), RelieApiError);
    await assert.rejects(() => api.sendMessage('s1', ''), RelieApiError);
    await assert.rejects(() => api.removeQueueItem('s1', -1), RelieApiError);
  });

  it('setSessionGoal, updateGoal, and reopenGoal update DB state and enforce transitions', async () => {
    const db = createFixture();
    const api = createStandaloneApi({ db, runner: makeFakeRunner() });

    createSessionDb(db, { id: 's1', title: 'Chat', engine: 'claude' });
    const g1 = addGoal(db, { project: 'Relie', title: 'Initial title' });

    await api.setSessionGoal('s1', g1);
    assert.equal(getSession(db, 's1').goalId, g1);
    await api.setSessionGoal('s1', null);
    assert.equal(getSession(db, 's1').goalId, null);

    await api.updateGoal(g1, { title: 'Updated title', autopilot: true, status: 'blocked', reason: 'waiting' });
    let goal = getGoal(db, g1);
    assert.equal(goal.title, 'Updated title');
    assert.equal(goal.autopilot, true);
    assert.equal(goal.status, 'blocked');

    await api.updateGoal(g1, { status: 'done' });
    assert.equal(getGoal(db, g1).status, 'done');

    await api.reopenGoal(g1, 'regression found');
    goal = getGoal(db, g1);
    assert.equal(goal.status, 'reopened');
    assert.equal(goal.reopenCount, 1);

    await assert.rejects(() => api.setSessionGoal('s1', 9999), RelieApiError);
    await assert.rejects(() => api.updateGoal(g1, { status: 'invalid-status' }), RelieApiError);
  });

  it('dismissParked and promoteProposal update board and create goals', async () => {
    const db = createFixture();
    const api = createStandaloneApi({ db, runner: makeFakeRunner() });

    createSessionDb(db, { id: 's1', title: 'Chat', engine: 'claude', project: 'Engineering' });
    addParked(db, { project: 'Engineering', session: 's1', text: 'Park me' });
    const parkedId = listParked(db)[0].id;

    await api.dismissParked(parkedId);
    assert.equal(listParked(db).length, 0);
    await assert.rejects(() => api.dismissParked(parkedId), RelieApiError);

    db.prepare(
      "INSERT INTO proposals (session_id, text, created_at, kind) VALUES ('s1', 'Extract standalone API', '2026-01-01T00:00:00Z', 'step')",
    ).run();
    const propId = listProposals(db)[0].id;

    const promoted = await api.promoteProposal(propId, { doneWhen: 'tests pass', nonGoals: 'http' });
    const goal = getGoal(db, promoted.goalId);
    assert.equal(goal.title, 'Extract standalone API');
    assert.equal(goal.doneWhen, 'tests pass');
    assert.equal(goal.nonGoals, 'http');
    assert.equal(goal.project, 'Engineering');
    assert.equal(listProposals(db).length, 0);

    await assert.rejects(() => api.promoteProposal(propId), RelieApiError);
  });

  it('listApprovals, limits, models, links, skills, and plugins return expected shapes', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-standalone-'));
    try {
      mkdirSync(join(ws, '.claude', 'skills', 'code-review'), { recursive: true });
      writeFileSync(
        join(ws, '.claude', 'skills', 'code-review', 'SKILL.md'),
        '---\nname: code-review\ndescription: Review diffs carefully.\n---\n',
      );
      mkdirSync(join(ws, 'plugins', 'brief', 'skills', 'brief'), { recursive: true });
      writeFileSync(
        join(ws, 'plugins', 'brief', 'skills', 'brief', 'SKILL.md'),
        '---\nname: brief\ndescription: Project brief.\n---\n',
      );

      db.prepare("INSERT INTO links (name, path, created_at) VALUES ('relie-core', 'C:/repos/relie-core', '2026-01-01T00:00:00Z')").run();
      db.prepare(
        "INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at) VALUES ('claude', 'default', '5h', 0.85, 'ok', 1700000000, '[]', 1700000000)",
      ).run();

      const api = createStandaloneApi({ db, workspace: ws, runner: makeFakeRunner() });

      assert.deepEqual(await api.listApprovals(), []);
      const models = await api.models();
      assert.ok(Array.isArray(models.claude) && models.claude.length > 0);
      assert.ok(Array.isArray(models.agy));

      assert.deepEqual(await api.links(), [{ name: 'relie-core', path: 'C:/repos/relie-core' }]);
      assert.deepEqual(await api.plugins(), [{ name: 'brief', mention: '@brief', enabled: true }]);
      assert.deepEqual(await api.skills(), [
        { name: 'brief', description: 'Project brief.' },
        { name: 'code-review', description: 'Review diffs carefully.' },
      ]);

      const lim = await api.limits();
      assert.equal(lim.claude.remaining, 0.85);
      assert.equal(lim.claude.status, 'ok');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('getActivity reads sidecar activity JSON for an existing session', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-standalone-act-'));
    try {
      createSessionDb(db, { id: 's-act', title: 'Activity test', engine: 'claude' });
      const api = createStandaloneApi({ db, workspace: ws, runner: makeFakeRunner() });

      assert.equal(await api.getActivity('s-act'), null);

      const activity = {
        activeStep: 'Running npm test',
        bullets: ['Editing cockpit.mjs', 'Running npm test'],
        filesChanged: ['src/app/cockpit.mjs'],
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
      writeActivity(ws, 's-act', activity);
      assert.deepEqual(await api.getActivity('s-act'), activity);

      clearActivity(ws, 's-act');
      assert.equal(await api.getActivity('s-act'), null);

      await assert.rejects(() => api.getActivity('missing'), RelieApiError);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('connectApi', () => {
  const freePort = () =>
    new Promise((resolve) => {
      const srv = createServer();
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
      });
    });

  it('falls back to standalone when secrets/api.json is stale (Relie closed)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-connect-stale-'));
    try {
      mkdirSync(join(dir, 'secrets'));
      writeFileSync(join(dir, 'secrets', 'api.json'), JSON.stringify({ port: await freePort(), token: 't' }));
      const api = await connectApi({ db: createFixture(), workspace: dir });
      assert.equal(api.isStandalone, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the HTTP API when Relie is listening on the published port', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-connect-live-'));
    const srv = createServer((s) => s.end());
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      mkdirSync(join(dir, 'secrets'));
      writeFileSync(join(dir, 'secrets', 'api.json'), JSON.stringify({ port: srv.address().port, token: 't' }));
      const api = await connectApi({ db: createFixture(), workspace: dir });
      assert.notEqual(api.isStandalone, true);
      assert.equal(await isPortOpen(srv.address().port), true);
    } finally {
      await new Promise((r) => srv.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
