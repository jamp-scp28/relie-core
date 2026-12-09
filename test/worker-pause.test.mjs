import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { pauseGoalLoop, runWorker } from '../src/app/worker.mjs';
import { writePendingApproval } from '../src/infra/approvals-store.mjs';
import { addGoal, getGoal, updateGoal } from '../src/infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  updateGoalLoopState,
} from '../src/infra/db/loops.mjs';
import { ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { addTurn, createSession, getSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';

function makeTempWorkspace(prefix = 'relie-worker-pause-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeRunner({ delayMs = 5, onSend = null } = {}) {
  let inFlight = 0;
  const sent = [];

  return {
    sent,
    busy: () => inFlight > 0,
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
    send: async (id, prompt, opts = {}) => {
      inFlight += 1;
      sent.push({ id, prompt, opts });
      try {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (onSend) {
          return (await onSend({ id, prompt, opts })) ?? { status: 'idle', code: 0 };
        }
        return { status: 'idle', code: 0 };
      } finally {
        inFlight -= 1;
      }
    },
  };
}

function seedLoopGoal(
  db,
  {
    title = 'Pause & follow-up goal',
    project = 'relie',
    steps = [{ id: 'plan', prompt: 'Plan' }, { id: 'implement', prompt: 'Implement' }],
    hardStops = ['--force', 'ticket mismatch'],
    autopilot = true,
  } = {},
) {
  ensureLoopsSchema(db);
  ensurePostmortemsSchema(db);
  const template = createLoopTemplate(db, {
    name: `tpl-${Math.random().toString(36).slice(2, 8)}`,
    description: 'Worker pause test loop',
    steps,
    doneWhen: 'All verified',
    hardStops,
  });
  const goalId = Number(addGoal(db, { project, title, doneWhen: 'All verified' }));
  if (autopilot) {
    updateGoal(db, goalId, { autopilot: true });
  }
  const loop = attachGoalLoop(db, { goalId, templateId: template.id, currentStep: 0 });
  return { goalId, template, loop };
}

describe('worker pause metadata and resumeAfter', () => {
  it('pauseGoalLoop saves state.pause for coordinator, step, and batch pauses and clears it on continue', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);

      // 1. Coordinator decision pause -> kind: 'coordinator', sessionId: coordinatorSessionId
      let stepSessionId = null;
      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"pause","step":0,"reason":"Need human decision"}</loop-decision>',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      const fixedNow = Date.parse('2026-12-08T12:00:00.000Z');
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        now: () => fixedNow,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      let loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, true);
      assert.deepEqual(loop.state.pause, {
        kind: 'coordinator',
        sessionId: loop.coordinatorSessionId,
        batchId: null,
        at: '2026-12-08T12:00:00.000Z',
        reason: 'Need human decision',
      });

      // 2. Resume and let coordinator continue -> clears state.pause, then step outcome stop -> kind: 'step'
      const api = createStandaloneApi({ db, workspace: ws, runner });
      await api.resumeGoal(goalId);
      assert.ok(getGoalLoop(db, goalId).state.pause, 'pause metadata remains until coordinator continues');

      const runnerOutcome = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":0,"effects":["read"],"nextPrompt":"Inspect repo","reason":"Proceed"}</loop-decision>',
            });
          } else {
            stepSessionId = id;
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: 'Mismatch found.\n<loop-outcome>{"outcome":"ticket_mismatch"}</loop-outcome>',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      const outcomeNow = Date.parse('2026-12-08T12:05:00.000Z');
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: runnerOutcome,
        now: () => outcomeNow,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      loop = getGoalLoop(db, goalId);
      assert.ok(stepSessionId);
      assert.equal(loop.state.paused, true);
      assert.deepEqual(loop.state.pause, {
        kind: 'step',
        sessionId: stepSessionId,
        batchId: null,
        at: '2026-12-08T12:05:00.000Z',
        reason: 'step reported outcome: ticket_mismatch',
      });

      // 3. Resume and coordinator continues with no nextPrompt -> state.pause is cleared
      await api.resumeGoal(goalId);
      const runnerContinue = makeFakeRunner({
        onSend: async ({ id }) => {
          addTurn(db, {
            session: id,
            role: 'assistant',
            text: '<loop-decision>{"action":"continue","step":1,"nextPrompt":"","reason":"Carry on"}</loop-decision>',
          });
          return { status: 'idle', code: 0 };
        },
      });
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: runnerContinue,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, false);
      assert.equal(loop.state.pause, undefined);

      // 4. Step error pause (coordinator retries -> consecutiveFailures=1, then step errors -> 2 -> pauses with kind: 'step')
      let erroredStepSid = null;
      const runnerRetryThenStepErr = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"retry","step":1,"nextPrompt":"Run failing step","reason":"Retry step"}</loop-decision>',
            });
            return { status: 'idle', code: 0 };
          }
          erroredStepSid = id;
          setStatus(db, id, 'error');
          return { status: 'error', code: 1 };
        },
      });
      const stepErrNow = Date.parse('2026-12-08T12:10:00.000Z');
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: runnerRetryThenStepErr,
        now: () => stepErrNow,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      loop = getGoalLoop(db, goalId);
      assert.ok(erroredStepSid);
      assert.equal(loop.state.paused, true);
      assert.deepEqual(loop.state.pause, {
        kind: 'step',
        sessionId: erroredStepSid,
        batchId: null,
        at: '2026-12-08T12:10:00.000Z',
        reason: 'loop paused after 2 consecutive failures',
      });

      // 5. Batch pause via pauseGoalLoop saves kind: 'batch' and batchId
      pauseGoalLoop(db, getGoal(db, goalId), loop, 'batch #42 blocked', {
        kind: 'batch',
        sessionId: 's-plan-42',
        batchId: 42,
        at: '2026-12-08T12:15:00.000Z',
      });
      loop = getGoalLoop(db, goalId);
      assert.deepEqual(loop.state.pause, {
        kind: 'batch',
        sessionId: 's-plan-42',
        batchId: 42,
        at: '2026-12-08T12:15:00.000Z',
        reason: 'batch #42 blocked',
      });
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('waits on state.resumeAfter while session is running or waiting on approval', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      createSession(db, { id: 's-follow', title: 'Follow-up', engine: 'claude', project: 'relie', goalId });
      setStatus(db, 's-follow', 'running');
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Paused for input',
          pause: {
            kind: 'coordinator',
            sessionId: 's-follow',
            batchId: null,
            at: '2026-12-08T10:00:00.000Z',
            reason: 'Paused for input',
          },
          resumeAfter: { sessionId: 's-follow', at: '2026-12-08T10:01:00.000Z' },
        },
      });

      let resumeCalls = 0;
      const runner = makeFakeRunner();
      const createStandaloneApiImpl = (opts) => {
        const inner = createStandaloneApi(opts);
        return {
          ...inner,
          resumeGoal: async (...args) => {
            resumeCalls += 1;
            return inner.resumeGoal(...args);
          },
        };
      };

      // Case A: session is running -> wait, do not clear resumeAfter or call resumeGoal
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        createStandaloneApiImpl,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      assert.equal(resumeCalls, 0);
      assert.equal(getSession(db, 's-follow').status, 'running');
      assert.equal(getGoalLoop(db, goalId).state.paused, true);
      assert.equal(getGoalLoop(db, goalId).state.resumeAfter.sessionId, 's-follow');

      // Case B: session became idle, but has a pending approval -> still wait
      setStatus(db, 's-follow', 'idle');
      writePendingApproval(ws, {
        id: 'apr-1',
        sessionId: 's-follow',
        tool: 'Bash',
        summary: 'Confirm command',
      });
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        createStandaloneApiImpl,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      assert.equal(resumeCalls, 0);
      assert.equal(getGoalLoop(db, goalId).state.paused, true);
      assert.equal(getGoalLoop(db, goalId).state.resumeAfter.sessionId, 's-follow');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('clears state.resumeAfter and sets pauseReason on follow-up session error', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      createSession(db, { id: 's-err', title: 'Errored follow-up', engine: 'claude', project: 'relie', goalId });
      setStatus(db, 's-err', 'error');
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Initial pause',
          pause: {
            kind: 'step',
            sessionId: 's-err',
            batchId: null,
            at: '2026-12-08T10:00:00.000Z',
            reason: 'Initial pause',
          },
          resumeAfter: { sessionId: 's-err', at: '2026-12-08T10:01:00.000Z' },
        },
      });

      let resumeCalls = 0;
      const runner = makeFakeRunner();
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        createStandaloneApiImpl: (opts) => {
          const inner = createStandaloneApi(opts);
          return {
            ...inner,
            resumeGoal: async (...args) => {
              resumeCalls += 1;
              return inner.resumeGoal(...args);
            },
          };
        },
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.equal(resumeCalls, 0);
      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, true);
      assert.equal(loop.state.resumeAfter, undefined);
      assert.equal(loop.state.pauseReason, 'follow-up in s-err errored');
      assert.equal(runner.sent.length, 0);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('stays paused and clears state.resumeAfter when newest reply contains <loop-questions>', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      createSession(db, { id: 's-q', title: 'Questions', engine: 'claude', project: 'relie', goalId });
      addTurn(db, {
        session: 's-q',
        role: 'assistant',
        text: [
          'Still need one more answer before proceeding.',
          '<loop-questions>{"summary":"Pick env","questions":[{"id":"env","text":"Deploy target?","options":["staging","prod"],"allowOther":false}]}</loop-questions>',
        ].join('\n'),
        now: '2026-12-08T10:02:00.000Z',
      });
      updateGoalLoopState(db, goalId, {
        state: {
          paused: true,
          pauseReason: 'Waiting on questions',
          pause: {
            kind: 'coordinator',
            sessionId: 's-q',
            batchId: null,
            at: '2026-12-08T10:00:00.000Z',
            reason: 'Waiting on questions',
          },
          resumeAfter: { sessionId: 's-q', at: '2026-12-08T10:01:00.000Z' },
        },
      });

      let resumeCalls = 0;
      const runner = makeFakeRunner();
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        createStandaloneApiImpl: (opts) => {
          const inner = createStandaloneApi(opts);
          return {
            ...inner,
            resumeGoal: async (...args) => {
              resumeCalls += 1;
              return inner.resumeGoal(...args);
            },
          };
        },
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.equal(resumeCalls, 0);
      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, true);
      assert.equal(loop.state.pauseReason, 'Waiting on questions');
      assert.equal(loop.state.resumeAfter, undefined);
      assert.equal(runner.sent.length, 0);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('calls api.resumeGoal when newest reply has no <loop-questions>, passes followUp turns after pause.at, and clears pause on continue', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      const coordId = 's-coord-follow';
      createSession(db, { id: coordId, title: 'Coordinator', engine: 'claude', project: 'relie', goalId });
      // Pre-pause turn (must NOT be included in followUp)
      addTurn(db, {
        session: coordId,
        role: 'assistant',
        text: '<loop-decision>{"action":"pause","step":0,"reason":"Need clarification"}</loop-decision>',
        now: '2026-12-08T10:00:00.000Z',
      });
      // Follow-up turns after pause.at
      addTurn(db, {
        session: coordId,
        role: 'user',
        text: 'Use staging first and skip telemetry.',
        now: '2026-12-08T10:01:00.000Z',
      });
      addTurn(db, {
        session: coordId,
        role: 'assistant',
        text: 'Understood, I will target staging and skip telemetry.',
        now: '2026-12-08T10:02:00.000Z',
      });

      updateGoalLoopState(db, goalId, {
        coordinatorSessionId: coordId,
        state: {
          paused: true,
          pauseReason: 'Need clarification',
          pause: {
            kind: 'coordinator',
            sessionId: coordId,
            batchId: null,
            at: '2026-12-08T10:00:00.000Z',
            reason: 'Need clarification',
          },
          resumeAfter: { sessionId: coordId, at: '2026-12-08T10:01:00.000Z' },
        },
      });

      let resumeCalls = 0;
      const runner = makeFakeRunner({
        onSend: async ({ id }) => {
          addTurn(db, {
            session: id,
            role: 'assistant',
            text: '<loop-decision>{"action":"continue","step":1,"nextPrompt":"","reason":"Proceeding with staging"}</loop-decision>',
          });
          return { status: 'idle', code: 0 };
        },
      });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        createStandaloneApiImpl: (opts) => {
          const inner = createStandaloneApi(opts);
          return {
            ...inner,
            resumeGoal: async (...args) => {
              resumeCalls += 1;
              return inner.resumeGoal(...args);
            },
          };
        },
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.equal(resumeCalls, 1);
      assert.equal(runner.sent.length, 1);
      const sentPrompt = runner.sent[0].prompt;
      assert.match(sentPrompt, /## Human follow-up since pause/);
      assert.match(sentPrompt, /Use staging first and skip telemetry\./);
      assert.match(sentPrompt, /Understood, I will target staging and skip telemetry\./);
      assert.doesNotMatch(sentPrompt, /## Human follow-up since pause[\s\S]*Need clarification/);

      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, false);
      assert.equal(loop.state.resumeAfter, undefined);
      assert.equal(loop.state.pause, undefined);
      assert.equal(loop.currentStep, 1);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
