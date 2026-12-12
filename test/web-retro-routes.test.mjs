import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getLoopTemplate,
  listLoopRevisions,
  updateLoopTemplate,
} from '../src/infra/db/loops.mjs';
import { addEntry, ensurePlaybookSchema, listEntries } from '../src/infra/db/playbook.mjs';
import { recordRetroAutoApply } from '../src/infra/db/retro-auto-applies.mjs';
import { saveRetroIssues } from '../src/infra/db/retro-issues.mjs';
import { createRetro, getRetro } from '../src/infra/db/retros.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createRetroRoutes } from '../web/server/retro-routes.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { runWeb } from '../web/server/index.mjs';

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

describe('web/server/retro-routes & web/server/routes retro/revision endpoints', () => {
  it('supports POST /api/retros, GET /api/retros/:id (idle collection), POST /api/retros/:id/apply, GET /api/loops/:id/revisions, and POST /api/loops/:id/restore via createRoutes', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-retro-routes-'));
    try {
      ensureLoopsSchema(db);
      ensurePlaybookSchema(db);

      const loop = createLoopTemplate(db, {
        name: 'release',
        description: 'Ship safely',
        steps: [
          { id: 'plan', prompt: 'Plan release' },
          { id: 'verify', prompt: 'Run tests' },
        ],
        doneWhen: 'CI green',
        hardStops: ['merge'],
      });
      const existingRule = addEntry(db, {
        loopId: loop.id,
        kind: 'rule',
        title: 'Old check',
        body: 'Run quick check',
      });
      const retireRule = addEntry(db, {
        loopId: loop.id,
        kind: 'pitfall',
        title: 'Stale warning',
        body: 'Obsolete flag',
      });
      const goalId = addGoal(db, { title: 'Ship v1', project: 'relie-core' });
      attachGoalLoop(db, { goalId, templateId: loop.id });

      let activityState = { activeStep: 'Analyzing goal history' };
      let createdSessionId = null;
      const api = {
        listApprovals: async () => [],
        getActivity: async (id) => (id === createdSessionId ? activityState : null),
        createSession: async ({ prompt, project }) => {
          createdSessionId = 'sess-retro-1';
          createSession(db, {
            id: createdSessionId,
            title: 'Retro session',
            engine: 'claude',
            project: project ?? 'relie-core',
          });
          setStatus(db, createdSessionId, 'running');
          addTurn(db, { session: createdSessionId, role: 'user', text: prompt });
          return { id: createdSessionId, project: project ?? 'relie-core' };
        },
      };

      const handle = createRoutes({ api, db, workspace });
      const callRoute = async (method, path, body) => {
        const res = makeMockRes();
        const handled = await handle(
          { method },
          res,
          new URL(`http://localhost${path}`),
          body,
        );
        assert.equal(handled, true);
        return { status: res.status, json: res.json };
      };

      // 1. POST /api/retros starts a running retro session
      const startRes = await callRoute('POST', '/api/retros', { loopId: loop.id, limit: 5 });
      assert.equal(startRes.status, 200);
      assert.equal(startRes.json.ok, true);
      assert.equal(startRes.json.retro.status, 'running');
      assert.equal(startRes.json.retro.loopId, loop.id);
      assert.equal(startRes.json.retro.sessionId, 'sess-retro-1');
      const retroId = startRes.json.retro.id;

      // 2. GET /api/retros/:id while session is still running -> idle: false, does not collect
      const runningPoll = await callRoute('GET', `/api/retros/${retroId}`);
      assert.equal(runningPoll.status, 200);
      assert.equal(runningPoll.json.idle, false);
      assert.equal(runningPoll.json.retro.status, 'running');

      // 3. Session finishes and becomes idle with a valid <loop-revision> block
      const revisionJson = JSON.stringify({
        summary: 'Add timeout to verify step and update playbook',
        steps: [
          { id: 'plan', prompt: 'Plan release' },
          { id: 'verify', prompt: 'Run tests with --test-timeout=300000' },
        ],
        doneWhen: 'CI green and tagged',
        hardStops: ['merge'],
        entries: {
          add: [
            {
              kind: 'rule',
              title: 'Cap test timeouts',
              content: 'Always pass --test-timeout=300000',
              reason: 'Prevent hung CI',
            },
          ],
          edit: [
            {
              id: existingRule.id,
              after: 'Run full node --test suite',
              reason: 'Quick check missed regressions',
            },
          ],
          retire: [
            {
              id: retireRule.id,
              reason: 'Flag removed in v2',
            },
          ],
        },
      });
      addTurn(db, {
        session: createdSessionId,
        role: 'assistant',
        text: `Here is the proposal:\n<loop-revision>\n${revisionJson}\n</loop-revision>`,
      });
      setStatus(db, createdSessionId, 'idle');
      activityState = null;

      // 4. GET /api/retros/:id collects when idle -> status: 'ready'
      const readyPoll = await callRoute('GET', `/api/retros/${retroId}`);
      assert.equal(readyPoll.status, 200);
      assert.equal(readyPoll.json.idle, true);
      assert.equal(readyPoll.json.retro.status, 'ready');
      assert.equal(readyPoll.json.loop.id, loop.id);
      assert.equal(readyPoll.json.proposal.doneWhen, 'CI green and tagged');
      assert.equal(readyPoll.json.playbook.length, 2);

      // 5. POST /api/retros/:id/apply applies selected changes and creates revision r2 with origin 'retro'
      const applyRes = await callRoute('POST', `/api/retros/${retroId}/apply`, {
        steps: [
          { id: 'plan', prompt: 'Plan release' },
          { id: 'verify', prompt: 'Run tests with --test-timeout=300000' },
        ],
        doneWhen: 'CI green and tagged',
        hardStops: ['merge'],
        add: [0],
        edit: [existingRule.id],
        retire: [retireRule.id],
      });
      assert.equal(applyRes.status, 200);
      assert.equal(applyRes.json.ok, true);
      assert.equal(applyRes.json.retro.status, 'applied');
      assert.equal(applyRes.json.loop.revision, 2);
      assert.equal(applyRes.json.loop.doneWhen, 'CI green and tagged');

      const entriesAfter = listEntries(db, { loopId: loop.id });
      assert.equal(entriesAfter.find((e) => e.id === retireRule.id).status, 'retired');
      assert.equal(entriesAfter.find((e) => e.id === existingRule.id).body, 'Run full node --test suite');
      assert.ok(entriesAfter.some((e) => e.title === 'Cap test timeouts' && e.status === 'active'));

      // 6. GET /api/loops/:id/revisions returns [r2, r1]
      const revsRes = await callRoute('GET', `/api/loops/${loop.id}/revisions`);
      assert.equal(revsRes.status, 200);
      assert.deepEqual(
        revsRes.json.revisions.map((r) => [r.revision, r.origin]),
        [
          [2, 'retro'],
          [1, 'initial'],
        ],
      );

      // 7. POST /api/loops/:id/restore restores r1 -> creates r3 with origin 'restore'
      const restoreRes = await callRoute('POST', `/api/loops/${loop.id}/restore`, { revision: 1 });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.json.ok, true);
      assert.equal(restoreRes.json.loop.revision, 3);
      assert.equal(restoreRes.json.loop.doneWhen, 'CI green');

      const revsAfterRestore = listLoopRevisions(db, loop.id);
      assert.deepEqual(
        revsAfterRestore.map((r) => [r.revision, r.origin]),
        [
          [3, 'restore'],
          [2, 'retro'],
          [1, 'initial'],
        ],
      );
      assert.equal(getLoopTemplate(db, loop.id).revision, 3);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('validates inputs and returns 400/404/409/503 appropriately on createRetroRoutes', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const loop = createLoopTemplate(db, { name: 'check', steps: ['lint'] });
      updateLoopTemplate(db, loop.id, { steps: ['lint', 'test'] });

      const handle = createRetroRoutes({
        db,
        api: {
          createSession: async () => ({ id: 's-err' }),
          getActivity: async () => null,
        },
      });
      const call = async (method, path, body) => {
        const res = makeMockRes();
        const handled = await handle({ method, pathname: path, body, res });
        assert.equal(handled, true);
        return { status: res.status, json: res.json };
      };

      assert.equal(await handle({ method: 'GET', pathname: '/api/other', res: makeMockRes() }), false);
      assert.equal((await call('POST', '/api/retros', { loopId: 999 })).status, 404);
      assert.equal((await call('POST', '/api/retros', { limit: -1 })).status, 400);
      assert.equal((await call('GET', '/api/retros/abc')).status, 400);
      assert.equal((await call('GET', '/api/retros/999')).status, 404);
      assert.equal((await call('POST', '/api/retros/999/apply', {})).status, 404);
      assert.equal((await call('GET', '/api/loops/999/revisions')).status, 404);
      assert.equal((await call('GET', '/api/loops/0/revisions')).status, 400);
      assert.equal((await call('POST', '/api/loops/1/restore', {})).status, 400);
      assert.equal((await call('POST', '/api/loops/1/restore', { revision: 99 })).status, 404);

      const noApi = createRetroRoutes({ db, api: null });
      const resNoApi = makeMockRes();
      await noApi({ method: 'POST', pathname: '/api/retros', body: { project: 'core' }, res: resNoApi });
      assert.equal(resNoApi.status, 503);
    } finally {
      db.close();
    }
  });

  it('exposes retro and revision endpoints end-to-end through runWeb', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-retro-e2e-'));
    let web;
    try {
      ensureLoopsSchema(db);
      const loop = createLoopTemplate(db, { name: 'deploy', steps: ['build', 'smoke'] });
      updateLoopTemplate(db, loop.id, { steps: ['build', 'test', 'smoke'], summary: 'Added test' });

      const api = {
        listApprovals: async () => [],
        getActivity: async () => null,
        createSession: async ({ project }) => {
          const sid = 'sess-e2e-retro';
          createSession(db, { id: sid, title: 'Retro', engine: 'claude', project });
          addTurn(db, {
            session: sid,
            role: 'assistant',
            text: '<loop-revision>{"summary":"Keep smoke first","steps":["build","smoke"]}</loop-revision>',
          });
          setStatus(db, sid, 'idle');
          return { id: sid, project };
        },
      };

      web = await runWeb({ db, workspace, api, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const call = async (path, method = 'GET', body) => {
        const headers = { 'x-relie-token': 'tok' };
        if (body !== undefined) headers['content-type'] = 'application/json';
        const res = await fetch(`${web.url}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, json: text ? JSON.parse(text) : null };
      };

      const started = await call('/api/retros', 'POST', { project: 'relie-core' });
      assert.equal(started.status, 200);
      const collected = await call(`/api/retros/${started.json.retro.id}`);
      assert.equal(collected.status, 200);
      assert.equal(collected.json.idle, true);
      assert.equal(collected.json.retro.status, 'ready');

      const revs = await call(`/api/loops/${loop.id}/revisions`);
      assert.equal(revs.status, 200);
      assert.equal(revs.json.revisions.length, 2);

      const restored = await call(`/api/loops/${loop.id}/restore`, 'POST', { revision: 'r1' });
      assert.equal(restored.status, 200);
      assert.equal(restored.json.loop.revision, 3);
      assert.deepEqual(restored.json.loop.steps, ['build', 'smoke']);
    } finally {
      await web?.close();
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('runs collectPendingRetros on GET /api/retros, accepts goals/maxSessions/goalId on POST, and returns analysis/digests on GET /:id', async () => {
    const db = createFixture();
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-retro-list-'));
    try {
      ensureLoopsSchema(db);
      const goal1 = addGoal(db, { title: 'Goal one', project: 'relie-core' });
      const goal2 = addGoal(db, { title: 'Goal two', project: 'relie-core' });
      createSession(db, { id: 'sess-g1', title: 'G1 work', engine: 'claude', project: 'relie-core', goalId: goal1 });
      setStatus(db, 'sess-g1', 'idle');

      let seq = 0;
      const api = {
        getActivity: async () => null,
        createSession: async ({ project }) => {
          seq += 1;
          const sid = `sess-retro-list-${seq}`;
          createSession(db, { id: sid, title: 'Retro', engine: 'claude', project });
          addTurn(db, {
            session: sid,
            role: 'assistant',
            text: [
              '<loop-analysis>',
              JSON.stringify({
                gaps: [{ summary: 'Missing retry check', evidence: ['session:sess-g1'] }],
                bugs: [{ summary: 'Flaky timeout', evidence: ['goal:' + goal1] }],
                interventions: [{ summary: 'User aborted stall', evidence: ['turn:1'] }],
                wentWell: ['Fast build'],
              }),
              '</loop-analysis>',
              '<loop-revision>',
              JSON.stringify({ summary: 'Tighten retries', entries: { add: [], edit: [], retire: [] }, changes: [] }),
              '</loop-revision>',
            ].join('\n'),
          });
          setStatus(db, sid, 'idle');
          return { id: sid, project };
        },
      };

      const handle = createRetroRoutes({ db, api, workspace });
      const call = async (method, path, body) => {
        const res = makeMockRes();
        const handled = await handle({ method }, res, new URL(`http://localhost${path}`), body);
        assert.equal(handled, true);
        return { status: res.status, json: res.json };
      };

      // Invalid goals / maxSessions / goalId return 400; missing goal returns 404
      assert.equal((await call('POST', '/api/retros', { goals: -1 })).status, 400);
      assert.equal((await call('POST', '/api/retros', { maxSessions: 0 })).status, 400);
      assert.equal((await call('POST', '/api/retros', { goalId: 'abc' })).status, 400);
      assert.equal((await call('POST', '/api/retros', { goalId: 99999 })).status, 404);

      // POST /api/retros with goals, maxSessions, goalId
      const postRes = await call('POST', '/api/retros', {
        project: 'relie-core',
        goals: 3,
        maxSessions: 4,
        goalId: goal1,
      });
      assert.equal(postRes.status, 200);
      assert.equal(postRes.json.retro.status, 'running');
      assert.equal(postRes.json.retro.goalId, goal1);
      assert.equal(postRes.json.retro.metrics.settings.retroGoals, 3);
      assert.equal(postRes.json.retro.metrics.settings.retroMaxSessions, 4);

      // GET /api/retros runs collectPendingRetros first -> running retro becomes ready
      const listRes = await call('GET', `/api/retros?goalId=${goal1}&limit=10`);
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.retros.length, 1);
      assert.equal(listRes.json.retros[0].id, postRes.json.retro.id);
      assert.equal(listRes.json.retros[0].status, 'ready');

      // Filtering by another goalId returns empty
      const otherList = await call('GET', `/api/retros?goalId=${goal2}`);
      assert.equal(otherList.status, 200);
      assert.equal(otherList.json.retros.length, 0);

      // GET /api/retros/:id includes parsed analysis and saved digests
      const detailRes = await call('GET', `/api/retros/${postRes.json.retro.id}`);
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.json.analysis.gaps.length, 1);
      assert.equal(detailRes.json.analysis.bugs.length, 1);
      assert.equal(detailRes.json.analysis.interventions.length, 1);
      assert.equal(detailRes.json.digests.length, 1);
      assert.equal(detailRes.json.digests[0].goalId, goal1);
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('calls repairRetro on needs_repair during GET /api/retros/:id and lists issues and auto-applies', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const loop = createLoopTemplate(db, { name: 'repair-loop', steps: ['a', 'b'] });
      createSession(db, { id: 'sess-repair', title: 'Retro', engine: 'claude' });
      const retro = createRetro(db, {
        title: 'Needs repair retro',
        loopId: loop.id,
        sessionId: 'sess-repair',
        status: 'needs_repair',
        errors: ['Missing hard stop'],
      });
      saveRetroIssues(db, retro.id, [{ title: 'Timeout gap', area: 'cli', severity: 'high', loopId: loop.id }]);
      recordRetroAutoApply(db, { retroId: retro.id, loopId: loop.id, fromRevision: 1, toRevision: 2 });

      const sent = [];
      const routes = createRetroRoutes({
        db,
        api: {
          sendMessage: async (sid, prompt) => {
            sent.push({ sid, prompt });
            return { ok: true };
          },
        },
      });
      const call = async (method, url) => {
        const res = makeMockRes();
        await routes({ method, url, res, body: undefined });
        return { status: res.status, json: JSON.parse(res.body) };
      };

      const getRes = await call('GET', `/api/retros/${retro.id}`);
      assert.equal(getRes.status, 200);
      assert.equal(sent.length, 1);
      assert.equal(getRes.json.retro.status, 'running');
      assert.equal(getRes.json.idle, false);
      assert.equal(getRetro(db, retro.id).repairAttempts, 1);

      const issuesRes = await call('GET', `/api/retros/issues?loopId=${loop.id}`);
      assert.equal(issuesRes.status, 200);
      assert.equal(issuesRes.json.issues.length, 1);
      assert.equal(issuesRes.json.issues[0].title, 'Timeout gap');

      const autoRes = await call('GET', `/api/retros/auto-applies?loopId=${loop.id}`);
      assert.equal(autoRes.status, 200);
      assert.equal(autoRes.json.autoApplies.length, 1);
      assert.equal(autoRes.json.autoApplies[0].toRevision, 2);
    } finally {
      db.close();
    }
  });
});
