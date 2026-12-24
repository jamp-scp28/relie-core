import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { setGoalFacts } from '../src/infra/db/goal-facts.mjs';
import { upsertGoalPr } from '../src/infra/db/goal-prs.mjs';
import { upsertGoalJob } from '../src/infra/db/jobs.mjs';
import { recordLoopRound } from '../src/infra/db/loop-rounds.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, getGoalLoop, updateGoalLoopState } from '../src/infra/db/loops.mjs';
import { loadGoalDetail } from '../web/server/goal-routes.mjs';
import { runWeb } from '../web/server/index.mjs';

describe('web/server/goal-routes loop endpoints', () => {
  it('lists, attaches, reads and detaches a goal loop through runWeb', async () => {
    const db = createFixture();
    let web;
    try {
      ensureLoopsSchema(db);
      const goalId = addGoal(db, { title: 'Looped goal', project: 'relie-core' });
      const tpl = createLoopTemplate(db, { name: 'Ship', description: 'Plan then build', steps: ['Plan', 'Build'] });

      web = await runWeb({ db, workspace: null, api: {}, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const call = async (path, method = 'GET', body) => {
        const res = await fetch(`${web.url}${path}`, {
          method,
          headers: { 'x-relie-token': 'tok', 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };
      const path = `/api/goals/${goalId}/loop`;

      assert.deepEqual((await call('/api/loops')).json, {
        loops: [{ id: tpl.id, name: 'Ship', description: 'Plan then build', steps: 2 }],
      });
      assert.deepEqual(await call(path), { status: 200, json: { loop: null } });

      const attached = await call(path, 'POST', { templateId: tpl.id });
      assert.equal(attached.status, 200);
      const { ledger, ...summary } = attached.json.loop;
      assert.deepEqual(summary, {
        templateId: tpl.id,
        name: 'Ship',
        currentStep: 0,
        stepsCount: 2,
        consecutiveFailures: 0,
        state: {},
      });
      assert.equal(ledger.length, 2);
      // The template's steps are copied onto the goal as its own checklist.
      const countRows = () => db.prepare('SELECT COUNT(*) AS n FROM loop_progress WHERE goal_id = ?1').get(goalId).n;
      assert.equal(countRows(), 2);
      assert.deepEqual(ledger.map((i) => [i.status, i.notes, i.subtasks]), [['pending', [], []], ['pending', [], []]]);
      assert.deepEqual((await call(path)).json, attached.json);

      const [listed] = (await call('/api/snapshot')).json.goals;
      assert.deepEqual(listed.loop, { currentStep: 0, stepsCount: 2 });

      updateGoalLoopState(db, goalId, { state: { paused: true, pauseReason: 'needs review' } });
      const detail = loadGoalDetail(db, goalId);
      assert.equal(detail.blockedReason, 'needs review');
      // A closed goal is not waiting on anyone, whatever its loop last said.
      db.prepare("UPDATE goals SET status = 'done' WHERE id = ?1").run(goalId);
      assert.equal(loadGoalDetail(db, goalId).blockedReason, null);
      db.prepare("UPDATE goals SET status = 'working' WHERE id = ?1").run(goalId);
      assert.deepEqual(detail.loop.ledger, ledger);

      assert.deepEqual(await call(path, 'DELETE'), { status: 200, json: { loop: null } });
      assert.equal(loadGoalDetail(db, goalId).loop, null);
      assert.equal(countRows(), 0, 'detach clears the checklist');
      assert.equal((await call(path, 'DELETE')).status, 200);
    } finally {
      await web?.close();
      db.close();
    }
  });

  it('rejects bad goal and template ids with 400 or 404', async () => {
    const db = createFixture();
    let web;
    try {
      const goalId = addGoal(db, { title: 'No loop', project: 'relie-core' });
      web = await runWeb({ db, workspace: null, api: {}, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const status = async (id, method, body) => {
        const res = await fetch(`${web.url}/api/goals/${id}/loop`, {
          method,
          headers: { 'x-relie-token': 'tok', 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        await res.arrayBuffer();
        return res.status;
      };

      for (const body of [undefined, {}, { templateId: 'Ship' }, { templateId: 0 }, { templateId: 1.5 }]) {
        assert.equal(await status(goalId, 'POST', body), 400, JSON.stringify(body));
      }
      assert.equal(await status(goalId, 'POST', { templateId: 999 }), 404);
      assert.equal(await status(99999, 'POST', { templateId: 1 }), 404);
      assert.equal(await status(99999, 'GET'), 404);
      assert.equal(await status(99999, 'DELETE'), 404);
    } finally {
      await web?.close();
      db.close();
    }
  });

  it('creates, updates, and deletes goal notes through /api/goals/:id/notes', async () => {
    const db = createFixture();
    let web;
    try {
      const goalId = addGoal(db, { title: 'Notes route goal', project: 'relie-core' });
      web = await runWeb({ db, workspace: null, api: {}, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const call = async (path, method = 'GET', body) => {
        const res = await fetch(`${web.url}${path}`, {
          method,
          headers: { 'x-relie-token': 'tok', 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };

      const created = await call(`/api/goals/${goalId}/notes`, 'POST', { text: 'First\nSecond' });
      assert.equal(created.status, 200);
      assert.equal(created.json.ok, true);
      assert.equal(typeof created.json.id, 'number');

      const notePath = `/api/goals/${goalId}/notes/${created.json.id}`;
      assert.deepEqual(await call(notePath, 'PATCH', { text: 'Updated\nLink: https://qa.example/1' }), { status: 200, json: { ok: true } });
      assert.equal(loadGoalDetail(db, goalId).notes[0].text, 'Updated\nLink: https://qa.example/1');

      assert.equal((await call(notePath, 'PATCH', { text: '  ' })).status, 400);
      assert.equal((await call(`/api/goals/${goalId}/notes/99999`, 'PATCH', { text: 'x' })).status, 404);

      assert.deepEqual(await call(notePath, 'DELETE'), { status: 200, json: { ok: true } });
      assert.equal(loadGoalDetail(db, goalId).notes.length, 0);
      assert.equal((await call(notePath, 'DELETE')).status, 404);
    } finally {
      await web?.close();
      db.close();
    }
  });

  it('serves GET facts, jobs, rounds, prs and POST step, wait, jobs/approve, pr/supersede', async () => {
    const db = createFixture();
    let web;
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 't9-web-loop',
        steps: [
          { id: 'plan', title: 'Plan', prompt: 'Plan' },
          { id: 'impl', title: 'Impl', prompt: 'Impl' },
        ],
        cycles: [{ id: 'rev', body: ['plan', 'impl'], maxRounds: 3, exit: 'passed' }],
      });
      const goalId = addGoal(db, { title: 'Goal routes T9', project: 'relie-core' });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      setGoalFacts(db, goalId, 'ci', { status: 'green' });
      upsertGoalJob(db, {
        name: 'pending-coord-job',
        goalId,
        source: 'coordinator',
        prompt: 'Check PR',
        approved: false,
        enabled: false,
      });
      recordLoopRound(db, { goalId, cycleId: 'rev', round: 1, stepKey: 'impl', outcome: { passed: false, findings: { new: 1, important: 0 } } });
      upsertGoalPr(db, goalId, { repo: 'acme/app', branch: 'feat/a', number: 11, stackKey: 's1' });
      upsertGoalPr(db, goalId, { repo: 'acme/app', branch: 'feat/b', number: 12, stackKey: 's1' });

      web = await runWeb({ db, workspace: null, api: {}, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const call = async (path, method = 'GET', body) => {
        const res = await fetch(`${web.url}${path}`, {
          method,
          headers: { 'x-relie-token': 'tok', 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };

      const factsRes = await call(`/api/goals/${goalId}/facts`);
      assert.equal(factsRes.status, 200);
      assert.equal(Object.keys(factsRes.json.facts).length, 1);
      assert.equal(factsRes.json.facts.ci.status, 'green');

      const jobsRes = await call(`/api/goals/${goalId}/jobs`);
      assert.equal(jobsRes.status, 200);
      assert.equal(jobsRes.json.jobs.length, 1);

      const roundsRes = await call(`/api/goals/${goalId}/rounds`);
      assert.equal(roundsRes.status, 200);
      assert.equal(roundsRes.json.rounds.length, 1);
      assert.equal(roundsRes.json.cycles.length, 1);

      const prsRes = await call(`/api/goals/${goalId}/prs`);
      assert.equal(prsRes.status, 200);
      assert.equal(prsRes.json.prs.length, 2);
      assert.equal(prsRes.json.entries.length, 1);
      assert.equal(prsRes.json.entries[0].kind, 'stack');

      const stepRes = await call(`/api/goals/${goalId}/step`, 'POST', { stepId: 'impl' });
      assert.equal(stepRes.status, 200);
      assert.equal(stepRes.json.loop.currentStep, 1);

      const waitRes = await call(`/api/goals/${goalId}/wait`, 'POST', { waitFor: 'ci-green' });
      assert.equal(waitRes.status, 200);
      assert.equal(waitRes.json.loop.state.paused, true);
      assert.deepEqual(waitRes.json.loop.state.waitFor, ['ci-green']);
      assert.equal(getGoalLoop(db, goalId).state.pause.kind, 'wait');

      const approveRes = await call(`/api/goals/${goalId}/jobs/approve`, 'POST', {});
      assert.equal(approveRes.status, 200);
      assert.deepEqual(approveRes.json.approved, ['pending-coord-job']);

      const supRes = await call(`/api/goals/${goalId}/pr/supersede`, 'POST', {
        repo: 'acme/app',
        branch: 'feat/a',
        supersededBy: '#99',
      });
      assert.equal(supRes.status, 200);
      assert.equal(supRes.json.pr.state, 'superseded');
    } finally {
      await web?.close();
      db.close();
    }
  });
});
