import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getLoopLedger, recordStepStarted, seedLoopLedger } from '../src/app/loop-ledger.mjs';
import { createApi, RelieApiError } from '../src/infra/api.mjs';
import { addGoal, closeGoal, setGoalStatus } from '../src/infra/db/goals.mjs';
import { listGoalJobs, upsertGoalJob } from '../src/infra/db/jobs.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  updateGoalLoopState,
} from '../src/infra/db/loops.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { loadGoalDetail } from '../web/server/goal-routes.mjs';
import { runWeb } from '../web/server/index.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeFakeRunner(db) {
  const sent = [];
  return {
    sent,
    sessionIds: () => [],
    stop: () => true,
    send: async (id, prompt, opts = {}) => {
      sent.push({ id, prompt, opts });
      addTurn(db, { session: id, role: 'user', text: prompt });
      return { status: 'idle' };
    },
    getQueue: () => [],
    removeQueueItem: () => [],
  };
}

describe('pause API (getGoalPause, answerGoalPause, resumeGoal, loadGoalDetail, routes)', () => {
  it('getGoalPause returns unpaused state for open, unpaused, or closed goals and validates id', async () => {
    const db = createFixture();
    try {
      const api = createStandaloneApi({ db, runner: makeFakeRunner(db) });
      const goalId = addGoal(db, { title: 'Plain goal', project: 'core' });

      const unpaused = await api.getGoalPause(goalId);
      assert.deepEqual(unpaused, {
        paused: false,
        reason: null,
        kind: null,
        sessionId: null,
        batchId: null,
        at: null,
        session: null,
        summary: '',
        questions: [],
        followUp: [],
        resumeAfter: false,
      });

      // Closed goal is never paused even if loop state had paused=true
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, { name: 'ship', steps: [{ id: 'plan', title: 'Plan', prompt: 'Plan' }] });
      attachGoalLoop(db, { goalId, templateId: tpl.id });
      updateGoalLoopState(db, goalId, {
        state: { paused: true, pauseReason: 'stale', pause: { kind: 'coordinator', reason: 'stale' } },
      });
      closeGoal(db, goalId, 'done');

      const closedPause = await api.getGoalPause(goalId);
      assert.equal(closedPause.paused, false);
      assert.equal(closedPause.reason, null);
      assert.deepEqual(closedPause.questions, []);

      await assert.rejects(() => api.getGoalPause('not-an-id'), (e) => e instanceof RelieApiError && e.status === 400);
      await assert.rejects(() => api.getGoalPause(99999), (e) => e instanceof RelieApiError && e.status === 404);
    } finally {
      db.close();
    }
  });

  it('getGoalPause extracts session info, parses <loop-questions> from newest assistant turn, and lists followUp turns', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'release',
        steps: [
          { id: 'plan', title: 'Plan', prompt: 'Plan' },
          { id: 'deploy', title: 'Deploy', prompt: 'Deploy' },
        ],
      });
      const goalId = addGoal(db, { title: 'Release v2', project: 'core' });
      attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 1 });

      createSession(db, { id: 'sess-pause', title: 'Coordinator', engine: 'claude', goalId });
      setStatus(db, 'sess-pause', 'idle');

      // Older assistant turn with outdated questions
      addTurn(db, {
        session: 'sess-pause',
        role: 'user',
        text: 'Check release readiness',
        now: '2026-12-08T10:00:00Z',
      });
      addTurn(db, {
        session: 'sess-pause',
        role: 'assistant',
        text: '<loop-questions>{"summary":"Old summary","questions":[{"id":"old","text":"Old?"}]}</loop-questions>',
        now: '2026-12-08T10:01:00Z',
      });

      // Newest assistant turn at pause time
      const newestAssistantReply = [
        'Blocked on deploy decisions.',
        '<loop-questions>',
        '```json',
        JSON.stringify({
          summary: 'Choose deploy target and smoke check',
          questions: [
            { id: 'target', text: 'Where should we deploy?', options: ['staging', 'prod'], allowOther: true },
            { id: 'smoke', text: 'Run smoke tests?', options: ['yes', 'no'], allowOther: false },
          ],
        }),
        '```',
        '</loop-questions>',
      ].join('\n');
      addTurn(db, {
        session: 'sess-pause',
        role: 'assistant',
        text: newestAssistantReply,
        now: '2026-12-08T10:02:00.000Z',
      });

      const pauseAt = '2026-12-08T10:02:00Z';
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Waiting on deploy answers',
          resumeAfter: false,
          pause: {
            kind: 'coordinator',
            reason: 'Waiting on deploy answers',
            sessionId: 'sess-pause',
            batchId: 17,
            at: pauseAt,
          },
        },
      });

      // Turn after pauseAt
      addTurn(db, {
        session: 'sess-pause',
        role: 'user',
        text: 'Can we deploy to staging first?',
        now: '2026-12-08T10:03:00Z',
      });

      const api = createStandaloneApi({ db, runner: makeFakeRunner(db) });
      const pause = await api.getGoalPause(goalId);

      assert.equal(pause.paused, true);
      assert.equal(pause.reason, 'Waiting on deploy answers');
      assert.equal(pause.kind, 'coordinator');
      assert.equal(pause.sessionId, 'sess-pause');
      assert.equal(pause.batchId, 17);
      assert.equal(pause.at, pauseAt);
      assert.equal(pause.resumeAfter, false);
      assert.deepEqual(pause.session, {
        id: 'sess-pause',
        title: 'Coordinator',
        status: 'idle',
        last: newestAssistantReply,
      });
      assert.equal(pause.summary, 'Choose deploy target and smoke check');
      assert.deepEqual(pause.questions, [
        { id: 'target', text: 'Where should we deploy?', options: ['staging', 'prod'], allowOther: true },
        { id: 'smoke', text: 'Run smoke tests?', options: ['yes', 'no'], allowOther: false },
      ]);
      // Only turns strictly after pause.at (handles .000Z vs Z equality properly!)
      assert.deepEqual(pause.followUp, [
        { role: 'user', text: 'Can we deploy to staging first?', at: '2026-12-08T10:03:00Z' },
      ]);

      // loadGoalDetail mirrors pause
      const detail = loadGoalDetail(db, goalId);
      assert.deepEqual(detail.pause, pause);
    } finally {
      db.close();
    }
  });

  it('answerGoalPause sends formatted answers via sendMessage, sets resumeAfter when true, and updates followUp', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, { name: 'tdd', steps: [{ id: 'plan', title: 'Plan', prompt: 'Plan' }] });
      const goalId = addGoal(db, { title: 'Answerable pause', project: 'core' });
      attachGoalLoop(db, { goalId, templateId: tpl.id });

      createSession(db, { id: 'sess-ans', title: 'Step', engine: 'claude', goalId });
      addTurn(db, {
        session: 'sess-ans',
        role: 'assistant',
        text: '<loop-questions>{"summary":"Pick DB","questions":[{"id":"db","text":"Which database?","options":["sqlite","pg"],"allowOther":true}]}</loop-questions>',
        now: new Date().toISOString(),
      });
      const pauseAt = new Date().toISOString();
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Need DB choice',
          pause: {
            kind: 'step',
            reason: 'Need DB choice',
            sessionId: 'sess-ans',
            batchId: null,
            at: pauseAt,
          },
        },
      });

      const runner = makeFakeRunner(db);
      const api = createStandaloneApi({ db, runner });

      // Send without resumeAfter
      const res1 = await api.answerGoalPause(goalId, {
        answers: { db: { choice: '__other__', other: 'duckdb' } },
        message: 'Keep migrations simple.',
        resumeAfter: false,
      });
      assert.equal(res1.ok, true);
      assert.equal(res1.resumeAfter, false);
      assert.equal(runner.sent.length, 1);
      assert.equal(runner.sent[0].id, 'sess-ans');
      assert.equal(
        runner.sent[0].prompt,
        'Q1 Which database?: duckdb\n\nKeep migrations simple.',
      );
      assert.equal(Boolean(getGoalLoop(db, goalId).state.resumeAfter), false);
      assert.equal(res1.pause.followUp.length, 1);
      assert.equal(res1.pause.followUp[0].role, 'user');
      assert.equal(res1.pause.followUp[0].text, 'Q1 Which database?: duckdb\n\nKeep migrations simple.');

      // Send with resumeAfter: true
      const res2 = await api.answerGoalPause(goalId, {
        message: 'Go ahead and resume once done.',
        resumeAfter: true,
      });
      assert.equal(res2.resumeAfter, true);
      assert.equal(getGoalLoop(db, goalId).state.resumeAfter.sessionId, 'sess-ans', 'worker reads resumeAfter.sessionId');
      assert.ok(getGoalLoop(db, goalId).state.resumeAfter.at);
      assert.equal((await api.getGoalPause(goalId)).resumeAfter, true);
      assert.equal(res2.pause.followUp.length, 2);

      // Validation errors
      await assert.rejects(
        () => api.answerGoalPause(goalId, { answers: {}, message: '   ' }),
        (e) => e instanceof RelieApiError && e.status === 400,
      );

      // Batch pause with no sessionId rejects answerGoalPause
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Batch blocked',
          pause: { kind: 'batch', reason: 'Batch blocked', sessionId: null, batchId: 9, at: pauseAt },
        },
      });
      const batchPause = await api.getGoalPause(goalId);
      assert.equal(batchPause.paused, true);
      assert.equal(batchPause.batchId, 9);
      assert.equal(batchPause.session, null);
      await assert.rejects(
        () => api.answerGoalPause(goalId, { message: 'hello' }),
        (e) => e instanceof RelieApiError && e.status === 400,
      );

      // Unpaused goal rejects answerGoalPause
      await api.resumeGoal(goalId);
      await assert.rejects(
        () => api.answerGoalPause(goalId, { message: 'hello' }),
        (e) => e instanceof RelieApiError && e.status === 400,
      );
    } finally {
      db.close();
    }
  });

  it('resumeGoal with markStepDone marks step finished ok, clears resumeAfter and keeps state.pause for the coordinator follow-up', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'verify-loop',
        steps: [
          { id: 'plan', title: 'Plan', prompt: 'Plan' },
          { id: 'verify', title: 'Verify', prompt: 'Verify' },
        ],
      });
      const goalId = addGoal(db, { title: 'Mark done test', project: 'core' });
      attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 0 });
      seedLoopLedger(db, goalId);
      recordStepStarted(db, goalId, 'plan', { sessionId: 's-plan' });
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Verify manually',
          stepKey: 'verify',
          resumeAfter: true,
          pause: { kind: 'step', reason: 'Verify manually', sessionId: 's-plan', at: '2026-12-08T10:00:00Z' },
        },
      });
      setGoalStatus(db, goalId, 'blocked', { reason: 'Verify manually' });

      const api = createStandaloneApi({ db, runner: makeFakeRunner(db) });
      await api.resumeGoal(goalId, { markStepDone: true });

      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, false);
      assert.equal(loop.state.pause.kind, 'step', 'pause kept until the coordinator continues');
      assert.equal(loop.state.resumeAfter, undefined);
      assert.equal((await api.getGoalPause(goalId)).paused, false);

      const byKey = new Map(getLoopLedger(db, goalId).map((item) => [item.key, item]));
      assert.equal(byKey.get('verify').status, 'done');
    } finally {
      db.close();
    }
  });

  it('mirrors getGoalPause, answerGoalPause, resumeGoal(markStepDone), and loadGoalDetail.pause over HTTP via runWeb + createApi', async () => {
    const db = createFixture();
    let web;
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'http-loop',
        steps: [{ id: 'review', title: 'Review', prompt: 'Review' }],
      });
      const goalId = addGoal(db, { title: 'HTTP Pause Goal', project: 'core' });
      attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 0 });
      seedLoopLedger(db, goalId);
      recordStepStarted(db, goalId, 'review', { sessionId: 's-http' });

      createSession(db, { id: 's-http', title: 'Reviewer', engine: 'claude', goalId });
      addTurn(db, {
        session: 's-http',
        role: 'assistant',
        text: '<loop-questions>{"summary":"Ship?","questions":[{"id":"ship","text":"Ship now?","options":["yes","no"]}]}</loop-questions>',
        now: '2026-12-08T11:00:00Z',
      });
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Waiting on ship decision',
          pause: {
            kind: 'coordinator',
            reason: 'Waiting on ship decision',
            sessionId: 's-http',
            at: '2026-12-08T11:00:00Z',
          },
        },
      });

      const api = createStandaloneApi({ db, runner: makeFakeRunner(db) });
      web = await runWeb({ db, workspace: null, api, token: 'tok', pollMs: 50, pinsFile: null, seenFile: null });
      const port = Number(new URL(web.url).port);
      const client = createApi({ access: { port, token: 'tok' } });

      const pause = await client.getGoalPause(goalId);
      assert.equal(pause.paused, true);
      assert.equal(pause.summary, 'Ship?');
      assert.equal(pause.questions[0].id, 'ship');

      const detailRes = await fetch(`${web.url}/api/goals/${goalId}/detail`, {
        headers: { 'x-relie-token': 'tok' },
      });
      assert.equal(detailRes.status, 200);
      const detail = await detailRes.json();
      assert.deepEqual(detail.pause, pause);

      const ansRes = await client.answerGoalPause(goalId, {
        answers: { ship: 'yes' },
        message: 'Approved.',
        resumeAfter: true,
      });
      assert.equal(ansRes.ok, true);
      assert.equal(ansRes.resumeAfter, true);
      assert.equal((await client.getGoalPause(goalId)).followUp[0].text, 'Q1 Ship now?: yes\n\nApproved.');

      await client.resumeGoal(goalId, { markStepDone: true });
      const afterResume = await client.getGoalPause(goalId);
      assert.equal(afterResume.paused, false);
      assert.equal(afterResume.resumeAfter, false);
      assert.equal(getLoopLedger(db, goalId)[0].status, 'done');
    } finally {
      await web?.close();
      db.close();
    }
  });

  it('resumeGoal handles job_approval, wait, and round_cap (+1 round) pause kinds', async () => {
    const db = createFixture();
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'cycle-loop',
        steps: [
          { id: 'impl', title: 'Impl', prompt: 'Impl' },
          { id: 'review', title: 'Review', prompt: 'Review' },
        ],
        cycles: [{ id: 'rev', body: ['impl', 'review'], maxRounds: 2, exit: 'passed' }],
      });
      const goalId = addGoal(db, { title: 'Pause kinds', project: 'core' });
      attachGoalLoop(db, { goalId, templateId: tpl.id });
      const api = createStandaloneApi({ db, runner: makeFakeRunner(db) });

      // 1. job_approval -> calls approvePendingJobs
      upsertGoalJob(db, {
        name: 'coord-job',
        goalId,
        source: 'coordinator',
        prompt: 'Check status',
        approved: false,
        enabled: false,
      });
      updateGoalLoopState(db, goalId, {
        state: { paused: true, pauseReason: 'Approve coordinator job', pause: { kind: 'job_approval', reason: 'Approve' } },
      });
      await api.resumeGoal(goalId);
      const jobs = listGoalJobs(db, goalId);
      assert.equal(jobs[0].approved, true);
      assert.equal(jobs[0].enabled, true);

      // 2. wait -> clears waitFor
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Waiting on CI',
          waitFor: ['ci-green'],
          pause: { kind: 'wait', reason: 'Waiting on CI', waitFor: ['ci-green'] },
        },
      });
      await api.resumeGoal(goalId);
      const afterWait = getGoalLoop(db, goalId);
      assert.equal(afterWait.state.paused, false);
      assert.equal('waitFor' in afterWait.state, false);

      // 3. round_cap with "+1 round" -> raises cycle cap once
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'cycle reached max rounds',
          pause: { kind: 'round_cap', reason: 'cycle reached max rounds', cycleId: 'rev' },
        },
      });
      await api.resumeGoal(goalId, { instructions: '+1 round please' });
      const afterCap = getGoalLoop(db, goalId);
      assert.equal(afterCap.state.paused, false);
      assert.equal(afterCap.state.cycleCapOverrides.rev, 3);
    } finally {
      db.close();
    }
  });
});
