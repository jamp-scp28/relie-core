import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { createApi, isPortOpen, RelieApiError } from '../src/infra/api.mjs';
import { clearActivity, readActivity, writeActivity } from '../src/infra/activity.mjs';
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

  it('persists and dispatches effort for chats and goal sessions', async () => {
    const db = createFixture();
    try {
      const runner = makeFakeRunner();
      const api = createStandaloneApi({ db, runner });
      const chat = await api.createSession({ prompt: 'hello', engine: 'codex', effort: 'xhigh' });
      assert.equal(getSession(db, chat.id).effort, 'xhigh');
      assert.equal(runner.sent[0].opts.reasoningEffort, 'xhigh');
      const goalId = addGoal(db, { title: 'Build runner' });
      const started = await api.startForGoal(goalId, { engine: 'claude', effort: 'high' });
      assert.equal(getSession(db, started.id).effort, 'high');
      assert.equal(runner.sent[1].opts.effort, 'high');
      await assert.rejects(api.startForGoal(goalId, { engine: 'codex', effort: 'max' }), RelieApiError);
    } finally {
      db.close();
    }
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
    assert.equal(runner.sent[0].opts.model, 'sonnet');
    assert.deepEqual(runner.sent[0].opts.dirs, []);
    assert.match(runner.sent[0].opts.note, /Project context: This task is assigned to project "Relie"\./);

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
      mkdirSync(join(ws, 'learned-skills', 'fix-tests'), { recursive: true });
      writeFileSync(
        join(ws, 'learned-skills', 'fix-tests', 'SKILL.md'),
        '---\nname: fix-tests\ndescription: Learned test-fixing workflow.\n---\n',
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
        { name: 'fix-tests', description: 'Learned test-fixing workflow.' },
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

  it('backgroundAgents delegates to activeRunner.backgroundAgents?.(id) ?? 0', () => {
    const db = createFixture();
    try {
      const runnerWithBg = {
        ...makeFakeRunner(),
        backgroundAgents: (id) => (id === 's-bg' ? 3 : undefined),
      };
      const apiWithBg = createStandaloneApi({ db, runner: runnerWithBg });
      assert.equal(apiWithBg.backgroundAgents('s-bg'), 3);
      assert.equal(apiWithBg.backgroundAgents('s-other'), 0);

      const apiWithoutBg = createStandaloneApi({ db, runner: makeFakeRunner() });
      assert.equal(apiWithoutBg.backgroundAgents('s-bg'), 0);
    } finally {
      db.close();
    }
  });

  it('stopBackgroundAgents cancels live agents and scrubs the persisted sidecar', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-stopbg-'));
    try {
      createSessionDb(db, { id: 's-bg', title: 'BG', engine: 'claude' });
      writeActivity(ws, 's-bg', {
        activeStep: '',
        backgroundAgents: [{ id: 'child-1', title: 'Explore' }],
        updatedAt: '2026-12-01T00:00:00.000Z',
      });

      const stops = [];
      const api = createStandaloneApi({
        db,
        workspace: ws,
        runner: {
          ...makeFakeRunner(),
          stopBackgroundAgents: (id) => {
            stops.push(id);
            return { cancelled: 1, cleared: 1 };
          },
        },
      });

      const res = await api.stopBackgroundAgents('s-bg');
      assert.deepEqual(res, { ok: true, cancelled: 1, cleared: 1, scrubbed: true });
      assert.deepEqual(stops, ['s-bg']);
      assert.equal(readActivity(ws, 's-bg').backgroundAgents, undefined);

      // Without an in-memory runner method, still scrubs the persisted count.
      writeActivity(ws, 's-bg', { backgroundAgents: [{ id: 'child-2' }] });
      const apiNoRunner = createStandaloneApi({ db, workspace: ws, runner: makeFakeRunner() });
      const resNoRunner = await apiNoRunner.stopBackgroundAgents('s-bg');
      assert.deepEqual(resNoRunner, { ok: true, cancelled: 0, cleared: 0, scrubbed: true });
      assert.equal(readActivity(ws, 's-bg'), null, 'sidecar removed when backgroundAgents was its only field');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('approveProposal and dismissProposal take steps and dispatch on goal or session', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    const api = createStandaloneApi({ db, runner });

    const goalId = addGoal(db, { project: 'Engineering', title: 'Wire batch APIs' });
    createSessionDb(db, { id: 's-prop', title: 'Planner', engine: 'claude', project: 'Engineering', goalId });

    const p1 = Number(
      db
        .prepare(
          "INSERT INTO proposals (session_id, goal_id, text, created_at, kind) VALUES ('s-prop', ?, 'Add standalone tests', '2026-12-01T00:00:00Z', 'step')",
        )
        .run(goalId).lastInsertRowid,
    );
    const p2 = Number(
      db
        .prepare(
          "INSERT INTO proposals (session_id, goal_id, text, created_at, kind) VALUES ('s-prop', ?, 'Dismissed step', '2026-12-01T00:01:00Z', 'step')",
        )
        .run(goalId).lastInsertRowid,
    );
    const p3 = Number(
      db
        .prepare(
          "INSERT INTO proposals (session_id, goal_id, text, created_at, kind) VALUES ('s-prop', NULL, 'Standalone step without goal', '2026-12-01T00:02:00Z', 'step')",
        )
        .run().lastInsertRowid,
    );

    const approved = await api.approveProposal(p1, { details: 'Verify edge cases', engine: 'agy' });
    assert.equal(approved.ok, true);
    assert.ok(approved.id.startsWith('sess-'));
    assert.equal(approved.project, 'Engineering');
    const sApproved = getSession(db, approved.id);
    assert.equal(sApproved.goalId, goalId);
    assert.equal(sApproved.engine, 'agy');
    assert.equal(getGoal(db, goalId).status, 'working');
    assert.equal(runner.sent[0].id, approved.id);
    assert.equal(runner.sent[0].prompt, 'Add standalone tests\n\nVerify edge cases');

    const dismissed = await api.dismissProposal(p2);
    assert.deepEqual(dismissed, { ok: true });

    const approvedNoGoal = await api.approveProposal(p3);
    assert.equal(approvedNoGoal.ok, true);
    assert.equal(getSession(db, approvedNoGoal.id).goalId, null);
    assert.equal(runner.sent[1].prompt, 'Standalone step without goal');

    assert.equal(listProposals(db).length, 0);
    await assert.rejects(() => api.dismissProposal(p2), RelieApiError);
    await assert.rejects(() => api.approveProposal(99999), RelieApiError);
  });

  it('batch read methods query SQLite and batch mutations throw RelieApiError', async () => {
    const db = createFixture();
    const api = createStandaloneApi({ db, runner: makeFakeRunner() });

    const g1 = addGoal(db, { project: 'Engineering', title: 'Batch goal' });
    const b1 = Number(
      db
        .prepare(
          `INSERT INTO batches (
             goal_id, source_session_id, title, project, repo_root, base_branch,
             integration_branch, integration_worktree, status, max_concurrency,
             preflight_json, risk_tier, created_at, updated_at
           ) VALUES (?, 's1', 'Wave 2', 'Engineering', 'C:/repo', 'main', 'relie/b1', 'C:/wt/b1', 'completed', 3, '{"score":2}', 'low', '2026-12-01T00:00:00Z', '2026-12-01T00:05:00Z')`,
        )
        .run(g1).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO batch_tasks (
         batch_id, ord, wave, title, prompt, extra_context, status,
         worktree_path, branch_name, owned_files, expected_outcome, created_at, updated_at
       ) VALUES (?, 0, 1, 'Task A', 'Do A', '', 'done', 'C:/wt/t1', 'relie/b1-t1', '["a.mjs"]', 'A passes', '2026-12-01T00:00:00Z', '2026-12-01T00:05:00Z')`,
    ).run(b1);
    db.prepare(
      `INSERT INTO batch_reviews (
         batch_id, round, profile, session_id, status, verdict, summary, result_json, created_at, updated_at
       ) VALUES (?, 1, 'default', 's-rev', 'completed', 'pass', 'Looks good', '{"issues":[]}', '2026-12-01T00:06:00Z', '2026-12-01T00:07:00Z')`,
    ).run(b1);

    const batches = await api.listBatches(g1);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].id, b1);
    assert.equal(batches[0].tasks.length, 1);
    assert.equal(batches[0].reviews.length, 1);
    assert.deepEqual(await api.listBatches(99999), []);

    const fetched = await api.getBatch(b1);
    assert.equal(fetched.title, 'Wave 2');
    assert.equal(await api.getBatch(99999), null);

    const reviews = await api.listReviews(b1);
    assert.equal(reviews.batchId, b1);
    assert.equal(reviews.status, 'completed');
    assert.equal(reviews.riskTier, 'low');
    assert.deepEqual(reviews.preflight, { score: 2 });
    assert.equal(reviews.reviews.length, 1);
    assert.equal(reviews.reviews[0].verdict, 'pass');
    await assert.rejects(() => api.listReviews(99999), (err) => err instanceof RelieApiError && err.status === 404);

    assert.ok((await api.reviewProfiles()).length > 0);
  });

  it('supports standalone batch start, wave execution, resolve, cancel, merge, review, and fixWave without desktop app', async () => {
    const db = createFixture();
    const sent = [];
    const stopped = [];
    let failFirst = true;
    const runner = {
      send: async (sessionId, prompt, opts) => {
        sent.push({ sessionId, prompt, opts });
        if (failFirst && prompt.includes('Task 1')) {
          failFirst = false;
          db.prepare("INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, 'assistant', 'boom', '2026-12-01T00:00:00Z')").run(sessionId);
          return { status: 'error', code: 1, cliId: null, stopped: false };
        }
        const reply = /review/i.test(prompt) ? 'RESULT: APPROVE' : 'ok';
        db.prepare("INSERT INTO turns (session_id, role, text, created_at) VALUES (?1, 'assistant', ?2, '2026-12-01T00:00:00Z')").run(sessionId, reply);
        return { status: 'idle', code: 0, cliId: 'c1', stopped: false };
      },
      stop: (sessionId) => {
        stopped.push(sessionId);
        return true;
      },
      getQueue: () => [],
      removeQueueItem: () => [],
    };
    const api = createStandaloneApi({ db, runner });

    const g1 = addGoal(db, { project: 'Engineering', title: 'Batch goal' });
    createSessionDb(db, { id: 's-src', title: 'Planner', engine: 'agy', project: 'Engineering', goalId: g1 });
    const propId = Number(
      db.prepare("INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('s-src', '[Wave 1] Task 1', '2026-12-01T00:00:00Z', ?, 'step')").run(g1).lastInsertRowid,
    );

    const started = await api.startBatch({
      goalId: g1,
      sourceSessionId: 's-src',
      title: 'Standalone batch',
      maxConcurrency: 2,
      proposalIdsToConsume: [propId],
      tasks: [
        { proposalId: propId, title: 'Task 1', prompt: 'Do Task 1', wave: 1, engine: 'agy', model: 'gemini-4-hydrogen-medium' },
        { title: 'Task 2', prompt: 'Do Task 2', wave: 2, engine: 'agy', model: 'gemini-4-hydrogen-medium' },
      ],
    });
    assert.ok(started.id > 0);
    assert.equal(db.prepare('SELECT 1 FROM proposals WHERE id = ?').get(propId), undefined);

    // Wait for async wave 1 to settle (Task 1 fails -> batch becomes blocked, Wave 2 not yet started).
    await new Promise((r) => setTimeout(r, 20));
    const blocked = await api.getBatch(started.id);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.tasks[0].status, 'failed');
    assert.equal(blocked.tasks[1].status, 'queued');

    // Resolve launches a resolver agent session; once it reports back the failed task is
    // marked done and Wave 2 advances to completion.
    const sentBefore = sent.length;
    const resolved = await api.resolveBatch(started.id);
    assert.equal(resolved.ok, true);
    assert.ok(resolved.resolverTask.title.startsWith('[Resolve & Unblock]'));
    assert.ok(resolved.sessionId, 'resolver gets its own session');
    assert.match(sent[sentBefore].prompt, /Audit and resolve the failures\/conflicts in Parallel Batch/);
    assert.match(sent[sentBefore].prompt, /\(failed\) Task 1 \| error: boom/);
    await new Promise((r) => setTimeout(r, 20));
    const completed = await api.getBatch(started.id);
    assert.equal(completed.status, 'completed');
    assert.deepEqual(completed.tasks.map((t) => t.status), ['done', 'done', 'done']);
    assert.equal(sent.filter((s) => s.prompt.includes('Do Task 1')).length, 1, 'failed task is not blindly re-run');

    // Nothing left to resolve -> clear error instead of a silent no-op.
    await assert.rejects(() => api.resolveBatch(started.id), /No failed or conflicted tasks/);

    const rev = await api.startReview(started.id);
    assert.equal(rev.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    const reviews = await api.listReviews(started.id);
    assert.equal(reviews.reviews.length, 1);
    assert.equal(reviews.reviews[0].verdict, 'pass');

    await api.fixWave(started.id);
    await new Promise((r) => setTimeout(r, 20));
    const afterFix = await api.getBatch(started.id);
    assert.equal(afterFix.tasks.length, 4);
    const fixTask = afterFix.tasks.find((t) => t.title === 'Fix review findings');
    assert.equal(fixTask.wave, 3);
    assert.equal(fixTask.status, 'done');

    await api.mergeBatch(started.id);
    assert.equal((await api.getBatch(started.id)).status, 'merged');

    const cancelled = await api.cancelBatch(started.id);
    assert.equal(cancelled.batch.status, 'cancelled');
    assert.ok((await api.reviewProfiles()).length > 0);
  });

  it('wires default activeRunner into batchRunner when runner is omitted', async () => {
    const db = createFixture();
    const api = createStandaloneApi({ db });
    await assert.rejects(
      () => api.startBatch({ tasks: [] }),
      (err) => err instanceof RelieApiError && err.status === 400,
    );
    // Calling startBatch with a real task without a runner passed should not throw null.send.
    const started = await api.startBatch({
      title: 'Default runner batch',
      tasks: [{ title: 'T1', prompt: 'Hi', wave: 1, engine: 'claude' }],
    });
    assert.ok(started.id > 0);
    await api.cancelBatch(started.id);
  });

  it('wires onPermissionRequest to approvals-store, supports listApprovals/answerApproval, always, timeout, and stop/close', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-standalone-approvals-'));
    try {
      let capturedOnPermissionRequest = null;
      const fakeCreatedRunner = makeFakeRunner();
      const api = createStandaloneApi({
        db,
        workspace: ws,
        env: { RELIE_APPROVAL_TIMEOUT_MS: '120' },
        createRunnerImpl: (opts) => {
          capturedOnPermissionRequest = opts.onPermissionRequest;
          return fakeCreatedRunner;
        },
      });

      assert.equal(typeof capturedOnPermissionRequest, 'function');

      // Unknown approval id -> 404
      await assert.rejects(
        () => api.answerApproval('missing-approval', { allow: true }),
        (err) => err instanceof RelieApiError && err.status === 404,
      );

      // 1) Allow with always -> replies with permission_suggestions as updatedPermissions
      createSessionDb(db, { id: 's-app-1', title: 'Approval 1', engine: 'claude' });
      const suggestions = [{ type: 'toolAlwaysAllow', tool: 'Bash' }];
      const reqPromise1 = capturedOnPermissionRequest({
        sessionId: 's-app-1',
        requestId: 'req-always',
        toolName: 'Bash',
        input: { command: 'npm test' },
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'npm test' },
          permission_suggestions: suggestions,
        },
      });

      const pending1 = await api.listApprovals();
      assert.equal(pending1.length, 1);
      assert.equal(pending1[0].id, 'req-always');
      assert.equal(pending1[0].sessionId, 's-app-1');
      assert.equal(pending1[0].tool, 'Bash');
      assert.equal(pending1[0].summary, 'npm test');
      assert.deepEqual(pending1[0].suggestions, suggestions);

      const waitingActivity = await api.getActivity('s-app-1');
      assert.equal(waitingActivity?.activeStep, 'Waiting for approval: npm test');
      assert.equal(waitingActivity?.waiting, 'Waiting for approval: npm test');

      await api.answerApproval('req-always', { allow: true, always: true });
      assert.deepEqual(await api.listApprovals(), []);
      const decision1 = await reqPromise1;
      assert.deepEqual(decision1, {
        behavior: 'allow',
        updatedInput: { command: 'npm test' },
        updatedPermissions: suggestions,
      });
      assert.equal(await api.getActivity('s-app-1'), null);

      // 1b) Preserves prior activity bullets/files while waiting and restores prior activity on answer
      writeActivity(ws, 's-app-1', {
        activeStep: 'Running tests',
        bullets: ['Reading src/a.mjs', 'Running tests'],
        filesChanged: ['src/a.mjs'],
      });
      const reqPromisePrior = capturedOnPermissionRequest({
        sessionId: 's-app-1',
        requestId: 'req-prior',
        toolName: 'Edit',
        input: { file_path: 'src/a.mjs' },
        request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'src/a.mjs' } },
      });
      const waitingPrior = await api.getActivity('s-app-1');
      assert.equal(waitingPrior?.activeStep, 'Waiting for approval: src/a.mjs');
      assert.equal(waitingPrior?.waiting, 'Waiting for approval: src/a.mjs');
      assert.deepEqual(waitingPrior?.bullets, ['Reading src/a.mjs', 'Running tests']);
      assert.deepEqual(waitingPrior?.filesChanged, ['src/a.mjs']);
      await api.answerApproval('req-prior', { allow: true });
      await reqPromisePrior;
      const restored = await api.getActivity('s-app-1');
      assert.equal(restored?.activeStep, 'Running tests');
      assert.equal(restored?.waiting, undefined);
      clearActivity(ws, 's-app-1');

      // 2) Timeout -> denies after RELIE_APPROVAL_TIMEOUT_MS and clears pending
      const decision2 = await capturedOnPermissionRequest({
        sessionId: 's-app-1',
        requestId: 'req-timeout',
        toolName: 'Edit',
        input: { file_path: 'src/a.mjs' },
        request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'src/a.mjs' } },
      });
      assert.equal(decision2.behavior, 'deny');
      assert.deepEqual(await api.listApprovals(), []);

      // 3) stopSession denies in-flight request and clears session approvals
      const reqPromise3 = capturedOnPermissionRequest({
        sessionId: 's-app-1',
        requestId: 'req-stop',
        toolName: 'Bash',
        input: { command: 'ls' },
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
      });
      assert.equal((await api.listApprovals()).length, 1);
      await api.stopSession('s-app-1');
      const decision3 = await reqPromise3;
      assert.equal(decision3.behavior, 'deny');
      assert.deepEqual(await api.listApprovals(), []);

      // 4) closeSession denies in-flight request and clears session approvals
      const reqPromise4 = capturedOnPermissionRequest({
        sessionId: 's-app-1',
        requestId: 'req-close',
        toolName: 'Bash',
        input: { command: 'pwd' },
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pwd' } },
      });
      assert.equal((await api.listApprovals()).length, 1);
      await api.closeSession('s-app-1');
      const decision4 = await reqPromise4;
      assert.equal(decision4.behavior, 'deny');
      assert.deepEqual(await api.listApprovals(), []);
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

  it('resolves @mention, project-linked repo, and follow-up grants into sessions.dirs and turn note', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    db.prepare('INSERT INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(
      'relie-core',
      'C:\\repos\\relie-core',
      '2026-12-01T00:00:00Z',
    );
    db.prepare('INSERT INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(
      'lumigna',
      'C:\\repos\\Lumigna',
      '2026-12-01T00:00:00Z',
    );
    db.prepare('INSERT INTO project_items (kind, ref, project) VALUES (?1, ?2, ?3)').run(
      'link',
      'lumigna',
      'Engineering',
    );

    const api = createStandaloneApi({ db, runner });

    // @relie-core prompt without project
    const s1 = await api.createSession({ prompt: 'goal: @relie-core fixes' });
    assert.deepEqual(getSession(db, s1.id).dirs, ['C:\\repos\\relie-core']);
    assert.deepEqual(runner.sent[0].opts.dirs, ['C:\\repos\\relie-core']);
    assert.match(runner.sent[0].opts.note, /Approved project folders & repositories/);
    assert.match(runner.sent[0].opts.note, /"relie-core" \(path: C:\\repos\\relie-core\)/);

    // Project-linked repo via startForGoal
    const goalId = addGoal(db, { project: 'Engineering', title: 'Sync UI' });
    const s2 = await api.startForGoal(goalId);
    assert.deepEqual(getSession(db, s2.id).dirs, ['C:\\repos\\Lumigna']);
    assert.deepEqual(runner.sent[1].opts.dirs, ['C:\\repos\\Lumigna']);
    assert.match(runner.sent[1].opts.note, /"lumigna" \(path: C:\\repos\\Lumigna\)/);

    // Follow-up sendMessage merges newly @mentioned link with existing dirs
    await api.sendMessage(s2.id, 'Also check @relie-core');
    assert.deepEqual(getSession(db, s2.id).dirs, ['C:\\repos\\Lumigna', 'C:\\repos\\relie-core']);
    assert.deepEqual(runner.sent[2].opts.dirs, ['C:\\repos\\Lumigna', 'C:\\repos\\relie-core']);
    assert.match(runner.sent[2].opts.note, /"relie-core" \(path: C:\\repos\\relie-core\)/);
  });

  it('startForGoal passes goal metadata, focused brief, and prior session summary even without project', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    const ws = mkdtempSync(join(tmpdir(), 'relie-goal-ctx-'));

    try {
      const api = createStandaloneApi({ db, workspace: ws, runner });
      const goalId = addGoal(db, {
        project: null,
        title: 'Keep goal context across sessions',
        doneWhen: 'New sessions see done_when and prior output',
        nonGoals: 'Dumping full transcripts',
      });
      createSessionDb(db, { id: 's-prev', title: 'Initial attempt', engine: 'claude', project: null, goalId });
      db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(JSON.stringify(['C:\\repos\\relie-core']), 's-prev');
      db.prepare("INSERT INTO turns (session_id, role, text, created_at) VALUES ('s-prev', 'assistant', 'Found root cause in turn-note.mjs', '2026-01-01T00:00:00Z')").run();

      const started = await api.startForGoal(goalId, { prompt: 'Continue the fix' });
      const sent = runner.sent[0];
      assert.deepEqual(sent.opts.dirs, ['C:\\repos\\relie-core']);
      assert.match(sent.opts.note, /Goal context:\nGoal #\d+ \[working\]: Keep goal context across sessions/);
      assert.match(sent.opts.note, /Done when: New sessions see done_when and prior output/);
      assert.match(sent.opts.note, /Non-goals: Dumping full transcripts/);
      assert.match(sent.opts.note, /Recent sessions in this goal:\n- \[idle\] Initial attempt: Found root cause in turn-note\.mjs/);
      assert.match(sent.opts.note, /goal #\d+ \[working\]/);
      assert.equal(getSession(db, started.id).goalId, goalId);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('loads agy models from workspace models.json and allows patchSettings to set and clear agyModel', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    const ws = mkdtempSync(join(tmpdir(), 'relie-models-'));

    try {
      writeFileSync(
        join(ws, 'models.json'),
        JSON.stringify({
          claude: [{ id: 'sonnet', label: 'Sonnet' }],
          agy: [
            { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
            { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
          ],
        }),
      );
      const api = createStandaloneApi({ db, workspace: ws, runner });
      const models = await api.models();
      assert.deepEqual(models.agy, [
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
      ]);

      await api.patchSettings({ agyModel: 'gemini-4-neon-high' });
      await api.createSession({ prompt: 'Use saved agy model', engine: 'agy' });
      assert.equal(runner.sent[0].opts.model, 'gemini-4-neon-high');

      // Overriding back to Default (CLI) clears the saved default
      await api.patchSettings({ agyModel: '' });
      await api.createSession({ prompt: 'Use CLI default agy model', engine: 'agy' });
      assert.equal(runner.sent[1].opts.model, undefined);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('exposes listMemories, saveMemory, and deleteMemory with schema migration and validation', async () => {
    const db = createFixture();
    const api = createStandaloneApi({ db, runner: makeFakeRunner() });

    const globalMem = await api.saveMemory({ key: 'editor', content: 'Use ESM', kind: 'preference' });
    const projMem = await api.saveMemory({ key: 'test-cmd', content: 'node --test', project: 'Relie' });
    const repoMem = await api.saveMemory({ key: 'build', content: 'cargo check', project: 'Relie', repo: 'relie-core' });
    await api.saveMemory({ key: 'other-proj', content: 'hidden', project: 'Other' });
    await api.saveMemory({ key: 'other-repo', content: 'hidden', project: 'Relie', repo: 'lumigna' });

    const updated = await api.saveMemory({ key: 'editor', content: 'Use ES modules', kind: 'preference' });
    assert.equal(updated.id, globalMem.id);
    assert.equal(updated.content, 'Use ES modules');

    const visible = await api.listMemories({ project: 'Relie', repos: ['relie-core'] });
    assert.deepEqual(
      visible.map((m) => m.id),
      [repoMem.id, projMem.id, globalMem.id],
    );

    assert.deepEqual(await api.deleteMemory(repoMem.id), { ok: true });
    assert.deepEqual(await api.deleteMemory({ key: 'test-cmd', project: 'Relie' }), { ok: true });
    assert.deepEqual(
      (await api.listMemories({ project: 'Relie', repos: ['relie-core'] })).map((m) => m.key),
      ['editor'],
    );

    await assert.rejects(() => api.saveMemory({ key: '', content: 'x' }), (err) => err instanceof RelieApiError && err.status === 400);
    await assert.rejects(() => api.saveMemory({ key: 'k', content: '   ' }), (err) => err instanceof RelieApiError && err.status === 400);
    await assert.rejects(() => api.deleteMemory(999999), (err) => err instanceof RelieApiError && err.status === 404);
    await assert.rejects(() => api.deleteMemory(-1), (err) => err instanceof RelieApiError && err.status === 400);
  });

  it('prepareTurn syncs legacy memories into Brain by project and linked repo names/paths and omits legacy blocks/metrics', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    const turnNoteCalls = [];
    try {
    db.prepare('INSERT INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(
      'relie-core',
      'C:\\repos\\relie-core',
      '2026-12-01T00:00:00Z',
    );
    db.prepare('INSERT INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(
      'lumigna',
      'C:\\repos\\Lumigna',
      '2026-12-01T00:00:00Z',
    );
    db.prepare('INSERT INTO project_items (kind, ref, project) VALUES (?1, ?2, ?3)').run(
      'link',
      'lumigna',
      'Engineering',
    );

    // Seed a legacy v1 memory before ensureMemoriesSchema has run
    db.prepare(
      "INSERT INTO memories (key, content, kind, project, created_at, updated_at) VALUES ('proj-rule', 'Always add tests', 'memory', 'Engineering', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
    ).run();

    const api = createStandaloneApi({
      db,
      runner,
      buildTurnNoteImpl: (opts) => {
        turnNoteCalls.push(opts);
        return opts.brainBlock || '';
      },
    });

    // Save repo-scoped memories (one by link name, one by link path) and an unrelated memory
    await api.saveMemory({ key: 'core-note', content: 'Run node --test', repo: 'relie-core' });
    await api.saveMemory({ key: 'lumigna-path', content: 'Check Vite config', project: 'Engineering', repo: 'C:\\repos\\Lumigna' });
    await api.saveMemory({ key: 'unrelated', content: 'Should not appear', project: 'Marketing' });

    await api.createSession({
      prompt: 'Fix @relie-core bug and add tests',
      project: 'Engineering',
    });

    // ensureMemoriesSchema migrated the legacy memories table to include `repo`
    const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name);
    assert.ok(cols.includes('repo'));

    assert.equal(turnNoteCalls.length, 1);
    const { brainBlock, memoriesBlock, playbookBlock, project, linked } = turnNoteCalls[0];
    assert.equal(memoriesBlock, undefined);
    assert.equal(playbookBlock, undefined);
    assert.equal(project, 'Engineering');
    // Human chat sessions receive the optional v1 review rule (G4).
    assert.equal(turnNoteCalls[0].includeChatReview, true);
    assert.deepEqual(
      linked.map((l) => l.name),
      ['relie-core', 'lumigna'],
    );
    assert.match(brainBlock, /^## Playbook & Brain context/);
    assert.match(brainBlock, /core-note: Run node --test/);
    assert.match(brainBlock, /lumigna-path: Check Vite config/);
    assert.match(brainBlock, /proj-rule: Always add tests/);
    assert.doesNotMatch(brainBlock, /unrelated/);
    assert.equal(runner.sent[0].opts.note, brainBlock);
    const {id, prompt, opts} = runner.sent[0];
    const turnId = db.prepare("INSERT INTO turns(session_id,role,text,created_at) VALUES (?, 'user', ?, 'now')").run(id, prompt).lastInsertRowid;
    opts.onPromptDelivered({sessionId:id, turnId});

    const metricRow = db.prepare('SELECT by_source_json FROM brain_turn_metrics ORDER BY id DESC LIMIT 1').get();
    assert.ok(metricRow);
    const bySource = JSON.parse(metricRow.by_source_json);
    assert.equal(Object.hasOwn(bySource, 'memoriesLegacy'), false);
    assert.equal(Object.hasOwn(bySource, 'playbookLegacy'), false);
    } finally { db.close(); }
  });
});

describe('withStandaloneFallback (Relie Desktop is optional)', async () => {
  const { withStandaloneFallback } = await import('../src/infra/standalone-api.mjs');
  const { RelieApiError } = await import('../src/infra/api.mjs');

  it('redoes a call Desktop never received on the standalone engine, then stays there', async () => {
    const httpCalls = [];
    const http = {
      available: () => false,
      mergeBatch: async (id) => {
        httpCalls.push(id);
        throw new RelieApiError('Relie is not reachable on port 7777', 0, { unreachable: true });
      },
    };
    let made = 0;
    const local = { isStandalone: true, mergeBatch: async (id) => ({ ok: true, via: 'standalone', id }) };
    const api = withStandaloneFallback(http, () => {
      made += 1;
      return local;
    });
    assert.equal(api.available(), true);
    assert.deepEqual(await api.mergeBatch(51), { ok: true, via: 'standalone', id: 51 });
    assert.deepEqual(await api.mergeBatch(52), { ok: true, via: 'standalone', id: 52 });
    assert.deepEqual(httpCalls, [51]);
    assert.equal(made, 1);
    assert.equal(api.isStandalone, true);
  });

  it('passes through errors Desktop answered and timeouts (the action may have run)', async () => {
    const http = {
      mergeBatch: async () => {
        throw new RelieApiError('POST /batches/1/merge: conflict', 409);
      },
      cancelBatch: async () => {
        throw new RelieApiError('Relie did not answer POST /batches/1/cancel', 0, { unreachable: false });
      },
    };
    const api = withStandaloneFallback(http, () => {
      throw new Error('must not fall back');
    });
    await assert.rejects(api.mergeBatch(1), /conflict/);
    await assert.rejects(api.cancelBatch(1), /did not answer/);
  });
});

describe('standalone whenIdle', async () => {
  const { createStandaloneApi } = await import('../src/infra/standalone-api.mjs');
  const { createFixture } = await import('./fixtures/schema.mjs');

  it('waits until the runner has been idle for settleMs', async () => {
    const db = createFixture();
    let busy = true;
    const runner = { send: async () => {}, stop: () => false, getQueue: () => [], removeQueueItem: () => false, busy: () => busy };
    const api = createStandaloneApi({ db, workspace: null, runner });
    let done = false;
    const p = api.whenIdle({ pollMs: 10, settleMs: 40 }).then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(done, false);
    busy = false;
    await p;
    assert.equal(done, true);
  });
});
