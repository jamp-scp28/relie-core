import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { runWorker } from '../src/app/worker.mjs';
import { approvePendingJobs } from '../src/app/goal-jobs.mjs';
import { addEvent, addGoal, getGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { setGoalFacts } from '../src/infra/db/goal-facts.mjs';
import { listGoalPrs, upsertGoalPr } from '../src/infra/db/goal-prs.mjs';
import { listGoalJobs, upsertGoalJob } from '../src/infra/db/jobs.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  updateGoalLoopState,
} from '../src/infra/db/loops.mjs';
import { recordLoopRound } from '../src/infra/db/loop-rounds.mjs';
import { ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { addTurn, createSession, getSession, setStatus } from '../src/infra/db/sessions.mjs';
import { ensureProvenanceSchema, recordSessionOrigin } from '../src/infra/db/provenance.mjs';

function makeTempWorkspace(prefix = 'relie-worker-t7-') {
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
    title = 'T7 Goal',
    project = 'relie',
    steps = [{ id: 'plan', prompt: 'Plan' }, { id: 'build', prompt: 'Build' }],
    cycles = [],
    hardStops = [],
    autopilot = true,
  } = {},
) {
  ensureLoopsSchema(db);
  ensurePostmortemsSchema(db);
  const template = createLoopTemplate(db, {
    name: `tpl-${Math.random().toString(36).slice(2, 8)}`,
    description: 'Worker T7 test loop',
    steps,
    cycles,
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

describe('worker T7 goal-loop integration', () => {
  it('reconciles goal jobs each tick and pauses pending coordinator jobs with kind job_approval and state.pendingJobs', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db, {
        steps: [
          {
            id: 'plan',
            prompt: 'Plan',
            jobs: [
              { name: 'watch', prompt: 'Watch repo' },
              { name: 'sync', prompt: 'Sync external', source: 'coordinator' },
            ],
          },
        ],
      });

      const runner = makeFakeRunner();
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
      });

      const jobs = listGoalJobs(db, goalId);
      assert.equal(jobs.length, 2);
      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state?.paused, true);
      assert.equal(loop.state?.pause?.kind, 'job_approval');
      assert.ok(Array.isArray(loop.state?.pendingJobs));
      assert.equal(loop.state.pendingJobs.length, 1);
      assert.equal(loop.state.pendingJobs[0].name, `goal-${goalId}-plan-sync`);
      assert.equal(getGoal(db, goalId).status, 'blocked');
      assert.equal(loop.coordinatorSessionId, null);

      // Approving pending jobs clears the pending block on next tick.
      approvePendingJobs(db, goalId);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  it('applies job signal and syncs PRs (upsert + supersede) only when no step session is running for that goal', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db, { autopilot: false });
      upsertGoalPr(db, goalId, {
        repo: 'relie-core',
        ticket: 'PRF-10',
        branch: 'feat/old',
        base: 'main',
        number: 10,
        state: 'open',
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const job = upsertGoalJob(db, {
        name: `goal-${goalId}-plan-pr-watch`,
        goalId,
        stepKeys: ['plan'],
        source: 'template',
        prompt: 'Check PRs',
        kind: 'agent',
        everyMin: 5,
        approved: true,
        enabled: true,
        expiresAt: nowSec + 3600,
      });

      // Seed an active running step session for this goal -> signal must NOT be applied yet.
      // Origins live in session_origins. Coordinator and job sessions stay running throughout and
      // must never hold a signal back; only the loop_step session does.
      ensureProvenanceSchema(db);
      for (const [id, origin] of [['step-running-1', 'loop_step'], ['coord-running', 'coordinator'], ['job-running', 'job']]) {
        createSession(db, { id, title: id, engine: 'claude', project: 'relie', goalId });
        recordSessionOrigin(db, { sessionId: id, origin });
        setStatus(db, id, 'running');
      }

      const signalText = `<goal-signal>${JSON.stringify({
        facts: { ci: 'green' },
        met: ['ci'],
        prs: [
          { repo: 'relie-core', ticket: 'PRF-10', branch: 'feat/old', number: 10, closed: true, merged: false, supersededBy: '11' },
          { repo: 'relie-core', ticket: 'PRF-10', branch: 'feat/new', base: 'main', number: 11 },
        ],
      })}</goal-signal>`;

      let stepRunning = true;
      const runner = makeFakeRunner({
        onSend: async ({ id }) => {
          addTurn(db, { session: id, role: 'assistant', text: signalText });
          return { status: 'idle', code: 0 };
        },
      });
      runner.sessionIds = () => [...(stepRunning ? ['step-running-1'] : []), 'coord-running', 'job-running'];

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
      });

      // Step session was running -> job ran, but signal was NOT applied yet.
      const jobAfterTick1 = listGoalJobs(db, goalId).find((j) => j.id === job.id);
      assert.equal(jobAfterTick1.lastStatus, 'ok');
      assert.equal(jobAfterTick1.signalApplied, false);
      assert.equal(listGoalPrs(db, goalId).length, 1);

      // Now finish the step session and run another tick -> deferred signal is applied and PRs synced.
      stepRunning = false;
      setStatus(db, 'step-running-1', 'idle');
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
      });

      const jobAfterTick2 = listGoalJobs(db, goalId).find((j) => j.id === job.id);
      assert.equal(jobAfterTick2.signalApplied, true);
      const prs = listGoalPrs(db, goalId);
      const oldPr = prs.find((p) => p.branch === 'feat/old');
      const newPr = prs.find((p) => p.branch === 'feat/new');
      assert.equal(oldPr.state, 'superseded');
      assert.equal(oldPr.supersededBy, '11');
      assert.equal(newPr.state, 'open');
      assert.equal(newPr.number, 11);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  it('pauses on waitFor with kind wait and resumes only wait pauses when waitSatisfied becomes true', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      const other = seedLoopGoal(db, { title: 'Coordinator pause goal' });

      // Put `other` in a coordinator pause with waitFor-like label already met; it must NOT auto-resume.
      updateGoalLoopState(db, other.goalId, {
        state: {
          paused: true,
          pauseReason: 'manual pause',
          pause: { kind: 'coordinator', sessionId: null, batchId: null, at: new Date().toISOString(), reason: 'manual pause' },
          waitFor: ['ci'],
          met: ['ci'],
        },
      });
      updateGoal(db, other.goalId, { status: 'blocked' });

      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":0,"effects":["read"],"waitFor":["ci"],"reason":"Waiting for CI"}</loop-decision>',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      // Tick 1: coordinator emits waitFor: ["ci"] -> pauses with kind: 'wait'.
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
      });

      const pausedLoop = getGoalLoop(db, goalId);
      assert.equal(pausedLoop.state?.paused, true);
      assert.equal(pausedLoop.state?.pause?.kind, 'wait');
      assert.deepEqual(pausedLoop.state?.waitFor, ['ci']);
      assert.equal(getGoal(db, goalId).status, 'blocked');

      // Other goal's coordinator pause was NOT resumed by met: ['ci'].
      assert.equal(getGoalLoop(db, other.goalId).state?.paused, true);
      assert.equal(getGoalLoop(db, other.goalId).state?.pause?.kind, 'coordinator');

      // Now satisfy 'ci' via a goal job signal and run next tick -> wait pause resumes!
      const nowSec = Math.floor(Date.now() / 1000);
      upsertGoalJob(db, {
        name: `goal-${goalId}-plan-ci`,
        goalId,
        stepKeys: ['plan'],
        source: 'template',
        prompt: 'Check CI',
        kind: 'agent',
        everyMin: 5,
        approved: true,
        enabled: true,
        expiresAt: nowSec + 3600,
      });

      const runner2 = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt === 'Check CI') {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<goal-signal>{"met":["ci"]}</goal-signal>',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: runner2,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
      });

      const resumedLoop = getGoalLoop(db, goalId);
      assert.equal(resumedLoop.state?.paused, false);
      assert.equal(getGoal(db, goalId).status, 'working');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  it('evaluates onStepTransition on step change, pauses with round_cap, and does not count going back as a failure', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db, {
        steps: [
          { id: 'fix', prompt: 'Fix' },
          { id: 'verify', prompt: 'Verify' },
        ],
        cycles: [{ id: 'review', body: ['fix', 'verify'], exit: 'passed', maxRounds: 2 }],
      });

      // Start on step 1 ('verify') with 1 prior failure, 1 prior completed round, and a step session outcome.
      createSession(db, {
        id: 'step-verify-1',
        title: 'Verify',
        engine: 'claude',
        project: 'relie',
        goalId,
        origin: 'loop_step',
        status: 'idle',
      });
      addTurn(db, {
        session: 'step-verify-1',
        role: 'assistant',
        text: '<loop-outcome>{"passed":false,"head":"fix"}</loop-outcome>',
      });
      updateGoalLoopState(db, goalId, {
        currentStep: 1,
        consecutiveFailures: 1,
        state: { stepKey: 'verify' },
      });
      recordLoopRound(db, { goalId, cycleId: 'review', round: 1, stepKey: 'fix', outcome: { passed: false } });

      // Coordinator wraps back from 'verify' (step 1) -> 'fix' (step 0) with action: 'retry'.
      // Round 2 hits maxRounds: 2 -> pauses with round_cap, and consecutiveFailures is 0 (going back isn't a failure).
      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"retry","step":0,"stepKey":"fix","effects":["write"],"nextPrompt":"Fix issues","reason":"Wrap back"}</loop-decision>',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
      });

      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.consecutiveFailures, 0);
      assert.equal(loop.state?.paused, true);
      assert.equal(loop.state?.pause?.kind, 'round_cap');
      assert.equal(getGoal(db, goalId).status, 'blocked');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  it('pauses on unhandled plan_deviation goal event with kind plan_deviation', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      addEvent(db, { goal: goalId, kind: 'plan_deviation', data: 'Scope drifted outside plan' });

      const runner = makeFakeRunner();
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
      });

      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state?.paused, true);
      assert.equal(loop.state?.pause?.kind, 'plan_deviation');
      assert.equal(loop.state?.pauseReason, 'Scope drifted outside plan');
      assert.equal(runner.sent.length, 0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  it('passes visiblePrs, facts, goalJobs, and cycleStatus into buildCoordinatorPrompt and step effects as stepEffects', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db, {
        steps: [
          {
            id: 'fix',
            prompt: 'Fix',
            effects: ['write', 'test'],
            jobs: [{ name: 'watch', prompt: 'Watch PRs' }],
          },
          { id: 'verify', prompt: 'Verify' },
        ],
        cycles: [{ id: 'review', body: ['fix', 'verify'], exit: 'passed', maxRounds: 3 }],
      });

      recordLoopRound(db, { goalId, cycleId: 'review', round: 1, stepKey: 'fix', outcome: { passed: false } });
      setGoalFacts(db, goalId, 'watch', { prState: 'open', ci: 'green' });
      upsertGoalPr(db, goalId, {
        repo: 'relie-core',
        ticket: 'PRF-77',
        branch: 'feat/superseded',
        base: 'main',
        number: 70,
        state: 'superseded',
        supersededBy: '71',
      });
      upsertGoalPr(db, goalId, {
        repo: 'relie-core',
        ticket: 'PRF-77',
        branch: 'feat/active',
        base: 'main',
        number: 71,
        state: 'open',
      });

      let seenCoordPrompt = '';
      let startedStepSessionId = null;
      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            seenCoordPrompt = prompt;
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":0,"stepKey":"fix","nextPrompt":"Run fix step","reason":"Proceed"}</loop-decision>',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      // Spy on startForGoal via createStandaloneApiImpl wrapper.
      const { createStandaloneApi } = await import('../src/infra/standalone-api.mjs');
      let capturedStepEffects = null;
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { timeoutMs: 2000 },
        createApiImpl: () => ({ reachable: async () => false }),
        createStandaloneApiImpl: (opts) => {
          const base = createStandaloneApi(opts);
          return {
            ...base,
            startForGoal: async (gid, arg) => {
              capturedStepEffects = arg.stepEffects ?? null;
              const res = await base.startForGoal(gid, arg);
              startedStepSessionId = res?.id ?? null;
              return res;
            },
          };
        },
      });

      assert.match(seenCoordPrompt, /## Canonical PRs/);
      assert.match(seenCoordPrompt, /#71 feat\/active/);
      assert.doesNotMatch(seenCoordPrompt, /#70 feat\/superseded/);
      assert.match(seenCoordPrompt, /## Facts/);
      assert.match(seenCoordPrompt, /prState: open/);
      assert.match(seenCoordPrompt, /## Goal Jobs/);
      assert.match(seenCoordPrompt, /Watch PRs/);
      assert.match(seenCoordPrompt, /- cycle: round 1\/3/);

      assert.ok(startedStepSessionId);
      assert.deepEqual(capturedStepEffects, ['write', 'test']);
      assert.ok(getSession(db, startedStepSessionId));
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });
});
