import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runWorker } from '../src/app/worker.mjs';
import { addGoal, updateGoal } from '../src/infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  patchGoalLoopState,
} from '../src/infra/db/loops.mjs';
import { ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

function seedLoopGoal(db, { state = {}, currentStep = 0, hardStops = [] } = {}) {
  ensureLoopsSchema(db);
  ensurePostmortemsSchema(db);
  const template = createLoopTemplate(db, {
    name: `tpl-${Math.random().toString(36).slice(2, 8)}`,
    steps: [
      { id: 'plan', title: 'Plan', prompt: 'Plan work' },
      { id: 'implement', title: 'Implement', prompt: 'Implement work' },
    ],
    hardStops,
  });
  const goalId = Number(addGoal(db, { title: 'Session wait goal', project: 'relie' }));
  updateGoal(db, goalId, { autopilot: true });
  attachGoalLoop(db, { goalId, templateId: template.id, currentStep, state });
  return goalId;
}

async function runOneContinuousTick({ db, workspace, runner, whenIdleOpts, apiOrFactory }) {
  const ctrl = new AbortController();
  const guard = setTimeout(() => ctrl.abort(), 5000);
  let checks = 0;
  try {
    return await runWorker({
      db,
      ...(workspace ? { workspace } : {}),
      once: false,
      signal: ctrl.signal,
      tickMs: 5,
      ...(runner ? { runner } : {}),
      ...(whenIdleOpts ? { whenIdleOpts } : {}),
      stdout: { write: () => {} },
      createApiImpl: () => ({
        reachable: async () => {
          checks += 1;
          if (checks >= 2) {
            ctrl.abort();
            return true;
          }
          return false;
        },
      }),
      createStandaloneApiImpl: typeof apiOrFactory === 'function' ? apiOrFactory : () => apiOrFactory,
    });
  } finally {
    clearTimeout(guard);
  }
}

describe('worker session wait and merge-safe loop writes', () => {
  it('finishes a coordinator turn (and step turn) even when api.whenIdle never resolves', async () => {
    const db = createFixture();
    try {
      const goalId = seedLoopGoal(db);
      const waitCalls = [];
      let whenIdleCalls = 0;

      const api = {
        createSession: async () => {
          createSession(db, { id: 'coord-1', title: 'Coordinator', engine: 'claude', project: 'relie' });
          addTurn(db, {
            session: 'coord-1',
            role: 'assistant',
            text: '<loop-decision>{"action":"continue","step":1,"stepKey":"implement","nextPrompt":"Implement step","reason":"proceed"}</loop-decision>',
          });
          setStatus(db, 'coord-1', 'idle');
          return { id: 'coord-1' };
        },
        startForGoal: async (gid) => {
          createSession(db, { id: 'step-1', title: 'Step', engine: 'claude', project: 'relie', goalId: gid });
          addTurn(db, { session: 'step-1', role: 'assistant', text: 'Implemented' });
          setStatus(db, 'step-1', 'idle');
          return { id: 'step-1' };
        },
        waitForSessions: async (ids, opts) => {
          waitCalls.push({ ids, opts });
        },
        whenIdle: () => {
          whenIdleCalls += 1;
          return new Promise(() => {});
        },
        shutdown: () => {},
      };

      const res = await runOneContinuousTick({
        db,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        apiOrFactory: api,
      });

      assert.equal(res.acquired, true);
      assert.equal(res.stepsByGoal.get(goalId), 1);
      assert.equal(whenIdleCalls, 0);
      assert.deepEqual(
        waitCalls.map((c) => c.ids),
        [['coord-1'], ['step-1']],
      );
      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.currentStep, 1);
      assert.equal(loop.state.stepKey, 'implement');
      assert.equal(loop.state.paused, false);
      assert.equal(loop.state.lastDecision, 'continue');
    } finally {
      db.close();
    }
  });

  it('finishes a coordinator turn with standalone waitForSessions even when whenIdle never resolves', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-wait-sessions-'));
    try {
      const goalId = seedLoopGoal(db);
      const active = new Set();
      const runner = {
        busy: () => active.size > 0,
        stop: () => true,
        getQueue: () => [],
        removeQueueItem: () => [],
        sessionIds: () => [...active],
        send: async (id) => {
          active.add(id);
          try {
            await new Promise((r) => setTimeout(r, 15));
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":1,"stepKey":"implement","nextPrompt":"","reason":"advance"}</loop-decision>',
            });
            setStatus(db, id, 'idle');
            return { status: 'idle', code: 0 };
          } finally {
            active.delete(id);
          }
        },
      };

      const res = await runOneContinuousTick({
        db,
        workspace: ws,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        apiOrFactory: (opts) => ({
          ...createStandaloneApi(opts),
          whenIdle: () => new Promise(() => {}),
        }),
      });

      assert.equal(res.acquired, true);
      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.currentStep, 1);
      assert.equal(loop.state.stepKey, 'implement');
      assert.equal(loop.state.lastDecision, 'continue');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('preserves state keys written during a coordinator turn across final continue, pause, and failure writes', async () => {
    const db = createFixture();
    try {
      // 1. Final patchGoalLoopState in runCoordinatorTurn (continue)
      const g1 = seedLoopGoal(db, {
        state: {
          keepBefore: 'keep',
          resumeInstructions: 'Do it safely',
          approvedStops: ['commit'],
          pendingStops: ['commit'],
          pause: { kind: 'coordinator', at: '2026-12-10T00:00:00.000Z', reason: 'prior' },
        },
      });
      const apiContinue = {
        createSession: async () => {
          createSession(db, { id: 'coord-c', title: 'Coord', engine: 'claude', project: 'relie' });
          addTurn(db, {
            session: 'coord-c',
            role: 'assistant',
            text: '<loop-decision>{"action":"continue","step":1,"stepKey":"implement","nextPrompt":"","reason":"go"}</loop-decision>',
          });
          setStatus(db, 'coord-c', 'idle');
          return { id: 'coord-c' };
        },
        waitForSessions: async () => {
          // Concurrent write after runCoordinatorTurn read `loop` before the await.
          patchGoalLoopState(db, g1, { set: { duringTurn: 'survived-continue', met: ['ci'] } });
        },
        whenIdle: () => new Promise(() => {}),
        shutdown: () => {},
      };

      await runOneContinuousTick({ db, apiOrFactory: apiContinue });

      const loop1 = getGoalLoop(db, g1);
      assert.equal(loop1.currentStep, 1);
      assert.equal(loop1.state.keepBefore, 'keep');
      assert.equal(loop1.state.duringTurn, 'survived-continue');
      assert.deepEqual(loop1.state.met, ['ci']);
      assert.equal(loop1.state.stepKey, 'implement');
      assert.equal(loop1.state.paused, false);
      assert.equal(loop1.state.pauseReason, null);
      assert.equal(loop1.state.resumedByUser, false);
      assert.equal(loop1.state.lastDecision, 'continue');
      assert.equal(loop1.state.resumeInstructions, undefined);
      assert.equal(loop1.state.pause, undefined);
      assert.equal(loop1.state.pendingStops, undefined);
      // No nextPrompt was launched, so approvedStops stays intact.
      assert.deepEqual(loop1.state.approvedStops, ['commit']);

      // 2. pauseGoalLoop in runCoordinatorTurn (decision pause)
      const g2 = seedLoopGoal(db, { state: { preExisting: 123 } });
      const apiPause = {
        createSession: async () => {
          createSession(db, { id: 'coord-p', title: 'Coord', engine: 'claude', project: 'relie' });
          addTurn(db, {
            session: 'coord-p',
            role: 'assistant',
            text: '<loop-decision>{"action":"pause","step":0,"reason":"Need review"}</loop-decision>',
          });
          setStatus(db, 'coord-p', 'idle');
          return { id: 'coord-p' };
        },
        waitForSessions: async () => {
          patchGoalLoopState(db, g2, { set: { duringPauseTurn: 'survived-pause' } });
        },
        whenIdle: () => new Promise(() => {}),
        shutdown: () => {},
      };
      // Prevent g1 from also being picked up in the same tick.
      updateGoal(db, g1, { autopilot: false });

      await runOneContinuousTick({ db, apiOrFactory: apiPause });

      const loop2 = getGoalLoop(db, g2);
      assert.equal(loop2.state.preExisting, 123);
      assert.equal(loop2.state.duringPauseTurn, 'survived-pause');
      assert.equal(loop2.state.paused, true);
      assert.equal(loop2.state.pauseReason, 'Need review');
      assert.equal(loop2.state.pause.kind, 'coordinator');

      // 3. recordLoopFailure in runCoordinatorTurn (both 1st non-pause failure and 2nd pause failure)
      updateGoal(db, g2, { autopilot: false });
      const g3 = seedLoopGoal(db, { state: { initialKey: 'ok' } });
      let waitCount = 0;
      const apiFail = {
        createSession: async () => {
          const sid = 'coord-f-1';
          createSession(db, { id: sid, title: 'Coord', engine: 'claude', project: 'relie' });
          setStatus(db, sid, 'error');
          return { id: sid };
        },
        sendMessage: async (sid) => {
          setStatus(db, sid, 'error');
          return { ok: true };
        },
        waitForSessions: async () => {
          waitCount += 1;
          patchGoalLoopState(db, g3, { set: { [`failureTurn${waitCount}`]: `survived-${waitCount}` } });
        },
        whenIdle: () => new Promise(() => {}),
        shutdown: () => {},
      };

      await runOneContinuousTick({ db, apiOrFactory: apiFail });
      const loop3After1 = getGoalLoop(db, g3);
      assert.equal(loop3After1.consecutiveFailures, 1);
      assert.equal(loop3After1.state.initialKey, 'ok');
      assert.equal(loop3After1.state.failureTurn1, 'survived-1');
      assert.equal(loop3After1.state.paused, undefined);

      await runOneContinuousTick({ db, apiOrFactory: apiFail });
      const loop3After2 = getGoalLoop(db, g3);
      assert.equal(loop3After2.consecutiveFailures, 2);
      assert.equal(loop3After2.state.initialKey, 'ok');
      assert.equal(loop3After2.state.failureTurn1, 'survived-1');
      assert.equal(loop3After2.state.failureTurn2, 'survived-2');
      assert.equal(loop3After2.state.paused, true);
      assert.equal(loop3After2.state.pauseReason, 'loop paused after 2 consecutive failures');

      // 4. Launching nextPrompt clears approvedStops while preserving concurrent state keys across coordinator & step error
      updateGoal(db, g3, { autopilot: false });
      const g4 = seedLoopGoal(db, { state: { approvedStops: ['commit'], keep: true } });
      let stepWaitCount = 0;
      const apiStep = {
        createSession: async () => {
          createSession(db, { id: 'coord-s', title: 'Coord', engine: 'claude', project: 'relie' });
          addTurn(db, {
            session: 'coord-s',
            role: 'assistant',
            text: '<loop-decision>{"action":"continue","step":1,"stepKey":"implement","nextPrompt":"Commit changes","reason":"approved"}</loop-decision>',
          });
          setStatus(db, 'coord-s', 'idle');
          return { id: 'coord-s' };
        },
        startForGoal: async (gid) => {
          createSession(db, { id: 'step-s', title: 'Step', engine: 'claude', project: 'relie', goalId: gid });
          setStatus(db, 'step-s', 'error');
          return { id: 'step-s' };
        },
        waitForSessions: async () => {
          stepWaitCount += 1;
          patchGoalLoopState(db, g4, { set: { [`stepPhase${stepWaitCount}`]: `survived-${stepWaitCount}` } });
        },
        whenIdle: () => new Promise(() => {}),
        shutdown: () => {},
      };

      await runOneContinuousTick({ db, apiOrFactory: apiStep });
      const loop4 = getGoalLoop(db, g4);
      assert.equal(loop4.currentStep, 1);
      assert.equal(loop4.consecutiveFailures, 1);
      assert.equal(loop4.state.keep, true);
      assert.equal(loop4.state.approvedStops, undefined);
      assert.equal(loop4.state.stepPhase1, 'survived-1');
      assert.equal(loop4.state.stepPhase2, 'survived-2');
    } finally {
      db.close();
    }
  });

  it('preserves concurrent state keys across proposal completion and resumeAfter handling', async () => {
    const db = createFixture();
    try {
      // 1. Proposal step completion preserves keys written during waitForSessions
      const gProp = seedLoopGoal(db, {
        state: {
          approvedStops: ['commit'],
          resumedByUser: true,
          preProp: 'kept',
        },
      });
      createSession(db, { id: 'prop-seed', title: 'Seed', engine: 'claude', project: 'relie', goalId: gProp });
      db.prepare("INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES (?1, ?2, ?3, ?4, 'step')")
        .run('prop-seed', '[Next] Run approved proposal', new Date().toISOString(), gProp);

      const apiProp = {
        approveProposal: async (pid) => {
          db.prepare('DELETE FROM proposals WHERE id = ?1').run(pid);
          createSession(db, { id: 'prop-run', title: 'Prop', engine: 'claude', project: 'relie', goalId: gProp });
          setStatus(db, 'prop-run', 'idle');
          return { ok: true, session: 'prop-run' };
        },
        waitForSessions: async () => {
          patchGoalLoopState(db, gProp, { set: { duringProposal: 'survived-prop' } });
        },
        whenIdle: () => new Promise(() => {}),
        shutdown: () => {},
      };

      await runOneContinuousTick({ db, apiOrFactory: apiProp });
      const propLoop = getGoalLoop(db, gProp);
      assert.equal(propLoop.consecutiveFailures, 0);
      assert.equal(propLoop.state.preProp, 'kept');
      assert.equal(propLoop.state.duringProposal, 'survived-prop');
      assert.equal(propLoop.state.resumedByUser, false);
      assert.equal(propLoop.state.approvedStops, undefined);

      // 2. resumeAfter handling preserves keys written alongside resumeAfter
      updateGoal(db, gProp, { autopilot: false });
      const gResume = seedLoopGoal(db, {
        state: {
          paused: true,
          pauseReason: 'Paused for reply',
          keepOnResume: 'still-here',
          resumeAfter: { sessionId: 'follow-err', at: new Date().toISOString() },
        },
      });
      updateGoal(db, gResume, { autopilot: false });
      createSession(db, { id: 'follow-err', title: 'Follow', engine: 'claude', project: 'relie', goalId: gResume });
      setStatus(db, 'follow-err', 'error');

      await runOneContinuousTick({
        db,
        apiOrFactory: {
          whenIdle: () => new Promise(() => {}),
          waitForSessions: async () => {},
          shutdown: () => {},
        },
      });

      const resumeLoop = getGoalLoop(db, gResume);
      assert.equal(resumeLoop.state.keepOnResume, 'still-here');
      assert.equal(resumeLoop.state.resumeAfter, undefined);
      assert.equal(resumeLoop.state.paused, true);
      assert.match(resumeLoop.state.pauseReason, /follow-err/);
    } finally {
      db.close();
    }
  });
});
