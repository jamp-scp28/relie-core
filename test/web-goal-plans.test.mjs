import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import { listBatchPlans } from '../src/app/batch-draft.mjs';
import { RelieApiError } from '../src/infra/api.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession as createSessionDb, getSession } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createGoalRoutes, loadGoalDetail } from '../web/server/goal-routes.mjs';
import { runWeb } from '../web/server/index.mjs';
import { loadTree } from '../web/server/tree.mjs';

const PLAN_REPLY = `### Expected Result
- Ship the goal plans API end to end.

| Wave | Task | Owned Files | Expected Outcome | Verification |
| :--- | :--- | :--- | :--- | :--- |
| Wave 1 | Expose plans in goal detail | \`web/server/goal-routes.mjs\` | Detail returns plans list | \`node --test\` |
| Wave 2 | Launch plans via HTTP | \`web/server/index.mjs\` | Route starts batch | \`node --test\` |`;

function seedGoalWithPlan(db, { sessionId = 'sess-plan', auto = false } = {}) {
  const goalId = addGoal(db, { title: 'Ship goal plans', project: 'relie-core' });
  createSessionDb(db, { id: sessionId, title: 'Plan session', engine: 'claude', project: 'relie-core', goalId });
  addTurn(db, { session: sessionId, role: 'user', text: auto ? '/batch-plan --auto ship plans' : '/batch-plan ship plans' });
  addTurn(db, { session: sessionId, role: 'assistant', text: PLAN_REPLY });
  saveTurnProposals(db, {
    sessionId,
    steps: [
      '[Wave 1] Expose plans in goal detail',
      '[Wave 2] Launch plans via HTTP',
    ],
  });
  return goalId;
}

function makeFakeRunner() {
  const sent = [];
  return {
    sent,
    send: async (id, prompt, opts = {}) => {
      sent.push({ id, prompt, opts });
      return { status: 'idle' };
    },
    stop: () => true,
  };
}

function makeMockRes() {
  const res = {
    status: null,
    headers: null,
    raw: '',
    json: null,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
    },
    end(payload) {
      res.raw = payload ? String(payload) : '';
      res.json = res.raw ? JSON.parse(res.raw) : null;
    },
  };
  return res;
}

describe('web/server/goal-routes plans and launch', () => {
  it('loadGoalDetail includes plans matching listBatchPlans(db, { goalId }) and keeps batchPlans count', () => {
    const db = createFixture();
    try {
      const emptyGoalId = addGoal(db, { title: 'Empty goal', project: 'relie-core' });
      const emptyDetail = loadGoalDetail(db, emptyGoalId);
      assert.deepEqual(emptyDetail.plans, []);
      assert.equal(emptyDetail.batchPlans, 0);

      const goalId = seedGoalWithPlan(db, { sessionId: 'sess-p1', auto: true });
      const detail = loadGoalDetail(db, goalId);
      const expectedPlans = listBatchPlans(db, { goalId });
      assert.deepEqual(detail.plans, expectedPlans);
      assert.equal(detail.batchPlans, expectedPlans.length);
      assert.equal(detail.batchPlans, 1);
      assert.equal(detail.plans[0].sessionId, 'sess-p1');
      assert.equal(detail.plans[0].autonomy, 'auto');
    } finally {
      db.close();
    }
  });

  it('POST /api/goals/:id/plans/:sessionId/launch builds request via batchLaunchRequest and calls api.startBatch through runWeb', async () => {
    const db = createFixture();
    let web;
    try {
      const goalId = seedGoalWithPlan(db, { sessionId: 'sess/plan-1', auto: true });
      const launched = [];
      const api = {
        listApprovals: async () => [],
        getActivity: async () => null,
        startBatch: async (req) => {
          launched.push(req);
          return { id: 42, batch: { id: 42, title: req.title, tasks: req.tasks } };
        },
      };

      web = await runWeb({ db, workspace: null, api, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const headers = { 'x-relie-token': 'tok', 'content-type': 'application/json' };

      const detailRes = await fetch(`${web.url}/api/goals/${goalId}/detail`, { headers });
      assert.equal(detailRes.status, 200);
      const detail = await detailRes.json();
      assert.equal(detail.batchPlans, 1);
      assert.equal(detail.plans.length, 1);
      assert.equal(detail.plans[0].sessionId, 'sess/plan-1');

      const launchRes = await fetch(
        `${web.url}/api/goals/${goalId}/plans/${encodeURIComponent('sess/plan-1')}/launch`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ engine: 'agy', model: 'gemini-pro', finish: 'pr', concurrency: 2 }),
        },
      );
      assert.equal(launchRes.status, 200);
      const launchJson = await launchRes.json();
      assert.equal(launchJson.id, 42);
      assert.equal(launched.length, 1);

      const req = launched[0];
      assert.equal(req.goalId, goalId);
      assert.equal(req.sourceSessionId, 'sess/plan-1');
      assert.equal(req.autonomy, 'auto');
      assert.equal(req.finish, 'pr');
      assert.equal(req.maxConcurrency, 2);
      assert.equal(req.expectedResult, '- Ship the goal plans API end to end.');
      assert.equal(req.proposalIdsToConsume.length, 2);
      assert.equal(req.tasks.length, 2);
      assert.deepEqual(
        req.tasks.map((t) => ({ wave: t.wave, engine: t.engine, model: t.model, ownedFiles: t.ownedFiles })),
        [
          { wave: 1, engine: 'agy', model: 'gemini-pro', ownedFiles: ['web/server/goal-routes.mjs'] },
          { wave: 2, engine: 'agy', model: 'gemini-pro', ownedFiles: ['web/server/index.mjs'] },
        ],
      );
    } finally {
      await web?.close();
      db.close();
    }
  });

  it('POST /api/goals/:id/plans/:sessionId/launch returns 404/400/error statuses appropriately', async () => {
    const db = createFixture();
    try {
      const goalId = seedGoalWithPlan(db, { sessionId: 'sess-err' });
      const handle = createGoalRoutes({
        db,
        api: {
          startBatch: async () => {
            throw new RelieApiError('Batch runner busy', 409);
          },
        },
        pinsFile: null,
        seenFile: null,
      });

      // Missing goal -> 404
      const resMissingGoal = makeMockRes();
      await handle({
        method: 'POST',
        pathname: '/api/goals/99999/plans/sess-err/launch',
        body: {},
        res: resMissingGoal,
      });
      assert.equal(resMissingGoal.status, 404);

      // Missing plan -> 404
      const resMissingPlan = makeMockRes();
      await handle({
        method: 'POST',
        pathname: `/api/goals/${goalId}/plans/no-such-session/launch`,
        body: {},
        res: resMissingPlan,
      });
      assert.equal(resMissingPlan.status, 404);

      // Malformed session ID -> 400
      const resBadUri = makeMockRes();
      await handle({
        method: 'POST',
        pathname: `/api/goals/${goalId}/plans/%ZZ/launch`,
        body: {},
        res: resBadUri,
      });
      assert.equal(resBadUri.status, 400);

      // All tasks skipped -> 400
      const proposalIds = listBatchPlans(db, { goalId, sessionId: 'sess-err' })[0].tasks.map((t) => t.proposalId);
      const resNoTasks = makeMockRes();
      await handle({
        method: 'POST',
        pathname: `/api/goals/${goalId}/plans/sess-err/launch`,
        body: { skipProposalIds: proposalIds },
        res: resNoTasks,
      });
      assert.equal(resNoTasks.status, 400);

      // RelieApiError propagated with status
      const resApiErr = makeMockRes();
      await handle({
        method: 'POST',
        pathname: `/api/goals/${goalId}/plans/sess-err/launch`,
        body: {},
        res: resApiErr,
      });
      assert.equal(resApiErr.status, 409);
      assert.equal(resApiErr.json.error, 'Batch runner busy');

      // Missing api.startBatch -> 503
      const handleNoApi = createGoalRoutes({ db, pinsFile: null, seenFile: null });
      const resNoApi = makeMockRes();
      await handleNoApi({
        method: 'POST',
        pathname: `/api/goals/${goalId}/plans/sess-err/launch`,
        body: {},
        res: resNoApi,
      });
      assert.equal(resNoApi.status, 503);
    } finally {
      db.close();
    }
  });
});

describe('startGoalSession optional parentId', () => {
  it('stores parent_id when parentId is passed, inherits parent dirs, and attaches in loadTree', async () => {
    const db = createFixture();
    let web;
    try {
      const runner = makeFakeRunner();
      const api = createStandaloneApi({ db, runner });
      const goalId = addGoal(db, { project: 'Relie', title: 'Parented goal' });

      const trunk = await api.startForGoal(goalId, { prompt: 'Start trunk work' });
      assert.equal(getSession(db, trunk.id).parentId, null);
      db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(JSON.stringify(['/tmp/parent-dir']), trunk.id);

      const side = await api.startForGoal(goalId, { prompt: 'Side question', parentId: trunk.id });
      const sideSession = getSession(db, side.id);
      assert.equal(sideSession.parentId, trunk.id);
      assert.deepEqual(sideSession.dirs, ['/tmp/parent-dir']);
      assert.deepEqual(runner.sent[1].opts.dirs, ['/tmp/parent-dir']);

      const tree = loadTree(db, trunk.id);
      assert.equal(tree.trunk.id, trunk.id);
      assert.equal(tree.branches.length, 1);
      assert.equal(tree.branches[0].id, side.id);
      assert.equal(tree.branches[0].kind, 'session');

      // Also works end-to-end via POST /api/goals/:id/start
      web = await runWeb({ db, workspace: null, api, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const res = await fetch(`${web.url}/api/goals/${goalId}/start`, {
        method: 'POST',
        headers: { 'x-relie-token': 'tok', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'HTTP side session', parentId: trunk.id }),
      });
      assert.equal(res.status, 200);
      const created = await res.json();
      assert.equal(getSession(db, created.id).parentId, trunk.id);
    } finally {
      await web?.close();
      db.close();
    }
  });
});
